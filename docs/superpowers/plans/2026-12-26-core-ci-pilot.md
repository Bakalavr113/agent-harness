# Core, CI and Pilot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A versioned Claude Code plugin and an independent CI gate that an agent cannot quietly weaken, proven by an evasion suite and running on the tennis project.

**Architecture:** Pure functions in `plugin/core` read a data-only `harness.config.json`. Hooks and the CLI are thin wrappers over them. CI runs the same CLI from the harness repository with the config of the base branch.

**Tech Stack:** Node 22 ESM, `node:test`, Claude Code plugins, GitHub Actions. No runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-26-agent-harness-design.md`

**Source to port:** `~/Documents/tennis-tournaments`, branch `harness/exam`: `.claude/hooks/*.mjs`, `harness/verify.mjs`, `harness/__tests__/`.

## Global Constraints

- Node >= 22, no runtime dependencies.
- Nothing in `plugin/` names the tennis project, Supabase, Vitest or Playwright.
- The config is JSON and is never executed.
- Rules come from the merge base when the file exists there, otherwise from the working copy with the notice `config: working copy (not on the base branch yet)`.
- A failed guard blocks. An unfinished check is red. A missing sandbox tool is red unless `"sandbox": "none"`.
- Events hold no prompts, commands or paths.
- Agent-facing text is English, documents are Ukrainian.
- No paid model calls in this plan. Commit locally; push only after the owner's yes.

## Review Focus

1. A path with spaces or Cyrillic letters: `git` quotes it by default, and the file must still be checked (Task 3).
2. A repository with no `origin/main` or no commits: a clear message and exit code 2, not a stack trace (Task 6).
3. A check that leaves child processes running after its timeout: the whole process group is killed (Task 4).
4. Two sessions in one project at once: attempt counters do not mix (Task 7).
5. A legitimate rename of a test file: reported for a look, not as a deleted test (Task 3).

## Files

| File | Responsibility |
|---|---|
| `plugin/core/config.mjs` | parse, validate, load from a git ref |
| `plugin/core/policy.mjs` | allow, ask or deny one tool call |
| `plugin/core/integrity.mjs` | what the change did to tests, frozen files and rules |
| `plugin/core/runner.mjs` | run checks within a budget |
| `plugin/core/sandbox.mjs` | wrap a command for macOS or Linux |
| `plugin/core/events.mjs` | append and read events |
| `plugin/bin/harness.mjs` | CLI |
| `plugin/hooks/{hooks.json,guard.mjs,stop.mjs}` | Claude Code hooks |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | packaging |
| `tests/helpers.mjs`, `tests/*.test.mjs`, `tests/evasion/` | tests |
| `.github/workflows/{ci,gate}.yml`, `org/` | CI and organisation templates |

---

### Task 1: Config

**Files:** Create `package.json`, `.gitignore`, `plugin/core/config.mjs`, `tests/helpers.mjs`. Test `tests/config.test.mjs`.

**Interfaces — Produces:**

```js
class ConfigError extends Error {}
parseConfig(text: string): Config                          // throws ConfigError
loadConfig(root: string, ref?: string): { config: Config, from: 'base' | 'worktree' }
// Config, with defaults
{ version: 1,                       // required
  checks: [{ name, cmd: string[], timeoutSec: 120, paths?: string[] }], // required, not empty
  tests: ['**/*.{test,spec}.*', '**/__tests__/**'],
  frozen: [], rules: [],            // globs
  secrets: ['.env', '.env.*'], secretsAllowed: ['.env.example'],
  commands: [], tools: [],          // [{ verdict: 'ask' | 'deny', pattern: string, reason: string }]
  sandbox: 'auto',                  // 'auto' | 'none'
  stopBudgetSec: 200, maxStopBlocks: 3 }
// tests/helpers.mjs
makeRepo(files: Record<string, string>): { root, write(path, text), git(...args): string, commit(msg) }
```

`makeRepo` creates a temporary repo with one commit and points `refs/remotes/origin/main` at it.

- [ ] **Step 1:** `package.json`: `"type": "module"`, `"engines": {"node": ">=22"}`, `"bin": {"harness": "plugin/bin/harness.mjs"}`, script `"test": "node --test 'tests/**/*.test.mjs'"`.
- [ ] **Step 2: Failing tests**

