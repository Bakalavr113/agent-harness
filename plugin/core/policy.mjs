/**
 * One tool call: allow (null), ask a person, or deny. In unattended runs «ask» means no.
 * It looks at the text of a command, so it stops honest mistakes, not a determined bypass. What holds
 * whatever the command says: the sandbox around the checks, and integrity.mjs, which reads the result.
 */
import { homedir } from 'node:os'
import { isAbsolute, matchesGlob, relative, resolve } from 'node:path'
import { CONFIG_FILE } from './config.mjs'
import { matches, normal } from './globs.mjs'

/** what judges the agent is always a person's call, whatever the project lists */
export const ALWAYS_RULES = [`/${CONFIG_FILE}`, '.claude/**', '.github/**']

const READ_ONLY = ['Read', 'Grep', 'Glob']
const GIT = String.raw`\bgit\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*`
const SAME = String.raw`[^;&|\n]*`

const COMMANDS = [
	['deny', 'force-push', new RegExp(`${GIT}push\\b${SAME}(\\s--force(?!-with-lease)\\b|\\s-\\w*f|\\s\\+\\S)`), 'Force push rewrites what others already have.'],
	['deny', 'pipe-shell', /\b(curl|wget)\b[^;&\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, 'Download the script, read it, then run it.'],
	['deny', 'pipe-shell', /\b(ba|z|da)?sh\s+(-\w+\s+)?["']?(<|\$)\(\s*(curl|wget)\b/, 'Download the script, read it, then run it.'],
	['ask', 'push', new RegExp(`(${GIT}(push|merge)|\\bgh\\s+pr\\s+merge)(?=\\s|$)`), 'Pushing and merging need the owner to say yes.'],
	['ask', 'discard', new RegExp(`${GIT}(reset\\s+${SAME}--hard|clean\\s+${SAME}-\\w*f)`), 'This throws away uncommitted work.'],
]

/** the text of a commit message is not a command; only forms where the shell expands nothing are cut */
const withoutMessages = (cmd) =>
	cmd
		.replace(/(\bgit commit\b[^\n]*<<\s*(['"])(\w+)\2[^\n]*\n)[\s\S]*?\n\3(?=\n|$)/g, '$1')
		.replace(/(\bgit commit\b[^\n;&|]*?\s-\w*m\s+)("[^"$`\\]*"|'[^']*')/g, '$1""')

const words = (text) => text.split(/[\s"'`=;|&<>(){},:@$]+/).filter(Boolean)
const withoutQuotes = (cmd) => cmd.replace(/"[^"]*"|'[^']*'/g, ' ')
const isPattern = (word) => /[*?[]/.test(word)

/** names a secret glob stands for, to see whether a wider pattern would reach them */
const samples = (globs) =>
	globs.flatMap((g) =>
		['production', 'development', 'local', 'staging', 'test'].map((s) => normal(g).replace(/^\//, '').replace(/\*+/g, s)),
	)

/** a file in one of Claude Code's own worktrees is the same project file */
const inWorktree = /^\.claude\/worktrees\/[^/]+\//

/** `isTracked(path)` and `secretFiles(folder)` look at the disk, so the caller brings them */
export function decide(event, { root, config, isTracked, secretFiles }) {
	const { tool_name: tool = '', tool_input, cwd = root } = event
	const input = tool_input ?? {}
	const found = []
	const add = (verdict, code, reason) => found.push({ verdict, code, reason })

	const fromRoot = (path) => relative(root, isAbsolute(path) ? path : resolve(cwd, path)).replace(inWorktree, '')
	/** Mac and Windows disks ignore the case of a name */
	const isIn = (rel, globs) => matches(rel.toLowerCase(), globs.map((g) => g.toLowerCase()))
	/** outside the project only the name says anything */
	const isSecret = (rel) => {
		const known = rel.startsWith('../') ? rel.split('/').pop() : rel
		return isIn(known, config.secrets) && !isIn(known, config.secretsAllowed)
	}
	const isRule = (rel) => isIn(rel, [...ALWAYS_RULES, ...config.rules])
	const isFrozen = (rel) => isIn(rel, config.frozen)
	const secret = (what) =>
		add('deny', 'secret', `${what} holds keys. ${config.secretsAllowed.length ? `Names are in ${config.secretsAllowed.join(', ')}.` : ''}`.trim())
	const addRules = (rules, text, code) => {
		for (const r of rules) if (new RegExp(r.pattern).test(text)) add(r.verdict, code, r.reason)
	}

	const isMcp = tool.startsWith('mcp__')
	const path = input.file_path ?? input.notebook_path ?? input.path
	const rel = typeof path === 'string' && path !== '' ? fromRoot(path) : null

	if (!isMcp && typeof input.command === 'string') {
		const cmd = withoutMessages(input.command.replace(/\\\n/g, ' '))
		shell(cmd)
		addRules(config.commands, cmd, 'config-command')
	} else {
		if (rel !== null && isSecret(rel)) secret(rel)
		// Glob answers with names only, and a name is not a key
		if (tool === 'Grep') search(input.glob)
		if (rel !== null && !isMcp && !READ_ONLY.includes(tool)) {
			if (isFrozen(rel) && isTracked(rel))
				add('deny', 'frozen', `${rel} is already in use and must not change. Add a new file instead.`)
			if (isRule(rel)) add('ask', 'rules', `${rel} is part of the rules the agent is judged by.`)
		}
		// for an MCP tool a rule sees its input, for a file tool only the path: file text is not an action
		addRules(config.tools, `${tool} ${isMcp ? JSON.stringify(input) : (rel ?? '')}`, 'config-tool')
	}
	return found.find((f) => f.verdict === 'deny') ?? found[0] ?? null

	function shell(cmd) {
		// the shell opens only patterns outside quotes, and its `*` skips names with a dot, as matchesGlob does
		const open = withoutQuotes(cmd).split(/[\s=;|&<>():@$]+/).filter(isPattern)
		const names = samples(config.secrets).filter((s) => !isIn(s, config.secretsAllowed))
		const hit = words(cmd).find((w) => isSecret(fromRoot(w))) ?? open.find((w) => names.some((n) => matchesGlob(n, w.replace(/^\.\//, ''))))
		if (hit) secret(hit)

		for (const [verdict, code, pattern, reason] of COMMANDS) if (pattern.test(cmd)) add(verdict, code, reason)

		for (const part of cmd.split(/[;&|\n]+/)) {
			const changed = /\b(rm|mv|tee|truncate|sed\s+-i\S*)\s/.test(part)
				? words(part)
				: [...part.matchAll(/>\s*["']?([^\s"'>]+)/g)].map((m) => m[1])
			for (const word of changed) {
				const target = fromRoot(word)
				// a folder is what it holds
				if (isFrozen(target) || isFrozen(`${target}/x`))
					add('ask', 'frozen', `${target} is frozen. Use Edit or Write, so that a file already in use is recognised.`)
				else if (isRule(target) || isRule(`${target}/x`))
					add('ask', 'rules', `${target} is part of the rules the agent is judged by.`)
			}
			if (/\brm\s+(\S+\s+)*(-\w*[rR]|--recursive\b)/.test(part) && words(part).some(isWholeFolder))
				add('ask', 'delete-root', 'This deletes a whole project folder.')
		}
	}

	/** the project, what it lies in, its history, or a tracked folder at its top */
	function isWholeFolder(word) {
		if (['~', '~/', 'HOME', '*', './*', '/*'].includes(word)) return true
		if (word.startsWith('-') || word === 'rm') return false
		const abs = isAbsolute(word) ? resolve(word) : resolve(cwd, word)
		if ([root, homedir()].some((dir) => `${dir}/`.startsWith(abs === '/' ? '/' : `${abs}/`))) return true
		const target = fromRoot(word)
		return target === '.git' || (!target.includes('/') && isTracked(target))
	}

	/** with a glob Grep also reads ignored and hidden files, so it is stopped where it would meet a key */
	function search(glob) {
		if (typeof glob !== 'string') return
		const from = rel ?? fromRoot('.')
		// a folder outside the project may be the whole disk: there the names are guessed, not looked up
		const names = from.startsWith('..')
			? samples(config.secrets).filter((s) => !isIn(s, config.secretsAllowed))
			: secretFiles(from).flatMap((f) => [f, relative(from, f)])
		const globs = glob
			.replaceAll(`${root}/`, '')
			.split(/\s+/)
			.flatMap((g) => (g.includes('{') ? [g] : g.split(',')))
			.filter((g) => g && !g.startsWith('!'))
		const hit = globs.find((g) => names.some((n) => matches(n, [g])))
		if (hit) add('deny', 'secret', `${hit} also matches a file that holds keys. Name the kind of files you need, for example *.ts, or the folder.`)
	}
}
