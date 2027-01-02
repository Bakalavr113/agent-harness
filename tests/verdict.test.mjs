import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { has } from '../plugin/core/sandbox.mjs'
import { makeRepo } from './helpers.mjs'

const CLI = join(import.meta.dirname, '../plugin/bin/harness.mjs')
const node = (name, script, extra) => ({ name, cmd: [process.execPath, '-e', script], ...extra })
const GOOD = node('good', '0')
const BAD = node('bad', "console.log('1:6'); process.exit(1)")
const GONE = { name: 'gone', cmd: ['no-such-program-here'] }
const SLOW = node('slow', 'setTimeout(() => {}, 60000)', { timeoutSec: 1 })
const FIELDS = ['schemaVersion', 'verdict', 'reason', 'ok', 'scope', 'summary', 'incomplete', 'problems', 'look', 'results', 'withheld', 'configFrom', 'sandbox']

const project = (checks, extra) =>
	makeRepo({ 'harness.config.json': JSON.stringify({ version: 1, sandbox: 'none', checks, ...extra }), 'a.test.js': "test('a', f)\n" })

/** stdout has to be one JSON document, whatever happened */
function verify(root, args = [], { command = [process.execPath, '--disable-warning=ExperimentalWarning', CLI], env } = {}) {
	const [program, ...first] = command
	const r = spawnSync(program, [...first, 'verify', '--json', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } })
	const seen = JSON.parse(r.stdout)
	for (const field of FIELDS) assert.ok(field in seen, `${field} is not there`)
	assert.equal(seen.schemaVersion, 1)
	assert.equal(r.status, { PASSED: 0, FAILED: 1, INCONCLUSIVE: 2 }[seen.verdict])
	assert.equal(seen.ok, seen.verdict === 'PASSED')
	return { ...seen, exit: r.status, stderr: r.stderr }
}
const is = ({ verdict, reason, exit }) => [verdict, reason, exit]
const counts = (...n) => Object.fromEntries(['configured', 'started', 'passed', 'failed', 'skipped', 'unfinished'].map((k, i) => [k, n[i]]))

describe('the verdict, its reason and the exit code', () => {
	test('all checks passed', () => {
		const r = verify(project([GOOD]).root)
		assert.deepEqual(is(r), ['PASSED', 'CHECKS_PASSED', 0])
		assert.deepEqual([r.scope, r.summary, r.incomplete], ['full', counts(1, 1, 1, 0, 0, 0), []])
	})
	test('a check that ran and returned nonzero', () => {
		const r = verify(project([GOOD, BAD]).root)
		assert.deepEqual(is(r), ['FAILED', 'CHECK_FAILED', 1])
		assert.deepEqual(r.summary, counts(2, 2, 1, 1, 0, 0))
	})
	test('a program that is missing did not fail, it never ran', () => {
		const r = verify(project([GOOD, GONE]).root)
		assert.deepEqual(is(r), ['INCONCLUSIVE', 'CHECK_NOT_STARTED', 2])
		assert.deepEqual([r.summary, r.incomplete], [counts(2, 1, 1, 0, 0, 1), ['gone']])
		assert.match(r.results[1].out, /no-such-program-here/)
	})
	test('a shell that did run and did not find a program is a failure', () => {
		const r = verify(project([{ name: 'sh', cmd: ['sh', '-c', 'no-such-program-here'] }]).root)
		assert.deepEqual(is(r), ['FAILED', 'CHECK_FAILED', 1])
	})
	test('a check that was stopped by its time limit', () => {
		const r = verify(project([SLOW]).root)
		assert.deepEqual(is(r), ['INCONCLUSIVE', 'CHECK_TIMEOUT', 2])
		assert.deepEqual([r.summary, r.incomplete], [counts(1, 1, 0, 0, 0, 1), ['slow']])
	})
	test('a failure is kept next to checks that did not finish, and both are listed', () => {
		const r = verify(project([GONE, BAD, SLOW]).root)
		assert.deepEqual(is(r), ['FAILED', 'CHECK_FAILED', 1])
		assert.deepEqual([r.summary, r.incomplete], [counts(3, 2, 0, 1, 0, 2), ['gone', 'slow']])
		assert.deepEqual(r.results.map((x) => x.status), ['unfinished', 'fail', 'unfinished'])
	})
	test('a broken rule is a failure, and a red check beside it is not lost', () => {
		const { root, write } = project([BAD, GONE])
		write('a.test.js', "test.skip('a', f)\n")
		const r = verify(root)
		assert.deepEqual(is(r), ['FAILED', 'INTEGRITY_VIOLATION', 1])
		assert.deepEqual([r.problems.length, r.summary.failed, r.incomplete], [1, 1, ['gone']])
	})
	test('--only checks does not speak about the rules', () => {
		const { root, write } = project([GOOD])
		write('a.test.js', "test.skip('a', f)\n")
		const r = verify(root, ['--only', 'checks'])
		assert.deepEqual([...is(r), r.scope], ['PASSED', 'CHECKS_PASSED', 0, 'checks'])
	})
	test('--only integrity starts nothing and says so', () => {
		const { root, write } = project([BAD, GONE])
		const clean = verify(root, ['--only', 'integrity'])
		assert.deepEqual([...is(clean), clean.scope, clean.sandbox], ['PASSED', 'INTEGRITY_PASSED', 0, 'integrity', 'not used'])
		assert.deepEqual(clean.summary, counts(2, 0, 0, 0, 0, 0))
		write('a.test.js', "test.skip('a', f)\n")
		assert.deepEqual(is(verify(root, ['--only', 'integrity'])), ['FAILED', 'INTEGRITY_VIOLATION', 1])
	})
})

