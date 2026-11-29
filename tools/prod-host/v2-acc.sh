#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-acc.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   72c1a28f5fcc7dc36bca25416c0efcb57f3fc5724ba0c6edd88fe53c1cf3baa7
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines, by two lines of its own (Qwen2API-skb):
# the mask takes an account address with a local part of one or two characters too; and by four
# lines of the host original taken out (Qwen2API-9gu): in state, the count of who is next — it
# was made and never printed, and the mode says to read the counters instead of predicting.
# And by a proxy named otherwise (Qwen2API-z76): in state and profiles a proxy is a letter of its
# own — accounts on one proxy share it — and its address is not printed.
# Accounts of the application and direct calls to the signin worker, for the live checks of the
# rollout. Everything runs inside the app container: the admin key and the worker secret are read
# there and never printed; an account is named by its number in /api/getAllAccounts and its email
# stays inside the container (masked in what is shown). Shaped after /root/v2-media.sh.
#   bash /root/v2-acc.sh state            accounts: proxy (a letter of its own), token life, the rotator's record (last use), how to tell who is next
#   bash /root/v2-acc.sh health            the worker's /health
#   bash /root/v2-acc.sh profiles          profile folders of the worker, next to the account each belongs to
#   bash /root/v2-acc.sh egress <n>        ONE call straight to the worker for account n: POST /api/v2/chats/new
#                                         from its page (the runbook's step-3 call; opens the page if none)
#   bash /root/v2-acc.sh renew <n> [force] POST /renew for account n (force: a live reload of its page)
#   bash /root/v2-acc.sh forget <n>        POST /forget for account n (the worker of the new image only)
#   bash /root/v2-acc.sh del <n>           DELETE /api/deleteAccount — removes the account from the application.
#                                         Only with CONFIRM=delete in the environment.
# Calls that reach qwen.ai (egress) go one at a time, a minute apart by the prod host's own clock.
set -u
S=m04skwsg8kck8ckwkc04ssss
MODE=${1:-state}
N=${2:-}
ARG3=${3:-}
LAST=/root/.v2-media-last
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +%FT%TZ
mask() {
  sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g; s/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/[A-Za-z0-9+\/]{80,}/{redacted}/g' \
  | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' \
  | sed -E 's/\x1b\[[0-9;]*m//g' | cut -c1-360
}
log_lines() { # WINDOW
  echo "--- worker log ($1)"
  docker logs --since "$1" "$W" 2>&1 | grep -a -E 'resident-|token-refresh|page-load|egress|renew|session|forget|challenge|page_|error|Error' | mask | tail -n 40
  echo "--- app log ($1)"
  docker logs --since "$1" "$Q" 2>&1 | grep -a -E 'ACCOUNT|AUTH|TOKEN|signin-worker|V2SESSION|ERROR|WARN|chat creation|登录|账号|账户' | mask | tail -n 30
}

# The part shared by every mode: the account list, resolved inside the container.
COMMON_JS=$(cat <<'JS'
const mask = s => String(s)
  .replace(/eyJ[A-Za-z0-9_.-]+/g, "<jwt>")
  .replace(/(:\/\/[^:/@ ]+:)[^@ ]+@/g, "$1<redacted>@")
  .replace(/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/g, "$1***@$2")
const say = (...parts) => console.log(...parts.map(p => typeof p === "string" ? mask(p) : p))
const admin = { Authorization: "Bearer " + process.env.API_KEY }
const worker = { "content-type": "application/json", authorization: "Bearer " + process.env.SIGNIN_WORKER_TOKEN }
const workerUrl = "http://signin-worker:3100"
const accounts = async () => {
  const r = await fetch("http://127.0.0.1:3000/api/getAllAccounts", { headers: admin })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error("getAllAccounts " + r.status)
  return j.data || []
}
const pick = (list, n) => {
  const a = list[Number(n)]
  if (!a) throw new Error("there is no account #" + n + " (there are " + list.length + ")")
  return a
}
const label = a => {
  const [local, domain] = String(a.email || "").split("@")
  return "#" + " " + (local ? local.slice(0, 3) : "???") + "***@" + (domain || "?")
}
// A proxy is named by a letter of its own: its address is not printed (Qwen2API-z76).
const proxies = new Map()
const proxyOf = a => {
  if (!a.proxy) return "no proxy"
  let host
  try { host = new URL(a.proxy).host } catch { return "proxy (unparsed)" }
  if (!proxies.has(host)) proxies.set(host, String.fromCharCode(65 + proxies.size))
  return "proxy " + proxies.get(host)
}
const workerCall = async (path, body) => {
  const t = Date.now()
  const r = await fetch(workerUrl + path, { method: "POST", headers: worker, body: JSON.stringify(body) })
  const text = await r.text()
  return { status: r.status, ms: Date.now() - t, text }
}
const show = (what, out) => say(what, "->", out.status, "|", out.ms + " ms", "|", out.text.length > 420 ? out.text.slice(0, 420) + " …" : out.text)
JS
)
# $(cat <<JS) drops the last line break: the shared piece gets one of its own, so what is appended to it starts on a new line.
COMMON_JS="${COMMON_JS}"$'\n'

