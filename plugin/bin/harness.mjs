#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util'
import { accept } from '../core/approvals.mjs'
import { CannotJudge, defaultBase, describe, problemsOf, report, verify } from '../core/verify.mjs'

const USAGE = `usage: harness verify [--base <branch or commit>] [--only integrity|checks] [--approved <file>]... [--json]
       harness approve [--base <branch or commit>] <file>...
--approved: a person agreed that tests in this file go or a script in it changes; only a workflow the pull request cannot edit may pass it
approve: the same for this machine only, a person has to decide it
exit code: 0 green, 1 red, 2 cannot judge`

function readArgs() {
	try {
		const { values, positionals } = parseArgs({
			allowPositionals: true,
			options: {
				base: { type: 'string' },
				only: { type: 'string' },
				approved: { type: 'string', multiple: true },
				json: { type: 'boolean' },
			},
		})
		const [command, ...files] = positionals
		if (command === 'approve') {
			if (files.length === 0) throw new Error('name the file a person decided about')
			if (values.only !== undefined || values.approved !== undefined) throw new Error('approve takes only --base and files')
			return { ...values, files }
		}
		if (command !== 'verify' || files.length > 0) throw new Error('the only commands are verify and approve')
		if (values.only !== undefined && !['integrity', 'checks'].includes(values.only))
			throw new Error('--only takes integrity or checks')
		return values
	} catch (e) {
		throw new CannotJudge(`${e.message}\n${USAGE}`)
	}
}

function approve(root, base, files) {
	const problems = problemsOf(root, base).filter((p) => p.accept !== undefined)
	const missing = files.find((f) => !problems.some((p) => p.file === f))
	if (missing !== undefined) throw new CannotJudge(`${missing} has no deleted or skipped test and no changed script to accept`)
	const chosen = problems.filter((p) => files.includes(p.file))
	accept(root, chosen)
	console.log(chosen.map((p) => `accepted on this machine: ${describe(p)}`).join('\n'))
}

const wantsJson = process.argv.includes('--json')
try {
	const { base = defaultBase(process.cwd()), only, approved = [], files } = readArgs()
	if (files) approve(process.cwd(), base, files)
	else {
		const verdict = await verify({ root: process.cwd(), base, only, isAccepted: (p) => approved.includes(p.file) })
		console.log(wantsJson ? JSON.stringify(verdict) : report(verdict))
		process.exitCode = verdict.ok ? 0 : 1
	}
} catch (e) {
	// an expected refusal explains itself; anything else is a bug in the harness and needs its trace
	const expected = e.constructor === Error || ['CannotJudge', 'ConfigError', 'SandboxUnavailable'].includes(e.name)
	console.error(`harness: ${expected ? e.message : e.stack}`)
	if (wantsJson) console.log(JSON.stringify({ ok: false, error: e.message }))
	process.exitCode = 2
}
