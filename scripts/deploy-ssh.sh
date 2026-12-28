#!/usr/bin/env bash
set -euo pipefail
fail() { echo "[deploy] ERROR: $*" >&2; exit 1; }
sha="${1:-}"
digest="${2:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fail 'Expected an exact commit SHA'
[[ "$digest" == --preflight || "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Expected a registry manifest digest'
: "${VPS_SSH_KEY:?Missing VPS_SSH_KEY}"
: "${VPS_KNOWN_HOSTS:?Missing VPS_KNOWN_HOSTS}"
port="${VPS_SSH_PORT:-22}"
[[ "${VPS_HOST:-}" =~ ^[[:alnum:]:][[:alnum:]._:-]*$ ]] || fail 'Invalid VPS_HOST'
[[ "${VPS_USER:-}" =~ ^[[:alnum:]_][[:alnum:]_.-]*$ ]] || fail 'Invalid VPS_USER'
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 ]] || fail 'Invalid VPS_SSH_PORT'
export -n VPS_SSH_KEY VPS_KNOWN_HOSTS
umask 077
dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/api-ssh.XXXXXXXX")"
trap 'rm -f -- "$dir/key" "$dir/known_hosts"; rmdir -- "$dir"' EXIT
printf '%s\n' "${VPS_SSH_KEY//$'\r'/}" >"$dir/key"
printf '%s\n' "${VPS_KNOWN_HOSTS//$'\r'/}" >"$dir/known_hosts"
unset VPS_SSH_KEY VPS_KNOWN_HOSTS
ssh-keygen -y -P '' -f "$dir/key" >/dev/null || fail 'Expected a non-interactive private key'
lookup="$VPS_HOST"
if [[ "$port" != 22 ]]; then lookup="[$VPS_HOST]:$port"; fi
ssh-keygen -F "$lookup" -f "$dir/known_hosts" >/dev/null || fail 'No matching host pin for this host and port'
ssh_args=(
  -T -F /dev/null -p "$port" -l "$VPS_USER" -i "$dir/key"
  -o BatchMode=yes -o PreferredAuthentications=publickey
  -o IdentitiesOnly=yes -o IdentityAgent=none
  -o StrictHostKeyChecking=yes -o UpdateHostKeys=no
  -o "UserKnownHostsFile=$dir/known_hosts" -o GlobalKnownHostsFile=/dev/null
  -o ConnectTimeout=10 -o ConnectionAttempts=1
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3
  -- "$VPS_HOST"
)
if [[ "$digest" == --preflight ]]; then
  timeout --kill-after=5s 25s ssh "${ssh_args[@]}" true </dev/null ||
    fail 'SSH preflight failed. Check runner access, firewall, host pin and credentials.'
  exit 0
fi
ssh "${ssh_args[@]}" "bash -s -- $sha $digest" <<'REMOTE'
set -euo pipefail
export DEPLOY_ROOT="${DEPLOY_ROOT:-$HOME/api}" INFRA_ROOT="${INFRA_ROOT:-/opt/infra}" GIT_TERMINAL_PROMPT=0
cd "$DEPLOY_ROOT"
exec 9< .
flock -n 9 || { echo 'Another checkout update is running' >&2; exit 1; }
[[ -d .git && -f .env && ! -L .env && "$(git branch --show-current)" == master ]] ||
  { echo 'Expected a master checkout with a provisioned .env' >&2; exit 1; }
git diff --quiet && git diff --cached --quiet || { echo 'Local tracked changes' >&2; exit 1; }
local_state="$(git ls-files -- .env .deploy_history)"
[[ -z "$local_state" ]] || { echo 'Runtime state must not be tracked' >&2; exit 1; }
timeout 90s git fetch --no-tags origin refs/heads/master
[[ "$(git rev-parse FETCH_HEAD)" == "$1" ]] || { echo 'Superseded release' >&2; exit 1; }
incoming="$(git ls-tree --name-only FETCH_HEAD -- .env .deploy_history)"
[[ -z "$incoming" ]] || { echo 'Refusing to overwrite runtime state' >&2; exit 1; }
git merge --ff-only --no-overwrite-ignore FETCH_HEAD
[[ "$(git rev-parse HEAD)" == "$1" ]] || { echo 'Unexpected local commits' >&2; exit 1; }
bash scripts/vps-readiness-check.sh
bash scripts/deploy.sh "$1@$2"
REMOTE
