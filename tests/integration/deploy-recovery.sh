#!/usr/bin/env bash
# Exercise the real deploy script with disposable state and no Docker daemon.
set -euo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/deploy.sh"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export PATH="$work:$PATH"
unset GITHUB_STEP_SUMMARY DEBUG
ln -s /bin/true "$work/sleep"
ln -s /bin/false "$work/sudo"
cat > "$work/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
cd "$DEPLOY_ROOT"
echo "$*" >> calls
if flock -n "$FIELDTRACK_ROUTING_LOCK_FILE" true; then
    touch unlocked
    exit 1
fi
case "$1" in
    network|pull|manifest|logs|stop) ;;
    image)
        [[ "$2" == inspect && "$*" == *org.opencontainers.image.revision* ]]
        if [[ "$scenario" == wrong-revision ]]; then echo mismatch; else echo "${candidate%@*}"; fi ;;
    ps) find . -maxdepth 1 -name 'api-*' -printf '%f\n' ;;
    inspect)
        case "$*" in
            *nginx*) echo api_network ;;
            *Config.Image*) cat "${!#}" ;;
            *State.Health.Status*) echo healthy ;;
            *) test -f "$2" ;;
        esac ;;
    run)
        if [[ "$2" == -d ]]; then
            echo "${!#}" > "$4"
            exit 0
        fi
        case "${!#}" in
            https://nginx/health)
                if grep -q maintenance loaded; then
                    printf '{"status":"maintenance"}\n503'
                    exit 0
                fi
                if [[ "$scenario" == recovery-fails ]]; then exit 1; fi
                if grep -Fq "${candidate#*@}" "$(cat loaded)" && [[ "$scenario" != *success ]]; then
                    if [[ "$scenario" != stability || -e checked ]]; then
                        printf '{"status":"ok"}\n503'
                        exit 0
                    fi
                    touch checked
                fi
                if [[ "$scenario" == route-down ]]; then exit 1; fi ;;
            http://api-blue:*)
                if [[ "$scenario" == recovery* && -e api-green ]]; then exit 1; fi ;;
        esac
        printf '{"status":"ok"}\n200' ;;
    exec)
        if [[ "$4" == -t ]]; then
            [[ "$scenario" != invalid ]]
            exit
        fi
        if [[ "$scenario" == restore-fails && -f reloaded ]]; then exit 1; fi
        touch reloaded
        if grep -q maintenance "$live"; then
            echo maintenance > loaded
        else
            grep -oE 'api-(blue|green)' "$live" > loaded
        fi ;;
    rename) mv -- "$2" "$3" ;;
    rm) rm -f -- "${!#}" ;;
    *) echo "Unexpected Docker call: $*" >&2; exit 99 ;;
esac
MOCK
chmod +x "$work/docker"
export candidate
candidate="$(printf 'a%.0s' {1..40})@sha256:$(printf 'b%.0s' {1..64})"
previous="${candidate%@*}@sha256:$(printf 'c%.0s' {1..64})"
image=ghcr.io/fieldtrack-tech/api
fixture() {
    export scenario="$1" DEPLOY_ROOT="$work/$1"
    export INFRA_ROOT="$DEPLOY_ROOT/infra" FIELDTRACK_STATE_DIR="$DEPLOY_ROOT/state"
    export DEPLOY_LOG_FILE="$DEPLOY_ROOT/log" FIELDTRACK_ROUTING_LOCK_FILE="$DEPLOY_ROOT/routing.lock"
    export live="$INFRA_ROOT/nginx/live/api.conf"
    mkdir -p "$INFRA_ROOT/nginx/"{live,backup} "$FIELDTRACK_STATE_DIR"
    cd "$DEPLOY_ROOT"
    touch infra/docker-compose.{nginx,redis}.yml
    printf 'API_BASE_URL=https://api.example.test\nCORS_ORIGIN=https://app.example.test\n' > .env
    echo 'set $api_backend "http://__ACTIVE_CONTAINER__:3000";' > infra/nginx/api.conf
    if [[ "$scenario" == bootstrap* ]]; then
        echo 'return 503 {"status":"maintenance"};' > "$live"
        echo maintenance > loaded
    else
        echo "$image:123abcd" > api-blue
        echo api-blue > loaded
        echo blue > state/active-slot
        sed 's/__ACTIVE_CONTAINER__/api-blue/' infra/nginx/api.conf > "$live"
        printf '123abcd\n987abcd\n' > .deploy_history
    fi
    cp "$live" original
}

run_deploy() {
    local expected="$1" message="$2" rc=0
    shift 2
    bash "$script" "$@" > output 2>&1 || rc=$?
    if [[ "$rc" != "$expected" || -e unlocked ]] || ! grep -Fq "$message" output; then
        cat output >&2
        echo "Failed scenario: $scenario (exit $rc)" >&2
        exit 1
    fi
    echo "Passed: $scenario"
}

