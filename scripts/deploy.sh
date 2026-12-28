#!/usr/bin/env bash
# =============================================================================
# deploy.sh — FieldTrack API Deploy + Rollback (unified)
#
# Usage:
#   deploy.sh <commit>@sha256:<digest>  # deploy a registry manifest
#   deploy.sh --rollback             # interactive rollback to previous SHA
#   deploy.sh --rollback --auto      # explicit non-interactive rollback
#
# State machine:
#   INIT -> PRE_FLIGHT -> PULL_IMAGE -> RESOLVE_SLOT -> IDEMPOTENCY
#        -> START_INACTIVE -> HEALTH_CHECK_INTERNAL -> SWITCH_NGINX
#        -> HEALTH_CHECK_PUBLIC -> STABILITY_CHECK -> CLEANUP -> SUCCESS
#
# Deploy outcomes (via _ft_exit):
#   DEPLOY_SUCCESS          -- zero-downtime deploy completed
#   BOOTSTRAP_SUCCESS       -- first-ever deploy completed
#   DEPLOY_FAILED_SAFE      -- deploy failed, old container still serving
#   DEPLOY_FAILED_ROLLBACK  -- deploy failed, rollback succeeded (system restored)
#   DEPLOY_FAILED_FATAL     -- deploy AND rollback both failed (manual needed)
#
# Exit codes:
#   0  DEPLOY_SUCCESS / BOOTSTRAP_SUCCESS
#   1  DEPLOY_FAILED_SAFE / DEPLOY_FAILED_ROLLBACK
#   2  DEPLOY_FAILED_FATAL
#
# Invariants:
#   - Success DEPENDS ONLY ON: container start + /health=200 + nginx routing
#   - NEVER depends on: Redis, Supabase, BullMQ, monitoring stack
#   - No /ready usage anywhere in this script
#   - Keep the old slot until all post-switch checks pass
#
# Deploy state (slot and last-good; the routing lock lives under nginx/live):
#   - FIELDTRACK_STATE_DIR or /var/lib/fieldtrack when writable (sudo chown if needed)
#   - Otherwise $DEPLOY_ROOT/.fieldtrack; existing /var/lib/fieldtrack/* is migrated once
#
# Canonical infra root on VPS: INFRA_ROOT=/opt/infra (default). All paths below use $INFRA_ROOT.
# Nginx + compose files (all under INFRA_ROOT):
#   - $INFRA_ROOT/nginx/live, nginx/backup (deploy user must be able to write live + backup)
#   - $INFRA_ROOT/nginx/api.conf (template)
#   - $INFRA_ROOT/docker-compose.nginx.yml, docker-compose.redis.yml (must exist; deploy does not start them)
# =============================================================================
set -euo pipefail
if [ "${DEBUG:-false}" = "true" ]; then set -x; fi
trap '_ft_trap_err "$LINENO"' ERR

# ---------------------------------------------------------------------------
# ARGUMENT PARSING
# MODE is set before helper functions are loaded so _ft_log can reference it.
# ---------------------------------------------------------------------------
MODE="deploy"
AUTO_MODE=false
IMAGE_SHA=""
RELEASE=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --rollback) MODE="rollback"; shift ;;
        --auto)     AUTO_MODE=true;  shift ;;
        -*)
            printf '[ERROR] Unknown option: %s\n' "$1" >&2
            printf 'Usage: deploy.sh <commit>@sha256:<digest> | deploy.sh --rollback [--auto]\n' >&2
            exit 2
            ;;
        *)          [[ -z "$RELEASE" ]] || { echo "Unexpected release argument" >&2; exit 2; }
                    RELEASE="$1"; shift ;;
    esac
done

select_release() {
    local target="$1"
    if [[ "$target" =~ ^([0-9a-f]{40})@(sha256:[0-9a-f]{64})$ ]]; then
        IMAGE_SHA="${BASH_REMATCH[1]}"
        IMAGE="ghcr.io/fieldtrack-tech/api@${BASH_REMATCH[2]}"
    elif [[ "$MODE" != deploy && "$target" =~ ^[0-9a-f]{7,64}$ ]]; then
        # Only historical rollback/recovery entries may resolve a mutable tag.
        IMAGE_SHA="$target"
        IMAGE="ghcr.io/fieldtrack-tech/api:$target"
    else
        return 1
    fi
    RELEASE="$target"
}

# ---------------------------------------------------------------------------
# DEPLOY ID + TIMING (set here so all functions and log lines share them)
# ---------------------------------------------------------------------------
START_TS=$(date +%s)
DEPLOY_ID=$(date +%Y%m%d_%H%M%S)_$$
BOOTSTRAP=false
# Recovery belongs to this locked invocation, never to a subsequent SSH job.
_FT_DEPLOY_RESULT="FAILED_PRE_SWITCH"

# ---------------------------------------------------------------------------
# STRUCTURED LOGGING
# ALL logging writes to stderr so stdout is data-only (subshell returns safe).
# ---------------------------------------------------------------------------
_FT_STATE="INIT"
DEPLOY_LOG_FILE="${DEPLOY_LOG_FILE:-/var/log/api/deploy.log}"
LOG_DIR="$(dirname "$DEPLOY_LOG_FILE")"
if ! mkdir -p "$LOG_DIR" 2>/dev/null; then
    LOG_DIR="$HOME/api/logs"
    DEPLOY_LOG_FILE="$LOG_DIR/deploy.log"
    mkdir -p "$LOG_DIR"
fi

