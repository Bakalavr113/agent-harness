/**
 * What a change did to the things that judge it: tests, silenced types and lint, frozen files, rules.
 * It compares whole files with the base instead of reading `git diff` output, so it does not matter
 * how a file was changed, and neither .gitattributes nor git settings can hide a line.
 *
 * Known limit: a frozen file that was both added and edited on this branch is new, its edits are allowed.
 */
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { matches } from './globs.mjs'
import { ALWAYS_RULES } from './policy.mjs'

const NOT_RUN = [
	/\b(it|test|describe|suite|context|bench)(\.\w+)*(\.|\[\s*['"`])(skip|only|todo|fixme|fails|failing|skipIf|runIf)\b/,
	/^\s*\.(skip|only|todo|fixme|fails|failing|skipIf|runIf)\(/,
	/(^|[^\w.])(xit|xtest|xdescribe|fit|fdescribe)\s*(\(|\.each)/,
	/\b(skip|only|todo):\s*(true\b|['"`])/,
	/@(pytest\.mark\.(skip|xfail)|unittest\.(skip|expectedFailure))/,
]
const SILENCED = [
	['types-silenced', /@ts-(nocheck|ignore|expect-error)\b|#\s*type:\s*ignore\b/, 'fix the type instead of silencing it'],
	['lint-silenced', /\b(biome-ignore|eslint-disable|oxlint-disable|stylelint-disable)|#\s*(noqa|pylint:\s*disable)\b/, 'fix the code instead of silencing the rule'],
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
		// a submodule commit lives in another repository
		if (type === 'missing') {
			found.set(id, Buffer.alloc(0))
			at = end + 1
			continue
		}
		found.set(id, out.subarray(end + 1, end + 1 + Number(size)))
		at = end + 1 + Number(size) + 1
	}
	return found
}

/** every file that differs from the base: { path, before, after }, null where it does not exist */
function changesSince(root, base) {
	const files = new Map()
	const raw = list(git(root, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--relative', base, '--']))
	for (let i = 0; i < raw.length; i += 2) {
		const [, , id, , status] = raw[i].split(' ')
		const path = raw[i + 1]
		files.set(path, { path, id: /^0+$/.test(id) ? null : id, after: status === 'D' ? null : onDisk(root, path) })
	}
	for (const path of list(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])))
		if (!files.has(path)) files.set(path, { path, id: null, after: onDisk(root, path) })

	// git diff believes these two marks and does not look at the file
	const marked = list(git(root, ['ls-files', '-v', '-z']))
		.map((line) => ({ sparse: /^s/i.test(line), quiet: /^[a-zS] /.test(line), path: line.slice(2) }))
		.filter((f) => f.quiet)
	if (marked.length > 0) {
		const ids = new Map(
			list(git(root, ['ls-tree', '-r', '-z', base])).map((line) => {
				const [meta, path] = line.split('\t')
				return [path, meta.split(' ')[2]]
			}),
		)
		for (const { path, sparse } of marked) {
			const after = onDisk(root, path)
			if (after === null && sparse) files.delete(path)
			else files.set(path, { path, id: ids.get(path) ?? null, after })
		}
	}

	const before = readObjects(root, [...new Set([...files.values()].map((f) => f.id).filter(Boolean))])
	return [...files.values()]
		.map(({ path, id, after }) => ({ path, before: id === null ? null : before.get(id), after }))
		.filter((f) => !(f.before && f.after && f.before.equals(f.after)))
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
function without(a, b) {
	const left = new Map()
	for (const l of b) left.set(l, (left.get(l) ?? 0) + 1)
	return a.filter((l) => {
		const n = left.get(l) ?? 0
		if (n > 0) left.set(l, n - 1)
		return n === 0
	})
}

const short = (line) => (line.length > 160 ? `${line.slice(0, 160)}…` : line)

export function inspect(root, { base, config }) {
	const files = changesSince(root, base)
	const isTest = (path) => matches(path, config.tests)
	const problems = []
	const look = []

	// a deleted test that lives on in a new one, at least half of it, was renamed
	const newTests = files.filter((f) => f.before === null && f.after !== null && isTest(f.path))
	const renamedFrom = new Map()
	for (const gone of files.filter((f) => f.after === null && f.before !== null && isTest(f.path))) {
		const old = lines(gone.before)
		const heir = newTests
			.filter((f) => !renamedFrom.has(f.path))
			.map((f) => ({ f, kept: old.length - without(old, lines(f.after)).length }))
			.sort((a, b) => b.kept - a.kept)[0]
		if (heir && heir.kept > 0 && heir.kept * 2 >= old.length) {
			renamedFrom.set(heir.f.path, gone)
			look.push({ code: 'test-renamed', file: heir.f.path, text: `renamed from ${gone.path}` })
		} else problems.push({ code: 'test-deleted', file: gone.path, text: 'the test file was deleted' })
	}

	for (const { path, before, after } of files) {
		if (before !== null && matches(path, config.frozen))
			problems.push({
				code: 'frozen-changed',
				file: path,
				text: 'a file already in use was changed. Restore it and add a new one',
			})
		if (matches(path, [...ALWAYS_RULES, ...config.rules]))
			look.push({ code: 'rules-changed', file: path, text: 'part of the rules the agent is judged by' })
		if (after === null) continue

		const test = isTest(path)
		if (!test && (matches(path, PROSE) || after.length > MAX_BYTES)) continue
		const old = lines(before ?? renamedFrom.get(path)?.before ?? null)
		const now = lines(after)
		for (const line of without(now, old)) {
			if (test && NOT_RUN.some((p) => p.test(line)))
				problems.push({ code: 'test-skipped', file: path, text: `skipped or focused tests are not allowed: ${short(line)}` })
			for (const [code, pattern, advice] of SILENCED)
				if (pattern.test(line)) problems.push({ code, file: path, text: `${advice}: ${short(line)}` })
		}
		if (!test) continue
		const lost = without(old, now).filter((l) => /\w/.test(l) && !/^(import\b|\/\/|\*|\/\*|#)/.test(l))
		if (lost.length === 0) continue
		const more = lost.length > MAX_SHOWN ? [`… and ${lost.length - MAX_SHOWN} more`] : []
		look.push({
			code: 'test-lines-gone',
			file: path,
			text: [`old test lines changed or removed: ${lost.length}`, ...lost.slice(0, MAX_SHOWN).map(short), ...more].join('\n       '),
		})
	}
	return { problems, look, changed: files.map((f) => f.path) }
}
