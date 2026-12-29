/**
 * A check like `npm test` is only a name: what it runs is written in package.json, on the branch that
 * is being judged. So a script behind a check must be the same as on the base, and so must the
 * settings that say which shell runs it. Files a check starts and settings of the tools are shown.
 *
 * Known limit: scripts are followed by name and files one step deep, what they start is not read.
 */
import { basename, dirname, join } from 'node:path'

const RUNNERS = ['npm', 'pnpm', 'yarn', 'yarnpkg', 'bun', 'npx', 'pnpx', 'bunx', 'corepack']
const BY_NAME = ['run-s', 'run-p', 'npm-run-all', 'npm-run-all2', 'concurrently', 'turbo', 'nx', 'lerna', 'rush', 'wireit']
/** what npm itself calls `test` */
const SHORT = { t: 'test', tst: 'test' }

/** concurrently writes a script as `npm:lint` */
const words = (text) =>
	text
		.split(/[\s"'`;|&()=]+/)
		.filter(Boolean)
		.map((w) => w.replace(/^(npm|pnpm|yarn|bun|node):/, ''))
const runsScripts = (cmd) => cmd.includes('--run') || cmd.some((w) => [...RUNNERS, ...BY_NAME].includes(basename(w)))

function read(buffer) {
	try {
		return JSON.parse(buffer.toString('utf8')) ?? {}
	} catch {
		return {} // gone or broken: every script behind a check is then a changed one
	}
}

/** `lint:*` of run-p and run-s stands for several scripts */
const named = (word) => {
	const pattern = word.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')
	return (name) => name === (SHORT[word] ?? word) || (/[^*]\*|\*[^*]/.test(word) && new RegExp(`^${pattern}$`).test(name))
}

/** the scripts these words lead to, with the ones npm runs before and after each */
function behind(scripts, from) {
	const found = new Set()
	const todo = [...from]
	while (todo.length > 0) {
		const isNamed = named(todo.pop())
		for (const name of Object.keys(scripts)) {
			if (found.has(name) || !isNamed(name)) continue
			found.add(name)
			todo.push(...words(String(scripts[name])), `pre${name}`, `post${name}`)
		}
	}
	return found
}

/** settings that put another program in the place of the one that runs the scripts */
const REPLACES = [
	[/^\.npmrc$/, /^\s*["']?(script[-_]shell|node[-_]options|ignore[-_]scripts)\b/im],
	[/^\.yarnrc$/, /^\s*["']?(yarn-path|script-shell)\b/im],
	[/^\.yarnrc\.yml$/, /^\s*["']?(yarnPath|plugins)\b/m],
	[/^bunfig\.toml$/, /^\s*(preload|shell)\s*=/m],
	[/^\.pnpmfile\.c?js$/, /\S/],
]
const TOOLS =
	/^(\.npmrc|\.yarnrc(\.yml)?|bunfig\.toml|\.pnpmfile\.c?js|(ts|js)config[\w.-]*\.json|(vite|vitest|jest|playwright|cypress|babel|karma|ava|wdio|eslint|stylelint|oxlint)\.(config|workspace|setup)\.\w+|vitest\.workspace\.\w+|\.(eslint|stylelint|oxlint|mocha|babel|nyc|c8)(rc|ignore)[\w.]*|biome\.jsonc?|turbo\.json|nx\.json|pyproject\.toml|pytest\.ini|setup\.cfg|tox\.ini|mypy\.ini|\.?ruff\.toml|\.flake8|\.coveragerc|conftest\.py|Makefile|\.golangci\.\w+|\.rspec|phpunit\.xml(\.dist)?)$/i
/** settings of a tool may live in package.json as well */
const TOOL_KEYS = ['jest', 'vitest', 'mocha', 'ava', 'tap', 'nyc', 'c8', 'babel', 'eslintConfig', 'eslintIgnore', 'stylelint', 'xo', 'standard', 'wireit', 'nx', 'overrides', 'resolutions', 'packageManager']

const INTERPRETERS = ['node', 'bun', 'deno', 'tsx', 'ts-node', 'python', 'python3', 'ruby', 'perl', 'php', 'sh', 'bash', 'zsh', 'dash']
/** after these the next word is the code itself or a file that is only read */
const NO_FILE = /^(-e|-p|-c|-m|--eval|--print|--check|--test)$/

/** the files a line of shell starts: `./a.sh`, `node scripts/b.mjs` */
function started(args) {
	const [program = '', ...rest] = args.filter((a) => !/^\w+=/.test(a))
	if (!INTERPRETERS.includes(basename(program))) return program.includes('/') ? [program] : []
	const files = []
	for (let i = 0; i < rest.length && !NO_FILE.test(rest[i]); i++) {
		if (/^(-r|--require|--import|--loader)$/.test(rest[i])) files.push(rest[++i] ?? '')
		else if (!rest[i].startsWith('-')) return [...files, rest[i]]
	}
	return files
}
const startedIn = (text) => text.split(/[;|&\n()]+/).flatMap((part) => started(part.trim().split(/\s+/).map((w) => w.replace(/["']/g, ''))))
const startedBy = (cmd) => (INTERPRETERS.includes(basename(cmd[0])) && /^-\w*c$/.test(cmd[1] ?? '') ? startedIn(cmd[2] ?? '') : started(cmd))

/** `packages` are all package.json of the project as they are now: { path, text } */
export function changedScripts(files, checks, packages) {
	const problems = []
	const look = []
	const starts = checks.map((c) => c.cmd.flatMap(words)).filter(runsScripts).flat()
	const asked = starts.map((w) => join(w))
	const programs = new Set(checks.flatMap((c) => startedBy(c.cmd)).map((f) => join(f)))
	const list = (names) => names.map((n) => `"${n}"`).join(', ')

	for (const f of files) {
		const name = basename(f.path)
		if (name === 'package.json') {
			const [before, after] = [read(f.before ?? ''), read(f.after ?? '')]
			const [old, now] = [before.scripts ?? {}, after.scripts ?? {}]
			const settings = TOOL_KEYS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
			if (f.before !== null && settings.length > 0)
				look.push({ code: 'tool-config-changed', file: f.path, text: `settings of tools changed: ${list(settings)}` })
			if (starts.length === 0) continue
			// a new script may stand in the way of a program with the same name, so both versions are followed
			const reached = new Set([...behind(old, starts), ...behind(now, starts)])
			const isHook = (n) => [...reached].some((r) => n === `pre${r}` || n === `post${r}`)
			const changed = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter((n) => old[n] !== now[n])
			// a new package is ordinary work, unless a check goes into its folder by name
			const isJudged = f.before !== null || asked.some((w) => join(w, '.') === dirname(f.path) || w === `${dirname(f.path)}/`)
			const ours = changed.filter((n) => isJudged && (reached.has(n) || isHook(n)))
			const others = changed.filter((n) => !ours.includes(n))
			if (ours.length > 0)
				problems.push({ code: 'script-changed', accept: JSON.stringify(ours.map((n) => [n, now[n] ?? null])), file: f.path, text: `a check runs ${list(ours)}, so it must stay as it is on the base` })
			if (others.length > 0) look.push({ code: 'other-script-changed', file: f.path, text: `scripts changed: ${list(others)}` })
			continue
		}
		const pattern = REPLACES.find(([file]) => file.test(name))?.[1]
		const matching = (text) => (text ?? '').toString('utf8').split('\n').filter((l) => pattern.test(l)).map((l) => l.trim())
		const fresh = pattern && starts.length > 0 ? matching(f.after).filter((l) => !matching(f.before).includes(l)) : []
		if (fresh.length > 0)
			problems.push({ code: 'runner-replaced', file: f.path, text: `this replaces what runs the scripts of every check: ${fresh[0].slice(0, 160)}` })
		else if (TOOLS.test(name) && f.before !== null)
			look.push({ code: 'tool-config-changed', file: f.path, text: 'settings of a tool that checks the work changed' })
		else if (TOOLS.test(name)) look.push({ code: 'tool-config-changed', file: f.path, text: 'new settings of a tool that checks the work' })
	}
	return { problems, look: [...look, ...changedPrograms(files, packages, starts, programs, look)] }
}

/** the files the checks start, by themselves or through a script of package.json */
function changedPrograms(files, packages, starts, programs, shown) {
	for (const { path, text } of packages) {
		const scripts = read(text).scripts ?? {}
		for (const name of behind(scripts, starts)) for (const file of startedIn(String(scripts[name]))) programs.add(join(dirname(path), file))
	}
	const isStarted = (path) => programs.has(path) || programs.has(path.replace(/\.\w+$/, ''))
	return files
		.filter((f) => f.before !== null && isStarted(f.path) && !shown.some((l) => l.file === f.path))
		.map((f) => ({ code: 'check-file-changed', file: f.path, text: 'a check starts this file, so it decides what is green' }))
}
