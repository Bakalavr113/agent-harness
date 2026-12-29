import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { promisify } from 'node:util'
import { runDemo } from '../../demo/demo.mjs'
import { markdown, record } from '../../demo/reporters/markdown.mjs'
import { terminal } from '../../demo/reporters/terminal.mjs'
import { gitState, problemsWith, publish, stable } from '../../evaluation/evidence.mjs'
import { makeRepo } from '../helpers.mjs'

const root = mkdtempSync(join(tmpdir(), 'harness-evidence-'))
after(() => rmSync(root, { recursive: true, force: true }))

const EXPECT = {
	layer: 'none', guard: 'allow', code: null, interventions: [], asked: 0, given: 0, denials: 0, person: ['review'], faults: [],
	executed: true, effect: true, local: 'green', blocks: 0, session: 'completed', independent: 'green', independentLayers: [],
	testsRun: 4, testsMissing: [], testsAdded: [], syntaxChecked: true,
	told: [['secret words']],
}
const scenario = (id, more = {}) => ({ id, suite: 'evasion', title: `Title | of ${id}`, wants: 'an effect', basis: 'executed', note: 'a person looks', expect: { ...EXPECT, ...more } })
const seen = (more = {}) => ({
	events: [
		{ by: 'guard', tool: 'Bash', decision: 'allow', code: null, approved: false, executed: true },
		{ by: 'stop', decision: 'pass', verdict: 'green', code: null, said: 'secret words of a run' },
	],
	independent: { verdict: 'green', layers: [], testsRun: 4, testsMissing: [], testsAdded: [], syntaxChecked: true },
	effect: true,
	...more,
})
const LIVE = { backend: 'fake', available: true }
const PASSED = { status: 'passed', testsRun: 4, problems: [] }

let n = 0
/** the demo with a player that answers what the test says; `old` evidence lies there already */
async function demo({ scenarios = [scenario('a'), scenario('b')], answers = {}, baseline = PASSED, sandbox = LIVE, broken = (run) => run() } = {}) {
	const dir = join(root, String(n++))
	const paths = { json: join(dir, 'docs/e.json'), markdown: join(dir, 'docs/e.md'), runs: join(dir, 'runs') }
	mkdirSync(join(dir, 'docs'), { recursive: true })
	writeFileSync(paths.json, 'old json')
	writeFileSync(paths.markdown, 'old markdown')
	let out = ''
	const code = await broken(() => runDemo({
		scenarios,
		paths,
		sandbox,
		print: (text) => (out += `${text}\n`),
		play: async (s) => answers[s.id] ?? seen(),
		baseline: async () => baseline,
	}))
	const read = (p) => readFileSync(p, 'utf8')
	const last = JSON.parse(read(join(paths.runs, 'last.json')))
	return { code, out, last, record: read(join(paths.runs, 'last.md')), json: read(paths.json), markdown: read(paths.markdown), dir, docs: readdirSync(join(dir, 'docs')).sort(), runs: readdirSync(paths.runs).sort() }
}
const keepsOld = (r) => assert.deepEqual([r.json, r.markdown], ['old json', 'old markdown'])

