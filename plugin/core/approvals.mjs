/**
 * What a person accepted on this machine: a deleted test, a skipped one, a changed script. An
 * approval is for one change of one file; when the change becomes another, it is asked for again.
 * It lies in .git, so it never gets into a commit, and CI does not know about it: there a person
 * says yes again, in the workflow, with `--approved`.
 *
 * Known limit: agent and person are one user here. The guard asks before `approve` and before a
 * change of this file, but a hidden command can write it.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sha } from './memory.mjs'

function placeOf(root) {
	const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-prefix'], { cwd: root, encoding: 'utf8' })
	if (r.status !== 0) throw new Error(`git rev-parse failed: ${r.stderr?.trim()}`)
	const [common, prefix = ''] = r.stdout.split('\n')
	return { file: join(common, 'harness/approvals.json'), prefix }
}

function read(file) {
	if (!existsSync(file)) return []
	try {
		const list = JSON.parse(readFileSync(file, 'utf8'))
		return Array.isArray(list) ? list : []
	} catch {
		return [] // a file that cannot be read accepts nothing
	}
}

const idOf = (prefix, { code, file, accept }) => sha(code, prefix + file, accept)

/** → (problem) => whether a person accepted exactly this one here */
export function acceptedHere(root) {
	const { file, prefix } = placeOf(root)
	const known = new Set(read(file))
	return (problem) => problem.accept !== undefined && known.has(idOf(prefix, problem))
}

export function accept(root, problems) {
	const { file, prefix } = placeOf(root)
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, `${JSON.stringify([...new Set([...read(file), ...problems.map((p) => idOf(prefix, p))])], null, '\t')}\n`)
}
