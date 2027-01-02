/**
 * Runs the project's checks side by side within one budget. A check that did not finish is red: what
 * was not proven is not green. `reason` of an unfinished one says why it has no result.
 */
import { spawn } from 'node:child_process'
import { askForReport } from './evidence.mjs'
import { matches } from './globs.mjs'
import { keyVariables } from './keys.mjs'

const TAIL_LINES = 45
const MAX_KEPT = 1_000_000
/** how long output may still arrive after the check itself has ended */
const DRAIN_MS = 1000
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }

/** the sandbox says this, and nothing else is printed, when it could not start the command or itself */
const WRAPPER_FAILED = /^(?:sandbox-exec: (?:(execvp)\(\)|sandbox_\w+:)|bwrap: (?:(execvp) )?)[^\n]*$/

const tail = (out) => out.trim().split('\n').slice(-TAIL_LINES).join('\n')

/** a detached child leads its own process group, so whatever it started goes with it */
function killGroup(child) {
	if (child.pid === undefined) return
	try {
		process.kill(-child.pid, 'SIGKILL')
	} catch (e) {
		// EPERM: on macOS a group of processes that have ended but were not collected yet
		if (e.code !== 'ESRCH' && e.code !== 'EPERM') throw e
	}
}

/** what a check prints goes to the agent and to the log of CI, so it gets no keys to print */
function checkEnv(allowed) {
	const env = { ...process.env, NO_COLOR: '1', CI: '1' }
	for (const name of keyVariables(env, allowed)) delete env[name]
	return env
}

function runOne(root, check, { env, budgetMs, wrap, running }) {
	const started = Date.now()
	const limitMs = Math.min(check.timeoutSec * 1000, budgetMs)
	const report = check.evidence && askForReport(root, check)
	const [cmd, ...args] = wrap(report?.cmd ?? check.cmd)
	const isWrapped = cmd !== check.cmd[0]
	return new Promise((resolve) => {
		let child
		try {
			child = spawn(cmd, args, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env })
		} catch (e) {
			// some refusals of the system are thrown, for example for a file that is no program
			report?.close()
			return resolve({ name: check.name, status: 'unfinished', reason: 'CHECK_NOT_STARTED', ms: 0, out: e.message })
		}
		running.add(child)
		let out = ''
		const add = (chunk) => {
			out = (out + chunk).slice(-MAX_KEPT)
		}
		child.stdout.setEncoding('utf8').on('data', add)
		child.stderr.setEncoding('utf8').on('data', add)

		let timer
		const done = (status, { note = '', reason, evidence } = {}) => {
			clearTimeout(timer)
			killGroup(child)
			report?.close()
			running.delete(child)
			// a process that left the group may still hold the pipes open
			child.stdout.destroy()
			child.stderr.destroy()
			resolve({ name: check.name, status, ...(reason && { reason }), ms: Date.now() - started, out: tail(`${tail(out)}\n${note}`), ...(evidence && { evidence }) })
		}
		timer = setTimeout(() => done('unfinished', { reason: 'CHECK_TIMEOUT', note: `stopped after ${limitMs / 1000} s without a result` }), limitMs)
		child.on('error', (e) => done('unfinished', { reason: 'CHECK_NOT_STARTED', note: e.message }))
		child.on('exit', (code, signal) => {
			clearTimeout(timer)
			killGroup(child)
			const finish = () => {
				const { evidence, problem } = report?.read() ?? {}
				if (code === 0 && evidence?.tests.failed > 0) return done('fail', { note: 'the exit code is 0, but the report has tests that failed', evidence })
				if (code === 0) return problem ? done('unfinished', { reason: 'EVIDENCE_MISSING', note: problem, evidence }) : done('ok', { evidence })
				const failed = isWrapped && out.trim().match(WRAPPER_FAILED)
				if (failed) return done('unfinished', { reason: failed[1] || failed[2] ? 'CHECK_NOT_STARTED' : 'SANDBOX_UNAVAILABLE' })
				done('fail', { note: signal ? `ended by ${signal}` : '', evidence })
			}
			timer = setTimeout(finish, DRAIN_MS)
			child.on('close', finish)
		})
	})
}

const skipped = ({ name }) => ({ name, status: 'skipped', ms: 0, out: '' })

/** a check with `paths` runs only when one of them has changed */
export const isAsked = (check, changed) => !check.paths || changed.some((path) => matches(path, check.paths))

export async function runChecks(root, { config, changed, budgetMs, wrap }) {
	const running = new Set()
	const env = checkEnv(config.env)
	const killAll = () => running.forEach(killGroup)
	const handlers = Object.entries(SIGNALS).map(([name, number]) => {
		const stop = () => {
			killAll()
			process.exit(128 + number)
		}
		process.once(name, stop)
		return [name, stop]
	})
	process.once('exit', killAll)
	try {
		const results = await Promise.all(
			config.checks.map((check) =>
				isAsked(check, changed) ? runOne(root, check, { env, budgetMs, wrap, running }) : skipped(check),
			),
		)
		return { ok: results.every((r) => r.status === 'ok' || r.status === 'skipped'), results }
	} finally {
		for (const [name, stop] of handlers) process.removeListener(name, stop)
		process.removeListener('exit', killAll)
	}
}

/** the same list when nothing may be started, for example without a sandbox */
export const notStarted = ({ checks }, changed, { reason, message }) =>
	checks.map((check) => (isAsked(check, changed) ? { name: check.name, status: 'unfinished', reason, ms: 0, out: message } : skipped(check)))
