/**
 * A first harness.config.json from what lies in the project. It is made once and read by a person: if
 * the rules followed the project by themselves, a branch could drop a check by dropping its script.
 * Only what is seen is written; what is not understood is told, never guessed.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { DEFAULT_TESTS } from './config.mjs'
import { runGit } from './git.mjs'
import { matches } from './globs.mjs'

const MAX_DEPTH = 3
/** code of others, results of a build, and small projects that only serve as data */
const NOT_OURS = /(^|\/)(node_modules|vendor|dist|build|out|site-packages|\.?venv|examples?|fixtures|__fixtures__|testdata|templates?)\//
/** a name that neither a glob nor a shell reads in another way */
const PLAIN = /^[\w. /@+-]+$/
const PYTHON_TESTS = ['**/tests.py', '**/test_*.py', '**/*_test.py', '**/tests/**/*.py']
/** scripts of package.json by what they check; the first good one is taken */
const SCRIPTS = { types: ['typecheck', 'type-check', 'check-types', 'types', 'tsc'], lint: ['lint'], tests: ['test:ci', 'test'] }
const FRAMEWORKS = { next: 'Next.js', nuxt: 'Nuxt', expo: 'Expo', '@angular/core': 'Angular', '@nestjs/core': 'NestJS', vue: 'Vue', react: 'React' }
/** projects this does not know; naming them is better than silence */
const OTHERS = { 'go.mod': 'Go', 'Cargo.toml': 'Rust', 'pom.xml': 'Maven', 'build.gradle': 'Gradle', 'build.gradle.kts': 'Gradle', 'pubspec.yaml': 'Dart', 'composer.json': 'PHP', Gemfile: 'Ruby', 'Package.swift': 'Swift', 'deno.json': 'Deno' }

/** how each package manager runs a script in a folder; the lock file says which one it is */
const MANAGERS = [
	['pnpm-lock.yaml', 'pnpm', (dir) => ['--dir', dir]],
	['yarn.lock', 'yarn', (dir) => ['--cwd', dir]],
	['bun.lock', 'bun', (dir) => [`--cwd=${dir}`]],
	['bun.lockb', 'bun', (dir) => [`--cwd=${dir}`]],
	['', 'npm', (dir) => ['--prefix', dir]],
]

const LOCKS = ['package-lock.json', 'npm-shrinkwrap.json', ...MANAGERS.map(([lock]) => lock).filter(Boolean)]

const why = (script) => {
	if (/no test specified/.test(script)) return 'only says that there are no tests'
	if (/--watch(All)?\b(?!=false)/.test(script)) return 'watches files and never ends'
	if (/--(fix|write)\b/.test(script)) return 'changes files, and a check may only look'
	return null
}

function filesOf(root) {
	const r = runGit(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 1 << 28 })
	if (r.status !== 0) throw new Error(`cannot list the files of ${root}: ${(r.error?.message ?? r.stderr).trim()}`)
	return [...new Set(r.stdout.split('\0'))].filter((f) => f && existsSync(join(root, f)))
}

