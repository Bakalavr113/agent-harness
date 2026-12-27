/** What the hooks remember. It is kept in the plugin's own data: the project and the temporary folder are open to the agent. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const sha = (...parts) => parts.reduce((h, p) => h.update(p).update('\0'), createHash('sha256')).digest('hex')

function cell(...name) {
	const dir = process.env.CLAUDE_PLUGIN_DATA
	if (!dir) throw new Error('CLAUDE_PLUGIN_DATA is not set')
	mkdirSync(dir, { recursive: true })
	const path = join(dir, sha(...name))
	return {
		get: () => (existsSync(path) ? readFileSync(path, 'utf8') : ''),
		set: (value) => writeFileSync(path, String(value)),
	}
}

/** about one folder, whatever the session */
export const ofFolder = (root) => ({ green: cell('green', root), shown: cell('shown', root) })

/** about one session in the project it began in */
export function ofSession(root, session = '') {
	const start = cell('start', root, session)
	const trees = cell('trees', root, session)
	const known = () => trees.get().split('\n').filter(Boolean)
	return {
		local: cell('local', root),
		blocks: cell('blocks', root, session),
		/** the commit the session began at; a repository without commits has none */
		start() {
			if (!start.get()) {
				const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root, encoding: 'utf8' })
				if (head.status === 0) start.set(head.stdout.trim())
			}
			return start.get() || 'HEAD'
		},
		/** the other worktrees this session worked in */
		trees: known,
		addTree(tree) {
			if (tree !== root && !known().includes(tree)) trees.set([...known(), tree].join('\n'))
		},
	}
}
