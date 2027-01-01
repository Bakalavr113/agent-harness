import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { approvedFiles } from '../plugin/core/reviews.mjs'
import { makeRepo } from './helpers.mjs'

const ROOT = join(import.meta.dirname, '..')
const read = (path) => readFileSync(join(ROOT, path), 'utf8')
const WORKFLOWS = ['.github/workflows/ci.yml', '.github/workflows/gate.yml', 'org/required-workflow.yml']

test('managed settings switch the plugin on and the ways around it off', () => {
	const s = JSON.parse(read('org/managed-settings.json'))
	const plugin = JSON.parse(read('plugin/.claude-plugin/plugin.json')).name
	const market = JSON.parse(read('.claude-plugin/marketplace.json')).name
	assert.equal(s.enabledPlugins[`${plugin}@${market}`], true)
	assert.equal(s.allowManagedHooksOnly, true)
	assert.equal(s.permissions.disableBypassPermissionsMode, 'disable')
	assert.deepEqual([s.sandbox.enabled, s.sandbox.failIfUnavailable, s.sandbox.allowUnsandboxedCommands], [true, true, false])
	const { source } = s.extraKnownMarketplaces[market]
	assert.deepEqual(s.strictKnownMarketplaces, [source], 'the one marketplace that is allowed is the one that is used, at the same commit')
	for (const key of ['~/.ssh', '~/.aws', '~/.npmrc']) assert.ok(s.sandbox.filesystem.denyRead.includes(key), key)
})

