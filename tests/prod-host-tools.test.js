const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { spawnSync } = require('node:child_process')

// The reading tools of tools/prod-host (Qwen2API-skb, item 8; after a reading review of 28.11) print what a log
// holds of an account only masked: an address, be its local part short or long; a JWT; a password and a key in
// a URL — and a match that cuts an address shows the masked pieces. They run as commands, on files made for them.
const tools = path.join(__dirname, '..', 'tools', 'prod-host')
const read = name => fs.readFileSync(path.join(tools, name), 'utf8')
const tool = (name, args) => spawnSync(process.execPath, [path.join(tools, name), ...args], { encoding: 'utf8' })
const run = (name, args) => {
    const result = tool(name, args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
}
const scratch = t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-tools-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

test('print.js masks an address be its local part short or long, a JWT, a password in a URL and a key of a URL — and keeps the rest', t => {
    const file = path.join(scratch(t), 'app.log')
    fs.writeFileSync(file, [
        '2026-11-28 10:00:00 [INFO] [V2SESSION] ✅ v2 会话已续期 (ab@example.com, 触发原因: x)',
        'x@example.com abcde@example.co.uk eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig',
        'https://example.com/a?key=SECRET123&x=1 http://user:pass@example.com/r?sign=abc',
        'no address here: chatCreationTransport=browser, key: value',
        '\u001b[2m2026-11-28 10:00:01\u001b[0m colored'
    ].join('\n'))
    assert.equal(run('print.js', [file]), [
        '2026-11-28 10:00:00 [INFO] [V2SESSION] ✅ v2 会话已续期 (ab***@example.com, 触发原因: x)',
        'x***@example.com abc***@example.co.uk <jwt>',
        'https://example.com/a?key=<redacted>&x=1 http://user:<redacted>@example.com/r?sign=<redacted>',
        'no address here: chatCreationTransport=browser, key: value',
        '2026-11-28 10:00:01 colored'
    ].join('\n') + '\n')
    // A sign cut in the middle by the log's own cut does not turn the whole output to garbage: it is read softly.
    const cut = path.join(path.dirname(file), 'cut.log')
    fs.writeFileSync(cut, Buffer.concat([Buffer.from('before '), Buffer.from([0xE2, 0x9C]), Buffer.from(' after')]))
    const shown = run('print.js', [cut, '1', '1'])
    assert.ok(shown.startsWith('before ') && shown.includes(' after'), JSON.stringify(shown))
    // Lines are chosen by number.
    assert.equal(run('print.js', [file, '4', '4']).split('\n')[0], 'no address here: chatCreationTransport=browser, key: value')
})

test('ctx.js masks a line before it searches it: a match that cuts an address shows its masked pieces', t => {
    const file = path.join(scratch(t), 'app.log')
    fs.writeFileSync(file, 'line one john@example.com end\nline two ab@example.com end\nnothing\n')
    const out = run('ctx.js', [file, 'example\\.com end', 10, 0, 5])
    // Ten characters before each match: the end of the masked address, not the address.
    assert.match(out, /1: ne joh\*\*\*@⟦example\.com end⟧/)
    assert.match(out, /2: two ab\*\*\*@⟦example\.com end⟧/)
    // The local part is never whole, be it long or short, and the sign before the domain is masked.
    assert.doesNotMatch(out, /john|hn@|ab@/)
    assert.match(out, /: 2 matches\]/)
})

test('hour-stats.js and count.js read a directory that has the masked copies only — what fetch-logs.sh keeps — and count.js says its usage without a directory', t => {
    const dir = scratch(t)
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-11-28T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        '2026-11-28 10:00:01 [INFO] [REQUEST] 🌐 发送聊天请求',
        // A whole answer asked for once more, and — since Qwen2API-6qx — a stream too: begun, and delivered.
        '2026-11-28 10:00:02 [WARN] [REQUEST] ⚠️ 非流式整体重试 (原因: chats_new_timeout)',
        '2026-11-28 10:00:03 [INFO] [REQUEST] 📝 非流式整体重试成功 (原因: chats_new_timeout)',
        '2026-11-28 10:00:04 [WARN] [REQUEST] ⚠️ 流式整体重试 (原因: upstream_5xx, 502)',
        '2026-11-28 10:00:05 [INFO] [REQUEST] 📝 流式整体重试成功 (原因: upstream_5xx, 502)',
        '2026-11-28 10:00:06 [WARN] [REQUEST] ⚠️ 流式整体重试 (原因: upstream_broke, egress_failed)',
        // Since Qwen2API-jy9: a request switched for the daily-limit notice as long as another account was left for
        // the model; the delivered line says how many switches it took.
        '2026-11-28 10:00:07 [WARN] [REQUEST] ⚠️ 非流式整体重试 (原因: daily_limit_notice)',
        '2026-11-28 10:00:08 [WARN] [REQUEST] ⚠️ 非流式整体重试 (原因: daily_limit_notice)',
        '2026-11-28 10:00:09 [INFO] [REQUEST] 📝 非流式整体重试成功 (原因: daily_limit_notice, 2 switches)',
        '2026-11-28 10:00:10 [WARN] [REQUEST] ⚠️ 流式整体重试 (原因: daily_limit_notice)',
        '2026-11-28 10:00:11 [INFO] [REQUEST] 📝 流式整体重试成功 (原因: daily_limit_notice, 1 switch)'
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /requests \(发送聊天请求\): 1/)
    assert.match(stats, /jk9 retries started: 6 /)
    assert.match(stats, /jk9 retries delivered: 4 .*\["daily_limit_notice",2\]/, 'the switches are no part of the reason')
    assert.match(stats, /6qx stream retries started: 3 \| delivered: 2/)
    assert.match(stats, /jy9 notice switches of the delivered: 3 over 2 request\(s\) \| more than one switch: 1/)
    assert.match(run('count.js', [dir]), /egress-stream heads all:/)
    const usage = tool('count.js', [])
    assert.equal(usage.status, 2)
    assert.match(usage.stderr, /usage: node count\.js <log dir>/)
})

// Qwen2API-9gu, item 6 (2026-11-28): the start record of cpu-watch.js told the number of processors under the name
// `hz`, which is a tick rate. It is `cpus` now. The script reads /proc, so it does not run outside Linux: the
// record is taken out of the file and made as the script makes it.

test('cpu-watch.js: the start record names the number of processors `cpus`, and nothing of it is `hz`', () => {
    const source = read('cpu-watch.js')
    // The number is compared with the machine's own: where the machine tells none, the comparison would say nothing.
    assert.ok(os.cpus().length > 0, 'this machine tells its processors')
    const line = source.split('\n').find(text => text.includes("kind: 'start'"))
    const literal = /\bJSON\.stringify\((\{.*\})\)/.exec(line)[1]
    // As the script makes it, with the processes of two accounts seen; read back from JSON, as its reader has it.
    const record = JSON.parse(JSON.stringify(vm.runInNewContext(`(${literal})`, { prev: new Map([['account-01234567', 10], ['account-89abcdef', 5]]), require })))
    assert.deepEqual(record, { at: 0, kind: 'start', accounts: ['account-01234567', 'account-89abcdef'], procs: 2, cpus: os.cpus().length })
    // The commands only: the header’s comment says what the field was called.
    assert.doesNotMatch(source.split('\n').filter(text => !text.startsWith('//')).join('\n'), /\bhz\b/)
})
