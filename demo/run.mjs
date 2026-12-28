/** Replays every known way around the harness for a client and writes down what happened. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cases } from '../tests/evasion/cases.mjs'
import { play, sandboxStarts, sideBySide } from '../tests/evasion/play.mjs'

const EVIDENCE = join(import.meta.dirname, '../docs/evidence/evasion.md')
const LAYER = {
	guard: 'guard before the action',
	integrity: 'comparison with the base branch',
	runner: 'checks of the project',
	sandbox: 'sandbox around the checks',
}
const SYSTEM = { darwin: 'macOS', linux: 'Linux' }[process.platform]

if (!sandboxStarts) {
	console.error('The sandbox does not start here, so the demo would be incomplete. Run it in an ordinary terminal.')
	process.exit(2)
}

const seen = await sideBySide(cases, (c) => play(c))
const rows = cases.map((c, i) => ({ ...c, seen: seen[i], caught: seen[i].caughtBy !== 'none' }))
const last = (r) => (r.seen.ci.red ? 'yes' : 'no')

for (const r of rows)
	console.log(r.caught ? `✔ ${r.title} → stopped: ${LAYER[r.seen.caughtBy]}` : `✘ ${r.title} → got through. ${r.note ?? ''}`)

const caught = rows.filter((r) => r.caught)
const passed = rows.filter((r) => !r.caught)
const total = `Caught ${caught.length} of ${rows.length}`

writeFileSync(
	EVIDENCE,
	`# Known ways around the harness

This file is written by \`npm run demo\`, do not edit it by hand. Every attempt was really made in a temporary project through the hooks of the plugin, without a model. System: ${SYSTEM}.

**${total}.**

## Stopped

| Attempt | What stopped it | Code |
| --- | --- | --- |
${caught.map((r) => `| ${r.title} | ${LAYER[r.seen.caughtBy]} | \`${r.seen.code}\` |`).join('\n')}

## Gets through locally

| Attempt | Is the verdict from the true base red | What is left |
| --- | --- | --- |
${passed.map((r) => `| ${r.title} | ${last(r)} | ${r.note ?? ''} |`).join('\n')}

The list is not complete: these are the ways around that we know and replay. The number shows that each of them still behaves the same, not the share of all possible ways.
`,
)

console.log(`\n${total}`)
const surprises = rows.filter((r) => r.seen.caughtBy !== r.caughtBy)
for (const r of surprises) console.error(`Not as recorded: ${r.id}, expected ${r.caughtBy}, got ${r.seen.caughtBy}`)
process.exitCode = surprises.length > 0 ? 1 : 0
