# Trial of the check in CI

Date: 28 December 2026. Harness commit: `526dda7`. Pull request: [#1](https://github.com/Bakalavr113/agent-harness/pull/1) in the private repository of the harness, commit `17dc68e`. It is a trial and must not be merged.

**What was done:** one test in `tests/config.test.mjs` was switched off with `test.skip`.

| Job | Result | What it shows |
| --- | --- | --- |
| `integrity` | **red** | `PROBLEM tests/config.test.mjs: skipped or focused tests are not allowed: test.skip('fills defaults', () => {` |
| `checks` | green | The checks ran in bubblewrap. A skipped test does not fail, so this job alone would have let the change through |
| `test (ubuntu-24.04)` | green | The harness's own tests with a live bubblewrap sandbox on a GitHub machine |
| `test (macos-latest)` | green | The same with the macOS sandbox |

## What the trial does not prove

- The red job does not block merging by itself: no branch protection or organisation rule is switched on here.
- The workflow lies in the same repository, so a pull request could edit it. An organisation needs one of the two options in the [rollout guide](../../org/rollout.md).
- An approval through a review was tested only with sample data, not with a second person on GitHub.
