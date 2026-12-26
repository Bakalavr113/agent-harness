#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util'
import { CannotJudge, DEFAULT_BASE, report, verify } from '../core/verify.mjs'

const USAGE = `usage: harness verify [--base ${DEFAULT_BASE}] [--only integrity|checks] [--json]
exit code: 0 green, 1 red, 2 cannot judge`

function readArgs() {
	try {
		const { values, positionals } = parseArgs({
			allowPositionals: true,
			options: { base: { type: 'string' }, only: { type: 'string' }, json: { type: 'boolean' } },
		})
		if (positionals.join(' ') !== 'verify') throw new Error('the only command is verify')
		if (values.only !== undefined && !['integrity', 'checks'].includes(values.only))
			throw new Error('--only takes integrity or checks')
		return values
	} catch (e) {
		throw new CannotJudge(`${e.message}\n${USAGE}`)
	}
}

const wantsJson = process.argv.includes('--json')
try {
	const { base, only } = readArgs()
	const verdict = await verify({ root: process.cwd(), base, only })
	console.log(wantsJson ? JSON.stringify(verdict) : report(verdict))
	process.exitCode = verdict.ok ? 0 : 1
} catch (e) {
	// an expected refusal explains itself; anything else is a bug in the harness and needs its trace
	const expected = e.constructor === Error || ['CannotJudge', 'ConfigError', 'SandboxUnavailable'].includes(e.name)
	console.error(`harness: ${expected ? e.message : e.stack}`)
	if (wantsJson) console.log(JSON.stringify({ ok: false, error: e.message }))
	process.exitCode = 2
}
