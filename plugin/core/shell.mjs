/**
 * Reads the text of a shell command as far as the guard needs it: which files a wide search would
 * open and which uncommitted work a git command would throw away. It is not a shell: a command that
 * wants to hide does hide.
 */
import { basename, join } from 'node:path'

const unquoted = (text) => text.replace(/["']/g, '')
export const tokens = (text) => (text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map(unquoted)

/** the commands joined by pipes, each list of them apart; a separator in quotes separates nothing */
export function pipelines(cmd) {
	const found = [['']]
	let quote = ''
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i]
		const stages = found.at(-1)
		if (c === '\\' && quote !== "'") stages[stages.length - 1] += c + (cmd[++i] ?? '')
		else if (quote ? c === quote : c === '"' || c === "'") {
			quote = quote ? '' : c
			stages[stages.length - 1] += c
		} else if (quote) stages[stages.length - 1] += c
		else if (c === '|' && cmd[i + 1] !== '|') stages.push('')
		else if (/[;\n()`|]/.test(c) || (c === '&' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>')) found.push([''])
		else stages[stages.length - 1] += c
	}
	const inside = [...cmd.matchAll(/\$\(([^()]*)\)/g)].flatMap((m) => pipelines(m[1]))
	return [...found, ...inside].filter((stages) => stages.some((s) => s.trim() !== ''))
}

const BEFORE = /^(sudo|command|time|env|nohup|if|elif|then|do|else|!|\{|\w+=.*)$/
/** [program, ...arguments] of one command */
function call(stage) {
	const all = tokens(stage)
	const at = all.findIndex((t) => !BEFORE.test(t))
	return at < 0 ? [''] : [basename(all[at]), ...all.slice(at + 1)]
}

const GREPS = ['grep', 'egrep', 'fgrep', 'ggrep', 'ugrep', 'zgrep']
const NAMES_ONLY = /^-[a-zA-Z]*[lLcq]|^--(files|count|quiet|silent)/
const TAKES_VALUE = /^(-[a-zA-Z]*[ABCmdDgtT]|--(include|exclude|exclude-dir|exclude-from|glob|iglob|type|max-count|context))$/
const GIVES_PATTERN = /^(-[a-zA-Z]*[ef]|--(regexp|file)(=.*)?)$/

/** a recursive grep or rg: { paths, only, except }, or null when it prints nothing from hidden files */
function searchOf([program, ...args]) {
	const isRg = program === 'rg'
	if (!isRg && !GREPS.includes(program)) return null
	const { patterns, ...search } = grepArgs(args, isRg)
	const isWide = isRg
		? args.some((a) => /^(--hidden|--no-ignore.*|--unrestricted|-[a-zA-Z]*u+|-\.)$/.test(a))
		: args.some((a) => /^(-[a-zA-Z]*[rR]\w*|--recursive|--dereference-recursive)$/.test(a))
	if (!isWide || args.some((a) => NAMES_ONLY.test(a))) return null
	return { ...search, paths: search.paths.length > 0 ? search.paths : ['.'] }
}

/** what the words after grep mean; `patterns` are files with patterns, they are read as well */
function grepArgs(args, isRg) {
	const search = { paths: [], only: [], except: [], patterns: [] }
	let hasPattern = false
	const option = (name, value) => {
		if (/^--include/.test(name)) search.only.push(value)
		else if (/^--exclude(-dir)?$/.test(name)) search.except.push(value)
		else if (/^(-\w*g|--i?glob)$/.test(name)) search[value.startsWith('!') ? 'except' : 'only'].push(value.replace(/^!/, ''))
		else if (/^(-\w*t|--type)$/.test(name) && isRg) search.only.push(`*.${value}`)
	}
	for (let i = 0; i < args.length; i++) {
		const a = args[i]
		if (GIVES_PATTERN.test(a)) {
			hasPattern = true
			const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : (args[++i] ?? '')
			if (/^(-\w*f|--file)/.test(a)) search.patterns.push(value)
		} else if (TAKES_VALUE.test(a)) option(a, args[++i] ?? '')
		else if (a.startsWith('--') && a.includes('=')) option(a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1))
		else if (!a.startsWith('-') && !/^\d*[<>]/.test(a)) search.paths.push(a)
	}
	if (!hasPattern) search.paths.shift()
	return search
}

/** they name a file without opening it, or only write their words down */
const NAMES = ['ls', 'test', '[', '[[', 'stat', 'echo', 'printf']
const isNaming = ([program, verb, ...rest]) =>
	NAMES.includes(program) ||
	(program === 'git' && (['status', 'check-ignore', 'ls-files'].includes(verb) || (verb === 'rm' && rest.includes('--cached'))))
/** what may read their output: nothing here takes a name and opens it */
const FILTERS = ['wc', 'grep', 'head', 'tail', 'sort', 'uniq', 'cat', 'cut', 'tr', 'tee']
/** with these a name that was only printed may still be opened */
const REUSES = /\$\(|`|<\(|\$_|!\$|\b(xargs|eval|exec|while|for|parallel)\b/

/** the command without the words that are only text: names that are listed, patterns that are looked for */
export function withoutText(cmd) {
	if (REUSES.test(cmd)) return cmd
	let out = ''
	let rest = cmd
	for (const stages of pipelines(cmd))
		stages.forEach((stage, i) => {
			const at = rest.indexOf(stage)
			const isRead = stages.slice(i + 1).some((s) => !FILTERS.includes(call(s)[0]))
			out += rest.slice(0, at) + (isRead || /<|\bfind\b/.test(stage) ? stage : bare(stage))
			rest = rest.slice(at + stage.length)
		})
	return out + rest
}

function bare(stage) {
	const all = call(stage)
	const [program, ...args] = all[0] === 'git' && all[1] === 'grep' ? all.slice(1) : all
	const written = (stage.match(/>{1,2}\s*[^\s;&|<>]+/g) ?? []).join(' ')
	if (isNaming(all)) return `${program} ${written} `
	if (program !== 'rg' && !GREPS.includes(program)) return stage
	const { paths, patterns } = grepArgs(args, program === 'rg')
	return `${program} ${[...patterns, ...paths].join(' ')} ${written} `
}

const OPENS_NOTHING = ['rm', 'rmdir', 'ls', 'touch', 'chmod', 'chown', 'stat', 'wc', 'du', 'basename', 'dirname', 'echo', 'mkdir', 'mv', 'test']

/** a find that gives what it found to another program or deletes it */
function findOf([program, ...args], next) {
	if (program !== 'find') return null
	const start = args.findIndex((a) => /^[-(!\\]/.test(a))
	const paths = start < 0 ? args : args.slice(0, start)
	const search = { paths: paths.length > 0 ? paths : ['.'], only: [], except: [] }
	args.forEach((a, i) => {
		if (!/^-(i?name|i?path|i?wholename)$/.test(a)) return
		const isNot = /^(!|\\!|-not)$/.test(args[i - 1] ?? '') || args[i + 2] === '-prune'
		search[isNot ? 'except' : 'only'].push(args[i + 1] ?? '')
	})
	const exec = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a))
	const users = next.map(call).filter(([p]) => p === 'xargs').map(([, ...rest]) => rest.slice(rest.findIndex((a) => !/^(-|\d+$|\{\}$)/.test(a))))
	if (exec >= 0) users.push(args.slice(exec + 1))
	const reads = ([name = '', ...rest]) =>
		!OPENS_NOTHING.includes(basename(name)) && !(GREPS.includes(basename(name)) && rest.some((a) => NAMES_ONLY.test(a)))
	return { ...search, reads: users.some(reads), deletes: args.includes('-delete') || users.some(([name = '']) => basename(name) === 'rm') }
}

/** the pipelines with the folder that `cd` before them leads to */
function located(cmd) {
	let dir = ''
	return pipelines(cmd).map((stages) => {
		const [program, to] = call(stages[0])
		if (program === 'cd' && to && to !== '-') dir = within(dir, to)
		return { stages, dir }
	})
}
const within = (dir, path) => (dir === '' || /^[/~]/.test(path) ? path : join(dir, path))

/** every wide search of a command: { paths, only, except, reads, deletes } */
export const searches = (cmd) =>
	located(cmd).flatMap(({ stages, dir }) =>
		stages.flatMap((stage, i) => {
			const args = call(stage)
			const search = searchOf(args)
			const found = search ? { ...search, reads: true, deletes: false } : findOf(args, stages.slice(i + 1))
			return found ? [{ ...found, paths: found.paths.map((p) => within(dir, p)) }] : []
		}),
	)

/** what a search leaves out is not what it reads */
export const withoutExcluded = (cmd) =>
	cmd.replace(/(--exclude(-dir)?[= ]|(!|-not)\s+-(i?name|i?path)\s+)("[^"$`]*"|'[^']*'|[^\s"'$`();|&]+)/g, ' ')

/** the paths whose uncommitted changes a git command would drop; '.' is all of them */
export function discards(cmd) {
	return located(cmd).flatMap(({ stages, dir }) => stages.flatMap((stage) => dropped(call(stage)).map((p) => within(dir, p))))
}

function dropped([program, ...all]) {
	const at = all.findIndex((a) => ['checkout', 'restore', 'switch'].includes(a))
	if (program !== 'git' || at < 0) return []
	const args = all.slice(at + 1)
	const place = all.slice(0, at).indexOf('-C')
	const from = place < 0 ? '' : all[place + 1]
	const has = (short, ...long) => args.some((a) => long.includes(a) || new RegExp(`^-[a-zA-Z]*[${short}]`).test(a))
	const paths = args.filter((a) => !a.startsWith('-')).map((p) => within(from, p))
	if (all[at] === 'switch') return has('f', '--force', '--discard-changes') ? [from || '.'] : []
	if (all[at] === 'restore') return has('S', '--staged') && !has('W', '--worktree') ? [] : paths
	if (has('f', '--force')) return [from || '.']
	return has('bB', '--orphan') ? [] : paths
}
