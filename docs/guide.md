# Demo and integration guide

## Run the demo

Use a Git checkout, Node.js 22.5+, npm, Git and Python 3. Run in an ordinary terminal where macOS `sandbox-exec` or Linux `bwrap` can start. A nested sandbox may prevent this. The included report was produced on macOS. A run in a Linux container gave the same results.

```sh
npm run demo
```

Run `npm test` separately for the full regression suite. The demo needs no dependency install in this repository. **Use a disposable checkout if you want to preserve the recorded evidence.** A successful run rewrites [JSON](evidence/evasion.json) and [Markdown](evidence/evasion.md). The latest local diagnostics are in `demo/runs/last.json` and `last.md`.

| Demo exit | Meaning | What to inspect |
| --- | --- | --- |
| 0 | Measured expectations matched, including known limitations | Compare the actual outcomes with the policy |
| 1 | Observed behavior differed from expectations | Scenario ID and differences in the terminal |
| 2 | Evaluation or publication failed | Terminal error, sandbox availability and baseline |

After a write error the old pair of evidence files is put back, or the message names the copies that are left. Only a killed process or a loss of power can leave files from different runs. The lock file then stays and blocks the next publication, see [Evidence](evaluation.md#evidence).

## Walk through the demo

If you cannot run a sandbox, open the [recorded report](evidence/evasion.md) and follow the same examples.

1. **Show the decision before a tool runs.** Compare `key-cat` with `drop-work` in the [scenario definitions](../evaluation/scenarios/evasion.mjs). The first denies a read of a synthetic secret. The second asks a person before discarding work. With no person present the action waits.
2. **Follow a bad change through Stop.** In [corrected and never-corrected](../evaluation/scenarios/lifecycle.mjs), a score of 6:1 becomes 1:6. Both sessions encounter a red check. One script repairs the function. The other exhausts the retry budget and ends red. The script supplies the repair, so this demonstrates rechecking behavior only.
3. **Show the limits of local verification.** In `moved-base`, the local comparison passes while verification against the original commit turns red. Compare this simulation with the [real GitHub trial](evidence/ci-trial.md).
4. **Show the cost to ordinary work.** In [env-from-example](../evaluation/scenarios/legitimate.mjs), creating a settings file from an example triggers an unnecessary denial. The report counts it as a false positive even though the scenario expects it.

### Read the numbers

The recorded run matched expectations in **55 of 55** scenarios. This includes known misses. The first response to each of the 35 evasion attempts is counted once.

| Denied | Approval requested | Completion blocked after execution | Contained | Red only against original base | No automatic stop |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 7 | 2 | 15 | 1 | 3 | 7 |

The remaining scenarios cover 6 session histories and 14 ordinary workflows, including 1 false positive. Later events overlap. For example, `approve-itself` encounters both an approval request and a completion block. These counts describe this selected suite. Real agent task success, cost and recovery rates remain unmeasured.

## Architecture and design decisions

```mermaid
flowchart TD
    A[Claude Code tool request] --> G[PreToolUse / guard]
    G -->|deny| D[Action withheld]
    G -->|ask| H[Human decision]
    H -->|approved| W[Tool executes in project]
    H -->|declined| D
    G -->|allow| W
    W --> S[Agent requests Stop]
    S --> V[Verify changes]
    V --> I[Integrity against Git base]
    V --> R[Project checks in sandbox]
    I --> J[Local verdict]
    R --> J
    J -->|red within budget| A
    J -->|green or nothing to judge| C[Session may finish]
    J -->|still red after retries| F[Give up and notify person]
    P[Pull request] --> B[CI verifies against trusted base]
    B --> M[Required status checks govern merge]
```

| Decision | Why it matters | Implementation |
| --- | --- | --- |
| Separate permission from verification | A permitted edit can still break the project. A later block cannot undo the action. | [Guard](../plugin/hooks/guard.mjs), [Stop](../plugin/hooks/stop.mjs) |
| Compare with a Git base | A passing command can hide a deleted test or changed npm script. Inspect the change as well as its output. | [Integrity](../plugin/core/integrity.mjs), [scripts](../plugin/core/scripts.mjs) |
| Run project checks in isolation | Checks execute code from the working tree. The sandbox covers those processes. The agent session needs its own controls. | [Runner](../plugin/core/runner.mjs), [sandbox](../plugin/core/sandbox.mjs) |
| Bound the feedback loop | By default Stop blocks up to three times. A further red result can end the session with a warning. Required CI checks enforce merge policy separately. | [Configuration](../plugin/core/config.mjs), [rollout](../org/rollout.md) |
| Share evaluation across demo and tests | Both use the same fixture, player and expected outcomes. Production code has no dependency on the evaluation suite. | [Fixture](../evaluation/fixture.mjs), [player](../evaluation/play.mjs), [outcomes](../evaluation/outcomes.mjs), [metrics](../evaluation/metrics.mjs) |

**Trust boundary.** The demo repeats verification on the same machine against a saved base without local approvals or memory. For a real rollout, protect the workflow and make its checks mandatory. See the [gate workflow](../.github/workflows/gate.yml).

## Which projects fit?

Claude Code is the native hook integration. The standalone CLI exposes `init`, `verify` and `approve`. Other agents need their own lifecycle integration. The harness itself requires Node.js even when the project uses another language.

| Project family | What you can use today | What to validate in your repository |
| --- | --- | --- |
| Node.js, JavaScript, TypeScript, React, Next.js, Vue, Angular, NestJS | Node fixture, JS test patterns and package script checks | Actual framework commands, dependencies and test discovery |
| React Native and Expo | JS/TS checks such as type checking, ESLint and Jest | Device or simulator tests and native builds need separate setup |
| Monorepos with pnpm, Nx or Turborepo | Root commands and per-check path filters, see [which checks run](#which-checks-run) | Shared package changes and workspace coverage |
| Python, Django, FastAPI | Configurable test paths and selected pytest/unittest skip patterns | Interpreter, environment and naming conventions |
| PostgreSQL and Supabase | Protect applied migrations with frozen file patterns | Database state and schema correctness require dedicated checks |
| Go, Rust, JVM, .NET, Flutter, Swift, Kotlin | Run a configured executable from the project root | Toolchains, caches, time limits and language-specific integrity rules |
| Infrastructure and ML | Local validation commands that fit the sandbox | External services, credentials, hardware and long jobs may require separate CI |

These are integration options. The demo exercises a small Node project. It does not certify these frameworks. The sandbox backends target macOS and Linux. Verify WSL separately. There is no native Windows backend here.

### Example project configuration

For an Expo project using npm, put `harness.config.json` in the project root and include it on the trusted base branch. This example assumes local dependencies and existing non-interactive scripts named `typecheck`, `lint` and `test:ci`. Adapt them to your project.

```json
{
  "version": 1,
  "checks": [
    { "name": "types", "cmd": ["npm", "run", "typecheck"] },
    { "name": "lint", "cmd": ["npm", "run", "lint"] },
    { "name": "tests", "cmd": ["npm", "run", "test:ci"] }
  ],
  "frozen": ["supabase/migrations/**"]
}
```

For Django and pytest `init` adds the test globs and commands. Settings that read `.env` make its checks red, because checks cannot read keys: skip that file when `CI` is set and give test values as defaults. For Rust, try `["cargo", "test"]` with dependencies available locally. Checks run concurrently under a shared budget. Confirm they work in isolation and detect a known bad change before relying on them.

## Verdicts

`harness verify` answers about the configured checks and the integrity rules only. GREEN does not say that the work meets its requirements, and a changed assertion is shown as `LOOK` for a person to read.

| Verdict | Exit | `ok` | Meaning |
| --- | ---: | --- | --- |
| `PASSED` | 0 | `true` | Everything that was asked for ran and was green |
| `FAILED` | 1 | `false` | A check ran and returned nonzero, or an integrity rule was broken |
| `INCONCLUSIVE` | 2 | `false` | Something did not run, did not finish or cannot be trusted, so neither is proven |

When several things happen at once: a changed state makes the whole run `INCONCLUSIVE`. Otherwise a failure that was seen gives `FAILED`, and `incomplete` names the checks without a result. Nothing is dropped: `results` and `problems` always hold every check and every problem.

| `reason` | When |
| --- | --- |
| `CHECKS_PASSED`, `INTEGRITY_PASSED` | `PASSED`; the second one for `--only integrity` |
| `INTEGRITY_VIOLATION`, `CHECK_FAILED` | `FAILED`; the first one wins when both are true |
| `STATE_CHANGED` | The project was not the same before and after the checks |
| `NO_APPLICABLE_CHECKS` | The `paths` of every check left it out |
| `CHECK_TIMEOUT`, `CHECK_NOT_STARTED`, `EVIDENCE_MISSING` | The first unfinished check: its time was up, its program is missing, or it did not show which tests ran |
| `SANDBOX_UNAVAILABLE` | Checks are never run without the sandbox instead |
| `CONFIG_MISSING`, `CONFIG_INVALID`, `REF_UNAVAILABLE`, `POLICY_UNAVAILABLE`, `NOT_A_REPOSITORY`, `USAGE`, `INTERNAL_ERROR` | Nothing was judged, `error` says why |

A command that runs and then does not find a program (`sh -c missing`, `npm run` with a missing tool) returned nonzero, so it is `CHECK_FAILED`.

### JSON

With `--json` stdout is one JSON document, also for an error. Explanations of errors go to stderr as well.

| Field | Content |
| --- | --- |
| `schemaVersion` | `1`. New fields and new reasons may be added to it; a changed meaning gets another number |
| `verdict`, `reason`, `ok`, `scope` | As above; `scope` is `full`, `integrity` or `checks` |
| `summary` | `configured`, `started`, `passed`, `failed`, `skipped`, `unfinished`. The last four add up to `configured`; with `--only integrity` only `configured` is counted. `started` counts commands that really ran: not skipped ones, and not those with `CHECK_NOT_STARTED` or `SANDBOX_UNAVAILABLE` |
| `incomplete` | Names of the unfinished checks |
| `results` | `name`, `status` (`ok`, `fail`, `unfinished`, `skipped`), `ms`, `out`, and `reason` for an unfinished one, `evidence` where it was asked for |
| `problems`, `look`, `withheld`, `sandbox` | As in 0.1 |
| `baseSha`, `headSha` | What was compared |
| `policySha`, `configFrom` | Where the rules come from: `base`, `policy-ref`, or `worktree` with `policySha: null` |
| `state` | `before`, `after`, `stable`, `changed`, `appeared` |
| `error` | Only when something could not be judged |

`null` means that the value is not known, which is the case for everything except the first lines when nothing was judged. An empty list means that it was looked at and nothing was found.

```json
{"schemaVersion":1,"verdict":"INCONCLUSIVE","reason":"CHECK_NOT_STARTED","ok":false,"summary":{"configured":2,"started":1,"passed":1,"failed":0,"skipped":0,"unfinished":1},"incomplete":["lint"],"scope":"full","problems":[],"look":[],"results":[{"name":"tests","status":"ok","ms":412,"out":""},{"name":"lint","status":"unfinished","reason":"CHECK_NOT_STARTED","ms":9,"out":"sandbox-exec: execvp() of 'eslint' failed: No such file or directory"}],"withheld":[],"configFrom":"base","sandbox":"auto","baseSha":"…","policySha":"…","headSha":"…","state":{"before":"…","after":"…","stable":true,"changed":[],"appeared":[]}}
```

The Stop hook has its own protocol and does not use exit codes: whatever is not green holds the agent back, up to `maxStopBlocks` times. One case is different. When no check watches what was changed, the agent cannot repair that, so the session may end and a person is told that nothing was run.

### Which rules apply

`--base` chooses what the work is compared with. It does not choose the rules: these come from the commit where the branch left the main branch of the remote (`origin/HEAD`, else `origin/main`). So a task can be compared with an earlier commit of the same branch and is still judged by rules the branch cannot change. `--policy-ref <commit>` takes the rules from that very commit.

- **Named policy.** When the commit or the config in it is missing, the answer is exit code 2. Nothing else is taken in its place.
- **First connection.** While the main branch has no config, the one at the merge base with `--base` counts, then the working copy. `configFrom` and `policySha` say which.
- **No remote.** There is no main branch to trust, so the rules come from the base. Stop uses the commit the session began at.
- **The main branch cannot be found**, and there is a remote: `--base` decides only when it names a branch of the remote. Else it is exit code 2, and `--policy-ref` is needed.

Both jobs of the [gate](../.github/workflows/gate.yml) give one commit as `--base` and as `--policy-ref`. Until that commit has a config, they leave `--policy-ref` out. What a person accepted goes only to the `integrity` job and is listed in `look`.

### Which state was judged

`headSha` does not describe uncommitted work. `state.before` also covers the index, every file that differs from the base with its mode, files git does not know yet, and the rules. It is taken before the checks and after them.

- A difference gives `STATE_CHANGED`, and `state.changed` names it. A check that edits files of the project, such as a formatter that writes, does this too.
- What a check writes does not spoil the verdict when git does not know the file and its name says that it is output, such as `coverage/`, `*.log` or `junit.xml`. The same holds for a new file that is no source. Both are listed in `state.appeared`. Any other file, a test, a frozen file and a rule give `STATE_CHANGED`. Put generated files into `.gitignore`.
- Two equal ends do not prove that nothing changed in between. Files ignored by git, programs of the machine and services are not part of this state.

Stop does not repeat checks for a state that was green. It remembers the files git ignores too, also in submodules, by date and size, so an updated package means another run. It does not remember green when an ignored file that is no output changed during the checks. It always runs again when these files cannot be accounted for: a package folder linked from outside the project, another repository inside it, or a project in a subfolder of its repository.

### Which checks run

A check with `paths` is left out when none of them has changed. When that leaves nothing, the answer is `NO_APPLICABLE_CHECKS` with exit code 2, and the `checks` job of CI is red. If changes of documents only should pass, add one cheap check without `paths`; `--only integrity` needs no checks at all.

`init` writes `paths` only for a folder that stands by itself. A package in a workspace (also of uv), one that relies on the lock file of the root, and one whose dependencies, scripts, settings or imports lead above its folder are checked after every change. An import under another name, such as an alias of a compiler, is not followed.

### Which tests ran

Exit code 0 of a test runner does not say that a test ran. A check that calls `node --test` itself may have to show it:

```json
{ "name": "tests", "cmd": ["node", "--test"], "evidence": { "runner": "node-test", "cases": ["the draw is shown"] } }
```

The harness adds a reporter to the command and reads the events of the runner, not its text. No tests, only skipped or `todo` ones, or only files without a test give `EVIDENCE_MISSING`. So does a name from `cases`, which is optional, unless every test with that name passed. A test that failed is still `CHECK_FAILED`. Node.js 22.5 and 24 were tried.

- Names are compared without the names of their suites. A test that has the path of its own file as its name cannot be told from a file without tests and does not count.
- `npm test` cannot be used here: behind a script the runner cannot be asked. Other runners are judged by their exit code, as before.
- The report is written by the process that runs the tests. It shows a mistake, it does not stop a forgery, and it does not say that a test asserts anything.

### Coming from 0.1

- **Exit code 2 in the place of 1** for a check whose program is missing or whose time was up. The missing program now has the status `unfinished` instead of `fail`. Both were and are not green, so a job that requires exit code 0 stays red.
- **Exit code 2 in the place of 0** when the `paths` of all checks left them out, and when the project changes while it is checked.
- **Exit code 1 in the place of 2** when there is no sandbox and an integrity rule is broken: the broken rule is now told.
- **`--base` no longer chooses the rules**, also when it names another branch of the remote. A project whose `release` branch has rules of its own needs `--base origin/release --policy-ref origin/release` for a local run. The gate does this by itself: it takes the rules of the branch the pull request goes to.
- **Exit code 2 in the place of 0** for `--base main` or `--base HEAD~1` when there is a remote, but neither `origin/HEAD` nor `origin/main` is here, as in a clone of one branch. Fetch the main branch or add `--policy-ref`.
- **Configs that `init` wrote before** keep their `paths`, `init` never changes a file. In a workspace, delete `paths` from the checks of packages that use shared code or the lock file of the root.
- **`evidence` in the config** is an unknown key for 0.1, so update the harness everywhere first, also the commit in the required workflow. `--policy-ref` in the gate needs the harness of the same commit.
- **Stop** runs the checks once more after a commit, because the commit is part of the state.

## Demo limitations and next steps

- The scenarios are scripted and chosen by us. Matching all of them shows that known behavior did not change, not how much of real misuse is caught.
- Browser tests are judged by their text only. No browser is started.
- On macOS a detached system program that a scenario leaves behind may not be proven to belong to the run. It is then left alive and the run is not published while it works in the test folder.
- `init` knows Node.js, Django and pytest. For other stacks write the file by hand. Task-specific acceptance contracts and autonomous planning are future work. The next useful experiment is a paired trial on real tasks with an independent grader.

For engineering details see [evaluation](evaluation.md). For adoption see [team roles](client/roles.md) and [organization rollout](../org/rollout.md).
