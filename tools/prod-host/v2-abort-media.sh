#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-abort-media.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   2cc195dbf3d7f1128e1be5a3bec743d9d131cedd27fa5fb26509e201d554cdeb
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines and by one line of its own (Qwen2API-skb):
# the mask takes an account address with a local part of one or two characters too.
# Live check of Qwen2API-3ue.10 and of l7x "a cut while the model is silent": ONE request into the
# app, the connection is cut by the client at a chosen moment, then the logs say what the worker and
# the app made of it. Shaped after /root/v2-abort.sh: the same minute barrier (/root/.v2-media-last),
# the same masking. The admin key is read inside the container and never printed.
#   bash /root/v2-abort-media.sh dry [img|vid|early]   rehearsal against a stand-in on 127.0.0.1 inside the app
#                                                    container — nothing goes to qwen.ai; the stand-in reads the
#                                                    body as the app does and tells what it saw of the cut
#   bash /root/v2-abort-media.sh imgabort   POST /v1/images/generations; the client goes CUT_MS (6000) ms after
#                                          sending, before any answer is due
#   bash /root/v2-abort-media.sh vidabort   POST /v1/videos; the client goes as soon as the first bytes of the
#                                          stream arrive (the first keep-alive), or after 45 s without them; the
#                                          worker's log is read a minute after the cut
#   bash /root/v2-abort-media.sh early      POST /v1/chat/completions, stream; the client goes CUT_MS (2500) ms
#                                          after sending, while the model is still silent
# What to expect (NOTES Qwen2API-3ue.10, "what to check live"): at the worker egress-stream
# /api/v2/chat/completions -> 200, then … cancelled, not end; for the video no GET /api/v1/tasks/status/
# after the cut; in the app's log neither 图片视频资源处理错误 nor 图片/视频主流程异常 nor a usage line, and
# for the text neither 聊天处理错误 nor mid_stream_ nor usage.
set -u
S=m04skwsg8kck8ckwkc04ssss
MODE=${1:-dry}
KINDARG=${2:-}
LAST=/root/.v2-media-last
PORT=3898
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +%FT%TZ

mask() {
  sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g; s/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/[A-Za-z0-9+\/]{80,}/{redacted}/g' \
  | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' \
  | sed -E 's/\x1b\[[0-9;]*m//g; s/(key=)[A-Za-z0-9_.-]+/\1<redacted>/g' | cut -c1-360
}
worker_log() {
  echo "--- worker log ($1)"
  docker logs --since "$1" "$W" 2>&1 | grep -a -E 'resident-|token-refresh|page-load|egress|renew|session|forget|challenge|page_|egress_|error|Error|request POST' | mask | tail -n 60
}
app_log() {
  echo "--- app log ($1)"
  docker logs --since "$1" "$Q" 2>&1 | grep -a -E '聊天处理错误|非流式聊天处理错误|聊天请求传输错误|mid_stream_|ERROR|WARN|usage|signin-worker|v2 |续期|chat challenge|切换|switch|retry|重试|补偿|发送图片视频请求|图片视频|视频任务|视频生成|tasks/status|-> 4|-> 5' | mask | tail -n 70
}

