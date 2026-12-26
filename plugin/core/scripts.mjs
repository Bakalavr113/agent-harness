/**
 * A check like `npm test` is only a name: what it runs is written in package.json, on the branch that
 * is being judged. So a script behind a check must be the same as on the base.
 *
 * Known limit: scripts are followed by name, a program that starts them by itself is not read.
 */
import { basename } from 'node:path'

const RUNNERS = ['npm', 'pnpm', 'yarn', 'bun']
/** what npm itself calls `test` */
const SHORT = { t: 'test', tst: 'test' }

const words = (text) => text.split(/[\s"'`;|&()=]+/).filter(Boolean)
const runsScripts = (cmd) => cmd.includes('--run') || cmd.some((w) => RUNNERS.includes(basename(w)))

function scriptsOf(buffer) {
	try {
		return JSON.parse(buffer.toString('utf8')).scripts ?? {}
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

export function changedScripts(files, checks) {
	const problems = []
	const look = []
	const starts = checks.map((c) => c.cmd.flatMap(words)).filter(runsScripts).flat()
	if (starts.length === 0) return { problems, look }
	const packages = files
		.filter((f) => basename(f.path) === 'package.json' && f.before !== null)
		.map((f) => ({ path: f.path, before: scriptsOf(f.before), after: scriptsOf(f.after ?? '') }))
	for (const { path, before, after } of packages) {
		const reached = behind(before, starts)
		const isHook = (name) => [...reached].some((r) => name === `pre${r}` || name === `post${r}`)
		const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((n) => before[n] !== after[n])
		const [ours, others] = [changed.filter((n) => reached.has(n) || isHook(n)), changed.filter((n) => !reached.has(n) && !isHook(n))]
		const list = (names) => names.map((n) => `"${n}"`).join(', ')
		if (ours.length > 0)
			problems.push({ code: 'script-changed', file: path, text: `a check runs ${list(ours)}, so it must stay as it is on the base` })
		if (others.length > 0) look.push({ code: 'other-script-changed', file: path, text: `scripts changed: ${list(others)}` })
	}
	return { problems, look }
}
