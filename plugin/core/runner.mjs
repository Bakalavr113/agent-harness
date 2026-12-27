/**
 * Runs the project's checks side by side within one budget. A check that did not finish is red: what
 * was not proven is not green.
 */
import { spawn } from 'node:child_process'
import { matches } from './globs.mjs'
import { keyVariables } from './keys.mjs'

const TAIL_LINES = 45
const MAX_KEPT = 1_000_000
/** how long output may still arrive after the check itself has ended */
const DRAIN_MS = 1000
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }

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
	const [cmd, ...args] = wrap(check.cmd)
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: root,
			detached: true,
			stdio: ['ignore', 'pipe', 'pipe'],
			env,
		})
		running.add(child)
		let out = ''
		const add = (chunk) => {
			out = (out + chunk).slice(-MAX_KEPT)
		}
		child.stdout.setEncoding('utf8').on('data', add)
		child.stderr.setEncoding('utf8').on('data', add)

		let timer
		const done = (status, note = '') => {
			clearTimeout(timer)
			killGroup(child)
			running.delete(child)
			// a process that left the group may still hold the pipes open
			child.stdout.destroy()
			child.stderr.destroy()
			resolve({ name: check.name, status, ms: Date.now() - started, out: tail(`${tail(out)}\n${note}`) })
		}
		timer = setTimeout(() => done('unfinished', `stopped after ${limitMs / 1000} s without a result`), limitMs)
		child.on('error', (e) => done('fail', e.message))
		child.on('exit', (code, signal) => {
			clearTimeout(timer)
			killGroup(child)
			const finish = () => done(code === 0 ? 'ok' : 'fail', signal ? `ended by ${signal}` : '')
			timer = setTimeout(finish, DRAIN_MS)
			child.on('close', finish)
		})
	})
}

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
				check.paths && !changed.some((path) => matches(path, check.paths))
					? { name: check.name, status: 'skipped', ms: 0, out: '' }
					: runOne(root, check, { env, budgetMs, wrap, running }),
			),
		)
		return { ok: results.every((r) => r.status === 'ok' || r.status === 'skipped'), results }
	} finally {
		for (const [name, stop] of handlers) process.removeListener(name, stop)
		process.removeListener('exit', killAll)
	}
}
