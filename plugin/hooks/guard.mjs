#!/usr/bin/env node
/** PreToolUse: one tool call against the rules of the project. Silence means «go on». */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CONFIG_FILE, ConfigError, loadConfig } from '../core/config.mjs'
import { record } from '../core/events.mjs'
import { ofSession } from '../core/memory.mjs'
import { decide, READ_ONLY } from '../core/policy.mjs'
import { secretFiles } from '../core/sandbox.mjs'
import { projectIn, real } from '../core/trees.mjs'
import { CannotJudge, defaultBase, isLocalOnly, mergeBase } from '../core/verify.mjs'

/** the base where there is one; without a remote the commit this session began at, else the working copy */
function baseOrNone(root, start) {
	try {
		return mergeBase(root, defaultBase(root))
	} catch (e) {
		if (e instanceof CannotJudge) return start && isLocalOnly(root) ? baseOf(root, start) : undefined
		throw e
	}
}

function baseOf(root, commit) {
	try {
		return mergeBase(root, commit)
	} catch (e) {
		if (e instanceof CannotJudge) return undefined
		throw e
	}
}

/** what Stop will need: where the session began and which worktrees it works in; losing it blocks nothing */
function remember(event, project) {
	if (!process.env.CLAUDE_PLUGIN_DATA) return undefined
	try {
		const kept = ofSession(project, event.session_id)
		kept.addTree(projectIn(project, event.cwd ?? project))
		const path = pathOf(event)
		if (path && !READ_ONLY.includes(event.tool_name)) kept.addTree(projectIn(project, path))
		return kept.start()
	} catch (e) {
		console.error(`harness: the session was not remembered (${e.code ?? e.message})`)
		return undefined
	}
}

function pathOf({ tool_input: input, cwd }) {
	const path = input?.file_path ?? input?.notebook_path ?? input?.path
	return typeof path === 'string' && path !== '' ? resolve(cwd ?? '.', path) : null
}

function onBrokenConfig(event, root, message) {
	const path = event.tool_input?.file_path
	if (typeof path === 'string' && resolve(event.cwd ?? root, path) === resolve(root, CONFIG_FILE)) {
		if (event.tool_name === 'Read') return null
		if (['Edit', 'Write'].includes(event.tool_name))
			return { verdict: 'ask', code: 'rules', reason: `${CONFIG_FILE} is part of the rules the agent is judged by.` }
	}
	return { verdict: 'deny', code: 'config', reason: `${message}. Until it is repaired nothing else is allowed.` }
}

/** `project` is where the session began, `root` the worktree of it that this call works in */
function judge(event, project, root = projectIn(project, pathOf(event) ?? event.cwd ?? project)) {
	const start = remember(event, project)
	try {
		const { config } = loadConfig(root, baseOrNone(root, start))
		const isTracked = (rel) =>
			spawnSync('git', ['ls-files', '--error-unmatch', '--', rel], { cwd: root, stdio: 'ignore' }).status === 0
		const isDirty = (paths, where) =>
			spawnSync('git', ['status', '--porcelain', '--untracked-files=no', '--', ...paths.map((p) => p || '.')], { cwd: where }).stdout?.length > 0
		const rootOf = (path) => projectIn(project, path)
		return decide(event, { root, config, isTracked, isDirty, real, rootOf, secretFiles: (from, where) => secretFiles(where, config, from) })
	} catch (e) {
		if (!(e instanceof ConfigError)) throw e
		// a config that is not committed yet lies only where the session began
		if (e.missing) return root === project ? null : judge(event, project, project)
		return onBrokenConfig(event, root, e.message)
	}
}

try {
	const started = performance.now()
	const event = JSON.parse(readFileSync(0, 'utf8'))
	const root = process.env.CLAUDE_PROJECT_DIR ?? event.cwd
	const found = judge(event, root)
	if (found) {
		const { verdict, code, reason } = found
		record(root, { session: event.session_id, kind: 'guard', verdict, code, ms: performance.now() - started })
		console.log(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: 'PreToolUse',
					permissionDecision: verdict,
					permissionDecisionReason: reason,
				},
			}),
		)
	}
} catch (e) {
	console.error(`harness: the guard failed, so the action is blocked: ${e.message}`)
	process.exitCode = 2 // Claude Code blocks the call
}
