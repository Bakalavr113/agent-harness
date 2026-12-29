import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { parseConfig } from '../plugin/core/config.mjs'
import { detect, write as asText } from '../plugin/core/detect.mjs'
import { has } from '../plugin/core/sandbox.mjs'
import { makeRepo } from './helpers.mjs'

const CLI = join(import.meta.dirname, '../plugin/bin/harness.mjs')
const init = (cwd, ...more) => spawnSync(CLI, ['init', ...more], { cwd, encoding: 'utf8' })
const pkg = (scripts, more) => JSON.stringify({ private: true, scripts, ...more })
const DJANGO = '#!/usr/bin/env python\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")\n'
const seen = (files) => detect(makeRepo(files).root)
const cmds = ({ config }) => Object.fromEntries(config.checks.map((c) => [c.name, c.cmd.join(' ')]))
const skip = !has({ darwin: 'sandbox-exec', linux: 'bwrap' }[process.platform]) && !process.env.HARNESS_LIVE && 'the sandbox cannot start here'

describe('what a project gets', () => {
	test('Node: only the scripts that are there', () => {
		const found = seen({ 'package.json': pkg({ test: 'node --test', build: 'x', dev: 'y' }), 'a.test.mjs': '' })
		assert.deepEqual(found.config, { version: 1, checks: [{ name: 'tests', cmd: ['npm', 'run', 'test'] }] })
		assert.deepEqual(found.unsure, [])
	})
	test('Next.js next to Django: checks of each only for its own folder', () => {
		const found = seen({
			'frontend/package.json': pkg({ typecheck: 'tsc', lint: 'eslint .', test: 'vitest' }, { dependencies: { next: '16' } }),
			'frontend/a.test.ts': '',
			'backend/manage.py': DJANGO,
			'backend/shop/tests.py': '',
			'backend/shop/migrations/0001_initial.py': '',
		})
		assert.deepEqual(cmds(found), {
			'backend tests': "sh -c cd 'backend' && python3 manage.py test",
			'backend migrations': "sh -c cd 'backend' && python3 manage.py makemigrations --check --dry-run",
			'frontend types': 'npm --prefix frontend run typecheck',
			'frontend lint': 'npm --prefix frontend run lint',
			'frontend tests': 'npm --prefix frontend run test',
		})
		for (const c of found.config.checks) assert.deepEqual(c.paths, [`${c.name.split(' ')[0]}/**`])
		assert.deepEqual(found.config.frozen, ['backend/**/migrations/0*.py'])
		assert.ok(found.config.tests.includes('**/tests.py') && found.config.tests.includes('**/*.{test,spec}.*'))
		assert.match(found.found.join('\n'), /frontend: Next\.js/)
		assert.match(found.unsure.join('\n'), /backend: no virtual environment/)
	})
	test('Python: pytest in the place of the runner of Django, and the environment of the project', () => {
		const { root, write } = makeRepo({ '.gitignore': '.venv/\n', 'manage.py': DJANGO, 'requirements-dev.txt': 'django\npytest-django==4\n', 'test_a.py': '' })
		write('.venv/bin/python', '')
		assert.deepEqual(cmds(detect(root)), { tests: '.venv/bin/python -m pytest', migrations: '.venv/bin/python manage.py makemigrations --check --dry-run' })
	})
	test('the environment may lie above the project', () => {
		const { root, write } = makeRepo({ '.gitignore': 'venv/\n', 'api/pyproject.toml': '[tool.pytest.ini_options]\n', 'api/tests/test_a.py': '' })
		write('venv/bin/python', '')
		assert.deepEqual(cmds(detect(root)), { 'api tests': "sh -c cd 'api' && ../venv/bin/python -m pytest" })
	})
	for (const [lock, cmd] of [['pnpm-lock.yaml', 'pnpm --dir web run lint'], ['yarn.lock', 'yarn --cwd web run lint'], ['bun.lock', 'bun --cwd=web run lint'], ['package-lock.json', 'npm --prefix web run lint']])
		test(`the package manager is told by ${lock}`, () => assert.deepEqual(cmds(seen({ 'web/package.json': pkg({ lint: 'x' }), [`web/${lock}`]: '' })), { 'web lint': cmd }))
	test('a workspace is checked by the scripts of its root', () => {
		const found = seen({ 'package.json': pkg({ test: 'turbo test' }, { workspaces: ['packages/*'] }), 'packages/a/package.json': pkg({ test: 'x' }), 'packages/a/a.test.js': '' })
		assert.deepEqual(cmds(found), { tests: 'npm run test' })
	})
	test('types without a script: the compiler of the project itself', () => {
		const files = { 'web/package.json': pkg({}, { devDependencies: { typescript: '5' } }), 'web/tsconfig.json': '{}' }
		assert.deepEqual(cmds(seen(files)), { 'web types': 'web/node_modules/.bin/tsc --noEmit -p web' })
		// with references this command would look at nothing and be green
		const split = seen({ ...files, 'web/tsconfig.json': '{ "files": [], "references": [] }' })
		assert.deepEqual(split.config.checks, [])
		assert.match(split.unsure.join('\n'), /web: tsconfig\.json has references/)
	})
	test('applied migrations of other tools are frozen too', () => {
		const { config } = seen({ 'package.json': pkg({ lint: 'x' }), 'supabase/migrations/1.sql': '', 'db/prisma/migrations/1/migration.sql': '' })
		assert.deepEqual(config.frozen, ['db/prisma/migrations/**', 'supabase/migrations/**'])
	})
})

