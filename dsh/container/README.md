# dsh/container

A way to deploy Specmill: the pinned DSH runtime from [`dsh/`](..) and Specmill's plugins, packaged as one Docker
container, plus a script that prepares a fresh VM to run it securely. The same container runs on your machine for a
trial, or on a VM as the deployment.

One image holds both of Specmill's services, and each runs in a container of its own:

- **superagent** (the default): the `superagent` profile, [dsh-superagent](../../plugins/dsh-superagent) with
  [clean-reviewer](../../plugins/clean-reviewer), on port 3082, container `specmill-superagent`.
- **spec-buddy** (`SERVICE=spec-buddy`): the `spec-buddy` profile, [Spec Buddy](../../plugins/spec-buddy), on port
  3083, container `specmill-spec-buddy`.

Spec Buddy is optional. Without `SERVICE=spec-buddy`, nothing about the superagent container changes.

## Why this exists

The manual setup in the root README installs Specmill into your own DSH home, on your own machine. That's fine for
development, but not for running Specmill as a service:

- dsh-superagent works on a GitHub repository by itself. It reads requests, runs workers that execute commands, pushes
  branches and opens pull requests.
- It changes process-wide settings. It puts its own `gh` and git configuration first on `PATH`, and replaces the
  global git configuration for its workers.
- Its presets run with full access as their OS user.

Running it in your normal environment mixes all of that with your own credentials and settings. This directory gives
Specmill a deployment of its own instead.

The container keeps it apart:

- **Disposable.** The profile, state, the agent's GitHub login and every clone live in the container. Stopping it
  deletes them; the next start begins from scratch. That suits trying out the plugins end to end.
- **Contained.** A worker can reach only the container, not your home directory or your own `gh` login.
- **No secrets in the image.** The DeepSeek key, the agent's and Spec Buddy's GitHub tokens, and the Slack tokens come
  from your shell's environment at run time.

To deploy Specmill on a server, run the container on a VM. The VM bootstrap script exists because a VM on the
internet needs more than Docker. A fresh cloud VM usually allows
password logins, has no firewall, and would run Docker as root. The script closes those gaps before anything runs, so
the agent and the panel are reachable only by you over SSH.

## Files

| File | Purpose |
| --- | --- |
| `Dockerfile` | Debian 12 (`node:24-bookworm`) with the pinned DSH runtime, dsh-superagent and clean-reviewer linked into a `superagent` profile, and spec-buddy linked into a `spec-buddy` profile |
| `Dockerfile.dockerignore` | Keeps the host's `node_modules` (built for macOS) and build output out of the image |
| `profile.cordis.patch.yml` | The superagent profile's machine configuration: panel port, state directory, optional reviewer model |
| `entrypoint.sh` | Picks the service from `SERVICE`. For superagent: signs in the agent's `gh`, clones the test repository, starts DSH |
| `entrypoint-spec-buddy.sh` | For spec-buddy: signs in Spec Buddy's `gh` and checks its account, clones the repository read-only, writes the spec-buddy profile's configuration from the environment, starts DSH |
| `gh-agent` | The agent's GitHub CLI, with its own config directory |
| `gh-spec-buddy` | Spec Buddy's GitHub CLI, with its own config directory |
| `run.sh` | Builds the image and runs one container: superagent, or spec-buddy with `SERVICE=spec-buddy` |
| `bootstrap-vm.sh` | Prepares a fresh Ubuntu 24.04 or Debian 12 VM (run once, with sudo) |

## What you need

- **A DeepSeek API key** (`DEEPSEEK_API_KEY`). The profile uses the `deepseek-official` provider with
  `deepseek-flash`. The `deepseek-account` sign-in doesn't carry into a container.
- **A test repository** on github.com (`SUPERAGENT_REPO=owner/name`) that the agent can't damage. Don't use a real
  project.
- **A GitHub token for the agent** (`AGENT_GH_TOKEN`). Use a fine-grained token limited to the test repository, or a
  dedicated agent account. Never use a classic token with access to all repositories: the agent can run any command
  in its container.

  dsh-superagent finds requests through the agent account's notifications, which GitHub may not serve to
  fine-grained tokens. Check before relying on one:
  `GH_TOKEN=<token> gh api 'notifications?per_page=1' --silent && echo ok`. If it fails, use a classic token (`repo`,
  `notifications`) of a dedicated agent account that is a collaborator on the test repository only, or turn on the
  GitHub Source's option to receive all new issues. [docs/verification.md](../../docs/verification.md), scenario A,
  covers this.

For Spec Buddy, also (see [plugins/spec-buddy/README.md](../../plugins/spec-buddy/README.md), Operator inputs):

- **Spec Buddy's own GitHub token** (`SPEC_BUDDY_GH_TOKEN`), for a separate regular-user machine account, never the
  agent's. dsh-superagent ignores issues written by its own account and treats bots and GitHub Apps as bots. A
  fine-grained token limited to the test repository, with read access to contents and read and write access to
  issues, is enough. Add this account to dsh-superagent's GitHub `allowed` list.
