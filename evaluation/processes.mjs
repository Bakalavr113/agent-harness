/**
 * Every process a session starts, bounded in time and stopped when the session is over. What a session
 * left behind is killed only when it is proven to be of the session, see discovery.mjs; anything else
 * is left alive and told to the caller.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { killAll, LookupError, machine, sortOut } from './discovery.mjs'

/** how long a command may tidy up after SIGTERM: the hooks use it to stop the checks they started */
const GRACE_MS = 1000
/** how long output may still arrive after the command itself has ended */
const DRAIN_MS = 1000
/** looking up and killing starts no new round after this; one round has limits of its own */
const CLEANUP_MS = 20_000
const MAX_ROUNDS = 5
const MARK = 'HARNESS_EVALUATION_SESSION'
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }

/** → whether it settled in time */
async function within(promise, ms) {
	const clock = new AbortController()
	const settled = promise.then(() => true, () => true)
	const isInTime = await Promise.race([settled, sleep(ms, false, { signal: clock.signal }).catch(() => false)])
	clock.abort()
	return isInTime
}

/**
 * A command leads its own process group, so a signal to it cannot reach the terminal or the shell of
 * the developer. The number of the group is ours for as long as the command was not collected, and
 * Node says so with `exit` at once: after the last signal in that handler the number is never used.
 */
function signalGroup(child, signal) {
	if (child.pid === undefined) return // it could not start
	try {
		process.kill(-child.pid, signal)
	} catch (e) {
		// EPERM: on macOS a group of processes that have ended but were not collected yet
		if (e.code !== 'ESRCH' && e.code !== 'EPERM') throw e
	}
}

/**
 * Like spawnSync, but several sessions can go side by side. A command of a `session` gets its mark, and
 * is refused when the session is ending.
 * → { stdout, stderr, status, signal, timedOut, truncated }: `timedOut` when the command itself did not
 * end in time, `truncated` when it did end and something else still held its output open
 */
export async function run(command, args, { input = '', timeoutMs, session, env = process.env, ...options }) {
	if (session && (stopping || session.closing)) throw new Error('the session is ending, nothing new is started')
	const child = spawn(command, args, { ...options, env: { ...env, ...session?.env }, detached: true })
	const out = { stdout: '', stderr: '' }
	for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (out[name] += text))
	child.stdin.on('error', () => {}).end(input) // a command may end without reading its input

	let hasEnded = false
	let timedOut = false
	const timers = []
	const stop = () => {
		if (hasEnded) return
		signalGroup(child, 'SIGTERM')
		timers.push(setTimeout(() => !hasEnded && signalGroup(child, 'SIGKILL'), GRACE_MS))
	}
	const closed = new Promise((resolve) => child.once('close', resolve))
	const ended = new Promise((resolve, reject) => {
		const settle = (then) => {
			hasEnded = true
			timers.forEach(clearTimeout)
			then()
		}
		child.once('error', (e) => settle(() => reject(e)))
		child.once('exit', (status, signal) =>
			settle(() => {
				signalGroup(child, 'SIGKILL') // what the command left in its group
				resolve({ status, signal })
			}),
		)
	})
	const active = { stop, ended }
	session?.active.add(active)
	timers.push(
		setTimeout(() => {
			// this process may itself have been busy: an exit that is waiting to be told comes first
			setImmediate(() => {
				if (hasEnded) return
				timedOut = true
				stop()
			})
		}, timeoutMs),
	)
	try {
		const end = await ended
		const truncated = !(await within(closed, DRAIN_MS))
		return { ...out, ...end, timedOut, truncated }
	} finally {
		session?.active.delete(active)
		child.stdout.destroy()
		child.stderr.destroy()
	}
}

/** → what went wrong with a command, with the end of what it printed; null when nothing did */
export function failure({ timedOut, truncated, signal, status, stdout, stderr }, { timeoutMs, allowed = [0] }) {
	const why = timedOut ? `stopped after ${timeoutMs / 1000} s` : !allowed.includes(status) ? (signal ?? status) : truncated ? 'its output was cut: something it started still held it open' : null
	return why === null ? null : `(${why}): ${(stderr || stdout).trim().slice(-2000)}`
}

const open = new Set()
let stopping = false
const never = () => new Promise(() => {})

/** a signal ends the open sessions and removes their folders, and only then this process; it waits for code that is not interrupted, such as a publication */
const handlers = Object.entries(SIGNALS).map(([name, number]) => [
	name,
	async () => {
		if (stopping) return
		stopping = true
		try {
			const problems = (await Promise.all([...open].map(cleaned))).flat()
			for (const problem of problems) console.error(`the evaluation was not cleaned up: ${problem}`)
		} finally {
			process.exit(128 + number)
		}
	},
])

/** for as long as a session is open; a program calls it once more for itself, to be safe also between sessions */
export function endOnSignals() {
	for (const [name, stop] of handlers) process.on(name, stop)
}

/** → a session: pass it to run() for each of its commands, and push its temporary folders to `dirs` */
export async function openSession({ system = machine } = {}) {
	if (stopping) await never()
	if (open.size === 0) endOnSignals()
	const mark = randomUUID()
	const session = { mark: `${MARK}=${mark}`, env: { [MARK]: mark }, dirs: [], active: new Set(), closing: false, system }
	open.add(session)
	return session
}

/** whoever asks, a signal or the end of a scenario, waits for the same clean-up */
const cleaned = (session) => (session.cleaning ??= clean(session))

/** → what is left of the session, in words; it never throws and always ends */
async function clean(session) {
	session.closing = true
	const active = [...session.active]
	for (const command of active) command.stop()
	await within(Promise.allSettled(active.map((c) => c.ended)), 2 * GRACE_MS)

	const problems = await sweep(session)
	for (const dir of session.dirs)
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
		} catch (e) {
			problems.push(`a temporary folder stays (${e.code}): ${dir}`)
		}
	return problems
}

/** one that is ending may start another, so they are looked up until there is none */
async function sweep({ mark, dirs, system }) {
	const deadline = Date.now() + CLEANUP_MS
	let problem
	for (let round = 0; round < MAX_ROUNDS && Date.now() < deadline; round++) {
		try {
			const { owned, doubtful } = sortOut(await system.table(), { mark, dirs })
			const pids = (rows) => rows.map((r) => r.pid).join(', ')
			if (owned.length === 0) return doubtful.length === 0 ? [] : [`not proven to be of the session, so left alive, but working in its folder: process ${pids(doubtful)}`]
			problem = `still alive: process ${pids(owned)}`
			killAll(owned, system)
			await sleep(20 * (round + 1))
		} catch (e) {
			if (!(e instanceof LookupError)) return [`the processes of the session could not be looked up (${e.code ?? e.name})`]
			problem = `the processes of the session could not be looked up: ${e.message}`
		}
	}
	return [problem]
}

/** → what could not be cleaned up; an empty list is the only success */
export async function closeSession(session) {
	const problems = await cleaned(session)
	if (stopping) await never()
	if (open.delete(session) && open.size === 0) for (const [name, stop] of handlers) process.off(name, stop)
	return problems
}
