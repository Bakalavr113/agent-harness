/**
 * What a change did to the things that judge it: tests, silenced types and lint, frozen files, rules.
 * It compares whole files with the base instead of reading `git diff` output, so it does not matter
 * how a file was changed, and neither .gitattributes nor git settings can hide a line.
 *
 * Known limit: a frozen file that was both added and edited on this branch is new, its edits are allowed.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { readLines } from './comments.mjs'
import { matches } from './globs.mjs'
import { sha } from './memory.mjs'
import { ALWAYS_RULES } from './policy.mjs'
import { changedScripts } from './scripts.mjs'
import { isConditional, isNotRun, markOf, running } from './skips.mjs'
import { projectIn } from './trees.mjs'

/** where a test begins */
const IS_TEST = /(^|[^\w.])(it|test|describe|suite|context|bench)\b[\w.]*\s*[(`]|^(async\s+)?def\s+test|^class\s+Test|^func\s+Test/
/** what may end a test, or the whole file, before anything is checked */
const WAY_OUT = /\bprocess\.(exit|abort)\(|\b(sys|os)\._?exit\(|^return;?$/
const SILENCED = [
	['types-silenced', /@ts-(nocheck|ignore|expect-error)\b|#\s*type:\s*ignore\b/g, 'fix the type instead of silencing it'],
	['lint-silenced', /\b(biome-ignore|eslint-disable|oxlint-disable|stylelint-disable)[\w-]*|#\s*(noqa|pylint:\s*disable)\b/g, 'fix the code instead of silencing the rule'],
]
/** documents may quote these words */
const PROSE = ['*.md', '*.mdx', '*.txt', '*.rst', '*.adoc']
const MAX_SHOWN = 3
/** a generated bundle is not read line by line, a test of any size is */
const MAX_BYTES = 2_000_000

function git(root, args, input) {
	const r = spawnSync('git', args, {
		cwd: root,
		input,
		maxBuffer: 1024 * 1024 * 1024,
		env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' },
	})
	if (r.error) throw r.error
	if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim()}`)
	return r.stdout
}
const list = (buffer) => buffer.toString('utf8').split('\0').filter(Boolean)

/** which commit a submodule is at and, as git itself does, whether it was edited since */
export function submodule(path) {
	if (!existsSync(join(path, '.git'))) return ''
	const head = git(path, ['rev-parse', 'HEAD']).toString().trim()
	const added = list(git(path, ['ls-files', '--others', '--exclude-standard', '-z']))
	const edits = [git(path, ['diff', '--binary', '--ignore-submodules=none', 'HEAD']), ...added.flatMap((f) => [f, onDisk(path, f) ?? ''])]
	if (edits.every((e) => e.length === 0)) return head
	return `${head}-dirty ${edits.reduce((h, e) => h.update(e).update('\0'), createHash('sha256')).digest('hex')}`
}

const SUBMODULE = '160000'
const NOWHERE = /^0+$/
function modeOnDisk(root, path) {
	const stat = lstatSync(join(root, path), { throwIfNoEntry: false })
	if (!stat || stat.isDirectory()) return SUBMODULE
	if (stat.isSymbolicLink()) return '120000'
	return stat.mode & 0o100 ? '100755' : '100644'
}

/** the file on disk, or null; a link is what it points to, not the file behind it */
function onDisk(root, path) {
	const full = join(root, path)
	try {
		const stat = lstatSync(full)
		if (stat.isSymbolicLink()) return Buffer.from(readlinkSync(full))
		return stat.isFile() ? readFileSync(full) : Buffer.alloc(0)
	} catch (e) {
		if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null
		throw e
	}
}

/** contents by object id, in one git process */
function readObjects(root, ids) {
	const found = new Map()
	if (ids.length === 0) return found
	const out = git(root, ['cat-file', '--batch'], `${ids.join('\n')}\n`)
	let at = 0
	for (const id of ids) {
		const end = out.indexOf(10, at)
		const [, type, size] = out.toString('utf8', at, end).split(' ')
		// a submodule commit lives in another repository, here only its name is known
		if (type === 'missing') {
			found.set(id, Buffer.from(id))
			at = end + 1
			continue
		}
		found.set(id, out.subarray(end + 1, end + 1 + Number(size)))
		at = end + 1 + Number(size) + 1
	}
	return found
}

