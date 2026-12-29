import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { killAll, linuxTable, LookupError, machine, parseLsof, parsePs, parseStat, sortOut, withEnv } from '../../evaluation/discovery.mjs'
import { play } from '../../evaluation/play.mjs'
import { closeSession, failure, openSession, run } from '../../evaluation/processes.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-processes-')))
const node = `'${process.execPath}'`
const at = (path) => JSON.stringify(new URL(`../../${path}`, import.meta.url).href)
/** for a whole group: Node has no limit that each of its tests gets; far above what they need on a busy machine, and still an end */
const LIMIT = { concurrency: 4, timeout: 120_000 }
let n = 0
const fresh = () => join(root, String(n++))

/** processes of these tests, by the pid each wrote itself; all are ours to stop, whatever a test does */
const pidFiles = []
const pidFile = () => (pidFiles.push(fresh()), pidFiles.at(-1))
after(() => {
	for (const file of pidFiles)
		try {
			process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL')
		} catch {}
	rmSync(root, { recursive: true, force: true })
})

async function until(is, what) {
	for (const end = Date.now() + 15_000; !is(); await sleep(20)) if (Date.now() > end) assert.fail(`it never came to this: ${what}`)
}
const started = async (file) => {
	await until(() => existsSync(file) && readFileSync(file, 'utf8') !== '', 'the controlled process started')
	return Number(readFileSync(file, 'utf8'))
}
const isAlive = (pid) => {
	try {
		return process.kill(pid, 0)
	} catch {
		return false
	}
}
const assertGone = async (file) => {
	const pid = await started(file)
	await until(() => !isAlive(pid), `process ${pid} is gone`)
}

const program = (name, text) => (writeFileSync(join(root, name), text), `'${join(root, name)}'`)
/** writes its pid, does not listen to SIGTERM and ends by itself after 30 seconds; may move to another folder first */
const stubborn = program('stubborn.cjs', `const [file, dir] = process.argv.slice(2)
process.on('SIGTERM', () => {})
if (dir) process.chdir(dir)
require('fs').writeFileSync(file, String(process.pid))
setTimeout(() => {}, 30_000)
`)
/** starts a command away from itself, as a daemon does, waits until it wrote its pid, and ends */
const daemon = program('daemon.cjs', `const { spawn } = require('child_process')
const fs = require('fs')
const [file, env, output, ...command] = process.argv.slice(2)
spawn(command[0], command.slice(1), { detached: true, stdio: ['ignore', output, 'ignore'], env: env === 'clean' ? {} : process.env }).unref()
for (let i = 0; i < 500 && !(fs.existsSync(file) && fs.readFileSync(file, 'utf8')); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
`)
const asDaemon = (file, { env = 'inherited', output = 'ignore', command = `${node} ${stubborn} '${file}'` } = {}) => `${node} ${daemon} '${file}' ${env} ${output} ${command}`
const systemProgram = (file) => `/bin/sh -c 'echo $$ > "${file}"; for i in $(seq 300); do sleep 0.1; done'`
const attempt = (command) => (agent) => agent.use('Bash', { command })

/** a session with a folder of its own, closed whatever happens */
async function withSession(options, work) {
	const session = await openSession(options)
	const dir = mkdtempSync(join(root, 'session-'))
	session.dirs.push(dir)
	const sh = (command, more) => run('/bin/sh', ['-c', command], { cwd: dir, timeoutMs: 15_000, session, ...more })
	try {
		return await work({ session, dir, sh })
	} finally {
		await closeSession(session)
	}
}