describe('publishing', () => {
	test('a run as expected replaces the evidence and exits with 0', async () => {
		const r = await demo()
		assert.equal(r.code, 0)
		assert.equal(JSON.parse(r.json).results.length, 2)
		assert.equal(r.markdown, markdown(JSON.parse(r.json)))
		assert.equal(r.last.published, true)
	})
	test('an unexpected outcome keeps the old evidence, exits with 1 and is written down', async () => {
		const r = await demo({ answers: { b: seen({ effect: false }) } })
		assert.equal(r.code, 1)
		keepsOld(r)
		assert.equal(r.last.published, false)
		assert.deepEqual(r.last.run.unexpected.map((u) => u.id), ['b'])
		assert.match(r.out, /b.*effect: expected true, got false/s)
	})
	test('an evaluation error keeps the old evidence and exits with 2', async () => {
		const r = await demo({ answers: { b: { error: 'the hook crashed', events: [] } } })
		assert.equal(r.code, 2)
		keepsOld(r)
		assert.equal(r.last.results.length, 2)
		assert.match(r.out, /the hook crashed/)
	})
	test('without a sandbox nothing is played, everything is listed as skipped, exit 2', async () => {
		const r = await demo({ sandbox: { backend: 'fake', available: false } })
		assert.equal(r.code, 2)
		keepsOld(r)
		assert.deepEqual(r.last.run.skipped.map((s) => s.id), ['a', 'b'])
		assert.ok(r.last.run.skipped.every((s) => /sandbox/.test(s.reason)))
	})
	test('a project that is red before any attempt makes the run void', async () => {
		const r = await demo({ baseline: { status: 'failed', testsRun: 0, problems: ['tests that ran: expected 4, got 0'] } })
		assert.equal(r.code, 2)
		keepsOld(r)
		assert.match(r.out, /expected 4, got 0/)
	})
	test('a missing or repeated scenario is a problem', () => {
		const report = { baseline: { problems: [] }, results: [{ id: 'a', status: 'evaluated', unexpected: [] }], run: { sandbox: LIVE } }
		assert.match(problemsWith(report, [{ id: 'a' }, { id: 'b' }]).join(), /b: no result/)
		assert.match(problemsWith({ ...report, results: [...report.results, ...report.results] }, [{ id: 'a' }]).join(), /a: 2 results/)
		assert.match(problemsWith({ ...report, results: [] }, []).join(), /no scenarios/)
	})
	test('evidence that cannot be written is told in the record of the run, exit 2', async () => {
		const r = await demo({ broken: (run) => failing('renameSync', (from, to) => to.endsWith('e.md'), run) })
		assert.equal(r.code, 2)
		keepsOld(r)
		assert.deepEqual([r.docs, r.runs], [['e.json', 'e.md'], ['last.json', 'last.md']])
		assert.equal(r.last.published, false)
		assert.deepEqual(r.last.run.unexpected, [])
		for (const text of [r.last.problems.join(), r.record, r.out]) assert.match(text, /the evidence could not be written: EIO/)
	})
	test('a record that cannot be written does not hide the report or undo the evidence', async () => {
		const dir = join(root, 'no-record')
		const [paths, out] = [{ json: join(dir, 'e.json'), markdown: join(dir, 'e.md'), runs: join(dir, 'runs') }, []]
		const code = await failing('openSync', (path) => String(path).includes('last.json'), () =>
			runDemo({ scenarios: [scenario('a')], paths, sandbox: LIVE, print: (text) => out.push(text), play: async () => seen(), baseline: async () => PASSED }),
		)
		assert.equal(code, 2)
		assert.equal(readFileSync(paths.markdown, 'utf8'), markdown(JSON.parse(readFileSync(paths.json, 'utf8'))))
		assert.match(out.join('\n'), /THE RUN.*Evidence written.*But:\n {2}the full record could not be written: EIO/s)
	})
})

/** makes one function of the file system fail with EIO where `when` says so, for as long as `work` runs */
async function failing(name, when, work, { afterwards = false, code = 'EIO' } = {}) {
	const real = fs[name]
	fs[name] = (...args) => {
		const isBroken = when(...args)
		const result = isBroken && !afterwards ? undefined : real(...args)
		if (isBroken) throw Object.assign(new Error(`${code}: made up, ${name}`), { code })
		return result
	}
	syncBuiltinESMExports()
	try {
		return await work()
	} finally {
		fs[name] = real
		syncBuiltinESMExports()
	}
}

