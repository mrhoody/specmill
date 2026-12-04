#!/bin/sh
# Spec Buddy's service (SERVICE=spec-buddy; entrypoint.sh hands over to this script). Signs Spec Buddy's own gh in from
# SPEC_BUDDY_GH_TOKEN, checks that it is a regular user and not the agent, clones the repository read-only, writes the
# spec-buddy profile's configuration from the environment, and runs the spec-buddy profile in the foreground.
# Every token is consumed here and removed from the environment before DSH starts.
set -eu
umask 077

die() { printf 'spec-buddy: %s\n' "$*" >&2; exit 1; }

missing=
for name in DEEPSEEK_API_KEY SPEC_BUDDY_GH_TOKEN SLACK_APP_TOKEN SLACK_BOT_TOKEN SUPERAGENT_REPO AGENT_LOGIN; do
  eval "value=\${$name:-}"
  [ -n "$value" ] || missing="$missing $name"
done
unset value
[ -z "$missing" ] || die "missing required environment:$missing (see dsh/container/README.md)"
# Checked here, without printing the values, so a mistake fails now and not as a config error deep in DSH's log.
case "$SLACK_APP_TOKEN" in xapp-*) ;; *) die 'SLACK_APP_TOKEN must be the Slack app-level token (xapp-...)' ;; esac
case "$SLACK_BOT_TOKEN" in xoxb-*) ;; *) die 'SLACK_BOT_TOKEN must be the Slack bot token (xoxb-...)' ;; esac
printf '%s\n' "$SUPERAGENT_REPO" | grep -Eqx '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+' || die 'SUPERAGENT_REPO must be owner/name'
printf '%s\n' "$AGENT_LOGIN" | grep -Eqx '[A-Za-z0-9][A-Za-z0-9-]{0,38}' || die 'AGENT_LOGIN must be a GitHub login'
if [ -n "${SPEC_BUDDY_MODEL:-}" ]; then
  printf '%s\n' "$SPEC_BUDDY_MODEL" | grep -Eqx '[^/]+/.+' || die 'SPEC_BUDDY_MODEL must be provider/model'
fi

# Spec Buddy never uses the agent's token, and a GH_TOKEN in the environment would override its own config directory
# for every gh call (spec_handoff passes its environment on to gh).
unset AGENT_GH_TOKEN GH_TOKEN GITHUB_TOKEN
gh_dir="$HOME/.config/gh-spec-buddy"
mkdir -p "$gh_dir"
printf '%s\n' "$SPEC_BUDDY_GH_TOKEN" | gh-spec-buddy auth login --hostname github.com --with-token ||
  die 'gh could not sign in with SPEC_BUDDY_GH_TOKEN (see the error above); pass the token of Spec Buddy'\''s own machine user'
unset SPEC_BUDDY_GH_TOKEN
# The same check spec_handoff runs before every filing: dsh-superagent ignores issues written by its own account and
# treats bots as bots, so Spec Buddy must file as a separate regular user.
identity=$(gh-spec-buddy api user --jq '.login + " " + .type') || die 'could not read the GitHub account of SPEC_BUDDY_GH_TOKEN'
login=${identity% *}
type=${identity##* }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
[ "$(lower "$login")" != "$(lower "$AGENT_LOGIN")" ] ||
  die "SPEC_BUDDY_GH_TOKEN signs in as the agent ($login); Spec Buddy needs its own machine user"
[ "$type" = User ] || die "SPEC_BUDDY_GH_TOKEN signs in as $login, a $type; Spec Buddy needs a regular user account"
echo "gh-spec-buddy signed in as $login"

# The read-only clone Spec Buddy's Sessions read (repoCheckout). It is as fresh as the container: restart to refresh it.
checkout="$HOME/src/repo"
if [ ! -d "$checkout/.git" ]; then
  gh-spec-buddy repo clone "$SUPERAGENT_REPO" "$checkout" || die "could not clone $SUPERAGENT_REPO as $login"
  chmod -R a-w "$checkout"
fi

# DSH reads no environment variables in plugin configuration, so the Slack tokens go into the profile's patch file,
# which exists only in this container, readable by this user only (umask 077), outside the checkout Sessions read.
json() { jq -n --arg name "$1" 'env[$name] // ""'; }
ids() { jq -cn --arg name "$1" 'env[$name] // "" | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0))'; }
channels=$(ids SPEC_BUDDY_SLACK_CHANNELS)
users=$(ids SPEC_BUDDY_SLACK_USERS)
[ "$users" != '[]' ] || echo 'SPEC_BUDDY_SLACK_USERS is empty, so Spec Buddy listens to nobody' >&2
[ "$channels" != '[]' ] || echo 'SPEC_BUDDY_SLACK_CHANNELS is empty, so Spec Buddy answers only direct messages' >&2
model=
[ -z "${SPEC_BUDDY_MODEL:-}" ] || model="    model: $(json SPEC_BUDDY_MODEL)"
patch="$HOME/.dsh/profiles/spec-buddy/cordis.patch.yml"
# The image's template file is world-readable; replace it so the new file gets this umask's 0600.
rm -f "$patch"
cat > "$patch" <<EOF
# Written by entrypoint-spec-buddy.sh at container start; see dsh/profiles/spec-buddy/cordis.patch.yml.
# The panel stays on loopback; this script forwards the container's bridge address to it, and run.sh publishes that only
# on the host's 127.0.0.1.
- id: webserver
  config:
    host: 127.0.0.1
    port: 3083
- id: spec-buddy
  config:
    stateDir: $HOME/.dsh/state/spec-buddy
    github:
      repo: $(json SUPERAGENT_REPO)
      agentLogin: $(json AGENT_LOGIN)
      configDir: $gh_dir
    repoCheckout: $checkout
$model
- id: spec-buddy-slack
  config:
    appToken: $(json SLACK_APP_TOKEN)
    botToken: $(json SLACK_BOT_TOKEN)
    channels: $channels
    allowedUsers: $users
EOF
unset SLACK_APP_TOKEN SLACK_BOT_TOKEN

# DSH listens on 127.0.0.1:3083, which a published port cannot reach; forward the container's bridge address to it.
bridge=$(hostname -i | awk '{print $1}')
socat "TCP-LISTEN:3083,bind=$bridge,fork,reuseaddr" TCP:127.0.0.1:3083 &

cd "$HOME/specmill"
exec dsh --profile spec-buddy --no-open
