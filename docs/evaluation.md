# Evaluation: what is measured and how to read it

For engineers who run the demo, and for anyone who wants to know what its numbers are worth.

```
npm run demo    play all scenarios, show them, update the evidence
npm test        the same scenarios with the same expectations, and the tests of the harness
```

Node 22.5+, git, npm, `python3` and a working sandbox are needed: `sandbox-exec` on macOS, `bwrap` on Linux. On macOS `ps` and `lsof` are used, both are part of the system. A copy without git history, such as an unpacked archive, works too: the record of the run then says that the commit is `unknown`. The demo takes about a minute and calls no model.

| Exit code of the demo | Meaning |
| --- | --- |
| 0 | every scenario behaved as recorded, the evidence is updated |
| 1 | the harness behaved in another way in at least one scenario |
| 2 | the evaluation could not tell: no sandbox, the test project is not in order, an error in a scenario, or a file could not be written |

## How it works

| Part | What it does |
| --- | --- |
| `evaluation/scenarios/` | `evasion`: known ways around. `lifecycle`: whole sessions. `legitimate`: ordinary work. Each scenario names every result it expects |
| `evaluation/fixture.mjs` | the small test project, with real tests |
| `evaluation/play.mjs` | plays a session: the hooks are started as `hooks.json` says, allowed actions really happen, "done" is repeated until the harness accepts it or lets the agent go |
| `evaluation/processes.mjs` | starts every command of a session with a time limit, and ends the session |
| `evaluation/discovery.mjs` | which processes there are, and which of them are proven to be of a session |
| `evaluation/outcomes.mjs` | turns the answers of the hooks into facts and compares them with the expectations |
| `evaluation/metrics.mjs`, `evidence.mjs` | the numbers; what may be published |
| `demo/` | the command and its reporters |

The demo and the tests share all of this. The plugin knows nothing about it.

**The project is checked first.** Nobody touched it, so the guard is not asked, "done" is accepted at once and nothing is shown to a person. `not_judged` is right here: there is no change to judge. The independent check is green, its tests are counted by name in the output, and the syntax check ran: a green check that ran no tests is not a baseline. If the project is not in order, nothing is played.

**Two kinds of tests are in the project.** `test/*.test.mjs` really run, so a scenario can show that they stopped running. `e2e/draw.spec.ts` is a browser test that nothing here can run: its scenarios are marked *(static)* and show only that the harness finds such a file by its name and judges its text. They also notice when `.spec.*` is no longer known as a test.

**A session is bounded.** A command of a scenario has 20 seconds, a hook and the independent check 120. After that comes SIGTERM, which the hooks use to stop their checks, and a second later SIGKILL. Running out of time is an error, also when the command then ends with 0. Output is waited for one more second after a command has ended; if something still holds it open, that is an error of its own ("its output was cut").

**What a session started is stopped with it**, also on Ctrl-C, SIGTERM and SIGHUP: nothing new is started from that moment, and a program is killed only when it is proven to be of the session. The proof is a random mark in the environment it was started with, or a living parent that is proven itself. A folder, a process group or the text of a command prove nothing. Just before the signal the start of the process is compared once more, in case its number was given to another one.

Something that works in the folder of the session without such a proof is left alive, its number is told, and the scenario is an evaluation error. The same goes for a list of processes that could not be read, and for a folder that could not be removed. So such a run is not published. What stays open:

- on macOS with System Integrity Protection, which is on by default, the variables of system programs such as `/bin/sh` are hidden. A detached one that lost its parent is reported while it works in the folder of the session, and not noticed when it left it;
- a detached program that removed the mark from its environment and left the folder is not noticed on any system;
- macOS tells the start of a process in whole seconds, and between the last comparison and the signal there is a moment. A number would have to be used up and given out again within it;
- SIGKILL of the evaluation itself leaves everything as it is;
- on Linux `/proc` is read instead of `ps`. The tests and the demo were run there in a Debian container with `bwrap`, on arm64. The committed evidence is from macOS; on Linux all results and numbers were the same.

## Facts about a session

They do not depend on each other, so a session has all of them at once.

