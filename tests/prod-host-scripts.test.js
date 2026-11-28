const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const scripts = path.join(root, 'tools', 'prod-host')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
// The shell the scripts are written for. On Windows the first `bash` of the PATH may be another system's
// (the Linux subsystem's): it would not read these paths, and is not taken for the one.
const probe = spawnSync('bash', ['-c', 'uname -s'], { encoding: 'utf8' })
const bashHere = probe.status === 0 && !(process.platform === 'win32' && /linux/i.test(probe.stdout))

test('every script of tools/prod-host parses', { skip: bashHere ? false : 'no bash here to parse them' }, () => {
    const names = fs.readdirSync(scripts).filter(name => name.endsWith('.sh'))
    assert.ok(names.length >= 12, `${names.length} scripts`)
    for (const name of names) {
        const run = spawnSync('bash', ['-n', path.join(scripts, name)], { encoding: 'utf8' })
        assert.equal(run.status, 0, `${name}: ${run.stderr}`)
    }
})

// Since Qwen2API-skb (2026-11-28): the counter of "requests to /v1/" in v2-verify.sh read lines carrying `/v1/chat`,
// which the app does not write — on 27.11 it said 0 while 63 chat requests had come in an hour (Qwen2API-eaa,
// 27.11, 14:20 UTC). The app says a chat request with `发送聊天请求` (src/utils/request.js); a failed request's
// ERROR line begins with the same words, and is counted too.

test('v2-verify.sh counts the chat requests by a line the app writes', () => {
    // The commands only: the header's comment says what the counter used to read.
    const script = read('tools/prod-host/v2-verify.sh').split('\n').filter(line => !line.startsWith('#')).join('\n')
    assert.match(script, /requests to \/v1\/ \$\(docker logs "\$Q" 2>&1 \| grep -a -c '发送聊天请求'\)/)
    assert.doesNotMatch(script, /\/v1\/chat/)
    assert.ok(read('src/utils/request.js').includes("logger.network(`发送聊天请求`, 'REQUEST')"), 'reworded: the app\'s line')
})
