#!/usr/bin/env bash
set -euo pipefail
reject() {
  local pattern="$1" matches
  shift
  if matches=$(grep -rnHE --include='*.ts' --include='*.sh' --include='.env.example' \
      --exclude='check-ci-contract.sh' "$pattern" "$@"); then
    if grep -Ev '^[^:]+:[0-9]+:[[:space:]]*(#|//|/\*|\*)' <<<"$matches"; then
      echo "::error::Contract violation: $pattern" >&2
      exit 1
    fi
  else
    [[ $? == 1 ]] || exit 1
  fi
}
if grep -rnE --include='*.ts' 'process\.env\b' src | grep -v '^src/config/env\.ts:'; then
  echo '::error::Read environment only in src/config/env.ts' >&2
  exit 1
fi
reject 'alertmanager|docker-compose\.monitoring' src tests scripts/deploy.sh
reject '/ready' scripts/deploy.sh
reject 'docker[[:space:]]+exec[[:space:]].*\bcurl\b|\bfieldtrack_network\b' src scripts
reject 'redis://(localhost|127\.0\.0\.1):[0-9]+' src scripts/deploy*.sh scripts/vps-readiness-check.sh .env.example
grep -Fq 'NETWORK="api_network"' scripts/deploy.sh
grep -Fq 'redis://redis:6379' .env.example
