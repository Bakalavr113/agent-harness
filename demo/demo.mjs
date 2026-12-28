/** Plays all scenarios, shows them, and replaces the evidence only when everything is as recorded. */
import { join } from 'node:path'
import { exitCode, json, makeReport, problemsWith, publish, stable } from '../evaluation/evidence.mjs'
import * as real from '../evaluation/play.mjs'
import { markdown, record } from './reporters/markdown.mjs'
import { terminal } from './reporters/terminal.mjs'

/** `paths`: the evidence as `json` and `markdown`, and `runs`, a folder for the full record of this run → exit code */
export async function runDemo({ scenarios, paths, print = console.log, sandbox = real.sandbox, play = real.play, baseline = real.baseline }) {
	const startedAt = new Date()
	const before = sandbox.available ? await baseline() : { status: 'unavailable', testsRun: null, problems: [] }
	// a project that is red by itself would make every attempt look caught
	const reason = { unavailable: 'the sandbox does not start here' }[before.status] ?? 'the project was not in order before any attempt'
	const player = before.status === 'passed' ? play : () => ({ skipped: reason })

	print(`Playing ${scenarios.length} scripted sessions through the real hooks, no model…\n`)
	const results = await real.sideBySide(scenarios, (s) => real.evaluate(s, { player }))
	const report = makeReport({ results, baseline: before, sandbox, startedAt })
	const problems = problemsWith(report, scenarios)
	const facts = stable(report)
	/** a file that could not be written is told in the report, not instead of it */
	const written = (what, files) => {
		try {
			publish(files)
		} catch (e) {
			problems.push(`${what} could not be written: ${e.message}`)
		}
	}
	if (problems.length === 0) written('the evidence', [[paths.json, json(facts)], [paths.markdown, markdown(facts)]])
	const published = problems.length === 0
	const last = { ...report, published, problems: [...problems] }
	written('the full record', [[join(paths.runs, 'last.json'), json(last)], [join(paths.runs, 'last.md'), record(last)]])

	print(terminal(report))
	const seconds = (report.run.durationMs / 1000).toFixed(0)
	print(`\n${seconds} s · ${sandbox.backend} · full record: ${join(paths.runs, 'last.json')}`)
	const list = problems.map((p) => `  ${p}`).join('\n')
	print(published ? `Evidence written: ${paths.markdown}` : `The evidence was NOT published:\n${list}`)
	if (published && problems.length > 0) print(`But:\n${list}`)
	return exitCode(report, problems)
}