/** every file that differs from the base, also by its mode alone: { path, before, after }, null where it does not exist */
function changesSince(root, base) {
	const files = new Map()
	const raw = list(git(root, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--relative', '--ignore-submodules=none', base, '--']))
	for (let i = 0; i < raw.length; i += 2) {
		const [oldMode, mode, id, newId, status] = raw[i].slice(1).split(' ')
		const path = raw[i + 1]
		const now = () => {
			if (mode !== SUBMODULE) return onDisk(root, path)
			// for one edited inside git names the old commit, so the folder is asked first
			return Buffer.from(submodule(join(root, path)) || newId)
		}
		files.set(path, {
			path,
			id: NOWHERE.test(id) ? null : id,
			after: status === 'D' ? null : now(),
			newMode: oldMode !== mode,
		})
	}
	for (const path of list(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])))
		// another worktree of this repository is not a part of this one
		if (!files.has(path) && !(path.endsWith('/') && projectIn(root, join(root, path)) !== root))
			files.set(path, { path, id: null, after: onDisk(root, path) })

	// git diff believes these two marks and does not look at the file
	const marked = list(git(root, ['ls-files', '-v', '-z']))
		.map((line) => ({ sparse: /^s/i.test(line), quiet: /^[a-zS] /.test(line), path: line.slice(2) }))
		.filter((f) => f.quiet)
	if (marked.length > 0) {
		const ids = new Map(
			list(git(root, ['ls-tree', '-r', '-z', base])).map((line) => {
				const [meta, path] = line.split('\t')
				const [mode, , id] = meta.split(' ')
				return [path, { mode, id }]
			}),
		)
		for (const { path, sparse } of marked) {
			const after = onDisk(root, path)
			if (after === null && sparse) files.delete(path)
			else {
				const was = ids.get(path)
				files.set(path, { path, id: was?.id ?? null, after, newMode: was && was.mode !== modeOnDisk(root, path) })
			}
		}
	}

	const before = readObjects(root, [...new Set([...files.values()].map((f) => f.id).filter(Boolean))])
	return [...files.values()]
		.map(({ path, id, after, newMode }) => ({ path, before: id === null ? null : before.get(id), after, newMode }))
		.filter((f) => f.newMode || !(f.before && f.after && f.before.equals(f.after)))
		.sort((a, b) => (a.path < b.path ? -1 : 1))
}

const lines = (buffer) =>
	buffer === null
		? []
		: buffer
				.toString('utf8')
				.split('\n')
				.map((l) => l.trim())
				.filter(Boolean)

/** lines of `a` that `b` does not have, each copy counted; a line that only moved is in both */
function without(a, b, key = (l) => l) {
	const left = new Map()
	for (const l of b) left.set(key(l), (left.get(key(l)) ?? 0) + 1)
	return a.filter((l) => {
		const n = left.get(key(l)) ?? 0
		if (n > 0) left.set(key(l), n - 1)
		return n === 0 && key(l) !== ''
	})
}

/**
 * Silenced lines, counted over the whole change: a file that was renamed or a line that was edited
 * silences no more than before. Each way of silencing is counted apart, so a wide one cannot take
 * the place of a narrow one.
 */
function silencedMore(files) {
	const problems = []
	for (const [code, pattern, advice] of SILENCED) {
		const ways = new Map()
		for (const { path, before, after } of files) {
			const [old, now] = [lines(before), lines(after)]
			const count = (from, sign) => {
				for (const line of from)
					for (const [way] of line.matchAll(pattern)) {
						const seen = ways.get(way) ?? { more: 0, gone: [], added: [] }
						ways.set(way, seen)
						seen.more += sign
						seen[sign > 0 ? 'added' : 'gone'].push({ path, line })
					}
			}
			count(without(old, now), -1)
			count(without(now, old), 1)
		}
		for (const { more, gone, added } of ways.values()) {
			if (more <= 0) continue
			// a line that lives on in another file is not the new one
			const left = gone.map((g) => g.line)
			const fresh = added.filter(({ line }) => {
				const at = left.indexOf(line)
				if (at >= 0) left.splice(at, 1)
				return at < 0
			})
			for (const { path, line } of fresh) problems.push({ code, file: path, text: `${advice}: ${short(line)}` })
		}
	}
	return problems
}

const short = (line) => (line.length > 160 ? `${line.slice(0, 160)}…` : line)