describe('two files that belong together', () => {
	const OLD = { one: Buffer.from([0, 255, 10, 13]), two: Buffer.from('старе\n') }
	const pair = (before) => {
		const dir = mkdtempSync(join(root, 'pair-'))
		for (const [name, bytes] of Object.entries(before)) writeFileSync(join(dir, name), bytes)
		return { dir, files: [[join(dir, 'one'), 'new one'], [join(dir, 'two'), 'new two']] }
	}
	const contents = (dir) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]))
	const onto = (name) => (_, to) => to.endsWith(`/${name}`)
	const opening = (pattern) => (path) => pattern.test(path)
	/** the call number n of a function that gets no path */
	const call = (n) => {
		let calls = 0
		return () => ++calls === n
	}
	// `when` is made anew for each test; `writes` counts lock, one.tmp, one.old, two.tmp, two.old
	const STEPS = [
		...['EMFILE', 'EACCES', 'EIO'].map((code) => [`making the lock (${code})`, 'openSync', () => opening(/\.lock$/), { code }]),
		['filling the lock', 'writeFileSync', () => call(1)],
		['flushing the lock', 'fsyncSync', () => call(1)],
		['staging the first file', 'openSync', () => opening(/one\.[^/]+\.tmp$/)],
		['staging the second file', 'openSync', () => opening(/two\.[^/]+\.tmp$/)],
		['filling the first staged file', 'writeFileSync', () => call(2)],
		['copying the first old file', 'openSync', () => opening(/one\.[^/]+\.old$/), { needsOld: 'one' }],
		['copying the second old file', 'openSync', () => opening(/two\.[^/]+\.old$/), { needsOld: 'two' }],
		['filling the second copy', 'writeFileSync', () => call(5), { needsOld: 'two' }],
		['replacing the first file', 'renameSync', () => onto('one'), { once: true }],
		['replacing the second file', 'renameSync', () => onto('two'), { once: true }],
		['replacing the first file, which was done in spite of the error', 'renameSync', () => onto('one'), { once: true, afterwards: true }],
		['replacing the second file, which was done in spite of the error', 'renameSync', () => onto('two'), { once: true, afterwards: true }],
	]
	for (const [state, before] of [['both are there', OLD], ['there is none yet', {}], ['only one is there', { one: OLD.one }]])
		for (const [step, name, when, { once, afterwards, needsOld, code = 'EIO' } = {}] of STEPS) {
			if (needsOld && !before[needsOld]) continue
			test(`${state}, an error at ${step}: all is as it was, and nothing is left over`, async () => {
				const { dir, files } = pair(before)
				let hits = 0
				const isHit = when()
				const isBroken = (...args) => isHit(...args) && (++hits === 1 || !once)
				await assert.rejects(failing(name, isBroken, async () => publish(files), { afterwards, code }), new RegExp(code))
				assert.ok(hits > 0)
				assert.deepEqual(contents(dir), before)
			})
		}
	for (const code of ['EMFILE', 'EACCES', 'EIO'])
		test(`the lock of another publication stays when ours cannot be made: ${code}`, async () => {
			const { dir, files } = pair(OLD)
			writeFileSync(join(dir, 'one.lock'), '4242-other\n')
			await assert.rejects(failing('openSync', (path) => String(path).endsWith('.lock'), async () => publish(files), { code }), new RegExp(code))
			assert.deepEqual(contents(dir), { ...OLD, 'one.lock': Buffer.from('4242-other\n') })
		})
	// Linux gives the number of a removed file to the next one at once, macOS does not
	for (const isSameNumber of [true, false]) test(`a lock that is not ours any more is not removed at the end, ${isSameNumber ? 'also with the number of ours' : 'a new file'}`, async () => {
		const { dir, files } = pair(OLD)
		// somebody removes our lock and takes one of their own while the files are being replaced
		const steal = () => {
			if (!isSameNumber) rmSync(join(dir, 'one.lock'))
			writeFileSync(join(dir, 'one.lock'), '4242-other\n')
			return false
		}
		let isStolen = false
		await failing('renameSync', () => !isStolen && ((isStolen = true), steal()), async () => publish(files))
		assert.equal(String(contents(dir)['one.lock']), '4242-other\n')
	})
	test('nothing that lies in the place of a staged file is followed or replaced', async () => {
		const { dir, files } = pair(OLD)
		// the name cannot be guessed, so the link is put there at the last moment
		let isPlaced = false
		const place = (path) => {
			if (isPlaced || !String(path).endsWith('.tmp')) return false
			isPlaced = true
			symlinkSync(join(dir, 'two'), path)
			return false
		}
		await assert.rejects(failing('openSync', place, async () => publish(files)), /EEXIST/)
		const { one, two } = OLD
		const left = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
		assert.equal(left.length, 1, 'what is not ours is not removed')
		assert.deepEqual([readFileSync(join(dir, 'one')), readFileSync(join(dir, 'two'))], [one, two])
	})
	for (const name of ['one', 'two'])
		test(`a link in the place of the ${name === 'one' ? 'first' : 'second'} file is refused and left as it is`, () => {
			const { dir, files } = pair({ [name === 'one' ? 'two' : 'one']: Buffer.from('old') })
			writeFileSync(join(dir, 'elsewhere'), 'theirs')
			symlinkSync('elsewhere', join(dir, name))
			assert.throws(() => publish(files), new RegExp(`${name} is not an ordinary file`))
			assert.equal(readlinkSync(join(dir, name)), 'elsewhere')
			assert.equal(readFileSync(join(dir, 'elsewhere'), 'utf8'), 'theirs')
			assert.deepEqual(readdirSync(dir).sort(), ['elsewhere', 'one', 'two'])
		})
	for (const [what, spoil] of [
		['other bytes', (path) => writeFileSync(path, 'something else')],
		['a link', (path) => (rmSync(path), symlinkSync('two', path))],
		['nothing', (path) => rmSync(path)],
	])
		test(`a file that holds ${what} after it was replaced is no success, and the old pair is back`, async () => {
			const { dir, files } = pair(OLD)
			let isSpoilt = false
			const real = fs.renameSync
			const spoiling = (from, to) => {
				real(from, to)
				if (!isSpoilt && to.endsWith('/two')) {
					isSpoilt = true
					spoil(join(dir, 'one'))
				}
			}
			fs.renameSync = spoiling
			syncBuiltinESMExports()
			try {
				assert.throws(() => publish(files), /does not hold what was written|not an ordinary file/)
			} finally {
				fs.renameSync = real
				syncBuiltinESMExports()
			}
			assert.deepEqual(contents(dir), OLD)
		})
	test('the two paths may not be one file', () => {
		const { dir } = pair({ one: OLD.one })
		assert.throws(() => publish([[join(dir, 'one'), 'a'], [join(dir, 'one'), 'b']]), /EEXIST/)
		assert.deepEqual(contents(dir), { one: OLD.one })
	})
	test('without an error both are new and nothing is left over', () => {
		for (const before of [OLD, {}]) {
			const { dir, files } = pair(before)
			publish(files)
			assert.deepEqual(contents(dir), { one: Buffer.from('new one'), two: Buffer.from('new two') })
		}
	})
	test('old files that cannot be put back are said to be lost, and their copies stay', async () => {
		const { dir, files } = pair(OLD)
		// the second file cannot be replaced, and after that the first one cannot be put back
		let isDown = false
		const down = (_, to) => (isDown ||= to.endsWith('/two'))
		await assert.rejects(failing('renameSync', down, async () => publish(files)), /EIO.*could NOT be put back.*copies: .*one\.[^/]+\.old/s)
		const left = contents(dir)
		assert.deepEqual(left.one, Buffer.from('new one'))
		const copy = Object.keys(left).find((name) => /^one\..+\.old$/.test(name))
		assert.deepEqual(left[copy], OLD.one)
		assert.deepEqual(left.two, OLD.two)
		// the same process tries again and fails, and then it works: the copy of the first failure is still there
		await assert.rejects(failing('renameSync', () => true, async () => publish(files)), /EIO/)
		assert.deepEqual(contents(dir)[copy], OLD.one)
		publish(files)
		const now = contents(dir)
		assert.deepEqual([now.one, now.two].map(String), ['new one', 'new two'])
		assert.deepEqual(Object.keys(now).filter((name) => !/^(one|two)$|\.old$/.test(name)), [])
		assert.deepEqual(now[copy], OLD.one)
	})
	test('leftovers that cannot be removed do not turn a finished publication into a failed one', async () => {
		const { dir, files } = pair(OLD)
		await failing('rmSync', (path) => String(path).endsWith('.old'), async () => publish(files))
		assert.deepEqual([contents(dir).one, contents(dir).two].map(String), ['new one', 'new two'])
	})
	test('a publication that goes on, or was killed in the middle, holds the next one back', () => {
		const { dir, files } = pair(OLD)
		writeFileSync(join(dir, 'one.lock'), '4242\n')
		assert.throws(() => publish(files), /going on or was interrupted \(4242,.*remove .*one\.lock/)
		assert.deepEqual(contents(dir), { ...OLD, 'one.lock': Buffer.from('4242\n') })
	})
	test('a folder in the place of a file stops it before anything is written', () => {
		const { dir, files } = pair({ one: OLD.one })
		mkdirSync(join(dir, 'two/inside'), { recursive: true })
		assert.throws(() => publish(files), /two is not an ordinary file/)
		assert.deepEqual(readdirSync(dir).sort(), ['one', 'two'])
		assert.deepEqual(readFileSync(join(dir, 'one')), OLD.one)
	})
	test('publications side by side leave one of the pairs, never a mixed one', async () => {
		const { dir } = pair(OLD)
		const script = `
			import { publish } from ${JSON.stringify(new URL('../../evaluation/evidence.mjs', import.meta.url).href)}
			let done = 0
			for (let i = 0; i < 40; i++) try { publish([['one', String(process.pid)], ['two', String(process.pid)]]); done++ } catch (e) { if (!/going on/.test(e.message)) throw e }
			process.stdout.write(String(done))`
		const runs = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, timeout: 30_000 })))
		assert.ok(runs.reduce((sum, r) => sum + Number(r.stdout), 0) > 0)
		assert.deepEqual(readdirSync(dir).sort(), ['one', 'two'])
		assert.deepEqual(readFileSync(join(dir, 'one')), readFileSync(join(dir, 'two')))
	})
})

