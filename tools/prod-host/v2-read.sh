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
# Live reading of the prod stack, on the host: nothing is sent to the app or to qwen.ai, the
# stack is not touched, and what is printed is masked of account addresses, JWTs and a password
# in a URL. Before it was taken, the file was read for an address of a private range, an internal
# name, a key, a token, a uuid: none, but the name of the application, as in every script here.
# Runbook: docs/prod-hybrid-deploy.md, «Скрипты хоста в репозитории» — how a copy gets to the host.
#   bash /root/v2-read.sh count                                 the app's requests since its start, usage lines, streams in flight, the worker's health
#   bash /root/v2-read.sh window <since ISO> [n worker] [n app] the logs of both containers since the time, masked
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
    echo "=== worker log since $SINCE"; docker logs --since "$SINCE" "$W" 2>&1 | mask | grep -a -E 'resident-|page-load|egress|renew|session|forget|token-refresh|error|Error|request POST' | tail -n "${3:-80}"
    echo "=== app log since $SINCE"; docker logs --since "$SINCE" "$Q" 2>&1 | mask | grep -a -E 'UPLOAD|PARSER|REQUEST|CHAT\]|ERROR|WARN|V2SESSION|signin-worker|usage source|文件|附件|OSS|STS|parse|Agent|ACCOUNT|TOKEN' | tail -n "${4:-80}"
    ;;
  *) echo "unknown mode $MODE — count | window <since ISO> [n worker] [n app]"; exit 2 ;;
esac
