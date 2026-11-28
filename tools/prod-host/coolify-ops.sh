#!/bin/bash
# Repository script (tools/prod-host/) of the development machine, since 28.11.2026
# (Qwen2API-skb, items 7 and 8): the Coolify operations of a rollout, as the wave-5
# script w5-coolify.sh of a volatile directory had them (sha256 of that file:
#   e69062564f6525a72a5a623facf19dafaa5b23584337d5afc0d3da15dedca627). It takes the API's token, its address and the application's
# uuid from coolify.sh of this directory — which has them from the environment.
# Read-only but for two modes, each behind CONFIRM=1: deploy and flags-off. The
# token is never printed, and a secret's value is not read.
#   bash coolify-ops.sh show            the key variables — their values, which are no secrets — and their flags; the production variables with build time on; the keys and flags of every production variable
#   bash coolify-ops.sh deploys [N]     the last deployments (read-only)
#   bash coolify-ops.sh deploy          POST /deploy {uuid, force:false} — no Stop (CONFIRM=1); prints the deployment's uuid
#   bash coolify-ops.sh wait <uuid>     wait for the deployment's end; print the phases of its log
#   bash coolify-ops.sh log <uuid>      the phases of the deployment's log
#   bash coolify-ops.sh flags-off KEY   PATCH the flags of an existing production variable only: is_runtime=true, is_buildtime=false
#                                      (CONFIRM=1; the value is not sent; starts no deployment; read again to confirm)
# What it writes goes to COOLIFY_OUT, by default $TMPDIR/qwen2api-coolify (or /tmp).
set -u
HELPER=${COOLIFY_HELPER:-$(cd "$(dirname "$0")" && pwd)/coolify.sh}
[ -r "$HELPER" ] || { echo "the helper is not there: $HELPER"; exit 2; }
. "$HELPER"
[ -n "${CT:-}" ] || { echo "no Coolify token — the helper said what is amiss"; exit 2; }
MODE=${1:-show}
ARG=${2:-}
OUT=${COOLIFY_OUT:-${TMPDIR:-/tmp}/qwen2api-coolify}
mkdir -p "$OUT"
KEYS='^(SIGNIN_PAGE_TOKEN_REFRESH|SIGNIN_AUTH_ORIGIN|SIGNIN_TOKEN_REFRESH_MIN_INTERVAL_MS|MAX_RESIDENT_PAGES|SIGNIN_FORGET_DELETES_PROFILE|SIGNIN_FORGET_GRACE_MS)$'
SHOW='.[] | select(.is_preview == false) | select(.key | test("'"$KEYS"'")) | [.key, (.value // "null"), "buildtime=" + (.is_buildtime | tostring), "runtime=" + (.is_runtime | tostring)] | @tsv'
ALLFLAGS='.[] | select(.is_preview == false) | [.key, "buildtime=" + (.is_buildtime | tostring), "runtime=" + (.is_runtime | tostring)] | @tsv'
envs() { curl -s -m 30 -H "Authorization: Bearer $CT" -H "Accept: application/json" "$CB/applications/$APP/envs"; }
buildtime_on() { envs | jq -r '[.[] | select(.is_preview == false) | select(.is_buildtime == true) | .key] | join(" ")'; }
one() { envs | jq -r "$SHOW" | grep "^$1"; }
phases() { # DEPLOYMENT_UUID -> строки журнала о фазах с отметкой времени, без цвета и без длинных значений
  curl -s -m 60 -H "Authorization: Bearer $CT" -H "Accept: application/json" "$CB/deployments/$1" \
    | jq -r '(.logs | if type == "string" then fromjson else . end)[] | select((.output // .command // "") | test("Removing old containers|New container started|Build step skipped|No build-time variables|Pulling & building|Starting deploy|Deployer finished|Rolling update|healthcheck|Healthy|failed|Error|Building image|Gracefully")) | "\(.timestamp // "") | \(.output // .command // "")"' \
    | sed -E 's/\x1b\[[0-9;]*m//g; s/[A-Za-z0-9+\/_-]{40,}/{redacted}/g'
}
case "$MODE" in
  show)
    date -u +"%Y-%m-%dT%H:%M:%SZ"
    envs | jq -r "$SHOW" | sort
    echo "production variables with build time on: $(buildtime_on)"
    echo "--- keys and flags of every production variable (no values):"
    envs | jq -r "$ALLFLAGS" | sort
    ;;
  deploys)
    coolify_app_deploys | head -n "${ARG:-4}"
    ;;
  deploy)
    [ "${CONFIRM:-}" = 1 ] || { echo "REFUSED: CONFIRM=1 is required"; exit 2; }
    R=$(curl -s -m 60 -X POST -H "Authorization: Bearer $CT" -H "Content-Type: application/json" -H "Accept: application/json" --data-binary "$(jq -n --arg u "$APP" '{uuid: $u, force: false}')" "$CB/deploy")
    echo "$(date -u +%H:%M:%SZ) POST /deploy {uuid, force:false} -> $(printf '%s' "$R" | jq -r '(.message // .error // "see file")' 2>/dev/null)"
    # Not deploy.json, which deploy-watch.sh writes to the same directory of another answer.
    printf '%s' "$R" > "$OUT/deploy-answer.json"
    printf '%s' "$R" | jq -r '.deployments[]? | .deployment_uuid // empty' 2>/dev/null | head -n 1
    ;;
  wait)
    [ -n "$ARG" ] || { echo "usage: wait <deployment uuid>"; exit 2; }
    t0=$(date +%s); LAST=""; N=-100
    while :; do
      S=$(curl -s -m 30 -H "Authorization: Bearer $CT" -H "Accept: application/json" "$CB/deployments/$ARG" | jq -r '.status // "unknown"' 2>/dev/null)
      NOW=$(( $(date +%s) - t0 ))
      if [ "$S" != "$LAST" ] || [ $((NOW - N)) -ge 60 ]; then echo "$(date -u +%H:%M:%SZ) +$NOW s status=$S"; LAST="$S"; N=$NOW; fi
      case "$S" in finished|failed|cancelled-by-user) break ;; esac
      [ "$NOW" -lt 2700 ] || { echo "gave up waiting after 2700 s"; exit 5; }
      sleep 10
    done
    echo "--- phases:"; phases "$ARG"
    ;;
  log)
    [ -n "$ARG" ] || { echo "usage: log <deployment uuid>"; exit 2; }
    phases "$ARG"
    ;;
  flags-off)
    [ "${CONFIRM:-}" = 1 ] || { echo "REFUSED: CONFIRM=1 is required"; exit 2; }
    case "$ARG" in ""|*[!A-Z0-9_]*) echo "usage: flags-off KEY"; exit 2 ;; esac
    echo "$(date -u +%H:%M:%SZ) before: $(one "$ARG")"
    BODY=$(jq -n --arg k "$ARG" '{key: $k, is_preview: false, is_runtime: true, is_buildtime: false}')
    RESP=$(printf '%s' "$BODY" | curl -s -m 30 -w '\n__CODE__%{http_code}' -X PATCH -H "Authorization: Bearer $CT" -H "Content-Type: application/json" -H "Accept: application/json" --data-binary @- "$CB/applications/$APP/envs")
    C=${RESP##*__CODE__}; JSON=${RESP%$'\n'__CODE__*}
    echo "$(date -u +%H:%M:%SZ) PATCH /applications/<uuid>/envs (key=$ARG, flags only: is_preview=false, is_runtime=true, is_buildtime=false) -> HTTP $C (Coolify 4.7.6 answers 201)"
    echo "answer: $(printf '%s' "$JSON" | jq -r 'if type == "object" then ([.key, "buildtime=" + (.is_buildtime | tostring), "runtime=" + (.is_runtime | tostring)] | join(" ")) else (.message // .error // "no object") end' 2>/dev/null)"
    sleep 2
    AFTER=$(one "$ARG")
    echo "after:  $AFTER"
    { [ "$C" = 201 ] || [ "$C" = 200 ]; } && printf '%s' "$AFTER" | grep -q "buildtime=false" && printf '%s' "$AFTER" | grep -q "runtime=true" \
      && echo "RESULT: stored as asked (runtime-only); no deploy needed" || { echo "RESULT: NOT confirmed — read again before going on"; exit 4; }
    ;;
  *) echo "unknown mode $MODE"; exit 2 ;;
esac
