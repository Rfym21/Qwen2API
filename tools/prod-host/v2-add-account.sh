#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-add-account.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   4d80c2881e61269b301f86fa19e0556788ba540ae819009c8ef63297b9739207
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines and by two lines of its own (Qwen2API-skb):
# the mask takes an account address with a local part of one or two characters too.
# Add accounts to the application through its own admin API — what the panel's "add account" does —
# from inside the app container: POST /api/setAccount {email, password, proxy}. ONE account per run.
# The admin key is read inside the container and never printed. The credentials come from a mode-600
# file on the host and reach the container through stdin, not through argv. A login is a visit to
# qwen.ai: one at a time, with a pause, and the log says what became of it.
#   bash /root/v2-add-account.sh proxycheck     each proxy: reachable, and does it accept its credentials
#                                               (CONNECT to a neutral host; qwen.ai is not touched)
#   bash /root/v2-add-account.sh dry            what would be sent, masked; and does the admin key work here
#   bash /root/v2-add-account.sh add <n>        add line n of the credentials file — one login
#   bash /root/v2-add-account.sh list           accounts, masked (no password, no token)
set -u
S=m04skwsg8kck8ckwkc04ssss
MODE=${1:-list}
N=${2:-}
CREDS=/root/.v2-accounts.tsv
LAST=/root/.v2-login-last
PAUSE=75
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +%FT%TZ

[ -r "$CREDS" ] || { echo "no credentials file at $CREDS"; exit 4; }
LINES=$(tr -d '\r' < "$CREDS" | grep -c -E '[A-Za-z0-9._%+-]+@')

# Every password of the file is masked in what is shown, wherever it turns up.
SECRETS=$(tr -d '\r' < "$CREDS" | awk -F '\t' 'NF >= 2 { print $2 }' | sort -u | sed -e 's/[][\.*^$()+?{}|]/\\&/g' | awk '{ printf "s/%s/<pass>/g;", $0 }')
mask() {
  sed -E "$SECRETS" \
  | sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g; s/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/[A-Za-z0-9+\/]{80,}/{redacted}/g' \
  | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' \
  | sed -E 's/\x1b\[[0-9;]*m//g' | cut -c1-330
}
masked_email() { printf '%s' "$1" | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/'; }
proxy_host() { printf '%s' "$1" | sed -E 's#^[a-z0-9]+://([^@]*@)?##'; }
line_of() { tr -d '\r' < "$CREDS" | awk -F '\t' -v n="$1" 'NR == n { print; exit }'; }

LIST_JS=$(cat <<'JS'
const crypto = require("node:crypto")
const r = await fetch("http://127.0.0.1:3000/api/getAllAccounts", { headers: { Authorization: "Bearer " + process.env.API_KEY } })
const j = await r.json().catch(() => ({}))
console.log("getAllAccounts", r.status, "| total:", j.total, "| returned:", (j.data || []).length)
const now = Date.now()
;(j.data || []).forEach((a, i) => {
  const [local, domain] = String(a.email || "").split("@")
  const raw = a.expires
  const ms = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : raw ? Date.parse(raw) : NaN
  const hours = Number.isFinite(ms) ? Math.round((ms - now) / 3600000) : null
  let proxy = "none"
  if (a.proxy) { try { const u = new URL(a.proxy); proxy = u.protocol + "//" + (u.username ? "<user>:<pass>@" : "") + u.host } catch { proxy = "set (unparsed)" } }
  console.log(" #" + i, (local ? local.slice(0, 3) : "???") + "***@" + (domain || "?"), "| expires:", Number.isFinite(ms) ? new Date(ms).toISOString() : raw, "| hours left:", hours,
    "| password:", a.password ? "set" : "none", "| token:", a.token ? "set" : "none", "| proxy:", proxy)
})
JS
)

PROXY_JS=$(cat <<'JS'
const net = require("node:net")
const line = require("node:fs").readFileSync(0, "utf8").replace(/\r/g, "").trim()
const [email, , proxy] = line.split("\t")
const [local, domain] = String(email || "").split("@")
const who = (local ? local.slice(0, 3) : "???") + "***@" + (domain || "?")
if (!proxy) { console.log(who + " | no proxy on the line"); process.exit(0) }
const u = new URL(proxy)
const auth = Buffer.from(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password)).toString("base64")
const t = Date.now()
const s = net.connect({ host: u.hostname, port: Number(u.port || 80), timeout: 12000 })
const done = what => { console.log(who + " | " + u.protocol + "//<user>:<pass>@" + u.host + " | " + what + " | " + (Date.now() - t) + " ms"); s.destroy(); }
let buf = ""
s.on("connect", () => s.write("CONNECT api.ipify.org:443 HTTP/1.1\r\nHost: api.ipify.org:443\r\nProxy-Authorization: Basic " + auth + "\r\n\r\n"))
s.on("data", d => {
  buf += d.toString("latin1")
  if (!buf.includes("\r\n\r\n")) return
  const head = buf.split("\r\n")
  const names = head.slice(1).filter(Boolean).map(l => l.split(":")[0]).join(",")
  done(head[0] + " | header names: " + (names || "(none)"))
})
s.on("timeout", () => done("TIMEOUT (no answer)"))
s.on("error", e => done("ERR " + (e.code || e.message)))
JS
)

