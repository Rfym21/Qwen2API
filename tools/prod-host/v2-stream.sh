#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-stream.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   927ae218e18b9efc51911ed6d36d7184c47031103f14ffd0421c23dfab01597f
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines and by two lines of its own. One since
# Qwen2API-skb: the mask takes an account address with a local part of one or two characters too.
# One since Qwen2API-ztm: the delay of del-during is read from the third argument, as a number,
# else 5 s — as the usage below says. It was read from the fourth, which this mode never has, so
# a delay given to it was ignored, and the wait was the 2 s that belongs to renew-during.
# Live checks that need an action while ONE request is in flight, and parallel requests.
# Shaped after /root/v2-media.sh: the same minute barrier (/root/.v2-media-last), the same masking.
# The admin key is read inside the container and never printed. A client runs in the background
# inside the app container and writes its clock to a file; this script watches the worker's log.
#   bash /root/v2-stream.sh renew-during <account#> [story|img] [delay s, 2]
#        one request (story: a text stream of a few hundred words; img: an image generation, about a
#        minute); when the worker has the head of the stream, wait `delay` s and ask the worker for a
#        FORCED reload of that account's page (POST /renew {force:true}). Qwen2API-nch, item 1 and the
#        limit: story — the reload waits for the stream and the answer arrives whole; img — the stream
#        outlives the 20 s limit and is cut (the written norm).
#   bash /root/v2-stream.sh del-during <account#> [delay s, 5]
#        one long-thinking text stream (the model is silent for tens of seconds); when the worker has
#        the head of the stream, wait `delay` s and REMOVE the account from the application
#        (DELETE /api/deleteAccount). Qwen2API-u50: the client gets a retryable 503, and the worker
#        gets no /egress, /renew or /session after the forget. Only with CONFIRM=delete.
#   bash /root/v2-stream.sh par <count 2..3>
#        that many text streams sent at once (Qwen2API-nch item 2 / l7x item 3: parallel requests,
#        each on the least recently used account — so on different pages).
set -u
S=m04skwsg8kck8ckwkc04ssss
MODE=${1:?mode}
N=${2:-}
KIND=${3:-story}
DELAY=${4:-2}
LAST=/root/.v2-media-last
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
T_START=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
date -u +"%Y-%m-%dT%H:%M:%SZ"
# A check that the worker's log is readable from the start mark (an unparsable mark reads as empty).
if ! docker logs --since "$T_START" "$W" >/dev/null 2>&1; then echo "REFUSED: the worker's log is not readable from $T_START"; exit 4; fi

mask() {
  sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g; s/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/[A-Za-z0-9+\/]{80,}/{redacted}/g' \
  | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' \
  | sed -E 's/\x1b\[[0-9;]*m//g; s/(key=)[A-Za-z0-9_.-]+/\1<redacted>/g' | cut -c1-380
}
logs() {
  echo "--- worker log (since the start of the request)"
  docker logs --since "$T_START" "$W" 2>&1 | grep -a -E 'resident-|token-refresh|page-load|egress|renew|session|forget|challenge|page_|egress_|error|Error|request POST' | mask | tail -n 70
  echo "--- app log (since the start of the request)"
  docker logs --since "$T_START" "$Q" 2>&1 | grep -a -E '聊天处理错误|非流式聊天处理错误|聊天请求传输错误|mid_stream_|ERROR|WARN|usage|signin-worker|v2 |续期|chat challenge|切换|switch|retry|重试|补偿|发送图片视频请求|图片视频|视频任务|视频生成|account was removed|已忘掉|没能忘掉|没有及时回答|完整入口|完整登录|全入口|ACCOUNT' | mask | tail -n 60
  echo "--- worker health: $(docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status,await r.text()))' 2>&1 | cut -c1-420)"
}