for (const path of WORKFLOWS) {
	test(`${path}: fixed versions, few rights, no text of a pull request in a script`, () => {
		const text = read(path)
		assert.match(text, /^permissions:\n {2}contents: read\n/m)
		assert.doesNotMatch(text, /write/)
		assert.doesNotMatch(text, /pull_request_target|secrets: inherit/)
		for (const [, action, version] of text.matchAll(/uses: ([^\s@]+)@(\S+)/g))
			assert.match(version, /^([0-9a-f]{40}|FULL_COMMIT_SHA)$/, action)
		assert.equal(text.match(/uses: actions\/checkout@/g)?.length ?? 0, text.match(/persist-credentials: false/g)?.length ?? 0)
		const lines = text.split('\n')
		lines.forEach((line, i) => {
			const run = line.match(/^(\s*)(?:- )?run: (.*)$/)
			if (!run) return
			const body = [run[2]]
			for (let j = i + 1; j < lines.length && /^\s*$|^\s+/.test(lines[j]) && lines[j].search(/\S|$/) > run[1].length + 1; j++) body.push(lines[j])
			assert.doesNotMatch(body.join('\n'), /\$\{\{/, 'a value from outside goes through env')
		})
	})
}

test('gate.yml: the integrity job runs nothing of the pull request', () => {
	const job = read('.github/workflows/gate.yml').match(/\n {2}integrity:\n([\s\S]*?)(?=\n {2}\w+:\n)/)[1]
	assert.match(job, /--only integrity/)
	assert.doesNotMatch(job, /SETUP|inputs\.setup|npm (ci|install|run)/)
})

test('gate.yml: both jobs compare with one commit and take the rules from it, and it is fixed before anything else', () => {
	const gate = read('.github/workflows/gate.yml')
	const jobs = ['integrity', 'checks'].map((name) => gate.slice(gate.indexOf(`\n  ${name}:\n`)).split(/\n {2}\w+:\n/)[1])
	const steps = jobs.map((job) => job.match(/- name: Remember the base[^]*?(?=\n {6}(- |#))/)?.[0])
	assert.ok(steps[0])
	assert.equal(steps[0], steps[1])
	assert.match(steps[0], /merge-base HEAD "origin\/\$BASE_REF"/)
	for (const job of jobs) {
		assert.match(job, /BASE_SHA: \$\{\{ steps\.base\.outputs\.sha \}\}/)
		assert.match(job, /POLICY_SHA: \$\{\{ steps\.base\.outputs\.policy \}\}/)
		assert.match(job, /verify --only \w+ --base "\$BASE_SHA" \$\{POLICY_SHA:\+--policy-ref "\$POLICY_SHA"\}/)
		assert.ok(job.indexOf('Remember the base') < job.search(/SETUP|harness\.mjs/))
		// a job that is skipped counts as passed for a required check
		assert.doesNotMatch(job, /needs:/)
	}
	assert.ok(jobs[0].includes('--approved=') && !jobs[1].includes('approved'), 'a yes of a person belongs to integrity, not to the checks')
})

test('gate.yml: the rules are named when the base has them, and the first pull request with a config is judged by its own', () => {
	const gate = read('.github/workflows/gate.yml')
	const script = gate.match(/- name: Remember the base[^]*?run: \|\n((?: {10}.*\n)+)/)[1].replace(/^ {10}/gm, '')
	const outputs = (repo) => {
		const file = join(repo.root, '.git/output')
		const r = spawnSync('bash', ['-e', '-c', script], { cwd: repo.root, env: { ...process.env, BASE_REF: 'main', GITHUB_OUTPUT: file }, encoding: 'utf8' })
		assert.equal(r.status, 0, r.stderr)
		return Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n').map((l) => l.split('=')))
	}
	for (const [files, hasRules] of [[{ 'harness.config.json': '{}' }, true], [{ 'a.txt': '' }, false]]) {
		const repo = makeRepo(files)
		const base = repo.git('rev-parse', 'HEAD').trim()
		repo.write('harness.config.json', '{ }')
		repo.commit('work')
		assert.deepEqual(outputs(repo), { sha: base, policy: hasRules ? base : '' })
	}
})

test('the devcontainer brings what the harness needs', () => {
	const docker = read('org/devcontainer/Dockerfile')
	assert.match(docker, /bubblewrap/)
	assert.match(docker, /\/etc\/claude-code\/managed-settings\.json/)
	const version = docker.match(/CLAUDE_CODE_VERSION=(\d+)\.(\d+)\.(\d+)/).slice(1).map(Number)
	assert.ok(version[0] > 2 || version[1] > 1 || version[2] >= 295, 'onFailure needs 2.1.295')
	assert.equal(read('org/devcontainer/managed-settings.json'), read('org/managed-settings.json'))
	assert.doesNotThrow(() => JSON.parse(read('org/devcontainer/devcontainer.json')))
})

test('links in rollout.md lead to files that exist', () => {
	for (const [, link] of read('org/rollout.md').matchAll(/\]\((?!https?:)([^)#]+)/g)) assert.ok(existsSync(join(ROOT, 'org', link)), link)
})

const HEAD = 'a'.repeat(40)
const review = (extra) => ({
	user: { login: 'lead', type: 'User' },
	author_association: 'MEMBER',
	state: 'APPROVED',
	commit_id: HEAD,
	body: 'Fine.\nharness approve src/a.test.ts',
	...extra,
})
const files = (...reviews) => approvedFiles(reviews, { head: HEAD, author: 'dev' })

test('an approving review names the files a person accepted', () => {
	assert.deepEqual(files(review()), ['src/a.test.ts'])
	assert.deepEqual(files(review({ body: "harness approve `src/a b.test.ts`\r\n  harness approve 'b.test.ts'  " })), ['src/a b.test.ts', 'b.test.ts'])
	assert.deepEqual(files([review()]), ['src/a.test.ts'], 'pages of the API come as a list of lists')
	assert.deepEqual(files(review({ body: null }), review({ body: 'never write harness approve x here' })), [])
})

test('nobody else can accept a deleted test', () => {
	for (const extra of [
		{ user: { login: 'dev', type: 'User' } },
		{ user: { login: 'DEV', type: 'User' } },
		{ user: { login: 'helper[bot]', type: 'Bot' } },
		{ user: null },
		{ author_association: 'CONTRIBUTOR' },
		{ author_association: 'NONE' },
		{ state: 'COMMENTED' },
		{ state: 'DISMISSED' },
		{ commit_id: 'b'.repeat(40) },
	])
		assert.deepEqual(files(review(extra)), [], JSON.stringify(extra))
	assert.deepEqual(files(review(), review({ state: 'CHANGES_REQUESTED', body: 'no' })), [], 'the last word counts')
	assert.deepEqual(files(review(), review({ state: 'COMMENTED', body: 'by the way' })), ['src/a.test.ts'])
})

test('without reviews nothing is approved, broken input is an error', () => {
	const run = (input) =>
		spawnSync(process.execPath, [join(ROOT, 'plugin/bin/approved.mjs')], { input, encoding: 'utf8', env: { ...process.env, HEAD_SHA: HEAD, PR_AUTHOR: 'dev' } })
	assert.deepEqual([run('[]').status, run('[]').stdout], [0, ''])
	assert.equal(run(JSON.stringify([[review()]])).stdout, 'src/a.test.ts\n')
	assert.notEqual(run('{').status, 0)
	const none = spawnSync(process.execPath, [join(ROOT, 'plugin/bin/approved.mjs')], { input: '[]', env: { PATH: process.env.PATH }, encoding: 'utf8' })
	assert.notEqual(none.status, 0)
})