# The stand-in: a server of the app's own runtime (Bun in the app's container) that reads the request
# body as the application does, then behaves as the app would while qwen.ai works: nothing for an
# image, keep-alives for a video, a head and silence for a text stream. It exits by itself.
SERVER_JS=$(cat <<'JS'
/* v2-abort-media stand-in */
const http = require("node:http")
const PORT = 3898
const state = { started: Date.now(), request: null, events: [], goneEpoch: null, keepAlivesSent: 0 }
const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://stand-in").pathname
  const json = (code, value) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(value)) }
  if (path === "/ready") return json(200, { ready: true })
  if (path === "/report") return json(200, state)
  if (path === "/quit") { json(200, { bye: true }); setTimeout(() => process.exit(0), 100); return }
  if (state.request) return json(429, { error: "one request per rehearsal" })
  const socket = req.socket
  const at = Date.now()
  const since = () => "+" + (Date.now() - at) + " ms"
  const hasAddress = () => { const a = socket.address(); return Boolean(a && typeof a === "object" && a.address !== undefined) }
  state.request = { method: req.method, path }
  const event = what => state.events.push(since() + " " + what + " (socket address: " + (hasAddress() ? "yes" : "no") + "; res.destroyed: " + res.destroyed + "; res.writableEnded: " + res.writableEnded + ")")
  req.on("aborted", () => event("req aborted"))
  req.on("close", () => event("req close"))
  socket.on("close", () => event("socket close"))
  res.on("close", () => event("res close"))
  let bodyBytes = 0
  for await (const piece of req) bodyBytes += piece.length
  event("body read (" + bodyBytes + " bytes), the answer starts")
  if (path === "/v1/videos") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); res.flushHeaders()
    // The app writes a keep-alive every 15 s; every 2 s here, to keep the rehearsal short.
    const keep = setInterval(() => { if (res.destroyed) return clearInterval(keep); state.keepAlivesSent++; res.write(": keep-alive\n\n") }, 2000)
    res.on("close", () => clearInterval(keep))
  } else if (path === "/v1/chat/completions") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); res.flushHeaders()
  }
  const watch = setInterval(() => {
    if (state.goneEpoch || hasAddress()) return
    state.goneEpoch = Date.now()
    event("socket lost its address")
    clearInterval(watch)
  }, 25)
})
server.on("error", error => { console.error("stand-in: " + error.message); process.exit(1) })
server.listen(PORT, "127.0.0.1", () => { state.listening = Date.now() })
setTimeout(() => process.exit(0), 70000)
JS
)

CLIENT_JS=$(cat <<'JS'
const MODE = process.env.MODE
const BASE = process.env.TARGET || "http://127.0.0.1:3000"
const DRY = MODE === "dry"
const KIND = DRY ? (process.env.KIND || "img") : ({ imgabort: "img", vidabort: "vid", early: "early" })[MODE]
const CUT_MS = Number(process.env.CUT_MS || (KIND === "img" ? 6000 : 2500))
const FIRST_BYTES_LIMIT_MS = 45000
const BUDGET_MS = 60000
const started = Date.now()
const stamp = () => new Date().toISOString().slice(11, 23)
const say = what => console.log(stamp(), "+" + ((Date.now() - started) / 1000).toFixed(2) + "s", what)
const LIST = "List the numbers from 1 to 150 in words, one number per line, with no other text."
const calls = {
  img: () => ({ path: "/v1/images/generations", body: { prompt: "A red apple on a wooden table, soft daylight" } }),
  vid: () => ({ path: "/v1/videos", body: { prompt: "A slow pan across a calm lake at sunrise" } }),
  early: () => ({ path: "/v1/chat/completions", body: { model: "qwen3.7-plus", stream: true, messages: [{ role: "user", content: LIST }] } })
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!["img", "vid", "early"].includes(KIND)) throw new Error("unknown kind " + KIND)
const auth = { Authorization: DRY ? "Bearer dry" : "Bearer " + process.env.API_KEY, "Content-Type": "application/json" }
if (DRY) {
  let ready = false
  for (let i = 0; i < 50 && !ready; i++) { ready = await fetch(BASE + "/ready").then(r => r.ok, () => false); if (!ready) await sleep(100) }
  if (!ready) { console.log("DRY: the stand-in did not come up on " + BASE); process.exit(6) }
  say("stand-in ready on " + BASE)
}
const call = calls[KIND]()
const cutter = new AbortController()
let abortEpoch = null, headAt = null, received = 0
const cut = why => {
  if (cutter.signal.aborted) return
  abortEpoch = Date.now()
  cutter.abort()
  say("CUT: " + why + " | head had come: " + Boolean(headAt) + " | body bytes read before the cut: " + received)
  console.log("client clock at the cut: " + new Date(abortEpoch).toISOString())
}
console.log("client clock at the start: " + new Date(started).toISOString())
say("request " + KIND + " " + call.path + " | body bytes: " + Buffer.byteLength(JSON.stringify(call.body)) + " | key present: " + Boolean(process.env.API_KEY))
const budget = setTimeout(() => cut("nothing to cut on came in time (" + (KIND === "vid" ? FIRST_BYTES_LIMIT_MS : BUDGET_MS) + " ms)"), KIND === "vid" ? FIRST_BYTES_LIMIT_MS : BUDGET_MS)
if (KIND !== "vid") setTimeout(() => cut("the planned moment: " + CUT_MS + " ms after sending"), CUT_MS)
try {
  const r = await fetch(BASE + call.path, { method: "POST", signal: cutter.signal, headers: auth, body: JSON.stringify(call.body) })
  headAt = Date.now()
  say("head came: status " + r.status + " | content-type: " + r.headers.get("content-type") + " | retry-after: " + r.headers.get("retry-after"))
  if (r.body) {
    const reader = r.body.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) { say("the stream ended before any cut (body bytes: " + received + ")"); break }
      received += value.byteLength
      const text = decoder.decode(value, { stream: true })
      say("body bytes: " + value.byteLength + " | starts: " + JSON.stringify(text.slice(0, 100)))
      if (KIND === "vid") cut("the first bytes of the video stream")
      if (KIND === "img") break
    }
  }
} catch (error) {
  say((abortEpoch ? "after the cut: " : "FETCH ERR ") + (error?.name || "") + " " + String(error.message).slice(0, 140))
}
clearTimeout(budget)
if (abortEpoch) {
  await sleep(1500)
  say("signal aborted: " + cutter.signal.aborted + " | 1.5 s after the cut the client is done")
}
if (DRY) {
  const report = await fetch(BASE + "/report").then(r => r.json()).catch(error => ({ error: error.message }))
  say("the stand-in's account (its times are its own, counted from its request):")
  console.log("  request: " + JSON.stringify(report.request) + " | keep-alives sent: " + report.keepAlivesSent)
  for (const line of report.events || []) console.log("  " + line)
  console.log("  the socket lost its address " + (report.goneEpoch ? (report.goneEpoch - abortEpoch) + " ms after the client's cut" : "NEVER (not seen before the report)"))
  await fetch(BASE + "/quit", { method: "POST" }).catch(() => {})
}
JS
)

