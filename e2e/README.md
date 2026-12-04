# e2e

End-to-end tests that run Specmill's real plugins in real DSH profiles, with local fakes in place of the three outside
services. They need no credentials and no network, and run in CI on every pull request.

```sh
pnpm e2e    # from the repository root: builds the plugins, typechecks and runs these tests (about 3 minutes)
```

## What they cover

| Test | Flow |
| --- | --- |
| `tests/spec-buddy.e2e.ts` | Spec Buddy alone: Slack @mention → draft in the thread → a press by someone other than the requester is ignored → the requester approves → the issue is filed as Spec Buddy's own account with the agent mention on its last line → `Spec filed:` in the thread → the agent's linked pull request is posted in the thread once, a second poll doesn't repeat it, and an unrelated pull request that only mentions the issue is not posted |
| `tests/pipeline.e2e.ts` | Both services: the Slack request becomes Spec Buddy's issue → dsh-superagent accepts it because Spec Buddy is on its allowed list, and acknowledges it on the issue → a worker commits in its ticket worktree, pushes `agent/<ticket name>` and opens a pull request that closes the issue → the Ticket reports the pull request → Spec Buddy posts it in the Slack thread. An issue from someone off the allowed list never becomes a Ticket, and every GitHub write comes from the account that should make it |

They don't cover what only the real services can show: model behaviour, Slack's and GitHub's real APIs and tokens,
the container and VM. [docs/verification.md](../docs/verification.md) covers those.

## How it works

Each test starts the fakes, creates a throwaway `DSH_HOME`, makes profiles from DSH's shipped web template, links the
plugins from `plugins/` into them, writes their configuration, and starts them on free loopback ports.

| Fake | Stands in for | How the services reach it |
| --- | --- | --- |
| `src/fake-model.ts` | DeepSeek | `DEEPSEEK_BASE_URL`: DSH's DeepSeek adapter speaks the Anthropic Messages API, so the fake streams scripted replies. A script picks each reply from the request, telling the roles apart by their tools: Spec Buddy (`src/spec-buddy-script.ts`), and superagent's orchestrator and worker (`src/superagent-script.ts`) |
| `src/fake-slack.ts` | Slack | Spec Buddy's `spec-buddy-slack.apiUrl`: the Web API methods it calls and a Socket Mode websocket, which the test drives to deliver mentions and button presses |
| `src/fake-github.ts` with `bin/gh` | GitHub | `bin/gh` comes first on `PATH` and forwards every `gh` call to the fake. It covers the REST paths both plugins use, the linked-pull GraphQL query, `gh issue create` and `gh pr create`; a mention notifies the mentioned account. The account comes from `GH_CONFIG_DIR` (Spec Buddy) or `FAKE_GH_LOGIN` (the agent's CLI wrapper) |

`src/git-fixture.ts` makes a bare repository as the remote and a clone that superagent's prepare command adds
worktrees from. Pull requests read their head commit from the bare repository, so a pull request exists only if the
worker really pushed its branch.

The fake model is a script, not a model: these tests check Specmill's wiring (configuration, state, delivery, the
accounts each call uses, and what reaches each service), not the quality of a model's answers.

## Debugging

- `SPECMILL_E2E_KEEP=1` keeps the temporary directory, with each profile's log (`<profile>.log`), state and worktrees.
- `SPECMILL_E2E_TMP=<dir>` puts it somewhere other than the system temporary directory.
- `FakeModel.requests` and `FakeGitHub.calls` record every model request and `gh` call.
- The polling intervals set the pace: superagent reads notifications every 60 seconds, and Spec Buddy's pull request
  relay runs every 60 seconds (its minimum), so most of the run time is waiting.

When a plugin starts calling something new on GitHub or Slack, the fake answers `unsupported` and the test fails with
the call in the profile's log; add the path or method to the fake.
