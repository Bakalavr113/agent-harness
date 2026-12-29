import assert from 'node:assert/strict'
import test from 'node:test'
import { render } from '../../evaluation/agent-trial.mjs'

test('paired grades, all spending and overlapping exclusions', () => {
	const rows = ['bare','plugin'].flatMap(variant => ['graded','timeout','budget','cli'].map((status,i) => ({
		variant, loaded: variant === 'plugin', model:'test', claudeVersion:'fixture', tennisCommit:'a', pluginCommit:'b',
		simulated:false, commit:'task', repeat:i+1, status, slept:i===2, pass:variant==='bare', claimed:'done',
		falseDone:variant==='plugin', cost:1, ms:1000, blocks:1, denials:0, recovered:true,
	})))
	const trial = {name:'trial',planned:8,rows}
	const text = render(trial)
	assert(text.includes('| bare | 1/1 | 1/1 | 0/1 | 1 | 0 | 1/1 | 1 | 1.00 | 4.00 |'))
	assert(text.includes('| plugin | 4 | 1 | 1 | 1 | 1 |'))
	assert(text.includes('| task | 1/1 | 0/1 |'))
	assert.throws(() => render({...trial, rows:[...rows, rows[0]]}))
	rows[0].simulated = true
	assert.throws(() => render(trial))
})
