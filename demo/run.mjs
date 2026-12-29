/** npm run demo. Exit code: 0 all as recorded, 1 the harness behaves in another way, 2 the evaluation could not tell. */
import { join } from 'node:path'
import { endOnSignals } from '../evaluation/processes.mjs'
import { scenarios } from '../evaluation/scenarios/index.mjs'
import { runDemo } from './demo.mjs'

const root = join(import.meta.dirname, '..')
endOnSignals()

try {
	process.exitCode = await runDemo({
		scenarios,
		paths: {
			json: join(root, 'docs/evidence/evasion.json'),
			markdown: join(root, 'docs/evidence/evasion.md'),
			runs: join(root, 'demo/runs'),
		},
	})
} catch (e) {
	console.error(e.stack)
	process.exitCode = 2
}