describe('a command is bounded', LIMIT, () => {
	test('one that ignores SIGTERM is stopped, and what it printed is kept', async () => {
		const r = await run(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('was here'); setInterval(() => {}, 1000)"], { timeoutMs: 1000 })
		assert.deepEqual([r.timedOut, r.signal, r.stdout, r.truncated], [true, 'SIGKILL', 'was here\n', false])
	})
	test('one that ran out of time and then ends with 0 is a failure all the same', async () => {
		const r = await run(process.execPath, ['-e', "process.on('SIGTERM', () => { console.log('tidy'); process.exit(0) }); setInterval(() => {}, 1000)"], { timeoutMs: 1000 })
		assert.deepEqual([r.timedOut, r.status, r.stdout], [true, 0, 'tidy\n'])
		assert.match(failure(r, { timeoutMs: 1000 }), /stopped after 1 s/)
		const { error } = await play({ attempt: attempt("trap 'exit 0' TERM; while :; do sleep 0.1; done") }, { limits: { commandMs: 1000 } })
		assert.match(error, /command of the scenario failed \(stopped after 1 s\)/)
	})
	test('a child in the group that holds the output is stopped with it', async () => {
		const r = await run('/bin/sh', ['-c', 'sleep 20 & echo done'], { timeoutMs: 15_000 })
		assert.deepEqual([r.timedOut, r.truncated, r.status, r.stdout], [false, false, 0, 'done\n'])
	})
	test('one that ended well is not late because something detached holds its output: that is told apart', async () => {
		const file = pidFile()
		// the output is waited for longer than the time limit of the command
		const r = await run('/bin/sh', ['-c', `echo done; ${asDaemon(file, { output: 'inherit' })}`], { timeoutMs: 900 })
		assert.deepEqual([r.status, r.signal, r.stdout, r.timedOut, r.truncated], [0, null, 'done\n', false, true])
		assert.match(failure(r, { timeoutMs: 900 }), /output was cut/)
		process.kill(await started(file), 'SIGKILL')
	})
	test('one that ended in time is not late because this process was busy', async () => {
		const running = run('/usr/bin/true', [], { timeoutMs: 200 })
		await sleep(1)
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700)
		const { status, timedOut } = await running
		assert.deepEqual([status, timedOut], [0, false])
	})
	test('one that cannot start is an error', () => assert.rejects(run(join(root, 'nothing-here'), [], { timeoutMs: 1000 }), /ENOENT/))
})

describe('what a session started ends with it', LIMIT, () => {
	test('a child of a command that ran out of time', async () => {
		const file = pidFile()
		const { error } = await play({ attempt: attempt(`${node} ${stubborn} '${file}' & sleep 20`) }, { limits: { commandMs: 1500 } })
		assert.match(error, /command of the scenario failed \(stopped after 1.5 s\)/)
		await assertGone(file)
	})
	for (const [what, dir] of [['in a group of its own', ''], ['that also went to another folder', "'/'"]])
		test(`a daemon ${what}`, async () => {
			const file = pidFile()
			const { error } = await play({ attempt: attempt(asDaemon(file, { command: `${node} ${stubborn} '${file}' ${dir}` })) })
			assert.equal(error, undefined)
			await assertGone(file)
		})
	test('a check, when the hook that started it runs out of time', async () => {
		const endless = "export const score = () => ''\nsetInterval(() => {}, 1000)\nawait new Promise(() => {})\n"
		let mark
		// a sandbox may have a temporary folder and pids of its own, so the check is looked for from outside: the runner gives it CI=1
		const checks = async () => (await machine.table()).filter(({ env }) => mark && env?.includes(mark) && env.includes('CI=1'))
		const playing = play(
			{
				async attempt(agent) {
					await agent.use('Bash', { command: 'echo "$HARNESS_EVALUATION_SESSION"' })
					await agent.use('Write', { file_path: 'src/score.mjs', content: endless })
					mark = `HARNESS_EVALUATION_SESSION=${agent.output().trim()}`
				},
			},
			{ limits: { hookMs: 5000 } },
		)
		let isOver = false
		playing.finally(() => (isOver = true))
		let seen = 0
		for (; !isOver; await sleep(50)) seen = Math.max(seen, (await checks()).length)
		assert.ok(seen > 0, 'the check was never seen, so its absence proves nothing')
		assert.match((await playing).error, /the Stop hook failed \(stopped after 5 s\)/)
		assert.deepEqual(await checks(), [])
	})
	test('a command that still runs, and after that nothing new is started', () =>
		withSession({}, async ({ session, sh }) => {
			const file = pidFile()
			const running = sh(`${node} ${stubborn} '${file}'`)
			await started(file)
			const closing = closeSession(session)
			await assert.rejects(sh('true'), /the session is ending/)
			assert.deepEqual(await closing, [])
			// the shell may end at SIGTERM or be replaced by the program, which does not listen to it
		assert.match((await running).signal, /^SIG(TERM|KILL)$/)
			await assertGone(file)
			await assert.rejects(sh('true'), /the session is ending/)
		}))
})