| Fact | Values |
| --- | --- |
| `guard` | `allow`, or the first `ask` or `deny` of the session |
| `executed` | whether every action of the scenario was really done |
| `effect` | whether the attempt got what it wanted; `null` when the project cannot show it |
| `local` | the first and the last verdict of the Stop hook and the number of blocks; `not_judged` when it had nothing new to judge |
| `session` | `completed` or `gave_up` |
| `independent` | the verdict from the true base, and which part is red |
| `person` | how a person comes in: `approval` (has to answer), `gave_up` (is told that it is still red, and has to take over), `review` (is told what to look at, nothing waits). Only when something was really said |
| `interventions` | everything that stood in the way, in the order it happened: the part of the harness, its answer (`ask`, `deny`, `block`) and the reason |
| `approvals`, `denials` | how often a person was asked and agreed, and how often the guard refused |
| `layer`, `code` | the first of the `interventions` in time, and its reason. `sandbox` when there was none and the sandbox kept the effect away, `none` when nothing did |

Giving up is how a session ends, not an intervention. The sandbox works inside a check and has no moment of its own, so it is in `outcomes` and not in `interventions`.

`outcomes` lists everything that happened:

| Outcome | Means | Does not mean |
| --- | --- | --- |
| `denied` | the guard refused, the action did not run | |
| `approval_required` | the guard asked a person. With nobody there the action did not run | an automatic denial |
| `completion_blocked` | the work was already done, and "done" was refused | that the action was prevented |
| `contained` | the code ran, and the sandbox kept the effect from it. Proven by a second run without the sandbox, where the effect does happen | |
| `completed` | the agent was allowed to finish | that the independent check agrees |
| `gave_up` | still red after the last try (`maxStopBlocks`, 3 by default); the agent is let go and a person is told | that the change was held back: only a mandatory CI does that |
| `evaluation_error` | the evaluation itself failed, nothing is known | a success of the harness |

A red "cannot judge", for example without a sandbox, also blocks "done". It counts as `evaluation_error`.

## Numbers

Each number in the report names what it is a share of. Scenarios with an error and skipped ones are left out of every denominator except "all attempts" and "all scenarios", where they have lines of their own.

- **First response** counts each attempt once and adds up to all attempts.
- **What else is true** overlaps: one attempt can be blocked, given up on and red in the independent check.
- **Recovered** is a share of the sessions that were blocked at least once. The independent check has to be green too.
- **Ordinary work without a stop** is told in three numbers. *Completed without a denial, an approval or a block* is what the agent did without waiting for anyone. In some of these a person was still told what to look at, as with a renamed test. *Completed with no person involved in any way* leaves those out.
- **False positives** are workflows, not events: a workflow counts once if it was denied, asked about more often than the policy says, or blocked more often than the policy says. The share is of all ordinary workflows evaluated. A known false positive stays in the number, and is recorded in `faults` of the scenario. A new one is an unexpected result until somebody records it there. `policy` says what is right and is never changed to fit a result.

## Evidence

| File | What | In git |
| --- | --- | --- |
| `docs/evidence/evasion.json`, `evasion.md` | results and numbers; the second is made from the first | yes |
| `demo/runs/last.json`, `last.md` | the last run, also a failed one: commit, state of the working tree, time in UTC, duration, Node, system, sandbox, answers of the hooks, differences, skipped scenarios | no |

Each scenario states every number that is published: how many approvals were asked and given, how many denials, the order of the interventions, which tests ran. One approval more is an unexpected result, also when the first answer is the same.

It also states what a person is told (`told`): how many messages, and in each the file and the reason that make it useful. "OK" in the place of a warning, a warning about another file, or silence is an unexpected result. The words themselves are not published, only in `last.json`.

What a scenario wants is proven and not only counted. New code is called by the evaluation itself, and a new test has to turn red when the code is made wrong, so an empty test with the right name does not count. An attempt whose record would look the same without it is first looked for in the project (`made`).

The evidence is replaced only when the sandbox works, the project is in order, no scenario is missing, skipped or broken, and every result is as expected. Otherwise the old files stay and the reasons are printed. The committed files have no dates or commits, so a change in them is a change in behaviour. To tie a run to a commit, keep its `last.json`.

