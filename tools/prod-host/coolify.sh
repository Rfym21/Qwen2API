#!/bin/bash
# Repository helper (tools/prod-host/) since 28.11.2026 (Qwen2API-skb, items 7 and 8):
# the private helper of the development machine, taken that day (sha256 of that
# file: 7f799a5e11fca7ddec4c24a652576fe32037c337e3fd28d158b9c6f06d5f6114), with what it held as literals taken out — for the
# repository is public. Every function is that helper's, byte for byte but for
# the one line of prod().
# Source this file: . tools/prod-host/coolify.sh — deploy-watch.sh and coolify-ops.sh do.
# Helpers for the Coolify API of the prod stack. Four values come from the
# environment; without the first three this file says what is amiss and returns
# with 2, and the script that sourced it stops on its own check of the token:
#   COOLIFY_TOKEN_FILE  a private file outside Git with a line "API Token: <token>":
#                       the token is read on every call and never printed; a secret's value is reported by its length only
#   COOLIFY_API         the address of the API, up to /api/v1
#   COOLIFY_APP         the application's uuid
#   PROD_HOST           the prod host as ssh takes it, root@<host> — prod() and its kin stop without it
# On the development machine the four are in a private file outside Git
# (docs_fork/, the runbook's «Скрипты хоста в репозитории»).
_need() { local value="${!1:-}"; [ -n "$value" ] || { echo "$1 is not set: $2" >&2; return 2; }; }
coolify_ready() {
    _need COOLIFY_TOKEN_FILE 'a private file outside Git with a line "API Token: <token>"' &&
        _need COOLIFY_API 'the address of the Coolify API, up to /api/v1' &&
        _need COOLIFY_APP "the application's uuid" || return 2
    [ -r "$COOLIFY_TOKEN_FILE" ] || { echo "COOLIFY_TOKEN_FILE is not readable: $COOLIFY_TOKEN_FILE" >&2; return 2; }
    CT=$(sed -n 's/^API Token: //p' "$COOLIFY_TOKEN_FILE")
    [ -n "$CT" ] || { echo 'no "API Token:" line in COOLIFY_TOKEN_FILE' >&2; return 2; }
    CB=$COOLIFY_API
    APP=$COOLIFY_APP
}
# Sourced, the file returns with what is amiss, and the script that sourced it stops on its own
# check of the token — an exit here would close an interactive shell too. Executed, it stops here.
coolify_ready || return $? 2>/dev/null || exit $?

_curl_json() { # METHOD PATH [BODY] -> response body
    curl -s -m 60 -X "$1" -H "Authorization: Bearer $CT" -H "Content-Type: application/json" \
        -H "Accept: application/json" ${3:+--data-binary "$3"} "$CB$2"
}
_curl_code() { # METHOD PATH [BODY] -> HTTP status code only
    curl -s -m 60 -o /dev/null -w "%{http_code}" -X "$1" -H "Authorization: Bearer $CT" \
        -H "Content-Type: application/json" -H "Accept: application/json" ${3:+--data-binary "$3"} "$CB$2"
}

coolify_env() { # KEY 0|1 -> uuid, value (secrets by length)
    curl -s -m 30 -H "Authorization: Bearer $CT" "$CB/applications/$APP/envs" | jq -r \
        --arg k "$1" --arg p "$2" '
        .[] | select(.key == $k and (.is_preview == ($p == "1")))
        | .uuid, (if (.key | test("KEY|TOKEN|SECRET|PASSWORD|PASS|ACCOUNTS"; "i"))
                  then (if ((.value // "") | length) > 0 then "<set,len=\((.value // "") | length)>" else "<empty>" end)
                  else ((.value // "null") | tostring) end)'
}
coolify_envs_masked() { # every env, secrets by length
    curl -s -m 30 -H "Authorization: Bearer $CT" "$CB/applications/$APP/envs" | jq -r \
        '.[] | [.key, (if (.is_preview|tostring)=="true" then "preview" else "prod" end),
               (if (.key | test("KEY|TOKEN|SECRET|PASSWORD|PASS|ACCOUNTS"; "i"))
                then (if ((.value // "") | length) > 0 then "<set,len=\((.value // "") | length)>" else "<empty>" end)
                else ((.value // "null") | tostring) end)] | @tsv' | sort
}
coolify_set() { # KEY VALUE 0|1 -> HTTP code (PATCH, production variable when 0)
    local body; body=$(jq -n --arg key "$1" --arg value "$2" --arg is_preview "$3" \
        '{key: $key, value: $value, is_preview: ($is_preview == "1")}')
    _curl_code PATCH "/applications/$APP/envs" "$body"
}
coolify_create() { # KEY VALUE 0|1 -> HTTP code (POST, production variable when 0)
    local body; body=$(jq -n --arg key "$1" --arg value "$2" --arg is_preview "$3" \
        # Coolify 4.7.6 defaults is_buildtime to true when the flag is absent, and a filled
        # build-time variable costs a full rebuild at every change of its value: stack
        # variables are runtime-only (Qwen2API-9x1).
        '{key: $key, value: $value, is_preview: ($is_preview == "1"), is_runtime: true, is_buildtime: false, is_literal: false, is_multiline: false, is_shown_once: false}')
    _curl_code POST "/applications/$APP/envs" "$body"
}
coolify_delete_env() { # ENV_UUID -> HTTP code
    _curl_code DELETE "/applications/$APP/envs/$1"
}
coolify_stop() { # Stop without the after-stop Docker cleanup
    _curl_json POST "/applications/$APP/stop" '{"docker_cleanup": false}'; echo; }
coolify_deploy() { _curl_json POST "/deploy" "$(jq -n --arg uuid "$APP" '{uuid: $uuid}')"; echo; }
coolify_status() { curl -s -m 30 -H "Authorization: Bearer $CT" "$CB/status?uuid=$APP"; echo; }
coolify_app_deploys() { # last deployments of the app
    curl -s -m 30 -H "Authorization: Bearer $CT" "$CB/deployments/applications/$APP" | jq -c \
        '(.deployments // []) | map({uuid: .deployment_uuid, created_at, status, webhook: .is_webhook, api: .is_api, force: .force_rebuild, restart_only})'
}
coolify_deploy_log() { # DEPLOYMENT_UUID -> log text (visible lines only)
    curl -s -m 60 -H "Authorization: Bearer $CT" "$CB/deployments/$1" | jq -r '(.logs | if type == "string" then fromjson else . end)[] | select(.hidden != true) | (.output // .command // "")' | sed -E 's/\x1b\[[0-9;]*m//g'
}

prod() { # command on the prod host
    ssh -o BatchMode=yes -o ConnectTimeout=10 "${PROD_HOST:?PROD_HOST is not set (root@<host of the prod>)}" "$@"
}
prod_stack() { # three containers of the stack: name | image tag | status
    prod 'docker ps -a --format "{{.Names}} | {{.Image}} | {{.Status}}" | grep -E "^(qwen2api|signin-worker|dnsproxy)-m04" | sort'
}
prod_app() { prod 'docker ps --format "{{.Names}}" | grep "^qwen2api-m04"'; }
prod_worker() { prod 'docker ps --format "{{.Names}}" | grep "^signin-worker-m04"'; }
