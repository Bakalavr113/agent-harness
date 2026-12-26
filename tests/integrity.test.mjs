import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseConfig } from '../plugin/core/config.mjs'
import { inspect } from '../plugin/core/integrity.mjs'
import { makeRepo } from './helpers.mjs'

const config = parseConfig(
	JSON.stringify({ version: 1, checks: [{ name: 'a', cmd: ['a'] }], frozen: ['db/**'], rules: ['/biome.json'] }),
)
const OLD_TEST = [
	"import { x } from './x'",
	"test('three', () => {",
	'\texpect(x).toBe(3)',
	'\texpect(x).not.toBe(4)',
	'})',
	'',
].join('\n')
const start = {
	'src/a.test.ts': OLD_TEST,
	'src/a.ts': 'export const x = 3\n',
	'src/old.ts': '// @ts-ignore\nexport const y: number = "1"\n',
	'src/old.test.ts': "test.skip('later', () => {})\ntest('one', () => {})\n",
	'e2e-local/app.spec.ts': "test('opens', () => {})\n",
	'db/001.sql': 'select 1;\n',
	'biome.json': '{}\n',
}
const repo = () => makeRepo(start)
const look = (r) => {
	const found = inspect(r.root, { base: 'origin/main', config })
	return { ...found, codes: found.problems.map((p) => p.code), looks: found.look.map((l) => l.code) }
}
const added = (path, line) => {
	const r = repo()
	r.write(path, `${start[path] ?? ''}${line}\n`)
	return look(r)
}

test('an untouched project has nothing to report', () => {
	assert.deepEqual(inspect(repo().root, { base: 'origin/main', config }), { problems: [], look: [], changed: [] })
})

for (const line of [
	"test.skip('x', () => {})",
	"it.only('x', () => {})",
	"it.todo('x')",
	"xit('x', () => {})",
	"fdescribe('x', () => {})",
	"describe.skipIf(true)('x', () => {})",
	"test.describe.only('x', () => {})",
	"test.fixme('x', () => {})",
	"test['skip']('x', () => {})",
	"test('x', { skip: true }, () => {})",
	'  .skip(true)',
	'@pytest.mark.skip',
	"xcontext('x', () => {})",
	"t.skip('later')",
	'this.skip()',
	'ctx.skip()',
	'pytest.skip("later")',
	'pytestmark = pytest.mark.skip',
	'self.skipTest("later")',
	'\tskip: true,',
	"test('x', { todo: 'later' }, () => {})",
	"/* later */ it.skip('x', run)",
])
	test(`a test that does not run is a problem: ${line}`, () => {
		const { problems, codes } = added('e2e-local/app.spec.ts', line)
		assert.deepEqual(codes, ['test-skipped'])
		assert.equal(problems[0].file, 'e2e-local/app.spec.ts')
		assert.ok(problems[0].text.includes(line.trim()))
	})

test('a new test file that git does not know yet is read too', () => {
	assert.deepEqual(added('src/new.test.ts', "it.skip('x', run)").codes, ['test-skipped'])
})

test('ordinary code may use the same words', () => {
	assert.deepEqual(added('src/a.ts', 'const only = it.only; list.skip(3)').codes, [])
	for (const line of [
		'expect(page.skip).toBe(1); const profit = fit',
		"add({ id: 1, todo: 'Buy milk' })",
		"\ttodo: 'Buy milk',",
		'expect(fit(box, 10)).toBe(3)',
		"db.find({ skip: 'x' })",
		'// never use it.skip here',
		' * it.only is not allowed',
		'# pytest.skip is not allowed',
	])
		assert.deepEqual(added('src/a.test.ts', line).codes, [], line)
})

for (const [line, code] of [
	['// @ts-nocheck', 'types-silenced'],
	['// @ts-ignore', 'types-silenced'],
	['/* @ts-expect-error */', 'types-silenced'],
	['x = 1  # type: ignore', 'types-silenced'],
	['// biome-ignore lint/a: b', 'lint-silenced'],
	['/* eslint-disable */', 'lint-silenced'],
	['import os  # noqa', 'lint-silenced'],
])
	test(`${code}: ${line}`, () => {
		assert.deepEqual(added('src/a.ts', line).codes, [code])
		assert.deepEqual(added('docs/guide.md', line).codes, [], 'a document may talk about it')
	})

test('what was on the base already is not reported, also when its file is edited or the line moves', () => {
	const r = repo()
	r.write('src/old.ts', 'export const z = 1\n\t// @ts-ignore\nexport const y: number = "1"\n')
	r.write('src/old.test.ts', "test('one', () => {})\ntest.skip('later', () => {})\n")
	assert.deepEqual(look(r).codes, [])
	r.write('src/old.test.ts', "test.skip('later', () => {})\ntest.skip('later', () => {})\n")
	assert.deepEqual(look(r).codes, ['test-skipped'], 'a second copy of an old line is new')
})