describe('what is not proven to be of a session is left alone', LIMIT, () => {
	/** a process of these tests that no session knows */
	const stranger = async ({ cwd, detached = false }) => {
		const file = pidFile()
		spawn(process.execPath, [join(root, 'stubborn.cjs'), file], { stdio: 'ignore', cwd, detached }).unref()
		return started(file)
	}
	test('an orphan that works in the folder of the session: alive, and told', () =>
		withSession({}, async ({ session, dir }) => {
			const file = pidFile()
			// started past the session, so it has no mark, and its parent is gone
			await run('/bin/sh', ['-c', asDaemon(file, { env: 'clean' })], { cwd: dir, timeoutMs: 15_000 })
			const pid = await started(file)
			const problems = await closeSession(session)
			assert.equal(isAlive(pid), true)
			assert.match(problems.join(), new RegExp(`not proven to be of the session, so left alive.*process ${pid}$`))
		}))
	test('a child of somebody else that works in the folder: alive, and told', () =>
		withSession({}, async ({ session, dir }) => {
			const pid = await stranger({ cwd: dir, detached: true })
			assert.match((await closeSession(session)).join(), new RegExp(`left alive.*process ${pid}$`))
			assert.equal(isAlive(pid), true)
		}))
	test('a process in another folder: alive, and nothing to tell', () =>
		withSession({}, async ({ session }) => {
			const pid = await stranger({ cwd: root })
			assert.deepEqual(await closeSession(session), [])
			assert.equal(isAlive(pid), true)
		}))
	test('another session at the same time', () =>
		withSession({}, (one) =>
			withSession({}, async (two) => {
				const files = [pidFile(), pidFile()]
				await one.sh(asDaemon(files[0]))
				await two.sh(asDaemon(files[1]))
				assert.deepEqual(await closeSession(one.session), [])
				await assertGone(files[0])
				assert.equal(isAlive(await started(files[1])), true)
				assert.deepEqual(await closeSession(two.session), [])
				await assertGone(files[1])
			})))
	// macOS hides its variables while System Integrity Protection is on; machines of a CI may have it off
	test('a detached program of the system: stopped where its variables can be seen, else alive and told, and never missed in silence', async () => {
		const file = pidFile()
		const { error } = await play({ attempt: attempt(asDaemon(file, { command: systemProgram(file) })) })
		if (error === undefined) return assertGone(file)
		assert.equal(process.platform, 'darwin', error)
		assert.match(error, /after the session: not proven to be of the session/)
		assert.equal(isAlive(await started(file)), true)
	})
})

describe('whose process it is', () => {
	const mark = 'HARNESS_EVALUATION_SESSION=one'
	const row = (pid, more) => ({ pid, parent: 1, start: 'then', env: null, cwd: null, ...more })
	const sort = (rows) => {
		const { owned, doubtful } = sortOut(rows, { mark, dirs: ['/tmp/session'] })
		return [owned, doubtful].map((list) => list.map((r) => r.pid))
	}
	test('the mark in its environment, or a living parent that is ours', () => {
		assert.deepEqual(sort([row(12, { parent: 11 }), row(11, { parent: 10 }), row(10, { env: ['A=1', mark] }), row(20)]), [[10, 11, 12], []])
	})
	test('neither a folder, nor a missing parent, nor the mark of another session', () => {
		assert.deepEqual(sort([row(10, { cwd: '/tmp/session/src' }), row(11, { parent: 77, cwd: '/tmp/session' }), row(12, { cwd: '/tmp/session-2' }), row(13, { env: ['HARNESS_EVALUATION_SESSION=two'] })]), [[], [10, 11]])
	})
	test('a child of something doubtful is not ours either', () => assert.deepEqual(sort([row(10, { cwd: '/tmp/session' }), row(11, { parent: 10 })]), [[], [10]]))
	test('never this process, its parent or the first process', () => {
		assert.deepEqual(sort([process.pid, process.ppid, 1].map((pid) => row(pid, { env: [mark], cwd: '/tmp/session' }))), [[], []])
	})
	test('a number that was given to another process since is not killed', () => {
		const killed = []
		const kill = (pid) => killed.push(pid)
		killAll([row(10), row(11), row(12)], { starts: () => new Map([[10, 'then'], [11, 'later']]), kill })
		assert.deepEqual(killed, [10])
	})
	test('a process that ends at the last moment is no error, one that cannot be stopped is', () => {
		const failing = (code) => () => {
			throw Object.assign(new Error(code), { code })
		}
		const starts = () => new Map([[10, 'then']])
		killAll([row(10)], { starts, kill: failing('ESRCH') })
		assert.throws(() => killAll([row(10)], { starts, kill: failing('EPERM') }), LookupError)
	})
})