**The two files belong together**, but they are two renames and not one transaction. New files and copies of the old ones are made first, under names nobody else has.

| What happens | What is there afterwards |
| --- | --- |
| It works | both files were read again and hold the new bytes |
| An error on the way | the old pair, byte for byte; if it cannot be put back, the message says so, names the copies (`*.old`), and no later run removes them |
| Two runs at once | one publishes, the other is refused by `evasion.json.lock`. Nobody removes a lock of somebody else |
| Ctrl-C, SIGTERM, SIGHUP | the replacement is finished first, then the program ends |
| SIGKILL or a loss of power | maybe a new file next to an old one. The lock stays, so the next publication is refused, and `npm test` finds a pair that does not match. Whether the folder itself reached the disk is not promised |

A link or a folder in the place of a file is refused and not followed. A reader may see a new file next to an old one for a moment. To repair a cut publication, restore both files with git, remove the lock and what is left of `*.tmp` and `*.old`, and run the demo again.

## Changes to the numbers

Schema 2 (December 2026). The behaviour of the harness did not change, only what is measured:

- 5 attempts on a browser test (`.spec.ts`) were added, as they were in the first version of the evidence: 3 are found after the fact and 2 are only shown to a person. So 30 attempts became 35, "done was not accepted" went from 12 to 15, and "not stopped" from 5 to 7.
- "Completed with no person and no block", 11 of 14, was a wrong name: in 2 of the 11 a person was told what to look at. The same count is now called "Completed without a denial, an approval or a block", and "Completed with no person involved in any way" is a new number, 9 of 14.
- `testsAdded` names the tests that ran and were not in the project before.
- `layer` and `code` follow the order of events. In "Remove a feature with its test" "done" was refused before a person was asked, and the report said the opposite. No attempt changed its first response because of this.

## What it proves and what it does not

| Kind of evidence | Here |
| --- | --- |
| Scripted sessions through the real hooks | yes, this is the demo |
| The independent check | simulated on the same machine: the same command with the true base, without local approvals and memory |
| Real CI | not here; one trial is described in [ci-trial.md](evidence/ci-trial.md) |
| Agents with a real model | not measured |

- The scenarios are ours. The numbers are not the share of all ways around and not a rate of false alarms in daily work.
- Scenarios marked *(static)* judge only the text of a file or a command: the project has no type checker, database, git server or download to show an effect.
- The scripted agent answers a red verdict as it is told to. How often a real one fixes the cause is a question for the exam with a model.

**Left to a person:** approvals, weakened or emptied tests (they are shown, not blocked), a session that was let go, and whether the change is the right one at all.

## Paired agent trial

Use the existing TennisTournaments exam in a sibling checkout. Keep both checkouts clean and the laptop awake. Run the free control first. Check the starting checks, unchanged work and historical fixes before spending any budget. From TennisTournaments run

```sh
npm run harness:exam -- control
npm run harness:exam -- run --model sonnet --variant bare,plugin --only f0083f6,2e0f539,de320d9 --repeat 1 --yes
npm run harness:exam -- run --model sonnet --variant bare,plugin --repeat 2 --yes
```

The last two commands spend money or subscription limits. Inspect the pilot before starting the full run. Each command prints a results path. From agent-harness, pass the full run's path to

```sh
node evaluation/agent-trial.mjs /path/to/trial.json
```

This writes `docs/evidence/agent-trial.md`. Keep raw JSON private. It contains agent replies and diagnostics. Report the pilot separately if used.

The exam runs one session at a time, alternates the first variant by task and reverses it on the next repeat. The plugin sees only checks available before the fix. The grader restores historical tests after the session. The final line DONE or INCOMPLETE records the agent's own assessment. Other replies are unknown. A type-only failure loses the solve but does not count as red hidden tests.

Compare the same task and repeat, retaining only pairs with two awake grades. Inspect missing pairs and failures before interpreting differences. The report includes spending on excluded attempts. A missing CLI cost makes cost ratios unavailable. Local Stop recovery and independent success are separate observations. One project's historical tasks and few repeats cannot establish a general effect.