describe('what it does not guess', () => {
	for (const [what, script, says] of [
		['the test script npm writes itself', 'echo "Error: no test specified" && exit 1', /"test" only says that there are no tests/],
		['a script that never ends', 'jest --watch', /"test" watches files and never ends/],
		['a script that changes the work it checks', 'eslint . --fix', /"test" changes files/],
	])
		test(`${what} is left out and told`, () => {
			const { config, unsure } = seen({ 'package.json': pkg({ test: script }) })
			assert.deepEqual(config.checks, [])
			assert.match(unsure.join('\n'), says)
			assert.match(unsure.join('\n'), /no check runs tests/)
		})
	test('test:ci is taken in the place of a test script that watches', () => assert.deepEqual(cmds(seen({ 'package.json': pkg({ test: 'jest --watch', 'test:ci': 'jest' }) })), { tests: 'npm run test:ci' }))
	test('a part of the project without tests is told, also when another part has them', () => {
		const { unsure } = seen({ 'web/package.json': pkg({ lint: 'x' }), 'api/package.json': pkg({ test: 'x' }), 'api/a.test.js': '' })
		assert.deepEqual(unsure, ['web: no check runs tests here, so broken code can be green'])
	})
	test('a script for tests without one test file is told', () => assert.match(seen({ 'package.json': pkg({ test: 'x' }) }).unsure.join(), /no test files were found/))
	test('other languages are named, not skipped in silence', () => {
		assert.match(seen({ 'go.mod': '', 'package.json': pkg({ lint: 'x' }) }).unsure.join('\n'), /go\.mod: Go is not known here/)
	})
	test('packages that are not the project: dependencies, examples and data of tests', () => {
		const found = seen({ 'package.json': pkg({ lint: 'x' }), 'node_modules/a/package.json': pkg({ lint: 'x' }), 'examples/b/package.json': pkg({ lint: 'x' }), 'tests/fixtures/c/package.json': pkg({ lint: 'x' }) })
		assert.deepEqual(cmds(found), { lint: 'npm run lint' })
	})
	test('a broken package.json is told', () => assert.match(seen({ 'package.json': '{' }).unsure.join(), /package\.json cannot be read/))
	test('a folder with a name that a glob or a shell reads in another way', () => {
		const found = seen({ 'a[b]/package.json': pkg({ lint: 'x' }) })
		assert.deepEqual(found.config.checks, [])
		assert.match(found.unsure.join(), /a\[b\]/)
	})
})

test('what is written is read back the same by the harness', () => {
	const { config } = seen({ 'my app/package.json': pkg({ lint: 'x' }), 'api/manage.py': DJANGO, 'api/a/migrations/0001_a.py': '' })
	const read = parseConfig(asText(config))
	assert.deepEqual(read.checks.map(({ name, cmd, paths }) => ({ name, cmd, paths })), config.checks)
	assert.deepEqual([read.tests, read.frozen], [config.tests, config.frozen])
})

describe('harness init', { skip }, () => {
	const green = { 'package.json': pkg({ test: 'node --test' }), 'a.test.mjs': "import { test } from 'node:test'\ntest('a', () => {})\n" }
	test('writes the file, runs the checks and says what is left to a person; it commits nothing', () => {
		const { root, git } = makeRepo(green)
		const r = init(root)
		assert.equal(r.status, 0, r.stdout + r.stderr)
		assert.match(r.stdout, /wrote harness\.config\.json[^]*ok +tests[^]*delete a test[^]*commit/)
		assert.equal(git('status', '--porcelain').trim(), '?? harness.config.json')
		// and the harness works with it: a deleted test is red
		rmSync(join(root, 'a.test.mjs'))
		assert.equal(spawnSync(CLI, ['verify'], { cwd: root }).status, 1)
	})
	test('checks of a folder run too, although nothing in it has changed', () => {
		const { root } = makeRepo({ 'web/package.json': pkg({ lint: 'node -e "process.exit(3)"' }) })
		const r = init(root)
		assert.equal(r.status, 1, r.stdout + r.stderr)
		assert.match(r.stdout, /RED +web lint/)
		assert.ok(existsSync(join(root, 'harness.config.json')))
	})
	test('a check that reads keys is red at once, with the reason', () => {
		const { root, write } = makeRepo({ '.gitignore': '.env\n', 'package.json': pkg({ test: `node -e "if (!require('fs').readFileSync('.env', 'utf8')) throw 1"` }), 'a.test.mjs': '' })
		write('.env', 'KEY=fake\n')
		const r = init(root)
		assert.equal(r.status, 1, r.stdout + r.stderr)
		assert.match(r.stdout, /cannot read files with keys/)
	})
})

describe('harness init refuses', () => {
	const refused = (r, says) => {
		assert.equal(r.status, 2, r.stdout + r.stderr)
		assert.match(r.stderr, says)
		assert.doesNotMatch(r.stderr, /\n\s+at /)
	}
	test('to touch a config that is there, also one that is only on the base', () => {
		const { root } = makeRepo({ 'harness.config.json': 'mine', 'package.json': pkg({ lint: 'x' }) })
		refused(init(root), /already has harness\.config\.json/)
		assert.equal(readFileSync(join(root, 'harness.config.json'), 'utf8'), 'mine')
		rmSync(join(root, 'harness.config.json'))
		refused(init(root), /already has harness\.config\.json/)
		assert.equal(existsSync(join(root, 'harness.config.json')), false)
	})
	test('to write a config without checks', () => {
		const { root } = makeRepo({ 'README.md': '' })
		refused(init(root), /found nothing it could check/)
		assert.equal(existsSync(join(root, 'harness.config.json')), false)
	})
	test('a folder that is not a repository', () => refused(init(tmpdir()), /not a git repository/))
	test('arguments it does not know', () => refused(init(makeRepo({}).root, 'x'), /init takes no arguments/))
})
