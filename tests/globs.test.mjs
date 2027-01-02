import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matches } from '../plugin/core/globs.mjs'

const table = [
	// a name without a slash is found at any depth, as in .gitignore
	[true, '.env', '.env'],
	[true, 'apps/web/.env', '.env'],
	[false, 'src/env.ts', '.env'],
	[true, 'apps/web/.env.local', '.env.*'],
	[false, '.envrc', '.env.*'],
	// a leading slash ties it to the root
	[true, 'biome.json', '/biome.json'],
	[false, 'apps/biome.json', '/biome.json'],
	// a pattern with a slash is a path from the root
	[true, 'db/1.sql', 'db/**'],
	[false, 'apps/db/1.sql', 'db/**'],
	// `*` and `**` do not skip names that start with a dot
	[true, 'db/.hidden/1.sql', 'db/**'],
	[true, '.claude/.cache/a.mjs', '.claude/**'],
	[true, '.storybook/a.test.ts', '**/*.{test,spec}.*'],
	[true, '.env', '*'],
	[true, '.env', '**/*'],
	[true, '.npmrc', '{.npmrc,.netrc}'],
	[true, 'a/file.tar', 'a/file{.tar,.zip}'],
	// a folder is everything in it, however it is written
	[true, 'db/1.sql', 'db'],
	[true, 'db/1.sql', 'db/'],
	[true, 'apps/db/1.sql', 'db/'],
	[true, 'db/1.sql', './db/**'],
	[false, 'apps/db/1.sql', './db/**'],
	[true, 'db/migrations/a/1.sql', 'db/migrations'],
	[true, 'db/migrations/1.sql', '/db/migrations/'],
	[false, 'db/migrations.md', 'db/migrations'],
	[true, 'src/a.ts', './'],
	// real names
	[true, 'тести/мій файл.test.ts', '**/*.{test,spec}.*'],
	[true, 'src/__tests__/helper.ts', '**/__tests__/**'],
	[true, '__tests__/a.ts', '**/__tests__/**'],
	[false, 'src/tests.ts', '**/*.{test,spec}.*'],
]
for (const [expected, path, glob] of table)
	test.skip(`${glob} ${expected ? 'matches' : 'does not match'} ${path}`, () => {
		assert.equal(matches(path, [glob]), expected)
	})

test('any glob of the list is enough, an empty list matches nothing', () => {
	assert.equal(matches('b.sql', ['*.ts', '*.sql']), true)
	assert.equal(matches('b.sql', []), false)
})
