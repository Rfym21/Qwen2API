const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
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
    // The counter beside it takes -a too: without, a byte that is not UTF-8 makes grep say "Binary file … matches" for the number.
    assert.match(script, /creation failures \$\(docker logs "\$Q" 2>&1 \| grep -a -c 'Qwen chat creation failed'\)/)
    assert.doesNotMatch(script, /\/v1\/chat/)
    assert.ok(read('src/utils/request.js').includes("logger.network(`发送聊天请求`, 'REQUEST')"), 'reworded: the app\'s line')
})

// Qwen2API-ztm (found by a reading review on 28.11.2026): `del-during <account#> [delay s, 5]` read its delay from the
// fourth argument, which the mode never has — a delay given to it was ignored, and the wait was the 2 s of renew-during.
// The parsing is cut out of the file and run by bash as the script runs it: the preamble’s assignments and the lines
// of a mode up to its first step that is not about arguments.

// The lines of a script from the one that begins with `from` up to the one that begins with `to`.
function cut(lines, from, to) {
    const first = lines.findIndex(line => line.startsWith(from))
    const last = lines.findIndex((line, i) => i > first && line.startsWith(to))
    assert.ok(first >= 0 && last > first, `${from} … ${to}`)
    return lines.slice(first, last).join('\n')
}

test('v2-stream.sh reads the delay of del-during from the third argument — a number, else 5 s — and renew-during as before', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-stream-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const source = read('tools/prod-host/v2-stream.sh')
    const lines = source.split('\n')
    const preamble = cut(lines, 'MODE=${1:?mode}', 'LAST=')
    const script = path.join(dir, 'args.sh').replace(/\\/g, '/')
    const delayOf = (mode, args, echo = '"$DELAY"') => {
        fs.writeFileSync(script, ['set -u', preamble, 'case "$MODE" in', cut(lines, `  ${mode})`, '    barrier'), 'esac', `echo ${echo}`].join('\n') + '\n')
        const run = spawnSync('bash', [script, mode, ...args], { encoding: 'utf8', env: { ...process.env, CONFIRM: 'delete' } })
        assert.equal(run.status, 0, `${mode} ${args.join(' ')}: ${run.stderr}`)
        return run.stdout.trim()
    }
    const delays = (mode, calls, echo) => calls.map(args => [args.join(' ') || '(none)', delayOf(mode, args, echo)])
    // What the usage in the header promises: `del-during <account#> [delay s, 5]`.
    assert.match(source, /v2-stream\.sh del-during <account#> \[delay s, 5\]/)
    assert.deepEqual(delays('del-during', [['1', '7'], ['1'], ['1', 'x'], ['1', ''], ['2', '12']]),
        [['1 7', '7'], ['1', '5'], ['1 x', '5'], ['1 ', '5'], ['2 12', '12']])
    // renew-during <account#> [story|img] [delay s, 2]: the kind is the third argument there and the delay the fourth,
    // and they stay so.
    assert.deepEqual(delays('renew-during', [['1', 'story', '4'], ['1', 'img', '9'], ['1', 'img'], ['1', 'img', 'x'], ['1']], '"$DELAY $KIND"'),
        [['1 story 4', '4 story'], ['1 img 9', '9 img'], ['1 img', '2 img'], ['1 img x', '3 img'], ['1', '2 story']])
    // The delay a mode reads is the one it sleeps by: in the lines of the mode there is one sleep, and it is of "$DELAY".
    for (const mode of ['del-during', 'renew-during']) {
        assert.deepEqual([...cut(lines, `  ${mode})`, '    ;;').matchAll(/\bsleep ([^;\n]+)/g)].map(match => match[1].trim()), ['"$DELAY"'], `${mode}: the sleep`)
    }
})

// Since Qwen2API-skb (2026-11-28), after a reading review: the runbook says of every script here that addresses are masked,
// and four of them masked JWTs only (v2-media.sh, v2-abort.sh, v2-pong.sh) or nothing (v2-verify.sh) — a line of the app's
// `v2 会话已续期` came out with the account whole. A script that reads a container's log carries the rule, in its form that
// takes a local part of one or two characters too; and a line of it that prints the app's log passes the rule, or a mask
// that has it, or counts only, or writes the file the masks are made from.

test('every script that reads a container’s log masks account addresses, and a line that prints the app’s log goes through the mask', () => {
    // The rule as the scripts spell it, in sed and in JavaScript.
    const rule = /\(\[A-Za-z0-9\._%\+-\]\{1,3\}\)\[A-Za-z0-9\._%\+-\]\*@\(\[A-Za-z0-9\.-\]\+\)/
    const ruleOfThree = /\(\[A-Za-z0-9\._%\+-\]\{3\}\)\[A-Za-z0-9\._%\+-\]\*@\(\[A-Za-z0-9\.-\]\+\)/
    const masked = line => rule.test(line) || line.includes('| mask') || /grep -a? -c /.test(line) || line.includes('> "$OUT/')
    let readers = 0
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh'))) {
        const script = fs.readFileSync(path.join(scripts, name), 'utf8')
        if (!script.includes('docker logs')) continue
        readers++
        assert.match(script, rule, `${name}: the rule`)
        assert.doesNotMatch(script, ruleOfThree, `${name}: the rule that left a local part of one or two characters whole`)
        // A named mask is one that has the rule: the function `mask() { … }` — on one line, or up to the line that closes it.
        const lines = script.split('\n')
        const at = lines.findIndex(line => line.startsWith('mask() {'))
        const maskFunction = at < 0 ? '' : lines[at].trimEnd().endsWith('}')
            ? lines[at]
            : lines.slice(at, lines.findIndex((line, i) => i > at && line === '}') + 1).join('\n')
        for (const line of lines.filter(line => /docker logs .*"\$Q"/.test(line))) {
            assert.ok(masked(line), `${name}: a line that prints the app's log goes through no mask: ${line.slice(0, 80)}`)
            if (line.includes('| mask')) assert.ok(maskFunction && rule.test(maskFunction), `${name}: mask() has not the rule`)
        }
    }
    assert.ok(readers >= 10, `${readers} scripts read a container's log`)
})
