import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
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

test('a missing program is red', async () => {
	const r = await run([{ name: 'gone', cmd: ['no-such-program-here'], timeoutSec: 5 }])
	assert.deepEqual([r.ok, r.results[0].status], [false, 'fail'])
	assert.match(r.results[0].out, /no-such-program-here/)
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
