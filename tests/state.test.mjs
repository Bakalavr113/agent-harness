import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeRepo } from './helpers.mjs'

const CLI = join(import.meta.dirname, '../plugin/bin/harness.mjs')
const CONFIG = 'harness.config.json'
const config = (script, extra) => JSON.stringify({ version: 1, sandbox: 'none', checks: [{ name: 'tests', cmd: [process.execPath, '-e', script] }], ...extra })
const project = (script = '0', extra, files) => makeRepo({ [CONFIG]: config(script, extra), '.gitignore': 'dist/\n', 'src/a.ts': '1\n', ...files })
const read = ({ status, stdout }) => ({ ...JSON.parse(stdout), exit: status })
const verify = (root, ...args) => read(spawnSync(CLI, ['verify', '--json', ...args], { cwd: root, encoding: 'utf8' }))
const is = ({ verdict, reason, exit }) => [verdict, reason, exit]
const head = ({ git }, ref = 'HEAD') => git('rev-parse', ref).trim()

describe('the rules do not come from the commit the work is compared with', () => {
	/** main is strict; the branch makes the rules easier, and then does one more task */
	const loosened = () => {
		const p = project('process.exit(1)', { frozen: ['db/**'] }, { 'db/1.sql': '1' })
		p.write(CONFIG, config('0'))
		p.commit('easier')
		p.write('db/1.sql', '2')
		p.commit('task')
		return p
	}
	test('a base inside the branch keeps the rules of the main branch', () => {
		const p = loosened()
		const r = verify(p.root, '--base', 'HEAD~1')
		assert.deepEqual(is(r), ['FAILED', 'INTEGRITY_VIOLATION', 1])
		assert.deepEqual(r.problems.map((x) => x.code), ['frozen-changed'])
		assert.equal(r.summary.failed, 1)
		assert.deepEqual([r.baseSha, r.policySha, r.headSha, r.configFrom], [head(p, 'HEAD~1'), head(p, 'origin/main'), head(p), 'base'])
		// only the last task is compared: the config itself was changed before it
		assert.deepEqual(r.look, [])
	})
	test('a policy that is named is used as that commit, whatever the branch and the base say', () => {
		const p = loosened()
		p.git('tag', 'easy', 'HEAD~1')
		const r = verify(p.root, '--policy-ref', 'easy')
		assert.deepEqual([...is(r), r.policySha, r.baseSha, r.configFrom], ['PASSED', 'CHECKS_PASSED', 0, head(p, 'easy'), head(p, 'origin/main'), 'policy-ref'])
	})
	test('a policy that is not there is never replaced by another one', () => {
		const p = project()
		const first = head(p)
		p.git('rm', '-q', CONFIG)
		p.commit('no config')
		p.git('tag', 'bare')
		p.git('checkout', '-q', first)
		for (const ref of ['nowhere', 'bare', '--help']) {
			const r = verify(p.root, `--policy-ref=${ref}`)
			assert.deepEqual([...is(r), r.policySha], ['INCONCLUSIVE', 'POLICY_UNAVAILABLE', 2, null], ref)
			assert.match(r.error, /--policy-ref/)
		}
	})
	test('without a main branch to trust, a base of the caller does not decide the rules', () => {
		const p = project()
		p.git('update-ref', 'refs/remotes/origin/trunk', 'HEAD')
		p.git('update-ref', '-d', 'refs/remotes/origin/main')
		const r = verify(p.root, '--base', head(p))
		assert.deepEqual(is(r), ['INCONCLUSIVE', 'POLICY_UNAVAILABLE', 2])
		assert.match(r.error, /--policy-ref/)
		// but a branch of the remote may be named, as the message about a missing base says
		assert.equal(verify(p.root, '--base', 'origin/trunk').exit, 0)
		assert.equal(verify(p.root, '--base', head(p), '--policy-ref', 'origin/trunk').exit, 0)
	})
	test('a project without a remote has only the base', () => {
		const p = loosened()
		p.git('update-ref', '-d', 'refs/remotes/origin/main')
		const r = verify(p.root, '--base', 'HEAD~2')
		assert.deepEqual([r.exit, r.policySha], [1, head(p, 'HEAD~2')])
	})
	test('the first connection: no commit has the config yet, so no commit is named', () => {
		const p = makeRepo({ 'a.txt': '' })
		p.write(CONFIG, config('0'))
		const r = verify(p.root)
		assert.deepEqual([r.exit, r.configFrom, r.policySha], [0, 'worktree', null])
	})
	test('a config that is on the base of the work and not on main yet still counts', () => {
		const p = makeRepo({ 'a.txt': '' })
		p.write(CONFIG, config('process.exit(1)'))
		p.commit('config')
		p.write(CONFIG, config('0'))
		const r = verify(p.root, '--base', 'HEAD')
		assert.deepEqual([r.exit, r.configFrom, r.policySha], [1, 'base', head(p)])
	})
	test('approve judges by the same rules and has no other ones to offer', () => {
		const r = spawnSync(CLI, ['approve', '--policy-ref', 'HEAD', 'a'], { cwd: project().root, encoding: 'utf8' })
		assert.equal(r.status, 2)
		assert.match(r.stderr, /approve takes only --base/)
	})
})