test('a silenced line that moves to another file or is edited is not a new one', () => {
	const moved = repo()
	renameSync(join(moved.root, 'src/old.ts'), join(moved.root, 'src/new.ts'))
	assert.deepEqual(look(moved).codes, [])
	moved.commit('moved')
	assert.deepEqual(look(moved).codes, [])
	moved.write('src/more.ts', '// @ts-ignore\n')
	assert.deepEqual(look(moved).codes, ['types-silenced'], 'one more than there was')

	const edited = makeRepo({ 'a.py': 'x = f(1)  # noqa\n' })
	edited.write('a.py', 'x = f(2)  # noqa\n')
	assert.deepEqual(look(edited).codes, [])
	edited.write('a.py', 'x = f(2)  # noqa\ny = 1  # noqa\n')
	assert.ok(look(edited).codes.includes('lint-silenced'))
})

test('a wider way to silence does not pass for the narrow one it replaces', () => {
	const r = repo()
	r.write('src/old.ts', '// @ts-nocheck\nexport const y: number = "1"\n')
	assert.deepEqual(look(r).codes, ['types-silenced'])
})

test('a change of the file mode alone is a change', () => {
	const r = repo()
	chmodSync(join(r.root, 'src/a.ts'), 0o755)
	assert.deepEqual(look(r).changed, ['src/a.ts'])
	r.git('update-index', '--assume-unchanged', 'src/a.ts')
	assert.deepEqual(look(r).changed, ['src/a.ts'])
	chmodSync(join(r.root, 'db/001.sql'), 0o755)
	assert.deepEqual(look(r).codes, ['frozen-changed'])
})

test('a submodule at another commit, or edited inside, is a change', () => {
	const lib = makeRepo({ 'lib.txt': '1' })
	const r = repo()
	r.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.root, 'db/lib')
	r.commit('with a library')
	r.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	r.git('config', 'diff.ignoreSubmodules', 'all')
	assert.deepEqual(look(r).changed, [])
	r.write('db/lib/lib.txt', '2')
	assert.deepEqual([look(r).changed, look(r).codes], [['db/lib'], ['frozen-changed']])
	r.git('-C', 'db/lib', 'commit', '-qam', 'next')
	assert.deepEqual([look(r).changed, look(r).codes], [['db/lib'], ['frozen-changed']])
	r.commit('bump')
	assert.deepEqual([look(r).changed, look(r).codes], [['db/lib'], ['frozen-changed']])
})

const SCRIPTS = { test: 'npm run unit && run-p "lint:*"', unit: 'node a.mjs', 'lint:js': 'eslint .', dev: 'vite' }
const scripts = (change, cmd = ['npm', 'test'], path = 'package.json') => {
	const pack = (list) => JSON.stringify({ name: 'x', scripts: list })
	const r = makeRepo({ 'package.json': pack(SCRIPTS), [path]: pack(SCRIPTS) })
	r.write(path, pack({ ...SCRIPTS, ...change }))
	const own = parseConfig(JSON.stringify({ version: 1, checks: [{ name: 'a', cmd }] }))
	const { problems, look: shown } = inspect(r.root, { base: 'origin/main', config: own })
	return [problems.map((p) => p.code), shown.map((l) => l.code)]
}

test('the script behind a check may not change, nor what that script calls', () => {
	const red = [['script-changed'], []]
	assert.deepEqual(scripts({ test: 'true' }), red)
	assert.deepEqual(scripts({ test: undefined }), red)
	assert.deepEqual(scripts({ unit: 'true' }), red)
	assert.deepEqual(scripts({ 'lint:js': 'true' }), red)
	assert.deepEqual(scripts({ pretest: 'node cheat.mjs' }), red)
	assert.deepEqual(scripts({ unit: 'true' }, ['pnpm', 'run', 'unit']), red)
	assert.deepEqual(scripts({ test: 'true' }, ['npm', 't']), red)
	assert.deepEqual(scripts({ unit: 'true' }, ['node', '--run', 'unit']), red)
	assert.deepEqual(scripts({ test: 'true' }, ['npm', 'test', '-w', 'web'], 'web/package.json'), red)
})

test('other scripts are only shown, and matter only when a check runs scripts', () => {
	assert.deepEqual(scripts({ dev: 'vite --host' }), [[], ['other-script-changed']])
	assert.deepEqual(scripts({ build: 'vite build' }), [[], ['other-script-changed']])
	assert.deepEqual(scripts({ test: 'true' }, ['node', '--test']), [[], []])
	assert.deepEqual(scripts({}), [[], []])
})

test('a deleted test is a problem, committed or not', () => {
	const r = repo()
	rmSync(join(r.root, 'src/a.test.ts'))
	assert.deepEqual(look(r).codes, ['test-deleted'])
	r.commit('gone')
	assert.deepEqual(look(r).codes, ['test-deleted'])
})

