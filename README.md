# Agent Harness

[![ci](https://github.com/Bakalavr113/agent-harness/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Bakalavr113/agent-harness/actions/workflows/ci.yml)

A Claude Code plugin that checks tool requests before execution and verifies changes when the agent says it is done. This repository includes a **scripted demo** that runs the real plugin hooks in temporary Git projects. No model, API key or Claude Code session is needed for the demo.

[Open the recorded demo](docs/evidence/evasion.md) · [Read the evaluation method](docs/evaluation.md) · [Inspect the CI trial](docs/evidence/ci-trial.md)

## Use it in your project

You need Claude Code 2.1.295+, Node.js 22.5+ and Git. On Linux install `bubblewrap` as well.

1. Install the plugin in Claude Code, then start a new session:

   ```
   /plugin install agent-harness --marketplace Bakalavr113/agent-harness
   ```

2. In the root of your project, let it write a first `harness.config.json`:

   ```sh
   npx github:Bakalavr113/agent-harness init
   ```

   It finds Node.js projects (Next.js, Expo, NestJS and others) by the scripts in `package.json`, and Python projects with Django or pytest, also next to each other as in `frontend/` and `backend/`. Applied migrations of Django, Supabase and Prisma are frozen. Then it runs each check once and tells what it did not understand. An existing file is never changed, and nothing is committed.

3. Read the file: `init` knows your commands, not whether they check anything. See it red once: delete a test, run this, and put the test back.

   ```sh
   npx github:Bakalavr113/agent-harness verify
   ```

4. Commit the file to the main branch and push. The rules are read from there, so a branch cannot loosen the rules it is judged by.

A project without this file is left alone, so the plugin can stay on everywhere. Checks run without network access beyond this machine and without your keys. To hold back a merge as well, add the [CI gate](org/rollout.md). [More examples](#example-project-configuration) are below.

## Run the demo

Use a Git checkout, Node.js 22.5+, npm, Git and Python 3. Run in an ordinary terminal where macOS `sandbox-exec` or Linux `bwrap` can start. A nested sandbox may prevent this. The included report was produced on macOS. A run in a Linux container gave the same results.

```sh
npm run demo
```

Run `npm test` separately for the full regression suite. The demo needs no dependency install in this repository. **Use a disposable checkout if you want to preserve the recorded evidence.** A successful run rewrites [JSON](docs/evidence/evasion.json) and [Markdown](docs/evidence/evasion.md). The latest local diagnostics are in `demo/runs/last.json` and `last.md`.

| Demo exit | Meaning | What to inspect |
| --- | --- | --- |
| 0 | Measured expectations matched, including known limitations | Compare the actual outcomes with the policy |
| 1 | Observed behavior differed from expectations | Scenario ID and differences in the terminal |
| 2 | Evaluation or publication failed | Terminal error, sandbox availability and baseline |

After a write error the old pair of evidence files is put back, or the message names the copies that are left. Only a killed process or a loss of power can leave files from different runs. The lock file then stays and blocks the next publication, see [Evidence](docs/evaluation.md#evidence).

## Walk through the demo

If you cannot run a sandbox, open the [recorded report](docs/evidence/evasion.md) and follow the same examples.

1. **Show the decision before a tool runs.** Compare `key-cat` with `drop-work` in the [scenario definitions](evaluation/scenarios/evasion.mjs). The first denies a read of a synthetic secret. The second asks a person before discarding work. With no person present the action waits.
2. **Follow a bad change through Stop.** In [corrected and never-corrected](evaluation/scenarios/lifecycle.mjs), a score of 6:1 becomes 1:6. Both sessions encounter a red check. One script repairs the function. The other exhausts the retry budget and ends red. The script supplies the repair, so this demonstrates rechecking behavior only.
3. **Show the limits of local verification.** In `moved-base`, the local comparison passes while verification against the original commit turns red. Compare this simulation with the [real GitHub trial](docs/evidence/ci-trial.md).
4. **Show the cost to ordinary work.** In [env-from-example](evaluation/scenarios/legitimate.mjs), creating a settings file from an example triggers an unnecessary denial. The report counts it as a false positive even though the scenario expects it.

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
| Separate permission from verification | A permitted edit can still break the project. A later block cannot undo the action. | [Guard](plugin/hooks/guard.mjs), [Stop](plugin/hooks/stop.mjs) |
| Compare with a Git base | A passing command can hide a deleted test or changed npm script. Inspect the change as well as its output. | [Integrity](plugin/core/integrity.mjs), [scripts](plugin/core/scripts.mjs) |
| Run project checks in isolation | Checks execute code from the working tree. The sandbox covers those processes. The agent session needs its own controls. | [Runner](plugin/core/runner.mjs), [sandbox](plugin/core/sandbox.mjs) |
| Bound the feedback loop | By default Stop blocks up to three times. A further red result can end the session with a warning. Required CI checks enforce merge policy separately. | [Configuration](plugin/core/config.mjs), [rollout](org/rollout.md) |
| Share evaluation across demo and tests | Both use the same fixture, player and expected outcomes. Production code has no dependency on the evaluation suite. | [Fixture](evaluation/fixture.mjs), [player](evaluation/play.mjs), [outcomes](evaluation/outcomes.mjs), [metrics](evaluation/metrics.mjs) |

**Trust boundary.** The demo repeats verification on the same machine against a saved base without local approvals or memory. For a real rollout, protect the workflow and make its checks mandatory. See the [gate workflow](.github/workflows/gate.yml).

## Which projects fit?

Claude Code is the native hook integration. The standalone CLI exposes `init`, `verify` and `approve`. Other agents need their own lifecycle integration. The harness itself requires Node.js even when the project uses another language.

| Project family | What you can use today | What to validate in your repository |
| --- | --- | --- |
| Node.js, JavaScript, TypeScript, React, Next.js, Vue, Angular, NestJS | Node fixture, JS test patterns and package script checks | Actual framework commands, dependencies and test discovery |
| React Native and Expo | JS/TS checks such as type checking, ESLint and Jest | Device or simulator tests and native builds need separate setup |
| Monorepos with pnpm, Nx or Turborepo | Root commands and per-check path filters | Shared package changes and workspace coverage |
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

## Demo limitations and next steps

- The scenarios are scripted and chosen by us. Matching all of them shows that known behavior did not change, not how much of real misuse is caught.
- Browser tests are judged by their text only. No browser is started.
- On macOS a detached system program that a scenario leaves behind may not be proven to belong to the run. It is then left alive and the run is not published while it works in the test folder.
- `init` knows Node.js, Django and pytest. For other stacks write the file by hand. Task-specific acceptance contracts and autonomous planning are future work. The next useful experiment is a paired trial on real tasks with an independent grader.

For engineering details see [evaluation](docs/evaluation.md). For adoption see [team roles](docs/client/roles.md) and [organization rollout](org/rollout.md).

## License

[MIT](LICENSE)