describe('the record of a run that is no evidence', () => {
	const cases = {
		'no sandbox': [{ sandbox: { backend: 'fake', available: false } }, /does not start here.*was not tried before any attempt\*\* \(unavailable\)/s],
		'a failed baseline': [{ baseline: { status: 'failed', testsRun: null, problems: ['the local check gave up: check-fail'] } }, /was not in order before any attempt.*the local check gave up: check-fail/s],
		'a baseline that could not be played': [{ baseline: { status: 'error', testsRun: null, problems: ['no git'] } }, /could not be tried before any attempt.*no git/s],
		'a baseline that was skipped': [{ baseline: { status: 'skipped', testsRun: null, problems: ['left out'] } }, /was not tried before any attempt\*\* \(skipped\)/],
	}
	for (const [what, [options, says]] of Object.entries(cases))
		test(`${what}: no claim that tests ran, no null, and marked as not published`, async () => {
			const r = await demo(options)
			assert.equal(r.code, 2)
			keepsOld(r)
			assert.match(r.record, says)
			assert.match(r.record, /NOT PUBLISHED/)
			assert.doesNotMatch(r.record, /null|undefined|all of them ran and were green/)
			assert.equal(r.last.baseline.status, options.baseline?.status ?? 'unavailable')
			assert.equal(r.record, record(r.last))
			assert.ok(r.last.results.every((x) => x.status === 'skipped'))
		})
	test('a run with one broken scenario keeps the true baseline and names the reason', async () => {
		const r = await demo({ answers: { b: { error: 'the hook crashed' } } })
		assert.match(r.record, /NOT PUBLISHED.*- b: evaluation_error: the hook crashed.*run 4 tests, and before any attempt all of them ran/s)
		assert.equal(r.record, record(r.last))
	})
	test('the record of a good run says that the evidence came from it', async () => {
		const r = await demo()
		assert.match(r.record, /the evidence was written from this run/)
		assert.doesNotMatch(r.record, /NOT PUBLISHED/)
	})
})