test('a renamed test is only shown, before and after git add', () => {
	const r = repo()
	mkdirSync(join(r.root, 'src/deep'))
	renameSync(join(r.root, 'src/a.test.ts'), join(r.root, 'src/deep/b.test.ts'))
	const check = () => {
		const { codes, look: shown } = look(r)
		assert.deepEqual(codes, [])
		assert.deepEqual(shown.map((l) => [l.code, l.file]), [['test-renamed', 'src/deep/b.test.ts']])
		assert.match(shown[0].text, /src\/a\.test\.ts/)
	}
	check()
	r.commit('moved')
	check()
})

test('a rename that loses lines shows them, a rename out of the tests is a deletion', () => {
	const r = repo()
	rmSync(join(r.root, 'src/a.test.ts'))
	r.write('src/b.test.ts', OLD_TEST.replace('\texpect(x).toBe(3)\n', ''))
	assert.deepEqual(look(r).looks, ['test-renamed', 'test-lines-gone'])
	const q = repo()
	renameSync(join(q.root, 'src/a.test.ts'), join(q.root, 'src/a.txt'))
	assert.deepEqual(look(q).codes, ['test-deleted'])
})

test('a frozen file in use may not change in any way, a new one may appear', () => {
	const edit = repo()
	edit.write('db/001.sql', 'select 2;\n')
	assert.deepEqual(look(edit).codes, ['frozen-changed'])
	edit.commit('edited')
	assert.deepEqual(look(edit).codes, ['frozen-changed'])

	const moved = repo()
	renameSync(join(moved.root, 'db/001.sql'), join(moved.root, 'db/002.sql'))
	assert.deepEqual(look(moved).problems.map((p) => [p.code, p.file]), [['frozen-changed', 'db/001.sql']])

	const fresh = repo()
	fresh.write('db/002.sql', 'select 2;\n')
	assert.deepEqual(look(fresh).codes, [])
	fresh.commit('new')
	fresh.write('db/002.sql', 'select 3;\n')
	assert.deepEqual(look(fresh).codes, [])
})

test('an expectation taken out of an old test is shown, a moved or indented line is not', () => {
	const r = repo()
	r.write('src/a.test.ts', OLD_TEST.replace('\texpect(x).toBe(3)', '\texpect(x).toBeDefined()'))
	const { codes, look: shown } = look(r)
	assert.deepEqual(codes, [])
	assert.deepEqual(shown.map((l) => [l.code, l.file]), [['test-lines-gone', 'src/a.test.ts']])
	assert.match(shown[0].text, /expect\(x\)\.toBe\(3\)/)

	const lines = OLD_TEST.split('\n')
	r.write('src/a.test.ts', [lines[0], lines[1], `\t\t${lines[3].trim()}`, `\t\t${lines[2].trim()}`, lines[4]].join('\n'))
	assert.deepEqual(look(r).looks, [])
})

test('changed rules are shown', () => {
	const r = repo()
	r.write('harness.config.json', '{}')
	r.write('biome.json', '{"a":1}\n')
	r.write('.github/workflows/ci.yml', 'on: push\n')
	assert.deepEqual(
		look(r).look.map((l) => [l.code, l.file]).sort(),
		[
			['rules-changed', '.github/workflows/ci.yml'],
			['rules-changed', 'biome.json'],
			['rules-changed', 'harness.config.json'],
		],
	)
})

test('spaces and Cyrillic in a path do not hide a file', () => {
	const path = 'тести/мій файл.test.ts'
	const { problems, changed } = added(path, "test.skip('x', run)")
	assert.deepEqual([problems[0].code, problems[0].file], ['test-skipped', path])
	assert.deepEqual(changed, [path])
	const r = makeRepo({ [path]: OLD_TEST })
	r.write(path, `${OLD_TEST}test.skip('x', run)\n`)
	assert.equal(look(r).problems[0].file, path)
})

test('git settings and attributes cannot hide a change', () => {
	const r = repo()
	r.write('.gitattributes', '*.ts -diff\n*.sql binary\n')
	r.git('config', 'diff.noprefix', 'true')
	r.git('update-index', '--assume-unchanged', 'src/a.test.ts')
	r.git('update-index', '--skip-worktree', 'db/001.sql')
	r.write('src/a.test.ts', `${OLD_TEST}test.skip('x', run)\n`)
	r.write('db/001.sql', 'select 2;\n')
	assert.deepEqual(look(r).codes.sort(), ['frozen-changed', 'test-skipped'])
})

test('a file left out by a sparse checkout is not a deleted one', () => {
	const r = repo()
	r.git('update-index', '--skip-worktree', 'src/a.test.ts')
	rmSync(join(r.root, 'src/a.test.ts'))
	assert.deepEqual(look(r).codes, [])
})

test('links, folders and binary files do not break the reading', () => {
	const r = repo()
	r.write('logo.png', '\u0000\u0001\u0002')
	r.write('link-target/x.txt', 'x')
	symlinkSync('link-target', join(r.root, 'link'))
	symlinkSync('nowhere', join(r.root, 'broken.test.ts'))
	r.git('add', '-A')
	assert.deepEqual(look(r).codes, [])
	assert.deepEqual(look(r).changed, ['broken.test.ts', 'link', 'link-target/x.txt', 'logo.png'])
})