_ft_log() {
    { set +x; } 2>/dev/null
    local entry
    entry=$(printf '[DEPLOY] deploy_id=%s ts=%s state=%s %s' \
        "$DEPLOY_ID" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$_FT_STATE" "$*")
    printf '%s\n' "$entry" | tee -a "$DEPLOY_LOG_FILE" >&2
    if [ "${DEBUG:-false}" = "true" ]; then set -x; fi
}

_ft_state() {
    { set +x; } 2>/dev/null
    _FT_STATE="$1"; shift
    printf '[DEPLOY] deploy_id=%s ts=%s state=%s %s\n' \
        "$DEPLOY_ID" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$_FT_STATE" "$*" >&2
    if [ "${DEBUG:-false}" = "true" ]; then set -x; fi
}

_ft_error() {
    { set +x; } 2>/dev/null
    local entry
    entry=$(printf '[ERROR] deploy_id=%s ts=%s state=%s %s' \
        "$DEPLOY_ID" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$_FT_STATE" "$*")
    printf '%s\n' "$entry" | tee -a "$DEPLOY_LOG_FILE" >&2
    if [ "${DEBUG:-false}" = "true" ]; then set -x; fi
}

_ft_trap_err() {
    { set +x; } 2>/dev/null
    printf '[ERROR] deploy_id=%s ts=%s state=%s msg="unexpected failure at line %s"\n' \
        "$DEPLOY_ID" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$_FT_STATE" "$1" >&2
    if [ "${DEBUG:-false}" = "true" ]; then set -x; fi
}

_ft_exit() {
    local code="$1"; shift
    local duration=$(( $(date +%s) - START_TS ))
    if [ "$code" = 2 ]; then _FT_DEPLOY_RESULT="FAILED"; fi
    if [ "$MODE" = "recovery" ] && [ "$1" != "DEPLOY_FAILED_ROLLBACK" ]; then
        _ft_state "DEPLOY_FAILED_FATAL" "recovery_failure=$* duration_sec=$duration deploy_result=FAILED"
        exit 2
    fi
    _ft_state "$@" "duration_sec=$duration deploy_result=$_FT_DEPLOY_RESULT"
    exit "$code"
}

# ---------------------------------------------------------------------------
# PHASE TIMING
# ---------------------------------------------------------------------------
_ft_phase_start() { eval "_${1}_START=\$(date +%s)"; }
_ft_phase_end() {
    local phase="$1"
    local start_var="_${phase}_START"
    local start_ts=${!start_var:-0}
    if [ "$start_ts" -gt 0 ]; then
        _ft_log "msg='phase_complete' phase=$phase duration_sec=$(( $(date +%s) - start_ts ))"
    fi
}

# ---------------------------------------------------------------------------
# SYSTEM SNAPSHOT (emitted on unrecoverable failure)
# ---------------------------------------------------------------------------
_ft_snapshot() {
    { set +x; } 2>/dev/null
    printf '[DEPLOY] -- SYSTEM SNAPSHOT ----------------------------------------\n' >&2
    printf '[DEPLOY]   slot_file  = %s\n' \
        "$(cat "${ACTIVE_SLOT_FILE:-/var/lib/fieldtrack/active-slot}" 2>/dev/null || echo 'MISSING')" >&2
    printf '[DEPLOY]   backup_file = %s\n' \
        "$(cat "${SLOT_BACKUP_FILE:-/var/lib/fieldtrack/active-slot.backup}" 2>/dev/null || echo 'MISSING')" >&2
    printf '[DEPLOY]   nginx_upstream = %s\n' \
        "$(grep -oE 'http://(api-blue|api-green):3000' \
            "${NGINX_CONF:-${INFRA_ROOT:-/opt/infra}/nginx/live/api.conf}" 2>/dev/null \
            | grep -oE 'api-blue|api-green' | head -1 || echo 'unreadable')" >&2
    printf '[DEPLOY]   containers =\n' >&2
    docker ps --format '[DEPLOY]     {{.Names}} -> {{.Status}} ({{.Ports}})' 1>&2 2>/dev/null \
        || printf '[DEPLOY]     (docker ps unavailable)\n' >&2
    printf '[DEPLOY] -----------------------------------------------------------\n' >&2
    if [ "${DEBUG:-false}" = "true" ]; then set -x; fi
}

# ---------------------------------------------------------------------------
# GITHUB ACTIONS SUMMARY (optional; unset outside GitHub Actions — must not trip set -u)
# ---------------------------------------------------------------------------
_ft_github_summary() {
    local status="$1" container="${2:-unknown}" image="${3:-unknown}" reason="${4:-}"
    if [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
        return 0
    fi
    {
        echo "### 🚀 Deployment Summary"
        echo "| Field | Value |"
        echo "|-------|-------|"
        echo "| Status | **$status** |"
        echo "| Deploy ID | \`$DEPLOY_ID\` |"
        echo "| Duration | $(($(date +%s) - START_TS))s |"
        echo "| Active Container | \`$container\` |"
        echo "| Image SHA | \`${image:0:12}...\` |"
        [ -n "$reason" ] && echo "| Reason | $reason |"
        echo "| Timestamp | $(date -u +'%Y-%m-%d %H:%M:%S UTC') |"
    } >> "$GITHUB_STEP_SUMMARY"
}

_ft_final_state() {
    local active_container="$1" image_sha="$2" nginx_upstream
    nginx_upstream=$(_ft_nginx_upstream)
    _ft_log "msg='final_state' deploy_id=$DEPLOY_ID active=$active_container sha=${image_sha:0:12} nginx_upstream=$nginx_upstream"
}

# ---------------------------------------------------------------------------
# DOCKER HEALTH GATE
# ---------------------------------------------------------------------------
_ft_dump_container_health_json() {
    local name="$1"
    local json
    json=$(docker inspect "$name" --format '{{json .State.Health}}' 2>/dev/null || echo "{}")
    _ft_log "msg='State.Health (docker inspect)' container=$name json=$json"
}

_ft_wait_docker_health() {
    local name="$1" i=1 STATUS
    # Allow start-period (30s) + several intervals (10s) + retries — 45×2s ≈ 90s
    local max_attempts=45
    while [ "$i" -le "$max_attempts" ]; do
        STATUS=$(docker inspect --format='{{.State.Health.Status}}' "$name" 2>/dev/null || echo "none")
        case "$STATUS" in
            healthy)   _ft_log "msg='docker health check passed' container=$name"; return 0 ;;
            unhealthy)
                _ft_error "msg='docker health check failed' container=$name status=unhealthy"
                _ft_dump_container_health_json "$name"
                return 1
                ;;
            none)      _ft_error "msg='docker HEALTHCHECK not found — add HEALTHCHECK to Dockerfile; required for deploy gate' container=$name status=none"; return 1 ;;
        esac
        [ $(( i % 5 )) -eq 0 ] && _ft_log "msg='waiting for docker health' attempt=$i/$max_attempts status=$STATUS container=$name"
        sleep 2; i=$(( i + 1 ))
    done
    _ft_error "msg='docker health timeout' container=$name last_status=$STATUS"
    _ft_dump_container_health_json "$name"
    return 1
}

# ---------------------------------------------------------------------------
# IN-NETWORK CURL HELPERS (via curlimages/curl on api_network)
# ---------------------------------------------------------------------------
_ft_health_ok() {
    local response
    response=$(docker run --rm --network "$NETWORK" "$_FT_CURL_IMG" \
        -s --max-time 5 -w '\n%{http_code}' "$@" 2>/dev/null) || return 1
    [[ "$response" == *'"status":"ok"'*$'\n200' ]]
}

_ft_nginx_route_health_ok() {
    _ft_health_ok -k -H "Host: $API_HOSTNAME" "https://nginx/health"
}

_ft_maintenance_ok() {
    local response
    response=$(docker run --rm --network "$NETWORK" "$_FT_CURL_IMG" \
        -sk --max-time 5 -w '\n%{http_code}' -H "Host: $API_HOSTNAME" "https://nginx/health" 2>/dev/null) || return 1
    [[ "$response" == *'"status":"maintenance"'*$'\n503' ]]
}

# ---------------------------------------------------------------------------
# ENV LOADER (inlined)
# Avoids coupling deploy.sh to auxiliary scripts.
# ---------------------------------------------------------------------------
_ft_load_env() {
    ENV_FILE="$DEPLOY_ROOT/.env"
    if [ ! -f "$ENV_FILE" ]; then
        _ft_error "msg='required .env not found' path=$ENV_FILE"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=missing_env_file"
    fi

    set +x
    set -o allexport
    # shellcheck source=/dev/null
    source "$ENV_FILE"
    set +o allexport
    if [ "${DEBUG:-false}" = "true" ]; then set -x; fi

    if [ -z "${API_BASE_URL:-}" ]; then
        _ft_error "msg='API_BASE_URL missing in .env'"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=missing_api_base_url"
    fi
    if [ -z "${CORS_ORIGIN:-}" ]; then
        _ft_error "msg='CORS_ORIGIN missing in .env'"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=missing_cors_origin"
    fi

    API_HOSTNAME=$(echo "$API_BASE_URL" | sed -E 's|^https?://||' | cut -d'/' -f1)
    if [ -z "$API_HOSTNAME" ] || printf '%s' "$API_HOSTNAME" | grep -qE '[[:space:]/@?#]'; then
        _ft_error "msg='invalid API_HOSTNAME derived from API_BASE_URL' api_base_url=$API_BASE_URL derived=$API_HOSTNAME"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=invalid_api_hostname"
    fi
    export ENV_FILE API_HOSTNAME
}

