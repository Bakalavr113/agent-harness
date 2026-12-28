/**
 * The one verdict, the same for the Stop hook, a laptop and CI: what the change did to the tests and
 * the rules, and whether the checks are green. Both are judged by the config of the merge base.
 */
import { spawnSync } from 'node:child_process'
import { loadConfig } from './config.mjs'
import { inspect } from './integrity.mjs'
import { keyVariables } from './keys.mjs'
import { runChecks } from './runner.mjs'
import { makeWrap } from './sandbox.mjs'

const text = (root, ...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? ''

/** the main branch of the remote, whatever its name; git keeps it in origin/HEAD, but not every clone has it */
export const defaultBase = (root) =>
	text(root, 'for-each-ref', '--format=%(symref:short)', 'refs/remotes/origin/HEAD') || 'origin/main'

/** a project that lives on this machine only has no main branch elsewhere to compare with */
export const isLocalOnly = (root) => text(root, 'remote') === '' && text(root, 'for-each-ref', '--count=1', 'refs/remotes') === ''

/** there is no verdict: neither green nor red would be true */
export class CannotJudge extends Error {
	name = 'CannotJudge'
}

const refuse = (message) => {
	throw new CannotJudge(message)
}

/** the commit this branch started from */
export function mergeBase(root, base) {
	const git = (...args) => {
		const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
		if (r.error) refuse(`cannot run git in ${root}: ${r.error.message}`)
		return r
	}
	const commit = (ref) => git('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)
	if (git('rev-parse', '--git-dir').status !== 0) refuse(`${root} is not a git repository`)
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
	const verdict = { ok: true, problems: [], look: [], results: [], withheld: [], configFrom, sandbox: 'not used' }
	if (only !== 'checks') Object.assign(verdict, { problems, look, ok: problems.length === 0 })
	if (only !== 'integrity') {
		const { sandbox: mode, secrets, secretsAllowed } = config
		const wrap = makeWrap(root, { mode, secrets, secretsAllowed })
		const { ok, results } = await runChecks(root, { config, changed, budgetMs, wrap })
		Object.assign(verdict, { results, withheld: keyVariables(process.env, config.env), sandbox: mode, ok: verdict.ok && ok })
	}
	return verdict
}

const FROM = { base: 'base', worktree: 'working copy (not on the base branch yet)' }
const LABEL = { ok: 'ok     ', fail: 'RED    ', unfinished: 'RED    ', skipped: 'skipped' }

export const describe = ({ file, text }) => `${file}: ${text}`

/** the verdict for people and for the agent */
export function report({ ok, problems, look, results, withheld, configFrom, sandbox }) {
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
		ok ? 'GREEN' : 'RED',
	].join('\n')
}
