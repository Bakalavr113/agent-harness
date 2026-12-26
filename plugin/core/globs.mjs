/**
 * Paths against the globs of harness.config.json. A glob without a slash is a name at any depth and
 * a leading slash means the root, as in .gitignore. The matching itself is Node's own.
 */
import { matchesGlob } from 'node:path'

/** in matchesGlob `*` skips names that start with a dot; for a guard that would be a hole */
const showDots = (text) => text.replace(/(^|[/{,])\.(?=[^/.])/g, '$1\u0001')

const anchored = (glob) => {
	if (glob.startsWith('/')) return glob.slice(1)
	return glob.includes('/') ? glob : `**/${glob}`
}

export const matches = (path, globs) =>
	globs.some((g) => {
		const glob = anchored(g)
		return matchesGlob(path, glob) || matchesGlob(showDots(path), showDots(glob))
	})
