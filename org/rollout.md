# How to roll the harness out in an organisation

For a tech lead or a platform team. The files in this folder are templates: replace `YOUR-ORG` and `FULL_COMMIT_SHA`.

## Order

1. **One project, locally only.** Make `harness.config.json` with `harness init`, read it, add it to the main branch, and install the plugin for developers who agreed. Watch what it stops for no good reason.
2. **CI that does not block.** Connect the [gate](../.github/workflows/gate.yml), but do not make it mandatory yet. Fix the false alarms.
3. **Mandatory CI.** A red PR is not merged. Only from this step on does the harness guarantee anything.
4. **Settings for everyone.** Deploy [managed-settings.json](managed-settings.json): the plugin is on and a developer cannot switch it off.
5. **The next projects** one at a time, with the same commit of the harness.

## What stops what

| Risk | What holds it | Where to set it |
| --- | --- | --- |
| A test switched off or deleted, frozen files changed | the `integrity` job: code of the PR is not run | gate |
| Red tests, types, lint | the `checks` job | gate |
| The PR changes the rules it is judged by | the config comes from the base branch | gate |
| The PR changes the workflow itself | an organisation rule or code owners | ruleset, [CODEOWNERS](CODEOWNERS.example) |
| A developer switches off the plugin or the hooks | `enabledPlugins`, `allowManagedHooksOnly` | managed settings |
| The agent works without asking | `disableBypassPermissionsMode` | managed settings |
| A command of the agent reads keys in the home folder | `sandbox.filesystem.denyRead` | managed settings |
| A command of the agent leaves the sandbox | `allowUnsandboxedCommands: false`, `failIfUnavailable` | managed settings |
| A plugin from another source | `strictKnownMarketplaces` with a fixed commit | managed settings |

`managed-settings.json` goes to `/Library/Application Support/ClaudeCode/` on macOS, `/etc/claude-code/` on Linux and WSL, `C:\Program Files\ClaudeCode\` on Windows. Claude Code 2.1.295 or later is needed: in an older one a guard that hangs lets the action through.

## A workflow the PR cannot change

A PR can rewrite a workflow that lies in the project itself, for example remove the call to the gate. So there are two options.

| | Organisation rule (better) | Code owners |
| --- | --- | --- |
| How | [required-workflow.yml](required-workflow.yml) lies in a separate repository, and an organisation ruleset has "Require workflows to pass before merging" | a workflow of the project calls the gate, and `/.github/` is protected by CODEOWNERS and branch protection |
| Who can get around it | an administrator of the organisation | a code owner who approves a change of `.github/` without reading it |
| GitHub plan | this rule is described in the Enterprise Cloud documentation; it is not there for Team, so check in your organisation | private repositories: Pro, Team or Enterprise |

Require both jobs, `integrity` and `checks`. Direct pushes to the main branch have to be closed.

GitHub documentation: [available rules](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets), [plans](https://docs.github.com/en/get-started/learning-about-github/githubs-plans).

If the harness repository is private, allow access to its workflows (Settings → Actions → General → Access) and pass a `harness-token` that can only read this repository: the ordinary token of a job sees only its own project.

## When a test really has to go

1. Another person, not the author of the PR, submits an **Approve** review with this on a line of its own: `harness approve path/to/file.test.ts`.
2. They re-run the `integrity` job: a review alone does not start it.
3. The file becomes `LOOK … accepted by a person` and the verdict is green. A new push cancels the approval.

GitHub does not let an author approve their own PR, so an agent working under the developer's name cannot give itself this permission. But if the agent has another person's token, it can.

## Who owns what

| What | Owner |
| --- | --- |
| The harness repository, the commit everyone refers to, managed settings | platform team |
| Ruleset, branch protection, tokens | GitHub administrator |
| `harness.config.json`: checks, frozen files | tech lead of the project, changed through review |
| Approval of deleted tests | a reviewer, not the author of the PR |

## Limits

- **`checks` runs code of the PR** on the same machine, so malicious code can fake the result of this job. It cannot fake `integrity`. Do not pass secrets to the job.
- **A weakened test** (`expect(true)`), changed settings of tools and files that start the checks are only shown by the gate. A reviewer has to read the `LOOK` lines.
- **Changes no check watches:** when every check has `paths` and none of them has changed, the `checks` job ends with 2 and is red. Keep one check without `paths`, see the [guide](../docs/guide.md#which-checks-run).
- **First connection:** while `harness.config.json` is not on the base branch, the PR is judged by its own file. The first line of the report shows it.
- **Merge queue** is not supported: approvals from reviews are not read there.
- **Container:** the [devcontainer](devcontainer/devcontainer.json) loosens seccomp and AppArmor of the container, because bubblewrap does not start otherwise. It has no firewall; an example with one is in the [Claude Code documentation](https://code.claude.com/docs/en/devcontainer).
