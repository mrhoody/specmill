#!/bin/sh
# Builds the image and runs one disposable Specmill container. Secrets come from your shell's environment, never from a file.
# dsh-superagent with clean-reviewer (the default), on http://127.0.0.1:3082:
#   export DEEPSEEK_API_KEY=...   AGENT_GH_TOKEN=...   SUPERAGENT_REPO=owner/name
#   dsh/container/run.sh            # attached; Ctrl-C stops it
#   DETACH=1 dsh/container/run.sh   # in the background, surviving logout; stop with: docker stop specmill-superagent
# Spec Buddy, in a second container from the same image, on http://127.0.0.1:3083:
#   export DEEPSEEK_API_KEY=...   SPEC_BUDDY_GH_TOKEN=...   SLACK_APP_TOKEN=xapp-...   SLACK_BOT_TOKEN=xoxb-...
#   export SUPERAGENT_REPO=owner/name   AGENT_LOGIN=<the agent's GitHub login>
#   export SPEC_BUDDY_SLACK_CHANNELS=C123,C456   SPEC_BUDDY_SLACK_USERS=U123,U456
#   SERVICE=spec-buddy DETACH=1 dsh/container/run.sh   # stop with: docker stop specmill-spec-buddy
# Open the http://127.0.0.1:<port>/?token=... URL DSH prints. Stopping a container deletes it and all of its state.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
: "${DEEPSEEK_API_KEY:?export DEEPSEEK_API_KEY first}"

case "${SERVICE:-superagent}" in
  superagent)
    name=specmill-superagent port=3082
    set -- -e AGENT_GH_TOKEN -e SUPERAGENT_REPO
    ;;
  spec-buddy)
    missing=
    for var in SPEC_BUDDY_GH_TOKEN SLACK_APP_TOKEN SLACK_BOT_TOKEN SUPERAGENT_REPO AGENT_LOGIN; do
      eval "value=\${$var:-}"
      [ -n "$value" ] || missing="$missing $var"
    done
    if [ -n "$missing" ]; then
      echo "SERVICE=spec-buddy needs:$missing (see dsh/container/README.md)" >&2
      exit 1
    fi
    # Spec Buddy gets its own GitHub machine user and never the agent's token (AGENT_GH_TOKEN is not passed).
    name=specmill-spec-buddy port=3083
    set -- -e SERVICE=spec-buddy -e SPEC_BUDDY_GH_TOKEN -e SLACK_APP_TOKEN -e SLACK_BOT_TOKEN -e SUPERAGENT_REPO \
      -e AGENT_LOGIN -e SPEC_BUDDY_SLACK_CHANNELS -e SPEC_BUDDY_SLACK_USERS -e SPEC_BUDDY_MODEL
    ;;
  *)
    echo "Unknown SERVICE '$SERVICE'; use superagent (the default) or spec-buddy." >&2
    exit 1
    ;;
esac

docker build -f "$root/dsh/container/Dockerfile" -t specmill-superagent "$root"
# Docker's default seccomp profile is enough: DSH's bash sandbox (the reviewer's shell) falls back from bubblewrap, which
# Colima's VM blocks, to Landlock, which works here with partial enforcement.
if [ -n "${DETACH:-}" ]; then mode=-d; else mode=-it; fi
exec docker run --rm "$mode" --name "$name" \
  -p "127.0.0.1:$port:$port" \
  -e DEEPSEEK_API_KEY "$@" \
  specmill-superagent