STATE_JS=$(cat <<'JS'
const list = await accounts()
const stats = await fetch("http://127.0.0.1:3000/api/accountStats", { headers: admin }).then(r => r.json()).catch(() => ({}))
const record = new Map((stats.accounts || []).map(a => [a.email, a]))
const now = Date.now()
say("accounts:", list.length, "| rotator keys in a record:", Object.keys((stats.accounts || [])[0] || {}).filter(k => k !== "email").join(","))
list.forEach((a, i) => {
  const raw = a.expires
  const ms = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : raw ? Date.parse(raw) : NaN
  const hours = Number.isFinite(ms) ? Math.round((ms - now) / 60000) / 10 : null
  const rec = { ...(record.get(a.email) || {}) }
  delete rec.email
  say(" #" + i, label(a).slice(2), "|", proxyOf(a), "| token hours left:", hours, "| record:", JSON.stringify(rec))
})
say("usage so far per account (input/output tokens of chat):", list.map((a, i) => "#" + i + " " + JSON.stringify(record.get(a.email)?.stats?.chat ?? null)).join("  "))
say("which account a request takes: the least recently used of the available. After a start of the app the first use is NOT in the order of this list (27.11: #1, #2, #0) — read the counters above before and after a request instead of predicting.")
const h = await fetch(workerUrl + "/health").then(async r => r.status + " " + await r.text()).catch(e => "ERR " + e.message)
say("worker health:", h)
JS
)

EGRESS_JS=$(cat <<'JS'
const a = pick(await accounts(), process.env.N)
const t = Date.now()
const r = await fetch(workerUrl + "/egress", {
  method: "POST", headers: worker,
  body: JSON.stringify({
    email: a.email, ...(a.proxy ? { proxy: a.proxy } : {}),
    url: "/api/v2/chats/new", method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chatId: "", models: ["qwen3.7-plus"], project_id: "", timestamp: Date.now(), chat_type: "t2t", chat_mode: "normal" }),
    timeoutMs: 30000
  })
})
const j = await r.json().catch(() => ({}))
say("egress chats/new for #" + process.env.N, "->", r.status, "| worker code:", j.code || "-", "| qwen.ai status:", j.status ?? "-", "| challenge:", j.challenge || "-", "|", Date.now() - t, "ms | body:", String(j.body ?? j.message ?? "").slice(0, 200))
JS
)

RENEW_JS=$(cat <<'JS'
const a = pick(await accounts(), process.env.N)
const force = process.env.FORCE === "1"
const out = await workerCall("/renew", { email: a.email, force, ...(a.proxy ? { proxy: a.proxy } : {}) })
say((force ? "renew (forced) " : "renew ") + "for #" + process.env.N)
show("  answer", out)
JS
)

FORGET_JS=$(cat <<'JS'
const a = pick(await accounts(), process.env.N)
const out = await workerCall("/forget", { email: a.email })
say("forget #" + process.env.N)
show("  answer", out)
JS
)