CLIENT_JS=$(cat <<'JS'
const MODE = process.env.MODE
const started = Date.now()
const stamp = () => new Date().toISOString()
const say = what => console.log(stamp(), what)
const calls = {
  pong: () => ({ path: "/v1/chat/completions", body: { model: "qwen3.7-plus", stream: true, messages: [{ role: "user", content: "Say pong" }] } }),
  story: () => ({ path: "/v1/chat/completions", body: { model: "qwen3.7-plus", stream: true, messages: [{ role: "user", content: "Reply with one short paragraph — five sentences at most, about 100 words — that describes a lighthouse at dawn. Plain prose only: no lists, no headings, no code." }] } }),
  think: () => ({ path: "/v1/chat/completions", body: { model: "qwen3.7-plus", stream: true, messages: [{ role: "user", content: "List the numbers from 1 to 150 in words, one number per line, with no other text." }] } }),
  img: () => ({ path: "/v1/images/generations", body: { prompt: "A red apple on a wooden table, soft daylight" } })
}
const call = (calls[MODE] || (() => { throw new Error("unknown kind " + MODE) }))()
const cutter = new AbortController()
const budget = setTimeout(() => cutter.abort(new Error("the client gave up after 300 s")), 300000)
say("START " + MODE + " " + call.path + " | body bytes " + Buffer.byteLength(JSON.stringify(call.body)))
try {
  const r = await fetch("http://127.0.0.1:3000" + call.path, { method: "POST", signal: cutter.signal, headers: { Authorization: "Bearer " + process.env.API_KEY, "Content-Type": "application/json" }, body: JSON.stringify(call.body) })
  say("HEAD status " + r.status + " | content-type " + r.headers.get("content-type") + " | retry-after " + r.headers.get("retry-after"))
  if (call.body.stream === true && r.body) {
    const reader = r.body.getReader()
    const decoder = new TextDecoder()
    let chunks = 0, bytes = 0, all = "", first = false, frames = 0, contentFrames = 0, done = false
    for (;;) {
      const { value, done: ended } = await reader.read()
      if (ended) break
      chunks++; bytes += value.byteLength
      const text = decoder.decode(value, { stream: true })
      if (!first) { first = true; say("FIRST BYTES +" + ((Date.now() - started) / 1000).toFixed(1) + "s | " + value.byteLength + " bytes") }
      all += text
      frames += (text.match(/\n\n/g) || []).length
      contentFrames += (text.match(/"content"/g) || []).length
    }
    say("END +" + ((Date.now() - started) / 1000).toFixed(1) + "s | chunks " + chunks + " | bytes " + bytes + " | [DONE] seen " + all.includes("[DONE]") + " | finish markers " + (all.match(/"finish_reason":"(stop|length|[^"]*)"/g) || []).slice(0, 2).join(","))
    say("TAIL " + JSON.stringify(all.slice(-260)))
  } else {
    const text = await r.text()
    say("END +" + ((Date.now() - started) / 1000).toFixed(1) + "s | body bytes " + text.length + " | " + JSON.stringify(text.slice(0, 260)))
  }
} catch (e) { say("ERR +" + ((Date.now() - started) / 1000).toFixed(1) + "s " + (e?.name || "") + " " + String(e.message).slice(0, 160)) }
clearTimeout(budget)
say("CLIENT DONE")
JS
)

start_client() { # NAME MODE -> starts one background client; its output is /tmp/v2-stream-NAME.out in the app container
  docker exec -d -e JS="$CLIENT_JS" -e MODE="$2" "$Q" sh -c "bun -e \"\$JS\" > /tmp/v2-stream-$1.out 2>&1"
}
client_out() { docker exec "$Q" sh -c "cat /tmp/v2-stream-$1.out 2>/dev/null || true"; }
wait_client() { # NAME [max s]
  local deadline=$(( $(date +%s) + ${2:-150} ))
  while [ "$(client_out "$1" | grep -c 'CLIENT DONE')" -lt 1 ]; do
    [ "$(date +%s)" -gt "$deadline" ] && { echo "(the client $1 did not finish in ${2:-150} s)"; return 1; }
    sleep 2
  done
  return 0
}
barrier() {
  local now last left
  now=$(date -u +%s); last=$(cat "$LAST" 2>/dev/null || echo 0); left=$((65 - (now - last)))
  if [ "$left" -gt 0 ]; then echo "REFUSED: $left s are left of the minute between two live requests (prod clock)"; exit 3; fi
  date -u +%s > "$LAST"
}
wait_head() { # waits for the worker to log the head of the completions stream
  local deadline=$(( $(date +%s) + 75 ))
  while :; do
    if docker logs --since "$T_START" "$W" 2>&1 | grep -a -q -E 'egress-stream /api/v2/chat/completions -> 200'; then
      echo "$(date -u +%T) the worker has the head of the stream"; return 0
    fi
    if [ "$(client_out c | grep -c 'CLIENT DONE')" -ge 1 ]; then echo "$(date -u +%T) the client finished before any stream head — nothing is done:"; client_out c | mask; return 1; fi
    [ "$(date +%s)" -gt "$deadline" ] && { echo "$(date -u +%T) no stream head in 75 s — nothing is done:"; client_out c | mask; return 1; }
    sleep 1
  done
}

case "$MODE" in
  renew-during)
    [ -n "$N" ] || { echo "usage: renew-during <account#> [story|img] [delay s]"; exit 2; }
    case "$DELAY" in ''|*[!0-9]*) DELAY=3 ;; esac
    barrier
    echo "one $KIND request; a forced reload of account #$N follows $DELAY s after the head of its stream"
    start_client c "$KIND"
    if wait_head; then sleep "$DELAY"; echo "$(date -u +%T) asking the worker for a forced reload of account #$N:"; bash /root/v2-acc.sh renew "$N" force | mask; fi
    wait_client c 240
    echo "--- the client's clock"
    client_out c | mask
    docker exec "$Q" rm -f /tmp/v2-stream-c.out
    logs
    ;;
  del-during)
    [ -n "$N" ] || { echo "usage: del-during <account#> [delay s] (with CONFIRM=delete)"; exit 2; }
    [ "${CONFIRM:-}" = delete ] || { echo "REFUSED: CONFIRM=delete is not set — nothing is deleted"; exit 3; }
    DELAY=${3:-5}; case "$DELAY" in ''|*[!0-9]*) DELAY=5 ;; esac
    barrier
    echo "one long-thinking stream; account #$N is removed $DELAY s after the head of its stream"
    start_client c think
    if wait_head; then sleep "$DELAY"; echo "$(date -u +%T) removing account #$N from the application:"; CONFIRM=delete bash /root/v2-acc.sh del "$N" | mask; fi
    wait_client c 200
    echo "--- the client's clock"
    client_out c | mask
    docker exec "$Q" rm -f /tmp/v2-stream-c.out
    logs
    ;;
  par)
    COUNT=${N:-2}; case "$COUNT" in 2|3) ;; *) echo "usage: par <2 or 3>"; exit 2 ;; esac
    barrier
    names=""; i=0
    while [ "$i" -lt "$COUNT" ]; do names="$names p$i"; i=$((i + 1)); done
    for c in $names; do start_client "$c" pong; done
    echo "$(date -u +%T) $COUNT streams sent at once"
    for c in $names; do wait_client "$c" 200; done
    for c in $names; do echo "--- client $c"; client_out "$c" | mask; docker exec "$Q" rm -f "/tmp/v2-stream-$c.out"; done
    logs
    ;;
  *) echo "unknown mode $MODE"; exit 2 ;;
esac
