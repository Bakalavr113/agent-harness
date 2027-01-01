# Agent Harness 0.2 implementation plan

Status — proposed, ready for implementation. Review baseline — f627dcc. Start from current main and check for intervening fixes. This document is the handoff for a coding agent.

## Release goal

A caller can determine which checks ran, which rules applied, what state was observed and whether the evidence supports the verdict. GREEN covers configured checks only. It cannot certify all product requirements.

Keep the CLI usable independently of an orchestrator. Preserve the Claude plugin, public commands, existing JSON fields and exit numbers. Document intentional changes to verdicts. Use the current runtime and dependencies where feasible.

## Working agreement

- Inspect repository instructions, current tests, plugin/core, plugin/hooks, plugin/bin and .github/workflows/gate.yml first. Record starting SHA, Node, OS and sandbox availability.
- Run npm test before changes. Reproduce each target behavior in disposable Git fixtures outside the checkout. Add failing regression tests first, then implement the smallest fix. Keep commits independently reviewable in the order below.
- The prior local review used Node 24 with sandbox disabled on synthetic fixtures because bwrap could not start. Treat this as limited evidence. Keep sandbox defaults intact. Report unavailable integration tests as unverified. Never silently fall back to unsandboxed execution.
- Keep recorded evaluation history intact. Run npm run demo in a disposable checkout with a working sandbox. Explain intentional scenario deltas before updating expectations. Never change a test merely to obtain green.
- Mark a checkbox complete only with a test or explicit evidence. Record remaining limits in the guide. Avoid unrelated formatting, version bumps, publishing and deployment.

## 1. Versioned verdict and failure classification

Touch runner.mjs, verify.mjs, bin/harness.mjs and their tests. Use a shared verdict builder for CLI success and error paths. Keep stdout machine-readable with --json.

- [ ] Add schemaVersion 1, verdict, reason, scope and summary. Preserve ok, results, problems, look, withheld, configFrom and sandbox where available. Preserve error on error responses. Document unavailable values. Include configured, started, passed, failed, skipped and unfinished counts with defined semantics for spawn errors.
- [ ] PASSED maps to 0, FAILED to 1 and INCONCLUSIVE to 2. Only PASSED has ok=true. A failing assertion or integrity violation is FAILED. Missing executable, timeout, unavailable sandbox, bad configuration or unreadable evidence are INCONCLUSIVE. Distinguish spawn ENOENT from a command that actually ran and returned nonzero.
- [ ] Define precedence for mixed outcomes. Unstable candidate invalidates the run. Otherwise retain confirmed failures and list any incomplete checks separately. Never lose individual failures behind the summary.
- [ ] Test full verify, --only checks, --only integrity, malformed config, missing executable, timeout and sandbox unavailable. Parse stdout as one JSON document. Keep the Stop hook protocol separate from CLI exit codes.

## 2. Policy source and candidate consistency

Touch verify.mjs, config.mjs, integrity.mjs, hooks/stop.mjs and CLI options. Review gate.yml and approvals for consistent semantics.

- [ ] Separate the diff base from the trusted policy source. Add --policy-ref. Resolve the explicit policy commit once. Default to the merge base with the project's trusted target branch independently of --base. Use the existing branch discovery rules. Document behavior for local-only repos, missing config and bootstrap. An unavailable explicit policy must yield exit 2. Preserve opt-out for unconfigured plugin projects.
- [ ] Emit baseSha, policySha, headSha, configFrom and state.before/after/stable. HEAD alone cannot identify uncommitted changes. Include staged, unstaged, relevant untracked inputs, file modes and policy identity. Share fingerprint logic with Stop. Exclude harness-owned output. Test generated artifacts and ordinary clean runs.
- [ ] Compare state before verification and after all checks settle. On mismatch return STATE_CHANGED, exit 2 and never cache success. Test with synchronized fixtures instead of timing sleeps. Document that endpoint comparisons cannot prove continuous immutability.
- [ ] Reuse a cached GREEN only if inputs can be accounted for. In particular, changed ignored dependencies must not leave stale success. Prefer rerunning over pretending Git tracks every runtime input. Include an unchanged-input control.
- [ ] Verify both CI jobs use consistent immutable policy and comparison references. Keep approval provenance separate from check success. Test existing approved and unapproved cases. Avoid changing approval scope or weakening CI requirements.
- [ ] Regression cases include a task-local diff base with separate trusted rules, a dirty tree with unchanged HEAD, changes during checks, a changed ignored dependency and unavailable refs.

## 3. Check selection and test evidence

Touch detect.mjs, config.mjs, runner.mjs and verify.mjs. Keep existing manually configured paths supported.

- [ ] For detected workspaces omit generated package-local paths unless dependency coverage is known. Test a web package depending on shared code and a root lockfile change. Preserve existing config files on init. Explain migration for previously generated configs.
- [ ] For full or checks-only verification with all checks filtered out, default to NO_APPLICABLE_CHECKS, exit 2. Document intentional exclusions such as documentation-only changes and their CI impact. Integrity-only must remain usable without running project checks.
- [ ] Introduce an opt-in test evidence contract for one supported runner first. Keep generic commands exit-code based. Select the smallest reliable structured evidence source after validating actual Node runner output on supported versions. Never infer counts from truncated log tails.
- [ ] Distinguish zero executed tests, all skipped, file-level success without a named case, malformed or stale reports and a genuine passing test. Missing required evidence yields exit 2. A failing test stays exit 1. Verify that a file-level pass cannot satisfy a named-case requirement. If the format cannot distinguish cases, document that limit and return inconclusive for that requirement.
- [ ] Keep changed assertions as a review signal. Counts alone cannot establish assertion quality. Avoid claiming semantic verification.

## Follow-up register

| Review items | Disposition |
| --- | --- |
| 1, 3, 14 | Stage 3 covers discovery and selection |
| 2 | Known semantic limit, retain LOOK |
| 4–7 | Stage 2 covers policy, state and cache |
| 8, 13 | Stage 1 covers errors and JSON |
| 9, 10 | Separate Stop lifecycle work for missing storage and retry reset |
| 11 | Whole-green caching exists. Per-check caching and concurrency limits deferred |
| 12 | Keep quoted skip text as a known false positive pending a focused parser fix |

Defer general JUnit/Jest adapters, mutation testing, AST infrastructure, external retry ownership, SDK, MCP, HTTP, SQLite and dashboards. Codex integration for this release is CLI-only. Do not claim native hook parity.

## Completion report

For each stage list changed files, regression test names, before/after verdicts and commands with exit codes. Include one JSON example for each verdict, compatibility changes, Linux/macOS sandbox results or explicit gaps, and remaining risks. Run the full suite after each stage. Report blocked work honestly and continue independent items. No merge or release without separate authorization.