/** → { config, found, unsure }: the config, and in words what it is made of and what a person has to look at */
export function detect(root) {
	const files = filesOf(root)
	const ours = files.filter((f) => !NOT_OURS.test(f))
	const [checks, frozen, found, unsure] = [[], [], [], []]
	const read = (path) => readFileSync(join(root, path), 'utf8')
	const has = (dir, name) => existsSync(join(root, dir, name))
	/** folders that hold a file with one of these names, the root first */
	const foldersWith = (pattern) => [...new Set(ours.filter((f) => pattern.test(f)).map(dirname))].filter((dir) => dir === '.' || dir.split('/').length <= MAX_DEPTH).sort()

	const add = (dir, name, cmd, { isAlone = true } = {}) => checks.push({ name: dir === '.' ? name : `${dir} ${name}`, cmd, ...(dir !== '.' && isAlone && { paths: [`${dir}/**`] }) })
	const say = (dir, text) => unsure.push(dir === '.' ? text : `${dir}: ${text}`)
	const isPlain = (dir) => PLAIN.test(dir) || (say(dir, 'the name of this folder has signs that commands and patterns read in another way, so it is left out'), false)

	function python(dir) {
		const texts = ours.filter((f) => dirname(f) === dir && /(^|\/)(pyproject\.toml|requirements[\w-]*\.txt|setup\.cfg|tox\.ini|Pipfile|pytest\.ini)$/.test(f))
		const isPytest = texts.some((f) => f.endsWith('pytest.ini') || /^\s*["']?pytest\b|\[tool\.pytest|\[tool:pytest\]|["']pytest\b/m.test(read(f)))
		const isDjango = has(dir, 'manage.py') && /django/i.test(read(join(dir, 'manage.py')))
		if (!isPytest && !isDjango) {
			if (texts.length > 0) say(dir, 'Python, but neither Django nor pytest was found')
			return
		}
		const env = [dir, '.'].flatMap((at) => ['.venv', 'venv'].map((name) => join(at, name, 'bin/python'))).find((path) => existsSync(join(root, path)))
		if (!env) say(dir, 'no virtual environment (.venv or venv) was found, so python3 of this machine is used')
		const program = env ? relative(dir, env) : 'python3'
		const run = (...args) => (dir === '.' ? [program, ...args] : ['sh', '-c', `cd '${dir}' && ${[program, ...args].join(' ')}`])
		add(dir, 'tests', isPytest ? run('-m', 'pytest') : run('manage.py', 'test'))
		if (isDjango) add(dir, 'migrations', run('manage.py', 'makemigrations', '--check', '--dry-run'))
		found.push(`${dir === '.' ? 'root' : dir}: ${[isDjango && 'Django', isPytest && 'pytest'].filter(Boolean).join(', ')}`)
		const inside = dir === '.' ? '' : `${dir}/`
		if (isDjango && ours.some((f) => f.startsWith(inside) && /(^|\/)migrations\/0[^/]*\.py$/.test(f))) frozen.push(`${inside}**/migrations/0*.py`)
		return true
	}

	const workspaces = foldersWith(/(^|\/)(package\.json|pnpm-workspace\.yaml|lerna\.json|nx\.json)$/).filter(
		(dir) => ['pnpm-workspace.yaml', 'lerna.json', 'nx.json'].some((name) => has(dir, name)) || (has(dir, 'package.json') && /"workspaces"\s*:/.test(read(join(dir, 'package.json')))),
	)
	/** a package that may use something outside its folder is not checked by the changes in the folder only */
	const isAlone = (dir, uses) =>
		!workspaces.some((top) => top !== dir && (top === '.' || dir.startsWith(`${top}/`))) &&
		(LOCKS.some((lock) => has(dir, lock)) || !LOCKS.some((lock) => has('.', lock))) &&
		!Object.values(uses).some((version) => /^(file|link|portal|workspace):/.test(version)) &&
		!(has(dir, 'tsconfig.json') && /"\.\.\//.test(read(join(dir, 'tsconfig.json'))))

	/** → whether it gave at least one check */
	function node(dir) {
		let pack
		try {
			pack = JSON.parse(read(join(dir, 'package.json'))) ?? {}
		} catch {
			say(dir, 'package.json cannot be read, so it is left out')
			return false
		}
		const { scripts = {}, dependencies, devDependencies } = pack
		const uses = { ...dependencies, ...devDependencies }
		const [, manager, inFolder] = MANAGERS.find(([lock]) => lock === '' || has(dir, lock) || has('.', lock))
		const before = checks.length
		const reach = { isAlone: isAlone(dir, uses) }
		for (const [kind, names] of Object.entries(SCRIPTS)) {
			const there = names.filter((name) => typeof scripts[name] === 'string')
			const good = there.find((name) => why(scripts[name]) === null)
			if (good) add(dir, kind, [manager, ...(dir === '.' ? [] : inFolder(dir)), 'run', good], reach)
			else for (const name of there) say(dir, `the script "${name}" ${why(scripts[name])}, so it is left out`)
			if (there.length > 0 || kind !== 'types' || !has(dir, 'tsconfig.json')) continue
			// such a file only points to others, and the compiler would look at nothing and be green
			if (/"references"\s*:/.test(read(join(dir, 'tsconfig.json')))) say(dir, 'tsconfig.json has references: add a script "typecheck" that checks all of them')
			else if (uses.typescript) add(dir, kind, [join(dir, 'node_modules/.bin/tsc'), '--noEmit', '-p', dir], reach)
			else say(dir, 'tsconfig.json is there, but typescript is not a dependency: add a script "typecheck"')
		}
		const mine = checks.slice(before)
		const isAsked = mine.length > 0 || Object.values(SCRIPTS).flat().some((name) => name in scripts)
		if (isAsked && !mine.some((c) => c.name.endsWith('tests'))) say(dir, 'no check runs tests here, so broken code can be green')
		if (mine.length === 0) return false
		const framework = Object.keys(FRAMEWORKS).find((name) => uses[name])
		found.push(`${dir === '.' ? 'root' : dir}: ${framework ? FRAMEWORKS[framework] : 'Node.js'}, scripts run by ${manager}${dir === '.' || reach.isAlone ? '' : '; it may use files outside its folder, so it is checked after every change'}`)
		if (Object.keys(uses).length > 0 && !has(dir, 'node_modules') && !has('.', 'node_modules')) say(dir, 'dependencies are not installed yet, so its checks may be red')
		return true
	}

	const isPython = foldersWith(/(^|\/)(manage\.py|pyproject\.toml|requirements[\w-]*\.txt|setup\.cfg|tox\.ini|Pipfile|pytest\.ini)$/).filter(isPlain).map(python).includes(true)
	const packages = foldersWith(/(^|\/)package\.json$/).filter(isPlain)
	const isRootDone = packages[0] === '.' && node('.')
	// the scripts of a workspace go through all its packages
	const isWorkspace = isRootDone && (has('.', 'pnpm-workspace.yaml') || /"workspaces"\s*:/.test(read('package.json')))
	const inner = packages.filter((dir) => dir !== '.')
	if (isWorkspace) found.push(`root: a workspace, its scripts are taken for ${inner.length} packages`)
	else inner.forEach(node)

	for (const tool of ['supabase', 'prisma'])
		for (const f of ours) {
			const folder = f.match(new RegExp(`^(.*/)?${tool}/migrations/`))?.[0]
			if (folder && !frozen.includes(`${folder}**`)) frozen.push(`${folder}**`)
		}
	if (frozen.length > 0) found.push('applied migrations: frozen, new ones may be added')
	for (const f of ours) {
		const language = OTHERS[f.split('/').at(-1)]
		if (language) unsure.push(`${f}: ${language} is not known here, add its checks by hand`)
	}

	const tests = isPython ? [...DEFAULT_TESTS, ...PYTHON_TESTS] : DEFAULT_TESTS
	if (checks.some((c) => c.name.endsWith('tests')) && !ours.some((f) => matches(f, tests))) unsure.push('no test files were found by their names; list them in "tests", or a deleted test is not noticed')
	const config = { version: 1, checks, ...(isPython && { tests }), ...(frozen.length > 0 && { frozen: frozen.sort() }) }
	return { config, found, unsure }
}

/** one check on a line, as a person would write it */
export function write({ version, checks, ...lists }) {
	const line = (value) => JSON.stringify(value, null, 1).replace(/\n\s*/g, ' ').replaceAll('[ ', '[').replaceAll(' ]', ']')
	const list = checks.map((c) => `    ${line(c)}`).join(',\n')
	const rest = Object.entries(lists).map(([name, value]) => `,\n  "${name}": ${line(value)}`)
	return `{\n  "version": ${version},\n  "checks": [\n${list}\n  ]${rest.join('')}\n}\n`
}