# ---------------------------------------------------------------------------
# SILENT EXECUTION WRAPPERS
# ---------------------------------------------------------------------------
run() {
    if [ "${DEBUG:-false}" = "true" ]; then
        "$@"
    else
        local _out
        if ! _out=$("$@" 2>&1); then
            printf '[ERROR] Command failed: %s\n' "$*" >&2
            printf '%s\n' "$_out" >&2
            return 1
        fi
    fi
}

# ---------------------------------------------------------------------------
# SLOT DIRECTORY AND FILE MANAGEMENT
#
# Primary state dir: FIELDTRACK_STATE_DIR or /var/lib/fieldtrack (persistent).
# If that path exists but is root-owned (common after manual/bootstrap mkdir),
# we sudo chown it for the deploy user. If we still cannot write, fall back to
# $DEPLOY_ROOT/.fieldtrack (always user-writable) and migrate slot files once.
# ---------------------------------------------------------------------------
_ft_make_state_dir_writable() {
    local d="$1"
    if [ ! -d "$d" ]; then
        sudo mkdir -p "$d" 2>/dev/null || return 1
    fi
    if [ -w "$d" ]; then
        return 0
    fi
    sudo chown "$(id -un):$(id -gn)" "$d" 2>/dev/null || return 1
    sudo chmod u+rwx "$d" 2>/dev/null || true
    [ -w "$d" ]
}

_ft_migrate_state_from_var_lib_if_needed() {
    local legacy="/var/lib/fieldtrack"
    [ -n "${FIELDTRACK_STATE_DIR:-}" ] && return 0
    [ "$SLOT_DIR" = "$legacy" ] && return 0
    [ -f "$ACTIVE_SLOT_FILE" ] && return 0
    [ ! -r "$legacy/active-slot" ] && return 0
    _ft_log "msg='migrating active-slot from legacy path' from=$legacy/active-slot"
    cp -a "$legacy/active-slot" "$ACTIVE_SLOT_FILE" 2>/dev/null || true
    if [ -f "$legacy/active-slot.backup" ] && [ ! -f "$SLOT_BACKUP_FILE" ]; then
        cp -a "$legacy/active-slot.backup" "$SLOT_BACKUP_FILE" 2>/dev/null || true
    fi
    if [ -f "$legacy/last-good" ] && [ ! -f "$LAST_GOOD_FILE" ]; then
        cp -a "$legacy/last-good" "$LAST_GOOD_FILE" 2>/dev/null || true
    fi
}

_ft_init_fieldtrack_state() {
    local preferred="${FIELDTRACK_STATE_DIR:-/var/lib/fieldtrack}"
    SLOT_DIR="$preferred"
    if ! _ft_make_state_dir_writable "$SLOT_DIR"; then
        SLOT_DIR="$DEPLOY_ROOT/.fieldtrack"
        mkdir -p "$SLOT_DIR"
        _ft_log "msg='preferred state dir not writable; using DEPLOY_ROOT fallback' preferred=$preferred fallback=$SLOT_DIR user=$(id -un)"
    fi
    ACTIVE_SLOT_FILE="$SLOT_DIR/active-slot"
    SLOT_BACKUP_FILE="$SLOT_DIR/active-slot.backup"
    # Shared with infra/scripts/nginx-sync.sh, independent of deployment-state
    # directory fallbacks. Both controllers must resolve this to the same file.
    LOCK_FILE="${FIELDTRACK_ROUTING_LOCK_FILE:-${INFRA_ROOT:-/opt/infra}/nginx/live/.fieldtrack-routing.lock}"
    SNAP_DIR="$SLOT_DIR"
    LAST_GOOD_FILE="$SNAP_DIR/last-good"
}

_ft_ensure_slot_dir() {
    if [ ! -d "$SLOT_DIR" ]; then
        mkdir -p "$SLOT_DIR" 2>/dev/null || sudo mkdir -p "$SLOT_DIR"
        sudo chown "$(id -un):$(id -gn)" "$SLOT_DIR" 2>/dev/null || true
    fi
    if [ ! -w "$SLOT_DIR" ]; then
        _ft_log "level=ERROR msg='slot directory not writable' path=$SLOT_DIR user=$(id -un)"
        return 1
    fi
    return 0
}

_ft_ensure_slot_backup_dir() {
    local backup_dir
    backup_dir="$(dirname "$SLOT_BACKUP_FILE")"
    if [ ! -d "$backup_dir" ]; then
        sudo mkdir -p "$backup_dir" 2>/dev/null || mkdir -p "$backup_dir" || true
        sudo chown "$(id -un):$(id -gn)" "$backup_dir" 2>/dev/null || true
    fi
}

_ft_validate_slot() {
    case "$1" in
        blue|green) return 0 ;;
        *) _ft_log "level=ERROR msg='invalid slot value' slot='${1:0:80}'"; return 1 ;;
    esac
}

_ft_write_slot() {
    local slot="$1"
    _ft_validate_slot "$slot" || return 1
    _ft_ensure_slot_dir || _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=slot_dir_not_writable"
    local tmp
    tmp=$(mktemp "${SLOT_DIR}/active-slot.XXXXXX")
    printf '%s\n' "$slot" > "$tmp"
    mv "$tmp" "$ACTIVE_SLOT_FILE"
    _ft_log "msg='slot file updated (atomic)' slot=$slot"
    # Mirror to persistent backup (survives reboots — /var/run is tmpfs)
    _ft_ensure_slot_backup_dir
    local btmp
    btmp=$(mktemp "$(dirname "$SLOT_BACKUP_FILE")/slot-backup.XXXXXX")
    printf '%s\n' "$slot" > "$btmp"
    mv "$btmp" "$SLOT_BACKUP_FILE"
    _ft_log "msg='slot backup updated' slot=$slot path=$SLOT_BACKUP_FILE"
}

# ---------------------------------------------------------------------------
# DEPLOYMENT LOCK
# ---------------------------------------------------------------------------
_ft_acquire_lock() {
    _ft_ensure_slot_dir || _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=slot_dir_not_writable"
    mkdir -p "$(dirname "$LOCK_FILE")" || _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=routing_lock_dir_not_writable"
    _ft_log "msg='acquiring deployment lock' pid=$$ file=$LOCK_FILE"
    exec 200>"$LOCK_FILE"
    if ! flock -n 200; then
        _ft_log "level=ERROR msg='another deployment already in progress -- aborting' pid=$$"
        exit 1
    fi
    _ft_log "msg='deployment lock acquired' pid=$$ file=$LOCK_FILE"
    trap '_ft_on_exit "$?"' EXIT
    _ft_migrate_state_from_var_lib_if_needed
}

