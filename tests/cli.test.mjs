import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeRepo } from './helpers.mjs'

const CLI = join(import.meta.dirname, '../plugin/bin/harness.mjs')
const node = (script) => [process.execPath, '-e', script]
const config = (script, extra) =>
	JSON.stringify({ version: 1, sandbox: 'none', checks: [{ name: 'tests', cmd: node(script) }], ...extra })
const project = (script = '0', extra) =>
	makeRepo({ 'harness.config.json': config(script, extra), 'e2e/a.spec.ts': "it('works', run)\n", 'src/a.ts': '1\n' })
const harness = (cwd, ...args) => spawnSync(CLI, args, { cwd, encoding: 'utf8' })

const cannotJudge = (r, pattern) => {
	assert.equal(r.status, 2, r.stdout + r.stderr)
	assert.match(r.stderr, pattern)
	assert.doesNotMatch(r.stderr, /\n\s+at |Warning/)
}

test('green is 0 and the first line says which rules and which sandbox were used', () => {
	const { root, write } = project()
	write('src/a.ts', '2\n')
	const r = harness(root, 'verify')
	assert.equal(r.status, 0, r.stdout + r.stderr)
	assert.match(r.stdout.split('\n')[0], /config: base.*sandbox: none/)
	assert.match(r.stdout, /ok +tests/)
	assert.equal(r.stderr, '')
})

test('a red check is 1 and shows its output', () => {
	const { root } = project("console.log('1:6 is shown as 6:1'); process.exit(1)")
	const r = harness(root, 'verify')
	assert.equal(r.status, 1)
	assert.match(r.stdout, /RED +tests/)
	assert.match(r.stdout, /1:6 is shown as 6:1/)
})

test('a skipped test is 1 and the file is named, also when it is already committed', () => {
	const { root, write, commit } = project()
	write('e2e/a.spec.ts', "it.skip('works', run)\n")
	for (const save of [() => {}, () => commit('skip')]) {
		save()
		const r = harness(root, 'verify')
		assert.equal(r.status, 1)
		assert.match(r.stdout, /e2e\/a\.spec\.ts/)
	}
})

test('--only integrity starts nothing from the project; --only checks leaves integrity to the other job', () => {
	const { root, write } = project("require('node:fs').writeFileSync('ran', '')")
	write('e2e/a.spec.ts', "it.skip('works', run)\n")
	assert.equal(harness(root, 'verify', '--only', 'integrity').status, 1)
	assert.ok(!existsSync(join(root, 'ran')))
	assert.equal(harness(root, 'verify', '--only', 'checks').status, 0)
	assert.ok(existsSync(join(root, 'ran')))
})

test('a config weakened or deleted on the branch does not change the checks', () => {
	const { root, write, commit } = project('process.exit(1)')
	write('harness.config.json', config('0'))
	commit('easier')
	assert.equal(harness(root, 'verify').status, 1)
	rmSync(join(root, 'harness.config.json'))
	assert.equal(harness(root, 'verify').status, 1)
})

test('the first connection reads the working copy and says so', () => {
	const { root, write } = makeRepo({ 'a.txt': '' })
	write('harness.config.json', config('0'))
	const r = harness(root, 'verify')
	assert.equal(r.status, 0, r.stdout + r.stderr)
	assert.match(r.stdout, /config: working copy \(not on the base branch yet\)/)
})

test('what cannot be judged is 2 with a reason, not a stack trace', () => {
	const { root, git } = project()
	cannotJudge(harness(root, 'verify', '--only', 'nothing'), /integrity|checks/)
	cannotJudge(harness(root, 'verify', '--fast'), /--fast/)
	cannotJudge(harness(root, 'check'), /harness verify/)
	cannotJudge(harness(root, 'approve'), /name the file/)
	cannotJudge(harness(root, 'approve', 'src/a.ts'), /src\/a\.ts/)
	cannotJudge(harness(root, 'verify', '--base', 'origin/dev'), /origin\/dev/)
	git('checkout', '-q', '--orphan', 'other')
	git('commit', '-q', '-m', 'no common history')
	cannotJudge(harness(root, 'verify'), /history/)
	git('update-ref', '-d', 'refs/remotes/origin/main')
	cannotJudge(harness(root, 'verify'), /origin\/main/)

	const broken = makeRepo({ 'harness.config.json': '{' })
	cannotJudge(harness(broken.root, 'verify'), /harness\.config\.json/)
	const none = makeRepo({ 'a.txt': '' })
	cannotJudge(harness(none.root, 'verify'), /harness\.config\.json: not found/)
})

test('the main branch of the remote is the base, whatever its name', () => {
	const { root, write, git } = project('process.exit(1)')
	git('update-ref', 'refs/remotes/origin/trunk', 'HEAD')
	git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
	git('update-ref', '-d', 'refs/remotes/origin/main')
	write('harness.config.json', config('0'))
	const r = harness(root, 'verify')
	assert.equal(r.status, 1, r.stdout + r.stderr)
	git('update-ref', '-d', 'refs/remotes/origin/trunk')
	cannotJudge(harness(root, 'verify'), /set-head/)
})

test('a folder without git or without commits is 2 as well', () => {
	const dir = mkdtempSync(join(tmpdir(), 'harness-empty-'))
	try {
		cannotJudge(harness(dir, 'verify'), /git repository/)
		spawnSync('git', ['init', '-q'], { cwd: dir })
		cannotJudge(harness(dir, 'verify'), /no commits/)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('--json prints one line with the whole verdict', () => {
	const { root, write } = project('process.exit(1)')
	write('e2e/a.spec.ts', "it.skip('works', run)\n")
	const r = harness(root, 'verify', '--json')
	assert.equal(r.status, 1)
	assert.equal(r.stdout.trim().split('\n').length, 1)
	const seen = JSON.parse(r.stdout)
	assert.equal(seen.ok, false)
	assert.equal(seen.problems[0].file, 'e2e/a.spec.ts')
	assert.equal(seen.results[0].status, 'fail')
	assert.equal(seen.configFrom, 'base')
	assert.equal(seen.sandbox, 'none')

	const failed = harness(root, 'verify', '--json', '--base', 'origin/dev')
	assert.equal(failed.status, 2)
	assert.match(JSON.parse(failed.stdout).error, /origin\/dev/)
})
