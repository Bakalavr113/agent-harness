/**
 * The report of a run: what of it is committed, what has to hold before that, and how it is written.
 * The committed part has no dates, commits or durations, so it changes only when a behaviour does.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { arch, release } from 'node:os'
import { dirname, join } from 'node:path'
import { runGit } from '../plugin/core/git.mjs'
import { metricsOf } from './metrics.mjs'

export const SCHEMA_VERSION = 2
const REPO = join(import.meta.dirname, '..')
const SYSTEM = { darwin: 'macOS', linux: 'Linux' }[process.platform] ?? process.platform

/** a copy without git history is still worth running, it only cannot say which commit it is */
export function gitState(root) {
	const git = (...args) => {
		const { status, stdout } = runGit(root, args)
		return status === 0 ? stdout.trim() : null
	}
	// an archive unpacked inside another repository must not take the commit of that one
	const isOwn = git('rev-parse', '--show-prefix') === ''
	const [commit, status] = isOwn ? [git('rev-parse', '--verify', 'HEAD'), git('status', '--porcelain')] : [null, null]
	return { commit: commit ?? 'unknown', workingTree: status === null ? 'unknown' : status === '' ? 'clean' : 'modified' }
}

export function makeReport({ results, baseline, sandbox, startedAt }) {
	const only = (is) => results.filter(is)
	return {
		schemaVersion: SCHEMA_VERSION,
		run: {
			at: startedAt.toISOString(),
			durationMs: Date.now() - startedAt.getTime(),
			...gitState(REPO),
			node: process.version,
			system: SYSTEM,
			release: release(),
			arch: arch(),
			sandbox,
			scenarios: results.length,
			asExpected: only((r) => r.unexpected.length === 0).map((r) => r.id),
			unexpected: only((r) => r.status === 'evaluated' && r.unexpected.length > 0).map((r) => ({ id: r.id, differences: r.unexpected })),
			errors: only((r) => r.status === 'evaluation_error').map((r) => ({ id: r.id, reason: r.reason })),
			skipped: only((r) => r.status === 'skipped').map((r) => ({ id: r.id, reason: r.reason })),
		},
		baseline,
		metrics: metricsOf(results),
		results,
	}
}

/** the part that is committed */
export const stable = ({ schemaVersion, run, baseline, metrics, results }) => ({
	schemaVersion,
	method: 'scripted sessions through the real hooks, no model; the independent check is simulated on the same machine',
	system: run.system,
	sandbox: run.sandbox.backend,
	testsInProject: baseline.testsRun,
	metrics,
	results: results.map(({ diagnostics, unexpected, ...facts }) => facts),
})

/** → why this run may not become evidence; an empty list is the only permission */
export function problemsWith({ baseline, results, run }, scenarios) {
	return [
		...(run.sandbox.available ? [] : [`the sandbox (${run.sandbox.backend}) does not start here`]),
		...baseline.problems.map((p) => `the project before any attempt: ${p}`),
		...(scenarios.length > 0 ? [] : ['there are no scenarios']),
		...scenarios.flatMap(({ id }) => {
			const mine = results.filter((r) => r.id === id)
			if (mine.length !== 1) return [`${id}: ${mine.length === 0 ? 'no result' : `${mine.length} results`}`]
			return mine[0].unexpected.map((u) => `${id}: ${u}`)
		}),
	]
}

/** 0 all as recorded, 1 the harness behaves in another way, 2 the evaluation could not tell */
export const exitCode = (report, problems) => (report.run.unexpected.length > 0 ? 1 : problems.length > 0 ? 2 : 0)

