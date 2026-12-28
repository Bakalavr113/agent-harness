/**
 * The only place where git is started. The repository is open to the agent, and git can be told to
 * see another one: replaced objects, grafted history, a file monitor that reports no changes. So
 * what is asked here is answered from the real objects and the real files.
 */
import { spawnSync } from 'node:child_process'
import { devNull } from 'node:os'

const SETTINGS = {
	// a program of the project's choice that says which files to look at
	'core.fsmonitor': 'false',
	'core.untrackedCache': 'false',
	// without these a file of the same size and date passes for an old one; git compares whole seconds
	'core.trustctime': 'true',
	'core.checkStat': 'default',
	// git's own notes about history may have been written by hand
	'core.commitGraph': 'false',
}
const OPTIONS = Object.entries(SETTINGS).flatMap(([name, value]) => ['-c', `${name}=${value}`])

/** like spawnSync, output as text unless `encoding` says otherwise */
export const runGit = (root, args, options = {}) =>
	spawnSync('git', [...OPTIONS, ...args], {
		cwd: root,
		encoding: 'utf8',
		...options,
		env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: devNull, GIT_OPTIONAL_LOCKS: '0' },
	})
