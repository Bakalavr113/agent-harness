/**
 * What a verdict was given for. HEAD alone does not say it: work is judged before it is committed. So
 * the state is the commit, the index, every file that differs from the base with its mode, and the
 * rules. It is taken before the checks and after them, and the two have to be the same.
 *
 * Known limits: a file that is changed and put back in between is not seen. What lies outside the
 * project (programs of the machine, variables, services) is not a part of the state.
 */
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CONFIG_FILE } from './config.mjs'
import { runGit } from './git.mjs'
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

/**
 * Two snapshots → { before, after, stable, changed, appeared }. A new file that git does not know is
 * most often what a check wrote, a report for example: it is named, but does not spoil the verdict,
 * unless it is itself something that judges the work. `after` is null when it could not be read.
 */
export function compare(before, after, { tests, frozen, rules }) {
	if (after === null) return { before: idOf(before), after: null, stable: false, changed: [], appeared: [] }
	const isMade = (path) => !before.files.has(path) && !after.tracked.has(path) && !matches(path, [...tests, ...frozen, ...rules, ...ALWAYS_RULES])
	const appeared = [...after.files.keys()].filter(isMade)
	const files = new Map([...after.files].filter(([path]) => !appeared.includes(path)))
	const names = new Set([...before.files.keys(), ...files.keys()])
	const changed = [
		...(before.head === after.head ? [] : ['HEAD']),
		...(before.index === after.index ? [] : ['the index']),
		...(before.rules === after.rules ? [] : ['the rules']),
		...[...names].filter((path) => before.files.get(path) !== files.get(path)),
	]
	const ids = { before: idOf(before), after: idOf({ ...after, files }) }
	return { ...ids, stable: ids.before === ids.after, changed, appeared }
}

/** what the harness itself writes into a project */
const OURS = /^\.harness\/(events\.jsonl|\.gitignore|evidence-[^/]*)$/

/**
 * Files that git ignores, such as installed packages, by their dates and sizes: path → stamp. Null
 * when they cannot all be accounted for: another repository, a folder linked from elsewhere, or a
 * project that is a part of a larger one and may take packages from above it.
 */
export function ignoredFiles(root) {
	const prefix = runGit(root, ['rev-parse', '--show-prefix'])
	if (prefix.status !== 0 || prefix.stdout.trim() !== '') return null
	const stamp = ({ mode, size, mtimeNs, ctimeNs, ino }) => [mode, size, mtimeNs, ctimeNs, ino].join(' ')
	const found = new Map()
	try {
		const top = realpathSync(root)
		for (const path of list(git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']))) {
			if (OURS.test(path)) continue
			const full = join(top, path)
			if (path.endsWith('/')) {
				// another worktree is judged by itself
				if (projectIn(root, full) !== root) continue
				return null
			}
			const own = lstatSync(full, { bigint: true })
			const target = own.isSymbolicLink() ? statSync(full, { bigint: true, throwIfNoEntry: false }) : undefined
			if (target?.isDirectory() && relative(top, realpathSync(full)).startsWith('..')) return null
			found.set(path, stamp(own) + (target?.isFile() ? stamp(target) : ''))
		}
	} catch {
		return null // something is still at work there
	}
	return found
}

const DEPENDENCY = /(^|\/)(node_modules|vendor|site-packages|\.?venv)\/(?!\.)(?!.*__pycache__\/)/

/** tools keep caches among ignored files and write them while they check; packages they only read */
export const areDependenciesSame = (before, after) =>
	[...new Set([...before.keys(), ...after.keys()])].every((path) => before.get(path) === after.get(path) || !DEPENDENCY.test(path))
