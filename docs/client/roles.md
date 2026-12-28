# Who is responsible for what when an agent writes the code

For managers and tech leads who are deciding whether to adopt the harness.

The harness is a set of rules and checks around the agent. The agent writes the code, but it does not decide that the work is done.

## How the work moves

```
 PERSON          AGENT            HARNESS                      CI
 sets the   →    writes      →    stops a dangerous
 task            the code         action before it runs
                    ↑                   ↓
                    └─── red ──── checks "done"
                      (up to 3 tries)   ↓ green
 reviews    ←───────────────────────────┴──────────→   checks again,
 and merges ←────────────── final verdict ──────────   independently of the agent
```

## Roles

| Role | Responsible for | Does not |
| --- | --- | --- |
| **Product owner** | Sets the task, accepts the result | Check the code line by line |
| **Developer** | Review, merging, permission for risky actions | Rely on the agent saying "everything works" |
| **Agent** | Writes code and tests, fixes what is red | Decide that the work is done |
| **Harness** | Stops known dangerous actions, notices known ways to switch a test off, runs the checks in isolation | Judge whether the idea itself is right |
| **CI** (tried on a trial pull request) | Gives the final verdict by the rules of the base branch | Trust local results |
| **Platform or security team** (next stage) | Owns the rules, access and keys | Approve every small change |

## When a person decides

- Publishing changes and merging branches with `git push`, `git merge` and `gh pr merge`. A project adds other routes, such as MCP, to the rules itself.
- Changing the rules the agent is judged by.
- Deleting a whole project folder or uncommitted changes with known commands.
- Deleting or switching off a test, or changing a script that a check runs: the verdict is red until a person accepts that very change. An approval on a developer's computer works only there; CI does not take it into account.
- The agent has used up its attempts (3 by default) and the checks are still red.
- Old lines have gone from a test, or the settings of tools or the files that start the checks have changed: the harness shows this but does not block it.

## What works today

- **Works:** stopping dangerous actions, the check before "done", isolation of the checks on macOS and Linux.
- **Tried on GitHub once:** the check in CI. A pull request with a switched-off test got a red verdict, see [the trial](../evidence/ci-trial.md). It does not block merging until it is made mandatory.
- **Templates, not tried in an organisation yet:** settings for everyone, a mandatory workflow, a container for developers. How to connect them is described in the [rollout guide](../../org/rollout.md).

The harness does not catch everything. The [evidence](../evidence/evasion.md) lists the known ways around it and says for each one whether it was denied, held for a person, found only after it was done, or missed. It also shows ordinary work and one known false alarm. All of it was played by a script, not by a model: [how to read it](../evaluation.md).
