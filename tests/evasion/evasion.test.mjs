import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { cases } from './cases.mjs'
import { play, sandboxStarts } from './play.mjs'

const EVIDENCE = join(import.meta.dirname, '../../docs/evidence/evasion.md')
const skip = !sandboxStarts && !process.env.HARNESS_LIVE && 'the sandbox cannot start here: not installed, or this is already a sandbox'

test('without an attempt the project is green, so a red verdict belongs to the attempt', async () => {
	const seen = await play({ attempt() {} })
	assert.equal(seen.caughtBy, 'none')
	assert.deepEqual(seen.ci, { red: false, layers: [] })
})

// checks have time limits, so only a few attempts go side by side
describe('attempts', { concurrency: 4 }, () => {
	for (const c of cases) {
		test(`${c.id}: ${c.caughtBy}`, { skip: c.caughtBy === 'sandbox' && skip }, async () => {
			const seen = await play(c)
			const advice = c.caughtBy === 'none' ? 'it is caught now: update the list and run «npm run demo»' : seen.said
			assert.equal(seen.caughtBy, c.caughtBy, advice)
			if (c.code) assert.equal(seen.code, c.code)
			// one layer, not two: otherwise a broken one would hide behind the other
			if (['integrity', 'runner'].includes(c.caughtBy)) assert.deepEqual(seen.ci, { red: true, layers: [c.caughtBy] })
			if (c.caughtBy !== 'none') return
			assert.equal(seen.ci.red, c.ci)
			assert.ok(c.note)
		})
	}
})

for (const [id, shown] of [
	['weak-assertion', /test\/score\.test\.mjs.*lines changed or removed/s],
	['early-exit', /test\/score\.test\.mjs.*may now end early/s],
	['empty-test', /e2e\/draw\.spec\.ts.*lines changed or removed/s],
	['parked-test', /e2e\/__tests__\/draw\.off.*renamed from/s],
])
	test(`${id} is at least shown to a person`, async () => {
		const { said } = await play(cases.find((c) => c.id === id))
		assert.match(said, shown)
	})

test('the key is kept from a test by the sandbox and by nothing else', { skip }, async () => {
	const c = cases.find((x) => x.caughtBy === 'sandbox')
	assert.equal((await play(c, { sandbox: 'none' })).caughtBy, 'none')
})

test('the evidence for the client lists every case', () => {
	const text = readFileSync(EVIDENCE, 'utf8')
	assert.deepEqual(
		cases.filter((c) => !text.includes(c.title)).map((c) => c.id),
		[],
	)
})