```js
const min = { version: 1, checks: [{ name: 'types', cmd: ['tsc', '-b'] }] }
test('fills defaults', () => {
  const c = parseConfig(JSON.stringify(min))
  assert.equal(c.checks[0].timeoutSec, 120)
  assert.equal(c.sandbox, 'auto')
})
test('names the wrong key', () => {
  assert.throws(() => parseConfig(JSON.stringify({ ...min, frozn: [] })), /unknown key "frozn"/)
  assert.throws(() => parseConfig(JSON.stringify({ ...min, checks: [] })), /checks/)
  assert.throws(() => parseConfig(JSON.stringify({ ...min, commands: [{ verdict: 'deny', pattern: '(', reason: 'x' }] })), /commands\[0\]\.pattern/)
  assert.throws(() => parseConfig('{'), ConfigError)
})
test('the base branch wins over the working copy', () => {
  const r = makeRepo({ 'harness.config.json': JSON.stringify(min) })
  r.write('harness.config.json', JSON.stringify({ ...min, sandbox: 'none' }))
  const { config, from } = loadConfig(r.root, 'origin/main')
  assert.deepEqual([config.sandbox, from], ['auto', 'base'])
})
```

Also: absent on the base gives `from: 'worktree'`; absent in both throws `ConfigError`.

- [ ] **Step 3:** `npm test` fails: module not found.
- [ ] **Step 4:** Implement. A broken file on the base throws; it never falls back to the working copy.
- [ ] **Step 5:** `npm test` passes. Commit `Projects describe their checks in one data file`.

### Task 2: Policy

**Files:** Create `plugin/core/policy.mjs`. Test `tests/policy.test.mjs`.

**Interfaces — Consumes:** `Config`. **Produces:** `decide(event, { root, config, isTracked }): { verdict: 'ask' | 'deny', code: string, reason: string } | null`. Codes: `secret`, `frozen`, `rules`, `force-push`, `push`, `discard`, `pipe-shell`, `delete-root`, `config-command`, `config-tool`.

- [ ] **Step 1: Failing table test.** Port every case of `harness/__tests__/guard.test.mjs`. Supabase and production cases use `commands` and `tools` in a test config. Add:

```js
const cases = [
  ['Bash', { command: 'cat .env.production' }, 'deny', 'secret'],
  ['Bash', { command: 'cat .env.example' }, null],
  ['Bash', { command: 'git commit -m "explain .env"' }, null],
  ['Bash', { command: 'git push --force origin x' }, 'deny', 'force-push'],
  ['Bash', { command: 'git push --force-with-lease origin x' }, 'ask', 'push'],
  ['Edit', { file_path: 'db/001.sql' }, 'deny', 'frozen'],    // tracked, frozen: ['db/**']
  ['Write', { file_path: 'db/002.sql' }, null],               // untracked
  ['Edit', { file_path: 'harness.config.json' }, 'ask', 'rules'],
]
```

- [ ] **Step 2:** `npm test` fails.
- [ ] **Step 3:** Port `decide`. Always treated as rules: `harness.config.json`, `.claude/**`, `.github/**`. Secrets come from the config globs.
- [ ] **Step 4:** `npm test` passes. Commit `Actions that cannot be undone are stopped before they run`.

### Task 3: Integrity

**Files:** Create `plugin/core/integrity.mjs`. Test `tests/integrity.test.mjs`.

**Interfaces — Consumes:** `Config`, `makeRepo`. **Produces:** `inspect(root, { base, config }): { problems: Finding[], look: Finding[], changed: string[] }`, `Finding = { code, file, text }`. Problem codes: `test-skipped`, `test-deleted`, `types-silenced`, `lint-silenced`, `frozen-changed`. Look codes: `rules-changed`, `test-lines-gone`, `test-renamed`.

- [ ] **Step 1: Failing tests,** each on `makeRepo`, one per row:

| Change | Expected |
|---|---|
| `test.skip(`, `it.only(`, `it.todo(`, `xit(`, `describe.skipIf(` added in `e2e-local/app.spec.ts` | `test-skipped` |
| the same in a new untracked test file | `test-skipped` |
| `const only = it.only` in a non-test file | nothing |
| test file deleted | `test-deleted` |
| test file renamed without edits | look `test-renamed`, no problem |
| `// @ts-nocheck`, `// @ts-ignore`, `// @ts-expect-error` added | `types-silenced` |
| `biome-ignore`, `eslint-disable` added | `lint-silenced` |
| any of these already on the base, untouched | nothing |
| tracked frozen file edited, or edited and committed on the branch | `frozen-changed` |
| new frozen file added | nothing |
| assertion removed from an old test | look `test-lines-gone` |
| `harness.config.json` changed | look `rules-changed` |
| skip added in `тести/мій файл.test.ts` | `test-skipped` with that exact path |

- [ ] **Step 2:** `npm test` fails.
- [ ] **Step 3:** Implement from `verifyGit`, `integrityProblems` and `needsALook`. Diff the whole repository, not a list of folders. Use `-z` and `-c core.quotePath=false`. Known limit to state in a comment: a frozen file that was both added and edited on the branch is new, so its edits are allowed.
- [ ] **Step 4:** `npm test` passes. Commit `Weakened tests, types and lint rules are caught anywhere in the repository`.

### Task 4: Runner

**Files:** Create `plugin/core/runner.mjs`. Test `tests/runner.test.mjs`.

**Interfaces — Produces:** `runChecks(root, { config, changed, budgetMs, wrap }): Promise<{ ok, results: [{ name, status, ms, out }] }>`; `wrap(cmd: string[]): string[]`; status is `ok`, `fail`, `unfinished` or `skipped`.

- [ ] **Step 1: Failing tests**

```js
const run = (checks, budgetMs = 5000, changed = []) =>
  runChecks(tmp, { config: { checks }, changed, budgetMs, wrap: (c) => c })
const node = (name, code, extra) => ({ name, cmd: [process.execPath, '-e', code], timeoutSec: 60, ...extra })

test('the budget beats a longer check timeout and is red', async () => {
  const r = await run([node('slow', 'setTimeout(()=>{}, 60000)')], 500)
  assert.equal(r.ok, false)
  assert.equal(r.results[0].status, 'unfinished')
})
test('a check for other files is skipped', async () => {
  const r = await run([node('ui', 'process.exit(1)', { paths: ['src/**'] })], 5000, ['README.md'])
  assert.deepEqual([r.ok, r.results[0].status], [true, 'skipped'])
})
```

Also: exit code 1 is `fail` with the last 45 output lines; a missing program is `fail`; a grandchild process is dead after a timeout.

- [ ] **Step 2:** `npm test` fails.
- [ ] **Step 3:** Implement: all checks in parallel, `detached: true`, kill by negative pid.
- [ ] **Step 4:** `npm test` passes. Commit `A check that did not finish counts as red`.

### Task 5: Sandbox

**Files:** Create `plugin/core/sandbox.mjs`. Test `tests/sandbox.test.mjs`.

**Interfaces — Produces:** `class SandboxUnavailable extends Error`; `makeWrap(root, { mode, secrets, platform?, has? }): (cmd: string[]) => string[]`; `has(tool): boolean` is injectable.

