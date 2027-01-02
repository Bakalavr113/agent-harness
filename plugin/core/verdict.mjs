/**
 * The answer of `harness verify`, the same shape for a verdict and for an error. PASSED speaks only
 * about the checks that are configured and the rules of integrity.mjs, never about the whole task.
 * A field that is not known is null; an empty list means that it was looked at and nothing was found.
 */
export const SCHEMA_VERSION = 1
export const EXIT = { PASSED: 0, FAILED: 1, INCONCLUSIVE: 2 }

/** why a check has no result; the first two never started */
export const NOT_STARTED = ['SANDBOX_UNAVAILABLE', 'CHECK_NOT_STARTED']

/**
 * started: the command itself ran. passed + failed + skipped + unfinished = configured, except when
 * only integrity was asked for: then nothing but `configured` is counted.
 */
function summaryOf(configured, results) {
	const count = (status) => results.filter((r) => r.status === status).length
	const [passed, failed, skipped, unfinished] = ['ok', 'fail', 'skipped', 'unfinished'].map(count)
	const started = passed + failed + results.filter((r) => r.status === 'unfinished' && !NOT_STARTED.includes(r.reason)).length
	return { configured, started, passed, failed, skipped, unfinished }
}

/** results of a state that is gone prove nothing; else a failure that was seen stays a failure, whatever else did not finish */
function decide({ scope, problems, results, state }) {
	if (!state.stable) return ['INCONCLUSIVE', 'STATE_CHANGED']
	if (problems.length > 0) return ['FAILED', 'INTEGRITY_VIOLATION']
	if (results.some((r) => r.status === 'fail')) return ['FAILED', 'CHECK_FAILED']
	const open = results.find((r) => r.status === 'unfinished')
	if (open) return ['INCONCLUSIVE', open.reason]
	if (scope !== 'integrity' && results.every((r) => r.status === 'skipped')) return ['INCONCLUSIVE', 'NO_APPLICABLE_CHECKS']
	return ['PASSED', scope === 'integrity' ? 'INTEGRITY_PASSED' : 'CHECKS_PASSED']
}

const answer = (verdict, reason, rest) => ({ schemaVersion: SCHEMA_VERSION, verdict, reason, ok: verdict === 'PASSED', ...rest })

export function verdictOf({ configured, ...seen }) {
	const incomplete = seen.results.filter((r) => r.status === 'unfinished').map((r) => r.name)
	return answer(...decide(seen), { summary: summaryOf(configured, seen.results), incomplete, ...seen })
}

const UNKNOWN = { scope: null, summary: null, incomplete: null, problems: null, look: null, results: null, withheld: null, configFrom: null, sandbox: null, baseSha: null, policySha: null, headSha: null, state: null }

/** nothing was judged; `reason` of an error says why, one without it is a bug in the harness */
export const errorOf = (e, known = {}) => answer('INCONCLUSIVE', e.reason ?? 'INTERNAL_ERROR', { ...UNKNOWN, ...known, error: e.message })
