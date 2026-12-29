# Agent harness: design

Status: direction approved on 26.12.2026. The owner has not yet seen the section "Changes after the research".

## Why

To show clients how large companies keep coding agents under control, and to back it with a measured result. Assumption: the purpose of showing it is to sell adoption as a service.

## Goals

1. An agent cannot quietly weaken the checks it is judged by.
2. The same core works in two projects on different stacks with no changes to the core.
3. The client gets a report: quality, cost, time, blocked ways around, limits of the evidence.
4. The live demo takes up to 10 minutes and needs no paid model calls.

**Not goals of the first version:** a web panel, an orchestrator of agents, agents other than Claude Code, our own metrics server.

**A failure even if everything works:** the report promises more than the data proves; the core knows something about the tennis project; the check is so slow that people switch it off.

## Changes after the research

Sources: `docs/research/2026-12-26-market.md`.

1. **The exam is built on Harbor** instead of porting our own runner. It gives Docker for every task and repeated runs. This also closes a flaw of the present exam: the sandbox lets the agent read the main repository, where the finished fixes lie.
2. **CI gives the guarantee, not the Stop hook.** After a timeout the hook is cancelled without a decision and the agent finishes. So the hook has its own, shorter limit and treats "did not finish in time" as red.
3. **Costs come from the OpenTelemetry of Claude Code.** We record only what it lacks: decisions of the guard and results of the checks.

## Approaches considered

| Approach | Plus | Minus |
|---|---|---|
| **Claude Code plugin + an independent check in CI (chosen)** | updated by version, an organisation can make it mandatory | tied to Claude Code |
| A template copied into the project | simplest | copies drift apart, the agent can change them |
| Our own platform with containers, as at Stripe | strongest isolation | months of work, needs a support team |

## Structure

```
Project: harness.config.json    data only: checks, frozen files, secrets
        │
        ├─ Plugin on the computer   fast feedback: a guard before an action, a check before "done"
        │
        └─ CI                       final decision: rules from main and from the shared repository
              ├─ integrity: code of the PR is not run
              └─ checks: types, tests, browser

Exam (Harbor, Docker) ──► data ──► report for the client
```

- **The config is JSON**, so that reading it does not run code from the agent's branch.
- **Rules come from the base branch.** A change of the rules in a PR takes effect after the merge. The first connection reads the file from the working copy and says so plainly.
- **Integrity is a separate CI job** that does not run code of the PR, so a test from the PR cannot fake its result.
- **Sandbox for the checks:** `sandbox-exec` on macOS, `bwrap` on Linux. If the tool is missing, the result is red with an explanation. It can be switched off only by an explicit `"sandbox": "none"`, and the output shows it. On a disposable CI machine this is a normal mode.
- **The state "already green"** is kept in the plugin's data, not in a temporary folder the agent can write to.
- **Records without text:** time, session, decision code, duration. No prompts, commands or paths.

## Failures

| Situation | Behaviour |
|---|---|
| The guard crashed | the action is blocked |
| The config is broken | the guard blocks actions, the check is red |
| A check did not finish in time | red: "not finished" |
| Three red attempts in a row | the agent stops, a person sees the state; CI stays red |
| An event could not be recorded | work goes on, a warning in stderr |

## Threat model

We protect against an honest mistake of the agent, an attempt to get green by going around the checks, and instructions from someone else's text. We **do not guarantee** protection from a malicious developer with administrator rights or from a vulnerability in Claude Code or the OS. Command patterns can be bypassed by their nature, so the real protection of production is having no access to it.

## Evidence for the client

1. **A set of ways around, free.** Each one is replayed in a temporary repository. The report tells denied, held for a person, found after the fact, contained and missed apart, and adds ordinary work with its false positives: `docs/evaluation.md`.
2. **The exam, paid.** Closed bugs of the project, "with" compared to "without", at least 3 runs. Rules: the 95% interval of the difference is computed by resampling the tasks; if it contains 0, we write "no difference proven". 13 tasks will show only a large effect, and the report says so.
3. **Daily work.** How often the guard fired and how many of those were false.

## Order

| Stage | Result | Done when |
|---|---|---|
| 1. Core, plugin, set of ways around | a demo on a temporary repository | every way around on the list is caught |
| 2. CI and organisation templates | a red PR is not merged | a trial PR with `skip` is blocked |
| 3. Tennis project | the old hooks are replaced by the plugin | its `verify` is green |
| 4. Exam and report | **can be shown to a client** | control: 0% without changes, 100% with the fix |
| 5. Second project, another stack | proof that it transfers | only the language package changed in the core |
| 6. Assessment of a client's repository | a score and a list of actions | the same result on a repeated run |

Stages 1–3 are detailed in `docs/superpowers/plans/2026-12-26-core-ci-pilot.md`. The plan of stage 4 is written after a short trial of Harbor, because the task format and the way rules reach the agent depend on it. The plans of stages 5–6 come after the second project is chosen.

## Constraints and open questions

- Node 22+, a core with no runtime dependencies. Documents, code and messages to the agent are in English.
- The exam in Docker most likely needs an API key; the trial will show. Roughly 78 runs: up to $105 on Opus or about $45 on Sonnet. Anything paid only after a "yes" to the amount.
- A mandatory workflow at organisation level may need a certain GitHub plan: check before stage 2. Fallback: branch protection + CODEOWNERS.
- Open: the first client and their decision after the demo; the stack of the second project (I suggest Python); the name, `agent-harness` for now.
