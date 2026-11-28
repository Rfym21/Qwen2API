#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-pong.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   aa2e258c5b1dce7c2113db898bd440f70af6758a2d3d3bf8d639c882851cec2b
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines and by these comment lines and by two lines of its own (Qwen2API-skb):
# what it prints of the logs is masked of account addresses too — it masked JWTs only —, as the runbook
# says of every script here.
# Runbook step 5: ONE request into the app (POST /v1/chat/completions, stream), then the logs
# that say what the worker and the app made of it. The admin key is read inside the container
# and never printed; JWTs are masked in what is shown.
#   bash /root/v2-pong.sh dry    the same credentials against /api/getAllAccounts — nothing to qwen.ai
#   bash /root/v2-pong.sh live   the one request
set -u
S=m04skwsg8kck8ckwkc04ssss
MODE=${1:-dry}
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +%FT%TZ
docker exec -e MODE="$MODE" "$Q" bun -e '
const started = Date.now()
const at = () => "+" + ((Date.now() - started) / 1000).toFixed(2) + "s"
const auth = { Authorization: "Bearer " + process.env.API_KEY }
let r
try {
  if (process.env.MODE === "dry") {
    r = await fetch("http://127.0.0.1:3000/api/getAllAccounts", { headers: auth })
    const j = await r.json().catch(() => ({}))
    console.log("DRY getAllAccounts", r.status, "| total:", j.total, "| key present:", Boolean(process.env.API_KEY))
  } else {
    r = await fetch("http://127.0.0.1:3000/v1/chat/completions", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "qwen3.7-plus", stream: true, messages: [{ role: "user", content: "Say pong" }] })
    })
    console.log("status", r.status, at(), "| content-type:", r.headers.get("content-type"), "| retry-after:", r.headers.get("retry-after"))
    if (r.body) {
      const dec = new TextDecoder()
      let all = "", chunks = 0
      try {
        for await (const chunk of r.body) {
          const text = typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true })
          all += text; chunks++
          console.log("chunk", chunks, at(), JSON.stringify(text.length > 260 ? text.slice(0, 130) + " ... " + text.slice(-130) : text))
        }
      } catch (e) { console.log("BODY ERR", e.message, at()) }
      console.log("chunks:", chunks, "| body bytes:", all.length, at())
      console.log("body tail:", JSON.stringify(all.slice(-700)))
    }
  }
} catch (e) { console.log("FETCH ERR", e.message, at()) }
'
echo '--- worker log (last 6 min)'
docker logs --since 6m "$W" 2>&1 | sed -E 's/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' | tail -n 24 | cut -c1-200
echo '--- app log (last 6 min: chat creation, egress, session lines)'
docker logs --since 6m "$Q" 2>&1 | grep -a -E 'chat creation failed|signin-worker|v2 |chat challenge|completions|upstream_|发送聊天请求|COMPLETIONS_TRANSPORT|CHAT_CREATION_TRANSPORT' -A1 | sed -E 's/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' | tail -n 40 | cut -c1-220
