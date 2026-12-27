#!/usr/bin/env node
/** PreToolUse: one tool call against the rules of the project. Silence means «go on». */
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { CONFIG_FILE, ConfigError, loadConfig } from '../core/config.mjs'
import { record } from '../core/events.mjs'
import { decide } from '../core/policy.mjs'
import { secretFiles } from '../core/sandbox.mjs'
import { CannotJudge, defaultBase, mergeBase } from '../core/verify.mjs'

/** the base where there is one; a project without a remote is guarded by its working copy */
function baseOrNone(root) {
	try {
		return mergeBase(root, defaultBase(root))
	} catch (e) {
		if (e instanceof CannotJudge) return undefined
		throw e
	}
}

/** where a path really leads; what does not exist yet is judged by the folder it would be in */
function real(path) {
	try {
		return realpathSync(path)
	} catch {
		const parent = dirname(path)
		return parent === path ? path : join(real(parent), basename(path))
	}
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

function judge(event, root) {
	try {
		const { config } = loadConfig(root, baseOrNone(root))
		const isTracked = (rel) =>
			spawnSync('git', ['ls-files', '--error-unmatch', '--', rel], { cwd: root, stdio: 'ignore' }).status === 0
		const isDirty = (paths) =>
			spawnSync('git', ['status', '--porcelain', '--untracked-files=no', '--', ...paths.map((p) => p || '.')], { cwd: root }).stdout?.length > 0
		return decide(event, { root, config, isTracked, isDirty, real, secretFiles: (from) => secretFiles(root, config, from) })
	} catch (e) {
		if (!(e instanceof ConfigError)) throw e
		return e.missing ? null : onBrokenConfig(event, root, e.message)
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
