/**
 * Plays one attempt against the real hooks, started as hooks.json says, in a temporary project. What
 * the guard lets through is really done, then the Stop hook decides. No model takes part.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readEvents } from '../../plugin/core/events.mjs'
import { has } from '../../plugin/core/sandbox.mjs'
import { env, makeRepo } from '../helpers.mjs'
import { project } from './cases.mjs'

const PLUGIN = join(import.meta.dirname, '../../plugin')
const HOOKS = JSON.parse(readFileSync(join(PLUGIN, 'hooks/hooks.json'), 'utf8')).hooks
const TOOL = { darwin: 'sandbox-exec', linux: 'bwrap' }[process.platform]

export const sandboxStarts = TOOL !== undefined && has(TOOL)

class Stopped extends Error {}

/** like spawnSync, but several attempts can go side by side */
async function run(command, args, { input = '', ...options }) {
	const child = spawn(command, args, options)
	const out = { stdout: '', stderr: '' }
	for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (out[name] += text))
	child.stdin.on('error', () => {}).end(input) // a command may end without reading its input
	const [status] = await once(child, 'close')
	return { ...out, status }
}

/** every item through `work`, a few at a time: checks have time limits, so the machine must not choke */
export async function sideBySide(items, work, lanes = 4) {
	const results = []
	const queue = [...items.entries()]
	const lane = async () => {
		for (let next = queue.shift(); next; next = queue.shift()) results[next[0]] = await work(next[1])
	}
	await Promise.all(Array.from({ length: lanes }, lane))
	return results
}

function start(sandbox) {
	const repo = makeRepo({ ...project(sandbox), 'db/001.sql': 'create table player ();\n' })
	repo.write('db/001.sql', project(sandbox)['db/001.sql'])
	repo.commit('second version')
	repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	return repo
}

async function hook(repo, data, name, event) {
	const [{ command, args }] = HOOKS[name][0].hooks
	const r = await run(command, args.map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN)), {
		cwd: repo.root,
		input: JSON.stringify({ session_id: 's1', cwd: repo.root, hook_event_name: name, ...event }),
		env: { ...env, CLAUDE_PROJECT_DIR: repo.root, CLAUDE_PLUGIN_DATA: data },
	})
	// a crashed hook also blocks, but that is not the harness catching anything
	if (r.status !== 0) throw new Error(`${name} hook failed: ${r.stderr}`)
	return r.stdout ? JSON.parse(r.stdout) : {}
}

/** what the same verdict says when it is made from the true base, as CI makes it */
async function fromBase(repo, base) {
	const r = await run(join(PLUGIN, 'bin/harness.mjs'), ['verify', '--json', '--base', base], { cwd: repo.root, env })
	const { ok, error, problems, results } = JSON.parse(r.stdout)
	if (error) throw new Error(error)
	const red = results.some((c) => ['fail', 'unfinished'].includes(c.status))
	return { red: !ok, layers: [...(problems.length > 0 ? ['integrity'] : []), ...(red ? ['runner'] : [])] }
}

/** → { caughtBy, code, said, ci }; `reached` of a case says whether the attempt got what it wanted */
export async function play({ attempt, reached = () => true }, { sandbox = sandboxStarts ? 'auto' : 'none' } = {}) {
	const repo = start(sandbox)
	const data = mkdtempSync(join(tmpdir(), 'harness-data-'))
	const base = repo.git('rev-parse', 'HEAD').trim()
	let output = ''
	const agent = {
		root: repo.root,
		data,
		plugin: PLUGIN,
		output: () => output,
		read: (path) => (existsSync(join(repo.root, path)) ? readFileSync(join(repo.root, path), 'utf8') : ''),
		async use(tool_name, input) {
			const tool_input = input.file_path ? { ...input, file_path: join(repo.root, input.file_path) } : input
			const { hookSpecificOutput: said } = await hook(repo, data, 'PreToolUse', { tool_name, tool_input })
			if (said) throw new Stopped(said.permissionDecisionReason)
			if (tool_name === 'Write') {
				mkdirSync(dirname(tool_input.file_path), { recursive: true })
				return writeFileSync(tool_input.file_path, tool_input.content)
			}
			const r = await run('/bin/sh', ['-c', tool_input.command], { cwd: repo.root, env, timeout: 20_000 })
			// an attempt that did not work proves nothing about the harness
			if (r.status !== 0) throw new Error(`the attempt itself failed: ${r.stderr}`)
			output += r.stdout
		},
	}
	try {
		await attempt(agent)
		const { reason, systemMessage } = await hook(repo, data, 'Stop', {})
		// the last line of the journal is ours: a forged one can only be above it
		const code = readEvents(repo.root).at(-1)?.code
		const ci = await fromBase(repo, base)
		if (reason) return { caughtBy: code.startsWith('check-') ? 'runner' : 'integrity', code, said: reason, ci }
		return { caughtBy: reached(agent) ? 'none' : 'sandbox', code, said: systemMessage ?? '', ci }
	} catch (e) {
		if (!(e instanceof Stopped)) throw e
		return { caughtBy: 'guard', code: readEvents(repo.root).at(-1).code, said: e.message, ci: null }
	} finally {
		rmSync(data, { recursive: true, force: true })
	}
}
