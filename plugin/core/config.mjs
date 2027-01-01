/**
 * The project describes itself in harness.config.json. It is data: reading it never runs code from
 * the branch being checked. A mistake in it is an error with the name of the key, not a guess.
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { runGit } from './git.mjs'

export const CONFIG_FILE = 'harness.config.json'

/** the Stop hook is cancelled at 240 s without a verdict, so the checks must end well before */
const MAX_STOP_BUDGET_SEC = 220

export class ConfigError extends Error {
	name = 'ConfigError'
	/** true when the project has no config at all, so it never asked for the harness */
	missing = false
	get reason() {
		return this.missing ? 'CONFIG_MISSING' : 'CONFIG_INVALID'
	}
}

const fail = (message) => {
	throw new ConfigError(`${CONFIG_FILE}: ${message}`)
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v !== ''
const isTextList = (v) => Array.isArray(v) && v.every(isText)
const isPositiveInt = (v) => Number.isInteger(v) && v > 0

export const DEFAULT_TESTS = ['**/*.{test,spec}.*', '**/__tests__/**']

const defaults = () => ({
	tests: [...DEFAULT_TESTS],
	frozen: [],
	rules: [],
	secrets: ['.env', '.env.*'],
	secretsAllowed: ['.env.example', '.env.sample', '.env.template'],
	commands: [],
	tools: [],
	env: [],
	sandbox: 'auto',
	stopBudgetSec: 200,
	maxStopBlocks: 3,
})

function onlyKeys(value, allowed, where = '') {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) fail(`${where}unknown key "${key}", expected one of: ${allowed.join(', ')}`)
	}
}

function parseCheck(check, i, all) {
	const at = `checks[${i}]`
	if (!isObject(check)) fail(`${at} must be an object`)
	onlyKeys(check, ['name', 'cmd', 'timeoutSec', 'paths', 'evidence'], `${at}: `)
	if (!isText(check.name)) fail(`${at}.name must be a non-empty string`)
	if (all.findIndex((c) => c?.name === check.name) !== i) fail(`${at}.name "${check.name}" is used twice`)
	if (!isTextList(check.cmd) || check.cmd.length === 0)
		fail(`${at}.cmd must be a list of strings, for example ["node", "--test"]`)
	const parsed = { timeoutSec: 120, ...check }
	if (!isPositiveInt(parsed.timeoutSec)) fail(`${at}.timeoutSec must be a whole number above 0`)
	// an empty list would skip the check for every change
	if (check.paths !== undefined && (!isTextList(check.paths) || check.paths.length === 0))
		fail(`${at}.paths must be a non-empty list of globs; leave it out to run the check always`)
	return check.evidence === undefined ? parsed : { ...parsed, evidence: parseEvidence(check, at) }
}

/** the runner is started by the check itself: behind a script it could not be asked for a report */
function parseEvidence({ cmd, evidence }, at) {
	if (!isObject(evidence)) fail(`${at}.evidence must be an object, for example { "runner": "node-test" }`)
	onlyKeys(evidence, ['runner', 'cases'], `${at}.evidence: `)
	if (evidence.runner !== 'node-test') fail(`${at}.evidence.runner must be "node-test", no other runner is known`)
	if (!/^node(\.exe)?$/.test(basename(cmd[0])) || !cmd.includes('--test')) fail(`${at}.evidence needs a cmd that is node --test itself, not a script that calls it`)
	const { runner, cases = [] } = evidence
	if (!isTextList(cases)) fail(`${at}.evidence.cases must be a list of names of tests`)
	return { runner, cases }
}

function checkRule(rule, at) {
	if (!isObject(rule)) fail(`${at} must be an object`)
	onlyKeys(rule, ['verdict', 'pattern', 'reason'], `${at}: `)
	if (!['ask', 'deny'].includes(rule.verdict)) fail(`${at}.verdict must be "ask" or "deny"`)
	if (!isText(rule.pattern)) fail(`${at}.pattern must be a non-empty regular expression`)
	try {
		new RegExp(rule.pattern)
	} catch (e) {
		fail(`${at}.pattern is not a regular expression: ${e.message}`)
	}
	if (!isText(rule.reason)) fail(`${at}.reason must say why, the agent reads it`)
}

export function parseConfig(text) {
	let raw
	try {
		raw = JSON.parse(text)
	} catch (e) {
		fail(`not valid JSON: ${e.message}`)
	}
	if (!isObject(raw)) fail('must be a JSON object')
	const base = defaults()
	onlyKeys(raw, ['version', 'checks', ...Object.keys(base)])
	if (raw.version !== 1) fail('version must be 1')
	if (!Array.isArray(raw.checks) || raw.checks.length === 0) fail('checks must list at least one check')

	const config = { ...base, ...raw, checks: raw.checks.map(parseCheck) }
	for (const key of ['tests', 'frozen', 'rules', 'secrets', 'secretsAllowed'])
		if (!isTextList(config[key])) fail(`${key} must be a list of globs`)
	if (!isTextList(config.env)) fail('env must be a list of names of variables')
	for (const key of ['commands', 'tools']) {
		if (!Array.isArray(config[key])) fail(`${key} must be a list of rules`)
		config[key].forEach((rule, i) => checkRule(rule, `${key}[${i}]`))
	}
	if (!['auto', 'none'].includes(config.sandbox)) fail('sandbox must be "auto" or "none"')
	if (!isPositiveInt(config.stopBudgetSec) || config.stopBudgetSec > MAX_STOP_BUDGET_SEC)
		fail(`stopBudgetSec must be a whole number from 1 to ${MAX_STOP_BUDGET_SEC}`)
	if (!isPositiveInt(config.maxStopBlocks)) fail('maxStopBlocks must be a whole number above 0')
	return config
}

function git(root, ...args) {
	const r = runGit(root, args)
	if (r.error) fail(`cannot run git: ${r.error.message}`)
	return r
}

/** the file as it is at `ref`, or null when that commit does not have it */
function textAt(root, ref) {
	const commit = git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)
	if (commit.status !== 0) fail(`cannot find the base "${ref}" in this repository`)
	const sha = commit.stdout.trim()
	const listed = git(root, 'ls-tree', '--name-only', sha, '--', CONFIG_FILE)
	if (listed.status !== 0) fail(`cannot read the base "${ref}": ${listed.stderr.trim()}`)
	if (listed.stdout.trim() === '') return null
	const shown = git(root, 'show', `${sha}:./${CONFIG_FILE}`)
	if (shown.status !== 0) fail(`cannot read it from the base "${ref}": ${shown.stderr.trim()}`)
	return shown.stdout
}

/** the rules as they are at `ref`, or null when that commit does not have them */
export function configAt(root, ref) {
	const text = textAt(root, ref)
	return text === null ? null : parseConfig(text)
}

/**
 * The rules at `ref` win over the working copy, so a branch cannot loosen the rules it is judged by.
 * The working copy counts only while the base has no file at all.
 */
export function loadConfig(root, ref) {
	const onBase = ref === undefined ? null : configAt(root, ref)
	if (onBase !== null) return { config: onBase, from: 'base' }
	const path = join(root, CONFIG_FILE)
	if (!existsSync(path)) throw Object.assign(new ConfigError(`${CONFIG_FILE}: not found`), { missing: true })
	return { config: parseConfig(readFileSync(path, 'utf8')), from: 'worktree' }
}