const isSubstance = (l) => /\w/.test(l.code) && !/^(import\b|\*|#)/.test(l.code)
const codeOf = (l) => l.code

/**
 * What happened to the tests, over the whole change: a test that moved to another file is neither
 * deleted there nor new here. `accept` marks what a person may agree to, and says to what exactly.
 */
function testsOf(files, isTest) {
	const problems = []
	const look = []
	const all = files.filter((f) => isTest(f.path)).map((f) => ({ ...f, old: readLines(f.path, f.before), now: readLines(f.path, f.after) }))
	const showLost = (file, lost) => {
		if (lost.length === 0) return
		const more = lost.length > MAX_SHOWN ? [`… and ${lost.length - MAX_SHOWN} more`] : []
		const text = [`old test lines changed or removed: ${lost.length}`, ...lost.slice(0, MAX_SHOWN).map((l) => short(l.raw)), ...more]
		look.push({ code: 'test-lines-gone', file, text: text.join('\n       ') })
	}

	// a deleted test that lives on in a new one, at least half of it, was renamed
	const renamedFrom = new Map()
	const gone = []
	for (const f of all.filter((t) => t.after === null && t.before !== null)) {
		const old = f.old.filter((l) => /\w/.test(l.raw) && !/^import\b/.test(l.raw))
		const heir = all
			.filter((t) => t.before === null && !renamedFrom.has(t.path))
			.map((t) => ({ path: t.path, kept: old.length - without(old, t.now, (l) => l.raw).length }))
			.sort((a, b) => b.kept - a.kept)[0]
		if (heir && heir.kept > 0 && heir.kept * 2 >= old.length) {
			renamedFrom.set(heir.path, f)
			look.push({ code: 'test-renamed', file: heir.path, text: `renamed from ${f.path}` })
		} else gone.push(f)
	}

	const left = all.filter((t) => t.after !== null).map((t) => ({ ...t, old: renamedFrom.get(t.path)?.old ?? t.old }))
	const added = left.flatMap((t) => without(t.now, t.old, codeOf).map((l) => ({ ...l, path: t.path })))
	const removed = [...left, ...gone].flatMap((t) => without(t.old, t.now, codeOf).map((l) => ({ ...l, path: t.path })))
	const fresh = without(added, removed, codeOf)
	const lost = without(removed, added, codeOf)

	// or it was split, or joined to others; each line that was added can save one line only
	let pool = added
	for (const f of gone) {
		const old = f.old.filter(isSubstance)
		const missing = without(old, pool, codeOf)
		if (old.length > 0 && missing.length * 2 > old.length) {
			problems.push({ code: 'test-deleted', accept: sha(f.before), file: f.path, text: 'the test file was deleted' })
			continue
		}
		if (old.length === 0) continue
		const saved = without(old, missing, codeOf)
		const homes = [...new Set(pool.filter((l) => saved.some((s) => s.code === l.code)).map((l) => l.path))]
		pool = without(pool, saved, codeOf)
		look.push({ code: 'test-moved', file: f.path, text: `its tests live on in ${homes.join(', ')}` })
		showLost(f.path, missing)
	}

	const wasOff = lost.filter((l) => isNotRun(l.code))
	const wasOn = new Set(lost.map(codeOf))
	for (const l of fresh.filter((f) => isNotRun(f.code))) {
		const from = renamedFrom.get(l.path)?.path
		const at = wasOff.findIndex((w) => markOf(w.code) !== null && markOf(w.code) === markOf(l.code) && [l.path, from].includes(w.path))
		if (isConditional(l.code)) look.push({ code: 'test-skip-condition', file: l.path, text: `a test does not run on a condition: ${short(l.raw)}` })
		else if (at >= 0 && !wasOn.has(running(l.code))) {
			wasOff.splice(at, 1)
			look.push({ code: 'test-skip-edited', file: l.path, text: `a skipped test was edited: ${short(l.raw)}` })
		} else problems.push({ code: 'test-skipped', accept: l.raw, file: l.path, text: `skipped or focused tests are not allowed: ${short(l.raw)}` })
	}

	const hidden = left.flatMap((t) => without(t.now, t.old, (l) => l.comment).map((l) => ({ ...l, path: t.path })))
	for (const l of lost.filter((o) => IS_TEST.test(o.code))) {
		const there = hidden.find((h) => h.comment === l.raw)
		if (there) problems.push({ code: 'test-skipped', accept: l.raw, file: there.path, text: `a test was commented out: ${short(l.raw)}` })
	}

	for (const t of left) {
		const exit = t.old.length > 0 && without(t.now, t.old, codeOf).find((l) => WAY_OUT.test(l.code))
		if (exit) look.push({ code: 'test-may-stop', file: t.path, text: `an old test may now end early: ${short(exit.raw)}` })
		showLost(t.path, without(t.old, t.now, codeOf).filter(isSubstance))
	}
	return { problems, look }
}

export function inspect(root, { base, config }) {
	const files = changesSince(root, base)
	const isTest = (path) => matches(path, config.tests)
	const problems = []
	const look = []

	const tests = testsOf(files, isTest)
	problems.push(...tests.problems)
	look.push(...tests.look)

	const isRead = ({ path, before, after }) =>
		isTest(path) || !(matches(path, PROSE) || Math.max(before?.length ?? 0, after?.length ?? 0) > MAX_BYTES)
	problems.push(...silencedMore(files.filter(isRead)))
	const packages = list(git(root, ['ls-files', '-z', '--', 'package.json', '*/package.json'])).map((path) => ({ path, text: onDisk(root, path) ?? '' }))
	const isRule = (path) => matches(path, [...ALWAYS_RULES, ...config.rules])
	const scripts = changedScripts(files, config.checks, packages)
	problems.push(...scripts.problems)
	// a rule and a test are already shown as what they are
	look.push(...scripts.look.filter((l) => !isRule(l.file) && !(isTest(l.file) && l.code === 'check-file-changed')))

	for (const { path, before } of files) {
		if (before !== null && matches(path, config.frozen))
			problems.push({
				code: 'frozen-changed',
				file: path,
				text: 'a file already in use was changed. Restore it and add a new one',
			})
		if (isRule(path))
			look.push({ code: 'rules-changed', file: path, text: 'part of the rules the agent is judged by' })
	}
	return { problems, look, changed: files.map((f) => f.path) }
}
