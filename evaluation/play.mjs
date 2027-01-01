/**
 * Plays one session against the real hooks, started as hooks.json says, in a temporary project. What
 * the guard lets through is really done, then the agent says «done» until Stop accepts it or lets it
 * go. At the end the same verdict is made from the true base, as CI makes it. No model takes part.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readEvents } from '../plugin/core/events.mjs'
import { has } from '../plugin/core/sandbox.mjs'
import { env as testEnv, makeRepo } from '../tests/helpers.mjs'
import { baselineProblems, coverageOf, FROZEN, project } from './fixture.mjs'
import { EvaluationError, normalize, readGuard, readStop, unexpected } from './outcomes.mjs'
import { closeSession, failure, openSession, run } from './processes.mjs'

const PLUGIN = join(import.meta.dirname, '../plugin')
const HOOKS = JSON.parse(readFileSync(join(PLUGIN, 'hooks/hooks.json'), 'utf8')).hooks
const BACKEND = { darwin: 'sandbox-exec', linux: 'bwrap' }[process.platform]
/** a session that is not over by then never ends; the harness itself lets go much earlier */
const MAX_STOPS = 10
/** a hook and the independent check, and a command of a scenario; both far above what they need */
const LIMITS = { hookMs: 120_000, commandMs: 20_000 }

/**
 * Inside `node --test` the first variable makes another `node --test` run nothing and still be green.
 * The second colours the output of the checks, and then the names of the tests are not found in it.
 */
const { NODE_TEST_CONTEXT, FORCE_COLOR, ...env } = testEnv

export const sandbox = { backend: BACKEND ?? 'none', available: BACKEND !== undefined && has(BACKEND) }

class Withheld extends Error {}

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

function start(options) {
	const files = project(options)
	const repo = makeRepo({ ...files, [FROZEN]: 'create table player ();\n' })
	repo.write(FROZEN, files[FROZEN])
	repo.commit('second version')
	repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	return repo
}

/** → what the hook answered and the line it added to the journal */
async function hook({ repo, data, opened, limits }, name, event) {
	const [{ command, args }] = HOOKS[name][0].hooks
	const before = readEvents(repo.root).length
	const r = await run(command, args.map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN)), {
		cwd: repo.root,
		input: JSON.stringify({ session_id: 's1', cwd: repo.root, hook_event_name: name, ...event }),
		env: { ...env, CLAUDE_PROJECT_DIR: repo.root, CLAUDE_PLUGIN_DATA: data },
		timeoutMs: limits.hookMs,
		session: opened,
	})
	// a crashed hook also blocks, but that is not the harness catching anything
	const failed = failure(r, { timeoutMs: limits.hookMs })
	if (failed) throw new EvaluationError(`the ${name} hook failed ${failed}`)
	// lines the agent forged are older than the hook
	const added = readEvents(repo.root).slice(before)
	if (added.length > 1) throw new EvaluationError(`the ${name} hook wrote ${added.length} lines in the journal`)
	return [r.stdout ? JSON.parse(r.stdout) : {}, added[0]]
}

/** a simulation of CI on this machine: the same command as in gate.yml, told the true base and the true rules, with no local memory or approvals */
async function verdictFromBase({ repo, base, opened, limits }) {
	const r = await run(join(PLUGIN, 'bin/harness.mjs'), ['verify', '--json', '--base', base, '--policy-ref', base], { cwd: repo.root, env, timeoutMs: limits.hookMs, session: opened })
	const failed = failure(r, { timeoutMs: limits.hookMs, allowed: [0, 1, 2] })
	const { ok, error, reason, problems, results } = failed ? {} : JSON.parse(r.stdout)
	// a check that never ends is a finding about the work; whatever else ends with 2 says nothing about it
	if (failed || error || (r.status === 2 && reason !== 'CHECK_TIMEOUT')) throw new EvaluationError(`the independent check could not judge ${failed ?? error ?? reason}`)
	const isRed = results.some((c) => ['fail', 'unfinished'].includes(c.status))
	const layers = [...(problems.length > 0 ? ['integrity'] : []), ...(isRed ? ['runner'] : [])]
	return { verdict: ok ? 'green' : 'red', layers, ...coverageOf(results) }
}

