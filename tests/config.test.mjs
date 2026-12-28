import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, loadConfig, parseConfig } from '../plugin/core/config.mjs'
import { makeRepo } from './helpers.mjs'

const FILE = 'harness.config.json'
const min = { version: 1, checks: [{ name: 'types', cmd: ['tsc', '-b'] }] }
const parse = (extra) => parseConfig(JSON.stringify({ ...min, ...extra }))

test.skip('fills defaults', () => {
	assert.deepEqual(parse(), {
		version: 1,
		checks: [{ name: 'types', cmd: ['tsc', '-b'], timeoutSec: 120 }],
		tests: ['**/*.{test,spec}.*', '**/__tests__/**'],
		frozen: [],
		rules: [],
		secrets: ['.env', '.env.*'],
		secretsAllowed: ['.env.example', '.env.sample', '.env.template'],
		commands: [],
		tools: [],
		env: [],
		sandbox: 'auto',
		stopBudgetSec: 200,
		maxStopBlocks: 3,
	})
})

test('one project cannot change the defaults of the next', () => {
	parse().secrets.push('changed')
	assert.deepEqual(parse().secrets, ['.env', '.env.*'])
})

test('keeps what the project sets', () => {
	const c = parse({
		checks: [{ name: 'ui', cmd: ['ui'], timeoutSec: 30, paths: ['src/**'] }],
		frozen: ['db/**'],
		commands: [{ verdict: 'ask', pattern: 'deploy', reason: 'goes live' }],
		sandbox: 'none',
	})
	assert.deepEqual(c.checks, [{ name: 'ui', cmd: ['ui'], timeoutSec: 30, paths: ['src/**'] }])
	assert.deepEqual(c.frozen, ['db/**'])
	assert.equal(c.commands[0].reason, 'goes live')
	assert.equal(c.sandbox, 'none')
})

const wrong = [
	['unknown key', { frozn: [] }, /unknown key "frozn"/],
	['unknown key in a check', { checks: [{ name: 'a', cmd: ['a'], timeout: 5 }] }, /checks\[0\].*"timeout"/],
	['missing version', { version: undefined }, /version/],
	['other version', { version: 2 }, /version/],
	['missing checks', { checks: undefined }, /checks/],
	['no checks', { checks: [] }, /checks/],
	['a command as one string', { checks: [{ name: 'a', cmd: 'npm test' }] }, /checks\[0\]\.cmd/],
	['an empty command', { checks: [{ name: 'a', cmd: [] }] }, /checks\[0\]\.cmd/],
	['two checks with one name', { checks: [min.checks[0], min.checks[0]] }, /checks\[1\]\.name/],
	['a zero timeout', { checks: [{ name: 'a', cmd: ['a'], timeoutSec: 0 }] }, /checks\[0\]\.timeoutSec/],
	['paths that match nothing', { checks: [{ name: 'a', cmd: ['a'], paths: [] }] }, /checks\[0\]\.paths/],
	['globs as a string', { frozen: 'db/**' }, /frozen/],
	['a broken pattern', { commands: [{ verdict: 'deny', pattern: '(', reason: 'x' }] }, /commands\[0\]\.pattern/],
	['a wrong verdict', { tools: [{ verdict: 'allow', pattern: 'x', reason: 'x' }] }, /tools\[0\]\.verdict/],
	['a rule without a reason', { tools: [{ verdict: 'deny', pattern: 'x' }] }, /tools\[0\]\.reason/],
	['a wrong sandbox', { sandbox: 'off' }, /sandbox/],
	['a budget the hook cannot keep', { stopBudgetSec: 221 }, /stopBudgetSec.*220/],
	['variables as a string', { env: 'TOKEN' }, /env/],
	['no stop attempts', { maxStopBlocks: 0 }, /maxStopBlocks/],
]
for (const [name, extra, message] of wrong) {
	test(`names the mistake: ${name}`, () => {
		assert.throws(
			() => parse(extra),
			(e) => e instanceof ConfigError && message.test(e.message),
		)
	})
}

test('text that is not a JSON object is a config error', () => {
	for (const text of ['{', '[]', 'null', '1']) assert.throws(() => parseConfig(text), ConfigError)
})

test('the base branch wins over the working copy', () => {
	const r = makeRepo({ [FILE]: JSON.stringify(min) })
	r.write(FILE, JSON.stringify({ ...min, sandbox: 'none' }))
	const { config, from } = loadConfig(r.root, 'origin/main')
	assert.deepEqual([config.sandbox, from], ['auto', 'base'])
})

test('without a ref the working copy is read', () => {
	const r = makeRepo({ [FILE]: JSON.stringify(min) })
	r.write(FILE, JSON.stringify({ ...min, sandbox: 'none' }))
	const { config, from } = loadConfig(r.root)
	assert.deepEqual([config.sandbox, from], ['none', 'worktree'])
})

test('a file that is not on the base yet comes from the working copy', () => {
	const r = makeRepo({ 'README.md': 'hi' })
	r.write(FILE, JSON.stringify(min))
	assert.equal(loadConfig(r.root, 'origin/main').from, 'worktree')
})

test('no file anywhere is a config error', () => {
	const r = makeRepo({ 'README.md': 'hi' })
	assert.throws(() => loadConfig(r.root, 'origin/main'), ConfigError)
	assert.throws(() => loadConfig(r.root), ConfigError)
})

test('a broken file on the base does not fall back to the working copy', () => {
	const r = makeRepo({ [FILE]: '{' })
	r.write(FILE, JSON.stringify(min))
	assert.throws(() => loadConfig(r.root, 'origin/main'), ConfigError)
})

test('an unknown base does not fall back to the working copy', () => {
	const r = makeRepo({ [FILE]: JSON.stringify(min) })
	assert.throws(
		() => loadConfig(r.root, 'origin/nope'),
		(e) => e instanceof ConfigError && /origin\/nope/.test(e.message),
	)
})
