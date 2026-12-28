/** Ways to switch a test off, told apart: for good, on a condition, or one that was off already. */
export const NOT_RUN = [
	/\b(it|test|describe|suite|context|bench)(\.\w+)*(\.|\[\s*['"`])(skip|only|todo|fixme|fails|failing|skipIf|runIf)\b/,
	/^\s*\.(skip|only|todo|fixme|fails|failing|skipIf|runIf)\(/,
	/\b(t|ctx|this)\.(skip|todo)\(/,
	/(^|[^\w.])(xit|xtest|xdescribe|xcontext|fdescribe|fcontext)\s*(\(|\.each)/,
	// fit() is also an ordinary name; a test begins with its title
	/(^|[^\w.])fit\s*(\(\s*['"`]|\.each)/,
	// an option of a test: in its call, or on a line of its own
	/\b(it|test|describe|suite)\b[\w.]*\(.*\b(skip|only|todo):\s*(true\b|['"`])/,
	/^[{\s]*(skip|only|todo):\s*true\b/,
	// a condition that is never true
	/\b(if|while)\s*\(\s*(false|0|!1|!true)\s*(\)|&&)|(^|[^\w.])(false|0)\s*&&/,
	/^if\s+(False|0)\s*:/,
	/\bpytest\.(mark\.)?(skip|xfail)|@unittest\.(skip|expectedFailure)|\bself\.skipTest\(/,
]
/** a line that looks like a comment is not code, whatever the file is */
export const isNotRun = (code) => !/^(\*(\s|$)|#)/.test(code) && NOT_RUN.some((p) => p.test(code))

/** the first argument of a call and what follows it */
function argumentsOf(text) {
	let depth = 0
	let quote = ''
	for (let i = 0; i < text.length; i++) {
		const c = text[i]
		if (c === '\\') i++
		else if (quote) quote = c === quote ? '' : quote
		else if (/["'`]/.test(c)) quote = c
		else if (/[([{]/.test(c)) depth++
		else if (/[)\]}]/.test(c) && depth-- === 0) return [text.slice(0, i), '']
		else if (c === ',' && depth === 0) return [text.slice(0, i), text.slice(i + 1).trim()]
	}
	return [text, '']
}
const CONSTANT = /\b(true|false|null|undefined|not|and|or|typeof|void|none)\b/gi
const withoutStrings = (text) => text.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '')
/** it names something that may differ from one run to another */
const isVariable = (condition) => /[a-z_$]/i.test(withoutStrings(condition.replace(/^.*?=>/, '')).replace(CONSTANT, ''))

/** «not in this browser», «only in CI»: the test still runs somewhere */
export function isConditional(code) {
	const named = code.match(/\.(?:skipIf|runIf|skipif|skipUnless)\s*\((.*)$/)
	if (named) return isVariable(argumentsOf(named[1])[0])
	const plain = code.match(/^(?:it|test|describe)[\w.]*\.(?:skip|fixme)\s*\((.*)$/)
	if (!plain) return false
	const [condition, next] = argumentsOf(plain[1])
	return (next === '' || /^["'`]/.test(next)) && /=>|[=!]=|&&|\|\||[<>]|^\s*!/.test(withoutStrings(condition)) && isVariable(condition)
}

const MARK = /\b(skip|todo|fixme|fails|failing|xfail|skipTest|xit|xtest|xdescribe|xcontext)\b/
/** how a line switches a test off; null for «only this one», which switches off all the others */
export const markOf = (code) => (/\bonly\b|\bf(it|describe|context)\b/.test(code) ? null : (code.match(MARK)?.[1] ?? null))
/** the same line as it was while the test ran */
export const running = (code) => code.replace(/\.(skip|todo|fixme|fails|failing)\b/, '').replace(/\bx(it|test|describe|context)\b/, '$1')
