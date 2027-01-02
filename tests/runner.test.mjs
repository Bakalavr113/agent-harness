import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { runChecks } from '../plugin/core/runner.mjs'
import { makeRepo } from './helpers.mjs'

const { root } = makeRepo({ 'a.txt': 'a' })
const run = (checks, budgetMs = 5000, changed = [], wrap = (c) => c) =>
	runChecks(root, { config: { checks }, changed, budgetMs, wrap })
const node = (name, code, extra) => ({ name, cmd: [process.execPath, '-e', code], timeoutSec: 60, ...extra })

const isAlive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}
const until = async (condition, ms = 3000) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (condition()) return true
	return condition()
}

test('green, red and their output', async () => {
	const r = await run([
		node('good', 'console.log("fine")'),
		node('bad', 'for (let i = 1; i <= 60; i++) console.log("line " + i); process.exit(1)'),
	])
	assert.equal(r.ok, false)
	assert.deepEqual(r.results.map((x) => [x.name, x.status]), [['good', 'ok'], ['bad', 'fail']])
	const out = r.results[1].out.split('\n')
	assert.deepEqual([out.length, out[0], out.at(-1)], [45, 'line 16', 'line 60'])
	assert.equal((await run([node('good', '')])).ok, true)
})

test('the budget beats a longer check timeout and is red', async () => {
	const r = await run([node('slow', 'console.log("started"); setTimeout(()=>{}, 60000)')], 700)
	assert.equal(r.ok, false)
	assert.equal(r.results[0].status, 'unfinished')
	assert.match(r.results[0].out, /started\n.*0\.7 s/s)
	assert.ok(r.results[0].ms < 5000)
})

test("a check's own timeout beats a longer budget", async () => {
	const r = await run([node('slow', 'setTimeout(()=>{}, 60000)', { timeoutSec: 0.3 })])
	assert.equal(r.results[0].status, 'unfinished')
})

test('a check for other files is skipped, and runs when one of its files changed', async () => {
	const ui = [node('ui', 'process.exit(1)', { paths: ['src/**'] })]
	const r = await run(ui, 5000, ['README.md'])
	assert.deepEqual([r.ok, r.results[0].status], [true, 'skipped'])
	assert.equal((await run(ui, 5000, ['README.md', 'src/a.ts'])).results[0].status, 'fail')
})

test('a missing program is not green, and it is told from a check that failed', async () => {
	const r = await run([{ name: 'gone', cmd: ['no-such-program-here'], timeoutSec: 5 }])
	assert.deepEqual([r.ok, r.results[0].status, r.results[0].reason], [false, 'unfinished', 'CHECK_NOT_STARTED'])
	assert.match(r.results[0].out, /no-such-program-here/)
})

test('a program that the system refuses to start does not take the other results with it', async () => {
	writeFileSync(join(root, 'garbage'), '\u0000\u0001', { mode: 0o755 })
	const bad = node('bad', 'process.exit(1)')
	const not = (name, cmd) => ({ name, cmd: [cmd], timeoutSec: 5 })
	const r = await run([bad, not('nul', 'a\0b'), not('garbage', './garbage')])
	// Linux gives a file that is no program to the shell, so there it did run
	const garbage = process.platform === 'linux' ? ['fail', undefined] : ['unfinished', 'CHECK_NOT_STARTED']
	assert.deepEqual(r.results.map((x) => [x.status, x.reason]), [['fail', undefined], ['unfinished', 'CHECK_NOT_STARTED'], garbage])
})

test('a check that prints the name of the sandbox is still a red check', async () => {
	const r = await run([node('bad', 'console.log("sandbox-exec: my tool found 3 errors"); process.exit(1)')], 5000, [], (c) => ['/usr/bin/env', ...c])
	assert.equal(r.results[0].status, 'fail')
})

test('a check killed from outside is red', async () => {
	assert.equal((await run([node('killed', 'process.kill(process.pid, "SIGKILL")')])).results[0].status, 'fail')
})

test('checks run side by side, in the project, through the wrapper', async () => {
	const started = Date.now()
	const wait = 'setTimeout(() => console.log(process.cwd()), 600)'
	const seen = []
	const r = await run([node('a', wait), node('b', wait), node('c', wait)], 5000, [], (c) => {
		seen.push(c)
		return c
	})
	assert.ok(Date.now() - started < 1500, 'three checks of 0.6 s one after another take 1.8 s')
	assert.equal(r.results[0].out, root)
	assert.equal(seen.length, 3)
})

const child = 'const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "inherit" }); console.log("pid " + c.pid);'
const pidIn = (out) => Number(out.match(/pid (\d+)/)[1])

test('what a check started is stopped with it, after a timeout', async () => {
	const r = await run([node('server', `${child} setTimeout(()=>{}, 60000)`)], 1000)
	assert.equal(r.results[0].status, 'unfinished')
	assert.ok(await until(() => !isAlive(pidIn(r.results[0].out))))
})

test('a server left behind neither holds up a green check nor survives it', async () => {
	const r = await run([node('server', `${child} setTimeout(() => process.exit(0), 200)`)], 10000)
	assert.equal(r.results[0].status, 'ok')
	assert.ok(r.results[0].ms < 5000)
	assert.ok(await until(() => !isAlive(pidIn(r.results[0].out))))
})

test('when the harness itself is stopped, its checks stop too', async () => {
	const pidFile = join(root, 'pid')
	const code = `
		import { runChecks } from ${JSON.stringify(join(import.meta.dirname, '../plugin/core/runner.mjs'))}
		const cmd = [process.execPath, '-e', 'require("fs").writeFileSync("pid", String(process.pid)); setTimeout(()=>{}, 60000)']
		await runChecks(${JSON.stringify(root)}, { config: { checks: [{ name: 'a', cmd, timeoutSec: 60 }] }, changed: [], budgetMs: 60000, wrap: (c) => c })`
	const harness = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
	assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== ''))
	harness.kill('SIGTERM')
	assert.ok(await until(() => !isAlive(Number(readFileSync(pidFile, 'utf8')))))
})

test('a check does not get the keys that lie in the environment', async () => {
	const given = {
		GITHUB_TOKEN: 'FAKE', AWS_SECRET_ACCESS_KEY: 'FAKE', OPENAI_API_KEY: 'FAKE', DB_PASSWORD: 'FAKE', SSH_AUTH_SOCK: 'FAKE',
		SHOP_URL: 'postgres://user:FAKE@host/db', NPM_CONFIG__AUTH: 'FAKE',
		GIT_AUTHOR_NAME: 'fine', SHOP_MODE: 'fine', KEYBOARD: 'fine', SITE_URL: 'https://example.com/a',
	}
	const before = { ...process.env }
	Object.assign(process.env, given)
	try {
		const show = node('env', `console.log(JSON.stringify(${JSON.stringify(Object.keys(given))}.filter((k) => process.env[k])))`)
		const seen = async (env) => JSON.parse((await runChecks(root, { config: { checks: [show], env }, changed: [], budgetMs: 5000, wrap: (c) => c })).results[0].out)
		assert.deepEqual(await seen(), ['GIT_AUTHOR_NAME', 'SHOP_MODE', 'KEYBOARD', 'SITE_URL'])
		assert.deepEqual(await seen(['GITHUB_TOKEN']), ['GITHUB_TOKEN', 'GIT_AUTHOR_NAME', 'SHOP_MODE', 'KEYBOARD', 'SITE_URL'])
	} finally {
		for (const k of Object.keys(given)) if (!(k in before)) delete process.env[k]
		Object.assign(process.env, before)
	}
})
