import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { ConfigError, parseConfig } from '../plugin/core/config.mjs'
import { readReport } from '../plugin/core/evidence.mjs'
import { has } from '../plugin/core/sandbox.mjs'
import { makeRepo } from './helpers.mjs'

const CLI = join(import.meta.dirname, '../plugin/bin/harness.mjs')
/** inside `node --test` this variable makes another `node --test` run nothing and still be green */
const { NODE_TEST_CONTEXT, ...env } = process.env
const TEST = "import { test } from 'node:test'\n"
const RUN = [process.execPath, '--test']

const project = (text, { cmd = RUN, sandbox = 'none', ...evidence } = {}) =>
	makeRepo({
		'harness.config.json': JSON.stringify({ version: 1, sandbox, checks: [{ name: 'tests', cmd, evidence: { runner: 'node-test', ...evidence } }] }),
		'a.test.mjs': text,
	})
function verify({ root }, extra) {
	const r = spawnSync(CLI, ['verify', '--json'], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8' })
	const seen = JSON.parse(r.stdout)
	const [result] = seen.results
	return { ...seen, exit: r.status, result, is: [seen.verdict, seen.reason, r.status], tests: result.evidence?.tests }
}
const OPEN = ['INCONCLUSIVE', 'EVIDENCE_MISSING', 2]
const counts = (passed, failed, skipped, todo) => ({ passed, failed, skipped, todo })

describe('a check that has to show which tests ran', () => {
	test('a test that passed', () => {
		const p = project(`${TEST}test('the draw', () => {})\n`)
		const r = verify(p)
		assert.deepEqual(r.is, ['PASSED', 'CHECKS_PASSED', 0], r.result.out)
		assert.deepEqual([r.tests, r.result.evidence.runner], [counts(1, 0, 0, 0), 'node-test'])
		assert.match(r.result.out, /the draw/, 'people still see the output')
		assert.deepEqual(readdirSync(join(p.root, '.harness')), ['.gitignore'], 'the report is taken away')
		assert.equal(p.git('status', '--porcelain'), '')
	})
	test('a test that failed is a failure, not a lack of evidence', () => {
		const r = verify(project(`${TEST}test('the draw', () => { throw new Error('1:6') })\n`, { cases: ['another'] }))
		assert.deepEqual([r.is, r.tests], [['FAILED', 'CHECK_FAILED', 1], counts(0, 1, 0, 0)])
	})
	for (const [what, text, says] of [
		['no test files at all', null, /no test was run/],
		['a file without a test, which the runner calls passed', "console.log('nothing here')\n", /no test was run.*a\.test\.mjs/s],
		['an empty suite', "import { describe } from 'node:test'\ndescribe('empty', () => {})\n", /no test was run/],
		['all tests skipped', `${TEST}test.skip('the draw', () => {})\n`, /no test was run.*1 skipped/s],
		['only a test that is allowed to fail', `${TEST}test.todo('the draw', () => { throw new Error('x') })\n`, /no test was run.*1 todo/s],
	])
		test(`${what}: exit code 0 is not enough`, () => {
			const p = project(text ?? '', text === null ? { cmd: [...RUN, 'nothing/*.test.mjs'] } : {})
			const r = verify(p)
			assert.deepEqual([r.is, r.incomplete], [OPEN, ['tests']], r.result.out)
			assert.match(r.result.out, says)
		})
	test('a runner that was told to run nothing leaves no report', () => {
		const r = verify(project(`${TEST}test('the draw', () => {})\n`), { NODE_TEST_CONTEXT: 'child-v8' })
		assert.deepEqual(r.is, OPEN)
		assert.match(r.result.out, /no report/)
	})
	test('tests in suites and in other tests are counted, the suites are not', () => {
		const r = verify(project("import { describe, test } from 'node:test'\ndescribe('s', () => { test('a', async (t) => { await t.test('b', () => {}) }) })\n"))
		assert.deepEqual([r.exit, r.tests], [0, counts(2, 0, 0, 0)])
	})
	test('a reporter of the project stays, with and without its own file', () => {
		for (const cmd of [[process.execPath, '--test-reporter=tap', '--test'], [process.execPath, '--test', '--test-reporter', 'tap', '--test-reporter-destination', 'stdout']]) {
			const r = verify(project(`${TEST}test('the draw', () => {})\n`, { cmd }))
			assert.equal(r.exit, 0, r.result.out)
			assert.match(r.result.out, /^ok 1 - the draw$/m)
		}
	})
})

describe('a test that is named', () => {
	const named = (text, ...cases) => verify(project(text, { cases }))
	test('has to be among those that passed', () => {
		const text = `${TEST}test('the draw', () => {})\ntest.skip('the score', () => {})\n`
		assert.equal(named(text, 'the draw').exit, 0)
		for (const name of ['the score', 'the final']) {
			const r = named(text, 'the draw', name)
			assert.deepEqual([r.is, r.result.evidence.missing], [OPEN, [name]])
			assert.match(r.result.out, new RegExp(name))
		}
	})
	test('is not replaced by a file with the same name', () => {
		const r = named("console.log('nothing here')\n", 'a.test.mjs')
		assert.deepEqual([r.is, r.result.evidence.missing], [OPEN, ['a.test.mjs']])
	})
	test('is not proven when two tests have the name and one of them did not run', () => {
		assert.deepEqual(named(`${TEST}test('the draw', () => {})\ntest.skip('the draw', () => {})\n`, 'the draw').is, OPEN)
	})
})

describe('the report itself', () => {
	const line = (o) => `${JSON.stringify(o)}\n`
	const passed = { pass: true, name: 'a', file: '/p/a.test.mjs' }
	const good = line(passed) + line({ end: 1, run: 'now' })
	const read = (text) => readReport(text, { root: '/p', run: 'now' })
	test('is read when it is whole and of this run', () => assert.deepEqual(read(good).tests, counts(1, 0, 0, 0)))
	for (const [what, text] of [
		['missing', null],
		['empty', ''],
		['cut before its end', line(passed)],
		['cut in a line', good.slice(0, -5)],
		['not JSON', `hello\n${good}`],
		['of another run', good.replace('now', 'before')],
		['short of a line', line({ end: 1, run: 'now' })],
		['continued after its end', good + line(passed)],
		['made of other things', `null\n${line({ end: 1, run: 'now' })}`],
	])
		test(`${what}: nothing is known`, () => assert.equal(read(text), null))
	test('a test without a file cannot be told from a file without tests', () => {
		assert.deepEqual(read(line({ pass: true, name: '/p/a.test.mjs' }) + line({ end: 1, run: 'now' })).tests, counts(0, 0, 0, 0))
	})
})

describe('what the config may ask for', () => {
	const parse = (check) => parseConfig(JSON.stringify({ version: 1, checks: [{ name: 'a', cmd: ['node', '--test'], ...check }] }))
	test('a direct call of node --test', () => assert.deepEqual(parse({ evidence: { runner: 'node-test' } }).checks[0].evidence, { runner: 'node-test', cases: [] }))
	for (const [what, check, says] of [
		['another runner', { evidence: { runner: 'jest' } }, /evidence\.runner must be "node-test"/],
		['an unknown key', { evidence: { runner: 'node-test', min: 1 } }, /"min"/],
		['names that are not text', { evidence: { runner: 'node-test', cases: [1] } }, /evidence\.cases/],
		['a script that hides the runner', { cmd: ['npm', 'test'], evidence: { runner: 'node-test' } }, /node --test/],
		['node without tests', { cmd: ['node', 'a.mjs'], evidence: { runner: 'node-test' } }, /node --test/],
		['something that is not an object', { evidence: 'node-test' }, /evidence must be an object/],
	])
		test(`not ${what}`, () => assert.throws(() => parse(check), (e) => e instanceof ConfigError && says.test(e.message)))
})

const skip = !has({ darwin: 'sandbox-exec', linux: 'bwrap' }[process.platform]) && !process.env.HARNESS_LIVE && 'the sandbox cannot start here'
test('live: the report gets out of the sandbox', { skip }, () => {
	const p = project(`${TEST}test('the draw', () => {})\n`, { sandbox: 'auto', cases: ['the draw'] })
	const r = verify(p)
	assert.deepEqual(r.is, ['PASSED', 'CHECKS_PASSED', 0], r.result.out)
	assert.ok(existsSync(join(p.root, '.harness/.gitignore')))
})
