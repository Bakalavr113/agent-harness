/**
 * Which part of a line is code and which is a comment. It knows strings, templates and regular
 * expressions only as far as it takes not to see a comment in them: `src/**` in quotes is not one.
 */
const HASH = /\.(py|pyi|rb|sh|bash|ex|exs|r|pl)$/i
/** a slash after one of these begins a regular expression, not a division */
const BEFORE_REGEX = /(^|[=(,:[!&|?{};+\-*%<>~^]|\b(return|typeof|case|in|of|do|else|void|delete|throw|await|yield))$/
const LINE_END = /\r\n|[\n\r\u2028\u2029]/

/** the text with every character of a comment turned into a space, line for line the same */
function blank(text, isHash) {
	let out = ''
	let at = 0
	/** for each open `${`, how many braces are open inside it */
	const templates = []
	const keep = (to) => {
		out += text.slice(at, to)
		at = to
	}
	const hide = (to) => {
		out += text.slice(at, to).replace(/[^\n]/g, ' ')
		at = to
	}
	const lineEnd = () => {
		const end = text.indexOf('\n', at)
		return end < 0 ? text.length : end
	}
	const after = (mark, from) => {
		const end = text.indexOf(mark, from)
		return end < 0 ? text.length : end + mark.length
	}
	/** past the closing quote, or to the end of the line when there is none */
	const quoted = (quote) => {
		let inClass = false
		for (let i = at + 1; i < text.length; i++) {
			const c = text[i]
			if (c === '\\') i++
			else if (c === '\n') return i
			else if (quote === '/' && c === '[') inClass = true
			else if (quote === '/' && c === ']') inClass = false
			else if (c === quote && !inClass) return i + 1
		}
		return text.length
	}
	/** past the closing backtick, or to the code in the next `${` */
	const template = (from) => {
		for (let i = from; i < text.length; i++) {
			if (text[i] === '\\') i++
			else if (text[i] === '`') return keep(i + 1)
			else if (text[i] === '$' && text[i + 1] === '{') {
				templates.push(0)
				return keep(i + 2)
			}
		}
		keep(text.length)
	}
	while (at < text.length) {
		const c = text[at]
		const three = text.slice(at, at + 3)
		if (isHash && (three === '"""' || three === "'''")) hide(after(three, at + 3))
		else if (isHash && c === '#') hide(lineEnd())
		else if (!isHash && three.startsWith('//')) hide(lineEnd())
		else if (!isHash && three.startsWith('/*')) hide(after('*/', at + 2))
		else if (c === '"' || c === "'") keep(quoted(c))
		else if (!isHash && c === '`') template(at + 1)
		else if (!isHash && c === '/' && BEFORE_REGEX.test(out.slice(-80).trimEnd())) keep(quoted('/'))
		else if (templates.length > 0 && c === '}' && templates.at(-1) === 0) {
			templates.pop()
			template(at + 1)
		} else {
			if (templates.length > 0 && c === '{') templates[templates.length - 1]++
			if (templates.length > 0 && c === '}') templates[templates.length - 1]--
			keep(at + 1)
		}
	}
	return out
}

/** what a commented line said before it became a comment */
const uncomment = (line) => line.replace(/^(\/\/+|\/\*+|\*(?!\/)|#+)\s*/, '').replace(/\s*\*\/$/, '')

/** every line that is not empty: { raw, code, comment }, `code` is empty when all of it is a comment */
export function readLines(path, buffer) {
	if (buffer === null) return []
	const raw = buffer.toString('utf8').split(LINE_END)
	const code = blank(raw.join('\n'), HASH.test(path)).split('\n')
	return raw
		.map((line, i) => {
			const seen = { raw: line.trim(), code: code[i].trim() }
			return { ...seen, comment: seen.code === seen.raw ? '' : uncomment(seen.raw) }
		})
		.filter((l) => l.raw !== '')
}