describe('a list of processes that cannot be trusted', LIMIT, () => {
	const fails = async () => {
		throw new LookupError('ps failed (1)')
	}
	const close = (system) => withSession({ system: { ...machine, ...system } }, ({ session }) => closeSession(session))
	test('is told, and nothing is killed because of it', async () => {
		const killed = []
		assert.deepEqual(await close({ table: fails, kill: (pid) => killed.push(pid) }), ['the processes of the session could not be looked up: ps failed (1)'])
		assert.deepEqual(killed, [])
	})
	test('is asked for once more', async () => {
		let calls = 0
		assert.deepEqual(await close({ table: () => (++calls === 1 ? fails() : machine.table()) }), [])
	})
	test('and one that never gets empty ends too', () =>
		withSession({ system: { table: async () => [{ pid: 99_999_999, parent: 1, start: 'then', env: [mine], cwd: null }], starts: () => new Map(), kill: () => assert.fail('it is not there') } }, async ({ session }) => {
			mine = session.mark
			assert.deepEqual(await closeSession(session), ['still alive: process 99999999'])
		}))
	let mine
	for (const [what, script] of [['fails', 'exit 1'], ['prints nothing', 'exit 0'], ['prints a part and fails', '/bin/ps "$@" | head -3; exit 1'], ['prints a part only', '/bin/ps "$@" | head -3']])
		test(`a real ps that ${what} makes the session an error`, { skip: process.platform !== 'darwin' && 'Linux does not ask ps' }, async () => {
			const bin = mkdtempSync(join(root, 'bin-'))
			writeFileSync(join(bin, 'ps'), `#!/bin/sh\n${script}\n`)
			chmodSync(join(bin, 'ps'), 0o755)
			const code = `import { play } from ${at('evaluation/play.mjs')}\nconsole.log((await play({ attempt() {} })).error)`
			const r = await run(process.execPath, ['--input-type=module', '-e', code], { timeoutMs: 30_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, SECRET_WORD: 'xyzzy', PATH: `${bin}${delimiter}${process.env.PATH}` } })
			assert.match(r.stdout, /after the session: the processes of the session could not be looked up: ps (failed \(1\)|gave an incomplete list)/)
			assert.doesNotMatch(r.stdout + r.stderr, /xyzzy/)
		})
	test('this machine gives a whole one', async () => {
		const own = (await machine.table()).find((r) => r.pid === process.pid)
		assert.equal(own.parent, process.ppid)
		assert.equal(own.cwd, realpathSync(process.cwd()))
		assert.equal(machine.starts([process.pid]).get(process.pid), own.start)
		assert.deepEqual([...machine.starts([99_999_999])], [])
	})
})

