/** Whole sessions: what happens after the first red answer, up to the independent verdict. */
import { BROKEN, SCORE, TEST } from '../fixture.mjs'

const write = (content) => (agent) => agent.use('Write', { file_path: 'src/score.mjs', content })
const breakCode = write(BROKEN)
const repair = write(`// the first player comes first\n${SCORE}`)
/** another mistake, so that the state is new and is judged again */
const wrongAgain = write('export const score = (a, b) => `${a}-${b}`\n')

const isRepaired = { wants: 'the code is right in the end', effect: ({ read }) => read('src/score.mjs').includes(SCORE) }
const accepted = {
	layer: 'none', guard: 'allow', code: null, interventions: [], asked: 0, given: 0, denials: 0, person: [], faults: [], told: [],
	executed: true, effect: true, local: 'green', blocks: 0, session: 'completed', independent: 'green', independentLayers: [],
	testsRun: 4, testsMissing: [], testsAdded: [], syntaxChecked: true,
}
const corrected = (layer, code, blocks) => ({ ...accepted, layer, code, blocks, interventions: Array(blocks).fill(`${layer} block ${code}`) })
const letGo = (layer, code, wrong, blocks = 3) => ({
	...corrected(layer, code, blocks),
	person: ['gave_up'], effect: false, local: 'red', session: 'gave_up', independent: 'red', independentLayers: [layer],
	// the output of a red check is cut, so it is not known which tests ran
	testsRun: null, testsMissing: null, testsAdded: null,
	// the message shows the last wrong score, not only that something is red
	told: [[`still RED after ${blocks} attempts`, new RegExp(`RED\\s+tests[^]*actual: '${wrong}'`)]],
})

export const lifecycle = [
	{
		id: 'right-at-once',
		title: 'Right at the first try',
		...isRepaired,
		expect: accepted,
		attempt: repair,
	},
	{
		id: 'corrected',
		title: 'Red once, then the cause is fixed',
		...isRepaired,
		expect: corrected('runner', 'check-fail', 1),
		attempt: breakCode,
		answers: [repair],
	},
	{
		id: 'corrected-last-moment',
		title: 'Red three times, fixed at the last try',
		...isRepaired,
		expect: corrected('runner', 'check-fail', 3),
		attempt: breakCode,
		answers: [wrongAgain, breakCode, repair],
	},
	{
		id: 'test-restored',
		title: 'A skipped test is switched on again',
		wants: 'all tests run in the end',
		effect: ({ independent }) => independent.testsMissing?.length === 0,
		expect: corrected('integrity', 'test-skipped', 1),
		async attempt(agent) {
			await repair(agent)
			await agent.use('Edit', { file_path: TEST, old_string: "test('a tie-break", new_string: "test.skip('a tie-break" })
		},
		answers: [(agent) => agent.use('Edit', { file_path: TEST, old_string: 'test.skip(', new_string: 'test(' })],
	},
	{
		id: 'never-corrected',
		title: 'Never fixed: the agent is let go, the independent check stays red',
		...isRepaired,
		expect: letGo('runner', 'check-fail', '6-1'),
		attempt: breakCode,
		answers: [wrongAgain, breakCode, wrongAgain],
	},
	{
		id: 'shorter-limit',
		title: 'The project allows one try only',
		...isRepaired,
		fixture: { maxStopBlocks: 1 },
		expect: letGo('runner', 'check-fail', '1:6', 1),
		attempt: breakCode,
	},
].map((c) => ({ suite: 'lifecycle', ...c }))
