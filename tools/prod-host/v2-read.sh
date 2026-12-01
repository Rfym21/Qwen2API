#!/bin/bash
# Repository tool since 29.11.2026 (Qwen2API-94h): the two reading modes of the live-check scripts
# of wave 5, taken from a volatile directory of the development machine — w5-live.sh (sha256
# 5be9e652a2a33d152963d43d5860873891e0eedf8f4c37295aa6649635564edc) and w5-nch.sh (sha256
# b213a68a314d68c7e3ac6f11b482f37a50d543c5bb26b2c266075acfacb373c5), as they stood on 29.11.2026.
# The modes of theirs that send a request (req, n63, p1, p2, two; n1, n6, par) are left out: they
# were bound to the tasks of that wave and to a mark of their own, /root/.v2-w5-last.
# This copy differs from the originals by these comment lines; by the mask, which takes a local
# part of one or two characters too — the rule of every script here; and by what `count` leaves
# out: the prediction of the next account by the cycle #1, #2, #0 — an observation of 27–28.11,
# not a law — and the forget marks of the profiles.
# Since Qwen2API-056 (2026-11-30) a third reading mode, `retry`, taken from the volatile live-6qx.sh of
# 29.11.2026 (sha256 e155d9cdb1ffb4fa02adede2f7a02202e6c98e6d8d17f9da62c133c136072e63) as it stood that day
# — the passive reading of the image of Qwen2API-6qx. It differs from it by the mask, which is this script's
# own (the rule of every script here); by `--since`, given to docker logs when a time is; and by a section
# on the daily limit (Qwen2API-0mj), whose patterns are those of tools/egress-log-watch.js.
# Live reading of the prod stack, on the host: nothing is sent to the app or to qwen.ai, the
# stack is not touched, and what is printed is masked of account addresses, JWTs and a password
# in a URL. Before it was taken, the file was read for an address of a private range, an internal
# name, a key, a token, a uuid: none, but the name of the application, as in every script here.
# Runbook: docs/prod-hybrid-deploy.md, «Скрипты хоста в репозитории» — how a copy gets to the host.
#   bash /root/v2-read.sh count                                 the app's requests since its start, usage lines, streams in flight, the worker's health
#   bash /root/v2-read.sh window <since ISO> [n worker] [n app] the logs of both containers since the time, masked
#   bash /root/v2-read.sh retry [since ISO]                     the whole retries begun and delivered, and their lines; the daily limit; the refusals that reached the client
set -u
S=m04skwsg8kck8ckwkc04ssss
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy' | head -n 1)
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker | head -n 1)
mask() {
  sed -E 's/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g' \
    | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' \
    | sed -E 's/\x1b\[[0-9;]*m//g'
}
now() { date -u +%H:%M:%S.%3NZ; }
reqcount() { docker logs "$Q" 2>&1 | grep -a -c -E '发送聊天请求|发送图片视频请求'; }
HEALTH_JS=$(cat <<'JS'
const r = await fetch("http://signin-worker:3100/health")
const j = await r.json()
console.log("pages " + j.residentPages + "/" + j.maxResidentPages + ", sessions " + j.sessions + ", queue " + JSON.stringify(j.pageLoadQueue) + ", grace " + j.forgetGraceMs)
JS
)
health_q() { docker exec "$Q" bun -e "$HEALTH_JS" 2>&1 | cut -c1-200; }
quiet() { # in the last 10 minutes every stream the worker began has ended
  local L st al
  L=$(docker logs --since 10m "$W" 2>&1)
  st=$(printf '%s\n' "$L" | grep -a -c -E 'egress-stream [^ ]+ -> [0-9]{3}'); al=$(printf '%s\n' "$L" | grep -a -c 'egress-stream')
  if [ "$st" -gt $((al - st)) ]; then echo "NOT QUIET at $(now): $((st - (al - st))) stream(s) of the last 10 min have not ended"; return 1; fi
  echo "quiet at $(now): no stream of the last 10 min is in flight"
}

MODE=${1:-count}
case "$MODE" in
  count)
    K=$(reqcount); U=$(docker logs "$Q" 2>&1 | grep -a -c -E 'usage source=')
    echo "$(now) app requests since its start: $K | usage lines: $U"
    quiet; echo "health: $(health_q)"
    ;;
  window) # <since ISO> [n worker] [n app]
    SINCE=${2:?since ISO}
    echo "=== worker log since $SINCE"; docker logs --since "$SINCE" "$W" 2>&1 | mask | grep -a -E 'resident-|page-load|egress|renew|session|forget|token-refresh|signin-step|error|Error|request POST' | tail -n "${3:-80}"
    echo "=== app log since $SINCE"; docker logs --since "$SINCE" "$Q" 2>&1 | mask | grep -a -E 'UPLOAD|PARSER|REQUEST|CHAT\]|ERROR|WARN|V2SESSION|signin-worker|usage source|文件|附件|OSS|STS|parse|Agent|ACCOUNT|TOKEN' | tail -n "${4:-80}"
    ;;
  retry) # [since ISO]
    # The logs of both containers, masked, read once — since the time where one is given. Nothing is counted that
    # the application or the worker does not write; the patterns are the counter's (tools/egress-log-watch.js).
    # Since Qwen2API-056 (2026-12-01): a docker logs that refuses is said so, and ends the mode with 3 — its error
    # used to hide in the «app lines 1» of the first line, with the counts at zero and the code 0 —; the lines of
    # the retries are under a ceiling, V2_READ_RETRY_LINES (200 by default), so a window full of them does not
    # flood the reading.
    SINCE=${2:-}
    CEIL=${V2_READ_RETRY_LINES:-200}
    if [ -n "$SINCE" ]; then
      A=$(set -o pipefail; docker logs --since "$SINCE" "$Q" 2>&1 | mask); RA=$?
      V=$(set -o pipefail; docker logs --since "$SINCE" "$W" 2>&1 | mask); RV=$?
    else
      A=$(set -o pipefail; docker logs "$Q" 2>&1 | mask); RA=$?
      V=$(set -o pipefail; docker logs "$W" 2>&1 | mask); RV=$?
    fi
    c() { printf '%s\n' "$1" | grep -a -c -E "$2"; }
    echo "$( [ -n "$SINCE" ] && echo "since $SINCE" || echo "since the start of the logs"), read at $(now)"
    if [ "$RA" -ne 0 ] || [ "$RV" -ne 0 ]; then
      echo "DOCKER LOGS REFUSED (app rc $RA, worker rc $RV) — the counts and the lines below are not to be trusted"
    fi
    echo "app lines $(printf '%s\n' "$A" | wc -l) | first: $(printf '%s\n' "$A" | head -n 1 | cut -c1-60) | last: $(printf '%s\n' "$A" | tail -n 1 | cut -c1-60)"
    echo "--- whole retries in the app log (Qwen2API-jk9, Qwen2API-6qx)"
    echo "stream begun $(c "$A" ' 流式整体重试 \(') | stream delivered $(c "$A" ' 流式整体重试成功') | no-stream begun $(c "$A" ' 非流式整体重试 \(') | no-stream delivered $(c "$A" ' 非流式整体重试成功')"
    # The lines themselves: the words before 整体重试 — 流式整体重试, 非流式整体重试 — are one word each, with no
    # space; the volatile sample looked for a space there, and printed nothing. `cut -c` counts bytes: a line cut
    # inside a character loses that character. Of them, the first CEIL — said, when there are more.
    RC=$(c "$A" '整体重试')
    printf '%s\n' "$A" | grep -a -E '整体重试' | cut -c1-170 | head -n "$CEIL"
    [ "$RC" -gt "$CEIL" ] && echo "(the ceiling: $RC retry lines matched, the first $CEIL printed — V2_READ_RETRY_LINES raises it)"
    # The daily limit (Qwen2API-0mj): the recognition of the notice, the rotator's two marks, every account out for
    # the model, and the three ways the request is asked again — inside the Anthropic stream, inside an agent's
    # turn, and as the request's whole retry; of that one every switch writes a begun line, since Qwen2API-jy9, and
    # the delivered line says how many there were (before it: one of each).
    echo "--- daily limit (Qwen2API-0mj)"
    echo "notices $(c "$A" '\(daily_limit_notice\)：账户') | a model marked $(c "$A" '账户 \S+ 模型 \S+ 额度已耗尽，该模型暂停轮询 [0-9]+ 分钟') | an account marked $(c "$A" '账户 \S+ 额度已耗尽，暂停轮询 [0-9]+ 分钟') | every account out for the model $(c "$A" ' 的额度在所有可用账户上已用尽，最早 ')"
    echo "asked again: in the Anthropic stream $(c "$A" 'Anthropic 流式日限额静默重试 \(daily_limit_retry\)') | delivered $(c "$A" 'Anthropic 流式日限额静默重试成功 \(daily_limit_retry_ok\)') | in an agent's turn $(c "$A" '\(daily_limit_retry\); retrying with a different healthy account') | the request's whole retry: begun $(c "$A" '整体重试 \(原因: daily_limit_notice\)') (a switch each) | delivered $(c "$A" '整体重试成功 \(原因: daily_limit_notice[,)]')"
    echo "--- refusals"
    echo "app: chat requests $(c "$A" '发送聊天请求') (a failed one begins with the same words, and is counted too) | request failed $(c "$A" '发送聊天请求失败') | chat creation failed $(c "$A" 'Qwen chat creation failed') | the worker did not carry $(c "$A" 'signin-worker не прошёл') | ERROR $(c "$A" 'ERROR]') | WARN $(c "$A" 'WARN]')"
    echo "worker: egress calls $(c "$V" 'request POST /egress ->') | egress 504 $(c "$V" 'request POST /egress -> 504') | chatsNew 502 $(c "$V" '/api/v2/chats/new -> 502') | stream heads 200 $(c "$V" 'egress-stream [^ ]* -> 200') | heads 5xx $(c "$V" 'egress-stream [^ ]* -> 5') | heads 503 $(c "$V" 'egress-stream [^ ]* -> 503') | ended $(c "$V" 'egress-stream .* end \(') | cancelled $(c "$V" 'egress-stream .* cancelled \(') | renew 500 $(c "$V" 'request POST /renew -> 500') | token-refresh failed $(c "$V" 'token-refresh failed')"
    echo "--- error lines of the app (masked, last 20)"
    printf '%s\n' "$A" | grep -a -E 'ERROR\]' | cut -c1-230 | tail -n 20
    if [ "$RA" -ne 0 ] || [ "$RV" -ne 0 ]; then exit 3; fi
    ;;
  *) echo "unknown mode $MODE — count | window <since ISO> [n worker] [n app] | retry [since ISO]"; exit 2 ;;
esac