DEL_JS=$(cat <<'JS'
if (process.env.CONFIRM !== "delete") { console.log("REFUSED: CONFIRM=delete is not set"); process.exit(3) }
const a = pick(await accounts(), process.env.N)
const t = Date.now()
const r = await fetch("http://127.0.0.1:3000/api/deleteAccount", { method: "DELETE", headers: { ...admin, "content-type": "application/json" }, body: JSON.stringify({ email: a.email }) })
const text = await r.text()
say("deleteAccount #" + process.env.N, "->", r.status, "|", Date.now() - t, "ms | body:", text.slice(0, 200))
console.log("PROFILE_ID=account-" + require("node:crypto").createHash("sha256").update(a.email).digest("hex").slice(0, 32))
JS
)

PROFILES_JS=$(cat <<'JS'
const crypto = require("node:crypto")
;(await accounts()).forEach((a, i) => console.log("account-" + crypto.createHash("sha256").update(a.email).digest("hex").slice(0, 32) + "\t#" + i + " " + label(a).slice(2) + "\t" + proxyOf(a)))
JS
)

case "$MODE" in
  state)
    docker exec "$Q" bun -e "$COMMON_JS$STATE_JS" 2>&1 | mask
    ;;
  health)
    docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status,await r.text()))' 2>&1 | cut -c1-600
    ;;
  profiles)
    docker exec "$Q" bun -e "$COMMON_JS$PROFILES_JS" 2>&1 > /root/.v2-profile-map.txt
    PV=/var/lib/docker/volumes/${S}_signin-profiles/_data
    echo "profile folders in the worker: $(ls -d "$PV"/account-* 2>/dev/null | wc -l)"
    for d in "$PV"/account-*; do
      [ -d "$d" ] || continue
      id=$(basename "$d")
      who=$(awk -F '\t' -v id="$id" '$1 == id { print $2 " | " $3 }' /root/.v2-profile-map.txt)
      echo "  $(stat -c '%y' "$d" | cut -c1-16)  $id  ${who:-belongs to NO account of the application}"
    done
    rm -f /root/.v2-profile-map.txt
    ;;
  egress)
    [ -n "$N" ] || { echo "usage: egress <account number>"; exit 2; }
    now=$(date -u +%s); last=$(cat "$LAST" 2>/dev/null || echo 0); left=$((65 - (now - last)))
    if [ "$left" -gt 0 ]; then echo "REFUSED: $left s are left of the minute between two live requests (prod clock)"; exit 3; fi
    date -u +%s > "$LAST"
    docker exec -e N="$N" "$Q" bun -e "$COMMON_JS$EGRESS_JS" 2>&1 | mask
    log_lines 3m
    ;;
  renew)
    [ -n "$N" ] || { echo "usage: renew <account number> [force]"; exit 2; }
    docker exec -e N="$N" -e FORCE="$([ "$ARG3" = force ] && echo 1 || echo 0)" "$Q" bun -e "$COMMON_JS$RENEW_JS" 2>&1 | mask
    ;;
  forget)
    [ -n "$N" ] || { echo "usage: forget <account number>"; exit 2; }
    docker exec -e N="$N" "$Q" bun -e "$COMMON_JS$FORGET_JS" 2>&1 | mask
    ;;
  del)
    [ -n "$N" ] || { echo "usage: del <account number> (with CONFIRM=delete)"; exit 2; }
    [ "${CONFIRM:-}" = delete ] || { echo "REFUSED: CONFIRM=delete is not set — nothing is deleted"; exit 3; }
    OUT=$(docker exec -e N="$N" -e CONFIRM=delete "$Q" bun -e "$COMMON_JS$DEL_JS" 2>&1)
    printf '%s\n' "$OUT" | grep -v '^PROFILE_ID=' | mask
    PID_NAME=$(printf '%s\n' "$OUT" | sed -n 's/^PROFILE_ID=//p')
    echo "profile folder of this account in the worker: $(docker exec "$W" sh -c "[ -d /app/profiles/$PID_NAME ] && echo PRESENT || echo absent")"
    echo "--- worker health now: $(docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status,await r.text()))' 2>&1 | cut -c1-400)"
    log_lines 3m
    echo "profile folder after: $(docker exec "$W" sh -c "[ -d /app/profiles/$PID_NAME ] && echo PRESENT || echo absent")"
    ;;
  *) echo "unknown mode $MODE"; exit 2 ;;
esac
