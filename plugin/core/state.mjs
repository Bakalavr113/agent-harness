/**
 * What a verdict was given for. HEAD alone does not say it: work is judged before it is committed. So
 * the state is the commit, the index, every file that differs from the base with its mode, and the
 * rules. It is taken before the checks and after them, and the two have to be the same.
 *
 * Known limits: a file that is changed and put back in between is not seen. What lies outside the
 * project (programs of the machine, variables, services) is not a part of the state. Another
 * repository that lies in the project, and is no submodule, is only known to be there.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CONFIG_FILE } from './config.mjs'
import { matches } from './globs.mjs'
import { changesSince, git, list, submodule } from './integrity.mjs'
import { sha } from './memory.mjs'
import { ALWAYS_RULES } from './policy.mjs'
import { projectIn } from './trees.mjs'

export function contents(path) {
	const stat = lstatSync(path, { throwIfNoEntry: false })
	if (!stat) return 'deleted'
	if (stat.isSymbolicLink()) return `link ${readlinkSync(path)}`
	if (stat.isFile()) return sha(String(stat.mode), readFileSync(path))
	// git names another repository that lies here with a slash at the end; it is not part of the project
	return stat.isDirectory() && !path.endsWith('/') ? `submodule ${submodule(path)}` : 'folder'
}

/** → { head, index, rules, files: path → contents, tracked }; `base` and `config` are fixed by the caller */
export function snapshot(root, { base, config }) {
	const index = git(root, ['ls-files', '--stage', '-z'])
	const tracked = new Set(list(index).map((line) => line.slice(line.indexOf('\t') + 1)))
	const paths = changesSince(root, base).map((f) => f.path)
	return {
		head: git(root, ['rev-parse', 'HEAD']).toString().trim(),
		index: sha(index),
		// a config that is only on disk may be ignored by git, and then it is not among the files
		rules: sha(base, JSON.stringify(config), contents(join(root, CONFIG_FILE))),
		files: new Map(paths.map((path) => [path, contents(join(root, path))])),
		tracked,
	}
}

export const idOf = ({ head, index, rules, files }) => sha(head, index, rules, ...[...files].flat())

const PACKAGES = /(^|\/)(node_modules|vendor|site-packages|\.?venv)\//
/** packages are only read; what tools keep between them has a dot in front, except the store of pnpm */
const PACKAGE = /(^|\/)(node_modules|vendor|site-packages|\.?venv)\/(?!\.)(?!.*__pycache__\/)/
const OUTPUT =
	/(^|\/)(dist|build|out|coverage|target|tmp|temp|logs|test-results|playwright-report|__pycache__|\.(cache|next|nuxt|turbo|vite|expo|pytest_cache|mypy_cache|ruff_cache|nyc_output|parcel-cache|svelte-kit|angular|gradle))\/|\.(log|lcov|tsbuildinfo|pyc)$|(^|\/)(\.eslintcache|\.coverage|(junit|report|results|coverage)[\w.-]*\.(xml|json|html|txt))$/
/** what tools write while they check, known by its name only */
const isOutput = (path) => !PACKAGE.test(path) && (PACKAGES.test(path) || OUTPUT.test(path))
/** a new file of these kinds may be a part of the work */
const SOURCE = /\.([cm]?[jt]sx?|vue|svelte|astro|py|rb|go|rs|java|kts?|swift|c|cc|cpp|h|hpp|cs|php|dart|scala|sh|sql|graphql|proto|css|scss|less|html|json|ya?ml|toml)$/i

/**
 * Two snapshots → { before, after, stable, changed, appeared }. A report that a check wrote does not
 * spoil the verdict, it is only named in `appeared`: a file git does not know that is an output by its
 * name, or a new one that is no source. Nothing that judges the work is ever taken for a report.
 * `after` is null when it could not be read.
 */
export function compare(before, after, { tests, frozen, rules }) {
	if (after === null) return { before: idOf(before), after: null, stable: false, changed: [], appeared: [] }
	const isMade = (path) =>
		!before.tracked.has(path) &&
		!after.tracked.has(path) &&
		!matches(path, [...tests, ...frozen, ...rules, ...ALWAYS_RULES]) &&
		(isOutput(path) || (!before.files.has(path) && !SOURCE.test(path)))
	const names = [...new Set([...before.files.keys(), ...after.files.keys()])].sort((a, b) => (a < b ? -1 : 1))
	const differs = names.filter((path) => before.files.get(path) !== after.files.get(path))
	const made = new Set(differs.filter(isMade))
	// as if the checks had not written them
	const files = new Map(names.map((path) => [path, (made.has(path) ? before : after).files.get(path)]).filter(([, text]) => text !== undefined))
	const changed = [
		...(before.head === after.head ? [] : ['HEAD']),
		...(before.index === after.index ? [] : ['the index']),
		...(before.rules === after.rules ? [] : ['the rules']),
		...differs.filter((path) => !made.has(path)),
	]
	const ids = { before: idOf(before), after: idOf({ ...after, files }) }
	return { ...ids, stable: ids.before === ids.after, changed, appeared: [...made].filter((path) => after.files.has(path)) }
}

/** what the harness itself writes into a project */
const OURS = /^\.harness\/(events\.jsonl|\.gitignore|evidence-[^/]*)$/
const SUBMODULE = /^160000 \S+ \d\t(.*)$/s

/**
 * Files that git ignores, such as installed packages, by their dates and sizes: path → stamp, with
 * those of the submodules. Null when they cannot all be accounted for: another repository, a folder
 * linked from elsewhere, or a project that is a part of a larger one and may take packages from above it.
 */
export function ignoredFiles(root) {
	const stamp = ({ mode, size, mtimeNs, ctimeNs, ino }) => [mode, size, mtimeNs, ctimeNs, ino].join(' ')
	const found = new Map()
	const isForeign = (path) => path.endsWith('/') && projectIn(root, path) === root
	/** → whether everything under this repository is accounted for */
	const collect = (top, dir) => {
		const at = join(top, dir)
		if (git(at, ['rev-parse', '--show-prefix']).toString().trim() !== '') return false
		const others = (...more) => list(git(at, ['ls-files', '--others', '--exclude-standard', '-z', ...more]))
		// git does not look into another repository, and so nobody here knows what is in it
		if (others().some((path) => isForeign(join(at, path)))) return false
		for (const name of others('--ignored')) {
			const path = join(dir, name)
			const full = join(top, path)
			if (OURS.test(path)) continue
			if (isForeign(full)) return false
			if (name.endsWith('/')) continue // another worktree is judged by itself
			const own = lstatSync(full, { bigint: true })
			const target = own.isSymbolicLink() ? statSync(full, { bigint: true, throwIfNoEntry: false }) : undefined
			if (target?.isDirectory() && relative(top, realpathSync(full)).startsWith('..')) return false
			found.set(path, stamp(own) + (target?.isFile() ? stamp(target) : ''))
		}
		const submodules = list(git(at, ['ls-files', '--stage', '-z'])).flatMap((line) => line.match(SUBMODULE)?.[1] ?? []).filter((path) => existsSync(join(at, path, '.git')))
		// one inside another is only known to be edited, not how
		return dir === '' ? submodules.every((path) => collect(top, path)) : submodules.length === 0
	}
	try {
		return collect(realpathSync(root), '') ? found : null
	} catch {
		return null // something is still at work there
	}
}

/** an ignored file that changed meanwhile was seen by some checks and not by others, unless the checks wrote it */
export const areInputsSame = (before, after) => [...new Set([...before.keys(), ...after.keys()])].every((path) => before.get(path) === after.get(path) || isOutput(path))
