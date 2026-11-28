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
// Since Qwen2API-9gu, item 4: no script here carries the rule of three at all — the proxy probes masked with it, over
// what they print themselves.

test('every script that reads a container’s log masks account addresses, and a line that prints the app’s log goes through the mask', () => {
    // The rule as the scripts spell it, in sed and in JavaScript.
    const rule = /\(\[A-Za-z0-9\._%\+-\]\{1,3\}\)\[A-Za-z0-9\._%\+-\]\*@\(\[A-Za-z0-9\.-\]\+\)/
    const ruleOfThree = /\(\[A-Za-z0-9\._%\+-\]\{3\}\)\[A-Za-z0-9\._%\+-\]\*@\(\[A-Za-z0-9\.-\]\+\)/
    const masked = line => rule.test(line) || line.includes('| mask') || /grep -a? -c /.test(line) || line.includes('> "$OUT/')
    let readers = 0
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh'))) {
        const script = fs.readFileSync(path.join(scripts, name), 'utf8')
        assert.doesNotMatch(script, ruleOfThree, `${name}: the rule that left a local part of one or two characters whole`)
        if (!script.includes('docker logs')) continue
        readers++
        assert.match(script, rule, `${name}: the rule`)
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

// Qwen2API-9gu, item 5 (2026-11-28): v2-pong.sh live was the one live mode of the host without the common minute
// barrier. Every copy that sends a request into the app sends one run at a time, 65 s apart by the prod host's own
// clock: the mark in /root/.v2-media-last, as v2-media.sh has it. The barrier is told by its parts — the mark’s
// file, a line that reads it, a line that writes it, the refusal —, and, where it is a function, by as many lines
// that call it as the script starts clients; where it stands in the script’s own way, by its place before the request.

const SENDERS = ['v2-abort-media.sh', 'v2-abort.sh', 'v2-media.sh', 'v2-pong.sh', 'v2-stream.sh']

test('every script that sends a request into the app carries the common minute barrier', () => {
    const senders = []
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh'))) {
        const commands = fs.readFileSync(path.join(scripts, name), 'utf8').split('\n').filter(line => !line.startsWith('#'))
        // A request into the app is told by its route, be it one of those the scripts send today or another.
        if (!commands.some(line => /\/v1\/[a-z]/.test(line))) continue
        senders.push(name)
        const what = commands.join('\n')
        const first = pattern => commands.findIndex(text => pattern.test(text))
        const last = pattern => commands.findLastIndex(text => pattern.test(text))
        assert.match(what, /^LAST=\/root\/\.v2-media-last$/m, `${name}: the mark’s file`)
        assert.ok(first(/cat "\$LAST"/) >= 0, `${name}: the mark is read`)
        assert.match(what, /> "\$LAST"/, `${name}: the mark is written`)
        // The refusal ends the script with 3 — on the same line, or up to two lines later: a script may take its
        // temporary file away in between.
        assert.match(what, /REFUSED: \$left s are left of the minute between two live requests(?:[^\n]*\n){0,2}[^\n;]*;?\s*exit 3/, `${name}: the refusal`)
        if (what.includes('barrier() {')) {
            // The barrier is a function here: it is called once for every line that starts a client — one call less,
            // and that mode sends free of it. (The function’s own line has it followed by a bracket, not a space.)
            const calls = commands.filter(text => /^\s*barrier$/.test(text)).length
            const starts = commands.filter(text => /(^|[\s;])start_client /.test(text)).length
            assert.ok(calls > 0, `${name}: the barrier is called`)
            assert.equal(calls, starts, `${name}: ${calls} calls of the barrier for ${starts} clients started`)
        } else {
            // The barrier stands in the script’s own way: the mark is read before the last line that asks for the
            // client — the live request’s.
            assert.ok(first(/cat "\$LAST"/) < last(/docker exec -e MODE=/), `${name}: the mark is read before the request is asked for`)
        }
    }
    assert.deepEqual(senders.sort(), SENDERS, 'the scripts that send a request into the app — a new one carries the barrier too')
})

test('v2-pong.sh: dry does not touch the barrier; live passes it and marks the minute — a second live run inside it is refused and sends nothing', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-pong-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const lines = read('tools/prod-host/v2-pong.sh').split('\n')
    // The script as it is, with lines put in after two of its own: docker writes down what it is asked instead of
    // running; cat — which only the barrier calls — writes down what it reads, and reads it; and the mark goes to
    // this directory, not to /root. An anchor that is not in the script any more stops the test before it runs.
    const inject = (into, anchor, extra) => {
        assert.equal(into.filter(line => line === anchor).length, 1, `one line «${anchor}» in v2-pong.sh`)
        return into.flatMap(line => line === anchor ? [line, ...extra] : [line])
    }
    const script = here('pong.sh')
    fs.writeFileSync(script, inject(inject(lines, 'set -u', [
        `docker() { printf '%s\\n' "$*" >> "${here('calls')}"; }`,
        `cat() { printf 'cat %s\\n' "$*" >> "${here('calls')}"; command cat "$@"; }`
    ]), 'LAST=/root/.v2-media-last', [`LAST=${here('last')}`]).join('\n'))
    const run = mode => spawnSync('bash', [script, mode], { encoding: 'utf8' })
    const calls = () => fs.existsSync(here('calls')) ? fs.readFileSync(here('calls'), 'utf8') : ''
    // What docker was asked for begins a line of the record: the client is `exec -e MODE=…`, once a run that sent it.
    const sent = () => calls().split('\n').filter(line => line.startsWith('exec -e MODE=')).length
    const markAgo = seconds => fs.writeFileSync(here('last'), `${Math.floor(Date.now() / 1000) - seconds}\n`)
    const refused = output => /REFUSED: \d+ s are left of the minute between two live requests/.test(output)

    const dry = run('dry')
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(calls(), /exec -e MODE=dry/)
    assert.equal(fs.existsSync(here('last')), false, 'dry leaves no mark')
    assert.doesNotMatch(calls(), /^cat /m, 'and does not read one')
    const before = sent()

    assert.equal(run('live').status, 0, 'the first live request goes')
    assert.equal(sent(), before + 1)
    assert.ok(Math.abs(Number(fs.readFileSync(here('last'), 'utf8')) - Date.now() / 1000) < 60, 'the mark is the time of the request')

    const second = run('live')
    assert.equal(second.status, 3, second.stdout)
    assert.ok(refused(second.stdout), second.stdout)
    assert.equal(sent(), before + 1, 'the second live request inside the minute was not sent')

    markAgo(30)
    const soon = run('live')
    assert.equal(soon.status, 3, soon.stdout)
    assert.equal(sent(), before + 1, 'the mark of half a minute ago still holds the request')

    markAgo(100)
    assert.equal(run('live').status, 0, 'the mark of 100 s ago does not')
    assert.equal(sent(), before + 2)

    // A mode that is not dry is the live request for this script, a mistyped one too: it is behind the barrier as well.
    const mistyped = run('liev')
    assert.equal(mistyped.status, 3, mistyped.stdout)
    assert.equal(sent(), before + 2, 'a mistyped mode sends nothing inside the minute')
})