ADD_JS=$(cat <<'JS'
const [email, password, proxy] = (await Bun.stdin.text()).replace(/\r/g, "").trim().split("\t")
const started = Date.now()
const at = () => "+" + ((Date.now() - started) / 1000).toFixed(1) + "s"
const cutter = new AbortController()
const timer = setTimeout(() => cutter.abort(new Error("the client gave up after 300 s")), 300000)
try {
  const r = await fetch("http://127.0.0.1:3000/api/setAccount", {
    method: "POST", signal: cutter.signal,
    headers: { Authorization: "Bearer " + process.env.API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, ...(proxy ? { proxy } : {}) })
  })
  const text = await r.text()
  console.log("setAccount", r.status, at(), "| body:", text.slice(0, 500))
} catch (e) { console.log("FETCH ERR", e?.name || "", e.message, at()) }
clearTimeout(timer)
JS
)

DRY_JS=$(cat <<'JS'
const [email, password, proxy] = (await Bun.stdin.text()).replace(/\r/g, "").trim().split("\t")
const [local, domain] = String(email || "").split("@")
console.log("would add:", (local ? local.slice(0, 3) : "???") + "***@" + (domain || "?"), "| password: " + (password ? password.length + " chars" : "MISSING"),
  "| proxy: " + (proxy ? (() => { try { const u = new URL(proxy); return u.protocol + "//" + (u.username ? "<user>:<pass>@" : "") + u.host } catch { return "UNPARSABLE" } })() : "(none)"))
const r = await fetch("http://127.0.0.1:3000/api/getAllAccounts", { headers: { Authorization: "Bearer " + process.env.API_KEY } })
console.log("admin key inside the container: present " + Boolean(process.env.API_KEY) + " | getAllAccounts " + r.status + " (200 = the key is the admin key, 403 = it is not)")
JS
)

case "$MODE" in
  list)
    docker exec "$Q" bun -e "$LIST_JS" 2>&1 | mask
    echo "worker: $(docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status,await r.text()))' 2>&1 | cut -c1-300)"
    ;;
  proxycheck)
    i=0
    while IFS= read -r l; do
      i=$((i + 1)); [ -n "$l" ] || continue
      printf '%s\n' "$l" | docker exec -i "$W" node -e "$PROXY_JS" 2>&1 | mask
    done < <(tr -d '\r' < "$CREDS")
    ;;
  dry)
    i=0
    while IFS= read -r l; do
      i=$((i + 1)); [ -n "$l" ] || continue
      printf '%s\n' "$l" | docker exec -i "$Q" bun -e "$DRY_JS" 2>&1 | mask | sed "s/^/line $i: /"
    done < <(tr -d '\r' < "$CREDS")
    ;;
  add)
    case "$N" in ''|*[!0-9]*) echo "usage: add <line number>"; exit 2 ;; esac
    LINE=$(line_of "$N"); [ -n "$LINE" ] || { echo "no line $N in $CREDS"; exit 2; }
    now=$(date -u +%s); last=$(cat "$LAST" 2>/dev/null || echo 0); left=$((PAUSE - (now - last)))
    if [ "$left" -gt 0 ]; then echo "REFUSED: $left s are left of the pause between two logins (prod clock)"; exit 3; fi
    date -u +%s > "$LAST"
    echo "adding line $N: $(masked_email "${LINE%%$'\t'*}") through $(proxy_host "${LINE##*$'\t'}") — one login"
    printf '%s\n' "$LINE" | docker exec -i "$Q" bun -e "$ADD_JS" 2>&1 | mask
    RC=${PIPESTATUS[1]}
    echo "client exit: $RC"
    echo "--- worker log (8m)"
    docker logs --since 8m "$W" 2>&1 | grep -a -E 'session|login|resident|renew|error|Error|proxy|stopping|listening' | mask | tail -n 30
    echo "--- app log (8m)"
    docker logs --since 8m "$Q" 2>&1 | grep -a -E 'ACCOUNT|TOKEN|signin-worker|V2SESSION|ERROR|WARN|登录|账号|账户|代理|proxy' | mask | tail -n 40
    docker exec "$Q" bun -e "$LIST_JS" 2>&1 | mask
    ;;
  *) echo "unknown mode $MODE"; exit 2 ;;
esac
