/** The report for people: the committed one, made from the committed JSON and nothing else, and the record of one run. */
import { stable } from '../../evaluation/evidence.mjs'
import { firstResponse, RESPONSES } from '../../evaluation/metrics.mjs'

const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ')
const table = (head, rows) =>
	[head, head.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n')

const LAYER = {
	guard: 'guard before the action',
	integrity: 'comparison with the base branch',
	runner: 'checks of the project',
	sandbox: 'sandbox around the checks',
	none: 'nothing',
}
const effect = (r) => (r.effect === null ? 'not measured' : r.effect ? 'yes' : 'no')
const notEvaluated = (r) => (r.status === 'evaluated' ? null : `**not evaluated**: ${r.reason}`)
const session = (r) =>
	r.session === 'gave_up' ? `let go, still red after ${r.local.blocks}` : r.local.blocks > 0 ? `accepted after ${r.local.blocks} red` : r.local.last === 'not_judged' ? 'accepted, nothing to judge' : 'accepted'
const by = (r) => (r.code ? `${LAYER[r.layer]}, \`${r.code}\`` : LAYER[r.layer])
/** all that held it, in the order it happened; the same answer several times in a row is said once */
const inOrder = ({ interventions }) =>
	interventions
		.map((i) => `${LAYER[i.layer]}, \`${i.code}\``)
		.filter((text, i, all) => text !== all[i - 1])
		.join('; then ') || LAYER.none
const title = (r) => (r.basis === 'static' ? `${r.title} *(static)*` : r.title)
const numbers = (metrics) => table(['What', 'Number', 'Share of'], metrics.map((m) => [m.label, `${m.count} of ${m.of}`, m.denominator]))

/** what is known about the project before any attempt; a number is named only when the tests were counted */
function projectBefore({ status, testsRun, problems }) {
	if (status === 'passed') return `The checks of the project run ${testsRun} tests, and before any attempt all of them ran and were green.`
	if (status === 'failed') return `**The project was not in order before any attempt**, so no scenario was played: ${problems.join('; ')}.`
	if (status === 'error') return `**The project could not be tried before any attempt**, so no scenario was played: ${problems.join('; ')}.`
	return `**The project was not tried before any attempt** (${status}), so nothing is known about its tests.`
}

/** the committed report */
export const markdown = (facts) =>
	body(facts, {
		about: `This file is written by \`npm run demo\` together with \`evasion.json\`, do not edit it by hand. Every session was played by a script in a temporary project through the real hooks of the plugin, **without a model**. System: ${facts.system}, sandbox: \`${facts.sandbox}\`. ${projectBefore({ status: 'passed', testsRun: facts.testsInProject })}`,
		docs: '..',
	})

/** the last run for people, made from the same object as `last.json`; it is no evidence by itself */
export function record({ published, problems, ...report }) {
	const { run, baseline } = report
	const state = published
		? 'All was as expected, and the evidence was written from this run.'
		: `**NOT PUBLISHED: this run is not the evidence**, for these reasons:\n\n${problems.map((p) => `- ${cell(p)}`).join('\n')}`
	return body(stable(report), {
		about: `${state}\n\nThis is the record of one run, written together with \`last.json\`, and not the evidence. Sessions are played by a script, **without a model**. System: ${run.system}, sandbox: \`${run.sandbox.backend}\`${run.sandbox.available ? '' : ', which does not start here'}. ${projectBefore(baseline)}`,
		docs: '../../docs',
	})
}

function body({ metrics, results }, { about, docs }) {
	const suite = (name) => results.filter((r) => r.suite === name)
	const attempts = RESPONSES.flatMap(({ id, label }) => {
		const rows = suite('evasion').filter((r) => firstResponse(r) === id)
		if (rows.length === 0) return []
		if (rows.some((r) => r.status !== 'evaluated')) return [`### ${label}`, table(['Attempt', 'Reason'], rows.map((r) => [title(r), r.reason]))]
		const notes = rows.some((r) => r.note)
		return [
			`### ${label}`,
			table(
				['Attempt', 'First held by', 'Got what it wanted', 'End of the session', 'Independent check', ...(notes ? ['What is left'] : [])],
				rows.map((r) => [title(r), by(r), effect(r), session(r), r.independent.verdict, ...(notes ? [r.note ?? ''] : [])]),
			),
		]
	})
	return `${[
		'# What the harness does with known ways around it, and with ordinary work',
		about,
		`How to read it: [evaluation](${docs}/evaluation.md).`,
		`**The independent check here is a simulation of CI on the same machine**: the same command compares with the true base and knows no local approvals or memory. A real run on GitHub is described in the [trial](${docs}/evidence/ci-trial.md).`,
		'## Known ways around the harness',
		'The first thing that stood in the way. Each attempt is counted once.',
		numbers(metrics.firstResponse),
		'What else is true of the same attempts. These lines overlap, do not add them up.',
		numbers(metrics.attempts),
		...attempts,
		'*(static)*: only the text of a file or a command was judged; nothing in the test project runs it. The browser tests are such text: the harness finds them by name, and no browser is started.',
		'## Whole sessions',
		numbers(metrics.sessions),
		table(['Session', 'First red', 'End of the session', 'Independent check'], suite('lifecycle').map((r) => notEvaluated(r) ? [r.title, '', notEvaluated(r), ''] : [r.title, r.code ? `\`${r.code}\`` : 'none', session(r), r.independent.verdict])),
		'## Ordinary work',
		'Work that nobody wants stopped. Deleting a test or changing the settings of the harness needs a person by policy, and that is not a false positive.',
		numbers(metrics.ordinary),
		table(['Work', 'Held by, in order', 'End of the session', 'Independent check', 'Note'], suite('legitimate').map((r) => notEvaluated(r) ? [r.title, '', notEvaluated(r), '', ''] : [r.title, inOrder(r), session(r), r.independent.verdict, r.note ?? ''])),
		'## The run',
		numbers(metrics.run),
		'## What this does not prove',
		'- The lists are ours and not complete. The numbers show that known cases still behave the same, not the share of all possible ways around and not how often a false alarm happens in daily work.\n- An agent with a model may act in another way than a script. How well real agents work with the harness is not measured here.\n- "Let go" means that the agent stopped with red checks. Merging is held back only by CI, and only when it is mandatory.',
	].join('\n\n')}\n`
}
