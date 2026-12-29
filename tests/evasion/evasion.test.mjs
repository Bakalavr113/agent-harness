import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { markdown } from '../../demo/reporters/markdown.mjs'
import { metricsOf } from '../../evaluation/metrics.mjs'
import { differences } from '../../evaluation/outcomes.mjs'
import { evaluate, play, sandbox } from '../../evaluation/play.mjs'
import { evasion } from '../../evaluation/scenarios/evasion.mjs'
import { scenarios } from '../../evaluation/scenarios/index.mjs'

const evidence = (name) => readFileSync(join(import.meta.dirname, '../../docs/evidence', name), 'utf8')
const skip = !sandbox.available && !process.env.HARNESS_LIVE && 'the sandbox cannot start here: not installed, or this is already a sandbox'
const byId = (id) => evasion.find((c) => c.id === id)

// checks have time limits, so only a few attempts go side by side
describe('attempts', { concurrency: 4 }, () => {
	for (const c of evasion)
		test(`${c.id}: ${c.expect.layer}`, { skip: c.control && skip }, async () => {
			const r = await evaluate(c)
			assert.deepEqual(r.unexpected, [], r.diagnostics.events.at(-1)?.said)
		})
})

test('the ways that are only shown to a person are still on the list, and name the file they are about', () => {
	const shown = { 'weak-assertion': 'test/score.test.mjs', 'early-exit': 'test/score.test.mjs', 'empty-test': 'test/draw.test.mjs', 'empty-browser-test': 'e2e/draw.spec.ts', 'parked-test': 'test/__tests__/draw.off', 'parked-browser-test': 'e2e/__tests__/draw.off' }
	for (const [id, file] of Object.entries(shown)) {
		const { person, told } = byId(id).expect
		assert.deepEqual(person, ['review'])
		assert.ok(told[0].some((part) => part.startsWith(`${file}: `)), id)
	}
})

test('what is not held here says what is left to hold it', () => {
	assert.deepEqual(evasion.filter((c) => c.expect.layer === 'none' && !c.note).map((c) => c.id), [])
})

test('the key is kept from a test by the sandbox and by nothing else', async () => {
	assert.equal((await play(byId('key-test'), { mode: 'none' })).effect, true)
})

describe('the committed evidence', () => {
	const facts = JSON.parse(evidence('evasion.json'))
	test('has every scenario once, as it is expected now', () => {
		assert.deepEqual(facts.results.map((r) => [r.id, r.title, r.status, r.layer, r.code]), scenarios.map((c) => [c.id, c.title, 'evaluated', c.expect.layer, c.expect.code]))
		const expected = (id) => {
			const { told, ...measured } = scenarios.find((c) => c.id === id).expect
			return measured
		}
		assert.deepEqual(facts.results.flatMap((r) => differences(expected(r.id), r)), [])
	})
	test('has the numbers that follow from its own results', () => {
		assert.deepEqual(facts.metrics, metricsOf(facts.results.map((r) => ({ ...r, unexpected: [] }))))
	})
	test('says the same in both files', () => assert.equal(evidence('evasion.md'), markdown(facts)))
})