_ft_on_exit() {
    if [ "$1" -ne 0 ] && [ "$SWITCH_PENDING" = true ]; then
        _recover_switch "unexpected_switch_failure"
    fi
    { set +x; } 2>/dev/null
    printf '[DEPLOY] ts=%s state=%s msg="releasing deployment lock" pid=%s\n' \
        "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$_FT_STATE" "$$" >&2
    exec 200>&- 2>/dev/null || true
    if [ "${DEBUG:-false}" = "true" ]; then set -x; fi
}

# ===========================================================================
# PHASE FUNCTIONS
# ===========================================================================

# ---------------------------------------------------------------------------
# preflight — load env, validate contract, port-leak guard
# ---------------------------------------------------------------------------
preflight() {
    _ft_state "PRE_FLIGHT" "msg='loading and validating environment'"

    local last_good
    last_good=$(cat "$LAST_GOOD_FILE" 2>/dev/null || echo "none")
    _ft_log "msg='startup recovery info' last_good=$last_good"

    _ft_load_env

    _ft_log "msg='environment loaded' api_hostname=$API_HOSTNAME"

    # GLOBAL PORT-LEAK GUARD — api containers MUST NOT bind host ports
    local leaks
    leaks=$(docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null \
        | grep -E '^api-(blue|green)' \
        | grep -E '(0\.0\.0\.0:|127\.0\.0\.1:)[0-9]+->') || true
    if [ -n "${leaks:-}" ]; then
        _ft_log "level=ERROR msg='API container has host port bindings — forbidden' leaks=${leaks}"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=api_port_leak_detected"
    fi
    _ft_log "msg='port-leak guard passed'"
}

# ---------------------------------------------------------------------------
# Infra nginx directories — deploy must write live + backup (not root-only /opt)
# ---------------------------------------------------------------------------
_ft_ensure_infra_nginx_dirs() {
    local d
    for d in "$NGINX_LIVE_DIR" "$NGINX_BACKUP_DIR"; do
        if [ ! -d "$d" ]; then
            _ft_log "msg='nginx dir missing, creating' path=$d"
            if ! sudo mkdir -p "$d" 2>/dev/null; then
                _ft_log "level=ERROR msg='cannot create nginx directory' path=$d"
                return 1
            fi
        fi
        if [ ! -w "$d" ]; then
            _ft_log "msg='nginx dir not writable; fixing ownership' path=$d user=$(id -un)"
            sudo chown "$(id -un):$(id -gn)" "$d" 2>/dev/null || true
            sudo chmod u+rwx "$d" 2>/dev/null || true
        fi
        if [ ! -w "$d" ]; then
            _ft_log "level=ERROR msg='nginx directory not writable after chown' path=$d user=$(id -un)"
            return 1
        fi
    done

    # Live config file writability guard: self-heal root ownership if watchdog or manual run touched it
    if [ -f "$NGINX_CONF" ] && [ ! -w "$NGINX_CONF" ]; then
        _ft_log "msg='nginx live conf not writable; fixing ownership' path=$NGINX_CONF user=$(id -un)"
        sudo chown "$(id -un):$(id -gn)" "$NGINX_CONF" 2>/dev/null || true
        sudo chmod 644 "$NGINX_CONF" 2>/dev/null || true
    fi
    if [ -f "$NGINX_CONF" ] && [ ! -w "$NGINX_CONF" ]; then
        _ft_log "level=ERROR msg='nginx live conf not writable after chown' path=$NGINX_CONF user=$(id -un)"
        return 1
    fi
    return 0
}

# ---------------------------------------------------------------------------
# _ft_restore_nginx_conf — atomic restore from backup with correct permissions
# ---------------------------------------------------------------------------
_ft_restore_nginx_conf() {
    local src="$1"
    if [ ! -f "$src" ]; then
        _ft_log "level=ERROR msg='backup config file not found' path=$src"
        return 1
    fi
    local rtmp
    rtmp="$(mktemp "${NGINX_LIVE_DIR}/.api-nginx-restore.XXXXXX")" || return 1
    cp "$src" "$rtmp" || return 1
    chmod 644 "$rtmp" || return 1
    mv -f "$rtmp" "$NGINX_CONF"
}

# ---------------------------------------------------------------------------
# ensure_network — create api_network if absent (idempotent)
# ---------------------------------------------------------------------------
ensure_network() {
    docker network create --driver bridge "$NETWORK" 2>/dev/null \
        && _ft_log "msg='api_network created'" \
        || _ft_log "msg='api_network already exists'"
    _ft_ensure_infra_nginx_dirs || _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=infra_nginx_dirs_not_writable"
}

