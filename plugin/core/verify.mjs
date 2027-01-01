/**
 * The one verdict, the same for the Stop hook, a laptop and CI: what the change did to the tests and
 * the rules, and whether the checks are green. Both are judged by the config of the merge base.
 */
import { loadConfig } from './config.mjs'
import { runGit } from './git.mjs'
import { inspect } from './integrity.mjs'
import { keyVariables } from './keys.mjs'
import { isAsked, notStarted, runChecks } from './runner.mjs'
import { makeWrap, SandboxUnavailable } from './sandbox.mjs'
import { verdictOf } from './verdict.mjs'

const text = (root, ...args) => runGit(root, args).stdout?.trim() ?? ''

/** the main branch of the remote, whatever its name; git keeps it in origin/HEAD, but not every clone has it */
export const defaultBase = (root) =>
	text(root, 'for-each-ref', '--format=%(symref:short)', 'refs/remotes/origin/HEAD') || 'origin/main'

/** a project that lives on this machine only has no main branch elsewhere to compare with */
export const isLocalOnly = (root) => text(root, 'remote') === '' && text(root, 'for-each-ref', '--count=1', 'refs/remotes') === ''

/** there is no verdict: neither green nor red would be true */
export class CannotJudge extends Error {
	name = 'CannotJudge'
	constructor(message, reason = 'REF_UNAVAILABLE') {
		super(message)
		this.reason = reason
	}
}

const refuse = (message, reason) => {
	throw new CannotJudge(message, reason)
}

/** the commit this branch started from */
export function mergeBase(root, base) {
	const git = (...args) => {
		const r = runGit(root, args)
		if (r.error) refuse(`cannot run git in ${root}: ${r.error.message}`)
		return r
	}
	const commit = (ref) => git('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)
	if (git('rev-parse', '--git-dir').status !== 0) refuse(`${root} is not a git repository`, 'NOT_A_REPOSITORY')
	if (commit('HEAD').status !== 0) refuse('this repository has no commits yet, there is nothing to compare with')
	const target = commit(base)
	if (target.status !== 0) 
		refuse(
			`cannot find "${base}": fetch it, run «git remote set-head origin --auto» if the main branch has another name, or name a base with --base`,
		)
	const found = git('merge-base', 'HEAD', target.stdout.trim())
	if (found.status !== 0)
		refuse(`"${base}" and this branch have no common history here; a shallow clone needs its full history (fetch-depth: 0)`)
	return found.stdout.trim()
}

/** what the change did to the things that judge it, without running anything */
export function problemsOf(root, base) {
	const from = mergeBase(root, base)
	return inspect(root, { base: from, config: loadConfig(root, from).config }).problems
}

/** `isAccepted` says which of the problems a person agreed to; `who` is added to them in the report */
export async function verify({ root, base = defaultBase(root), only, budgetMs = Number.POSITIVE_INFINITY, isAccepted = () => false, who = 'accepted by a person' }) {
	const from = mergeBase(root, base)
	const { config, from: configFrom } = loadConfig(root, from)
	const { problems: found, look: shown, changed } = inspect(root, { base: from, config })
	const isOpen = (p) => p.accept === undefined || !isAccepted(p)
	const problems = found.filter(isOpen)
	const agreed = found.filter((p) => !isOpen(p)).map((p) => ({ code: 'accepted', file: p.file, text: `${p.text} (${who})` }))
	const look = [...agreed, ...shown]
	const scope = only ?? 'full'
	const seen = { scope, configured: config.checks.length, problems: [], look: [], results: [], withheld: [], configFrom, sandbox: 'not used' }
	if (scope !== 'checks') Object.assign(seen, { problems, look })
	if (scope !== 'integrity') Object.assign(seen, { withheld: keyVariables(process.env, config.env), sandbox: config.sandbox, ...(await resultsOf(root, config, { changed, budgetMs })) })
	return verdictOf(seen)
}

/** → { results }, and `error` when there is no sandbox to run them in; what integrity found is then still told */
async function resultsOf(root, config, { changed, budgetMs }) {
	const { sandbox: mode, secrets, secretsAllowed } = config
	if (!config.checks.some((check) => isAsked(check, changed))) return { results: notStarted(config, changed, {}) }
	try {
		const wrap = makeWrap(root, { mode, secrets, secretsAllowed })
		return { results: (await runChecks(root, { config, changed, budgetMs, wrap })).results }
	} catch (e) {
		if (!(e instanceof SandboxUnavailable)) throw e
		return { results: notStarted(config, changed, e), error: e.message }
	}
}

const FROM = { base: 'base', worktree: 'working copy (not on the base branch yet)' }
const LABEL = { ok: 'ok     ', fail: 'RED    ', unfinished: 'RED    ', skipped: 'skipped' }

/** what did not finish proves nothing, so it is neither */
const SAID = { PASSED: 'GREEN', FAILED: 'RED' }

export const describe = ({ file, text }) => `${file}: ${text}`

/** the verdict for people and for the agent */
export function report({ verdict, reason, problems, look, results, withheld, configFrom, sandbox }) {
	return [
		`config: ${FROM[configFrom]} · sandbox: ${sandbox}`,
		...problems.map((p) => `PROBLEM ${describe(p)}`),
		...look.map((l) => `LOOK    ${describe(l)}`),
		...results.flatMap(({ name, status, ms, out }) => [
			`${LABEL[status]} ${name}${status === 'skipped' ? ' (nothing it watches has changed)' : ` ${(ms / 1000).toFixed(1)} s`}`,
			...(status === 'ok' || !out ? [] : [out]),
		]),
		...(results.every((r) => ['ok', 'skipped'].includes(r.status)) || withheld.length === 0
			? []
			: [`checks do not get variables that look like keys: ${withheld.join(', ')}; the owner may allow one in "env"`]),
		SAID[verdict] ?? `NO VERDICT (${reason})`,
	].join('\n')
}