- **The agent's GitHub login** (`AGENT_LOGIN`), which every filed issue mentions. It must differ from Spec Buddy's.
- **A Slack app with Socket Mode**: its app-level token (`SLACK_APP_TOKEN`, `xapp-…`) and bot token
  (`SLACK_BOT_TOKEN`, `xoxb-…`).
- **Who Spec Buddy listens to**: `SPEC_BUDDY_SLACK_USERS` (Slack user ids) and `SPEC_BUDDY_SLACK_CHANNELS` (channel
  ids), comma-separated. Empty users means it listens to nobody; empty channels means direct messages only.
- Optional: `SPEC_BUDDY_MODEL=<provider>/<model>`; the profile default (`deepseek-official/deepseek-flash`) otherwise.

Spec Buddy uses the same `DEEPSEEK_API_KEY` and `SUPERAGENT_REPO`. It never receives `AGENT_GH_TOKEN`.

## Run locally

Needs Docker; on macOS, Colima works (`colima start`).

```sh
export DEEPSEEK_API_KEY=...  AGENT_GH_TOKEN=...  SUPERAGENT_REPO=owner/name
dsh/container/run.sh             # attached; Ctrl-C stops and deletes it
DETACH=1 dsh/container/run.sh    # in the background; stop with: docker stop specmill-superagent
```

Open the `http://127.0.0.1:3082/?token=...` URL DSH prints (`docker logs specmill-superagent | grep token=` when
detached), then **Superagent** in the sidebar.

Spec Buddy runs next to it, in a second container from the same image:

```sh
export DEEPSEEK_API_KEY=...  SPEC_BUDDY_GH_TOKEN=...  SLACK_APP_TOKEN=xapp-...  SLACK_BOT_TOKEN=xoxb-...
export SUPERAGENT_REPO=owner/name  AGENT_LOGIN=<agent login>  SPEC_BUDDY_SLACK_USERS=U123  SPEC_BUDDY_SLACK_CHANNELS=C123
SERVICE=spec-buddy DETACH=1 dsh/container/run.sh    # stop with: docker stop specmill-spec-buddy
docker exec specmill-spec-buddy curl -s http://127.0.0.1:3083/spec-buddy/api/health
```

`run.sh` names any missing variable before it builds anything. At start, the container stops with an error if Spec
Buddy's token is refused, signs in as the agent's account (`AGENT_LOGIN`), or isn't a regular user. The health
report's parts and their meaning are in [plugins/spec-buddy/README.md](../../plugins/spec-buddy/README.md#health).

## Run on a VM

1. **Create the VM** with Ubuntu 24.04 or Debian 12, at least 4 GB of memory and 8 GB of free disk. Log in as its
   admin user (one with sudo) with an SSH key. If your provider has a firewall (a security group), allow only SSH,
   ideally only from your IP address.
2. **Bootstrap it**, as that admin user:

   ```sh
   curl -fsSLO https://raw.githubusercontent.com/mrhoody/specmill/<branch>/dsh/container/bootstrap-vm.sh
   sudo REPO_BRANCH=<branch> bash bootstrap-vm.sh
   ```

   Read the script first; it changes SSH, the firewall and users. It takes about ten minutes, most of it building the
   image. It is safe to run again.
3. **Start the service** as the `dsh` user, with the panel tunnelled to your machine:

   ```sh
   ssh -L 3082:127.0.0.1:3082 dsh@<vm>
   export DEEPSEEK_API_KEY=...  AGENT_GH_TOKEN=...  SUPERAGENT_REPO=owner/name
   DETACH=1 ~/specmill/dsh/container/run.sh
   docker logs specmill-superagent | grep token=
   ```

   Open the printed URL on your machine while the tunnel is up. The local end of the tunnel must be port `3082`: the
   panel's API refuses requests addressed to any other port.
4. **Optionally start Spec Buddy** as the `dsh` user too. Log in with a second tunnel, for its panel:

   ```sh
   ssh -L 3082:127.0.0.1:3082 -L 3083:127.0.0.1:3083 dsh@<vm>
   export DEEPSEEK_API_KEY=...  SPEC_BUDDY_GH_TOKEN=...  SLACK_APP_TOKEN=xapp-...  SLACK_BOT_TOKEN=xoxb-...
   export SUPERAGENT_REPO=owner/name  AGENT_LOGIN=<agent login>  SPEC_BUDDY_SLACK_USERS=...  SPEC_BUDDY_SLACK_CHANNELS=...
   SERVICE=spec-buddy DETACH=1 ~/specmill/dsh/container/run.sh
   docker logs specmill-spec-buddy | grep token=
   ```

   Slack reaches Spec Buddy over Socket Mode, an outgoing connection, so the firewall stays closed. Its panel needs
   only the `3083` tunnel, and the same rule applies: the local end must be port `3083`.

The secrets live only in that SSH session's environment and the running containers. Re-export them after a restart.

### What the bootstrap script does