# ---------------------------------------------------------------------------
# ensure_nginx — nginx MUST exist and be on api_network; hard fail otherwise
# ---------------------------------------------------------------------------
ensure_nginx() {
    if [ ! -d "$NGINX_LIVE_DIR" ]; then
        _ft_error "msg='infra not initialized' infra_root=$INFRA_ROOT required=$NGINX_LIVE_DIR"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=infra_not_initialized"
    fi
    if [ ! -d "$NGINX_BACKUP_DIR" ]; then
        _ft_error "msg='infra not initialized' infra_root=$INFRA_ROOT required=$NGINX_BACKUP_DIR"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=infra_not_initialized"
    fi
    if [ ! -f "$NGINX_CONF" ] || [ ! -r "$NGINX_CONF" ]; then
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=missing_live_nginx_config"
    fi
    if [ ! -f "$NGINX_TEMPLATE" ]; then
        _ft_error "msg='infra template missing' path=$NGINX_TEMPLATE"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=infra_template_missing"
    fi
    if [ ! -f "$INFRA_COMPOSE_NGINX" ]; then
        _ft_error "msg='infra compose file missing' path=$INFRA_COMPOSE_NGINX"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=infra_compose_nginx_missing"
    fi
    if [ ! -f "$INFRA_COMPOSE_REDIS" ]; then
        _ft_error "msg='infra compose file missing' path=$INFRA_COMPOSE_REDIS"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=infra_compose_redis_missing"
    fi

    if ! docker inspect nginx >/dev/null 2>&1; then
        _ft_error "msg='nginx container not found' infra_root=$INFRA_ROOT hint='docker compose -f $INFRA_COMPOSE_NGINX up -d'"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=nginx_missing"
    fi
    local net
    net=$(docker inspect nginx \
        --format='{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null || echo "")
    if ! echo "$net" | grep -q "$NETWORK"; then
        _ft_error "msg='nginx not on api_network' networks=${net}"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=nginx_not_on_api_network"
    fi
    _ft_log "msg='nginx guard passed' network=$NETWORK"
}

# ---------------------------------------------------------------------------
# pull_image — explicit pull; fails fast so docker run never races a pull
# ---------------------------------------------------------------------------
pull_image() {
    _ft_state "PULL_IMAGE" "msg='pulling container image' sha=$IMAGE_SHA"
    _ft_phase_start "PULL_IMAGE"
    if ! run timeout 120 docker pull "$IMAGE"; then
        _ft_log "level=ERROR msg='image pull failed' image=$IMAGE"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=image_pull_failed image=$IMAGE"
    fi
    if [[ "$RELEASE" == *@* ]]; then
        local revision
        if ! revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$IMAGE") \
            || [[ "$revision" != "$IMAGE_SHA" ]]; then
            _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=image_revision_mismatch image=$IMAGE"
        fi
    fi
    _ft_log "msg='image pulled' image=$IMAGE"
    _ft_phase_end "PULL_IMAGE"
}

# ---------------------------------------------------------------------------
# resolve_slot — determine ACTIVE/INACTIVE slots with full recovery
#
# Never retire the configured upstream because of stale slot metadata.
# In maintenance mode, use the state files and running container names.
#
# Sets globals: ACTIVE, ACTIVE_NAME, INACTIVE, INACTIVE_NAME
# ---------------------------------------------------------------------------
resolve_slot() {
    _ft_state "RESOLVE_SLOT" "msg='determining active slot'"
    _ft_ensure_slot_dir || _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=slot_dir_not_writable"

    local recovered_slot upstream
    upstream=$(_ft_nginx_upstream)
    recovered_slot="${upstream#api-}"

    if [ -z "$recovered_slot" ] && [ -f "$ACTIVE_SLOT_FILE" ]; then
        local val
        val=$(tr -d '[:space:]' < "$ACTIVE_SLOT_FILE")
        if [[ "$val" == *DEPLOY* ]] || [[ "$val" == *\[* ]]; then
            _ft_log "level=WARN msg='slot file contaminated — treating as corrupt' value=${val:0:80}"
        elif _ft_validate_slot "$val" 2>/dev/null; then
            _ft_log "msg='slot file read' slot=$val"
            recovered_slot="$val"
        fi
    fi

    # 2. Persistent backup slot file (survives /var/run tmpfs wipe on reboot)
    if [ -z "$recovered_slot" ] && [ -f "$SLOT_BACKUP_FILE" ]; then
        local bval
        bval=$(tr -d '[:space:]' < "$SLOT_BACKUP_FILE")
        if _ft_validate_slot "$bval" 2>/dev/null; then
            _ft_log "msg='recovered slot from backup file' slot=$bval file=$SLOT_BACKUP_FILE"
            recovered_slot="$bval"
        fi
    fi

    # 3. Last-known-good snapshot
    if [ -z "$recovered_slot" ] && [ -f "$LAST_GOOD_FILE" ]; then
        local lgval
        lgval=$(awk -F'[ =]' '/^slot=/{print $2; exit}' "$LAST_GOOD_FILE" 2>/dev/null)
        if _ft_validate_slot "$lgval" 2>/dev/null; then
            _ft_log "msg='recovered slot from last-good snapshot' slot=$lgval"
            recovered_slot="$lgval"
        fi
    fi

    # Container state when neither routing nor metadata identifies a slot.
    if [ -z "$recovered_slot" ]; then
        local blue_running=false green_running=false
        docker ps --format '{{.Names}}' 2>/dev/null | grep -q "^${BLUE_NAME}$"  && blue_running=true  || true
        docker ps --format '{{.Names}}' 2>/dev/null | grep -q "^${GREEN_NAME}$" && green_running=true || true

        if   [ "$blue_running" = "true" ] && [ "$green_running" = "false" ]; then
            recovered_slot="blue"; _ft_log "msg='recovery: only blue running'"
        elif [ "$green_running" = "true" ] && [ "$blue_running" = "false" ]; then
            recovered_slot="green"; _ft_log "msg='recovery: only green running'"
        elif [ "$blue_running" = "true" ] && [ "$green_running" = "true" ]; then
            _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=ambiguous_active_slot"
        else
            recovered_slot="green"
            _ft_log "msg='recovery: no containers running — first deploy, starting with blue' slot=green"
        fi
    fi

    _ft_validate_slot "$recovered_slot" || exit 1

    ACTIVE="$recovered_slot"
    if [ "$ACTIVE" = "blue" ]; then
        ACTIVE_NAME=$BLUE_NAME; INACTIVE="green"; INACTIVE_NAME=$GREEN_NAME
    else
        ACTIVE_NAME=$GREEN_NAME; INACTIVE="blue";  INACTIVE_NAME=$BLUE_NAME
    fi

    _ft_log "msg='slot resolved' active=$ACTIVE active_name=$ACTIVE_NAME inactive=$INACTIVE inactive_name=$INACTIVE_NAME"

    if [ -n "$upstream" ]; then
        return 0
    fi
    if [ "$ACTIVE" = "green" ] && ! docker inspect api-green >/dev/null 2>&1; then
        if docker inspect api-blue >/dev/null 2>&1; then
            _ft_log "msg='slot repair: green missing but blue running → switching to blue'"
            ACTIVE="blue"; ACTIVE_NAME=$BLUE_NAME; INACTIVE="green"; INACTIVE_NAME=$GREEN_NAME
        fi
    elif [ "$ACTIVE" = "blue" ] && ! docker inspect api-blue >/dev/null 2>&1; then
        if docker inspect api-green >/dev/null 2>&1; then
            _ft_log "msg='slot repair: blue missing but green running → switching to green'"
            ACTIVE="green"; ACTIVE_NAME=$GREEN_NAME; INACTIVE="blue"; INACTIVE_NAME=$BLUE_NAME
        fi
    fi
    _ft_validate_slot "$ACTIVE" || exit 1
}

# ---------------------------------------------------------------------------
# idempotency_check — skip deploy if target SHA already running + healthy
# ---------------------------------------------------------------------------
idempotency_check() {
    _ft_state "IDEMPOTENCY" "msg='checking if target SHA already deployed' sha=$IMAGE_SHA"
    local running_image
    running_image=$(docker inspect --format '{{.Config.Image}}' "$ACTIVE_NAME" 2>/dev/null || echo "")
    if [ "$running_image" = "$IMAGE" ] && [ "$(_ft_nginx_upstream)" = "$ACTIVE_NAME" ]; then
        if _ft_health_ok "http://$ACTIVE_NAME:$APP_PORT/health" && _ft_nginx_route_health_ok; then
            if [ ! -f "$ACTIVE_SLOT_FILE" ] || [ "$(<"$ACTIVE_SLOT_FILE")" != "$ACTIVE" ] \
                || [ ! -s "$DEPLOY_HISTORY" ] || [ "$(head -n 1 "$DEPLOY_HISTORY")" != "$RELEASE" ]; then
                _record_release "$ACTIVE" "$ACTIVE_NAME"
            fi
            _ft_log "msg='target SHA already running and healthy — nothing to do' container=$ACTIVE_NAME"
            _ft_final_state "$ACTIVE_NAME" "$IMAGE_SHA"
            _ft_github_summary "✅ IDEMPOTENT (no change)" "$ACTIVE_NAME" "$IMAGE_SHA" "SHA already deployed"
            _FT_DEPLOY_RESULT="NO_OP"
            _ft_exit 0 "DEPLOY_SUCCESS" "reason=idempotent_noop sha=$IMAGE_SHA"
        fi
        _ft_log "msg='SHA matches but container not healthy — proceeding' container=$ACTIVE_NAME"
    else
        _ft_log "msg='SHA differs — proceeding' running=${running_image:-none} target=$IMAGE"
    fi
}

# ---------------------------------------------------------------------------
# start_inactive — start new container on api_network (no host ports)
# ---------------------------------------------------------------------------
start_inactive() {
    _ft_state "START_INACTIVE" "msg='starting inactive container' name=$INACTIVE_NAME"

    # Rename any stale container for audit trail (graceful rename→purge later)
    if docker ps -a --format '{{.Names}}' | grep -Eq "^${INACTIVE_NAME}$"; then
        _ft_log "msg='renaming stale container' name=$INACTIVE_NAME"
        docker stop --time 10 "$INACTIVE_NAME" 2>/dev/null || true
        local ts
        ts=$(date +%s)
        docker rename "$INACTIVE_NAME" "${INACTIVE_NAME}-old-${ts}" 2>/dev/null \
            || docker rm "$INACTIVE_NAME"
    fi

    local cid
    cid=$(timeout 60 docker run -d \
        --name "$INACTIVE_NAME" \
        --network "$NETWORK" \
        --restart unless-stopped \
        --memory "${API_MEMORY_LIMIT:-512m}" \
        --cpus   "${API_CPU_LIMIT:-1.0}" \
        --label "api.sha=$IMAGE_SHA" \
        --label "api.slot=$INACTIVE" \
        --label "api.deploy_id=$DEPLOY_ID" \
        --env-file "$ENV_FILE" \
        "$IMAGE" 2>&1) || {
        printf '%s\n' "$cid" >&2
        _ft_error "msg='container start failed' name=$INACTIVE_NAME"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=container_start_failed"
    }
    _ft_log "msg='container started' name=$INACTIVE_NAME"

    # Image immutability check
    local actual
    actual=$(docker inspect --format '{{.Config.Image}}' "$INACTIVE_NAME" 2>/dev/null || echo "")
    if [ "$actual" != "$IMAGE" ]; then
        _ft_log "level=ERROR msg='image immutability check failed' expected=$IMAGE actual=${actual:-unknown}"
        docker logs "$INACTIVE_NAME" --tail 50 >&2 || true
        docker stop --time 10 "$INACTIVE_NAME" 2>/dev/null || true
        docker rm "$INACTIVE_NAME" || true
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=image_immutability_check_failed"
    fi
    _ft_log "msg='image immutability check passed'"
}

# ---------------------------------------------------------------------------
# health_check_internal — wait for /health=200 via in-network curl
# NO /ready usage. NO Redis/Supabase dependency.
# ---------------------------------------------------------------------------
health_check_internal() {
    _ft_state "HEALTH_CHECK_INTERNAL" "msg='waiting for container readiness'"
    _ft_phase_start "HEALTH_CHECK_INTERNAL"
    sleep 5

    local attempt=0
    while true; do
        attempt=$(( attempt + 1 ))
        if _ft_health_ok "http://$INACTIVE_NAME:$APP_PORT/health"; then
            _ft_log "msg='health check passed' endpoint=/health attempts=$attempt"
            break
        fi

        if ! docker ps --format '{{.Names}}' | grep -q "^${INACTIVE_NAME}$"; then
            _ft_log "level=ERROR msg='container exited unexpectedly' name=$INACTIVE_NAME"
            docker logs "$INACTIVE_NAME" --tail 100 >&2 || true
            docker stop --time 10 "$INACTIVE_NAME" 2>/dev/null || true
            docker rm "$INACTIVE_NAME" || true
            _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=new_container_crashed"
        fi

        if [ "$attempt" -ge "$MAX_HEALTH_ATTEMPTS" ]; then
            _ft_log "level=ERROR msg='health check timed out' attempts=$attempt"
            docker logs "$INACTIVE_NAME" --tail 100 >&2 || true
            docker stop --time 10 "$INACTIVE_NAME" 2>/dev/null || true
            docker rm "$INACTIVE_NAME" || true
            _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=health_timeout attempts=$attempt"
        fi

        [ $(( attempt % 10 )) -eq 0 ] && _ft_log "msg='still waiting' attempt=$attempt/$MAX_HEALTH_ATTEMPTS"
        sleep $(( HEALTH_INTERVAL + RANDOM % 3 ))
    done

    _ft_phase_end "HEALTH_CHECK_INTERNAL"

    # Docker HEALTHCHECK gate (must be healthy, not just starting)
    if ! _ft_wait_docker_health "$INACTIVE_NAME"; then
        docker logs "$INACTIVE_NAME" --tail 50 >&2 || true
        docker stop --time 10 "$INACTIVE_NAME" 2>/dev/null || true
        docker rm "$INACTIVE_NAME" || true
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=docker_health_failed"
    fi
}

_ft_nginx_upstream() {
    sed -nE 's@^[^#]*http://(api-(blue|green)):3000.*$@\1@p' "$NGINX_CONF" | head -n 1
}

# ---------------------------------------------------------------------------
# switch_nginx — render config, test and reload; publish the slot after verification
# ---------------------------------------------------------------------------
switch_nginx() {
    _ft_state "SWITCH_NGINX" "msg='switching nginx upstream' container=$INACTIVE_NAME"
    _ft_phase_start "SWITCH_NGINX"
    sleep 2  # brief stabilization window before touching nginx

    _ft_ensure_infra_nginx_dirs || _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=infra_nginx_dirs_not_writable"
    local tmp
    NGINX_BACKUP="$NGINX_BACKUP_DIR/api.conf.bak.$(date +%s%N)"
    tmp="$(mktemp "${NGINX_LIVE_DIR}/.api-nginx.XXXXXX")"

    # Pre-reload gate — one final health probe before writing nginx config
    if ! _ft_health_ok "http://$INACTIVE_NAME:$APP_PORT/health"; then
        _ft_log "level=ERROR msg='pre-reload gate failed' container=$INACTIVE_NAME"
        docker logs "$INACTIVE_NAME" --tail 50 >&2 || true
        docker stop --time 10 "$INACTIVE_NAME" 2>/dev/null || true
        docker rm "$INACTIVE_NAME" || true
        rm -f "$tmp"
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=pre_reload_gate_failed"
    fi

    sed \
        -e "s|__ACTIVE_CONTAINER__|$INACTIVE_NAME|g" \
        -e "s|__API_HOSTNAME__|$API_HOSTNAME|g" \
        "$NGINX_TEMPLATE" > "$tmp"
    chmod 644 "$tmp"

    if ! cp "$NGINX_CONF" "$NGINX_BACKUP"; then
        rm -f "$tmp"
        _discard_candidate
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=nginx_backup_failed"
    fi
    mv -f "$tmp" "$NGINX_CONF"
    SWITCH_PENDING=true

    # nginx network guard before every reload
    local net
    net=$(docker inspect nginx \
        --format='{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null || echo "")
    if ! echo "$net" | grep -q "$NETWORK"; then
        _ft_log "level=ERROR msg='nginx not on api_network at reload time' networks=${net}"
        _recover_switch "nginx_network_mismatch"
    fi

    local test_out
    test_out=$(docker exec nginx nginx -t 2>&1) || {
        printf '%s\n' "$test_out" >&2
        _ft_log "level=ERROR msg='nginx config test failed — restoring backup'"
        _recover_switch "nginx_config_test_failed"
    }

    # A lost response to reload does not prove nginx ignored the signal.
    _FT_DEPLOY_RESULT="RELOAD_REQUESTED"
    docker exec nginx nginx -s reload >/dev/null 2>&1 \
        || _recover_switch "nginx_reload_failed"
    _FT_DEPLOY_RESULT="SWITCHED"
    _ft_log "msg='nginx reloaded (once)' upstream=$INACTIVE_NAME:$APP_PORT"

    # nginx reload is asynchronous — worker processes need time to pick up new config
    sleep 3
    _ft_log "msg='nginx settling window complete'"

    # Upstream sanity: live config must match INACTIVE_NAME
    local actual_upstream
    actual_upstream=$(_ft_nginx_upstream)
    if [ "$actual_upstream" != "$INACTIVE_NAME" ]; then
        _ft_log "level=ERROR msg='nginx upstream sanity failed' expected=$INACTIVE_NAME actual=${actual_upstream:-unreadable}"
        _recover_switch "nginx_upstream_mismatch"
    fi
    _ft_log "msg='nginx upstream sanity passed' container=$INACTIVE_NAME"

    _ft_log "msg='TRAFFIC_SWITCH' active=$INACTIVE_NAME sha=$IMAGE_SHA deploy_id=$DEPLOY_ID deploy_result=SWITCHED"
    _ft_phase_end "SWITCH_NGINX"
}

# ---------------------------------------------------------------------------
# Verify both paths before committing any slot or history changes.
# ---------------------------------------------------------------------------
verify_routing() {
    _ft_state "HEALTH_CHECK_PUBLIC" "msg='validating nginx routing + backend health'"
    sleep $(( RANDOM % 3 + 5 ))  # nginx warm-up

    _wait_for_route || _recover_switch "post_switch_routing_failed"
    _ft_health_ok "http://$INACTIVE_NAME:$APP_PORT/health" || _recover_switch "post_switch_upstream_failed"
    _ft_state "STABILITY_CHECK" "msg='post-switch stability check'"
    _ft_phase_start "STABILITY_CHECK"
    sleep 5
    _ft_nginx_route_health_ok || _recover_switch "stability_check_failed"
    _ft_health_ok "http://$INACTIVE_NAME:$APP_PORT/health" || _recover_switch "upstream_regressed"
    _ft_phase_end "STABILITY_CHECK"
    SWITCH_PENDING=false
}

_wait_for_route() {
    local attempt probe="${1:-_ft_nginx_route_health_ok}"
    for attempt in 1 2 3 4 5; do
        "$probe" && return 0
        if [ "$attempt" -lt 5 ]; then sleep $(( RANDOM % 2 + 2 )); fi
    done
    return 1
}

_discard_candidate() {
    if ! docker rm -f "$INACTIVE_NAME" >/dev/null; then
        _ft_error "msg='failed to remove inactive candidate' container=$INACTIVE_NAME"
        _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=candidate_cleanup_failed"
    fi
}

_recover_switch() {
    local reason="$1" last_good
    SWITCH_PENDING=false
    _ft_state "ROLLBACK" "reason=$reason"
    _ft_snapshot
    if ! _ft_restore_nginx_conf "$NGINX_BACKUP"; then
        _FT_DEPLOY_RESULT="FAILED"
        _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=nginx_backup_restore_failed"
    fi
    if [ "$_FT_DEPLOY_RESULT" = "FAILED_PRE_SWITCH" ]; then
        _discard_candidate
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=$reason"
    fi
    # Do not remove a potentially live container if nginx cannot be restored.
    if ! docker exec nginx nginx -t || ! docker exec nginx nginx -s reload; then
        _FT_DEPLOY_RESULT="FAILED"
        _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=nginx_restore_reload_failed"
    fi
    sleep 3
    if [ "$BOOTSTRAP" = true ] || grep -Fq '"status":"maintenance"' "$NGINX_BACKUP"; then
        _wait_for_route _ft_maintenance_ok || _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=maintenance_not_restored"
        _FT_DEPLOY_RESULT="RESTORED"
        _discard_candidate
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=$reason maintenance_restored=true"
    fi
    if _ft_health_ok "http://$ACTIVE_NAME:$APP_PORT/health"; then
        _wait_for_route || _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=restored_route_unhealthy"
        _FT_DEPLOY_RESULT="RESTORED"
        _discard_candidate
        _ft_exit 1 "DEPLOY_FAILED_SAFE" "reason=$reason active_healthy=true"
    fi

    # The failed image has not entered history. Reinstall line 1 once, using
    # the same routing lock and the same inactive slot, not rollback's line 2.
    if [ "$MODE" != "deploy" ] || [ ! -s "$DEPLOY_HISTORY" ]; then
        _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=no_recovery_target"
    fi
    last_good=$(head -n 1 "$DEPLOY_HISTORY")
    MODE="recovery"
    if [[ "$last_good" = "$RELEASE" ]] || ! select_release "$last_good"; then
        _ft_exit 2 "DEPLOY_FAILED_FATAL" "reason=invalid_recovery_target"
    fi
    _FT_DEPLOY_RESULT="FAILED_PRE_SWITCH"
    _ft_log "msg='reinstalling last successful image' sha=$IMAGE_SHA"
    pull_image
    _discard_candidate
    deploy_candidate
    _FT_DEPLOY_RESULT="RESTORED"
    _ft_exit 1 "DEPLOY_FAILED_ROLLBACK" "reason=$reason recovered_sha=$last_good"
}

# ---------------------------------------------------------------------------
# cleanup_old — gracefully stop and rename the previously-active container
# ---------------------------------------------------------------------------
cleanup_old() {
    _ft_state "CLEANUP" "msg='stopping previous container' name=$ACTIVE_NAME"

    if ! docker ps --format '{{.Names}}' | grep -q "^$ACTIVE_NAME$"; then
        _ft_log "msg='previous container already gone — skipping cleanup' name=$ACTIVE_NAME"
        return 0
    fi

    docker stop --time 10 "$ACTIVE_NAME" 2>/dev/null || true
    local ts
    ts=$(date +%s)
    docker rename "$ACTIVE_NAME" "${ACTIVE_NAME}-old-${ts}" 2>/dev/null \
        || docker rm "$ACTIVE_NAME" || true
    _ft_log "msg='previous container stopped + renamed' name=$ACTIVE_NAME rename=${ACTIVE_NAME}-old-${ts}"
}

# ---------------------------------------------------------------------------
# A retry of a verified SHA can repair interrupted metadata writes.
# ---------------------------------------------------------------------------
_record_release() {
    local slot="$1" container="$2"
    _ft_state "RECORD_RELEASE" "slot=$slot sha=$IMAGE_SHA"
    _ft_write_slot "$slot"

    # Last-known-good snapshot (atomic)
    local snap_tmp
    snap_tmp=$(mktemp "${SNAP_DIR}/last-good.XXXXXX")
    printf 'slot=%s container=%s ts=%s\n' "$slot" "$container" "$(date -Iseconds)" > "$snap_tmp"
    mv "$snap_tmp" "$LAST_GOOD_FILE"

    # Deploy history (rolling, atomic)
    if [ ! -s "$DEPLOY_HISTORY" ] || [ "$(head -n 1 "$DEPLOY_HISTORY")" != "$RELEASE" ]; then
        local hist_tmp
        hist_tmp=$(mktemp "${DEPLOY_HISTORY}.XXXXXX")
        echo "$RELEASE" > "$hist_tmp"
        if [ -f "$DEPLOY_HISTORY" ]; then
            head -n $(( MAX_HISTORY - 1 )) "$DEPLOY_HISTORY" >> "$hist_tmp"
        fi
        mv "$hist_tmp" "$DEPLOY_HISTORY"
    fi
}

success() {
    _record_release "$INACTIVE" "$INACTIVE_NAME"
    cleanup_old
    find "$NGINX_BACKUP_DIR" -maxdepth 1 -regextype posix-extended -type f \
        -regex '.*/api\.conf\.bak\.[0-9]{10}([0-9]{9})?' -printf '%f\n' \
        | sort -r | tail -n +6 | while IFS= read -r backup; do
            rm -- "$NGINX_BACKUP_DIR/$backup" || exit 1
        done || _ft_log "level=WARN msg='nginx backup pruning failed'"

    # Zombie purge
    _ft_log "msg='running zombie purge'"
    docker ps -a --format '{{.Names}}' \
        | grep -E '^api-(blue|green)-old-[0-9]+$' \
        | xargs -r docker rm -f 2>/dev/null || true

    _ft_final_state "$INACTIVE_NAME" "$IMAGE_SHA"
    if [ "$MODE" != "recovery" ]; then
        _ft_github_summary "✅ SUCCESS" "$INACTIVE_NAME" "$IMAGE_SHA"
    fi
}

deploy_candidate() {
    start_inactive
    health_check_internal
    switch_nginx
    verify_routing
    success
}

# ---------------------------------------------------------------------------
# main — full blue-green deploy flow
# ---------------------------------------------------------------------------
main() {
    _ft_log "msg='deploy started' mode=$MODE release=$RELEASE deploy_id=$DEPLOY_ID pid=$$ start_ts=$START_TS"

    preflight
    ensure_network
    ensure_nginx
    pull_image

    # BOOTSTRAP: first deploy when no api containers exist
    local containers
    containers=$(docker ps -a --format '{{.Names}}')
    if ! grep -Eq '^api-(blue|green)$' <<< "$containers"; then
        _ft_state "BOOTSTRAP" "msg='no api containers — first deploy'"
        BOOTSTRAP=true
        ACTIVE="green"; ACTIVE_NAME=$GREEN_NAME; INACTIVE="blue"; INACTIVE_NAME=$BLUE_NAME
    else
        resolve_slot
        idempotency_check
    fi

    deploy_candidate
    if [ "$BOOTSTRAP" = true ]; then
        _ft_exit 0 "BOOTSTRAP_SUCCESS" "slot=blue image=$IMAGE"
    fi
    _ft_exit 0 "DEPLOY_SUCCESS" "sha=$IMAGE_SHA container=$INACTIVE_NAME slot=$INACTIVE"
}

# ---------------------------------------------------------------------------
# rollback — restore previous SHA from deploy history
# ---------------------------------------------------------------------------
rollback() {
    _ft_log "msg='rollback initiated' mode=${MODE} auto=$AUTO_MODE"

    if [ ! -f "$DEPLOY_HISTORY" ] || [ ! -s "$DEPLOY_HISTORY" ]; then
        printf '[ERROR] No deployment history found: %s\n' "$DEPLOY_HISTORY" >&2
        exit 1
    fi

    mapfile -t HISTORY < "$DEPLOY_HISTORY"
    if [ "${#HISTORY[@]}" -lt 2 ]; then
        printf '[ERROR] Need at least two deployments to rollback (history has %d entries)\n' \
            "${#HISTORY[@]}" >&2
        exit 1
    fi

    local current_sha="${HISTORY[0]}"
    local previous_sha="${HISTORY[1]}"

    printf '=========================================\n'
    printf 'FieldTrack Rollback\n'
    printf '=========================================\n'
    printf 'Current deployment : %s\n' "$current_sha"
    printf 'Rollback target    : %s\n' "$previous_sha"
    printf '\n'

    printf 'Validating rollback image exists...\n'
    select_release "$previous_sha" || _ft_exit 2 "DEPLOY_FAILED_SAFE" "reason=invalid_rollback_target"
    if ! docker manifest inspect "$IMAGE" >/dev/null 2>&1; then
        printf '[ERROR] Rollback image not found in registry: %s\n' "$IMAGE" >&2
        exit 1
    fi
    printf '✓ Rollback image verified.\n\n'

    if [ "$AUTO_MODE" = "false" ]; then
        printf '⚠️  WARNING: This will replace the current deployment.\n'
        read -r -p "Continue with rollback? (yes/no): " REPLY
        if [[ ! $REPLY =~ ^[Yy][Ee][Ss]$ ]]; then
            printf 'Rollback cancelled.\n'
            exit 0
        fi
    else
        printf 'Non-interactive rollback mode.\n'
    fi

    printf '\nStarting rollback to: %s\n\n' "$previous_sha"
}

# ===========================================================================
# CONSTANTS (loaded after function definitions but before execution)
# ===========================================================================
DEPLOY_ROOT="${DEPLOY_ROOT:-$HOME/api}"
[ -d "$DEPLOY_ROOT" ] || { printf '[ERROR] DEPLOY_ROOT not found: %s\n' "$DEPLOY_ROOT" >&2; exit 1; }
INFRA_ROOT="${INFRA_ROOT:-/opt/infra}"

_ft_init_fieldtrack_state

BLUE_NAME="api-blue"
GREEN_NAME="api-green"
APP_PORT=3000
NETWORK="api_network"
_FT_CURL_IMG="curlimages/curl:8.7.1"

# SLOT_DIR, ACTIVE_SLOT_FILE, LOCK_FILE, etc. — set by _ft_init_fieldtrack_state()

NGINX_CONF="$INFRA_ROOT/nginx/live/api.conf"
NGINX_LIVE_DIR="$INFRA_ROOT/nginx/live"
NGINX_BACKUP_DIR="$INFRA_ROOT/nginx/backup"
NGINX_TEMPLATE="$INFRA_ROOT/nginx/api.conf"
INFRA_COMPOSE_NGINX="$INFRA_ROOT/docker-compose.nginx.yml"
INFRA_COMPOSE_REDIS="$INFRA_ROOT/docker-compose.redis.yml"
NGINX_BACKUP=""  # set inside switch_nginx()
SWITCH_PENDING=false

MAX_HISTORY=5
MAX_HEALTH_ATTEMPTS=40
HEALTH_INTERVAL=3

DEPLOY_HISTORY="$DEPLOY_ROOT/.deploy_history"

# ACTIVE/INACTIVE are set inside resolve_slot()
ACTIVE="" ACTIVE_NAME="" INACTIVE="" INACTIVE_NAME=""

# Both manual and automated releases use the same registry reference.
IMAGE=""
if [ "$MODE" = deploy ]; then
    if [ "$AUTO_MODE" = true ] || ! select_release "$RELEASE"; then
        echo "Expected <40-character commit>@sha256:<64-character manifest digest>" >&2
        exit 2
    fi
elif [ -n "$RELEASE" ]; then
    echo "Rollback uses deployment history, not a release argument" >&2
    exit 2
fi

# ===========================================================================
# ENTRY POINT
# ===========================================================================
_ft_log "msg='deploy.sh invoked' mode=$MODE auto=$AUTO_MODE sha=${IMAGE_SHA:-<none>} pid=$$"

_ft_acquire_lock
if [ "$MODE" = "rollback" ]; then
    rollback
fi
main