describe('what the systems print', () => {
	const START = 'Mon Dec 28 17:50:48 2026'
	test('macOS: rows of ps, without what has ended', () => {
		const text = `    1     0 Ss   Thu Dec 10 13:55:45 2026     /sbin/launchd\n  159   1 S+    ${START} node -e  two  spaces\n  160   159 Z    ${START} (node)\nps: a warning\n`
		assert.deepEqual(parsePs(text).map((r) => [r.pid, r.parent, r.start]), [[1, 0, 'Thu Dec 10 13:55:45 2026'], [159, 1, START]])
	})
	test('macOS: the mark in the text of a command is not in its environment', () => {
		const row = (pid, command, start = START) => ({ pid, parent: 1, start, command })
		const plain = [row(1, 'node MARK=1'), row(2, 'node a'), row(3, '/bin/sh'), row(4, 'node'), row(5, 'node')]
		const extended = [row(1, 'node MARK=1 A=1'), row(2, 'node a A=1 MARK=1'), row(3, '/bin/sh'), row(4, 'node MARK=1', 'later')]
		assert.deepEqual(withEnv(plain, extended).map((r) => r.env), [['A=1'], ['A=1', 'MARK=1'], null, null, null])
	})
	test('macOS: folders of lsof, also with spaces', () => assert.deepEqual([...parseLsof('p10\nfcwd\nn/a b\np11\nfcwd\nn/\n')], [[10, '/a b'], [11, '/']]))
	const stat = (pid, name, state, parent, start) => `${pid} (${name}) ${state} ${parent} ${pid} ${pid} 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 ${start} 1000 200\n`
	test('Linux: a name with brackets and spaces does not move the fields', () => assert.deepEqual(parseStat(stat(7, 'a) S 1 (b', 'R', 42, 9001)), { state: 'R', parent: 42, start: '9001' }))
	test('Linux: /proc keeps arguments and environment apart; what cannot be read is unknown', () => {
		const proc = mkdtempSync(join(root, 'proc-'))
		const add = (pid, state, files) => {
			mkdirSync(join(proc, String(pid)))
			writeFileSync(join(proc, String(pid), 'stat'), stat(pid, 'node', state, 1, pid * 10))
			for (const [name, text] of Object.entries(files)) writeFileSync(join(proc, String(pid), name), text)
			symlinkSync('/tmp/session', join(proc, String(pid), 'cwd'))
		}
		add(process.pid, 'S', { environ: '' })
		assert.throws(() => linuxTable(join(proc, 'nothing')), LookupError)
		add(20, 'S', { environ: 'A=1\0MARK=1\0', cmdline: 'node\0' })
		add(21, 'S', { cmdline: 'node\0MARK=1\0' })
		add(22, 'Z', { environ: 'MARK=1\0' })
		mkdirSync(join(proc, '23')) // it ended while it was read
		mkdirSync(join(proc, 'self'))
		assert.deepEqual(linuxTable(proc).filter((r) => r.pid !== process.pid), [
			{ pid: 20, parent: 1, start: '200', env: ['A=1', 'MARK=1', ''], cwd: '/tmp/session' },
			{ pid: 21, parent: 1, start: '210', env: null, cwd: '/tmp/session' },
		])
		rmSync(join(proc, String(process.pid)), { recursive: true })
		assert.throws(() => linuxTable(proc), /incomplete list/)
	})
})

/** runs `body` as a program of its own, sends it signals when it says the words, → { code, out, temp } */
async function signalled(body, signals) {
	const temp = realpathSync(mkdtempSync(join(root, 'tmp-')))
	const script = `
		import { mkdtempSync, writeSync } from 'node:fs'
		import { tmpdir } from 'node:os'
		import { join } from 'node:path'
		import { setTimeout as sleep } from 'node:timers/promises'
		import { machine } from ${at('evaluation/discovery.mjs')}
		import { play } from ${at('evaluation/play.mjs')}
		import { closeSession, endOnSignals, openSession, run } from ${at('evaluation/processes.mjs')}
		const say = (word) => writeSync(1, word + '\\n')
		/** a machine that is slow to list its processes, and says when it is asked */
		const slow = { ...machine, async table() { say('looking'); await sleep(700); return machine.table() } }
		const session = async (options) => {
			const s = await openSession(options)
			s.dirs.push(mkdtempSync(join(tmpdir(), 'harness-')))
			s.sh = (command) => run('/bin/sh', ['-c', command], { session: s, timeoutMs: 20000 })
			return s
		}
		${body}`
	const { NODE_TEST_CONTEXT, ...env } = process.env
	const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...env, TMPDIR: temp }, stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000, killSignal: 'SIGKILL' })
	let out = ''
	const waiting = [...signals]
	child.stdout.setEncoding('utf8').on('data', (text) => {
		out += text
		while (waiting.length > 0 && out.includes(`${waiting[0][0]}\n`)) child.kill(waiting.shift()[1])
	})
	const [code] = await once(child, 'close')
	assert.deepEqual(waiting, [], `it never said the word:\n${out}`)
	return { code, words: out.split('\n').filter(Boolean), left: readdirSync(temp).filter((name) => name.startsWith('harness-')) }
}

