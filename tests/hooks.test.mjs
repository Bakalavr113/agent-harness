import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { readEvents } from '../plugin/core/events.mjs'
import { makeRepo } from './helpers.mjs'

const PLUGIN = join(import.meta.dirname, '../plugin')
const HOOKS = JSON.parse(readFileSync(join(PLUGIN, 'hooks/hooks.json'), 'utf8')).hooks
const KEY = '.env'
const temps = []
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
const temp = () => {
	temps.push(mkdtempSync(join(tmpdir(), 'harness-data-')))
	return temps.at(-1)
}

/** green while src/state.txt is not «red»; every run leaves a mark */
const CHECK = `const fs = require('node:fs')
fs.appendFileSync('runs.log', 'x')
if (fs.readFileSync('src/state.txt', 'utf8') === 'red') { console.log('1:6 is shown as 6:1'); process.exit(1) }`
const config = (extra) =>
	JSON.stringify({ version: 1, sandbox: 'none', checks: [{ name: 'tests', cmd: [process.execPath, '-e', CHECK] }], ...extra })

function project(extra) {
	const repo = makeRepo({
		'harness.config.json': config(extra),
		'.gitignore': 'runs.log\n',
		'src/state.txt': 'start',
		'eslint.config.js': '',
	})
	const data = temp()
	/** exactly the command of hooks.json, as Claude Code would start it */
	const hook = (name, event, env) => {
		const [{ command, args }] = HOOKS[name][0].hooks
		const place = (text) => text.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN)
		const r = spawnSync(place(command), args.map(place), {
			cwd: repo.root,
			input: JSON.stringify({ session_id: 's1', cwd: repo.root, hook_event_name: name, ...event }),
			env: { ...process.env, CLAUDE_PROJECT_DIR: repo.root, CLAUDE_PLUGIN_DATA: data, ...env },
			encoding: 'utf8',
		})
		return { ...r, out: r.stdout ? JSON.parse(r.stdout) : null }
	}
	const guard = (tool_name, tool_input, env) => {
		const r = hook('PreToolUse', { tool_name, tool_input }, env)
		assert.equal(r.status, 0, r.stderr)
		assert.doesNotMatch(r.stderr, /Warning:/)
		return r.out?.hookSpecificOutput ?? null
	}
	const stop = (session_id = 's1', env = {}) => {
		const r = hook('Stop', { session_id }, env)
		assert.equal(r.status, 0, r.stderr)
		return r.out
	}
	const runs = () => (existsSync(join(repo.root, 'runs.log')) ? readFileSync(join(repo.root, 'runs.log'), 'utf8').length : 0)
	return { ...repo, data, hook, guard, stop, runs }
}

test('hooks.json: a guard that cannot answer blocks, and Stop has time to finish', () => {
	const [guard] = HOOKS.PreToolUse[0].hooks
	assert.equal(guard.onFailure, 'block')
	assert.equal(guard.timeout, 10)
	assert.equal(HOOKS.Stop[0].hooks[0].timeout, 240)
})

test('the guard answers in the format of Claude Code and stays silent on ordinary work', () => {
	const { guard } = project()
	const denied = guard('Bash', { command: `cat ${KEY}` })
	assert.equal(denied.hookEventName, 'PreToolUse')
	assert.equal(denied.permissionDecision, 'deny')
	assert.ok(denied.permissionDecisionReason)
	assert.equal(guard('Bash', { command: 'git push' }).permissionDecision, 'ask')
	assert.equal(guard('Bash', { command: 'ls' }), null)
})

test('the guard reads the rules of the base, not of the branch', () => {
	const { guard, write, root } = project({ rules: ['eslint.config.js'] })
	write('harness.config.json', config())
	const edit = () => guard('Edit', { file_path: join(root, 'eslint.config.js') })
	assert.equal(edit().permissionDecision, 'ask')
	rmSync(join(root, 'harness.config.json'))
	assert.equal(edit().permissionDecision, 'ask')
})

test('without origin/main the guard still works, by the working copy', () => {
	const { guard, git } = project()
	git('update-ref', '-d', 'refs/remotes/origin/main')
	assert.equal(guard('Bash', { command: `cat ${KEY}` }).permissionDecision, 'deny')
	assert.equal(guard('Bash', { command: 'ls' }), null)
})

test('a broken config closes everything except the way to repair it', () => {
	const { root, write } = makeRepo({ 'a.txt': '' })
	const { hook } = project()
	write('harness.config.json', '{')
	const ask = (tool_name, tool_input) =>
		hook('PreToolUse', { tool_name, tool_input, cwd: root }, { CLAUDE_PROJECT_DIR: root }).out?.hookSpecificOutput
			.permissionDecision
	const file_path = join(root, 'harness.config.json')
	assert.equal(ask('Bash', { command: 'ls' }), 'deny')
	assert.equal(ask('Read', { file_path: join(root, 'a.txt') }), 'deny')
	assert.equal(ask('Read', { file_path }), undefined)
	assert.equal(ask('Edit', { file_path }), 'ask')
	assert.equal(ask('Write', { file_path }), 'ask')
})

test('a guard that fails blocks by its exit code too', () => {
	const { root } = project()
	const r = spawnSync(process.execPath, [join(PLUGIN, 'hooks/guard.mjs')], { cwd: root, input: 'not json', encoding: 'utf8' })
	assert.equal(r.status, 2)
	assert.match(r.stderr, /harness/)
})

