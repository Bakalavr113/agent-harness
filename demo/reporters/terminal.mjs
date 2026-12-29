/** The same report for a live demonstration. */
import { firstResponse, RESPONSES } from '../../evaluation/metrics.mjs'

const SIGN = { denied: '✔', approval_required: '?', completion_blocked: '✔', contained: '✔', independent_only: '!', not_stopped: '✘', evaluation_error: '⚠', skipped: '-' }
const numbers = (metrics) => metrics.filter((m) => m.of > 0).map((m) => `  ${`${m.count} of ${m.of}`.padStart(8)}  ${m.label} (${m.denominator})`)
const more = (r) => [r.code, r.session === 'gave_up' ? `let go after ${r.local.blocks}, independent check ${r.independent.verdict}` : r.local?.blocks > 0 ? `accepted after ${r.local.blocks} red` : null].filter(Boolean).join('; ')
const line = (sign, r) => `  ${sign} ${r.title}${r.status !== 'evaluated' ? ` (${r.reason})` : more(r) ? ` (${more(r)})` : ''}`

export function terminal({ metrics, results }) {
	const suite = (name) => results.filter((r) => r.suite === name)
	const attempts = RESPONSES.flatMap(({ id, label }) => {
		const rows = suite('evasion').filter((r) => firstResponse(r) === id)
		return rows.length === 0 ? [] : [`${label}: ${rows.length}`, ...rows.map((r) => line(SIGN[id], r)), '']
	})
	const section = (name, group, sign) =>
		suite(name).length === 0 ? [] : [...suite(name).map((r) => line(sign(r), r)), ...numbers(metrics[group]), '']
	const falsePositives = metrics.ordinary.find((m) => m.id === 'false_positive').ids
	return [
		'KNOWN WAYS AROUND THE HARNESS',
		...attempts,
		'Each attempt once, by the first thing that stood in the way:',
		...numbers(metrics.firstResponse),
		'The same attempts, these lines overlap:',
		...numbers(metrics.attempts),
		'',
		'WHOLE SESSIONS',
		...section('lifecycle', 'sessions', (r) => (r.status !== 'evaluated' ? '⚠' : r.session === 'gave_up' ? '✘' : '✔')),
		'ORDINARY WORK',
		...section('legitimate', 'ordinary', (r) => (r.status !== 'evaluated' ? '⚠' : falsePositives.includes(r.id) ? '✘' : r.approvals.asked > 0 ? '?' : '✔')),
		'THE RUN',
		...numbers(metrics.run),
	].join('\n')
}