| Area | Change |
| --- | --- |
| SSH | Key-only login; no root login; only the admin user and `dsh` may log in; no agent or X11 forwarding. Refuses to start if the admin user has no SSH key, so it can't lock you out |
| Firewall | ufw denies all incoming traffic except SSH, which is rate-limited; fail2ban bans repeated SSH failures |
| Updates | Unattended security upgrades. No automatic reboots, which would kill a running ticket, unless `AUTO_REBOOT_TIME=04:00` is set |
| Service user | `dsh` runs Docker and the service. It has no sudo, no password and no extra groups. Administer the VM as the admin user |
| Docker | Rootless, for `dsh` only, with `no-new-privileges` and log rotation; the root daemon is disabled. Rootless Docker doesn't edit iptables, so ufw stays in control of every port. Lingering keeps it running after you log out |
| Checks | Landlock (needed for the reviewer's sandbox, below), free disk, and memory, adding a 2 GB swap file on small VMs |
| Code | Clones the repository read-only over HTTPS as `dsh` and builds the image. It never handles secrets |

Settings: `SERVICE_USER` (default `dsh`), `REPO_URL`, `REPO_BRANCH` (default `main`), `AUTO_REBOOT_TIME`,
`SKIP_BUILD=1`.

## After it starts

The service waits for setup (`repositoryUnset`) until the panel's settings are saved. Follow Settings in
`plugins/dsh-superagent/docs/006-deployment.md`:

- **Sources:** the repository, with `/home/agent/.local/bin/gh-agent` as the CLI.
- **Policy:** who may ask for work.
- **Execution:** a prepare command that adds a worktree from `/home/agent/src/repo` for each ticket.
- **Prompts:** append `plugins/clean-reviewer/prompts/delivery-addition.md` to Delivery requirements.

They can also be saved through the management API (same document) from inside the container.

Spec Buddy needs no panel setup: its whole configuration comes from the environment. For its issues to become
Tickets, the superagent panel needs:

- **Policy → On each Source → GitHub:** Spec Buddy's GitHub login in `allowed`.
- **Sources:** a GitHub Source that receives new issues for `SUPERAGENT_REPO`.

Spec Buddy reads a clone of the repository made when its container starts. Restart the container to bring it up to
date. Its conversations, drafts and filed issues go away with the container, like everything else.

## Design notes

Each of these was found by running the container, so don't undo them without checking:

- **DSH listens on loopback, and `socat` publishes it.** dsh-superagent's management API requires a loopback web
  server, and DSH refuses to bind every interface (`0.0.0.0`). So DSH listens on `127.0.0.1:3082` inside the
  container, and `socat` forwards the container's bridge address to it. `run.sh` publishes that only on the host's
  `127.0.0.1`.
- **pnpm build approvals come from the root `pnpm-workspace.yaml`.** pnpm 11 doesn't run dependency build scripts
  (such as `node-pty`'s) unless they're approved. The approvals live in the repository's root workspace file, which
  the image copies.
- **The reviewer's shell is sandboxed with Landlock.** The clean-reviewer preset runs its shell through DSH's
  sandbox, which fails closed when no sandbox works. bubblewrap can't create user namespaces in Colima's VM or a
  rootless container, so DSH falls back to Landlock. Landlock works under Docker's default seccomp profile, with
  `partial` enforcement on 6.8 kernels. A VM whose kernel lacks Landlock can't run reviews, and the bootstrap script
  checks for it.
- **Ubuntu 24.04 starts `sshd` on demand.** The bootstrap script creates `/run/sshd` before checking the SSH config,
  and reloads `ssh.service` only when it is running.

These follow from Spec Buddy's design ([docs/handoffs/spec-buddy.md](../../docs/handoffs/spec-buddy.md) §8):

- **Spec Buddy runs in a second container, not in the superagent one.** Both services come from one image, and
  `SERVICE` picks the one a container runs. Running both profiles in one container was rejected, for the reasons
  Spec Buddy has its own profile. dsh-superagent puts its `gh` shim and git configuration first on `PATH`, so Spec
  Buddy's `gh` calls could run as the agent, and dsh-superagent ignores issues from its own account. Its workers can
  run any command, and in a shared container they could read Spec Buddy's GitHub and Slack credentials. The two
  services also restart independently: `docker stop` and `run.sh` on one container leave the other running. One
  container would also need a process supervisor, and the superagent container runs DSH as its only foreground
  process.
- **Spec Buddy's tokens are consumed, then removed.** `SPEC_BUDDY_GH_TOKEN` signs in `gh-spec-buddy` (its own
  `GH_CONFIG_DIR`) and is unset, as is any `AGENT_GH_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`. A `GH_TOKEN` would override
  that config directory, because `spec_handoff` passes its environment to `gh`. DSH doesn't expand environment
  variables in plugin configuration, so the Slack tokens are written into the profile's `cordis.patch.yml`, readable
  only by the container's user, and unset. That file exists only in the running container, outside the checkout
  Spec Buddy's Sessions read, which have no shell. As with `AGENT_GH_TOKEN`, the values passed with `docker run -e`
  stay visible to `docker inspect` and `docker exec` on the host; only DSH and what it starts no longer see them.
- **The checkout is read-only.** It is cloned once at start and made non-writable. Spec Buddy's preset can't write
  files anyway.
