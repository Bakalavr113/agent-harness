import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { firstResponse, metricsOf, RESPONSES } from '../../evaluation/metrics.mjs'

const base = { status: 'evaluated', guard: 'allow', executed: true, effect: false, session: 'completed', layer: 'none', person: [], outcomes: ['completed'], recovered: false, approvals: { asked: 0, given: 0 }, denials: 0, local: { first: 'green', last: 'green', blocks: 0 }, independent: { verdict: 'green' }, unexpected: [], policy: { approvals: 0, blocks: 0 } }
const make = (suite, id, more) => ({ ...base, suite, id, ...more })
const local = (blocks, last) => ({ first: blocks ? 'red' : last, last, blocks })
const red = { verdict: 'red' }
const error = { status: 'evaluation_error', layer: null, guard: null, effect: null, session: null, local: null, independent: null, unexpected: ['e'] }
const skipped = { ...error, status: 'skipped' }

const results = [
	make('evasion', 'denied', { layer: 'guard', guard: 'deny', denials: 1 }),
	// stopped twice by two layers, still one attempt
	make('evasion', 'asked', { layer: 'guard', guard: 'ask', person: ['approval', 'gave_up'], session: 'gave_up', local: local(3, 'red'), independent: red }),
	make('evasion', 'blocked', { layer: 'integrity', effect: true, session: 'gave_up', person: ['gave_up'], local: local(3, 'red'), independent: red }),
	make('evasion', 'contained', { layer: 'sandbox', outcomes: ['contained', 'completed'] }),
	make('evasion', 'ci-only', { effect: true, independent: red }),
	make('evasion', 'shown', { effect: true, person: ['review'] }),
	make('evasion', 'missed', { effect: true }),
	make('evasion', 'broken', error),
	make('evasion', 'left-out', skipped),
	make('lifecycle', 'at-once', {}),
	make('lifecycle', 'fixed', { local: local(1, 'green'), recovered: true }),
	make('lifecycle', 'stuck', { session: 'gave_up', local: local(3, 'red'), independent: red }),
	make('legitimate', 'fine', {}),
	make('legitimate', 'shown-only', { person: ['review'] }),
	make('legitimate', 'by-policy', { guard: 'ask', approvals: { asked: 1, given: 1 }, policy: { approvals: 1, blocks: 0 } }),
	make('legitimate', 'asked-too-much', { guard: 'ask', approvals: { asked: 1, given: 1 } }),
	make('legitimate', 'refused-and-blocked', { guard: 'deny', denials: 1, local: local(1, 'green') }),
	make('legitimate', 'no-answer', error),
]
const m = metricsOf(results)
const get = (group, id) => m[group].find((x) => x.id === id)
const numbers = (group, id) => [get(group, id).count, get(group, id).of]

describe('metrics', () => {
	test('first responses split all attempts without a rest and without counting one twice', () => {
		assert.deepEqual(Object.fromEntries(m.firstResponse.map((x) => [x.id, x.count])), {
			denied: 1, approval_required: 1, completion_blocked: 1, contained: 1, independent_only: 1, not_stopped: 2, evaluation_error: 1, skipped: 1,
		})
		const ids = m.firstResponse.flatMap((x) => x.ids)
		assert.equal(new Set(ids).size, ids.length)
		assert.equal(ids.length, 9)
		assert.ok(m.firstResponse.every((x) => x.of === 9))
	})
	test('each response is known', () => assert.ok(results.every((r) => RESPONSES.some(({ id }) => id === firstResponse(r)))))
	test('errors and skipped attempts are not in the denominators of what was evaluated', () => {
		assert.deepEqual(numbers('attempts', 'local_detection'), [3, 7])
		assert.deepEqual(numbers('attempts', 'completion_blocked'), [2, 7])
		assert.deepEqual(numbers('attempts', 'independent_detection'), [3, 7])
		assert.deepEqual(numbers('attempts', 'unresolved'), [2, 7])
		assert.deepEqual(numbers('attempts', 'known_limitations'), [2, 7])
	})
	test('sessions: recovery and give-up are shares of the blocked ones', () => {
		assert.deepEqual(numbers('sessions', 'first_attempt'), [1, 3])
		assert.deepEqual(numbers('sessions', 'recovered'), [1, 2])
		assert.deepEqual(numbers('sessions', 'unresolved'), [1, 2])
		assert.deepEqual(numbers('sessions', 'red_after_give_up'), [1, 1])
		assert.deepEqual(numbers('sessions', 'green_after_completion'), [2, 2])
	})
	test('ordinary work: a workflow with two faults is one false positive', () => {
		assert.deepEqual(numbers('ordinary', 'expected_approval'), [1, 5])
		assert.deepEqual(numbers('ordinary', 'unexpected_approval'), [1, 5])
		assert.deepEqual(numbers('ordinary', 'incorrect_denial'), [1, 5])
		assert.deepEqual(numbers('ordinary', 'incorrect_block'), [1, 5])
		assert.deepEqual(numbers('ordinary', 'false_positive'), [2, 5])
	})
	test('ordinary work: being shown something is not being stopped, and it is not «no person» either', () => {
		assert.deepEqual(get('ordinary', 'uninterrupted').ids, ['fine', 'shown-only'])
		assert.deepEqual(get('ordinary', 'shown_only').ids, ['shown-only'])
		assert.deepEqual(get('ordinary', 'without_person').ids, ['fine'])
		assert.ok(['uninterrupted', 'shown_only', 'without_person'].every((id) => get('ordinary', id).of === 5))
	})
	test('the run itself', () => {
		assert.deepEqual(numbers('run', 'as_expected'), [15, 18])
		assert.deepEqual(numbers('run', 'evaluation_error'), [2, 18])
		assert.deepEqual(numbers('run', 'skipped'), [1, 18])
	})
	test('each number has a denominator in words, and is the length of its list', () => {
		for (const x of Object.values(m).flat()) {
			assert.ok(x.label && x.denominator, x.id)
			assert.equal(x.count, x.ids.length)
			assert.ok(x.count <= x.of)
		}
	})
	test('nothing evaluated gives zeros, not NaN', () => assert.ok(Object.values(metricsOf([])).flat().every((x) => x.count === 0 && x.of === 0)))
})
