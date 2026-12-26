#!/usr/bin/env node
/**
 * Stop: «done» is accepted only when the verdict is green. The same state is not checked twice, and
 * after several red attempts in a row the agent is let go, so that a person sees what it cannot fix.
 * This is quick feedback; the final word is the same verdict in CI.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_FILE, ConfigError, loadConfig } from '../core/config.mjs'
import { record } from '../core/events.mjs'
import { inspect, submodule } from '../core/integrity.mjs'
import { SandboxUnavailable } from '../core/sandbox.mjs'
import { CannotJudge, defaultBase, describe, isLocalOnly, mergeBase, report, verify } from '../core/verify.mjs'

/** a longer hook answer is cut by Claude Code itself, at a place we do not choose */
const MAX_REPORT = 9000
const DEFAULT_BLOCKS = 3

const sha = (...parts) => parts.reduce((h, p) => h.update(p).update('\0'), createHash('sha256')).digest('hex')
const clip = (text) =>
	text.length <= MAX_REPORT ? text : `${text.slice(0, MAX_REPORT)}\n… cut, run «harness verify» for the rest`

function contents(path) {
	const stat = lstatSync(path, { throwIfNoEntry: false })
	if (!stat) return 'deleted'
	if (stat.isSymbolicLink()) return `link ${readlinkSync(path)}`
	if (stat.isFile()) return sha(String(stat.mode), readFileSync(path))
	// git names another repository that lies here with a slash at the end; it is not part of the project
	return stat.isDirectory() && !path.endsWith('/') ? `submodule ${submodule(path)}` : 'folder'
}

/** kept in the plugin's own data: the project and the temporary folder are open to the agent */
function memory(root, session) {
	const dir = process.env.CLAUDE_PLUGIN_DATA
	if (!dir) throw new Error('CLAUDE_PLUGIN_DATA is not set')
	mkdirSync(dir, { recursive: true })
	const cell = (...name) => {
		const path = join(dir, sha(...name))
		return {
			get: () => (existsSync(path) ? readFileSync(path, 'utf8') : ''),
			set: (value) => writeFileSync(path, String(value)),
		}
	}
	return {
		green: cell('green', root),
		shown: cell('shown', root),
		local: cell('local', root),
		blocks: cell('blocks', root, session),
	}
}

/** what the verdict depends on, or null when the branch changes nothing */
function stateOf(root, against) {
	const base = mergeBase(root, against)
	const { config } = loadConfig(root, base)
	const { changed } = inspect(root, { base, config })
	const state = sha(base, JSON.stringify(config), ...changed.flatMap((p) => [p, contents(join(root, p))]))
	return { config, state: changed.length === 0 ? null : state }
}

/** a list that repeats after every answer stops being read, so only what is new since last time */
function newsIn(root, look, shown) {
	const before = JSON.parse(shown.get() || '{}')
	const now = Object.fromEntries(look.map((l) => [`${l.code} ${l.file}`, contents(join(root, l.file))]))
	shown.set(JSON.stringify(now))
	return look.filter((l) => before[`${l.code} ${l.file}`] !== now[`${l.code} ${l.file}`])
}

async function judge(root, started, base, { green, blocks }) {
	try {
		const { config, state } = stateOf(root, base)
		if (state === null || green.get() === state) {
			blocks.set(0)
			return null
		}
		const budgetMs = config.stopBudgetSec * 1000 - (performance.now() - started)
		const verdict = await verify({ root, base, budgetMs })
		const bad = verdict.results.find((r) => r.status === 'unfinished' || r.status === 'fail')
		return {
			...verdict,
			state,
			maxBlocks: config.maxStopBlocks,
			code: verdict.problems[0]?.code ?? (bad ? `check-${bad.status}` : 'ok'),
			text: report(verdict),
		}
	} catch (e) {
		if (e instanceof ConfigError && e.missing) return null
		const expected = [ConfigError, CannotJudge, SandboxUnavailable].some((kind) => e instanceof kind)
		// a failure of the harness itself is red too, and counted: the agent cannot repair it for ever
		const code = expected || e.message.startsWith('git ') ? 'cannot-judge' : 'harness-failed'
		return { ok: false, look: [], maxBlocks: DEFAULT_BLOCKS, code, text: `cannot judge: ${e.message}` }
	}
}

function answer(root, result, { green, shown, blocks }) {
	if (result.ok) {
		green.set(result.state)
		blocks.set(0)
		const news = newsIn(root, result.look, shown)
		return {
			verdict: 'green',
			out: news.length && {
				systemMessage: clip(`Checks are green. A person should look at:\n${news.map(describe).join('\n')}`),
			},
		}
	}
	const attempt = Number(blocks.get() || 0) + 1
	const { maxBlocks } = result
	if (attempt > maxBlocks) {
		blocks.set(0)
		return {
			verdict: 'gave-up',
			out: { systemMessage: clip(`Checks are still RED after ${maxBlocks} attempts:\n${result.text}`) },
		}
	}
	blocks.set(attempt)
	const reason = `Not done: checks are red (attempt ${attempt} of ${maxBlocks}). Fix the cause, never the check. If it cannot be fixed, say so plainly.\n${result.text}`
	return { verdict: 'red', out: { decision: 'block', reason: clip(reason) } }
}

const LOCAL_ONLY =
	'harness: this project has no remote, so work is compared with the last commit, and what is already committed is not judged.'

/** said once, so that a person knows what the verdict is worth */
function noteOnce({ local }) {
	if (local.get()) return null
	local.set('said')
	return LOCAL_ONLY
}

try {
	const started = performance.now()
	const event = JSON.parse(readFileSync(0, 'utf8'))
	const root = process.env.CLAUDE_PROJECT_DIR ?? event.cwd
	const kept = memory(root, event.session_id)
	const isLocal = existsSync(join(root, CONFIG_FILE)) && isLocalOnly(root)
	const result = await judge(root, started, isLocal ? 'HEAD' : defaultBase(root), kept)
	const note = isLocal ? noteOnce(kept) : null
	let said = {}
	if (result) {
		const { verdict, out } = answer(root, result, kept)
		record(root, { session: event.session_id, kind: 'stop', verdict, code: result.code, ms: performance.now() - started })
		said = out || {}
	}
	if (note) said.systemMessage = [note, said.systemMessage].filter(Boolean).join('\n')
	if (Object.keys(said).length > 0) console.log(JSON.stringify(said))
} catch (e) {
	console.error(`harness: the check before «done» failed: ${e.message}`)
	process.exitCode = 2 // Claude Code keeps the agent working and shows it this message
}
