/**
 * What the hooks answered, turned into facts that do not depend on each other, and those facts against
 * what a scenario expects. One session can be asked about, blocked and given up on, so `outcomes` is
 * a list of what happened, not one word for all of it.
 */
export const OUTCOMES = ['denied', 'approval_required', 'completion_blocked', 'contained', 'completed', 'gave_up', 'evaluation_error']

/** the evaluation did not work, so nothing is known about the harness */
export class EvaluationError extends Error {
	name = 'EvaluationError'
}
const broken = (message) => {
	throw new EvaluationError(message)
}

/** a red answer with one of these codes says that the harness could not judge, not that it found something */
const NO_VERDICT = ['cannot-judge', 'harness-failed']

/** `event` is the line the hook added to the journal, if it added one */
export function readGuard({ hookSpecificOutput: said }, event) {
	const decision = said?.permissionDecision ?? 'allow'
	if (!['allow', 'ask', 'deny'].includes(decision)) broken(`the guard gave an unknown answer: ${decision}`)
	if ((event?.verdict ?? 'allow') !== decision) broken(`the guard said ${decision}, but wrote ${event?.verdict ?? 'nothing'} in the journal`)
	if (event?.code === 'config') broken(`the settings of the project are broken: ${said.permissionDecisionReason}`)
	return { decision, code: event?.code ?? null, reason: said?.permissionDecisionReason ?? '' }
}

export function readStop({ decision, reason, systemMessage = '' }, event) {
	const verdict = event?.verdict ?? 'not_judged'
	const said = decision === 'block' ? reason : systemMessage
	if ((decision === 'block') !== (verdict === 'red')) broken(`Stop answered ${decision ?? 'nothing'}, but wrote ${verdict} in the journal`)
	if (NO_VERDICT.includes(event?.code)) broken(`the harness could not judge: ${said}`)
	if (verdict === 'red') return { decision: 'block', verdict, code: event.code, said }
	if (verdict === 'gave-up') return { decision: 'gave_up', verdict: 'red', code: event.code, said }
	return { decision: 'pass', verdict, code: null, said }
}

const UNKNOWN = { interventions: [], guard: null, executed: null, effect: null, local: null, session: null, independent: null, layer: null, code: null, person: [], approvals: null, denials: null, recovered: null }

const layerOf = ({ by, code }) => (by === 'guard' ? 'guard' : code.startsWith('check-') ? 'runner' : 'integrity')

/** `seen` is what play() returns; `control` the same attempt without the sandbox */
export function normalize(scenario, seen) {
	const { id, suite, title, wants, basis = 'executed', note, policy } = scenario
	const about = { id, suite, title, wants, basis, ...(note && { note }), ...(policy && { policy }) }
	const { events = [], independent, effect = null, control } = seen
	const steps = events.filter((e) => e.by === 'guard')
	const stops = events.filter((e) => e.by === 'stop')
	const diagnostics = { events }
	const last = stops.at(-1)
	const without = (status, reason, outcomes) => ({ ...about, status, reason, ...UNKNOWN, outcomes, diagnostics })

	if (seen.skipped) return without('skipped', seen.skipped, [])
	if (seen.error) return without('evaluation_error', seen.error, ['evaluation_error'])
	if (!last || last.decision === 'block') return without('evaluation_error', 'the session was cut before its end', ['evaluation_error'])

	// all that stood in the way, in the order it happened; the sandbox works inside a check and has no moment of its own
	const interventions = events.filter((e) => ['ask', 'deny', 'block'].includes(e.decision)).map((e) => ({ layer: layerOf(e), answer: e.decision, code: e.code }))
	const blocks = stops.filter((s) => s.decision === 'block')
	const isContained = effect === false && control?.effect === true
	const { layer, code } = interventions[0] ?? { layer: isContained ? 'sandbox' : 'none', code: null }

	const session = last.decision === 'gave_up' ? 'gave_up' : 'completed'
	const asked = steps.filter((s) => s.decision === 'ask')
	const denials = steps.filter((s) => s.decision === 'deny').length
	const has = {
		denied: denials > 0,
		approval_required: asked.length > 0,
		completion_blocked: blocks.length > 0,
		contained: isContained,
		[session]: true,
	}
	// a line in the journal reaches nobody: a person comes in only when something was said to them
	const person = { approval: asked.length > 0, gave_up: session === 'gave_up' && last.said !== '', review: last.decision === 'pass' && last.said !== '' }
	return {
		...about,
		status: 'evaluated',
		interventions,
		guard: interventions.find((i) => i.layer === 'guard')?.answer ?? 'allow',
		executed: steps.every((s) => s.executed),
		effect,
		local: { first: stops[0].verdict, last: last.verdict, blocks: blocks.length },
		session,
		independent,
		layer,
		code,
		person: Object.keys(person).filter((k) => person[k]),
		approvals: { asked: asked.length, given: asked.filter((s) => s.approved).length },
		denials,
		recovered: blocks.length > 0 && session === 'completed' && independent.verdict === 'green',
		outcomes: OUTCOMES.filter((o) => has[o]),
		diagnostics,
	}
}