echo "containers: app=$Q worker=$W"
OUT=$(mktemp /root/.v2-abort-media-out.XXXXXX)
chmod 600 "$OUT"

if [ "$MODE" = dry ]; then
  docker exec -d "$Q" bun -e "$SERVER_JS"
  docker exec -e MODE=dry -e KIND="${KINDARG:-img}" -e TARGET="http://127.0.0.1:$PORT" "$Q" bun -e "$CLIENT_JS" > "$OUT" 2>&1
  RC=$?
else
  case "$MODE" in imgabort|vidabort|early) ;; *) echo "unknown mode $MODE"; rm -f "$OUT"; exit 2 ;; esac
  now=$(date -u +%s); last=$(cat "$LAST" 2>/dev/null || echo 0); left=$((65 - (now - last)))
  if [ "$left" -gt 0 ]; then
    echo "REFUSED: $left s are left of the minute between two live requests (prod clock)"
    rm -f "$OUT"
    exit 3
  fi
  docker exec -e MODE="$MODE" "$Q" bun -e "$CLIENT_JS" > "$OUT" 2>&1
  RC=$?
  # The minute is spent only by a request that was really sent (the client prints its start first).
  if grep -q 'client clock at the start' "$OUT"; then date -u +%s > "$LAST"; fi
fi
cat "$OUT" | mask
rm -f "$OUT"
echo "client exit: $RC"

if [ "$MODE" = dry ]; then
  sleep 1
  still=$(docker top "$Q" 2>/dev/null | grep -F -c 'v2-abort-media stand-in')
  answers=$(docker exec "$Q" bun -e "fetch('http://127.0.0.1:$PORT/ready').then(r=>'STILL ANSWERS '+r.status,()=>'down').then(console.log)" 2>&1 | head -n 1)
  echo "the stand-in after the rehearsal: $answers | its processes left in the container: $still"
elif [ "$MODE" = vidabort ]; then
  echo "waiting 65 s after the cut before reading the worker's log (no status poll may follow the cut)"
  sleep 65
  worker_log 4m; app_log 4m
  echo "status polls of the video task at the worker (GET /api/v1/tasks/status/): $(docker logs --since 4m "$W" 2>&1 | grep -a -c 'tasks/status')"
else
  worker_log 4m; app_log 4m
fi
echo "worker health: $(docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status,await r.text()))' 2>&1 | cut -c1-400)"
[ "$RC" = 0 ] || exit $RC
