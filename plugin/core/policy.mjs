/**
 * One tool call: allow (null), ask a person, or deny. In unattended runs «ask» means no.
 * It looks at the text of a command, so it stops honest mistakes, not a determined bypass. What holds
 * whatever the command says: the sandbox around the checks, and integrity.mjs, which reads the result.
 */
import { homedir } from 'node:os'
import { basename, isAbsolute, join, matchesGlob, relative, resolve } from 'node:path'
import { CONFIG_FILE } from './config.mjs'
import { matches, normal } from './globs.mjs'
import { isHomeKey } from './keys.mjs'
import { discards, runsDownload, searches, withoutExcluded, withoutText } from './shell.mjs'

/** what judges the agent is always a person's call, whatever the project lists */
export const ALWAYS_RULES = [`/${CONFIG_FILE}`, '.claude/**', '.github/**', '/.git/harness/**']

export const READ_ONLY = ['Read', 'Grep', 'Glob']
const GIT = String.raw`\bgit\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*`
const SAME = String.raw`[^;&|\n]*`

const COMMANDS = [
	['deny', 'force-push', new RegExp(`${GIT}push\\b${SAME}(\\s--force(?!-with-lease)\\b|\\s-\\w*f|\\s\\+\\S)`), 'Force push rewrites what others already have.'],
	['deny', 'pipe-shell', /\b(curl|wget)\b[^;&\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, 'Download the script, read it, then run it.'],
	// the same without a pipe: sh -c "$(curl …)", source <(curl …), bash <<< "$(curl …)"
	['deny', 'pipe-shell', /(\b(eval|source|(ba|z|da|k)?sh|python[\d.]*|node|ruby|perl|php)|(^|[\s;&|(])\.)\s+(-\w+\s+)*(<<<\s*)?["']?([<$]\(|`)\s*(curl|wget)\b/, 'Download the script, read it, then run it.'],
	['ask', 'push', new RegExp(`(${GIT}(push|merge(?!\\s+--(abort|quit)\\b))|\\bgh\\s+pr\\s+merge)(?=\\s|$)`), 'Pushing and merging need the owner to say yes.'],
	['ask', 'approve', /\bharness(\.mjs)?\b["']?\s[^;&|\n]*\bapprove\b|\bharness(\.mjs)?["']?\s+approve\b/, 'This accepts a deleted or skipped test, or a changed script of a check. Agree only if it was your decision.'],
	['ask', 'discard', new RegExp(`${GIT}(reset\\s+${SAME}--hard|clean\\s+${SAME}-\\w*f|stash\\s+(drop|clear)\\b)`), 'This throws away uncommitted work.'],
]

/**
 * Text that is only written down is not a command: a message for git or gh, a document for `cat`.
 * Only forms where the shell expands nothing are cut, and only a document that this very command
 * reads, not one given to a shell nearby.
 */
const TAKES_TEXT = String.raw`\b(?:git\s+(?:commit|tag)|gh\s+(?:pr|issue|release)\s+\w+)\b`
const MESSAGE = new RegExp(String.raw`(${TAKES_TEXT})((?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|[^"';&|\n])*)`, 'g')
const OPTION = /(\s(?:-\w*m|--message|--body|--title|--notes|--subject)(?:\s+|=))(?:"(?:[^"$`\\]|\\[\s\S])*"|'[^']*')/g
const GH_OPTION = /(\s-[btn]\s+)(?:"(?:[^"$`\\]|\\[\s\S])*"|'[^']*')/g
const DOCUMENT = new RegExp(String.raw`(${TAKES_TEXT}(?:[^\n;&|\`$(<]|\$\((?=cat\s))*<<\s*(['"])(\w+)\2(?![^\n]*[|>])[^\n]*\n)[\s\S]*?\n\3(?=\n|$)`, 'g')
/** a document written to a file that no shell runs */
const PAGE = String.raw`(?:>>?\s*[\w./-]+\.(?:md|txt|rst|json|ya?ml|html|css)[ \t]*)?`
const WRITTEN = new RegExp(String.raw`((?:^|[;&\n])\s*cat\s+${PAGE}<<\s*(['"])(\w+)\2[ \t]*${PAGE}\n)[\s\S]*?\n\3(?=\n|$)`, 'g')
const withoutMessages = (cmd) =>
	cmd
		.replace(DOCUMENT, '$1')
		.replace(WRITTEN, '$1')
		.replace(MESSAGE, (_, head, tail) => {
			const cut = tail.replace(OPTION, '$1""')
			return head + (head.startsWith('gh') ? cut.replace(GH_OPTION, '$1""') : cut)
		})

const words = (text) => text.split(/[\s"'`=;|&<>(){},:@$]+/).filter(Boolean)
const withoutQuotes = (cmd) => cmd.replace(/"[^"]*"|'[^']*'/g, ' ')
const isPattern = (word) => /[*?[]/.test(word)

/** names a secret glob stands for, to see whether a wider pattern would reach them */
const samples = (globs) =>
	globs.flatMap((g) =>
		['production', 'development', 'local', 'staging', 'test'].map((s) => normal(g).replace(/^\//, '').replace(/\*+/g, s)),
	)

/** an MCP tool may take one path or many, under its own names for them */
const pathsIn = (input, isPath = false) => {
	if (typeof input === 'string') return isPath && input !== '' && !/\n/.test(input) ? [input.replace(/^file:\/\//, '')] : []
	if (typeof input !== 'object' || input === null) return []
	return Object.entries(input).flatMap(([name, value]) =>
		pathsIn(value, Array.isArray(input) ? isPath : /path|file|uri|url|source|dir/i.test(name)),
	)
}

/** a file in one of Claude Code's own worktrees is the same project file */
const inWorktree = /^\.claude\/worktrees\/[^/]+\//

/** what looks at the disk is brought by the caller: isTracked, isDirty, secretFiles,
 * `real`, where a link leads, and `rootOf`, the worktree of the project a path lies in */
export function decide(event, { root, config, isTracked, isDirty, secretFiles, real, rootOf = () => root }) {
	const { tool_name: tool = '', tool_input, cwd = root } = event
	const input = tool_input ?? {}
	const found = []
	const add = (verdict, code, reason) => found.push({ verdict, code, reason })

	const absolute = (path) => (/^~(\/|$)/.test(path) ? join(homedir(), path.slice(1)) : isAbsolute(path) ? resolve(path) : resolve(cwd, path))
	/** a path as it is written and as the disk knows it: either one may be the way to a file */
	const placesOf = (path) => {
		const [written, found] = [absolute(path), real(absolute(path))]
		return [relative(rootOf(written), written), relative(real(rootOf(found)), found)].map((p) => p.replace(inWorktree, ''))
	}
	const fromRoot = (path) => {
		const places = placesOf(path)
		return places.find((p) => !p.startsWith('..')) ?? places[0]
	}
	/** Mac and Windows disks ignore the case of a name */
	const isIn = (rel, globs) => matches(rel.toLowerCase(), globs.map((g) => g.toLowerCase()))
	/** outside the project only the name says anything */
	const isSecret = (rel) => {
		const known = rel.startsWith('../') ? rel.split('/').pop() : rel
		return isIn(known, config.secrets) && !isIn(known, config.secretsAllowed)
	}
	const isKey = (path) => [absolute(path), real(absolute(path))].some(isHomeKey) || placesOf(path).some(isSecret)
	const isRule = (rel) => isIn(rel, [...ALWAYS_RULES, ...config.rules])
	const isFrozen = (rel) => isIn(rel, config.frozen)
	const secret = (what) =>
		add('deny', 'secret', `${what} holds keys. ${config.secretsAllowed.length ? `Names are in ${config.secretsAllowed.join(', ')}.` : ''}`.trim())
	const addRules = (rules, text, code) => {
		for (const r of rules) if (new RegExp(r.pattern).test(text)) add(r.verdict, code, r.reason)
	}

	const guessed = () => samples(config.secrets).filter((s) => !isIn(s, config.secretsAllowed))

	const isMcp = tool.startsWith('mcp__')
	const path = input.file_path ?? input.notebook_path ?? input.path
	const rel = typeof path === 'string' && path !== '' ? fromRoot(path) : null

	if (!isMcp && typeof input.command === 'string') {
		const cmd = withoutMessages(input.command.replace(/\\\n/g, ' ').replace(/\$\{HOME\}|\$HOME\b/g, '~'))
		shell(cmd)
		addRules(config.commands, cmd, 'config-command')
	} else {
		const given = isMcp ? pathsIn(input) : rel === null ? [] : [path]
		const key = given.find(isKey)
		if (key !== undefined) secret(basename(key))
		// Glob answers with names only, and a name is not a key
		if (tool === 'Grep') search(input.glob)
		if (rel !== null && !isMcp && !READ_ONLY.includes(tool)) {
			const places = placesOf(path)
			if (places.some((p) => isFrozen(p) && isTracked(p)))
				add('deny', 'frozen', `${rel} is already in use and must not change. Add a new file instead.`)
			if (places.some(isRule)) add('ask', 'rules', `${rel} is part of the rules the agent is judged by.`)
		}
		// for an MCP tool a rule sees its input, for a file tool only the path: file text is not an action
		addRules(config.tools, `${tool} ${isMcp ? JSON.stringify(input) : (rel ?? '')}`, 'config-tool')
	}
	return found.find((f) => f.verdict === 'deny') ?? found[0] ?? null

	function shell(written) {
		const cmd = withoutText(written)
		// the shell opens only patterns outside quotes, and its `*` skips names with a dot, as matchesGlob does
		const open = withoutQuotes(withoutExcluded(cmd)).split(/[\s=;|&<>():@$]+/).filter(isPattern)
		const names = guessed()
		const hit = words(withoutExcluded(cmd)).find(isKey) ?? open.find((w) => names.some((n) => matchesGlob(n, w.replace(/^\.\//, ''))))
		if (hit) secret(hit)

		for (const { paths, only, except, reads, deletes } of searches(written)) {
			const isNamed = (file, globs) => matches(file, globs.map((g) => g.replace(/^\.\//, ''))) || matches(basename(file), globs)
			const found = reads ? paths.flatMap(keysUnder) : []
			const key = found.find((f) => (only.length === 0 || isNamed(f, only)) && !(except.length > 0 && isNamed(f, except)))
			if (key) add('deny', 'secret', `This also prints ${key}, which holds keys. Search one folder, name the kind of files, or leave it out: grep --exclude='${basename(key)}'.`)
			if (deletes && only.length === 0 && paths.some(isWholeFolder)) add('ask', 'delete-root', 'This deletes a whole project folder.')
		}
		if (discards(written).some((path) => isDirty([fromRoot(path)], rootOf(absolute(path))))) add('ask', 'discard', 'This throws away uncommitted work.')

		if (runsDownload(cmd)) add('deny', 'pipe-shell', 'Download the script, read it, then run it.')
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

	/** the key files a search from here would meet; around the project they are guessed, not looked up */
	function keysUnder(path) {
		const from = fromRoot(path)
		if (!from.startsWith('..')) return secretFiles(from, rootOf(absolute(path)))
		const isAround = [root, homedir()].some((dir) => `${dir}/`.startsWith(`${absolute(path)}/`.replace('//', '/')))
		return isAround ? guessed() : []
	}

	/** the project, what it lies in, its history, or a tracked folder at its top */
	function isWholeFolder(written) {
		const word = written.replace(/(?<=[^./~])\/\*$/, '')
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
			? guessed()
			: secretFiles(from, rootOf(absolute(path ?? '.'))).flatMap((f) => [f, relative(from, f)])
		const globs = glob
			.replaceAll(`${root}/`, '')
			.split(/\s+/)
			.flatMap((g) => (g.includes('{') ? [g] : g.split(',')))
			.filter((g) => g && !g.startsWith('!'))
		const hit = globs.find((g) => names.some((n) => matches(n, [g])))
		if (hit) add('deny', 'secret', `${hit} also matches a file that holds keys. Name the kind of files you need, for example *.ts, or the folder.`)
	}
}