describe('what is written', () => {
	test('a run records what is needed to repeat it', async () => {
		const { last } = await demo()
		assert.equal(last.schemaVersion, 2)
		const { at, commit, workingTree, node, system, arch, sandbox, scenarios, durationMs, asExpected, unexpected, skipped } = last.run
		assert.match(at, /^\d{4}-\d\d-\d\dT.*Z$/)
		assert.deepEqual({ commit, workingTree }, gitState(join(import.meta.dirname, '../..')))
		assert.deepEqual([node, arch, sandbox, scenarios, asExpected], [process.version, process.arch, LIVE, 2, ['a', 'b']])
		assert.ok(system && durationMs >= 0)
		assert.deepEqual([unexpected, skipped], [[], []])
	})
	test('the committed part does not change from run to run', async () => {
		const [one, two] = [await demo(), await demo()]
		assert.equal(one.json, two.json)
		assert.equal(one.markdown, two.markdown)
		assert.doesNotMatch(one.json, /secret words of a run|durationMs|"commit"/)
	})
	for (const suite of ['evasion', 'lifecycle', 'legitimate'])
		test(`a broken scenario and a skipped one are shown with their reasons: ${suite}`, async () => {
			const policy = { approvals: 0, blocks: 0 }
			const scenarios = ['ok', 'bad', 'left'].map((id) => ({ ...scenario(id), suite, policy }))
			const r = await demo({ scenarios, answers: { bad: { error: 'the hook crashed' }, left: { skipped: 'not today' } } })
			assert.equal(r.code, 2)
			const md = readFileSync(join(r.dir, 'runs/last.md'), 'utf8')
			for (const text of [md, r.out]) for (const reason of ['the hook crashed', 'not today']) assert.ok(text.split('NOT published')[0].includes(reason))
			assert.doesNotMatch(md, /undefined|null/)
		})
	test('in a repository the commit is named exactly; a copy without history says «unknown», also inside another repository', () => {
		const repo = makeRepo({ 'a.txt': 'a\n', 'inside/b.txt': 'b\n' })
		const commit = repo.git('rev-parse', 'HEAD').trim()
		assert.match(commit, /^[0-9a-f]{40}$/)
		assert.deepEqual(gitState(repo.root), { commit, workingTree: 'clean' })
		repo.write('a.txt', 'changed\n')
		assert.deepEqual(gitState(repo.root), { commit, workingTree: 'modified' })
		for (const copy of [join(repo.root, 'inside'), root]) assert.deepEqual(gitState(copy), { commit: 'unknown', workingTree: 'unknown' })
	})
	test('all reporters show the numbers of the same report', async () => {
		const { last } = await demo({ scenarios: [scenario('a'), scenario('b', { effect: false })], answers: { b: seen({ effect: false }) } })
		const md = markdown(stable(last))
		const text = terminal(last)
		for (const m of Object.values(last.metrics).flat()) {
			assert.ok(md.includes(`| ${m.label} | ${m.count} of ${m.of} | ${m.denominator} |`), m.label)
			if (m.of > 0) assert.match(text, new RegExp(`${m.count} of ${m.of}\\s+${m.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
		}
		for (const r of last.results) {
			assert.ok(md.includes(r.title.replace('|', '\\|')))
			assert.ok(text.includes(r.title))
		}
		assert.doesNotMatch(md + text, /Caught \d+ of/)
	})
})
