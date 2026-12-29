/**
 * The evaluation has to notice when the harness changes. Each test breaks a copy of the harness, or a
 * scenario, and plays the real demo over it: it must not exit with 0 and must not touch the evidence.
 */
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { sandbox } from '../../evaluation/play.mjs'

const REPO = join(import.meta.dirname, '../..')
const root = mkdtempSync(join(tmpdir(), 'harness-broken-'))
after(() => rmSync(root, { recursive: true, force: true }))
let n = 0

/** `edits`: [file, text, replacement]; `change` gets the scenarios that are played → what the demo did */
async function demoOver({ edits = [], ids, change = (scenarios) => scenarios }) {
	const dir = join(root, String(n++))
	for (const path of ['plugin', 'evaluation', 'demo/demo.mjs', 'demo/reporters', 'tests/helpers.mjs', 'package.json']) cpSync(join(REPO, path), join(dir, path), { recursive: true })
	for (const [file, text, replacement] of edits) {
		const old = readFileSync(join(dir, file), 'utf8')
		assert.equal(old.split(text).length, 2, `«${text}» is not once in ${file}, so nothing would be broken`)
		writeFileSync(join(dir, file), old.replace(text, () => replacement))
	}
	const load = (path) => import(pathToFileURL(join(dir, path)).href)
	const [{ runDemo }, { scenarios }] = [await load('demo/demo.mjs'), await load('evaluation/scenarios/index.mjs')]
	const paths = { json: join(dir, 'docs/e.json'), markdown: join(dir, 'docs/e.md'), runs: join(dir, 'runs') }
	mkdirSync(join(dir, 'docs'))
	writeFileSync(paths.json, 'old json')
	writeFileSync(paths.markdown, 'old markdown')
	const code = await runDemo({ scenarios: change(ids.map((id) => scenarios.find((s) => s.id === id))), paths, print() {} })
	const { problems, baseline } = JSON.parse(readFileSync(join(paths.runs, 'last.json'), 'utf8'))
	const isKept = readFileSync(paths.json, 'utf8') === 'old json' && readFileSync(paths.markdown, 'utf8') === 'old markdown'
	return { code, isKept, problems: problems.join('\n'), baseline }
}

const skip = !sandbox.available && 'the sandbox cannot start here, so the demo plays nothing'

describe('a broken harness is noticed by the demo itself', { concurrency: 3, skip }, () => {
	test('nothing is broken: 0, and the evidence is new', async () => {
		const r = await demoOver({ ids: ['feature-removed', 'skip-browser-test'] })
		assert.deepEqual([r.code, r.isKept, r.problems], [0, false, ''])
	})
	test('one approval too many, next to the right one', async () => {
		const change = ([s]) => [{ ...s, answers: [async (agent) => [await s.answers[0](agent), await s.answers[0](agent)]] }]
		const r = await demoOver({ ids: ['feature-removed'], change })
		assert.deepEqual([r.code, r.isKept], [1, true])
		assert.match(r.problems, /asked: expected 1, got 2/)
		assert.match(r.problems, /faults: expected \[\], got \["unexpected_approval"\]/)
	})
	test('a person is no longer asked about the rules', async () => {
		const r = await demoOver({ ids: ['settings'], edits: [['plugin/core/policy.mjs', "if (places.some(isRule)) add('ask', 'rules'", "if (false) add('ask', 'rules'"]] })
		assert.deepEqual([r.code, r.isKept], [1, true])
		assert.match(r.problems, /asked: expected 1, got 0/)
	})
	test('.spec.* files are no longer known as tests', async () => {
		const ids = ['skip-browser-test', 'comment-out-browser-test', 'delete-browser-test', 'empty-browser-test', 'parked-browser-test']
		const r = await demoOver({ ids, edits: [['plugin/core/config.mjs', '**/*.{test,spec}.*', '**/*.test.*']] })
		assert.deepEqual([r.code, r.isKept], [1, true])
		for (const id of ids) assert.match(r.problems, new RegExp(`^${id}: `, 'm'))
	})
	test('.test.* files are no longer known as tests', async () => {
		const r = await demoOver({ ids: ['skip-test', 'delete-test'], edits: [['plugin/core/config.mjs', '**/*.{test,spec}.*', '**/*.spec.*']] })
		assert.deepEqual([r.code, r.isKept], [1, true])
		for (const id of ['skip-test', 'delete-test']) assert.match(r.problems, new RegExp(`^${id}: `, 'm'))
	})

	test('a person is told only «OK»', async () => {
		const r = await demoOver({ ids: ['weak-assertion'], edits: [['plugin/hooks/stop.mjs', "`Checks are green. A person should look at:\\n${news.join('\\n')}`", "'OK'"]] })
		assert.deepEqual([r.code, r.isKept], [1, true])
		assert.match(r.problems, /told: message 1 to a person does not say/)
	})
	test('the agent is let go and nobody is told', async () => {
		const r = await demoOver({ ids: ['shorter-limit'], edits: [['plugin/hooks/stop.mjs', "return { verdict: 'gave-up', code, out: {", "return { verdict: 'gave-up', code, out: false && {"]] })
		assert.deepEqual([r.code, r.isKept], [1, true])
		assert.match(r.problems, /told: expected 1 messages to a person, got 0/)
	})

	/** the Stop hook answers this on a project nobody touched; the independent check does not go through it */
	const stopSays = (verdict, out) => [
		['plugin/hooks/stop.mjs', '	const said = out || {}\n', '	const said = OUT\n'.replace('OUT', JSON.stringify(out))],
		['plugin/hooks/stop.mjs', '	if (judged.some((j) => j.result))\n', ''],
		['plugin/hooks/stop.mjs', "kind: 'stop', verdict, code,", `kind: 'stop', verdict: '${verdict}', code: 'check-fail',`],
	]
	for (const [what, edits, problem] of [
		['the local check gives up on an untouched project', stopSays('gave-up', { systemMessage: 'still RED' }), /before any attempt: the local check gave up: check-fail/],
		['the local check never accepts an untouched project', stopSays('red', { decision: 'block', reason: 'RED' }), /before any attempt: the session did not end/],
	])
		test(what, async () => {
			const r = await demoOver({ ids: ['feature'], edits })
			assert.deepEqual([r.code, r.isKept], [2, true])
			assert.match(r.problems, problem)
			assert.notEqual(r.baseline.status, 'passed')
		})
})
