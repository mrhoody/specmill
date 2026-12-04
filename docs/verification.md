# End-to-end verification

PRs #1 to #4 were tested without real credentials. Since then, [the end-to-end tests](../e2e/README.md) run the whole
flow in CI against local fakes of the model, Slack and GitHub: Slack request → approved spec → issue by Spec Buddy →
dsh-superagent Ticket → worker branch and pull request → link back in Slack, with the allowed-list and account
checks. What they can't show is how the real services behave: the model's own decisions, Slack's and GitHub's real APIs,
tokens and scopes, the container and the VMs. This runbook covers that, for when the keys exist:

| Scenario | From | Needs |
| --- | --- | --- |
| [A. Container on x86 VMs with a full ticket](#a-container-on-x86-vms-with-a-full-ticket) | PR #3 | DeepSeek key, agent GitHub account, test repo, two VMs |
| [B. Clean review inside a ticket](#b-clean-review-inside-a-ticket) | PR #2 | Same as A (run it in the same container) |
| [C. Slack to Ticket through Spec Buddy](#c-slack-to-ticket-through-spec-buddy) | PR #1 | A's accounts, plus a Slack app and Spec Buddy's GitHub machine user |
| [D. Spec Buddy in the container](#d-spec-buddy-in-the-container) | PR #4 | As C, plus a VM from A |
| [E. PR link relayed to the Slack thread](#e-pr-link-relayed-to-the-slack-thread) | PR #4 | As C |

Run them in order: A sets up the accounts that B and C reuse. Each scenario ends with a cleanup.

## Operator inputs checklist

Collect these before you start. None of them goes into the repository or into chat.

- [ ] **DeepSeek API key** (`DEEPSEEK_API_KEY`). The profile's default provider is `deepseek-official` with
      `deepseek-flash`, which reads this variable (`dsh/container/profile.cordis.patch.yml`). Container: exported before
      `run.sh`. Host install: in the environment that starts the services.
- [ ] **Test repository** on github.com (`SUPERAGENT_REPO=owner/name`) the agent can't damage, with at least one test
      the agent can run. Not a real project (`dsh/container/README.md`, What you need).
- [ ] **Agent GitHub account**: a regular user with write access to the test repository; a GitHub App can't be the
      agent (`plugins/dsh-superagent/docs/006-deployment.md`, Accounts). Container: a token in `AGENT_GH_TOKEN`. Host:
      the `gh-agent` wrapper signed in to `~/.config/gh-agent`. See the token note in A.
- [ ] **Your own GitHub login**, added to superagent's allowed list so you can file a test issue directly (A, B).
- [ ] **Two x86_64 VMs**, Debian 12 and Ubuntu 24.04, at least 4 GB memory and 8 GB free disk, an admin user with
      sudo and an SSH key, provider firewall allowing only SSH (`dsh/container/README.md`, Run on a VM).
- [ ] **Slack app with Socket Mode** (C): app-level token `xapp-…`, bot token `xoxb-…`, bot scopes
      `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `channels:history`; a test channel with the bot
      invited; its channel id and your Slack user id. Set in `~/.dsh/profiles/spec-buddy/cordis.patch.yml` under
      `spec-buddy-slack` (`appToken`, `botToken`, `channels`, `allowedUsers`).
- [ ] **Spec Buddy's GitHub machine user** (C): a second regular user (not the agent, not a bot) that can open issues
      in the test repository, signed in with `gh auth login` into its own `GH_CONFIG_DIR`, set as `github.configDir`.
- [ ] Optional: a second Slack user in `allowedUsers`, to check that only the requester can approve (C).
- [ ] Optional: a reviewer model, `clean-reviewer` `model` / `reasoningEffort` in the profile patch (B).

## A. Container on x86 VMs with a full ticket

Verifies PR #3: `bootstrap-vm.sh` on Debian 12 and on x86_64, and a ticket from issue to pull request with real
DeepSeek and GitHub credentials. The bootstrap was tested only on one Ubuntu 24.04 VM. Run A once per VM; B can ride
along on the first one.

### Prerequisites

- DeepSeek key, test repository, agent account, your own login (checklist above).
- **Agent token.** `AGENT_GH_TOKEN` is passed to `gh-agent auth login --with-token` by `dsh/container/entrypoint.sh`
  and removed before DSH starts. It needs read and write on the repository's contents, issues and pull requests.
  dsh-superagent finds requests through the agent account's **notifications** (`006-deployment.md`, Settings). Check
  that your token type can read them before relying on it:
  `GH_TOKEN=<token> gh api 'notifications?per_page=1' --silent && echo ok`. GitHub doesn't serve notifications to
  fine-grained tokens; if the check fails, either use a classic token (scopes `repo`, `notifications`) of a
  dedicated agent account that is a collaborator on the test repository only, or turn on the GitHub Source's
  receive-all switch for new Issues (`observeIssues`) in step 6. Record which one you used.

### Steps

1. Create the VM (x86_64, Debian 12 for the first run, Ubuntu 24.04 for the second). From your machine:
   `ssh <admin>@<vm> 'uname -m; . /etc/os-release; echo "$PRETTY_NAME"; uname -r'`. Expect `x86_64`.
2. Bootstrap, as the admin user on the VM (use `main`, or the branch under test):

   ```sh
   curl -fsSLO https://raw.githubusercontent.com/mrhoody/specmill/main/dsh/container/bootstrap-vm.sh
   sudo REPO_BRANCH=main bash bootstrap-vm.sh 2>&1 | tee bootstrap.log
   ```

   Keep `bootstrap.log`: it holds the Landlock line and the image build.
3. Run it again (`sudo REPO_BRANCH=main bash bootstrap-vm.sh`) to confirm it is idempotent.
4. From your machine, check the hardening:

   ```sh
   ssh -o PubkeyAuthentication=no -o PreferredAuthentications=password <admin>@<vm>   # expect: Permission denied
   ssh root@<vm>                                                                       # expect: Permission denied
   ssh <admin>@<vm> 'sudo sshd -T | grep -E "^(passwordauthentication|permitrootlogin|allowusers) "'
   ssh <admin>@<vm> 'sudo ufw status verbose; systemctl is-active fail2ban; systemctl is-active docker || true'
   ```

   Expect `passwordauthentication no`, `permitrootlogin no`, `allowusers` naming only the admin user and `dsh`; ufw
   active with only SSH (rate-limited) allowed; fail2ban `active`; the root Docker daemon not active.
5. Start the service as `dsh`, with the panel tunnelled:

   ```sh
   ssh -L 3082:127.0.0.1:3082 dsh@<vm>
   export DEEPSEEK_API_KEY=...  AGENT_GH_TOKEN=...  SUPERAGENT_REPO=owner/name
   DETACH=1 ~/specmill/dsh/container/run.sh
   docker logs specmill-superagent 2>&1 | grep -E 'gh-agent signed in as|token='
   ```

   Expect `gh-agent signed in as <agent login>`. Open the `http://127.0.0.1:3082/?token=...` URL on your machine, then
   **Superagent** in the sidebar. Overview shows setup waiting (`repositoryUnset`).
6. Save the settings in the panel (`dsh/container/README.md`, After it starts; `006-deployment.md`, Settings):
   - **Settings → Sources → GitHub:** repository `owner/name`, CLI `/home/agent/.local/bin/gh-agent`. If step A's
     token check failed and you kept that token, switch on receive-all new Issues.
   - **Settings → Eval → On each Source → GitHub → allowed:** your own login.
   - **Settings → Execution → prepare command:**

     ```sh
     git -C /home/agent/src/repo fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
     git -C /home/agent/src/repo worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
     ```

   - **Settings → Prompts → Edit → Delivery requirements:** append
     `plugins/clean-reviewer/prompts/delivery-addition.md` and save (needed for B).
7. Check the service state from the VM:

   ```sh
   docker exec specmill-superagent curl -s -H 'x-orchestrator-request: 1' \
     http://127.0.0.1:3082/orchestrator/api/state | jq '{problem: .setup.problem, health: (.health | map_values(.state))}'
   ```

   Expect `problem: null` and no part in `error`.
8. From your own account, file a small request:

   ```sh
   gh issue create --repo owner/name --title 'Verification: add a helper' \
     --body $'Add a small function with a unit test, then open a PR.\n\n@<agent login> please implement this issue.'
   ```

9. Watch the panel: within a polling interval (one minute by default) **Overview** and **Execution** show a Ticket
   for the issue. Follow it to a PR (`gh pr list --repo owner/name --author <agent login>`).
10. Stop: `docker stop specmill-superagent`. `docker ps -a` shows no container left.

### Pass criteria

Per VM (record OS, `uname -m`, kernel):

- [ ] `bootstrap-vm.sh` completes, twice, and prints `Landlock: enabled`.
- [ ] Password and root SSH logins are refused; ufw allows only SSH; root Docker daemon inactive.
- [ ] The image builds and the container starts as `dsh` with rootless Docker; `gh-agent signed in as <agent login>`.
- [ ] Panel reachable only through the tunnel (`curl -m 5 http://<vm>:3082` from your machine fails).
- [ ] After step 6, `setup.problem` is `null` and no health part is in `error`.
- [ ] The issue becomes a Ticket; the agent acknowledges it on the issue and opens a PR from an `agent/…` branch.
- [ ] The DeepSeek key and the token appear nowhere in the logs:
      `docker logs specmill-superagent 2>&1 | grep -cF -e "$DEEPSEEK_API_KEY" -e "$AGENT_GH_TOKEN"` prints `0`.
- [ ] `docker stop` removes the container and its state.

### Cleanup

```sh
gh pr close <pr> --repo owner/name --delete-branch
gh issue close <issue> --repo owner/name
```

Delete the VMs when both runs pass, or keep one for B to E.

## B. Clean review inside a ticket

Verifies PR #2: a real worker calls `review_changes` before reporting, then records the result in
`orchestrator_report` (`plugins/clean-reviewer/README.md`, `prompts/delivery-addition.md`).

### Prerequisites

- A running container from A with step 6 saved, including the **Delivery requirements** addition. The container's
  image already links clean-reviewer into the `superagent` profile (`dsh/container/Dockerfile`).
- Optional, for a different reviewer model: uncomment `clean-reviewer` in `dsh/container/profile.cordis.patch.yml`
  (or in `~/.dsh/profiles/superagent/cordis.patch.yml` on a host install) and rebuild.

### Steps

1. File an issue whose change is small but gives a reviewer something to check, for example a function with an edge
   case and a test, mentioning the agent as in A step 8.
2. When the Ticket starts, open **Execution → the Ticket → Assignments**, then the worker Session (`worker-<ticketId>`)
   in the DSH Web session list.
3. In the worker Session, find the `review_changes` call after the push. Its result has `reviewed: true`,
   `reviewed_head`, `base_branch` and `pr`, with findings.
4. Compare the head: `gh pr view <pr> --repo owner/name --json headRefOid --jq .headRefOid` must equal
   `reviewed_head` for the round that preceded the report.
5. Find the `orchestrator_report` call that reports the PR ready. It names the reviewed head, the round number and
   what the worker did with each finding.
6. Check the throwaway worktree was removed: `docker exec specmill-superagent sh -c 'ls -d /tmp/clean-review-* 2>/dev/null | wc -l'`
   prints `0` once no review is running.
7. Check nothing was posted: `gh pr view <pr> --repo owner/name --comments` shows no reviewer findings.

### Pass criteria

- [ ] `review_changes` is available in the worker Session and is called after a push, before the PR is reported ready.
- [ ] The review returns `reviewed: true` with structured findings, and `reviewed_head` matches the PR head.
- [ ] The reviewer Session (preset `specmill-reviewer`) shows no worker conversation: its only message is the request,
      the diff and the repository context.
- [ ] The reviewer's shell ran (for example `git diff` or the tests) without a sandbox error, under Landlock.
- [ ] `orchestrator_report` records the head commit, round number and a disposition per finding.
- [ ] At most 3 rounds; no review text on GitHub; no `/tmp/clean-review-*` left behind.
- [ ] If the worker calls it with unpushed work, it gets `reviewed: false` with a reason, pushes, and calls again
      (observe when it happens; don't force it).

### Cleanup

Close the PR and issue as in A. `docker stop specmill-superagent` when done.

## C. Slack to Ticket through Spec Buddy

Verifies PR #1 against `docs/handoffs/spec-buddy.md` §11 "Done when": a Slack thread becomes an approved spec, an
issue authored by Spec Buddy's account, and a superagent Ticket. Spec Buddy isn't in the container yet, so this runs
both services as a host install (root `README.md`, Run). The superagent side can instead be A's container; then skip
step 9's restart check for superagent.

### Prerequisites

- **superagent profile** set up per the root README and `006-deployment.md`: `gh-agent` signed in as the agent, the
  profile patch from `dsh/profiles/superagent/cordis.patch.yml` with `stateDir`, clean-reviewer added, and the
  Settings from A step 6 with host paths (Sources CLI `~/.local/bin/gh-agent` as an absolute path, the prepare command
  against your local clone).
- **Slack app** (`plugins/spec-buddy/README.md`, Operator inputs; `src/providers/slack.ts`):
  - Socket Mode on; an app-level token `xapp-…` (Slack requires the `connections:write` scope on it).
  - Bot scopes `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `channels:history`.
  - Event subscriptions (bot events) `app_mention` and `message.im`; Interactivity on, for the **Approve spec** button.
  - Installed to the workspace for the `xoxb-…` token; the bot invited to the test channel.
- **Spec Buddy's machine user**, signed in to its own config directory:

  ```sh
  mkdir -p ~/.config/gh-spec-buddy
  GH_CONFIG_DIR=~/.config/gh-spec-buddy gh auth login
  GH_CONFIG_DIR=~/.config/gh-spec-buddy gh api user --jq '.login + "\t" + .type'   # expect: <login>	User
  ```

- **`~/.dsh/profiles/spec-buddy/cordis.patch.yml`** from `dsh/profiles/spec-buddy/cordis.patch.yml`, every placeholder
  filled: `stateDir`; `github.repo` (the test repository); `github.agentLogin` (the agent's login);
  `github.configDir` (the directory above, absolute); `repoCheckout` (a read-only local clone of the test repository);
  `spec-buddy-slack` `appToken`, `botToken`, `channels` (channel id), `allowedUsers` (your Slack user id, plus a
  second user for the optional check). Port `3083`.
- **superagent Policy:** **Settings → Eval → On each Source → GitHub → allowed** includes Spec Buddy's login.
- `DEEPSEEK_API_KEY` in the environment that starts the services. If a tmux server was already running without it,
  run `tmux set-environment -g DEEPSEEK_API_KEY "$DEEPSEEK_API_KEY"` first.

### Steps

1. Install and start (from the checkout root, with the pinned `dsh` on `PATH`; root `README.md`, Run):

   ```sh
   export PATH="$PWD/dsh/node_modules/.bin:$PATH"
   pnpm install && pnpm build
   dsh spec-buddy --from-default-profile web --dump-config > /dev/null    # new profile only
   dsh plugin --profile spec-buddy add "link:$PWD/plugins/spec-buddy"
   plugins/dsh-superagent/scripts/dsh-superagent start; echo "exit $?"
   plugins/spec-buddy/scripts/spec-buddy start; echo "exit $?"
   ```

   Both must exit `0`. Exit 3 prints what setup needs; exit 2 prints the failing part.
2. Health: `curl -s http://127.0.0.1:3083/spec-buddy/api/health | jq` shows `github` `Signed in as <spec buddy login>`
   and `providers.slack` `Connected over Socket Mode`.
3. In the test channel, start a thread: `@Spec Buddy <a small change for the test repository>`. In a channel, every
   follow-up in the thread must @mention the bot too; Spec Buddy only reads unmentioned messages in DMs
   (`normalizeSlackEvent` in `src/providers/slack.ts`).
4. Work out the spec in the thread until Spec Buddy posts a draft (with `- [ ]` acceptance criteria) and an
   **Approve spec** button.
5. Optional: have the second allowed user press **Approve spec**. Expect a refusal note and no issue.
6. Press **Approve spec** yourself (or reply `@Spec Buddy hand off`). Expect `Approved by <you>.` and then
   `Spec filed: <issue url>` in the thread.
7. Check the issue:

   ```sh
   gh issue view <n> --repo owner/name --json author,body --jq '.author.login, (.body | split("\n") | last)'
   ```

   Expect Spec Buddy's login, then `@<agent login> please implement this issue.`
8. Within a polling interval, superagent's **Overview** and **Execution** show a Ticket for the issue (header search
   finds it by `#<n>`).
9. Independence (do this with no Ticket mid-turn; `stop` waits up to five minutes for Executors):

   ```sh
   plugins/spec-buddy/scripts/spec-buddy stop
   plugins/dsh-superagent/scripts/dsh-superagent status; echo "exit $?"   # expect 0
   plugins/spec-buddy/scripts/spec-buddy start; echo "exit $?"            # expect 0
   plugins/dsh-superagent/scripts/dsh-superagent restart; echo "exit $?"  # expect 0
   plugins/spec-buddy/scripts/spec-buddy status; echo "exit $?"           # expect 0
   pnpm status; echo "exit $?"                                            # expect 0
   ```

10. Repeat handoff: in the same thread, ask Spec Buddy to file it again. Expect the same issue URL and no second issue
    (`gh issue list --repo owner/name --author <spec buddy login>`).
11. Optional, exit 2: stop Spec Buddy, point `github.configDir` at `~/.config/gh-agent`, start it. Expect
    `spec-buddy status` to exit `2` with a `github` error naming the agent's account. Restore the directory and
    restart.

### Pass criteria

- [ ] Spec Buddy answers in the thread to an @mention from an allowed user, and ignores other users and channels.
- [ ] Only the requester's approval counts; a changed draft needs a fresh approval.
- [ ] The issue's author is Spec Buddy's machine user, and its last line mentions the agent.
- [ ] `Spec filed: <url>` is posted once in the thread; a repeat handoff files no second issue.
- [ ] superagent shows a Ticket from that issue (Policy accepted Spec Buddy's login).
- [ ] `scripts/spec-buddy status` exits 0; stopping or restarting either service leaves the other at exit 0.
- [ ] The health route shows no token or message text; `health.summary` counts the conversation, approval and filing.

### Cleanup

```sh
plugins/spec-buddy/scripts/spec-buddy stop
plugins/dsh-superagent/scripts/dsh-superagent stop
gh pr close <pr> --repo owner/name --delete-branch    # if superagent opened one
gh issue close <n> --repo owner/name
```

Leave the Slack app installed for D and E. To start Spec Buddy from scratch, remove `<stateDir>/state.json` while it
is stopped.

## D. Spec Buddy in the container

Verifies the spec-buddy container from PR #4: a second container from the same image, `specmill-spec-buddy`, started
with `SERVICE=spec-buddy` and published on the host's `127.0.0.1:3083` (`dsh/container/README.md`, Run on a VM). Its
whole configuration comes from the environment; `dsh/container/entrypoint-spec-buddy.sh` writes the profile patch.

### Prerequisites

- A VM from A with superagent running in `specmill-superagent`.
- C's Slack app and Spec Buddy's machine user, as environment variables instead of a profile patch:
  `SPEC_BUDDY_GH_TOKEN` (the machine user's token; it needs to read the repository and open issues),
  `SLACK_APP_TOKEN` (`xapp-…`), `SLACK_BOT_TOKEN` (`xoxb-…`), `AGENT_LOGIN` (the agent's login),
  `SPEC_BUDDY_SLACK_USERS` and `SPEC_BUDDY_SLACK_CHANNELS` (comma-separated ids), optionally `SPEC_BUDDY_MODEL`.
  `DEEPSEEK_API_KEY` and `SUPERAGENT_REPO` are the same as A's.
- superagent's Policy allows Spec Buddy's login (as in C).
- The container is disposable: Spec Buddy's conversations, approvals and filed-issue records are deleted when it
  stops. Don't stop it in the middle of a conversation you want to keep.

### Steps

1. As `dsh` on the VM, with both panels tunnelled:

   ```sh
   ssh -L 3082:127.0.0.1:3082 -L 3083:127.0.0.1:3083 dsh@<vm>
   export DEEPSEEK_API_KEY=...  SUPERAGENT_REPO=owner/name  AGENT_LOGIN=<agent login>
   export SPEC_BUDDY_GH_TOKEN=...  SLACK_APP_TOKEN=xapp-...  SLACK_BOT_TOKEN=xoxb-...
   export SPEC_BUDDY_SLACK_USERS=U...  SPEC_BUDDY_SLACK_CHANNELS=C...
   SERVICE=spec-buddy DETACH=1 ~/specmill/dsh/container/run.sh
   docker logs specmill-spec-buddy 2>&1 | head -20
   ```

   Expect `gh-spec-buddy signed in as <spec buddy login>` and no warning about empty users or channels.
2. Health: `docker exec specmill-spec-buddy curl -s http://127.0.0.1:3083/spec-buddy/api/health | jq`. Expect
   `runtime`, `github`, `state` and `providers.slack` `ready`, and `pullRequests` present.
3. Secrets: the tokens must not reach DSH or the logs.

   ```sh
   docker logs specmill-spec-buddy 2>&1 | grep -E 'xapp-|xoxb-|gh[pousr]_|github_pat_' && echo LEAK || echo ok
   # DSH is PID 1: the entrypoint execs it
   docker exec specmill-spec-buddy sh -c 'tr "\0" "\n" < /proc/1/environ' \
     | grep -E '^(SLACK_|SPEC_BUDDY_GH_TOKEN|AGENT_GH_TOKEN|GH_TOKEN|GITHUB_TOKEN)=' && echo LEAK || echo ok
   docker exec specmill-spec-buddy sh -c 'stat -c %a ~/.dsh/profiles/spec-buddy/cordis.patch.yml'   # expect 600
   ```

4. Refusals (each should stop the container with a one-line `spec-buddy:` error and no token in the output):
   - `SPEC_BUDDY_GH_TOKEN` set to the agent's token: "signs in as the agent".
   - `SLACK_APP_TOKEN` set to the `xoxb-` token: "must be the Slack app-level token".
   - an unset required variable: `run.sh` names it before building.
5. Repeat C steps 3 to 8 and 10 against this container.
6. Independence: `docker restart specmill-superagent`, then check that Spec Buddy's health stays `ready`, and the
   reverse. (`docker restart` keeps a container's files; `docker stop` deletes it, because `run.sh` starts it with
   `--rm`.)

### Pass criteria

- [ ] Both containers run side by side; each panel answers only through its own tunnel port.
- [ ] Spec Buddy's `github` part is signed in as its machine user; `gh-agent` in `specmill-superagent` is unchanged.
- [ ] Every refusal in step 4 happens, with no secret in the output.
- [ ] No Slack or GitHub secret appears in `docker logs` or in the DSH process's environment; the profile patch is
      mode 600.
- [ ] C's pass criteria hold, with step 6 in place of the host-script independence check.

### Cleanup

As C for the issue and PR, then `docker stop specmill-spec-buddy`.

## E. PR link relayed to the Slack thread

Verifies WP8 from PR #4 (`plugins/spec-buddy/README.md`, Pull request links). Spec Buddy polls each issue it filed
with one `gh api graphql` query, as its own machine user, and posts each linked pull request in `github.repo` once in
the thread the spec came from. A PR counts as linked when GitHub lists it as closing the issue, or when it
cross-references the issue and its author is `github.agentLogin`. Settings: `spec-buddy.pullRequests.enabled`
(default `true`), `intervalSeconds` (default `300`), `maxAgeDays` (default `30`).

Run E on the host install from C, not in the container: the restart check needs Spec Buddy's state to survive, and
the container deletes it on stop. For a faster run, set `pullRequests.intervalSeconds: 60` in
`~/.dsh/profiles/spec-buddy/cordis.patch.yml` and restart.

### Steps

1. Run C through step 8 and let superagent open a PR for the issue.
2. Note how superagent linked it, since the relay depends on that:

   ```sh
   gh pr view <pr> --repo owner/name --json author,body,closingIssuesReferences \
     --jq '.author.login, (.closingIssuesReferences | map(.number)), (.body | test("#<n>"))'
   ```

   Expect the agent's login (matching `github.agentLogin`, ignoring case) and the issue in the closing references, or
   at least a mention of `#<n>` in the body.
3. Within one polling interval, the Slack thread gets `dsh-superagent opened <PR url> for <issue url>.`
4. Wait for another interval; nothing new is posted.
5. `plugins/spec-buddy/scripts/spec-buddy restart`, wait one more interval; nothing new is posted.
6. Open an unrelated PR in the test repository (your own account) whose body says `see #<n>`, without a closing
   keyword. Nothing is posted.
7. Health: `curl -s http://127.0.0.1:3083/spec-buddy/api/health | jq .pullRequests` is `ready`.
8. Merge or close superagent's PR and close the issue. After the next poll, the issue is no longer watched (no more
   `gh` calls for it in the log).

### Pass criteria

- [ ] The thread gets exactly one message for superagent's PR, within one interval.
- [ ] No repeat after a second poll or after a restart.
- [ ] The unrelated PR from step 6 produces no message.
- [ ] `pullRequests` health is `ready` and `scripts/spec-buddy status` exits 0.
- [ ] The query works with the machine user's token (if it fails, `pullRequests` shows `error` and `status` exits 2:
      record the error, which is likely a missing scope).

### Known limitation

If the Slack provider is registered but failed to start (for example after a bad token), it answers `gone` to a send,
and Spec Buddy stops watching that issue for good. Fix the provider, then check that issues filed before the failure
still relay; if they don't, report it as a follow-up.

### Cleanup

As C. Close the unrelated PR from step 6 with `--delete-branch`.
