#!/usr/bin/env node
/**
 * Stop: «done» is accepted only when the verdict is green. The same state is not checked twice, and
 * after several red attempts in a row the agent is let go, so that a person sees what it cannot fix.
 * Every folder the session worked in is judged: where it began and the worktrees it went into.
 * This is quick feedback; the final word is the same verdict in CI.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { acceptedHere } from '../core/approvals.mjs'
import { CONFIG_FILE, ConfigError } from '../core/config.mjs'
import { record } from '../core/events.mjs'
import { ofFolder, ofSession, sha } from '../core/memory.mjs'
import { SandboxUnavailable } from '../core/sandbox.mjs'
import { areDependenciesSame, contents, idOf, ignoredFiles, snapshot } from '../core/state.mjs'
import { projectIn } from '../core/trees.mjs'
import { CannotJudge, defaultBase, describe, isLocalOnly, judgedBy, report, verify } from '../core/verify.mjs'

/** a longer hook answer is cut by Claude Code itself, at a place we do not choose */
const MAX_REPORT = 9000
const DEFAULT_BLOCKS = 3

const clip = (text) =>
	text.length <= MAX_REPORT ? text : `${text.slice(0, MAX_REPORT)}\n… cut, run «harness verify» for the rest`

/** what is remembered of a green folder: its state and the ignored files next to it; '' is never equal to anything */
const memoryOf = (state, ignored) => (ignored === null ? '' : `${state} ${sha(...[...ignored].flat())}`)

/** a list that repeats after every answer stops being read, so only what is new since last time */
function newsIn(root, look, shown) {
	const before = JSON.parse(shown.get() || '{}')
	const now = Object.fromEntries(look.map((l) => [`${l.code} ${l.file}`, contents(join(root, l.file))]))
	shown.set(JSON.stringify(now))
	return look.filter((l) => before[`${l.code} ${l.file}`] !== now[`${l.code} ${l.file}`])
}