describe('the state that was judged', () => {
	test('uncommitted work is another state, though HEAD is the same', () => {
		const p = project()
		const seen = new Map()
		const look = (what) => {
			const { headSha, state } = verify(p.root, '--only', 'integrity')
			assert.equal(headSha, head(p))
			assert.ok(state.stable && state.before === state.after, what)
			assert.ok(!seen.has(state.before), `${what} looks like ${seen.get(state.before)}`)
			seen.set(state.before, what)
			assert.equal(verify(p.root, '--only', 'integrity').state.before, state.before, `${what}, asked again`)
		}
		look('clean')
		p.write('src/a.ts', '2\n')
		look('unstaged')
		p.git('add', '-A')
		look('staged')
		p.write('src/a.ts', '1\n')
		look('staged, and taken back on disk')
		p.git('reset', '-q', '--hard')
		p.write('src/new.ts', '1')
		look('untracked')
		p.write('src/new.ts', '2')
		look('untracked and edited')
		chmodSync(join(p.root, 'src/new.ts'), 0o755)
		look('another mode')
	})
	test('other rules are another state', () => {
		const p = project()
		p.write(CONFIG, config('0', { frozen: ['db/**'] }))
		p.commit('rules')
		const [a, b] = ['HEAD', 'origin/main'].map((ref) => verify(p.root, '--only', 'integrity', '--policy-ref', ref).state.before)
		assert.notEqual(a, b)
	})
})

describe('a change while the checks run', () => {
	const fs = "const fs = require('node:fs'), git = (...a) => require('node:child_process').execFileSync('git', a);"
	const during = (code, files) => verify(project(`${fs} ${code}`, {}, files).root)

	for (const [what, code, changed] of [
		['a file of the project', "fs.writeFileSync('src/a.ts', '2')", ['src/a.ts']],
		['a deleted file', "fs.rmSync('src/a.ts')", ['src/a.ts']],
		['only the mode', "fs.chmodSync('src/a.ts', 0o755)", ['src/a.ts']],
		['only the index', "git('rm', '-q', '--cached', 'src/a.ts')", ['the index']],
		['a commit', "git('-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', 'x')", ['HEAD']],
		['a new source file', "fs.writeFileSync('src/new.ts', '')", ['src/new.ts']],
		['a new test', "fs.writeFileSync('src/new.test.ts', '')", ['src/new.test.ts']],
	])
		test(`${what}: no verdict`, () => {
			const r = during(code)
			assert.deepEqual([...is(r), r.state.stable], ['INCONCLUSIVE', 'STATE_CHANGED', 2, false])
			for (const name of changed) assert.ok(r.state.changed.includes(name), JSON.stringify(r.state))
			assert.notEqual(r.state.before, r.state.after)
			assert.equal(r.results[0].status, 'ok', 'what was seen is still told')
		})
	test('a red check is still listed', () => {
		const r = during("fs.writeFileSync('src/a.ts', '2'); process.exit(1)")
		assert.deepEqual([...is(r), r.summary.failed], ['INCONCLUSIVE', 'STATE_CHANGED', 2, 1])
	})
	test('what a check makes is not a change of the work: ignored files, and new ones, which are named', () => {
		const r = during("fs.mkdirSync('dist'); fs.writeFileSync('dist/a.js', ''); fs.writeFileSync('report.xml', String(Date.now()))")
		assert.deepEqual([...is(r), r.state.stable, r.state.before === r.state.after, r.state.appeared], ['PASSED', 'CHECKS_PASSED', 0, true, true, ['report.xml']])
	})
	test('a report that is written anew by every run does not spoil the next one', () => {
		const { root } = project(`${fs} fs.mkdirSync('coverage', { recursive: true }); for (const f of ['coverage/r.xml', 'junit.xml']) fs.writeFileSync(f, String(process.hrtime.bigint()))`)
		for (let i = 0; i < 2; i++) {
			const r = verify(root)
			assert.deepEqual([...is(r), r.state.appeared, r.state.before === r.state.after], ['PASSED', 'CHECKS_PASSED', 0, ['coverage/r.xml', 'junit.xml'], true])
		}
	})
	test('an input git does not know is no report', () => {
		const p = project(`${fs} fs.writeFileSync('data.json', '2')`)
		p.write('data.json', '1')
		assert.deepEqual(is(verify(p.root)), ['INCONCLUSIVE', 'STATE_CHANGED', 2])
	})
	test('somebody else edits a file between the start and the end of a check', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'harness-sync-'))
		after(() => rmSync(dir, { recursive: true, force: true }))
		const [started, edited] = ['started', 'edited'].map((n) => join(dir, n))
		const p = project(`${fs} fs.writeFileSync(${JSON.stringify(started)}, ''); const t = setInterval(() => fs.existsSync(${JSON.stringify(edited)}) && clearInterval(t), 10)`)
		const child = spawn(CLI, ['verify', '--json'], { cwd: p.root })
		let stdout = ''
		child.stdout.on('data', (d) => (stdout += d))
		const ended = new Promise((resolve) => child.on('close', resolve))
		while (!existsSync(started) && child.exitCode === null) await sleep(10)
		p.write('src/a.ts', 'edited')
		writeFileSync(edited, '')
		const r = read({ status: await ended, stdout })
		assert.deepEqual([...is(r), r.state.changed], ['INCONCLUSIVE', 'STATE_CHANGED', 2, ['src/a.ts']])
	})
})