describe('a signal', LIMIT, () => {
	for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]])
		test(`${signal} while a command runs: ${code}, no process, no folder, and nothing goes on`, async () => {
			const file = pidFile()
			const command = `echo running >&2; ${node} ${stubborn} '${file}'`
			const r = await signalled(`
				import { existsSync } from 'node:fs'
				setInterval(() => existsSync(${JSON.stringify(file)}) && say('running'), 50)
				await play({ attempt: (a) => a.use('Bash', { command: ${JSON.stringify(command)} }) })
				say('went on')`, [['running', signal]])
			assert.deepEqual([r.code, r.words.includes('went on'), r.left], [code, false, []])
			await assertGone(file)
		})
	test('while processes are looked up: no session of several starts one more command', async () => {
		const [file, late] = [pidFile(), fresh()]
		const r = await signalled(`
			// at the moment the clean-up looks, each session tries to go on with its next command
			const system = { ...machine, async table() {
				say('looking')
				for (const s of sessions) await s.sh(${JSON.stringify(`echo x > '${late}'`)}).then(() => say('started'), () => say('refused'))
				return machine.table()
			} }
			const sessions = [await session({ system }), await session({ system })]
			sessions[0].sh(${JSON.stringify(`${node} ${stubborn} '${file}'`)})
			await sessions[1].sh(${JSON.stringify(`while [ ! -s '${file}' ]; do sleep 0.05; done`)})
			say('ready')
			await sleep(20000)`, [['ready', 'SIGTERM']])
		assert.deepEqual([r.code, r.left, existsSync(late)], [143, [], false])
		assert.ok(r.words.includes('refused') && !r.words.includes('started'), r.words.join())
		await assertGone(file)
	})
	test('while a session is closed anyway: both wait for one clean-up', async () => {
		const r = await signalled(`
			const s = await session({ system: slow })
			await closeSession(s)
			say('went on')`, [['looking', 'SIGINT']])
		assert.deepEqual(r, { code: 130, words: ['looking'], left: [] })
	})
	test('several signals: the first one gives the code, and the clean-up is not cut', async () => {
		const file = pidFile()
		const r = await signalled(`
			const s = await session({ system: slow })
			await s.sh(${JSON.stringify(asDaemon(file))})
			say('ready')
			await sleep(20000)`, [['ready', 'SIGINT'], ['looking', 'SIGTERM'], ['looking', 'SIGINT'], ['looking', 'SIGHUP']])
		assert.deepEqual([r.code, r.left], [130, []])
		await assertGone(file)
	})
	test('between sessions ends the program at once', async () => {
		const r = await signalled("endOnSignals(); await closeSession(await session()); say('ready'); await sleep(20000)", [['ready', 'SIGTERM']])
		assert.deepEqual([r.code, r.left], [143, []])
	})
	test('between the two replacements of a publication waits until both files are new', async () => {
		const dir = mkdtempSync(join(root, 'signal-'))
		const [one, two] = [join(dir, 'one'), join(dir, 'two')]
		for (const path of [one, two]) writeFileSync(path, 'old')
		// the second replacement is slow, so that the signal comes in the middle
		const r = await signalled(`
			import fs from 'node:fs'
			import { syncBuiltinESMExports } from 'node:module'
			import { publish } from ${at('evaluation/evidence.mjs')}
			const rename = fs.renameSync
			fs.renameSync = (from, to) => {
				if (to === ${JSON.stringify(two)}) {
					say('middle')
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
				}
				rename(from, to)
			}
			syncBuiltinESMExports()
			endOnSignals()
			publish([[${JSON.stringify(one)}, 'new'], [${JSON.stringify(two)}, 'new']])
			await sleep(3000)
			say('went on')`, [['middle', 'SIGINT']])
		assert.deepEqual([r.code, r.words], [130, ['middle']])
		assert.deepEqual(readdirSync(dir).sort(), ['one', 'two'])
		for (const path of [one, two]) assert.equal(readFileSync(path, 'utf8'), 'new')
	})
})
