/**
 * Which tests ran, for a check that asks for it. Exit code 0 does not say it: `node --test` is green
 * without one test file, and calls a file without tests a test that passed. So its own events are
 * taken, through a reporter that is added to the command, never the text it prints.
 *
 * Known limits: a test is known by its own name, without the names of its suites. The report is
 * written by the process that runs the tests, so it shows a mistake and does not stop a forgery. That
 * a test ran does not say that it asserts anything.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ownFolder } from './events.mjs'

export const RUNNER = 'node-test'

/** in the command itself, so that it does not matter what a sandbox lets it read */
const reporter = (run) => {
	const code = `export default async function* (events) {
	let end = 0
	for await (const { type, data: d } of events) {
		if (type !== 'test:pass' && type !== 'test:fail') continue
		end++
		const isSet = (v) => v !== undefined && v !== false
		yield JSON.stringify({ pass: type === 'test:pass', name: d.name, file: d.file, suite: d.details?.type === 'suite', skip: isSet(d.skip), todo: isSet(d.todo) }) + '\\n'
	}
	yield JSON.stringify({ end, run: '${run}' }) + '\\n'
}`
	return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
}

/** a reporter and the place it writes to are paired by their order, so ours goes first and the rest is filled up */
function withReport([node, ...args], run, file) {
	const given = (option) => args.filter((a) => a === option || a.startsWith(`${option}=`)).length
	const [reporters, places] = ['--test-reporter', '--test-reporter-destination'].map(given)
	return [
		node,
		`--test-reporter=${reporter(run)}`,
		`--test-reporter-destination=${file}`,
		...(reporters === 0 ? ['--test-reporter=spec'] : []),
		...(places === 0 && reporters < 2 ? ['--test-reporter-destination=stdout'] : []),
		...args,
	]
}

/** → what ran, or null when the report is not whole or not of this run */
export function readReport(text, { root, run }) {
	if (!text?.endsWith('\n')) return null
	let lines
	try {
		lines = text.trimEnd().split('\n').map((l) => JSON.parse(l))
	} catch {
		return null
	}
	const last = lines.pop()
	if (last?.run !== run || last.end !== lines.length || !lines.every((l) => typeof l?.pass === 'boolean' && typeof l.name === 'string')) return null
	// the runner gives a file without tests the name of the file; without a file the two look the same
	const isFile = ({ name, file }) => typeof file !== 'string' || resolve(root, name) === file
	const cases = lines.filter((l) => !l.suite && !isFile(l))
	const ran = cases.filter((l) => !l.skip && !l.todo)
	const count = (list, test) => list.filter(test).length
	return {
		tests: { passed: count(ran, (l) => l.pass), failed: count(ran, (l) => !l.pass), skipped: count(cases, (l) => l.skip), todo: count(cases, (l) => l.todo && !l.skip) },
		withoutTests: lines.filter((l) => !l.suite && isFile(l)).map((l) => l.name),
		isPassed: (name) => cases.some((l) => l.name === name) && cases.every((l) => l.name !== name || (ran.includes(l) && l.pass)),
	}
}

/** → { cmd, read, close }: the command that also writes a report, and what the report says */
export function askForReport(root, { cmd, evidence: { cases } }) {
	const run = randomUUID()
	const top = realpathSync(root)
	let file
	try {
		file = join(ownFolder(top), `evidence-${run}.ndjson`)
	} catch {
		return { cmd, read: () => ({ problem: 'there is no report: the folder .harness cannot be written' }), close() {} }
	}
	return {
		cmd: withReport(cmd, run, file),
		/** → { evidence, problem }: `problem` says in words why exit code 0 is not enough */
		read() {
			let text = null
			try {
				text = readFileSync(file, 'utf8')
			} catch {} // not written
			const seen = readReport(text, { root: top, run })
			if (seen === null) return { problem: `there is no report that shows which tests ran${text === null ? '' : ', what was written is not whole'}` }
			const { tests, withoutTests } = seen
			const missing = cases.filter((name) => !seen.isPassed(name))
			const evidence = { runner: RUNNER, tests, missing }
			const others = [tests.skipped > 0 && `${tests.skipped} skipped`, tests.todo > 0 && `${tests.todo} todo`, withoutTests.length > 0 && `files without tests: ${withoutTests.join(', ')}`].filter(Boolean)
			if (tests.passed + tests.failed === 0) return { evidence, problem: ['no test was run', ...others].join('; ') }
			return { evidence, problem: missing.length > 0 ? `not shown to have passed: ${missing.join(', ')}` : undefined }
		},
		close: () => rmSync(file, { force: true }),
	}
}
