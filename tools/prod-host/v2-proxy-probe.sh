#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-proxy-probe.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   e01341cbe0d1f6de62022920511aa5082018ef99f0fd19a27106a8c242695099
# Since 28.11.2026 this file is the source too (Qwen2API-9gu, item 4); docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy differs from the
# host original by these comment lines and by one line of its own (Qwen2API-9gu, item 4): the
# mask takes an account address with a local part of one or two characters too, as every copy
# here does. Checked before it was taken in — addresses of
# private ranges, names of the owner's hosts, keys, tokens — none is in it, nor a uuid but the
# application's own name, which every copy here has; the proxy and its credentials are read on
# the host, from the file the header below names, and reach the container through stdin.
# It sends nothing into the app and reads no container's log: the common minute barrier of the
# other scripts here is not its to carry (Qwen2API-9gu, item 5, gave it to v2-pong.sh). No
# account is in what it prints; the mask of the host original's form that its output goes
# through takes a short local part too now. Its one load of a public page of chat.qwen.ai
# is a visit to qwen.ai all the same: one probe at a time.
# One instrumented, anonymous probe of a proxy against the public sign-in page of chat.qwen.ai:
# the worker's own browser with an EMPTY temporary profile — no account, no credentials are typed.
# It records what the failed sign-in could not: the status of the main document, how long it took,
# whether the sign-in form appeared, which requests failed. The temporary profile is removed after.
#   bash /root/v2-proxy-probe.sh <line of the credentials file whose proxy to probe>
set -u
S=m04skwsg8kck8ckwkc04ssss
N=${1:?line number}
CREDS=/root/.v2-accounts.tsv
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +%FT%TZ
LINE=$(tr -d '\r' < "$CREDS" | awk -F '\t' -v n="$N" 'NR == n { print; exit }')
[ -n "$LINE" ] || { echo "no line $N"; exit 2; }
HOST=$(printf '%s' "$LINE" | awk -F '\t' '{ print $3 }' | sed -E 's#^[a-z0-9]+://([^@]*@)?##')
echo "probe: anonymous page load of chat.qwen.ai/auth through $HOST (empty temporary profile, nothing typed)"

JS=$(cat <<'JS'
(async () => {
  const fs = require("node:fs")
  const path = require("node:path")
  const os = require("node:os")
  const line = fs.readFileSync(0, "utf8").replace(/\r/g, "").trim()
  const proxy = line.split("\t")[2]
  const u = new URL(proxy)
  const p = { server: u.protocol + "//" + u.hostname + (u.port ? ":" + u.port : ""), username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
  const { chromium } = require("/app/node_modules/playwright")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-"))
  const t = Date.now()
  const at = () => "+" + ((Date.now() - t) / 1000).toFixed(1) + "s"
  const failed = {}
  let context
  try {
    context = await chromium.launchPersistentContext(dir, {
      headless: true, viewport: { width: 1280, height: 800 }, locale: "en-US", chromiumSandbox: false,
      ignoreDefaultArgs: ["--enable-automation"], args: ["--disable-blink-features=AutomationControlled"],
      proxy: p, timeout: 30000
    })
    console.log(at(), "browser started")
    const page = context.pages()[0] || await context.newPage()
    const short = r => { try { const x = new URL(r.url()); return x.host + x.pathname.slice(0, 44) } catch { return r.url().slice(0, 60) } }
    const pending = new Map()
    const responses = []
    page.on("request", r => pending.set(r, { at: Date.now() - t, what: r.resourceType() + " " + short(r) }))
    page.on("requestfinished", r => pending.delete(r))
    page.on("requestfailed", r => {
      const k = (r.failure()?.errorText || "?") + " (" + short(r) + ")"
      failed[k] = (failed[k] || 0) + 1
      pending.delete(r)
    })
    page.on("response", res => responses.push("+" + (Date.now() - t) + "ms " + res.status() + " " + short(res.request())))
    let status = null, err = null
    const t0 = Date.now()
    try {
      const resp = await page.goto("https://chat.qwen.ai/auth", { waitUntil: "domcontentloaded", timeout: 45000 })
      if (resp) {
        status = resp.status()
        const h = resp.headers()
        console.log(at(), "main document:", status, "| content-type:", h["content-type"] || "-", "| x-region-restriction:", h["x-region-restriction"] || "-", "| server:", h["server"] || "-", "| took", Date.now() - t0, "ms")
      }
    } catch (e) { err = String(e.message).split("\n")[0].slice(0, 220) }
    console.log(at(), "goto /auth:", err ? "ERR " + err : "status " + status, "| url now:", page.url().split("?")[0].slice(0, 90))
    const t1 = Date.now()
    let form = false
    try {
      await page.locator('input[type="email"], input[name="email"], input[placeholder*="mail" i]').first().waitFor({ state: "visible", timeout: 20000 })
      form = true
    } catch {}
    console.log(at(), "email input visible:", form, "| waited", Date.now() - t1, "ms | title:", JSON.stringify((await page.title().catch(() => "")).slice(0, 90)))
    if (!form) {
      const text = (await page.content().catch(() => "")).replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 400)
      console.log("page text:", JSON.stringify(text))
    }
    const storage = await page.evaluate(() => { try { return { hasToken: Boolean(localStorage.getItem("token")), keys: Object.keys(localStorage).slice(0, 12) } } catch { return null } }).catch(() => null)
    console.log("localStorage of the empty profile:", JSON.stringify(storage))
    console.log("responses received (" + responses.length + "):")
    for (const r of responses.slice(0, 60)) console.log("   " + r)
    const still = [...pending.values()].map(i => "since +" + i.at + "ms " + i.what)
    console.log("still pending at the end (" + pending.size + "):")
    for (const r of still.slice(0, 30)) console.log("   " + r)
    const bad = Object.entries(failed).sort((a, b) => b[1] - a[1]).slice(0, 12)
    console.log("failed requests (" + bad.length + "):")
    for (const r of bad) console.log("   " + r[1] + "x " + r[0])
  } catch (e) {
    console.log(at(), "PROBE ERR", String(e.message).split("\n")[0].slice(0, 260))
  } finally {
    if (context) await context.close().catch(() => {})
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    console.log(at(), "temporary profile removed:", !fs.existsSync(dir))
  }
})()
JS
)
printf '%s\n' "$LINE" | docker exec -i -e NODE_PATH=/app/node_modules "$W" node -e "$JS" 2>&1 \
  | sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g; s/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/[A-Za-z0-9+\/]{80,}/{redacted}/g' \
  | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/' | cut -c1-400
echo "chromium processes in the worker after the probe: $(docker exec "$W" sh -c 'ls -l /proc/*/exe 2>/dev/null | grep -i -c chrom')"
