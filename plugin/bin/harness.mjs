#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { accept } from '../core/approvals.mjs'
import { CONFIG_FILE, parseConfig } from '../core/config.mjs'
import { detect, write } from '../core/detect.mjs'
import { runGit } from '../core/git.mjs'
import { runChecks } from '../core/runner.mjs'
import { makeWrap } from '../core/sandbox.mjs'
import { EXIT, errorOf } from '../core/verdict.mjs'
import { CannotJudge, defaultBase, describe, problemsOf, report, verify } from '../core/verify.mjs'

const USAGE = `usage: harness verify [--base <branch or commit>] [--policy-ref <commit>] [--only integrity|checks] [--approved <file>]... [--json]
       harness approve [--base <branch or commit>] <file>...
       harness init
--base: what the work is compared with; the rules still come from the main branch
--policy-ref: take the rules from this very commit
--approved: a person agreed that tests in this file go or a script in it changes; only a workflow the pull request cannot edit may pass it
approve: the same for this machine only, a person has to decide it
init: writes a first harness.config.json from what lies in the project and runs its checks; a person reads and commits it
exit code: 0 green, 1 red, 2 cannot judge: something did not run or finish, so neither is proven`

function readArgs() {
	try {
		const { values, positionals } = parseArgs({
			allowPositionals: true,
			options: {
				base: { type: 'string' },
				'policy-ref': { type: 'string' },
				only: { type: 'string' },
				approved: { type: 'string', multiple: true },
				json: { type: 'boolean' },
			},
		})
		const [command, ...files] = positionals
		if (command === 'approve') {
			if (files.length === 0) throw new Error('name the file a person decided about')
			if (values.only !== undefined || values.approved !== undefined || values['policy-ref'] !== undefined) throw new Error('approve takes only --base and files')
			return { ...values, files }
		}
		if (command === 'init') {
			if (files.length > 0 || Object.keys(values).length > 0) throw new Error('init takes no arguments')
			return { isInit: true }
		}
		if (command !== 'verify' || files.length > 0) throw new Error('the only commands are verify, approve and init')
		if (values.only !== undefined && !['integrity', 'checks'].includes(values.only))
			throw new Error('--only takes integrity or checks')
		return values
	} catch (e) {
		throw new CannotJudge(`${e.message}\n${USAGE}`, 'USAGE')
	}
}

function approve(root, base, files) {
	const problems = problemsOf(root, base).filter((p) => p.accept !== undefined)
	const missing = files.find((f) => !problems.some((p) => p.file === f))
	if (missing !== undefined) throw new CannotJudge(`${missing} has no deleted or skipped test and no changed script to accept`, 'USAGE')
	const chosen = problems.filter((p) => files.includes(p.file))
	accept(root, chosen)
	console.log(chosen.map((p) => `accepted on this machine: ${describe(p)}`).join('\n'))
}

const HINT = `A check gets no network beyond this machine, cannot read files with keys such as .env, and has CI=1.
If it needs one of these, give it a way without them, or take another command for it.`

/** writes the config, then runs every check once, whatever has changed: a check that was never seen running is only a guess */
async function init(root) {
	if (runGit(root, ['rev-parse', '--git-dir']).status !== 0) throw new CannotJudge(`${root} is not a git repository`)
	const isOnBase = runGit(root, ['cat-file', '-e', `${defaultBase(root)}:./${CONFIG_FILE}`]).status === 0
	const path = join(root, CONFIG_FILE)
	const refuse = () => {
		throw new CannotJudge(`this project already has ${CONFIG_FILE}; init does not change it`)
	}
	if (isOnBase) refuse()
	const { config, found, unsure } = detect(root)
	const list = (title, lines) => (lines.length === 0 ? [] : [`${title}:`, ...lines.map((l) => `  ${l}`)])
	if (config.checks.length === 0) throw new CannotJudge(['found nothing it could check, so nothing was written', ...list('look at', unsure)].join('\n'))
	const text = write(config)
	const parsed = parseConfig(text)
	try {
		writeFileSync(path, text, { flag: 'wx' })
	} catch (e) {
		if (e.code === 'EEXIST') refuse()
		throw e
	}
	console.log([`wrote ${CONFIG_FILE}`, ...list('found', found), ...list('look at', unsure), 'running each check once in the sandbox…'].join('\n'))

	const checks = parsed.checks.map(({ paths, ...check }) => check)
	const { ok, results } = await runChecks(root, { config: { ...parsed, checks }, changed: [], budgetMs: parsed.stopBudgetSec * 1000, wrap: makeWrap(root, { ...parsed, mode: parsed.sandbox }) })
	for (const { name, status, ms, out } of results) console.log(`${status === 'ok' ? 'ok ' : 'RED'} ${name} ${(ms / 1000).toFixed(1)} s${status === 'ok' ? '' : `\n${out}`}`)
	if (!ok) console.log(HINT)
	const steps = [...(ok ? [] : ['make the red checks green, or change them in the file']), 'read the file: it knows your commands, not whether they check anything', 'delete a test and run «harness verify»: it has to be red; then put the test back', `commit ${CONFIG_FILE} to the main branch, the rules are read from there`]
	console.log(['next:', ...steps.map((s, i) => `  ${i + 1}. ${s}`)].join('\n'))
	process.exitCode = ok ? 0 : 1
}

const wantsJson = process.argv.includes('--json')
/** what is known already when something goes wrong */
const known = {}
try {
	const { base, 'policy-ref': policyRef, only, approved = [], files, isInit } = readArgs()
	if (isInit) await init(process.cwd())
	else if (files) approve(process.cwd(), base, files)
	else {
		known.scope = only ?? 'full'
		const verdict = await verify({ root: process.cwd(), base, policyRef, only, isAccepted: (p) => approved.includes(p.file) })
		if (verdict.error) console.error(`harness: ${verdict.error}`)
		console.log(wantsJson ? JSON.stringify(verdict) : report(verdict))
		process.exitCode = EXIT[verdict.verdict]
	}
} catch (e) {
	// an expected refusal explains itself; anything else is a bug in the harness and needs its trace
	const expected = e.constructor === Error || ['CannotJudge', 'ConfigError', 'SandboxUnavailable'].includes(e.name)
	console.error(`harness: ${expected ? e.message : e.stack}`)
	if (wantsJson) console.log(JSON.stringify(errorOf(e, known)))
	process.exitCode = EXIT.INCONCLUSIVE
}
