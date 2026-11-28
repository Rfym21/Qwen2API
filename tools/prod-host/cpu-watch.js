// Repository tool since 28.11.2026 (Qwen2API-skb, item 8): taken from a volatile directory of the
// development machine as it stood that day; sha256 of that file:
// 6acfa5354ec2b2b330c7e3be047b3144c1acd87d6d3bda9df58c1a9e4e105001. It runs inside the worker's
// container — docker exec -i <worker> node - <seconds> <step ms> < tools/prod-host/cpu-watch.js:
// the CPU of each account's browser processes, by its profile folder; so the account a request
// went to is told. Reads /proc only.
// Changed in the repository for the linter (Qwen2API-skb): two starting values and a variable it never read are gone.
// Changed again (Qwen2API-9gu, item 6): the start record’s field `hz` is `cpus` — it holds the number of processors
// the machine has (os().cpus().length), not a tick rate; nothing in the repository read the field.

// Работает внутри контейнера воркера: node - <секунды> <шаг мс> — читает /proc, группирует CPU (ticks utime+stime) процессов
// по каталогу профиля (account-<8 hex>). Ничего не меняет, никуда не ходит. Печать: JSON-строки.
const [DUR = '3', STEP = '250'] = process.argv.slice(2)
const fs = require('fs')
const snap = () => { const m = new Map()
  for (const d of fs.readdirSync('/proc')) { if (!/^\d+$/.test(d)) continue
    let cmd, st
    try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8'); st = fs.readFileSync(`/proc/${d}/stat`, 'utf8') } catch { continue }
    const u = /user-data-dir=\/app\/profiles\/(account-[0-9a-f]{8})/.exec(cmd); if (!u) continue
    const f = st.slice(st.lastIndexOf(')') + 2).split(' ')
    m.set(u[1], (m.get(u[1]) || 0) + Number(f[11]) + Number(f[12])) }
  return m }
const sleep = ms => new Promise(r => setTimeout(r, ms))
;(async () => {
  const t0 = Date.now(); let prev = snap(); const total = new Map()
  console.log(JSON.stringify({ at: 0, kind: 'start', accounts: [...prev.keys()], procs: prev.size, cpus: require('os').cpus().length }))
  while (Date.now() - t0 < Number(DUR) * 1000) {
    await sleep(Number(STEP)); const s = snap(); const at = Date.now() - t0; const d = {}
    for (const [k, v] of s) { const x = v - (prev.get(k) || 0); if (x) { d[k.slice(8, 16)] = x; total.set(k, (total.get(k) || 0) + x) } }
    prev = s
    if (Object.keys(d).length) console.log(JSON.stringify({ at, d }))
  }
  console.log(JSON.stringify({ kind: 'total', ticks: Object.fromEntries([...total].map(([k, v]) => [k.slice(8, 16), v])) }))
})()
