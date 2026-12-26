import assert from 'node:assert/strict'
import { mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs'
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
	assert.deepEqual(added('src/a.test.ts', "expect(page.skip).toBe(1); const profit = fit").codes, [])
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
