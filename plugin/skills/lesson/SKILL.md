---
name: lesson
description: Turn a mistake an agent made in this project into a guard, so it does not happen twice. Use when the owner says the agent broke something, claimed "done" wrongly, or repeated an old mistake.
---

# A mistake becomes a guard

1. Say in one sentence what went wrong, with evidence: a commit, a log line, a failing case.
2. Name what was missing: a fact nobody could see from the code, a check, or a stop.
3. Reproduce it first. Write the test and see it red. No red, no guard.
4. Pick the weakest place that holds:
   - a rule of the product → a test next to the other tests of the project
   - a pattern in code → a rule of the project's linter
   - a file that must not change once it is in use → `frozen` in `harness.config.json`
   - a file the agent is judged by → `rules` in `harness.config.json`
   - an action that must not happen → `commands` or `tools` in `harness.config.json`: `ask` when a person may agree, `deny` when never. Try the pattern on one command it stops and on a similar one it lets through.
   - only a wish, nothing to check → one line in `CLAUDE.md`, and remove one that no longer helps
5. See the test from step 3 green and run `harness verify`.
6. Write down the date, the mistake, what changed, before and after, where the project keeps such notes.

A change of `harness.config.json` starts to work after it is merged, because the rules come from the base branch. Say so.

Do not commit: the owner decides whether the guard stays.
