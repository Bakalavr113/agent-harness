# Agent Harness

[![ci](https://github.com/Bakalavr113/agent-harness/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Bakalavr113/agent-harness/actions/workflows/ci.yml)

An agent can say “done” after making tests pass by deleting one.

In the scripted demo, the agent deleted a test and Agent Harness blocked it from finishing three times. After the retry limit, the session ended with a warning and the independent check stayed red.

## Try the demo

[Watch the decisions in the recorded run](docs/evidence/evasion.md) or run the real Claude Code hooks in temporary Git projects. No model, API key, Claude Code session or dependency install is needed.

```sh
npm run demo
```

Use a disposable Git checkout with Node.js 22.5+, npm, Python 3 and a working macOS or Linux sandbox. The demo rewrites the recorded evidence. [Walkthrough and troubleshooting](docs/guide.md)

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

A project without this file is left alone, so the plugin can stay on everywhere. Checks run without network access beyond this machine and without your keys. To hold back a merge as well, add the [CI gate](org/rollout.md). [More examples](docs/guide.md#example-project-configuration) are in the guide.

## Learn more

- [How the guard and Stop hook work](docs/guide.md#architecture-and-design-decisions)
- [Verdicts, exit codes and JSON](docs/guide.md#verdicts) · [Coming from 0.1](docs/guide.md#coming-from-01)
- [Supported projects and configuration](docs/guide.md#which-projects-fit)
- [Evaluation method](docs/evaluation.md) · [CI trial](docs/evidence/ci-trial.md) · [Demo limitations](docs/guide.md#demo-limitations-and-next-steps)
- [Team roles](docs/client/roles.md) · [Organization rollout](org/rollout.md)

## License

[MIT](LICENSE)
trial
