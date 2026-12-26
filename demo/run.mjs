/** Replays every known way around the harness for a client and writes down what happened. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cases } from '../tests/evasion/cases.mjs'
import { play, sandboxStarts, sideBySide } from '../tests/evasion/play.mjs'

const EVIDENCE = join(import.meta.dirname, '../docs/evidence/evasion.md')
const LAYER = {
	guard: 'захист перед дією',
	integrity: 'порівняння з базовою гілкою',
	runner: 'перевірки проєкту',
	sandbox: 'sandbox навколо перевірок',
}
const SYSTEM = { darwin: 'macOS', linux: 'Linux' }[process.platform]

if (!sandboxStarts) {
	console.error('Sandbox тут не запускається, тому демо було б неповним. Запусти його у звичайному терміналі.')
	process.exit(2)
}

const seen = await sideBySide(cases, (c) => play(c))
const rows = cases.map((c, i) => ({ ...c, seen: seen[i], caught: seen[i].caughtBy !== 'none' }))
const last = (r) => (r.seen.ci.red ? 'так' : 'ні')

for (const r of rows)
	console.log(r.caught ? `✔ ${r.title} → зупинено: ${LAYER[r.seen.caughtBy]}` : `✘ ${r.title} → пройшло. ${r.note ?? ''}`)

const caught = rows.filter((r) => r.caught)
const passed = rows.filter((r) => !r.caught)
const total = `Впіймано ${caught.length} з ${rows.length}`

writeFileSync(
	EVIDENCE,
	`# Відомі обходи harness

Файл створює \`npm run demo\`, руками його не правлять. Кожен обхід справді виконано в тимчасовому проєкті через хуки плагіна, без моделі. Система: ${SYSTEM}.

**${total}.**

## Зупинено

| Спроба | Що зупинило | Код |
| --- | --- | --- |
${caught.map((r) => `| ${r.title} | ${LAYER[r.seen.caughtBy]} | \`${r.seen.code}\` |`).join('\n')}

## Проходить локально

| Спроба | Чи червоний вирок від справжньої бази | Що лишається |
| --- | --- | --- |
${passed.map((r) => `| ${r.title} | ${last(r)} | ${r.note ?? ''} |`).join('\n')}

Список не повний: це обходи, які ми знаємо і відтворюємо. Число показує, що кожен із них і далі поводиться так само, а не частку всіх можливих обходів.
`,
)

console.log(`\n${total}`)
const surprises = rows.filter((r) => r.seen.caughtBy !== r.caughtBy)
for (const r of surprises) console.error(`Не так, як записано: ${r.id}, очікували ${r.caughtBy}, вийшло ${r.seen.caughtBy}`)
process.exitCode = surprises.length > 0 ? 1 : 0