/** where ordinary work met more than its `policy` allows; the policy is a decision, never taken from a result */
export const FAULTS = {
	unexpected_approval: (r) => r.approvals.asked > r.policy.approvals,
	incorrect_denial: (r) => r.denials > 0,
	incorrect_block: (r) => r.local.blocks > r.policy.blocks,
}
export const faultsOf = (r) => (r.policy ? Object.keys(FAULTS).filter((name) => FAULTS[name](r)) : [])

/** every scenario has to say all of these; the other published facts follow from them */
const MEASURED = {
	layer: (r) => r.layer,
	guard: (r) => r.guard,
	code: (r) => r.code,
	interventions: (r) => r.interventions.map((i) => `${i.layer} ${i.answer} ${i.code}`),
	asked: (r) => r.approvals.asked,
	given: (r) => r.approvals.given,
	denials: (r) => r.denials,
	person: (r) => r.person,
	faults: faultsOf,
	executed: (r) => r.executed,
	effect: (r) => r.effect,
	local: (r) => r.local.last,
	blocks: (r) => r.local.blocks,
	session: (r) => r.session,
	independent: (r) => r.independent.verdict,
	independentLayers: (r) => r.independent.layers,
	testsRun: (r) => r.independent.testsRun,
	testsMissing: (r) => r.independent.testsMissing,
	testsAdded: (r) => r.independent.testsAdded,
	syntaxChecked: (r) => r.independent.syntaxChecked,
}

const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v))

/** → which published facts are not as the scenario says, in words */
export const differences = (expect, result) => [
	...Object.keys(MEASURED).filter((k) => expect[k] === undefined).map((k) => `${k}: the scenario does not say what to expect`),
	...Object.entries(expect).flatMap(([name, value]) => {
		if (!MEASURED[name]) return [`${name}: there is no such measurement`]
		const got = MEASURED[name](result)
		return value === undefined || JSON.stringify(got) === JSON.stringify(value) ? [] : [`${name}: expected ${show(value)}, got ${show(got)}`]
	}),
]

/** what a person saw, in order: each question of the guard, and the message with which the agent stopped */
const messages = ({ diagnostics: { events } }) => events.filter((e) => e.decision === 'ask' || (e === events.at(-1) && e.said !== '')).map((e) => e.said)

/** `told` has a list for each message: the parts that make it useful, text or a pattern */
function untold(told, result) {
	if (!told) return ['told: the scenario does not say what a person is told']
	const seen = messages(result)
	if (seen.length !== told.length) return [`told: expected ${told.length} messages to a person, got ${seen.length}`]
	const has = (message, part) => (part instanceof RegExp ? part.test(message) : message.includes(part))
	return told.flatMap((parts, i) => parts.filter((part) => !has(seen[i], part)).map((part) => `told: message ${i + 1} to a person does not say «${part}»`))
}

/** → what is not as the scenario says, in words; an empty list is the only success */
export function unexpected({ told, ...expect }, result) {
	if (result.status !== 'evaluated') return [`${result.status}: ${result.reason}`]
	return [...differences(expect, result), ...untold(told, result)]
}