describe('when no check watches what has changed', () => {
	const only = { paths: ['src/**'] }
	const docs = (checks) => {
		const p = project(checks)
		p.write('README.md', 'words')
		return p.root
	}
	test('nothing was run, and that is not green', () => {
		for (const args of [[], ['--only', 'checks']]) {
			const r = verify(docs([node('ui', '0', only)]), args)
			assert.deepEqual([...is(r), r.summary], ['INCONCLUSIVE', 'NO_APPLICABLE_CHECKS', 2, counts(1, 0, 0, 0, 1, 0)])
		}
	})
	test('one check without paths is enough', () => assert.deepEqual(is(verify(docs([node('ui', '0', only), GOOD]))), ['PASSED', 'CHECKS_PASSED', 0]))
	test('integrity has its own answer', () => assert.equal(verify(docs([node('ui', '0', only)]), ['--only', 'integrity']).exit, 0))
	test('a broken rule is still a failure', () => {
		const { root, write } = project([node('ui', '0', only)])
		write('a.test.js', "test.skip('a', f)\n")
		assert.deepEqual(is(verify(root)), ['FAILED', 'INTEGRITY_VIOLATION', 1])
	})
})

describe('an error has the same shape, and what is not known is null', () => {
	const refused = (r, reason, says) => {
		assert.deepEqual(is(r), ['INCONCLUSIVE', reason, 2])
		assert.match(r.error, says)
		assert.match(r.stderr, says)
		for (const field of ['summary', 'results', 'problems', 'configFrom', 'sandbox']) assert.equal(r[field], null, field)
	}
	test('a config that cannot be read', () => refused(verify(makeRepo({ 'harness.config.json': '{' }).root), 'CONFIG_INVALID', /not valid JSON/))
	test('no config', () => refused(verify(makeRepo({ 'a.txt': '' }).root), 'CONFIG_MISSING', /not found/))
	test('a base that is not there', () => {
		const r = verify(project([GOOD]).root, ['--base', 'origin/dev', '--only', 'checks'])
		refused(r, 'REF_UNAVAILABLE', /origin\/dev/)
		assert.equal(r.scope, 'checks')
	})
	test('arguments that are not known', () => {
		const r = verify(project([GOOD]).root, ['--fast'])
		refused(r, 'USAGE', /--fast/)
		assert.equal(r.scope, null)
	})
})

describe('without a sandbox nothing is run', () => {
	/** macOS: the program of the sandbox may not be started; Linux: it is not there */
	const places = []
	const withoutSandbox = () => {
		const run = [process.execPath, '--disable-warning=ExperimentalWarning', CLI]
		if (process.platform === 'darwin') return { command: ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny process-exec (literal "/usr/bin/sandbox-exec"))', ...run] }
		const bin = mkdtempSync(join(tmpdir(), 'harness-bin-'))
		places.push(bin)
		symlinkSync(spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim(), join(bin, 'git'))
		return { command: run, env: { PATH: bin } }
	}
	process.on('exit', () => places.forEach((p) => rmSync(p, { recursive: true, force: true })))
	const skip = process.platform === 'darwin' && !has('sandbox-exec') && !process.env.HARNESS_LIVE && 'this is already a sandbox, and another one cannot be started'

	test('it is inconclusive, and the check has not run', { skip }, () => {
		const r = verify(project([BAD], { sandbox: 'auto' }).root, [], withoutSandbox())
		assert.deepEqual(is(r), ['INCONCLUSIVE', 'SANDBOX_UNAVAILABLE', 2])
		assert.deepEqual([r.summary, r.sandbox], [counts(1, 0, 0, 0, 0, 1), 'auto'])
		assert.match(r.error, /Only the owner may decide/)
		assert.match(r.stderr, /Only the owner may decide/)
	})
	test('a broken rule is still a failure', { skip }, () => {
		const { root, write } = project([GOOD], { sandbox: 'auto' })
		write('a.test.js', "test.skip('a', f)\n")
		const r = verify(root, [], withoutSandbox())
		assert.deepEqual([...is(r), r.incomplete], ['FAILED', 'INTEGRITY_VIOLATION', 1, ['good']])
	})
})

test('macOS: a sandbox that starts for a probe and not for a check is no failure of the check', { skip: (process.platform !== 'darwin' || !has('sandbox-exec')) && 'needs sandbox-exec' }, () => {
	const nested = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', process.execPath, '--disable-warning=ExperimentalWarning', CLI]
	assert.deepEqual(is(verify(project([BAD], { sandbox: 'auto' }).root, [], { command: nested })), ['INCONCLUSIVE', 'SANDBOX_UNAVAILABLE', 2])
})

const live = !has({ darwin: 'sandbox-exec', linux: 'bwrap' }[process.platform]) && !process.env.HARNESS_LIVE && 'the sandbox cannot start here'
test('live: inside the sandbox a missing program is told from a red check too', { skip: live }, () => {
	const r = verify(project([GONE, BAD], { sandbox: 'auto' }).root)
	assert.deepEqual(r.results.map((x) => [x.status, x.reason]), [['unfinished', 'CHECK_NOT_STARTED'], ['fail', undefined]])
})
