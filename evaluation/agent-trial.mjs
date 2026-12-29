import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const variants = ['bare', 'plugin']
const count = (rows, key) => rows.filter(r => r[key]).length
const sum = (rows, key) => rows.reduce((total, r) => total + r[key], 0)
const score = rows => count(rows, 'pass') + '/' + rows.length
const valid = r => r.status === 'graded' && !r.slept && typeof r.pass === 'boolean'

export function render({ name, rows, planned }) {
	if (name !== 'trial' || !rows?.length || rows.some(r => r.simulated !== false))
		throw Error('Expected a real exam trial')
	const first = rows[0]
	const keys = ['model', 'claudeVersion', 'tennisCommit', 'pluginCommit']
	const pairs = new Map()
	for (const r of rows) {
		if (keys.some(k => !r[k] || r[k] !== first[k]) || !variants.includes(r.variant))
			throw Error('Incompatible trial metadata')
		const key = r.commit + '/' + r.repeat
		if (!pairs.has(key)) pairs.set(key, {})
		const pair = pairs.get(key)
		if (pair[r.variant]) throw Error('Duplicate attempt ' + key)
		if (r.status === 'graded' && r.loaded !== (r.variant === 'plugin')) throw Error('Unverified plugin state')
		pair[r.variant] = r
	}
	const matched = [...pairs.values()].filter(p => variants.every(v => p[v] && valid(p[v])))
	const lines = [
		'# Agent trial', '',
		first.model + ' · Claude Code ' + first.claudeVersion,
		'', 'TennisTournaments ' + first.tennisCommit + ' · agent-harness ' + first.pluginCommit,
		'', rows.length + '/' + planned + ' planned attempts recorded. Only pairs with two awake grades count toward success.',
		'', '| Variant | Solved | Claimed done | Hidden tests red / done | Stop blocks | Guard denials | Recovered / blocked runs | Mean seconds | USD/run | USD/solve |',
		'|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
	]
	for (const v of variants) {
		const sample = matched.map(p => p[v])
		const n = sample.length
		const done = sample.filter(r => r.claimed === 'done')
		const all = rows.filter(r => r.variant === v)
		const cost = d => d && all.every(r => Number.isFinite(r.cost)) ? (sum(all,'cost') / d).toFixed(2) : '—'
		lines.push('| ' + [v, score(sample), done.length + '/' + n, count(done,'falseDone') + '/' + done.length,
			sum(sample,'blocks'), sum(sample,'denials'), count(sample,'recovered') + '/' + count(sample,'blocks'),
			n ? Math.round(sum(sample,'ms') / n / 1000) : '—', cost(all.length), cost(count(sample,'pass'))].join(' | ') + ' |')
	}
	lines.push('', 'Costs include all recorded attempts, divided by attempts or paired solves (each repeat counts). Missing costs and zero divisors show —. Time covers the agent session. A solve requires hidden tests and types. DONE is self-reported. Recovery means a green Stop after a block, independent of the hidden grade.',
		'', '| Variant | Attempts | Budget | Timeout | CLI | Sleep | Plugin load | Missing Stop | Hook error | Exam error | Unpaired awake grades |',
		'|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
	for (const v of variants) {
		const all = rows.filter(r => r.variant === v)
		const status = s => all.filter(r => r.status === s).length
		lines.push('| ' + [v, all.length, status('budget'), status('timeout'), status('cli'), count(all,'slept'),
			status('plugin-load'), status('missing-stop'), status('hook-error'), status('exam-error'),
			all.filter(valid).length - matched.length].join(' | ') + ' |')
	}
	lines.push('', 'Sleep is a timer gap over 30 seconds and can overlap other outcomes.',
		'', '| Task | Bare solved | Plugin solved |', '|---|---:|---:|')
	for (const task of new Set(rows.map(r => r.commit))) {
		const group = matched.filter(p => p.bare.commit === task)
		lines.push('| ' + [task, ...variants.map(v => score(group.map(p => p[v])))].join(' | ') + ' |')
	}
	lines.push('', 'One project, few runs, tasks selected from its own history. Small differences may be noise. A recovery alone cannot establish causation.', '')
	return lines.join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	const text = render(JSON.parse(readFileSync(process.argv[2], 'utf8')))
	writeFileSync(new URL('../docs/evidence/agent-trial.md', import.meta.url), text)
}