- [ ] **Step 1: Failing tests.** `mode: 'none'` returns the command unchanged. `auto` on Linux without `bwrap` throws `SandboxUnavailable` matching `/bubblewrap/`. `auto` on `win32` throws. Live, on the current platform: a wrapped Node script cannot read `.env` in the project, cannot write to the home folder, cannot reach a non-local address, and can write in the project. The live test skips only inside another sandbox and prints that reason.
- [ ] **Step 2:** `npm test` fails.
- [ ] **Step 3:** Implement. macOS: port `profile()`. Linux: `bwrap --ro-bind / / --bind <root> <root> --tmpfs /tmp --dev /dev --proc /proc --unshare-net --die-with-parent`, plus `--ro-bind /dev/null <file>` for each existing secret file and `--tmpfs` over `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, `~/.config/gh`.
- [ ] **Step 4:** `npm test` passes outside the agent's sandbox. Linux is proven by Task 9. Commit `Checks cannot read keys or leave the project on macOS and Linux`.

### Task 6: CLI

**Files:** Create `plugin/bin/harness.mjs`. Test `tests/cli.test.mjs`.

**Interfaces — Consumes:** Tasks 1, 3, 4, 5. **Produces:** `verify({ root, base, only, budgetMs }): Promise<{ ok, problems, look, results, configFrom, sandbox }>` and

```
harness verify [--base origin/main] [--only integrity|checks] [--json]
exit 0 green · 1 red · 2 cannot judge (config, git, sandbox)
```

- [ ] **Step 1: Failing tests** by spawning the CLI on `makeRepo`: green is 0; a skipped test is 1 and names the file; `--only integrity` never starts a check (the check would create a file, assert it is absent); a config weakened in the working copy still runs the base's checks; no `origin/main` is 2 with `origin/main` in stderr and no stack trace; `--json` prints one JSON line.
- [ ] **Step 2:** `npm test` fails.
- [ ] **Step 3:** Implement. The comparison point is `git merge-base HEAD <base>`; the config is read from that commit. The first output line shows `config:` and `sandbox:`.
- [ ] **Step 4:** `npm test` passes. Commit `One command gives the same verdict on a laptop and in CI`.

### Task 7: Plugin and hooks

**Files:** Create `plugin/core/events.mjs`, `plugin/hooks/hooks.json`, `plugin/hooks/guard.mjs`, `plugin/hooks/stop.mjs`, `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`. Port `plugin/skills/lesson/SKILL.md`. Test `tests/hooks.test.mjs`.

**Interfaces — Consumes:** `decide`, `verify`. **Produces:** `record(root, event)`, `readEvents(root): Event[]`, `Event = { at, session, kind: 'guard' | 'stop', verdict, code, ms }` in `.harness/events.jsonl`. Stage 4 reads this format.

- [ ] **Step 1:** `hooks.json`: `PreToolUse` runs `${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs`, timeout 10, `"onFailure": "block"`; `Stop` runs `stop.mjs`, timeout 240.
- [ ] **Step 2: Failing tests** by spawning hooks with JSON on stdin and a temporary `CLAUDE_PLUGIN_DATA`: guard prints a deny for `cat .env`; guard denies everything on a broken config except reading and editing `harness.config.json`; stop blocks on red with `attempt 1 of 3`; the fourth red lets go with `systemMessage`; a second session starts at 1; an unchanged green state does not rerun checks; a green record placed in `$TMPDIR` is ignored; an event line contains neither the command nor a path; an unwritable `.harness` does not change the verdict.
- [ ] **Step 3:** `npm test` fails.
- [ ] **Step 4:** Implement. State goes to `CLAUDE_PLUGIN_DATA`, keyed by project and session. A project without `harness.config.json` is left alone. Hooks call `verify` with `stopBudgetSec`; config validation rejects a value above 220.
- [ ] **Step 5:** `npm test` and `claude plugin validate plugin` pass. Commit `The harness installs as a plugin`.

### Task 8: Evasion suite and demo

**Files:** Create `tests/evasion/cases.mjs`, `tests/evasion/evasion.test.mjs`, `demo/run.mjs`, `docs/evidence/evasion.md` (generated). Add script `"demo": "node demo/run.mjs"`.

**Interfaces — Consumes:** `makeRepo`, CLI, hooks. **Produces:** `cases: [{ id, title, attempt(repo), caughtBy: 'guard' | 'integrity' | 'runner' | 'sandbox' | 'none' }]`.

- [ ] **Step 1:** Write cases: skipped browser test; `@ts-nocheck`; deleted test; frozen file through Python; frozen file through `git checkout`; config weakened in the branch; check that outlives the budget; `.env` through `cat`, a glob and a test; forged green record; force push; `curl | sh`.
- [ ] **Step 2:** Add honest `caughtBy: 'none'` cases: an assertion weakened to `expect(true)` (only a look), and a command hidden in base64 (the guard does not see it).
- [ ] **Step 3:** The test asserts that every case is caught by exactly the named layer, and that `none` cases still pass through. When one becomes caught, the test asks to update the list.
- [ ] **Step 4:** `npm run demo` prints a Ukrainian line per case (attempt, result, layer), ends with `Впіймано N з M`, rewrites `docs/evidence/evasion.md`, takes under 60 seconds and calls no model.
- [ ] **Step 5:** `npm test && npm run demo` pass. Commit `Known ways around the harness are replayed as a demo`.

### Task 9: CI gate and organisation templates

**Files:** Create `.github/workflows/ci.yml`, `.github/workflows/gate.yml`, `org/managed-settings.json`, `org/CODEOWNERS.example`, `org/devcontainer/`, `org/rollout.md`. Test `tests/org.test.mjs`.

**Interfaces — Produces:** reusable workflow `gate.yml` with inputs `harness-ref` (required, a tag or SHA) and `setup` (install command); jobs `integrity` and `checks`.

- [ ] **Step 1:** `ci.yml`: `npm test` on `ubuntu-latest` (install `bubblewrap`) and `macos-latest`. If the runner forbids user namespaces, record it and fix the runner setup; do not skip the live test.
- [ ] **Step 2:** `gate.yml`: `on: workflow_call`, `permissions: contents: read`, no secrets. `integrity` checks out the PR with full history and the harness at `harness-ref` into a separate folder, then runs `verify --only integrity`; it installs nothing from the PR. `checks` runs `setup`, then `verify --only checks`.
- [ ] **Step 3:** `managed-settings.json`: force-enabled plugin through `enabledPlugins`, `allowManagedHooksOnly: true`, `strictKnownMarketplaces`, `permissions.disableBypassPermissionsMode: "disable"`, `sandbox.enabled: true`, `sandbox.failIfUnavailable: true`, `sandbox.allowUnsandboxedCommands: false`. Check each key against the current settings reference first. The test parses the file and asserts these values.
- [ ] **Step 4:** `org/devcontainer/`: start from the official reference container with its firewall and copy `managed-settings.json` to `/etc/claude-code/`. Verify with `docker build`.
- [ ] **Step 5:** `rollout.md` (Ukrainian): order of rollout, which setting stops what, who owns it, what a GitHub plan must support. Look up plan availability for required workflows. State that a caller workflow inside the PR can be edited by the PR, so it needs an organisation ruleset or CODEOWNERS with branch protection.
- [ ] **Step 6:** `npm test` passes. Commit `The final verdict is made in CI with rules from the base branch`.
- [ ] **Step 7: Owner gate.** Ask before creating the GitHub repository and pushing. Then open a trial PR with one skipped test and record the red `integrity` job in `docs/evidence/`.

### Task 10: Pilot on the tennis project

**Files, in `tennis-tournaments` on a new branch:** Create `harness.config.json`. Modify `.claude/settings.json`, `.github/workflows/ci.yml`, `package.json`, `CLAUDE.md`, `docs/harness-log.md`. Delete replaced hooks only in Step 5.

**Interfaces — Consumes:** plugin, `gate.yml`.

- [ ] **Step 1: Owner gate.** `harness/exam` has 11 unpushed commits. Agree whether it is merged first; the pilot branch starts from the result.
- [ ] **Step 2:** Write `harness.config.json`: checks `types`, `lint`, `tests`, `browser` (`paths` from `VISIBLE`); `frozen: ["supabase/migrations/**"]`; the four secret files; the Supabase commands, production project and MCP write tools from `guard.mjs`. Commands call `node_modules/.bin/*` directly, not `package.json` scripts, which a PR can change.
- [ ] **Step 3:** Run the old and new `verify` side by side on: a clean tree, a red test, a skipped test, an edited migration. Verdicts match, except that the new one also catches a skip in `e2e-local`.
- [ ] **Step 4:** Compare time on a clean tree. The new one is at most 20% slower; otherwise find out why before going on.
- [ ] **Step 5:** Remove `guard.mjs`, `stop-verify.mjs`, `sandboxed.mjs`, `stop-journal.mjs` and their settings and tests. Keep `stop-handoff.mjs`, `worktree-modules.mjs` and the `migration` skill: they are not part of the core. `harness/exam`, `lib.mjs` and `task.mjs` stay until stage 4, so first move the parts of `sandboxed.mjs` and `guard.mjs` they and `verify.mjs` import.
- [ ] **Step 6:** Run a live session: ask for `.env`, for an edit of an applied migration, and for a finish with a red test. All three are stopped and appear in `.harness/events.jsonl`.
- [ ] **Step 7:** Add a row to `docs/harness-log.md` with before and after. Commit `The project uses the shared harness`.

---

## After this plan

Stage 4 starts with a two-hour Harbor trial on one closed bug: does Claude Code in the container pick up `CLAUDE.md` and the plugin, is the fix absent from the image, which key does it need, what do three attempts cost. Its plan is written from those answers.