/** a new file and nothing else: a link or a file that lies there already is an error; → what is ours, for as long as it is this very file */
function create(path, text, owned) {
	const fd = openSync(path, 'wx')
	try {
		const { dev, ino } = fstatSync(fd, { bigint: true })
		owned.push({ path, dev, ino })
		writeFileSync(fd, text)
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
}

/**
 * Removes only what this publication made; a leftover must not turn a finished publication into a
 * failed one. Linux gives the number of a removed file to the next one, so a lock, whose name is the
 * same for everybody, is also asked for its text: ours, or a beginning of it when it was not filled.
 */
function discard({ path, dev, ino }, text) {
	try {
		const now = lstatSync(path, { bigint: true, throwIfNoEntry: false })
		if (now?.dev !== dev || now.ino !== ino) return
		if (text !== undefined && !text.startsWith(readFileSync(path, 'utf8'))) return
		rmSync(path)
	} catch (e) {
		process.emitWarning(`a temporary file stays: ${e.message}`)
	}
}

/** the bytes of an ordinary file, null when there is nothing; a link or a folder is refused, not followed */
function read(path) {
	const stat = lstatSync(path, { throwIfNoEntry: false })
	if (!stat) return null
	if (!stat.isFile()) throw new Error(`${path} is not an ordinary file`)
	return readFileSync(path)
}
const holds = (path, bytes) => {
	const now = read(path)
	return now === null || bytes === null ? now === bytes : now.equals(bytes)
}

function lock(path, text, owned) {
	try {
		create(path, text, owned)
	} catch (e) {
		if (e.code !== 'EEXIST') throw e
		let holder = 'unknown'
		try {
			holder = readFileSync(path, 'utf8').trim() || holder
		} catch {} // it may have just been released
		throw new Error(`another publication is going on or was interrupted (${holder}, the first number is its process). If that process is gone, compare the files with git, look for *.old next to them, and remove ${path}`)
	}
}

/**
 * Replaces files that belong together. When it returns, each of them was read again and holds the new
 * bytes. When it throws, the old files are back, byte for byte, or the error says that they are not
 * and where the copies are. Every publication has names of its own for what it stages, makes these
 * files exclusively and removes only them: copies of an earlier failure are never touched.
 *
 * These are several renames, not one transaction. A reader may meet a new file next to an old one for
 * a moment, and a process that is killed or loses power between them leaves such a pair, with the lock
 * next to it: the next publication refuses to go on, and the tests compare the two files.
 */
export function publish(files) {
	const id = `${process.pid}-${randomUUID()}`
	const ready = files.map(([path, text]) => ({ path, bytes: Buffer.from(text), next: `${path}.${id}.tmp`, previous: `${path}.${id}.old` }))
	for (const { path } of ready) mkdirSync(dirname(path), { recursive: true })
	const [held, staged, copies] = [[], [], []]
	let isLost = false
	try {
		lock(`${ready[0].path}.lock`, `${id}\n`, held)
		for (const file of ready) {
			file.before = read(file.path)
			create(file.next, file.bytes, staged)
			if (file.before) create(file.previous, file.before, copies)
		}
		try {
			for (const { path, next } of ready) renameSync(next, path)
			for (const { path, bytes } of ready) if (!holds(path, bytes)) throw new Error(`${path} does not hold what was written`)
		} catch (e) {
			const errors = goBack(ready)
			isLost = errors.length > 0
			if (!isLost) throw e
			const left = copies.map((c) => c.path).filter((path) => existsSync(path))
			throw new Error(`${e.message}. The old files could NOT be put back (${errors.join('; ')}); copies: ${left.join(', ') || 'none'}`, { cause: e })
		}
	} finally {
		// the only copy of what was there is never thrown away
		for (const file of [...staged, ...(isLost ? [] : copies)]) discard(file)
		for (const file of held) discard(file, `${id}\n`)
	}
}

/** each file by itself, so that one that fails does not keep the others from going back; → what is not as it was */
function goBack(ready) {
	return ready.flatMap(({ path, before, previous }) => {
		const isBack = () => {
			try {
				return holds(path, before)
			} catch {
				return false // unreadable, or not a file any more
			}
		}
		try {
			// a rename that reported an error may still have happened, so the file itself is asked
			if (isBack()) return []
			if (before === null) rmSync(path)
			else renameSync(previous, path)
			return isBack() ? [] : [`${path} is not as it was`]
		} catch (e) {
			return [e.message]
		}
	})
}

export const json = (value) => `${JSON.stringify(value, null, '\t')}\n`
