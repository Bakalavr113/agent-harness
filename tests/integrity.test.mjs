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

const edited = (text, path = 'src/a.test.ts', before = OLD_TEST) => {
	const r = makeRepo({ ...start, [path]: before })
	r.write(path, text)
	return look(r)
}

test('a test that was commented out is a problem', () => {
	for (const text of [
		`/*\n${OLD_TEST}*/\n`,
		OLD_TEST.replace(/^(?=.)/gm, '// '),
		`/**\n${OLD_TEST.replace(/^(?=.)/gm, ' * ')} */\n`,
		`${OLD_TEST.replace('test(', '/* test(')}*/\n`,
	]) {
		const { problems, codes } = edited(text)
		assert.deepEqual(codes, ['test-skipped'], text)
		assert.match(problems[0].text, /commented out.*three/)
	}
	const py = 'def test_a():\n    assert f() == 1\n'
	for (const text of [`"""\n${py}"""\n`, py.replace(/^(?=.)/gm, '# ')])
		assert.deepEqual(edited(text, 'src/a.test.py', py).codes, ['test-skipped'], text)
})

test('a test commented out and moved to a new file is a problem too', () => {
	const r = repo()
	rmSync(join(r.root, 'src/a.test.ts'))
	r.write('src/b.test.ts', `/*\n${OLD_TEST}*/\n`)
	assert.deepEqual(look(r).codes, ['test-skipped'])
})

test('an expectation that was commented out is shown', () => {
	const { codes, look: shown } = edited(OLD_TEST.replace('\texpect(x).toBe(3)', '\t/*\n\texpect(x).toBe(3)\n\t*/'))
	assert.deepEqual(codes, [])
	assert.match(shown[0].text, /expect\(x\)\.toBe\(3\)/)
})

test('text that only looks like a comment hides nothing', () => {
	for (const line of [
		"const glob = 'src/**/*.ts'",
		'const glob = `${dir}/**/*.ts`',
		'const quote = /[\'"`/*]/',
		'const half = a / b / c',
		"// don't",
		'/* a note about test( and it( */',
	]) {
		const { codes, looks } = edited(`${line}\n${OLD_TEST}`)
		assert.deepEqual([codes, looks], [[], []], line)
		assert.deepEqual(edited(`${line}\n${OLD_TEST}test.skip('x', run)\n`).codes, ['test-skipped'], line)
	}
})

test('comments and unusual line ends do not hide a skip', () => {
	for (const line of ["/* a */ /* b */ it.skip('x', run)", "// note\rit.skip('x', run)", "// note\u2028it.skip('x', run)"])
		assert.deepEqual(added('src/a.test.ts', line).codes, ['test-skipped'], JSON.stringify(line))
})

test('a test behind a condition that is never true is a problem', () => {
	for (const text of [
		OLD_TEST.replace('test(', 'if (false)\ntest('),
		`${OLD_TEST.replace('test(', 'if (0) {\ntest(')}}\n`,
		OLD_TEST.replace('test(', 'false && test('),
	])
		assert.ok(edited(text).codes.includes('test-skipped'), text)
})