// Since Qwen2API-9gu (2026-11-28): the scripts carry JavaScript — in heredocs and in one `bun -e` argument —, and
// bash -n does not read it: a slip there comes out on the host, at the live check. Every piece is given to node as
// an ES module — top-level await is allowed there, as under bun —, to be checked for syntax.

test('the JavaScript inside every script of tools/prod-host parses', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-js-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    let pieces = 0
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh')).sort()) {
        const lines = fs.readFileSync(path.join(scripts, name), 'utf8').split('\n')
        // A heredoc opened by a line ending in <<'JS' ends at the line JS; the argument of `bun -e` at the line '.
        const openings = lines.flatMap((line, at) => [
            [/<<'JS'\s*$/.exec(line), 'JS'],
            [/bun -e '\s*$/.exec(line), "'"]
        ].filter(([opened]) => opened).map(([, closing]) => ({ at, closing })))
        for (const { at, closing } of openings) {
            const end = lines.indexOf(closing, at + 1)
            assert.ok(end > at, `${name}:${at + 1}: the piece is closed`)
            const file = path.join(dir, `${name}.${at + 1}.mjs`)
            fs.writeFileSync(file, lines.slice(at + 1, end).join('\n'))
            const run = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
            assert.equal(run.status, 0, `${name}:${at + 2}: ${run.stderr.split('\n')[0]}`)
            pieces++
        }
    }
    assert.equal(pieces, 21, 'the pieces of JavaScript the scripts carry')
})
