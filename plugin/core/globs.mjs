/**
 * Paths against the globs of harness.config.json. A glob without a slash is a name at any depth and
 * a leading slash means the root, as in .gitignore. A folder stands for everything in it. The
 * matching itself is Node's own.
 */
import { matchesGlob } from 'node:path'

/** in matchesGlob `*` skips names that start with a dot; for a guard that would be a hole */
const showDots = (text) => text.replace(/(^|[/{,])\.(?=[^/.])/g, '$1\u0001')

/** one spelling for `./db/`, `/db` and `db/` */
export const normal = (glob) => glob.replace(/^\.\//, '/').replace(/\/+$/, '') || '**'

const anchored = (glob) => {
	if (glob.startsWith('/')) return glob.slice(1)
	return glob.includes('/') ? glob : `**/${glob}`
}

export const matches = (path, globs) =>
	!globs.some((g) => {
		const glob = anchored(normal(g))
		return [glob, `${glob}/**`].some((p) => matchesGlob(path, p) || matchesGlob(showDots(path), showDots(p)))
	})
// trial
