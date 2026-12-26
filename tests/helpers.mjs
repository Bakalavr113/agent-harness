import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const created = []
process.on('exit', () => {
	for (const root of created) rmSync(root, { recursive: true, force: true })
})

/** the developer's own git settings (signing, hooks) must not change a test */
export const env = {
	...process.env,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_AUTHOR_NAME: 'Test',
	GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'Test',
	GIT_COMMITTER_EMAIL: 'test@example.com',
}

/** a temporary repository with one commit; refs/remotes/origin/main points at it */
export function makeRepo(files) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-test-')))
	created.push(root)
	const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' })
	const write = (path, text) => {
		mkdirSync(dirname(join(root, path)), { recursive: true })
		writeFileSync(join(root, path), text)
	}
	const commit = (msg) => {
		git('add', '-A')
		git('commit', '-q', '--allow-empty', '-m', msg)
	}
	git('init', '-q', '-b', 'main')
	for (const [path, text] of Object.entries(files)) write(path, text)
	commit('start')
	git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	return { root, write, git, commit }
}