const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`

/** the agent may offer this command, the guard then asks the person */
function askPerson(root, base, problems) {
	const files = [...new Set(problems.filter((p) => p.accept !== undefined).map((p) => p.file))]
	if (files.length === 0) return []
	const cli = quoted(join(import.meta.dirname, '../bin/harness.mjs'))
	return [`only if a person decided so: cd ${quoted(root)} && ${cli} approve --base ${quoted(base)} -- ${files.map(quoted).join(' ')}`]
}

/** one word for the journal */
function codeOf({ ok, reason, problems, results }) {
	if (ok) return 'ok'
	if (reason === 'STATE_CHANGED') return 'state-changed'
	if (reason === 'NO_APPLICABLE_CHECKS') return 'no-applicable-checks'
	if (problems.length > 0) return problems[0].code
	if (reason === 'SANDBOX_UNAVAILABLE') return 'cannot-judge'
	return `check-${results.find((r) => r.status === 'unfinished' || r.status === 'fail').status}`
}

/** the verdict on one folder of the project; null when there is nothing to judge or it was green already */
async function judge(root, started, base, { green }) {
	try {
		const by = judgedBy(root, { base })
		const { config } = by
		const now = snapshot(root, by)
		if (now.files.size === 0) return null
		const known = green.get()
		const ignored = ignoredFiles(root)
		if (known !== '' && known === memoryOf(idOf(now), ignored)) return null
		const budgetMs = config.stopBudgetSec * 1000 - (performance.now() - started)
		const who = 'accepted by a person on this machine, CI will ask again'
		const verdict = await verify({ root, base, budgetMs, isAccepted: acceptedHere(root), who })
		const ignoredNow = verdict.ok ? ignoredFiles(root) : null
		// a dependency that changed meanwhile was seen by some checks and not by others
		const isAccounted = ignored && ignoredNow && areDependenciesSame(ignored, ignoredNow)
		// the agent cannot repair this, and it is no success either: a person is told
		const isEmpty = verdict.reason === 'NO_APPLICABLE_CHECKS'
		return {
			...verdict,
			...(isEmpty && { ok: true, isEmpty, look: [...verdict.look, { code: 'no-applicable-checks', file: CONFIG_FILE, text: 'no check watches the files that were changed, so nothing was run' }] }),
			memory: memoryOf(verdict.state.before, isAccounted ? ignoredNow : null),
			maxBlocks: config.maxStopBlocks,
			code: codeOf(verdict),
			text: [report(verdict), ...askPerson(root, base, verdict.problems)].join('\n'),
		}
	} catch (e) {
		if (e instanceof ConfigError && e.missing) return null
		const expected = [ConfigError, CannotJudge, SandboxUnavailable].some((kind) => e instanceof kind)
		// a failure of the harness itself is red too, and counted: the agent cannot repair it for ever
		const code = expected || e.message.startsWith('git ') ? 'cannot-judge' : 'harness-failed'
		return { ok: false, look: [], maxBlocks: DEFAULT_BLOCKS, code, text: `cannot judge: ${e.message}` }
	}
}

/** `judged` holds a verdict for every folder this session worked in: { root, name, result, kept } */
function answer(judged, blocks) {
	const news = []
	for (const { root, name, result, kept } of judged.filter((j) => j.result?.ok)) {
		kept.green.set(result.memory)
		news.push(...newsIn(root, result.look, kept.shown).map((l) => name + describe(l)))
	}
	const red = judged.filter((j) => j.result && !j.result.ok)
	if (red.length === 0) {
		blocks.set(0)
		const results = judged.flatMap((j) => j.result ?? [])
		if (results.length > 0 && results.every((r) => r.isEmpty))
			return { verdict: 'not-judged', code: 'no-applicable-checks', out: news.length > 0 && { systemMessage: clip(`Nothing was checked. A person should look at:\n${news.join('\n')}`) } }
		const out = news.length > 0 && { systemMessage: clip(`Checks are green. A person should look at:\n${news.join('\n')}`) }
		return { verdict: 'green', code: 'ok', out }
	}
	const { maxBlocks, code } = red[0].result
	const text = red.map(({ name, result }) => (name ? `in the worktree ${name}\n${result.text}` : result.text)).join('\n\n')
	const attempt = Number(blocks.get() || 0) + 1
	if (attempt > maxBlocks) {
		blocks.set(0)
		return { verdict: 'gave-up', code, out: { systemMessage: clip(`Checks are still RED after ${maxBlocks} attempts:\n${text}`) } }
	}
	blocks.set(attempt)
	const reason = `Not done: checks are red (attempt ${attempt} of ${maxBlocks}). Fix the cause, never the check. If it cannot be fixed, say so plainly.\n${text}`
	return { verdict: 'red', code, out: { decision: 'block', reason: clip(reason) } }
}

const LOCAL_ONLY =
	'harness: this project has no remote, so work is compared with the commit this session began at, and what was committed before it is not judged.'

/** said once, so that a person knows what the verdict is worth */
function noteOnce({ local }) {
	if (local.get()) return null
	local.set('said')
	return LOCAL_ONLY
}

try {
	const started = performance.now()
	const event = JSON.parse(readFileSync(0, 'utf8'))
	const project = process.env.CLAUDE_PROJECT_DIR ?? event.cwd
	const session = ofSession(project, event.session_id)
	const isLocal = isLocalOnly(project)
	const start = session.start()
	session.addTree(projectIn(project, event.cwd ?? project))
	const roots = [project, ...session.trees().filter((tree) => existsSync(tree))]
	const judged = await Promise.all(
		roots.map(async (root) => {
			const kept = ofFolder(root)
			const result = await judge(root, started, isLocal ? start : defaultBase(root), kept)
			return { root, name: root === project ? '' : `${relative(project, root)}: `, result, kept }
		}),
	)
	const { verdict, code, out } = answer(judged, session.blocks)
	const said = out || {}
	if (judged.some((j) => j.result))
		record(project, { session: event.session_id, kind: 'stop', verdict, code, ms: performance.now() - started })
	const note = isLocal && existsSync(join(project, CONFIG_FILE)) ? noteOnce(session) : null
	if (note) said.systemMessage = [note, said.systemMessage].filter(Boolean).join('\n')
	if (Object.keys(said).length > 0) console.log(JSON.stringify(said))
} catch (e) {
	console.error(`harness: the check before «done» failed: ${e.message}`)
	process.exitCode = 2 // Claude Code keeps the agent working and shows it this message
}
