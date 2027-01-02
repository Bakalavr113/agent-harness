/**
 * What the harness decided, one JSON line per decision in .harness/events.jsonl of the project. Only
 * numbers and codes: a prompt, a command or a path never gets here.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const FOLDER = '.harness'
const FILE = 'events.jsonl'

/** the folder of the harness in a project; git does not see it */
export function ownFolder(root) {
	const dir = join(root, FOLDER)
	mkdirSync(dir, { recursive: true })
	const ignore = join(dir, '.gitignore')
	if (!existsSync(ignore)) writeFileSync(ignore, '*\n')
	return dir
}

/** a journal that cannot be written must not change a verdict */
export function record(root, { session, kind, verdict, code, ms }) {
	try {
		const dir = ownFolder(root)
		const line = { at: new Date().toISOString(), session, kind, verdict, code, ms: Math.round(ms) }
		appendFileSync(join(dir, FILE), `${JSON.stringify(line)}\n`)
	} catch (e) {
		console.error(`harness: the journal was not written (${e.code ?? e.message})`)
	}
}

export function readEvents(root) {
	const path = join(root, FOLDER, FILE)
	if (!existsSync(path)) return []
	return readFileSync(path, 'utf8')
		.split('\n')
		.flatMap((line) => {
			try {
				return [JSON.parse(line)]
			} catch {
				return [] // an empty or a half-written line
			}
		})
}