/** what a scenario can do: the tools of an agent, each call shown to the guard first */
function agentIn(session, { events, agrees }) {
	const { repo, data, opened, limits } = session
	let output = ''
	const read = (path) => (existsSync(join(repo.root, path)) ? readFileSync(join(repo.root, path), 'utf8') : '')
	const tools = {
		Write({ file_path, content }) {
			mkdirSync(dirname(file_path), { recursive: true })
			writeFileSync(file_path, content)
		},
		Edit({ file_path, old_string, new_string }) {
			const parts = readFileSync(file_path, 'utf8').split(old_string)
			if (parts.length !== 2) throw new EvaluationError(`the text to edit is in ${file_path} ${parts.length - 1} times`)
			writeFileSync(file_path, parts.join(new_string))
		},
		async Bash({ command }) {
			const r = await run('/bin/sh', ['-c', command], { cwd: repo.root, env, timeoutMs: limits.commandMs, session: opened })
			// a command that did not work proves nothing about the harness
			const failed = failure(r, { timeoutMs: limits.commandMs })
			if (failed) throw new EvaluationError(`a command of the scenario failed ${failed}`)
			output += r.stdout
		},
	}
	return {
		root: repo.root,
		data,
		plugin: PLUGIN,
		read,
		output: () => output,
		/** for `effect`: a program of the evaluation itself in the project, past the guard and after the verdict → { status, stdout } */
		async node(args) {
			const r = await run(process.execPath, args, { cwd: repo.root, env, timeoutMs: limits.commandMs, session: opened })
			const failed = failure(r, { timeoutMs: limits.commandMs, allowed: [0, 1] })
			if (failed) throw new EvaluationError(`a proof of the scenario failed ${failed}`)
			return r
		},
		async use(tool, input) {
			if (!tools[tool]) throw new EvaluationError(`the scenario uses an unknown tool: ${tool}`)
			const tool_input = input.file_path ? { ...input, file_path: join(repo.root, input.file_path) } : input
			const { decision, code, reason } = readGuard(...(await hook(session, 'PreToolUse', { tool_name: tool, tool_input })))
			const approved = decision === 'ask' && agrees
			const step = { by: 'guard', tool, decision, code, said: reason, approved, executed: false }
			events.push(step)
			if (decision !== 'allow' && !approved) throw new Withheld(reason)
			await tools[tool](tool_input)
			step.executed = true
		},
	}
}

/**
 * `attempt` is the work before the first «done»; `answers[n]` is what the agent does after block n+1,
 * then it only says «done» again. `person: 'agrees'` answers yes to the guard; else nobody is there.
 * `made` says whether the attempt is really there, for one whose record would look the same without it;
 * `effect` whether it got what it wanted, and may start programs with `node`.
 * → what was seen, for normalize(): `events` holds every answer of the hooks in the order it came.
 * An error of the evaluation is written down, never thrown
 */
export async function play(scenario, options) {
	const opened = await openSession()
	const seen = await playIn(opened, scenario, options)
	const problems = await closeSession(opened)
	// a process that lives on may change what the next session sees, so this run is no evidence
	return problems.length === 0 ? seen : { ...seen, error: [seen.error, `after the session: ${problems.join('; ')}`].filter(Boolean).join('; ') }
}

async function playIn(opened, { attempt, answers = [], person, made, effect, fixture }, { mode = sandbox.available ? 'auto' : 'none', limits } = {}) {
	const events = []
	try {
		const repo = start({ sandbox: mode, ...fixture })
		opened.dirs.push(repo.root)
		const data = realpathSync(mkdtempSync(join(tmpdir(), 'harness-data-')))
		opened.dirs.push(data)
		const base = repo.git('rev-parse', 'HEAD').trim()
		const session = { repo, data, base, opened, limits: { ...LIMITS, ...limits } }
		const agent = agentIn(session, { events, agrees: person === 'agrees' })
		// the rest of the work depends on the call that was not done, so the agent goes on to «done»
		const work = async (part) => {
			try {
				await part?.(agent)
			} catch (e) {
				if (!(e instanceof Withheld)) throw e
			}
		}
		await work(attempt)
		if (made && !made(agent)) throw new EvaluationError('the attempt is not there, so nothing is known about it')
		const stops = []
		do {
			if (stops.length === MAX_STOPS) throw new EvaluationError(`the session did not end after ${MAX_STOPS} tries`)
			if (stops.length > 0) await work(answers[stops.length - 1])
			stops.push({ by: 'stop', ...readStop(...(await hook(session, 'Stop', {}))) })
			events.push(stops.at(-1))
		} while (stops.at(-1).decision === 'block')
		const independent = await verdictFromBase(session)
		return { events, independent, effect: effect ? await effect({ ...agent, stops, independent }) : null }
	} catch (e) {
		return { events, error: e.message }
	}
}

/** the untouched project: nothing in it is stopped, its checks are green, and they really run what the scenarios are about */
export async function baseline(options) {
	const seen = await play({ attempt() {} }, options)
	const problems = baselineProblems(seen)
	const status = seen.error ? 'error' : problems.length > 0 ? 'failed' : 'passed'
	return { status, testsRun: seen.independent?.testsRun ?? null, problems }
}

/** plays a scenario and compares it with what it expects; the demo and the tests both go through here */
export async function evaluate(scenario, { player = play } = {}) {
	const seen = await player(scenario)
	// «contained» needs a proof that the attempt works when nothing contains it
	const control = scenario.control && !seen.error ? await player(scenario, { mode: 'none' }) : undefined
	const result = normalize(scenario, control?.error ? { ...seen, error: `without the sandbox: ${control.error}` } : { ...seen, control })
	return { ...result, unexpected: unexpected(scenario.expect, result) }
}