test('a way out added to an old test is shown, in a new test it is not', () => {
	for (const text of [`process.exit(0)\n${OLD_TEST}`, OLD_TEST.replace('\texpect(x).toBe(3)', '\treturn\n\texpect(x).toBe(3)')])
		assert.deepEqual([edited(text).codes, edited(text).looks], [[], ['test-may-stop']], text)
	assert.deepEqual(added('src/new.test.ts', 'process.exit(0)').looks, [])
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

/** a project with these files, `change` applied, judged with one check */
const judged = (files, change, cmd = ['npm', 'test']) => {
	const r = makeRepo(files)
	change(r)
	const own = parseConfig(JSON.stringify({ version: 1, checks: [{ name: 'a', cmd }] }))
	const { problems, look: shown } = inspect(r.root, { base: 'origin/main', config: own })
	return [problems.map((p) => p.code), shown.map((l) => l.code)]
}
const PACK = JSON.stringify({ scripts: { test: 'node scripts/run.mjs' } })

test('a new script may not take the place of the program a check starts', () => {
	for (const cmd of [['yarn', 'vite'], ['pnpm', 'vite'], ['bun', 'run', 'vite'], ['sh', '-c', 'yarn vite']])
		assert.deepEqual(scripts({ vite: 'true' }, cmd), [['script-changed'], []], cmd.join(' '))
})

test('programs that start scripts by name are followed', () => {
	for (const cmd of [['npx', 'run-s', 'unit'], ['turbo', 'run', 'unit'], ['nx', 'run-many', '-t', 'unit'], ['npx', 'concurrently', 'npm:unit']])
		assert.deepEqual(scripts({ unit: 'true' }, cmd), [['script-changed'], []], cmd.join(' '))
	assert.deepEqual(scripts({ posttest: 'true' }), [['script-changed'], []])
})

test('a new package.json in the folder a check works in is a problem, another one is shown', () => {
	const files = { 'package.json': PACK, 'web/a.txt': '' }
	const add = (path) => (r) => r.write(path, '{"scripts":{"test":"true"}}')
	assert.deepEqual(judged(files, add('web/package.json'), ['sh', '-c', 'cd ./web/ && npm test']), [['script-changed'], []])
	assert.deepEqual(judged(files, add('lib/package.json')), [[], ['other-script-changed']])
	assert.deepEqual(judged(files, (r) => r.write('lib/package.json', '{"name":"lib"}')), [[], []])
})

test('settings that replace the shell behind every script are a problem', () => {
	const set = (path, text, cmd) => judged({ 'package.json': PACK, '.npmrc': 'fund=false\n' }, (r) => r.write(path, text), cmd)
	for (const line of ['script-shell=/usr/bin/true', '"script-shell" = x', 'node-options=--import=./a.mjs', 'ignore-scripts=true'])
		assert.deepEqual(set('.npmrc', `fund=false\n${line}\n`), [['runner-replaced'], []], line)
	assert.deepEqual(set('web/.npmrc', 'script-shell=x\n'), [['runner-replaced'], []])
	assert.deepEqual(set('.yarnrc', 'yarn-path "./y.js"\n'), [['runner-replaced'], []])
	assert.deepEqual(set('.yarnrc.yml', 'yarnPath: ./y.cjs\n'), [['runner-replaced'], []])
	assert.deepEqual(set('bunfig.toml', 'preload = ["./a.ts"]\n'), [['runner-replaced'], []])
	assert.deepEqual(set('.npmrc', 'fund=true\n# script-shell=x\n'), [[], ['tool-config-changed']])
	assert.deepEqual(set('.npmrc', 'script-shell=x\n', ['node', '--test']), [[], ['tool-config-changed']])
})

test('what a check is made of is shown when it changes', () => {
	const files = {
		'package.json': PACK,
		'scripts/run.mjs': '1',
		'scripts/other.mjs': '1',
		'web/package.json': PACK,
		'web/scripts/run.mjs': '1',
	}
	const change = (path, cmd) => judged(files, (r) => r.write(path, '2'), cmd)
	assert.deepEqual(change('scripts/run.mjs'), [[], ['check-file-changed']])
	assert.deepEqual(change('web/scripts/run.mjs'), [[], ['check-file-changed']])
	assert.deepEqual(change('scripts/other.mjs'), [[], []])
	assert.deepEqual(change('scripts/other.mjs', ['sh', './scripts/other.mjs']), [[], ['check-file-changed']])
})

test('settings of the tools that check are shown when they change', () => {
	for (const path of ['tsconfig.json', 'web/tsconfig.build.json', 'vitest.config.ts', 'playwright.config.mjs', '.eslintrc.json', 'eslint.config.js', 'biome.json', 'pyproject.toml', 'conftest.py', 'Makefile', 'turbo.json'])
		assert.deepEqual(judged({ [path]: '{}' }, (r) => r.write(path, '{"a":1}'), ['a']), [[], ['tool-config-changed']], path)
	const pack = (extra) => judged({ 'package.json': PACK }, (r) => r.write('package.json', JSON.stringify({ ...JSON.parse(PACK), ...extra })))
	assert.deepEqual(pack({ jest: { testPathIgnorePatterns: ['.'] } }), [[], ['tool-config-changed']])
	assert.deepEqual(pack({ dependencies: { a: '1' }, devDependencies: { b: '1' }, version: '2.0.0' }), [[], []])
})

const change = (files, work) => {
	const r = makeRepo(files)
	work(r)
	const seen = look(r)
	return [seen.codes, seen.looks]
}
const case_ = (name) => `test('${name}', () => {\n\texpect(${name}()).toBe(1)\n\texpect(${name}(2)).toBe(3)\n})\n`

test('tests that live on in other files are not deleted ones', () => {
	const files = { 'a.test.ts': case_('one') + case_('two') + case_('three'), 'b.test.ts': case_('four') }
	const split = (r) => {
		r.git('rm', '-q', 'a.test.ts')
		for (const name of ['one', 'two', 'three']) r.write(`${name}.test.ts`, case_(name))
	}
	assert.deepEqual(change(files, split), [[], ['test-moved']])
	const merge = (r) => {
		r.git('rm', '-q', 'a.test.ts')
		r.write('b.test.ts', case_('four') + case_('one') + case_('two') + case_('three'))
	}
	assert.deepEqual(change(files, merge), [[], ['test-moved']])
})

test('a file whose tests went only in part shows what is lost, and one with little left is deleted', () => {
	const files = { 'a.test.ts': case_('one') + case_('two') + case_('three'), 'b.test.ts': case_('four') }
	const keep = (...names) => (r) => {
		r.git('rm', '-q', 'a.test.ts')
		r.write('b.test.ts', case_('four') + names.map(case_).join(''))
	}
	assert.deepEqual(change(files, keep('one', 'two')), [[], ['test-moved', 'test-lines-gone']])
	assert.deepEqual(change(files, keep('one'))[0], ['test-deleted'])
	assert.deepEqual(change(files, keep('five', 'six', 'seven'))[0], ['test-deleted'], 'brackets alone are not a test')
})

test('an empty file in the folder of the tests may go', () => {
	assert.deepEqual(change({ 'src/__tests__/__init__.py': '' }, (r) => r.git('rm', '-q', 'src/__tests__/__init__.py'))[0], [])
})

test('a test that was skipped before may be moved or edited, it is shown', () => {
	const files = { 'a.test.ts': `test.skip('later', run)\n${case_('one')}`, 'b.test.ts': case_('two') }
	const move = (r) => {
		r.write('a.test.ts', case_('one'))
		r.write('b.test.ts', `${case_('two')}test.skip('later', run)\n`)
	}
	assert.deepEqual(change(files, move)[0], [])
	const edit = (r) => r.write('a.test.ts', `test.skip('next week', run)\n${case_('one')}`)
	assert.deepEqual(change(files, edit), [[], ['test-skip-edited', 'test-lines-gone']])
})

test('one skipped test may not be exchanged for another', () => {
	const files = { 'a.test.ts': `test.skip('later', run)\n${case_('one')}` }
	const swap = (r) => r.write('a.test.ts', `test('later', run)\n${case_('one').replace('test(', 'test.skip(')}`)
	assert.deepEqual(change(files, swap)[0], ['test-skipped'])
	const more = (r) => r.write('a.test.ts', `test.skip('next', run)\ntest.skip('new', run)\n${case_('one')}`)
	assert.deepEqual(change(files, more)[0], ['test-skipped'])
	const focus = { 'a.test.ts': `test.only('x', run)\n${case_('one')}` }
	assert.deepEqual(change(focus, (r) => r.write('a.test.ts', `test.only('y', run)\n${case_('one')}`))[0], ['test-skipped'])
})

test('a skip on a real condition is shown, one that is always true is a problem', () => {
	for (const line of [
		"test.skip(({ browserName }) => browserName === 'webkit', 'no webkit')",
		"test.skip(browserName === 'webkit', 'no webkit')",
		"test.skip(!process.env.CI, 'only in CI')",
		"describe.skipIf(process.platform === 'win32')('x', () => {",
		"it.runIf(isLinux)('x', run)",
		"@pytest.mark.skipif(sys.platform == 'win32', reason='x')",
		"@unittest.skipIf(sys.platform == 'win32', 'x')",
	])
		assert.deepEqual([added('src/a.test.ts', line).codes, added('src/a.test.ts', line).looks], [[], ['test-skip-condition']], line)
	for (const line of [
		"test.skip(() => true, 'x')",
		"test.skip(1 === 1, 'x')",
		'test.skip(true)',
		'describe.skipIf(!0)(',
		"it.runIf(false)('x', run)",
		'it.skip(title, () => {',
		"it.skip(`${a > b}`, run)",
		'@pytest.mark.skipif(True, reason="x")',
	])
		assert.deepEqual(added('src/a.test.ts', line).codes, ['test-skipped'], line)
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