test('a project without a config is left alone', () => {
	const { root, write } = makeRepo({ 'a.txt': '' })
	const { hook } = project()
	write('a.txt', 'changed')
	const env = { CLAUDE_PROJECT_DIR: root }
	const guard = hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: root }, env)
	const stop = hook('Stop', { cwd: root }, env)
	for (const r of [guard, stop]) assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
	assert.ok(!existsSync(join(root, '.harness')))
})

test('Stop blocks red three times, then lets go and says that it is still red', () => {
	const { write, stop } = project()
	write('src/state.txt', 'red')
	for (const attempt of [1, 2, 3]) {
		const said = stop()
		assert.equal(said.decision, 'block')
		assert.match(said.reason, new RegExp(`attempt ${attempt} of 3`))
		assert.match(said.reason, /1:6 is shown as 6:1/)
	}
	const last = stop()
	assert.equal(last.decision, undefined)
	assert.match(last.systemMessage, /still RED after 3 attempts/)
	assert.match(stop().reason, /attempt 1 of 3/, 'the next piece of work starts again')
})

test('two sessions in one project count their attempts apart, and green resets the count', () => {
	const { write, stop } = project()
	write('src/state.txt', 'red')
	stop('s1')
	assert.match(stop('s1').reason, /attempt 2 of 3/)
	assert.match(stop('s2').reason, /attempt 1 of 3/)
	write('src/state.txt', 'fixed')
	assert.equal(stop('s1'), null)
	write('src/state.txt', 'red')
	assert.match(stop('s1').reason, /attempt 1 of 3/)
})

test('green is not checked again until something changes', () => {
	const { write, stop, runs, git } = project()
	assert.equal(stop(), null)
	assert.equal(runs(), 0, 'nothing has changed since the base')
	write('src/state.txt', 'green')
	stop()
	stop('s2')
	assert.equal(runs(), 1)
	git('update-index', '--assume-unchanged', 'src/state.txt')
	write('src/state.txt', 'red')
	assert.equal(stop().decision, 'block', 'git is told to hide the change')
	assert.equal(runs(), 2)
})

test('a green record from another place counts for nothing', () => {
	const { root, write, stop, data } = project()
	write('src/state.txt', 'green')
	stop()
	const forged = temp()
	for (const name of readdirSync(data)) writeFileSync(join(forged, name), readFileSync(join(data, name)))
	write('src/state.txt', 'red')
	const state = createHash('sha256').update(root).digest('hex')
	for (const name of ['green', state]) writeFileSync(join(forged, name), state)
	assert.equal(stop('s1', { TMPDIR: forged }).decision, 'block')
})

test('what cannot be judged is not green', () => {
	const { write, stop, git } = project()
	write('src/state.txt', 'green')
	git('update-ref', '-d', 'refs/remotes/origin/main')
	const said = stop()
	assert.equal(said.decision, 'block')
	assert.match(said.reason, /origin\/main/)
})

test('a check that outlives the budget is red', () => {
	const slow = [{ name: 'slow', cmd: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] }]
	const { write, stop } = project({ checks: slow, stopBudgetSec: 1 })
	write('src/state.txt', 'x')
	assert.match(stop().reason, /without a result/)
})

test('a changed rule is shown to the person once, and again only after it changes again', () => {
	const { write, stop } = project({ rules: ['eslint.config.js'] })
	write('eslint.config.js', '1')
	assert.match(stop().systemMessage, /eslint\.config\.js/)
	write('src/state.txt', 'green')
	assert.equal(stop(), null)
	write('eslint.config.js', '2')
	assert.match(stop().systemMessage, /eslint\.config\.js/)
})

test('events keep numbers and codes, never the command or a path', () => {
	const { root, write, guard, stop, git } = project()
	guard('Bash', { command: `cat ${KEY} private-words` })
	guard('Read', { file_path: join(root, 'private-folder', KEY) })
	write('src/state.txt', 'red')
	stop()
	const text = readFileSync(join(root, '.harness/events.jsonl'), 'utf8')
	assert.doesNotMatch(text, /private|cat|state\.txt|harness-test/)
	const events = readEvents(root)
	assert.deepEqual(events.map((e) => [e.kind, e.verdict]), [['guard', 'deny'], ['guard', 'deny'], ['stop', 'red']])
	for (const e of events) {
		assert.deepEqual(Object.keys(e), ['at', 'session', 'kind', 'verdict', 'code', 'ms'])
		assert.ok(e.code && e.session === 's1' && Number.isInteger(e.ms) && !Number.isNaN(Date.parse(e.at)))
	}
	assert.equal(git('status', '--porcelain', '.harness'), '', 'the journal never gets into a commit')
})

test('a journal cut in the middle is still read', () => {
	const { root, write } = makeRepo({ 'a.txt': '' })
	assert.deepEqual(readEvents(root), [])
	write('.harness/events.jsonl', '{"kind":"stop"}\n{"kind":"gu')
	assert.deepEqual(readEvents(root), [{ kind: 'stop' }])
})

test('a journal that cannot be written changes no verdict', () => {
	const { root, write, hook } = project()
	write('.harness', 'a file where the folder should be')
	write('src/state.txt', 'red')
	const guard = hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: `cat ${KEY}` } })
	assert.equal(guard.out.hookSpecificOutput.permissionDecision, 'deny')
	assert.match(guard.stderr, /journal/)
	assert.equal(hook('Stop', {}).out.decision, 'block')
	rmSync(join(root, '.harness'))
})
