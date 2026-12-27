/**
 * One repository may lie in several folders at once: git worktrees. CLAUDE_PROJECT_DIR stays where
 * the session began, so the folder the work is done in is found from the path itself. Only files are
 * read here, no git is started: the guard asks this for every path.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

/** where a path really leads; what does not exist yet is judged by the folder it would be in */
export function real(path) {
	try {
		return realpathSync(path)
	} catch {
		const parent = dirname(path)
		return parent === path ? path : join(real(parent), basename(path))
	}
}

/** null for what is not there or cannot be looked at, such as a name inside a file */
const orNull = (look) => {
	try {
		return look()
	} catch {
		return null
	}
}
const textOf = (path) => orNull(() => readFileSync(path, 'utf8').trim())

/** the working tree a path lies in: { top, common }, `common` is the store that all its worktrees share */
function treeOf(path) {
	for (let top = real(path); ; top = dirname(top)) {
		const git = join(top, '.git')
		const stat = orNull(() => lstatSync(git))
		if (stat?.isDirectory()) return { top, common: real(git) }
		const link = stat?.isFile() ? textOf(git)?.match(/^gitdir: (.+)$/)?.[1] : undefined
		if (link) {
			const own = resolve(top, link)
			const shared = textOf(join(own, 'commondir'))
			return { top, common: real(shared === null ? own : resolve(own, shared)) }
		}
		if (dirname(top) === top) return null
	}
}

/** the same project in the worktree that holds `path`, or `root` when the path is not in another worktree */
export function projectIn(root, path) {
	const [own, other] = [treeOf(root), treeOf(path)]
	if (!own || !other || own.top === other.top || own.common !== other.common) return root
	return join(other.top, relative(own.top, real(root)))
}

/** the same project in the main folder of the repository, or `root` when it is there already */
export function mainProject(root) {
	const own = treeOf(root)
	return own && basename(own.common) === '.git' ? projectIn(root, dirname(own.common)) : root
}