fixture invalid-release
run_deploy 2 'manifest digest' 123abcd
run_deploy 2 'manifest digest' "${candidate%?}"
[[ ! -e calls ]]

fixture preflight
rm .env
run_deploy 1 missing_env_file "$candidate"
[[ ! -f calls ]]

fixture wrong-revision
run_deploy 2 image_revision_mismatch "$candidate"
[[ ! -e api-green && "$(<.deploy_history)" == $'123abcd\n987abcd' ]]

fixture noop
echo "$image@${previous#*@}" > api-blue
echo "$previous" > .deploy_history
run_deploy 0 idempotent_noop "$previous"
[[ ! -e reloaded && ! -e api-green ]]

fixture interrupted
echo "$image@${previous#*@}" > api-blue
echo 987abcd > .deploy_history
run_deploy 0 idempotent_noop "$previous"
[[ ! -e reloaded && "$(<.deploy_history)" == "$previous"$'\n987abcd' ]]

fixture bootstrap
run_deploy 1 maintenance_restored=true "$candidate"
cmp original "$live"
[[ ! -e state/active-slot && ! -e .deploy_history && ! -e api-blue ]]

fixture bootstrap-success
run_deploy 0 BOOTSTRAP_SUCCESS "$candidate"
[[ "$(<loaded)" == api-blue && "$(<state/active-slot)" == blue && "$(<.deploy_history)" == "$candidate" ]]

for name in invalid stability restore-fails route-down; do
    fixture "$name"
    case "$name" in
        invalid) run_deploy 1 nginx_config_test_failed "$candidate"; [[ ! -e reloaded ]] ;;
        stability) run_deploy 1 stability_check_failed "$candidate"; [[ ! -e api-green ]] ;;
        restore-fails) run_deploy 2 nginx_restore_reload_failed "$candidate"; [[ -e api-green ]] ;;
        route-down) run_deploy 2 restored_route_unhealthy "$candidate"; [[ -e api-green ]] ;;
    esac
    cmp original "$live"
    [[ -f api-blue && "$(<state/active-slot)" == blue && "$(<.deploy_history)" == $'123abcd\n987abcd' ]]
done

fixture recovery
echo 123abcd > .deploy_history
run_deploy 1 DEPLOY_FAILED_ROLLBACK "$candidate"
[[ "$(<api-green)" == "$image:123abcd" && "$(<state/active-slot)" == green ]]
[[ "$(<.deploy_history)" == 123abcd && "$(grep -c '^pull ' calls)" == 2 ]]

fixture recovery-fails
run_deploy 2 DEPLOY_FAILED_FATAL "$candidate"
[[ "$(grep -c '^pull ' calls)" == 2 && "$(<.deploy_history)" == $'123abcd\n987abcd' ]]

fixture recovery-digest
echo "$previous" > .deploy_history
echo "$image@${previous#*@}" > api-blue
run_deploy 1 DEPLOY_FAILED_ROLLBACK "$candidate"
[[ "$(<api-green)" == "$image@${previous#*@}" && "$(<.deploy_history)" == "$previous" ]]
[[ "$(grep -c '^pull ' calls)" == 2 ]]

fixture rollback
run_deploy 0 DEPLOY_SUCCESS --rollback --auto
[[ "$(<api-green)" == "$image:987abcd" && "$(<state/active-slot)" == green ]]

fixture rollback-digest
printf '%s\n%s\n' "$candidate" "$previous" > .deploy_history
run_deploy 0 DEPLOY_SUCCESS --rollback --auto
[[ "$(<api-green)" == "$image@${previous#*@}" && "$(head -1 .deploy_history)" == "$previous" ]]
grep -Fxq "manifest inspect $image@${previous#*@}" calls

fixture invalid-rollback
printf '123abcd\nlatest\n' > .deploy_history
run_deploy 2 invalid_rollback_target --rollback --auto
[[ ! -e calls ]]

fixture success
echo green > state/active-slot
touch infra/nginx/backup/api.conf.bak.{keep,1000000001,1000000002,1000000003,1000000004,1000000005}
run_deploy 0 DEPLOY_SUCCESS "$candidate"
[[ "$(<loaded)" == api-green && "$(<api-green)" == "$image@${candidate#*@}" && ! -e api-blue ]]
[[ "$(<state/active-slot)" == green && "$(<.deploy_history)" == "$candidate"$'\n123abcd\n987abcd' ]]
grep -Fq -- "--label api.sha=${candidate%@*} " calls
[[ -f infra/nginx/backup/api.conf.bak.keep && ! -e infra/nginx/backup/api.conf.bak.1000000001 ]]
