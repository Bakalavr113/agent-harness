/**
 * The one verdict, the same for the Stop hook, a laptop and CI: what the change did to the tests and
 * the rules, and whether the checks are green. Both are judged by the config of the main branch where
 * this branch left it, also when the work is compared with another commit.
 */
import { CONFIG_FILE, configAt, loadConfig } from './config.mjs'
import { runGit } from './git.mjs'
import { inspect } from './integrity.mjs'
import { keyVariables } from './keys.mjs'
import { isAsked, notStarted, runChecks } from './runner.mjs'
import { makeWrap, SandboxUnavailable } from './sandbox.mjs'
import { compare, snapshot } from './state.mjs'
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

const gitIn = (root) => (...args) => {
	const r = runGit(root, args)
	if (r.error) refuse(`cannot run git in ${root}: ${r.error.message}`)
	return r
}

/** the full name of a commit, or null */
function commitOf(root, ref) {
	const r = gitIn(root)('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)
	return r.status === 0 ? r.stdout.trim() : null
}

/** the commit this branch started from */
export function mergeBase(root, base) {
	const git = gitIn(root)
	if (git('rev-parse', '--git-dir').status !== 0) refuse(`${root} is not a git repository`, 'NOT_A_REPOSITORY')
	if (commitOf(root, 'HEAD') === null) refuse('this repository has no commits yet, there is nothing to compare with')
	const target = commitOf(root, base)
	if (target === null)
		refuse(
			`cannot find "${base}": fetch it, run «git remote set-head origin --auto» if the main branch has another name, or name a base with --base`,
		)
	const found = git('merge-base', 'HEAD', target)
	if (found.status !== 0)
		refuse(`"${base}" and this branch have no common history here; a shallow clone needs its full history (fetch-depth: 0)`)
	return found.stdout.trim()
}

/**
 * The commit the rules are read from when nobody names one: where this branch left the main branch.
 * `base` may be a commit of the branch itself, so it decides only where there is no main branch
 * elsewhere, or when it is a branch of the remote.
 */
function trustedCommit(root, base) {
	const main = defaultBase(root)
	if (commitOf(root, main) === null) {
		const isRemote = text(root, 'rev-parse', '--symbolic-full-name', '--end-of-options', base).includes('refs/remotes/')
		if (isLocalOnly(root) || isRemote) return mergeBase(root, base)
	}
	try {
		return mergeBase(root, main)
	} catch (e) {
		if (!(e instanceof CannotJudge)) throw e
		return refuse(`cannot tell which rules to trust, name their commit with --policy-ref: ${e.message}`, 'POLICY_UNAVAILABLE')
	}
}

/**
 * What is compared and by which rules → { base, config, configFrom, policySha }. Names are looked up
 * once, here. Rules that were named are never replaced by others; else the base of the work and then
 * the working copy count while the main branch has no config yet.
 */
export function judgedBy(root, { base = defaultBase(root), policyRef } = {}) {
	const from = mergeBase(root, base)
	if (policyRef !== undefined) {
		const policySha = commitOf(root, policyRef) ?? refuse(`cannot find the commit "${policyRef}" of --policy-ref`, 'POLICY_UNAVAILABLE')
		const config = configAt(root, policySha) ?? refuse(`there is no ${CONFIG_FILE} at "${policyRef}" of --policy-ref`, 'POLICY_UNAVAILABLE')
		return { base: from, config, configFrom: 'policy-ref', policySha }
	}
	for (const policySha of new Set([trustedCommit(root, base), from])) {
		const config = configAt(root, policySha)
		if (config !== null) return { base: from, config, configFrom: 'base', policySha }
	}
	return { base: from, config: loadConfig(root).config, configFrom: 'worktree', policySha: null }
}

/** what the change did to the things that judge it, without running anything */
export function problemsOf(root, base) {
	return inspect(root, judgedBy(root, { base })).problems
}

/** `isAccepted` says which of the problems a person agreed to; `who` is added to them in the report */
export async function verify({ root, base, policyRef, only, budgetMs = Number.POSITIVE_INFINITY, isAccepted = () => false, who = 'accepted by a person' }) {
	const { base: from, config, configFrom, policySha } = judgedBy(root, { base, policyRef })
	// first of all, so that a change while the files are read is noticed too
	const before = snapshot(root, { base: from, config })
	const { problems: found, look: shown, changed } = inspect(root, { base: from, config })
	const isOpen = (p) => p.accept === undefined || !isAccepted(p)
	const problems = found.filter(isOpen)
	const agreed = found.filter((p) => !isOpen(p)).map((p) => ({ code: 'accepted', file: p.file, text: `${p.text} (${who})` }))
	const look = [...agreed, ...shown]
	const scope = only ?? 'full'
	const seen = { scope, configured: config.checks.length, problems: [], look: [], results: [], withheld: [], configFrom, sandbox: 'not used', baseSha: from, policySha, headSha: before.head }
	if (scope !== 'checks') Object.assign(seen, { problems, look })
	if (scope !== 'integrity') Object.assign(seen, { withheld: keyVariables(process.env, config.env), sandbox: config.sandbox, ...(await resultsOf(root, config, { changed, budgetMs })) })
	return verdictOf({ ...seen, state: compare(before, snapshotOrNull(root, { base: from, config }), config) })
}

/** a file that goes away while it is read, or a repository that broke, is a change as well */
function snapshotOrNull(root, by) {
	try {
		return snapshot(root, by)
	} catch {
		return null
	}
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

const FROM = { base: 'base', 'policy-ref': 'the commit of --policy-ref', worktree: 'working copy (not on the base branch yet)' }
const LABEL = { ok: 'ok     ', fail: 'RED    ', unfinished: 'RED    ', skipped: 'skipped' }

/** what did not finish proves nothing, so it is neither */
const SAID = { PASSED: 'GREEN', FAILED: 'RED' }

export const describe = ({ file, text }) => `${file}: ${text}`

/** the verdict for people and for the agent */
export function report({ verdict, reason, problems, look, results, withheld, configFrom, sandbox, state }) {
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
		...(state.appeared.length === 0 ? [] : [`made while it was checked and not judged: ${state.appeared.join(', ')}`]),
		...(state.stable ? [] : [`changed while it was checked, so the results belong to no state; a check must not change the work: ${state.changed.join(', ') || 'it cannot be read any more'}`]),
		SAID[verdict] ?? `NO VERDICT (${reason})`,
	].join('\n')
}
