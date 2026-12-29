/**
 * Which processes there are now, and which of them a session started. Only two things prove that: the
 * random mark of the session in the environment the process was started with, or a living parent that
 * is proven itself. A folder, a group, a missing parent or the text of a command prove nothing.
 *
 * A row is { pid, parent, start, env, cwd }. `pid` and `start` together name one process: a number
 * that was given out again has another start. `env` and `cwd` are null where the system hides them.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { run } from './processes.mjs'

const LOOKUP_MS = 5000
const ENV = { ...process.env, LC_ALL: 'C' }

/** the processes could not be listed, which is not the same as «there are none» */
export class LookupError extends Error {
	name = 'LookupError'
}

/** a list without this very process is not a whole list */
function whole(rows, source) {
	if (!rows.some((r) => r.pid === process.pid)) throw new LookupError(`${source} gave an incomplete list of processes`)
	return rows
}

// ---- macOS

/** never says what was printed: with -E that is the environment of every program of the user */
async function ask(command, args) {
	let r
	try {
		r = await run(command, args, { timeoutMs: LOOKUP_MS, env: ENV })
	} catch (e) {
		throw new LookupError(`${command} did not start (${e.code ?? 'unknown reason'})`)
	}
	if (r.timedOut) throw new LookupError(`${command} did not answer in ${LOOKUP_MS / 1000} s`)
	if (r.status !== 0) throw new LookupError(`${command} failed (${r.signal ?? r.status})`)
	if (r.truncated) throw new LookupError(`the output of ${command} was cut`)
	return r.stdout
}

/** lines of `pid ppid start command`, where the start is a date of five words */
export const parsePs = (text) =>
	text.split('\n').flatMap((line) => {
		const [, pid, parent, state, start, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4}) ?(.*)$/) ?? []
		// a zombie has ended, only its number is still taken
		return pid && state[0] !== 'Z' ? [{ pid: Number(pid), parent: Number(parent), start: start.replace(/\s+/g, ' '), command }] : []
	})

/** ps writes the environment after the command in one line, so the command alone says where it begins */
export function withEnv(plain, extended) {
	const more = new Map(extended.map((r) => [r.pid, r]))
	return plain.map(({ command, ...row }) => {
		const same = more.get(row.pid)
		const isKnown = same?.start === row.start && same.command.startsWith(`${command} `)
		return { ...row, env: isKnown ? same.command.slice(command.length + 1).split(' ') : null }
	})
}

export function parseLsof(text) {
	const dirs = new Map()
	let pid
	for (const line of text.split('\n')) {
		if (line[0] === 'p') pid = Number(line.slice(1))
		if (line[0] === 'n') dirs.set(pid, line.slice(1))
	}
	return dirs
}

async function macTable() {
	const columns = ['-axo', 'pid=,ppid=,stat=,lstart=,command=']
	const [plain, extended, folders] = await Promise.all([
		ask('ps', ['-ww', ...columns]),
		ask('ps', ['-Eww', ...columns]),
		// this process works somewhere too, so an empty answer is never a right one
		ask('lsof', ['-w', '-a', '-d', 'cwd', '-u', String(process.getuid()), '-Fpn']),
	])
	const cwd = parseLsof(folders)
	if (!cwd.has(process.pid)) throw new LookupError('lsof gave an incomplete list of folders')
	return whole(withEnv(parsePs(plain), parsePs(extended)), 'ps').map((r) => ({ ...r, cwd: cwd.get(r.pid) ?? null }))
}

/** the start of each of these processes at this moment; those that are gone are left out */
function macStarts(pids) {
	const r = spawnSync('ps', ['-ww', '-o', 'pid=,ppid=,stat=,lstart=,command=', '-p', pids.join()], { encoding: 'utf8', env: ENV, timeout: LOOKUP_MS, maxBuffer: 1 << 26 })
	// 1 with no output: none of them is there any more
	if (r.error || r.signal || (r.status !== 0 && !(r.status === 1 && r.stdout === ''))) throw new LookupError(`ps failed (${r.error?.code ?? r.signal ?? r.status})`)
	return new Map(parsePs(r.stdout).map((p) => [p.pid, p.start]))
}

// ---- Linux: /proc says each thing apart, so nothing has to be guessed from a line of ps

/** the name of a program is in brackets and may hold spaces and brackets itself */
export function parseStat(text) {
	const [state, parent, ...rest] = text.slice(text.lastIndexOf(')') + 2).split(' ')
	return { state, parent: Number(parent), start: rest[17] }
}

function quietly(look) {
	try {
		return look()
	} catch (e) {
		// it ended meanwhile, or it is not ours to look at
		if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(e.code)) return null
		throw new LookupError(`/proc cannot be read (${e.code})`)
	}
}

function procRow(proc, pid) {
	const dir = join(proc, String(pid))
	const text = quietly(() => readFileSync(join(dir, 'stat'), 'utf8'))
	if (!text) return null
	const { state, parent, start } = parseStat(text)
	return 'ZX'.includes(state) ? null : { pid, parent, start }
}

export function linuxTable(proc = '/proc') {
	const names = quietly(() => readdirSync(proc)) ?? []
	const rows = names.filter((n) => /^\d+$/.test(n)).flatMap((name) => {
		const dir = join(proc, name)
		const row = procRow(proc, Number(name))
		if (!row) return []
		const isMine = quietly(() => statSync(dir).uid) === process.getuid()
		return [{
			...row,
			env: isMine ? (quietly(() => readFileSync(join(dir, 'environ'), 'utf8'))?.split('\0') ?? null) : null,
			cwd: isMine ? quietly(() => readlinkSync(join(dir, 'cwd'))) : null,
		}]
	})
	return whole(rows, proc)
}

const linuxStarts = (pids) => new Map(pids.flatMap((pid) => procRow('/proc', pid) ?? []).map((r) => [r.pid, r.start]))

// ----

const SYSTEMS = {
	darwin: { table: macTable, starts: macStarts },
	linux: { table: async () => linuxTable(), starts: linuxStarts },
}
/** what the clean-up needs to know from the machine; a test puts its own in the place of it */
export const machine = {
	...(SYSTEMS[process.platform] ?? {
		table: async () => {
			throw new LookupError(`processes cannot be listed on ${process.platform}`)
		},
		starts: () => new Map(),
	}),
	kill: (pid) => process.kill(pid, 'SIGKILL'),
}

/** `mark` is «NAME=value» → { owned, doubtful }: proven to be of the session, and only working in its folders */
export function sortOut(rows, { mark, dirs }) {
	const never = [0, 1, process.pid, process.ppid]
	const others = rows.filter((r) => !never.includes(r.pid))
	const owned = new Set(others.filter((r) => r.env?.includes(mark)))
	for (let size = -1; size !== owned.size; ) {
		size = owned.size
		const pids = new Set([...owned].map((r) => r.pid))
		for (const r of others) if (pids.has(r.parent)) owned.add(r)
	}
	const isInside = ({ cwd }) => cwd !== null && dirs.some((dir) => cwd === dir || cwd.startsWith(`${dir}/`))
	return { owned: [...owned], doubtful: others.filter((r) => !owned.has(r) && isInside(r)) }
}

/** the list is a moment old, so each number is asked once more whether it is still the same process */
export function killAll(owned, { starts, kill }) {
	if (owned.length === 0) return
	const now = starts(owned.map((r) => r.pid))
	for (const { pid, start } of owned) {
		if (now.get(pid) !== start) continue
		try {
			kill(pid)
		} catch (e) {
			if (e.code !== 'ESRCH') throw new LookupError(`process ${pid} cannot be stopped (${e.code})`)
		}
	}
}
