#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-proxy-speed.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   9e094f1190c981b127b930c417685b990b1f1e6da06afd37c8169620aac5a1d4
# Since 28.11.2026 this file is the source too (Qwen2API-9gu, item 4); docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy differs from the
# host original by these comment lines and by one line of its own (Qwen2API-9gu, item 4): the
# mask takes an account address with a local part of one or two characters too, as every copy
# here does. Checked before it was taken in — addresses of
# private ranges, names of the owner's hosts, keys, tokens — none is in it, nor a uuid but the
# application's own name, which every copy here has; the proxies' credentials are read on the
# host, from the file the header below names, and reach the container through stdin.
# It sends nothing into the app and reads no container's log: the common minute barrier of the
# other scripts here is not its to carry. An account comes out of it as the first three
# characters of its local part and `***@domain` — the script's own doing —, over the mask of
# the host original's form, which takes a short local part too now.
# Read-only measurement of the account proxies against neutral hosts — qwen.ai is not touched.
# For each proxy of the credentials file: the exit address it shows, and the speed of a 200 KB
# download. The same run for every proxy, so one of them serves as the control for the others.
# Credentials come from the mode-600 file on the host and go to the container through stdin.
#   bash /root/v2-proxy-speed.sh [bytes]
set -u
S=m04skwsg8kck8ckwkc04ssss
BYTES=${1:-200000}
CREDS=/root/.v2-accounts.tsv
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +%FT%TZ

JS=$(cat <<'JS'
import net from "node:net"
import tls from "node:tls"
import fs from "node:fs"
// With a top-level await Node runs this as an ES module: imports, not require.
const line = fs.readFileSync(0, "utf8").replace(/\r/g, "").trim()
const [email, , proxy] = line.split("\t")
const [local, domain] = String(email || "").split("@")
const who = (local ? local.slice(0, 3) : "???") + "***@" + (domain || "?")
const bytes = Number(process.env.BYTES || 200000)
const u = new URL(proxy)
const auth = Buffer.from(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password)).toString("base64")

// CONNECT through the proxy, then TLS to the target, then one GET. Resolves with what was seen.
const viaProxy = (host, path, budgetMs) => new Promise(resolve => {
  const t = Date.now()
  const out = { proxyMs: null, tlsMs: null, status: null, bytes: 0, ms: null, error: null, body: "" }
  const finish = () => { out.ms = Date.now() - t; s.destroy(); resolve(out) }
  const s = net.connect({ host: u.hostname, port: Number(u.port || 80), timeout: budgetMs })
  let stage = "proxy"
  let raw = ""
  let secure
  s.once("connect", () => s.write("CONNECT " + host + ":443 HTTP/1.1\r\nHost: " + host + ":443\r\nProxy-Authorization: Basic " + auth + "\r\n\r\n"))
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => { out.error = "TIMEOUT at " + stage; finish() }, budgetMs)
  }
  let timer
  arm()
  s.on("data", function onData(d) {
    raw += d.toString("latin1")
    const edge = raw.indexOf("\r\n\r\n")
    if (edge === -1) return
    s.removeListener("data", onData)
    out.proxyMs = Date.now() - t
    out.status = raw.split("\r\n")[0]
    if (!/^HTTP\/1\.[01] 200/.test(out.status)) { out.error = "proxy refused"; return finish() }
    stage = "tls"
    arm()
    const rest = raw.slice(edge + 4)
    secure = tls.connect({ socket: s, servername: host, rejectUnauthorized: true })
    secure.once("secureConnect", () => {
      out.tlsMs = Date.now() - t
      stage = "body"
      arm()
      secure.write("GET " + path + " HTTP/1.1\r\nHost: " + host + "\r\nUser-Agent: curl/8.5.0\r\nAccept: */*\r\nConnection: close\r\n\r\n")
    })
    let head = rest, bodyStart = -1, chunks = []
    if (rest) chunks.push(Buffer.from(rest, "latin1"))
    secure.on("data", c => { chunks.push(c); if (bodyStart === -1) { head = Buffer.concat(chunks).toString("latin1"); bodyStart = head.indexOf("\r\n\r\n") } })
    secure.on("end", () => {
      const all = Buffer.concat(chunks)
      const at = all.indexOf("\r\n\r\n")
      const h = (at === -1 ? all.toString("latin1") : all.slice(0, at).toString("latin1")).split("\r\n")
      out.status = h[0]
      out.body = at === -1 ? "" : all.slice(at + 4).toString("utf8")
      out.bytes = at === -1 ? 0 : all.length - at - 4
      finish()
    })
    secure.on("error", e => { out.error = "TLS: " + (e.code || e.message); finish() })
  })
  s.on("timeout", () => { out.error = "TIMEOUT at " + stage; finish() })
  s.on("error", e => { out.error = "socket: " + (e.code || e.message); finish() })
})

const ip = await viaProxy("api.ipify.org", "/?format=json", 20000)
const dl = await viaProxy("speed.cloudflare.com", "/__down?bytes=" + bytes, 60000)
let exitIp = "?"
try { exitIp = JSON.parse(ip.body).ip || "?" } catch {}
const kbps = dl.bytes > 0 && dl.ms ? Math.round(dl.bytes / 1024 / (dl.ms / 1000)) : 0
console.log(who + " | " + u.protocol + "//<user>:<pass>@" + u.host
  + " | exit address: " + exitIp + " (proxy " + ip.proxyMs + " ms, tls " + ip.tlsMs + " ms, total " + ip.ms + " ms" + (ip.error ? ", " + ip.error : "") + ")"
  + " | download " + Math.round(dl.bytes / 1024) + " KiB: " + dl.ms + " ms = " + kbps + " KiB/s (" + dl.status + (dl.error ? ", " + dl.error : "") + ")")
JS
)
i=0
while IFS= read -r l; do
  i=$((i + 1)); [ -n "$l" ] || continue
  printf '%s\n' "$l" | docker exec -i -e BYTES="$BYTES" "$W" node -e "$JS" 2>&1 \
    | sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g' | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/' | cut -c1-400
  sleep 3
done < <(tr -d '\r' < "$CREDS" | awk -F '\t' '{ print $3 }' | sort -u | while IFS= read -r p; do printf 'proxy\t-\t%s\n' "$p"; done)
