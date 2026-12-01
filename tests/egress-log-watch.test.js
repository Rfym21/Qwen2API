const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const watch = require('../tools/egress-log-watch')
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')

// A worker clock: ISO, minutes apart.
const at = minute => `2026-11-24T${String(10 + Math.floor(minute / 60)).padStart(2, '0')}:${
    String(minute % 60).padStart(2, '0')}:00.000Z`
// The app's clock: local time, no zone (src/utils/logger.js#formatTimestamp).
const appAt = minute => at(minute).slice(0, 19).replace('T', ' ')
const COMPLETIONS = '/api/v2/chat/completions'

// One generation as the worker logs it: the page opens on the first, then
// chats/new, then the stream of the answer — which ends as `ending` says.
function generation(minute, { first = false, ending = 'end' } = {}) {
    return [
        ...(first ? [`${at(minute)} resident-open ok (1/16 pages, front-end 0.3.50)`] : []),
        `${at(minute)} egress /api/v2/chats/new -> 200 (1/16 pages)`,
        `${at(minute)} request POST /egress -> 200 850ms`,
        `${at(minute)} egress-stream ${COMPLETIONS} -> 200 (900 ms, 1/16 pages)`,
        `${at(minute)} egress-stream ${COMPLETIONS} ${ending} (5200 ms)`,
        `${at(minute)} request POST /egress -> 200 5300ms`
    ]
}
const appLine = (minute, level, module, message) =>
    `${appAt(minute)} [${level}] [${module}] ${message}`

// The app runs on Bun, which prints an object with double quotes and a trailing comma.
const STARTUP = [
    appLine(0, 'INFO', 'SERVER', '🚀 服务器启动成功'),
    '{',
    '  address: "0.0.0.0",',
    '  port: 3000,',
    '  chatCreationTransport: "browser",',
    '  completionsTransport: "browser",',
    '}'
]

test('a healthy hour through the pages reads OK', () => {
    const lines = [
        `${at(0)} signin-worker listening on :3100 (browser: headless shell)`,
        ...STARTUP,
        ...generation(1, { first: true }),
        ...generation(20),
        ...generation(59, { ending: 'cancelled' }),
        // The logger's success() prints as INFO.
    appLine(59, 'INFO', 'V2SESSION', '✅ v2 会话已续期 (a@example.invalid, 触发原因: upstream_session_unauthorized)')
    ]
    const { verdict, why, text } = watch.render(watch.summarize(lines))
    assert.equal(verdict, 'OK', why.join('\n'))
    const counts = watch.summarize(lines).counts
    assert.equal(counts.get('egress.chatsNew.200'), 3)
    assert.equal(counts.get('stream.head.200'), 3)
    assert.equal(counts.get('stream.ended'), 2)
    assert.equal(counts.get('stream.cancelled'), 1)
    assert.equal(counts.get('pages.opened'), 1)
    assert.equal(counts.get('app.recovered'), 1)
    // What the report says about the hour.
    assert.match(text, /window: 2026-11-24T10:00:00\.000Z \.\. 2026-11-24T10:59:00\.000Z \(59\.0 min\)/)
    assert.match(text, /flags at the app's start: chats\/new=browser, completions=browser; worker browser: headless shell/)
    assert.match(text, /resident pages at most at once: 1 of 16/)
    assert.match(text, /chatsNew\.200 {2}3/)
})

test('the colors the logger writes on a console do not hide a line', () => {
    const colored = '\u001b[2m2026-11-24 10:05:00\u001b[0m \u001b[31m[ERROR]\u001b[0m \u001b[1m[CHAT]\u001b[0m ❌ ' +
        'Qwen chat creation failed: category=upstream_waf_challenge, status=403'
    const plain = watch.plain(colored)
    assert.equal(plain, '2026-11-24 10:05:00 [ERROR] [CHAT] ❌ Qwen chat creation failed: category=upstream_waf_challenge, status=403')
    assert.equal(watch.summarize([colored]).counts.get('app.chatsNewRefused.upstream_waf_challenge'), 1)
    assert.equal(watch.summarize([plain]).counts.get('app.chatsNewRefused.upstream_waf_challenge'), 1)
})

test('a refusal of chats/new by qwen.ai is the first thing said', () => {
    // As the logger prints it: its own emoji in front of the message.
    for (const code of ['upstream_session_unauthorized', 'upstream_waf_challenge']) {
        const { verdict, why } = watch.render(watch.summarize([
            ...STARTUP,
            appLine(3, 'ERROR', 'CHAT', `❌ Qwen chat creation failed: category=${code}, status=401`)
        ]))
        assert.equal(verdict, 'LOOK')
        // Said once: the named refusal is not repeated among "the others".
        assert.deepEqual(why, [`qwen.ai refused chats/new as ${code}: 1`])
    }
    // Another category (a quota, an answer of a shape nobody knows) is listed, and said.
    const other = watch.render(watch.summarize([
        appLine(3, 'ERROR', 'CHAT', 'Qwen chat creation failed: category=upstream_invalid_response, status=502')
    ]))
    assert.equal(other.verdict, 'LOOK')
    assert.match(other.text, /chatsNewRefused\.upstream_invalid_response {2}1/)
    // Said once: the two named refusals are not repeated among "the others".
    assert.deepEqual(other.why, ['chats/new failed otherwise: upstream_invalid_response 1'])
    // A category with a digit in it is read whole.
    assert.deepEqual(watch.complaints(watch.summarize([
        appLine(3, 'ERROR', 'CHAT', 'Qwen chat creation failed: category=v2_session_required, status=409')
    ])), ['chats/new failed otherwise: v2_session_required 1'])
})

test('a worker that could not serve a call is said, with its code', () => {
    const refused = code => appLine(4, 'ERROR', 'CHAT',
        `CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл${code ? ` (${code})` : ''}: the worker did not answer`)
    for (const [code, expected] of [['page_closed', 'page_closed'], ['resident_capacity', 'resident_capacity'], ['', 'unreachable']]) {
        const counts = watch.summarize([refused(code)]).counts
        assert.equal(counts.get(`app.workerRefused.chatsNew.${expected}`), 1)
    }
    const { verdict, why } = watch.render(watch.summarize([refused('egress_timeout')]))
    assert.equal(verdict, 'LOOK')
    assert.match(why[0], /the worker could not serve 1 call/)
    // The completions leg has a line of its own.
    assert.equal(watch.summarize([appLine(4, 'ERROR', 'REQUEST',
        '发送聊天请求失败: completions через signin-worker не прошёл (relay_malformed): no head event')]).counts
        .get('app.workerRefused.completions.relay_malformed'), 1)
})

test('a stream that ends in an error is said; one the client left alone is only counted', () => {
    const ended = how => watch.render(watch.summarize(generation(5, { ending: how })))
    assert.equal(ended('cancelled').verdict, 'OK')
    for (const code of ['egress_timeout', 'page_closed', 'browser_error', 'egress_failed', 'egress_too_large']) {
        const { verdict, why } = ended(code)
        assert.equal(verdict, 'LOOK', code)
        assert.deepEqual(why, ['1 stream(s) ended with an error'])
    }
})

test('a 401 head of a stream is counted; any other refusal is said', () => {
    const head = status => watch.render(watch.summarize([
        `${at(5)} egress-stream ${COMPLETIONS} -> ${status} (900 ms, 1/16 pages)`,
        `${at(5)} egress-stream ${COMPLETIONS} end (5200 ms)`
    ]))
    assert.equal(head(200).verdict, 'OK')
    for (const status of [403, 429, 500, 502, 503]) {
        assert.deepEqual(head(status).why, [`stream.head.${status}: 1`])
    }
    // A whole answer qwen.ai did not give as 200 is said as well.
    assert.deepEqual(watch.render(watch.summarize([
        `${at(5)} egress /api/v2/chats/new -> 405 (1/16 pages)`
    ])).why, ['egress.chatsNew.405: 1'])
})

test('a stream refused as 401 is the app\'s to recover from; refused more often than accepted is said', () => {
    const stream = (minute, status, how) => [
        `${at(minute)} egress-stream ${COMPLETIONS} -> ${status} (900 ms, 1/16 pages)`,
        `${at(minute)} egress-stream ${COMPLETIONS} ${how} (5200 ms)`
    ]
    // Refused once, the page reloaded, the retry accepted: what recovery is for.
    // A stream the app closed to retry is "cancelled" in the worker's log.
    const recovered = watch.render(watch.summarize([
        ...stream(5, 401, 'cancelled'),
        `${at(5)} renew ok (forced) (1 sessions)`,
        ...stream(5, 200, 'end')
    ]))
    assert.equal(recovered.verdict, 'OK', recovered.why.join('\n'))
    assert.equal(watch.summarize([...stream(5, 401, 'end')]).counts.get('stream.head.401'), 1)

    // The shape of 23.11: every call refused, the page reloaded for each, never accepted.
    const refused = watch.render(watch.summarize(Array.from({ length: 20 }, (_, atMinute) => [
        `${at(atMinute / 2)} egress /api/v2/chats/new -> 200 (1/16 pages)`,
        ...stream(atMinute / 2, 401, 'cancelled'),
        `${at(atMinute / 2)} renew ok (forced) (1 sessions)`
    ]).flat()))
    assert.equal(refused.verdict, 'LOOK')
    assert.deepEqual(refused.why, [
        'streams refused as 401 more often than accepted: 20 refused, 0 accepted',
        '20 forced reload(s), and not one stream finished'
    ])
    // One refusal against two accepted answers is not a pattern.
    const sparse = watch.render(watch.summarize([
        ...stream(5, 401, 'cancelled'),
        ...stream(20, 200, 'end'),
        ...stream(40, 200, 'end')
    ]))
    assert.deepEqual(sparse.why, [])
})

test('a worker that cannot open a page is something to look at, not nothing to judge', () => {
    // The feed if the chrome mode fails to launch after a flip: no call ever leaves.
    const dead = watch.render(watch.summarize([
        `${at(1)} resident-close open_failed (0 pages)`,
        `${at(1)} request POST /egress -> 500 12ms`,
        `${at(2)} resident-close open_failed (0 pages)`,
        `${at(2)} request POST /egress -> 500 12ms`
    ]))
    assert.equal(dead.verdict, 'LOOK')
    assert.deepEqual(dead.why, ['the worker answered 2 egress call(s) with HTTP 500', '2 resident page(s) died (not evicted or shut down)'])
    assert.match(dead.text, /egress\.500 {2}2/)
})

test('sign-ins and forced reloads are held to one a minute and one in half a minute', () => {
    const signIns = minutes => watch.complaints(watch.summarize(minutes.flatMap(minute => [
        `${at(minute)} session queued (1200ms)`,
        `${at(minute)} session acquired (1 sessions)`,
        `${at(minute)} request POST /session -> 200 20000ms`
    ])))
    // Three sign-ins in one minute is a batch; over three hours it is an account coming and going.
    assert.deepEqual(signIns([1, 1, 1]).map(line => line.replace(/: .*$/, '')), ['3 full sign-ins in 1.0 min'])
    assert.deepEqual(signIns([1, 61, 121]), [])

    const reloads = minutes => watch.complaints(watch.summarize(minutes.map(minute => `${at(minute)} renew ok (forced) (1 sessions)`)))
    assert.match(reloads([1, 1, 1])[0], /3 forced reloads in 1\.0 min: more than one in 30 s/)
    assert.deepEqual(reloads([1, 2, 3, 4, 5]), [])
    // An ordinary live reload is nobody's complaint, and is still counted.
    assert.deepEqual(watch.complaints(watch.summarize([`${at(1)} renew ok (1 sessions)`])), [])
})

test('a page that died is said; one evicted or shut down on purpose is not', () => {
    const closed = reason => watch.render(watch.summarize([
        `${at(5)} resident-close ${reason} (0 pages)`
    ]))
    for (const reason of ['unresponsive', 'page_crashed', 'context_closed', 'keepalive_failed', 'open_failed', 'operation_failed']) {
        assert.deepEqual(closed(reason).why, ['1 resident page(s) died (not evicted or shut down)'], reason)
    }
    for (const reason of ['evicted', 'shutdown', 'proxy_changed', 'unready', 'open_aborted']) {
        assert.deepEqual(closed(reason).why, [], reason)
    }
})

test('a refused session that nothing replaced is said', () => {
    const failed = watch.render(watch.summarize([
        `${at(5)} silent-renew failed (session_expired)`,
        appLine(5, 'ERROR', 'V2SESSION', 'v2 会话续期失败 (a@example.invalid, 触发原因: upstream_session_unauthorized): signin_busy (signin_paced)'),
        appLine(5, 'WARN', 'V2SESSION', 'v2 полный вход невозможен (a@example.invalid): у аккаунта нет пароля')
    ]))
    assert.equal(failed.verdict, 'LOOK')
    assert.match(failed.why[0], /a refused session was not replaced: recovery failed 1, silent renewal failed 1/)
    const counts = watch.summarize([
        `${at(5)} silent-renew failed (session_expired)`,
        appLine(5, 'ERROR', 'V2SESSION', 'v2 会话续期失败 (a@example.invalid, 触发原因: 401): signin_busy (signin_paced)'),
        appLine(5, 'WARN', 'V2SESSION', 'v2 полный вход отложен (a@example.invalid): чаще одного раза в 60000 мс входы не выполняются'),
        appLine(5, 'WARN', 'V2SESSION', 'v2 полный вход невозможен (b@example.invalid): у аккаунта нет пароля'),
        appLine(6, 'WARN', 'V2SESSION', 'v2 会话失效 (a@example.invalid, 原因: 401)——触发 signin-worker 续期')
    ]).counts
    assert.equal(counts.get('silentRenew.failed.session_expired'), 1)
    assert.equal(counts.get('app.recoveryFailed.signin_busy'), 1)
    assert.equal(counts.get('app.reloginDeferred'), 1)
    assert.equal(counts.get('app.reloginImpossible'), 1)
    assert.equal(counts.get('app.sessionDropped'), 1)
})

test('an error this tool does not know is listed, without the account in it', () => {
    const { verdict, text } = watch.render(watch.summarize([
        appLine(7, 'ERROR', 'REQUEST', 'something new went wrong for a@example.invalid'),
        appLine(7, 'WARN', 'ACCOUNT', 'a warning nobody classified'),
        appLine(7, 'INFO', 'REQUEST', 'an info line is not something to look at')
    ]))
    assert.equal(verdict, 'LOOK')
    assert.match(text, /unclassified\.ERROR {2}1/)
    assert.match(text, /unclassified\.WARN {2}1/)
    assert.match(text, /1x {2}something new went wrong for <account>/)
    assert.match(text, /1x {2}a warning nobody classified/)
    assert.doesNotMatch(text, /a@example\.invalid/)
})

test('the worker\'s own HTTP answers are counted, and not held against it', () => {
    const lines = [
        `${at(5)} request POST /renew -> 422 3ms`,
        `${at(5)} request POST /session -> 429 1ms`,
        `${at(5)} request POST /egress -> 503 2ms`,
        `${at(5)} request POST /egress -> 502 1500ms`,
        appLine(5, 'ERROR', 'CHAT', 'CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (resident_capacity): Every resident page is busy; none can be evicted.')
    ]
    const counts = watch.summarize(lines).counts
    assert.equal(counts.get('workerHttp.renew.422'), 1)
    assert.equal(counts.get('workerHttp.session.429'), 1)
    assert.equal(counts.get('workerHttp.egress.503'), 1)
    assert.equal(counts.get('workerHttp.egress.502'), 1)
    // The app's line names the code; the status alone is left to it, except for an egress
    // call the worker did not put through, which is said even from the worker's log alone.
    assert.deepEqual(watch.complaints(watch.summarize(lines)), [
        'the worker could not serve 1 call(s)',
        'the worker answered 2 egress call(s) with HTTP 502 and 503'
    ])
    assert.deepEqual(watch.complaints(watch.summarize(lines.slice(0, 2))), [])
})

test('the flags are read from the start-up record as Bun prints it, and as Node does', () => {
    const bun = watch.summarize(STARTUP)
    assert.deepEqual(bun.flags, { chatCreationTransport: 'browser', completionsTransport: 'browser' })
    assert.deepEqual(bun.lines, { worker: 0, app: 1, other: 4 })
    const node = watch.summarize([
        appLine(0, 'INFO', 'SERVER', '🚀 服务器启动成功'),
        '{',
        "  port: 3000,",
        "  chatCreationTransport: 'direct',",
        "  completionsTransport: 'auto'",
        '}'
    ])
    assert.deepEqual(node.flags, { chatCreationTransport: 'direct', completionsTransport: 'auto' })
})

test('a request the app never makes is listed, not taken for a shape this tool does not know', () => {
    const { verdict, text } = watch.render(watch.summarize([
        ...generation(5),
        `${at(5)} request GET / -> 404 1ms`,
        `${at(5)} request POST / -> 404 1ms`
    ]))
    assert.equal(verdict, 'OK')
    assert.match(text, /other\.404 {2}2/)
})

test('a line of a shape this tool does not know is said, not skipped', () => {
    const { verdict, why } = watch.render(watch.summarize([
        ...generation(5),
        `${at(5)} egress something else entirely`
    ]))
    assert.equal(verdict, 'LOOK')
    assert.deepEqual(why, ['1 line(s) of a shape this tool does not know'])
    // Noise that is not a log line (an object the logger printed, a blank) is not that.
    assert.deepEqual(watch.complaints(watch.summarize(STARTUP)), [])
    assert.equal(watch.summarize(['', '   ', '{', '}']).lines.other, 2)
})

test('an hour with nothing from the egress in it has nothing to judge', () => {
    for (const lines of [[], ['hello'], STARTUP]) {
        assert.equal(watch.render(watch.summarize(lines)).verdict, 'NOTHING TO JUDGE')
    }
    // With the flags off the direct path still reports its refusals: that is something.
    assert.equal(watch.render(watch.summarize([
        ...STARTUP,
        appLine(3, 'ERROR', 'CHAT', 'Qwen chat creation failed: category=upstream_session_unauthorized, status=401')
    ])).verdict, 'LOOK')
})

test('as a command it reads stdin and leaves its verdict as the exit code', () => {
    const run = input => spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'egress-log-watch.js')], {
        input, encoding: 'utf8'
    })
    const healthy = run([...STARTUP, ...generation(1, { first: true })].join('\r\n'))
    assert.equal(healthy.status, 0, healthy.stderr)
    assert.match(healthy.stdout, /verdict: OK/)
    const refused = run([appLine(3, 'ERROR', 'CHAT', 'Qwen chat creation failed: category=upstream_waf_challenge, status=403')].join('\n'))
    assert.equal(refused.status, 1)
    assert.match(refused.stdout, /verdict: LOOK\n {2}- qwen\.ai refused chats\/new as upstream_waf_challenge: 1/)
    const empty = run('')
    assert.equal(empty.status, 2)
    assert.match(empty.stdout, /verdict: NOTHING TO JUDGE/)
    // Its own code since Qwen2API-zps (2026-12-01): a run that fell says 3, and no feed makes it fall — the catch
    // that leaves the code is read off the source, and what runs it (fetch-logs.sh) keeps the logs while it has
    // not passed.
    assert.ok(read('tools/egress-log-watch.js').includes('process.exitCode = 3'), 'the counter\'s own code of a fall')
})

test('a WAF challenge page under status 200 is counted as a challenge, not as a 200, and said', () => {
    // What the worker prints of one (Qwen2API-3ue.6): the status, and the note.
    const lines = [
        `${at(0)} resident-open ok (1/16 pages, front-end 0.3.50)`,
        `${at(1)} egress /api/v2/chats/new -> 200 (1/16 pages) — WAF challenge page`,
        `${at(2)} egress /api/v2/chats/new -> 200 (1/16 pages) — WAF challenge page, kept from the call by the page`,
        `${at(3)} egress-stream ${COMPLETIONS} -> 200 (5 ms, 1/16 pages)`,
        `${at(3)} egress-stream ${COMPLETIONS} end (1200 ms) — WAF challenge page`,
        `${at(4)} egress-stream ${COMPLETIONS} -> 200 (5 ms, 1/16 pages)`,
        `${at(4)} egress-stream ${COMPLETIONS} end (1010 ms) — WAF challenge page, kept from the call by the page`,
        ...generation(5)
    ]
    const report = watch.summarize(lines)
    assert.equal(report.counts.get('egress.chatsNew.challenge'), 1)
    assert.equal(report.counts.get('egress.chatsNew.challenge.kept'), 1)
    assert.equal(report.counts.get('egress.chatsNew.200'), 1)
    assert.equal(report.counts.get('stream.challenge'), 1)
    assert.equal(report.counts.get('stream.challenge.kept'), 1)
    assert.equal(report.counts.get('stream.ended'), 1)
    assert.equal(report.unparsedSize, undefined)
    assert.equal([...report.counts].filter(([name]) => name.startsWith('unparsed.')).length, 0)
    assert.equal(report.pages.frontEnd, undefined)
    assert.equal(report.counts.get('pages.frontEnd.0.3.50'), 1)
    const { verdict, why, text } = watch.render(report)
    assert.equal(verdict, 'LOOK')
    assert.deepEqual(why, ['qwen.ai answered 4 call(s) with a WAF challenge page under status 200; ' +
        "the page's scripts kept 2 of them from the call (the worker read those off its network)"])
    assert.match(text, /challenge\.kept {2}1/)
})

test('a challenged stream is no accepted one: refusals are counted against the answers qwen.ai gave', () => {
    const lines = [
        // One answer that was a challenge page: a 200 to the eye.
        `${at(0)} egress-stream ${COMPLETIONS} -> 200 (5 ms, 1/16 pages)`,
        `${at(0)} egress-stream ${COMPLETIONS} end (1200 ms) — WAF challenge page`,
        // And two refusals of the session.
        `${at(1)} egress-stream ${COMPLETIONS} -> 401 (5 ms, 1/16 pages)`,
        `${at(1)} egress-stream ${COMPLETIONS} end (20 ms)`,
        `${at(2)} egress-stream ${COMPLETIONS} -> 401 (5 ms, 1/16 pages)`,
        `${at(2)} egress-stream ${COMPLETIONS} end (20 ms)`
    ]
    const { why } = watch.render(watch.summarize(lines))
    // One answer was a challenge page, which is no accepted answer: two refusals against none.
    assert.ok(why.includes('streams refused as 401 more often than accepted: 2 refused, 0 accepted'), why.join('\n'))
})

test('a stream a script of the page cut is said as a stream that failed; it is not the app going away', () => {
    const { verdict, why, text } = watch.render(watch.summarize([
        `${at(0)} resident-open ok (1/16 pages, front-end 0.3.50)`,
        `${at(1)} egress-stream ${COMPLETIONS} -> 200 (5 ms, 1/16 pages)`,
        `${at(1)} egress-stream ${COMPLETIONS} page_fault (120 ms)`,
        appLine(1, 'ERROR', 'REQUEST', '发送聊天请求失败: completions через signin-worker не прошёл (page_fault): signin-worker egress: page_fault'),
        ...generation(20)
    ]))
    assert.equal(verdict, 'LOOK')
    assert.deepEqual(why, ['the worker could not serve 1 call(s)', '1 stream(s) ended with an error'])
    assert.match(text, /failed\.page_fault {2}1/)
    assert.match(text, /completions\.page_fault {2}1/)
    assert.equal(watch.summarize([`${at(3)} egress-stream ${COMPLETIONS} page_fault (9 ms)`]).counts.get('stream.cancelled'), undefined)
})

test('a page that showed no front-end version is said: its calls carry no version header', () => {
    const { verdict, why } = watch.render(watch.summarize([
        `${at(0)} resident-open ok (1/16 pages, front-end unknown)`,
        ...generation(1)
    ]))
    assert.equal(verdict, 'LOOK')
    assert.deepEqual(why, ['1 resident page(s) showed no front-end version: their calls carry no version header'])
    // A worker from before the front end was logged (no such word on the line) is not a shape this tool knows.
    assert.equal(watch.summarize([`${at(0)} resident-open ok (1/16 pages)`]).counts.get('unparsed.worker'), 1)
})

test('the shapes it reads are the shapes the code prints', () => {
    const worker = read('signin-worker/server.js')
    const residents = read('signin-worker/lib/resident-pages.js')
    const egress = read('src/utils/browser-egress.js')
    const request = read('src/utils/request.js')
    const persistence = read('src/utils/v2-session-persistence.js')
    // Reword one of these and the line stops being counted: keep the tool with it.
    const printed = [
        [worker, "log('egress', `${new URL(request.url).pathname} -> ${result.status} ("],
        [worker, '(CHALLENGE_NOTE[result.challenge] || \'\')'],
        [worker, "const CHALLENGE_NOTE = { page: ' — WAF challenge page', network: ' — WAF challenge page, kept from the call by the page' }"],
        // Since Qwen2API-0c6: what the line says of an answer beyond its status; since Qwen2API-27f a refusal's
        // message after its code, in a bracket of its own.
        [worker, ' + answerNote(result))'],
        [read('signin-worker/lib/egress-fetch.js'), 'notes.push(`code ${shown}${messageNote}`)'],
        [read('signin-worker/lib/egress-fetch.js'), 'notes.push(`refused, no code${messageNote}`)'],
        [read('signin-worker/lib/egress-fetch.js'), "const messageNote = message ? ` (message: ${message})` : ''"],
        [read('signin-worker/lib/egress-fetch.js'), "notes.push(`headers: ${shown.length ? shown.join(', ') : 'none'}`)"],
        [read('signin-worker/lib/egress-fetch.js'), "return notes.length ? ` — ${notes.join('; ')}` : ''"],
        // Since Qwen2API-xun, Qwen2API-nch and Qwen2API-ops: the page's token, a navigation's wait, a load's turn.
        [residents, "log('token-refresh', `ok (${took} ms, "],
        [residents, "log('token-refresh', `failed ("],
        [residents, "(waited ${waited} ms for the page's streams)"],
        [residents, "`${left ? `${left} still running` : 'ended'} ("],
        [read('signin-worker/lib/page-load-queue.js'), "log('page-load', `waited ("],
        [read('signin-worker/lib/page-load-queue.js'), "ms${entry.packed ? ', a long line packed' : ''})`)"],
        // A renewal answered by a session that turned live while it waited.
        [worker, "log('renew', `${outcome.reloaded ? `ok${forced ? ' (forced)' : ''}` : 'no reload'} (${sessions.size} sessions)`)"],
        // And three of the app's own lines.
        [read('src/controllers/chat.js'), "logger.error('聊天处理错误', 'CHAT', '', error)"],
        [read('src/controllers/chat.js'), "logger.error('非流式聊天处理错误'"],
        [request, '`聊天请求传输错误 (尝试 ${attempt}/${totalAttempts}, code='],
        [worker, '`${pathname} -> ${event.status} (${Date.now() - started} ms, `'],
        [worker, '`${pathname} cancelled (${Date.now() - started} ms)`'],
        [worker, '`${pathname} end (${Date.now() - started} ms)'],
        [worker, '`${pathname} ${code} (${Date.now() - started} ms)`'],
        [worker, "log('request', `${req.method} ${req.url} -> ${res.statusCode} ${Date.now() - started}ms${tail}`)"],
        [residents, "log('resident-open', `ok (${pages.size}/${maxPages} pages, front-end "],
        [residents, "log('resident-close', `${reason} (${pages.size} pages)${said ? ` — ${said}` : ''}`)"],
        [worker, "log('session', `acquired (${sessions.size} sessions)`)"],
        [worker, 'log(\'session\', \'cached\')'],
        [worker, "log('session', `queued (${Math.ceil(slot.waitMs)}ms)`)"],
        [worker, "log('silent-renew', `ok (${sessions.size} sessions)`)"],
        [worker, "log('silent-renew', `failed (${error.code || 'error'}) — "],
        [worker, '(browser: ${headless ? `headless ${headlessMode}` : \'headed\'})'],
        [egress, 'chats/new через signin-worker не прошёл'],
        [request, '发送聊天请求失败: completions через signin-worker не прошёл'],
        [request, 'Qwen chat creation failed: category=${failure.code}, status=${failure.status}'],
        [persistence, 'v2 会话已续期 (${email}, 触发原因: ${reason})'],
        [persistence, 'v2 会话续期失败 (${email}, 触发原因: ${reason}): ${error.code || \'error\'}'],
        [persistence, 'v2 会话失效 (${email}, 原因: ${reason})'],
        [persistence, 'v2 полный вход отложен (${email})'],
        [persistence, 'v2 полный вход невозможен (${email})'],
        [read('src/server.js'), 'chatCreationTransport: config.chatCreationTransport'],
        [read('src/server.js'), 'completionsTransport: config.completionsTransport'],
        // Since Qwen2API-jk9 (2026-11-27): the two lines of a whole answer asked for once more; since
        // Qwen2API-6qx (2026-11-29) a stream's own words on them.
        [read('src/utils/whole-answer-retry.js'), 'logger.warn(`${begunLine} (原因: ${reason})`, \'REQUEST\')'],
        [read('src/utils/whole-answer-retry.js'), 'logger.info(`${deliveredLine} (原因: ${reason}${switches})`, \'REQUEST\')'],
        // Since Qwen2API-jy9 (2026-11-30): the delivered line of a request switched for the notice says how many; since
        // Qwen2API-27f the same of a request switched for a refused session, by the same words.
        [read('src/utils/whole-answer-retry.js'), "`, ${count} switch${count === 1 ? '' : 'es'}`"],
        [read('src/utils/whole-answer-retry.js'), "whole: ['非流式整体重试', '非流式整体重试成功'],"],
        [read('src/utils/whole-answer-retry.js'), "streamed: ['流式整体重试', '流式整体重试成功']"],
        // Since Qwen2API-27f (2026-12-01): a session sign-ins do not mend — the rotator's mark, and the reason of the
        // request's whole retry made for the refusal.
        [read('src/utils/whole-answer-retry.js'), "const SESSION_REFUSED = 'session_refused'"],
        [read('src/utils/account-rotator.js'), '会话连续 ${refusals} 次在完整登录后被拒 (${SESSION_REFUSED})，暂停轮询 ${'],
        [read('src/utils/account-rotator.js'), '分钟，` +'],
        [read('src/utils/account-rotator.js'), '`至 ${new Date(until).toISOString().slice(11, 16)} UTC`'],
        // Since Qwen2API-0mj (2026-11-30): the daily-limit notice — its line, the reason of the retry made for
        // it, and the two switches made inside a turn.
        [read('src/utils/upstream-error.js'), "const DAILY_LIMIT_NOTICE_LOG = 'daily_limit_notice'"],
        [read('src/utils/upstream-error.js'), "const DAILY_LIMIT_RETRY_LOG = 'daily_limit_retry'"],
        [read('src/utils/upstream-error.js'), 'Qwen 日限额通知 (${DAILY_LIMIT_NOTICE_LOG})：账户'],
        [read('src/utils/whole-answer-retry.js'), "const DAILY_LIMIT = 'daily_limit_notice'"],
        [read('src/controllers/anthropic.js'), 'Anthropic 流式日限额静默重试 (${DAILY_LIMIT_RETRY_LOG})'],
        [read('src/controllers/anthropic.js'), 'Anthropic 流式日限额静默重试成功 (${DAILY_LIMIT_RETRY_LOG}_ok)'],
        [read('src/utils/openai-agent-runtime.js'), "${error.code}${error instanceof DailyLimitNoticeError ? ` (${DAILY_LIMIT_RETRY_LOG})` : ''}; retrying with a different healthy account"],
        [read('src/utils/request.js'), ' 的额度在所有可用账户上已用尽，最早 '],
        [read('src/utils/account-rotator.js'), '额度已耗尽，该模型暂停轮询 ${'],
        [read('src/utils/account-rotator.js'), '`账户 ${email} 额度已耗尽，暂停轮询 ${'],
        // Since Qwen2API-056 (2026-11-30): the one reason of a begun retry that follows a failure line of the app's
        // (tools/egress-log-watch.js, TAKES_A_FAILURE).
        [read('src/utils/whole-answer-retry.js'), "const UPSTREAM_5XX = 'upstream_5xx'"],
        [read('src/utils/whole-answer-retry.js'), 'status >= 500 ? `${UPSTREAM_5XX}, ${status}` : null'],
        // Since Qwen2API-j5f (2026-11-28): the lines of 27.11, and the limits its thresholds come from.
        [read('src/controllers/chat.image.video.js'), "logger.error('图片/视频主流程异常', 'CHAT', '', buildAxiosErrorLog(error))"],
        [read('src/controllers/chat.image.video.js'), "logger.error('OpenAI 图片生成端点处理失败', 'CHAT', '', error)"],
        // The rest of the family by the code: the request's own line, and the lines of the edit endpoint, the video
        // endpoint and the image/video chat route.
        [read('src/controllers/chat.image.video.js'), "logger.error('图片/视频请求失败', 'CHAT', '', buildAxiosErrorLog(error))"],
        [read('src/controllers/chat.image.video.js'), "logger.error('OpenAI 图片编辑端点处理失败', 'CHAT', '', error)"],
        [read('src/controllers/chat.image.video.js'), "logger.error('OpenAI 视频生成端点处理失败', 'CHAT', '', error)"],
        [read('src/controllers/chat.image.video.js'), "logger.error('图片视频资源处理错误', 'CHAT', '', error)"],
        // The Agent routes' lines: what a removed account's request ends with there, a correcting round's chats/new having been out.
        [read('src/controllers/chat.js'), "logger.error('OpenAI Agent 回合处理失败', 'AGENT', '', error)"],
        [read('src/controllers/chat.js'), "logger.error('OpenAI 非流式 Agent 回合处理失败', 'AGENT', '', error)"],
        [read('src/controllers/anthropic.js'), "logger.error('Anthropic Messages 处理错误', 'ANTHROPIC', '', error)"],
        [persistence, 'logger.warn(`v2 会话持久化失败 (${email})——重启后需重新登录`, \'V2SESSION\')'],
        // Since Qwen2API-skb (2026-11-28): the token the account's record was to follow and did not, and the mode the start record names.
        [persistence, 'v2 会话 токен принят в памяти, но не сохранён (${email})——после рестарта нужен повторный вход'],
        [read('src/server.js'), 'dataSaveMode: config.dataSaveMode,'],
        [request, "logger.error(`发送聊天请求失败: 账户额度已耗尽`, 'REQUEST', '', lastError.message)"],
        [request, 'logger.error(`发送聊天请求失败: completions через signin-worker не прошёл (${lastError.workerCode}): ${lastError.message}`, \'REQUEST\')'],
        [request, "logger.error('发送聊天请求失败', 'REQUEST', '', lastError.message)"],
        [read('src/utils/model-map.js'), 'Model "${safeName}" has no MODEL_MAP entry, using "${model}" (${via})`'],
        [egress, 'was removed from the app while its request was out on it; the request ends here (${email})'],
        [egress, "const TRANSPORT = 'upstream_transport_error'"],
        [egress, 'return new ChatCreationError(TRANSPORT, 503)'],
        [egress, 'const CHAT_TIMEOUT_MS = 30000'],
        [egress, 'const JSON_TIMEOUT_MS = 30000'],
        // The lines between the kinds of an egress call's 504 are these limits (readWorkerLine).
        [egress, 'const COMPLETIONS_TIMEOUT_MS = 10 * 60 * 1000'],
        [read('src/controllers/chat.image.video.js'), 'const GENERATION_TIMEOUT_MS = 1000 * 60 * 5'],
        [read('src/controllers/chat.image.video.js'), 'account, timeoutMs: GENERATION_TIMEOUT_MS'],
        [worker, 'egressMaxTimeoutMs: overrides.egressMaxTimeoutMs ?? envInt(\'SIGNIN_EGRESS_MAX_TIMEOUT_MS\', 600000)'],
        [read('src/utils/account.js'), "deferred: '，浏览器配置稍后删除'"],
        [read('src/utils/account.js'), "`页面${forgotten.page ? '已关闭' : '本无'}${FORGET_PROFILE_NOTE[forgotten.profile] || ''}）`"],
        // Since Qwen2API-qic (2026-11-28): what the line that ends a stream says of a refusal in the body of a 2xx.
        [worker, "${CHALLENGE_NOTE[result.challenge] || ''}${refusal ? refusal.note : ''}`)"],
        [worker, "log('egress-stream', `${pathname} ${code} (${Date.now() - started} ms)` + (refusal ? refusal.note : '')"],
        [read('signin-worker/lib/egress-fetch.js'), 'return { code, note: answerNote('],
        [worker, "`${session ? 'session' : 'no session'}, ${page ? 'page' : 'no page'}, profile ${profile}`"],
        [worker, '`, a ${pending} still running`'],
        [worker, "`profile not removed (${error.code || 'error'})`"],
        [worker, "`profile not removed after the pause (${error.code || 'error'})`"],
        [worker, "`profile ${profile} after the pause (${sessions.size} sessions)`"],
        [worker, "'a mark could not be read: its profile stays as it is'"],
        [worker, "'a mark that names no profile of its own was left alone'"],
        // Since Qwen2API-skb (2026-11-28): what the app says of a function-role delta it dropped.
        [read('src/utils/chat-helpers.js'), 'Dropped upstream role:function delta with phase "${delta.phase}" and name "${interceptedName}"'],
        // Since Qwen2API-byl (2026-12-01): the line of a failure on the road ends with what it was — the proxy by its
        // letter (`proxy C`, `direct`, `proxy ?`), and the browser's word of the request (splitRoad, readTransport); the steps of a
        // password sign-in.
        [worker, "const tail = res.statusCode >= 400 ? ` — ${[failure?.code, failure?.said].filter(Boolean).join(', ')}` : ''"],
        [residents, "log('token-refresh', `ok (${took} ms, ${Math.round(answer.msLeft / 60000)} min left${wait})${proxyNote(entry)}`)"],
        [residents, "log('token-refresh', `failed (${why}, ${took} ms${wait}) — ${roadSaid(entry, net)}`)"],
        [worker, "log('signin-step', `${step} (${ms} ms)${road}`)"],
        [worker, "(road ? ` — ${road}` : '')"],
        [read('signin-worker/lib/worker-errors.js'), "const proxySaid = label => label === 'direct' ? 'direct' : label ? `proxy ${label}` : 'proxy ?'"],
        [residents, "const proxyNote = entry => (entry.proxyLabel ? ` — ${proxySaid(entry.proxyLabel)}` : '')"],
        // Since Qwen2API-zps (2026-12-01): the chats/new road's pair — the reason and the worker code it comes
        // from —, the retry not made for a client gone (PR #91), and the three lines of a switch that had nowhere.
        [read('src/utils/whole-answer-retry.js'), "const CHATS_NEW_TIMEOUT = 'egress_timeout'"],
        [read('src/utils/whole-answer-retry.js'), "const CHATS_NEW_TIMED_OUT = 'chats_new_timeout'"],
        [read('src/utils/whole-answer-retry.js'), "logger.warn(`${begunLine}不需要 (原因: client_left)`, 'REQUEST')"],
        [read('src/utils/account-rotator.js'), "'没有未排除且可用的账户，停止重试'"],
        [read('src/utils/account.js'), "'所有账户令牌都不可用'"],
        [read('src/utils/request.js'), "'无法获取有效的访问令牌'"]
    ]
    for (const [source, template] of printed) assert.ok(source.includes(template), `reworded: ${template}`)
})

// Since Qwen2API-jk9 (2026-11-27): a request without a stream whose first attempt died before a byte
// reached its client is made once more, whole (src/utils/whole-answer-retry.js). The app says so twice:
// when the retry begins, and when its answer is delivered.

// The log as the app writes it while a whole answer is asked for once more: as the logger prints it, emoji in front.
const retried = (minute, reason, delivered = true) => [
    appLine(minute, 'WARN', 'REQUEST', `⚠️ 非流式整体重试 (原因: ${reason})`),
    ...(delivered ? [appLine(minute, 'INFO', 'REQUEST', `📝 非流式整体重试成功 (原因: ${reason})`)] : [])
]
// The same of a stream asked for once more while nothing of it had reached its client (Qwen2API-6qx).
const retriedStream = (minute, reason, delivered = true) => [
    appLine(minute, 'WARN', 'REQUEST', `⚠️ 流式整体重试 (原因: ${reason})`),
    ...(delivered ? [appLine(minute, 'INFO', 'REQUEST', `📝 流式整体重试成功 (原因: ${reason})`)] : [])
]

test('a whole answer asked for once more is counted — begun, by why, and delivered — and is not listed as unknown (Qwen2API-jk9)', () => {
    const lines = [
        ...STARTUP,
        ...generation(1),
        ...retried(2, 'upstream_broke, egress_failed'),
        ...retried(3, 'network_error, ECONNRESET'),
        ...retried(4, 'upstream_5xx, 502'),
        ...retried(5, 'chats_new_timeout'),
        ...retried(6, 'upstream_broke, page_closed'),
        // Begun, and not delivered: the client left while the retry was under way.
        ...retried(7, 'upstream_broke, egress_failed', false),
        ...generation(20)
    ]
    const report = watch.summarize(lines)
    assert.equal(report.counts.get('app.wholeAnswerRetry'), 6, 'every retry that began')
    assert.equal(report.counts.get('app.wholeAnswerRetry.delivered'), 5, 'every retry whose answer reached the client')
    // By why — what comes before the comma; the relay's code and the status stay in the line.
    assert.equal(report.counts.get('app.wholeAnswerRetry.upstream_broke'), 3)
    assert.equal(report.counts.get('app.wholeAnswerRetry.network_error'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry.upstream_5xx'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry.chats_new_timeout'), 1)
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined, 'the WARN is not an unknown warning')
    assert.equal(report.unknown.size, 0)
    const { verdict, why, text } = watch.render(report)
    // A retry that delivered is a symptom, and the symptom is not complained of on its own: the break itself was
    // not in these lines, and nothing else is.
    assert.equal(verdict, 'OK', why.join('\n'))
    assert.match(text, /wholeAnswerRetry {2}6/)
    assert.match(text, /wholeAnswerRetry\.delivered {2}5/)
    assert.match(text, /wholeAnswerRetry\.upstream_broke {2}3/)
    assert.match(text, /wholeAnswerRetry\.chats_new_timeout {2}1/)
})

test('a stream asked for once more while nothing of it had reached its client is counted with the whole answers, and on its own (Qwen2API-6qx)', () => {
    const lines = [
        ...STARTUP,
        ...generation(1),
        ...retriedStream(2, 'chats_new_timeout'),
        ...retriedStream(3, 'upstream_5xx, 502'),
        // Begun, and not delivered: its client went away while the retried stream was under way.
        ...retriedStream(4, 'upstream_broke, egress_failed', false),
        ...retried(5, 'chats_new_timeout'),
        ...generation(20)
    ]
    const report = watch.summarize(lines)
    // Four retries in all — three of a stream — and three answers delivered, two of them streams.
    assert.equal(report.counts.get('app.wholeAnswerRetry'), 4, 'every retry that began, with a stream and without')
    assert.equal(report.counts.get('app.wholeAnswerRetry.delivered'), 3, 'every retry whose answer reached the client')
    assert.equal(report.counts.get('app.wholeAnswerRetry.stream'), 3, 'the stream\'s that began')
    assert.equal(report.counts.get('app.wholeAnswerRetry.stream.delivered'), 2, 'the stream\'s that were delivered')
    // By why they count with the rest: what comes before the comma.
    assert.equal(report.counts.get('app.wholeAnswerRetry.chats_new_timeout'), 2)
    assert.equal(report.counts.get('app.wholeAnswerRetry.upstream_5xx'), 1)
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined, 'the WARN is not an unknown warning')
    assert.equal(report.unknown.size, 0)
    const { verdict, why, text } = watch.render(report)
    assert.equal(verdict, 'OK', why.join('\n'))
    assert.match(text, /wholeAnswerRetry {2}4/)
    assert.match(text, /wholeAnswerRetry\.stream {2}3/)
    assert.match(text, /wholeAnswerRetry\.stream\.delivered {2}2/)
})

test('the why of a retry the counter reads are the reasons the retry is given, each spelled as the code spells it (Qwen2API-jk9)', () => {
    // Read off the module's own words, without loading it: it brings in the request path and the account manager.
    const helper = read('src/utils/whole-answer-retry.js')
    // Since Qwen2API-0mj: the daily-limit notice is a reason too — the request's one retry, asked for it.
    const named = [...helper.matchAll(/^const (?:BROKEN|NETWORK_ERROR|UPSTREAM_5XX|CHATS_NEW_TIMED_OUT|DAILY_LIMIT) = '([a-z_0-9]+)'$/gm)]
    assert.deepEqual(named.map(([, reason]) => reason).sort(),
        ['chats_new_timeout', 'daily_limit_notice', 'network_error', 'upstream_5xx', 'upstream_broke'])
    for (const [, reason] of named) {
        const counts = watch.summarize(retried(5, `${reason}, something after the comma`)).counts
        assert.equal(counts.get('app.wholeAnswerRetry'), 1, reason)
        assert.equal(counts.get(`app.wholeAnswerRetry.${reason}`), 1, reason)
        assert.equal(counts.get('app.wholeAnswerRetry.delivered'), 1, reason)
        assert.equal(counts.get('app.unclassified.WARN'), undefined, reason)
        assert.equal(counts.get('app.unclassified.INFO'), undefined, reason)
    }
    // The same lines with a stream's own words on them (Qwen2API-6qx): read the same, and counted as a stream's.
    for (const [, reason] of named) {
        const counts = watch.summarize(retriedStream(5, `${reason}, something after the comma`)).counts
        assert.equal(counts.get('app.wholeAnswerRetry'), 1, reason)
        assert.equal(counts.get(`app.wholeAnswerRetry.${reason}`), 1, reason)
        assert.equal(counts.get('app.wholeAnswerRetry.delivered'), 1, reason)
        assert.equal(counts.get('app.wholeAnswerRetry.stream'), 1, reason)
        assert.equal(counts.get('app.wholeAnswerRetry.stream.delivered'), 1, reason)
        assert.equal(counts.get('app.unclassified.WARN'), undefined, reason)
        assert.equal(counts.get('app.unclassified.INFO'), undefined, reason)
    }
})

test('the daily-limit notice is counted — seen, and switched away from inside a stream or a turn — and is no complaint (Qwen2API-0mj)', () => {
    // What the app logs when qwen answers with the notice (src/utils/upstream-error.js#noteDailyLimitNotice, and the
    // switches of src/controllers/anthropic.js and src/utils/openai-agent-runtime.js). The account on the line goes
    // nowhere; the limit is qwen's, and nothing of it is the app's to be complained of.
    const lines = [
        appLine(1, 'WARN', 'UPSTREAM', '⚠️ Qwen 日限额通知 (daily_limit_notice)：账户 one@example.invalid 的模型 qwen3.8-max 今日额度已用尽，该模型暂停轮询 60 分钟'),
        appLine(1, 'WARN', 'ANTHROPIC', '⚠️ Anthropic 流式日限额静默重试 (daily_limit_retry)：换一个该模型可用的账户重发本轮'),
        appLine(1, 'INFO', 'ANTHROPIC', '📝 Anthropic 流式日限额静默重试成功 (daily_limit_retry_ok)：另一账户答复了本轮，客户端未见限额通知'),
        appLine(2, 'WARN', 'UPSTREAM', '⚠️ Qwen 日限额通知 (daily_limit_notice)：账户 two@example.invalid 的模型 qwen3.7-plus 今日额度已用尽，该模型暂停轮询 60 分钟'),
        appLine(2, 'WARN', 'AGENT', '⚠️ Agent attempt 1/3: insufficient_quota (daily_limit_retry); retrying with a different healthy account'),
        appLine(2, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        appLine(2, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: daily_limit_notice, 1 switch)'),
        // What the rotator says as it marks, and what the request module says when no account is left for the model.
        appLine(1, 'WARN', 'ACCOUNT', '⚠️ 账户 one@example.invalid 模型 qwen3.8-max 额度已耗尽，该模型暂停轮询 60 分钟'),
        appLine(2, 'WARN', 'ACCOUNT', '⚠️ 账户 two@example.invalid 额度已耗尽，暂停轮询 60 分钟'),
        appLine(3, 'WARN', 'REQUEST', '⚠️ 模型 qwen3.8-max 的额度在所有可用账户上已用尽，最早 3599 秒后恢复')
    ]
    const report = watch.summarize(lines)
    assert.equal(report.counts.get('app.dailyLimitNotice'), 2)
    assert.equal(report.counts.get('app.quotaMarked.model'), 1)
    assert.equal(report.counts.get('app.quotaMarked.account'), 1)
    assert.equal(report.counts.get('app.dailyLimitExhausted'), 1)
    assert.equal(report.counts.get('app.dailyLimitRetry.stream'), 1)
    assert.equal(report.counts.get('app.dailyLimitRetry.stream.delivered'), 1)
    assert.equal(report.counts.get('app.dailyLimitRetry.agent'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry.daily_limit_notice'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry.delivered'), 1)
    assert.equal(report.counts.get('app.dailyLimitRetry.delivered'), 1, 'delivered after the notice, on the road of the whole answer')
    assert.equal(report.counts.get('app.dailyLimitRetry.switches'), 1)
    assert.equal(report.counts.get('app.dailyLimitRetry.multi'), undefined, 'one switch is not more than one')
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    assert.equal(report.counts.get('app.unclassified.INFO'), undefined)
    assert.equal(report.unknown.size, 0)
    assert.doesNotMatch(JSON.stringify([...report.unknown.keys()]), /example\.invalid/)
    assert.deepEqual(watch.complaints(report), [])
})

test('a request switched more than once for the daily-limit notice is told from its delivered line (Qwen2API-jy9)', () => {
    // The ordinary road says each switch as it begins, and its delivered line says how many there were
    // (src/utils/whole-answer-retry.js): the request was asked again while another account was left for the model.
    const report = watch.summarize([
        appLine(1, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        appLine(1, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        appLine(1, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        appLine(1, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: daily_limit_notice, 3 switches)'),
        appLine(2, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: daily_limit_notice)'),
        appLine(2, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: daily_limit_notice)'),
        appLine(2, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: daily_limit_notice, 2 switches)'),
        appLine(3, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        appLine(3, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: daily_limit_notice, 1 switch)')
    ])
    assert.equal(report.counts.get('app.wholeAnswerRetry.daily_limit_notice'), 6, 'every switch that began')
    assert.equal(report.counts.get('app.wholeAnswerRetry.delivered'), 3)
    assert.equal(report.counts.get('app.wholeAnswerRetry.stream'), 2)
    assert.equal(report.counts.get('app.wholeAnswerRetry.stream.delivered'), 1)
    assert.equal(report.counts.get('app.dailyLimitRetry.delivered'), 3, 'the three that were delivered after the notice')
    assert.equal(report.counts.get('app.dailyLimitRetry.switches'), 6, 'the switches they took, in all')
    assert.equal(report.counts.get('app.dailyLimitRetry.multi'), 2, 'two of the three needed more than one')
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    assert.equal(report.counts.get('app.unclassified.INFO'), undefined)
})

test('a session qwen.ai refuses whatever sign-ins get is counted — the rotator’s mark, and the request asked again from another account — and the complaint of the refusal says what became of the requests (Qwen2API-27f)', () => {
    // What the app logs (src/utils/account-rotator.js#recordSessionRefused; src/utils/whole-answer-retry.js): the mark
    // of an account put out of rotation after two sign-ins in a row whose session was refused, and the whole retry
    // made for a refused session — a begun line for every switch, and a delivered line that says how many there were.
    const lines = [
        // The prod cycle of 01.12.2026, by one request: refused, recovered, refused again — and, since Qwen2API-27f, asked again.
        appLine(1, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        appLine(1, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: session_refused)'),
        appLine(1, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: session_refused, 1 switch)'),
        appLine(2, 'WARN', 'ACCOUNT', '⚠️ 账户 ske@example.invalid 会话连续 2 次在完整登录后被拒 (session_refused)，暂停轮询 30 分钟，至 14:05 UTC'),
        // Two accounts refuse one request, a stream; a third answers.
        appLine(3, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        appLine(3, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: session_refused)'),
        appLine(3, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        appLine(3, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: session_refused)'),
        appLine(3, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: session_refused, 2 switches)'),
        // A refusal past the ceiling: the client’s, as it was — begun lines up to the ceiling, and no delivery.
        appLine(4, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        appLine(4, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: session_refused)'),
        appLine(4, 'ERROR', 'CHAT', '❌ 聊天处理错误'),
        // What a refusal of another category is: not switched.
        appLine(5, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_waf_challenge, status=503')
    ]
    const report = watch.summarize(lines)
    assert.equal(report.counts.get('app.chatsNewRefused.upstream_session_unauthorized'), 4)
    assert.equal(report.counts.get('app.chatsNewRefused.upstream_waf_challenge'), 1)
    assert.equal(report.counts.get('app.sessionRefused.cooldowns'), 1, 'once per mark')
    assert.equal(report.counts.get('app.wholeAnswerRetry.session_refused'), 4, 'every switch that began')
    assert.equal(report.counts.get('app.wholeAnswerRetry'), 4)
    assert.equal(report.counts.get('app.wholeAnswerRetry.stream'), 2)
    assert.equal(report.counts.get('app.wholeAnswerRetry.stream.delivered'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry.delivered'), 2)
    assert.equal(report.counts.get('app.sessionRefusedRetry.delivered'), 2, 'the two requests delivered after a refused session')
    assert.equal(report.counts.get('app.sessionRefusedRetry.switches'), 3, 'the switches they took, in all')
    assert.equal(report.counts.get('app.sessionRefusedRetry.multi'), 1, 'one of the two needed more than one switch')
    assert.equal(report.counts.get('app.dailyLimitRetry.delivered'), undefined, 'the notice’s switches are another count')
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    assert.equal(report.counts.get('app.unclassified.INFO'), undefined)
    assert.equal(report.unknown.size, 0)
    assert.doesNotMatch(JSON.stringify([...report.unknown.keys()]), /example\.invalid/)
    // The complaint is of qwen.ai, and stays; said with what became of the switches — a begun line is a switch, a delivered line a request.
    assert.deepEqual(watch.complaints(report), [
        'qwen.ai refused chats/new as upstream_session_unauthorized: 4; 4 switch(es) to another account, 2 request(s) delivered by the switch\'s own answer',
        'qwen.ai refused chats/new as upstream_waf_challenge: 1',
        '1 answer(s) failed while the application handled them: 1 with a stream, 0 without'
    ])
})

test('the message the worker says after a refusal’s code — ` — code unauthorized (message: …)` — leaves the code as it was read, in a whole answer and in a stream (Qwen2API-27f)', () => {
    const report = watch.summarize([
        `${at(0)} resident-open ok (1/16 pages, front-end 0.3.54)`,
        `${at(1)} egress /api/v2/chats/new -> 200 (1/16 pages) — code unauthorized`,
        `${at(1)} egress /api/v2/chats/new -> 200 (1/16 pages) — code unauthorized (message: Login expired for <address> (<ip>); sign in again)`,
        `${at(1)} egress /api/v2/chats/new -> 200 (1/16 pages) — code unauthorized (message: a (message: not a bracket of the line’s))`,
        // A code of more than one word, and one that ends in a bracket of its own, are not cut at the bracket of the message.
        `${at(2)} egress /api/v2/chats/new -> 200 (1/16 pages) — code FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x`,
        `${at(2)} egress /api/v2/files/getstsToken -> 200 (1/16 pages) — refused, no code (message: Verify, then retry)`,
        `${at(2)} egress /api/v2/files/getstsToken -> 200 (1/16 pages) — refused, no code`,
        `${at(3)} egress-stream ${COMPLETIONS} end (1200 ms) — code unauthorized (message: Token expired)`,
        `${at(3)} egress-stream ${COMPLETIONS} egress_failed (900 ms) — refused, no code (message: x)`,
        `${at(4)} request POST /egress -> 200 850ms`
    ])
    assert.equal(report.counts.get('egress.chatsNew.refused.unauthorized'), 3)
    assert.equal(report.counts.get('egress.chatsNew.refused.FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x'), 1)
    assert.equal(report.counts.get('egress./api/v2/files/getstsToken.refused.no_code'), 2)
    assert.equal(report.counts.get('stream.refused.unauthorized'), 1)
    assert.equal(report.counts.get('stream.refused.no_code'), 1)
    assert.equal(report.counts.get('stream.failed.egress_failed'), 1)
    assert.equal(report.counts.get('unparsed.worker'), undefined)
    // The message goes into no name of a counter.
    assert.equal([...report.counts.keys()].some(name => /message|address|expired|Verify/.test(name)), false)
})

test('a retry that was not delivered is not told from the lines alone — what ended it is, where it always was (Qwen2API-jk9)', () => {
    // The retry's second attempt died under the application: that failure has its own line, as before.
    const failed = watch.render(watch.summarize([
        ...STARTUP,
        ...generation(1, { ending: 'egress_failed' }),
        ...retried(1, 'upstream_broke, egress_failed', false),
        // What the Bun runtime prints after it, dump included.
        appLine(1, 'ERROR', 'CHAT', '❌ 非流式聊天处理错误'),
        'error: signin-worker egress: egress_failed (In-page fetch failed (network_error).)',
        ...generation(20)
    ]))
    assert.equal(failed.verdict, 'LOOK')
    assert.deepEqual(failed.why, ['1 answer(s) failed while the application handled them: 0 with a stream, 1 without', '1 stream(s) ended with an error'])
    assert.equal(watch.summarize([
        appLine(1, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: upstream_broke, egress_failed)'),
        appLine(1, 'ERROR', 'CHAT', '❌ 非流式聊天处理错误')
    ]).counts.get('app.unclassified.ERROR'), undefined)
})

// Since Qwen2API-056 (2026-11-30): a failure the whole retry took with it is no refusal a client saw — on 29.11 a
// window read "4 failed" of which three answers were delivered. Which retry takes which line is read off the code, by
// road (tools/egress-log-watch.js, TAKES_A_FAILURE): a retry made for a 5xx on the head of completions follows the
// request module's own failure line, written the moment before; a retry of any other reason follows no line the verdict
// calls failed, and takes nothing — in one log, where requests interleave, the nearest failure line before it would be
// another request's.

// qwen.ai's status on the head of completions, as the request module logs it (src/utils/request.js): the bare line,
// and its message on the line after.
const refusedHead = (minute, status) => [
    appLine(minute, 'ERROR', 'REQUEST', '❌ 发送聊天请求失败'), `Request failed with status code ${status}`
]
// The sentence about the failures taken: taken, delivered, not delivered — or null where it is not printed.
const TAKEN = /taken by the whole retry before their clients were told of them: (\d+) failure\(s\), delivered (\d+), not delivered (\d+)/
const saidTaken = text => TAKEN.exec(text)?.slice(1).map(Number) ?? null
// What the verdict says of a taken failure whose retried answer has not reached the client by the end of the feed.
const NOT_DELIVERED = '1 failure(s) the whole retry took whose retried answer has not reached the client — the retry failed without a line of its own, or its client went away, or it is still under way'

test('a chat request failure that the whole retry took with it is not said as failed: taken and delivered — the window of 29.11 reads as it was (Qwen2API-056)', () => {
    const report = watch.summarize([
        ...STARTUP,
        ...generation(1),
        // Three refusals on the head, each taken by the retry and delivered; a fourth request that failed under the app.
        ...refusedHead(2, 502), ...retriedStream(2, 'upstream_5xx, 502'),
        ...refusedHead(3, 503), ...retried(3, 'upstream_5xx, 503'),
        ...refusedHead(4, 502), ...retriedStream(4, 'upstream_5xx, 502'),
        appLine(5, 'ERROR', 'CHAT', '❌ 聊天处理错误'),
        ...generation(20)
    ])
    // The lines are counted as every line is: the names and the numbers of the old counters do not move.
    assert.equal(report.counts.get('app.chatRequestFailed'), 3)
    assert.equal(report.counts.get('app.chatRequestFailed.502'), 2)
    assert.equal(report.counts.get('app.chatRequestFailed.503'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry'), 3)
    assert.equal(report.counts.get('app.wholeAnswerRetry.delivered'), 3)
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken'), 3, 'every retry that took a failure line with it')
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken.delivered'), 3)
    assert.equal(report.counts.get('app.unclassified.ERROR'), undefined)
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    const { verdict, why, text } = watch.render(report)
    // Four failures were in the window; one client was refused.
    assert.deepEqual(why, ['1 answer(s) failed while the application handled them: 1 with a stream, 0 without'])
    assert.equal(verdict, 'LOOK', why.join('\n'))
    assert.deepEqual(saidTaken(text), [3, 3, 0])
    assert.match(text, /wholeAnswerRetry\.taken {2}3/)
    assert.match(text, /wholeAnswerRetry\.taken\.delivered {2}3/)
    // Were the three delivered and nothing else wrong, there would be nothing to look at: a delivered retry is a
    // symptom, not a refusal.
    assert.equal(watch.render(watch.summarize([...STARTUP, ...generation(1), ...refusedHead(2, 502), ...retried(2, 'upstream_5xx, 502')])).verdict, 'OK')
})

test('a taken failure whose retry was refused again is one refusal, said once — the retry\'s own: taken, not delivered (Qwen2API-056)', () => {
    const report = watch.summarize([
        ...STARTUP,
        ...generation(1),
        ...refusedHead(2, 502), ...retried(2, 'upstream_5xx, 502', false), ...refusedHead(3, 502),
        ...generation(20)
    ])
    assert.equal(report.counts.get('app.chatRequestFailed.502'), 2)
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken.delivered'), undefined)
    const { verdict, why, text } = watch.render(report)
    // The refusal of the retry's own attempt is said once — and the taken failure whose answer did not come is
    // complained of on its own: the lines cannot tell a retry that failed without a word from one under way.
    assert.deepEqual(why, ['1 chat request(s) failed: 1 with status 502', NOT_DELIVERED])
    assert.equal(verdict, 'LOOK')
    assert.deepEqual(saidTaken(text), [1, 0, 1])
})

test('a taken retry that ends without a line of its own keeps the verdict on the refusal\'s side — an answer that came back empty, a client that went away, a retry still under way (Qwen2API-056)', () => {
    // Roads that write no line of their end: in src/controllers/chat.js an answer that came back empty or cut is
    // answered with a 502 and no logger call, and a stream's error frame is written to the client alone. Before the
    // subtraction the first attempt's line made this LOOK; it still does — by what is known of the retry.
    const silent = watch.render(watch.summarize([...STARTUP, ...generation(1), ...refusedHead(2, 502), ...retried(2, 'upstream_5xx, 502', false), ...generation(20)]))
    assert.equal(silent.verdict, 'LOOK')
    assert.deepEqual(silent.why, [NOT_DELIVERED])
    assert.deepEqual(saidTaken(silent.text), [1, 0, 1])
    // Several: said once, by their number.
    const several = watch.complaints(watch.summarize([
        ...refusedHead(2, 502), ...retried(2, 'upstream_5xx, 502', false),
        ...refusedHead(3, 502), ...retried(3, 'upstream_5xx, 502', false)
    ]))
    assert.deepEqual(several, [NOT_DELIVERED.replace('1 failure(s)', '2 failure(s)')])
})

test('a taken retry that ended in a switch for the daily-limit notice is not closed by its delivered line — it reads as not delivered, the safer side (Qwen2API-056)', () => {
    // Since Qwen2API-jy9 the notice that meets a death's retry is switched for (src/utils/whole-answer-retry.js,
    // `run`), and the delivered line then carries the notice's reason, not the death's. A delivered line of another
    // reason closes no taken retry: in one log it may be another request's, and a delivery read too many would hide
    // what became of this one.
    const report = watch.summarize([
        ...STARTUP,
        ...generation(1),
        ...refusedHead(2, 502), ...retriedStream(2, 'upstream_5xx, 502', false),
        appLine(3, 'WARN', 'UPSTREAM', '⚠️ Qwen 日限额通知 (daily_limit_notice)：账户 one@example.invalid 的模型 qwen3.8-max 今日额度已用尽，该模型暂停轮询 60 分钟'),
        ...retriedStream(3, 'daily_limit_notice', false),
        appLine(4, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: daily_limit_notice, 1 switch)')
    ])
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken'), 1)
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken.delivered'), undefined, 'the delivered line of another reason closes nothing')
    assert.deepEqual(saidTaken(watch.render(report).text), [1, 0, 1])
    assert.deepEqual(watch.complaints(report), [NOT_DELIVERED])
})

test('a failure no retry takes is said as failed: with no retry after it, and after a retry of a reason that takes nothing (Qwen2API-056)', () => {
    // No retry: the client got the error, and the sentence about the taken is not printed.
    const alone = watch.render(watch.summarize([...refusedHead(2, 502)]))
    assert.deepEqual(alone.why, ['1 chat request(s) failed: 1 with status 502'])
    assert.equal(saidTaken(alone.text), null)
    // A retry of a read that broke follows no failure line of the app's — the code lets the failure out to the retry
    // before the handler writes its own. The refusal before it is another request's, and stays said.
    const broke = watch.summarize([...STARTUP, ...generation(1), ...refusedHead(2, 502), ...retriedStream(2, 'upstream_broke, egress_failed'), ...generation(20)])
    assert.equal(broke.counts.get('app.wholeAnswerRetry.taken'), undefined, 'a broken read takes no failure line')
    assert.deepEqual(watch.complaints(broke), ['1 chat request(s) failed: 1 with status 502'])
    assert.equal(saidTaken(watch.render(broke).text), null)
    // The same when the failure is one the app answered itself: the handler's line is written only where no retry
    // of that request follows.
    const handled = watch.summarize([
        appLine(2, 'ERROR', 'CHAT', '❌ 聊天处理错误'),
        ...retried(2, 'daily_limit_notice')
    ])
    assert.equal(handled.counts.get('app.wholeAnswerRetry.taken'), undefined)
    assert.deepEqual(watch.complaints(handled), ['1 answer(s) failed while the application handled them: 1 with a stream, 0 without'])
})

test('a retry that begins after no failure line — the notice — takes nothing; the chats/new road\'s pair its retry takes since Qwen2API-zps (Qwen2API-056)', () => {
    // chats/new: the worker's line and the request module's, then the retry. Since Qwen2API-zps (2026-12-01) the retry
    // made for the timed-out call takes the pair — the other road that writes its failure lines before the retry
    // (TAKES_A_FAILURE, src/utils/whole-answer-retry.js#reasonFor) — and neither line is named as a refusal while
    // its client was told nothing of it; the counters are the other road's own, and the delivery closes it.
    const timedOut = watch.summarize([
        appLine(2, 'ERROR', 'CHAT', '❌ CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (egress_timeout): signin-worker egress: egress_timeout'),
        appLine(2, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_transport_error, status=503'),
        ...retried(2, 'chats_new_timeout')
    ])
    assert.equal(timedOut.counts.get('app.wholeAnswerRetry.taken'), 1)
    assert.equal(timedOut.counts.get('app.wholeAnswerRetry.taken.delivered'), 1)
    assert.equal(timedOut.counts.get('app.wholeAnswerRetry.delivered'), 1)
    assert.deepEqual(watch.complaints(timedOut), [])
    assert.deepEqual(saidTaken(watch.render(timedOut).text), [1, 1, 0])
    // The pair without its retry — the feed ends before one begins, or no retry is the request's to have: both lines
    // read as they always did.
    const cutRoad = watch.complaints(watch.summarize([
        appLine(2, 'ERROR', 'CHAT', '❌ CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (egress_timeout): signin-worker egress: egress_timeout'),
        appLine(2, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_transport_error, status=503')
    ]))
    assert.deepEqual(cutRoad, ['chats/new failed otherwise: upstream_transport_error 1', 'the worker could not serve 1 call(s)'])
    // The notice: its line is a WARN, and no failure.
    const notice = watch.summarize([...retried(2, 'daily_limit_notice')])
    assert.equal(notice.counts.get('app.wholeAnswerRetry.taken'), undefined)
    assert.deepEqual(watch.complaints(notice), [])
    // The log may begin between a failure line and the retry that took it: the retry is counted with the others, and
    // as taken by nothing — its delivery closes no retry.
    const cut = watch.summarize([...retriedStream(2, 'upstream_5xx, 502')])
    assert.equal(cut.counts.get('app.wholeAnswerRetry'), 1)
    assert.equal(cut.counts.get('app.wholeAnswerRetry.delivered'), 1)
    assert.equal(cut.counts.get('app.wholeAnswerRetry.taken'), undefined)
    assert.equal(cut.counts.get('app.wholeAnswerRetry.taken.delivered'), undefined)
    assert.equal(saidTaken(watch.render(cut).text), null)
    // The log begins between a refusal no whole retry is made for — a spent quota, a call the worker did not
    // carry — and a retry that cannot be its own: the refusal stays said, and the retry has taken nothing.
    const cutQuota = watch.summarize([
        appLine(1, 'ERROR', 'REQUEST', '❌ 发送聊天请求失败: 账户额度已耗尽'), 'Too Many Requests',
        ...retriedStream(3, 'upstream_5xx, 502')
    ])
    assert.equal(cutQuota.counts.get('app.wholeAnswerRetry.taken'), undefined, 'a spent quota is no line a retry takes')
    assert.deepEqual(watch.complaints(cutQuota), ['1 chat request(s) failed: 1 for a spent quota'])
    const cutWorker = watch.summarize([
        appLine(1, 'ERROR', 'REQUEST', '❌ 发送聊天请求失败: completions через signin-worker не прошёл (page_fault): signin-worker egress: page_fault'),
        ...retriedStream(3, 'upstream_5xx, 502')
    ])
    assert.equal(cutWorker.counts.get('app.wholeAnswerRetry.taken'), undefined, "nor is the worker's refusal")
    assert.deepEqual(watch.complaints(cutWorker), ['the worker could not serve 1 call(s)'])
})

test('two requests in one log: a retry takes the failure line before it and not another request\'s, and a delivery of another reason closes no retry that took a failure (Qwen2API-056)', () => {
    // X is refused on the head and its retry begins; Y fails under the app for good; X is delivered. A third request is
    // refused and its client goes away — no retry. A fourth's read breaks: retried after no failure line, and delivered.
    const report = watch.summarize([
        ...STARTUP,
        ...generation(1),
        ...refusedHead(2, 502), ...retriedStream(2, 'upstream_5xx, 502', false),
        appLine(2, 'ERROR', 'ANTHROPIC', '❌ Anthropic Messages 处理错误'),
        appLine(3, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: upstream_5xx, 502)'),
        ...refusedHead(3, 503),
        ...retriedStream(4, 'upstream_broke, egress_failed'),
        ...generation(20)
    ])
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken'), 1, "the broken read's retry takes nothing: Y's failure is not its")
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken.delivered'), 1, "X's delivery closes X's retry")
    assert.deepEqual(watch.complaints(report), [
        '1 answer(s) failed while the application handled them: 0 with a stream, 0 without, 1 on the Anthropic route',
        '1 chat request(s) failed: 1 with status 503'
    ])
    assert.deepEqual(saidTaken(watch.render(report).text), [1, 1, 0])
    // A delivery of another reason closes no retry that took a failure: X's retry here is not delivered — its client
    // went away, and nothing is logged — while two retries that took nothing are delivered after it.
    const open = watch.summarize([
        ...refusedHead(2, 502), ...retried(2, 'upstream_5xx, 502', false),
        ...retriedStream(3, 'upstream_broke, egress_failed'),
        ...retriedStream(4, 'chats_new_timeout')
    ])
    assert.equal(open.counts.get('app.wholeAnswerRetry.taken'), 1)
    assert.equal(open.counts.get('app.wholeAnswerRetry.taken.delivered'), undefined)
    assert.deepEqual(saidTaken(watch.render(open).text), [1, 0, 1])
    // And that one is complained of: nothing says its answer came.
    assert.deepEqual(watch.complaints(open), [NOT_DELIVERED])
    // The nearest failure line is the one taken, never the oldest: a 503 of an earlier request that no retry took
    // (its client went away) stays said by its status, and the 502 before the retry is the one taken.
    const nearest = watch.summarize([
        ...refusedHead(1, 503),
        ...refusedHead(2, 502), ...retried(2, 'upstream_5xx, 502')
    ])
    assert.equal(nearest.counts.get('app.wholeAnswerRetry.taken'), 1)
    assert.deepEqual(watch.complaints(nearest), ['1 chat request(s) failed: 1 with status 503'])
    // A report fed again is one long log: the failure of the one feed is taken by the retry of the next.
    const fed = watch.summarize([...refusedHead(2, 502)])
    watch.summarize([...retriedStream(3, 'upstream_5xx, 502')], fed)
    assert.equal(fed.counts.get('app.wholeAnswerRetry.taken'), 1)
    assert.equal(fed.counts.get('app.wholeAnswerRetry.taken.delivered'), 1)
})

test('the chats/new road\'s pair, taken by the retry made for the timed-out call: both lines no longer refusals, the counters shared with the other road (Qwen2API-zps)', () => {
    const pair = minute => [
        appLine(minute, 'ERROR', 'CHAT', '❌ CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (egress_timeout): signin-worker egress: egress_timeout'),
        appLine(minute, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_transport_error, status=503')
    ]
    // Begun, and not delivered: the not-delivered complaint stays — the refusal's side —, and the pair is named by
    // neither "chats/new failed otherwise" nor "the worker could not serve".
    const open = watch.summarize([...STARTUP, ...generation(1), ...pair(2), ...retriedStream(2, 'chats_new_timeout', false)])
    assert.equal(open.counts.get('app.wholeAnswerRetry.taken'), 1)
    assert.equal(open.counts.get('app.wholeAnswerRetry.taken.delivered'), undefined)
    assert.deepEqual(watch.complaints(open), [NOT_DELIVERED])
    assert.deepEqual(saidTaken(watch.render(open).text), [1, 0, 1])
    // Each road takes its own: a 5xx head's retry takes the request module's line, the chats/new road's retry takes
    // the pair — one delivery of one reason closes its own only, the other stays on the refusal's side.
    const both = watch.summarize([
        ...STARTUP, ...generation(1),
        ...refusedHead(2, 502), ...retriedStream(2, 'upstream_5xx, 502', false),
        ...pair(3), ...retried(3, 'chats_new_timeout')
    ])
    assert.equal(both.counts.get('app.wholeAnswerRetry.taken'), 2)
    assert.equal(both.counts.get('app.wholeAnswerRetry.taken.delivered'), 1)
    assert.deepEqual(watch.complaints(both), [NOT_DELIVERED])
    // A refusal of a session — a road of its own, whose complaint stays whatever became of the switches — is no
    // line a chats_new_timeout retry takes; neither is one a worker line of another code follows.
    const refusals = watch.summarize([
        appLine(2, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        ...retried(3, 'chats_new_timeout'),
        appLine(4, 'ERROR', 'CHAT', '❌ CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (page_closed): the page went away'),
        appLine(4, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_transport_error, status=503'),
        ...retried(5, 'chats_new_timeout')
    ])
    assert.equal(refusals.counts.get('app.wholeAnswerRetry.taken'), undefined, 'the session refusal and the other code\'s pair are taken by nothing')
    assert.deepEqual(watch.complaints(refusals), [
        'qwen.ai refused chats/new as upstream_session_unauthorized: 1',
        'chats/new failed otherwise: upstream_transport_error 1',
        'the worker could not serve 1 call(s)'
    ])
})

test('the retry not made for a client gone — the line PR #91 brought — is counted, not unknown; the failure it follows stays said (Qwen2API-zps)', () => {
    const report = watch.summarize([
        ...STARTUP,
        ...generation(1),
        ...refusedHead(2, 502),
        appLine(2, 'WARN', 'REQUEST', '⚠️ 非流式整体重试不需要 (原因: client_left)'),
        ...retriedStream(3, 'chats_new_timeout'),
        appLine(3, 'WARN', 'REQUEST', '⚠️ 流式整体重试不需要 (原因: client_left)')
    ])
    assert.equal(report.counts.get('app.wholeAnswerRetry'), 1, 'the retry that did begin')
    assert.equal(report.counts.get('app.wholeAnswerRetry.clientLeft'), 2, 'the two the client\'s leave cancelled')
    assert.equal(report.counts.get('app.wholeAnswerRetry.stream.clientLeft'), 1, 'the stream\'s own word')
    assert.equal(report.counts.get('app.wholeAnswerRetry.taken'), undefined, 'a cancelled retry takes no failure line')
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    assert.equal(report.unknown.size, 0)
    // No retry was begun, so the failure line before the first stays said: the complaint is as it always was.
    assert.deepEqual(watch.complaints(report), ['1 chat request(s) failed: 1 with status 502'])
})

test('a switch that had nowhere to start — its three lines read as one run, counted, complained of nowhere; any other line closes the run (Qwen2API-zps)', () => {
    const nowhere = minute => [
        appLine(minute, 'WARN', 'ACCOUNT', '⚠️ 没有未排除且可用的账户，停止重试'),
        appLine(minute, 'ERROR', 'ACCOUNT', '❌ 所有账户令牌都不可用'),
        appLine(minute, 'ERROR', 'TOKEN', '❌ 无法获取有效的访问令牌')
    ]
    const report = watch.summarize([...STARTUP, ...generation(1), ...nowhere(2)])
    assert.equal(report.counts.get('app.switchNowhere.excluded'), 1)
    assert.equal(report.counts.get('app.switchNowhere.tokens'), 1)
    assert.equal(report.counts.get('app.switchNowhere.token'), 1)
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    assert.equal(report.counts.get('app.unclassified.ERROR'), undefined)
    assert.equal(report.unknown.size, 0)
    assert.deepEqual(watch.complaints(report), [], 'the refusal the switch was asked for is said on its own road')
    // The run is one line wide: a line of another kind after it is read as itself, and the run's own third line
    // closes it — a lone second line of another request's is not taken for the run's.
    const closed = watch.summarize([...STARTUP, ...nowhere(2), appLine(3, 'ERROR', 'CHAT', '❌ 聊天处理错误')])
    assert.equal(closed.counts.get('app.switchNowhere.tokens'), 1)
    assert.equal(closed.counts.get('app.switchNowhere.token'), 1, 'the run\'s own third line')
    assert.equal(closed.counts.get('app.unclassified.ERROR'), undefined, 'the run ended at the handler\'s line')
    assert.equal(closed.counts.get('app.chatFailed'), 1)
    // The second and third lines without the excluded line before them — the app's word that it has no account to
    // send on at all — stay the unknown errors they always were.
    const bare = watch.summarize([
        ...STARTUP,
        appLine(2, 'ERROR', 'ACCOUNT', '❌ 所有账户令牌都不可用'),
        appLine(2, 'ERROR', 'TOKEN', '❌ 无法获取有效的访问令牌')
    ])
    assert.equal(bare.counts.get('app.switchNowhere.tokens'), undefined)
    assert.equal(bare.counts.get('app.switchNowhere.token'), undefined)
    assert.equal(bare.counts.get('app.unclassified.ERROR'), 2)
    // A lone second line after a completed run — no excluded line before it, the run closed at its third line — is
    // that same word of a fault of the app's own, and not a part of the run behind it.
    const lone = watch.summarize([
        ...STARTUP,
        ...nowhere(2),
        appLine(4, 'ERROR', 'ACCOUNT', '❌ 所有账户令牌都不可用')
    ])
    assert.equal(lone.counts.get('app.switchNowhere.tokens'), 1, 'the run\'s own')
    assert.equal(lone.counts.get('app.unclassified.ERROR'), 1, 'the lone one after the run')
    // Two runs in a row, and a worker line of another side's landing inside one — the run still reads.
    const two = watch.summarize([
        ...STARTUP,
        ...nowhere(2),
        ...nowhere(3),
        appLine(4, 'WARN', 'ACCOUNT', '⚠️ 没有未排除且可用的账户，停止重试'),
        'error: signin-worker egress: egress_failed (In-page fetch failed (network_error).)',
        appLine(4, 'ERROR', 'ACCOUNT', '❌ 所有账户令牌都不可用')
    ])
    assert.equal(two.counts.get('app.switchNowhere.excluded'), 3)
    assert.equal(two.counts.get('app.switchNowhere.tokens'), 3)
    assert.equal(two.counts.get('app.switchNowhere.token'), 2, 'the third run has no third line yet')
    assert.equal(two.counts.get('app.unclassified.ERROR'), undefined)
})

test('which failure lines a whole retry can take is read off the code: a 5xx on the head of completions is the request module\'s line before its answer; a handler writes its own line only where no retry of that request follows (Qwen2API-056)', () => {
    const request = read('src/utils/request.js').split('\n')
    // The request module writes its failure line before it answers with the status the retry is made for.
    const answers = request.findIndex(line => line.includes('const upstreamStatus = Number.isInteger(lastError?.response?.status)'))
    assert.ok(answers > 0, 'the request module answers with the status the retry reads')
    const bare = request.flatMap((line, at) => line.includes("logger.error('发送聊天请求失败', 'REQUEST', '', lastError.message)") ? [at] : [])
    assert.equal(bare.length, 2, 'the request module\'s bare failure lines')
    for (const at of bare) assert.ok(at < answers, `src/utils/request.js:${at + 1}: the failure line is written before the answer`)
    // A handler writes its line only where no retry follows. In chat.js: the failure is let out to the retry on the
    // line before — its handlers ask `wants` —; or it is the controller's catch, the last `wholeAnswer.run(` above
    // the line having opened this very try: a `} catch` after it, and no `try` between. In anthropic.js the handlers
    // have no catch of the main read at all — they ask nothing —, and the controller's catch is as chat.js's.
    for (const [file, messages] of [
        ['src/controllers/chat.js', ['聊天处理错误', '非流式聊天处理错误']],
        ['src/controllers/anthropic.js', ['Anthropic Messages 处理错误']]
    ]) {
        const source = read(file).split('\n')
        if (file.endsWith('anthropic.js')) assert.doesNotMatch(source.join('\n'), /\.wants\(/, 'the Anthropic handlers let a failed read out without asking')
        for (const message of messages) {
            const written = source.flatMap((line, at) => line.includes(`logger.error('${message}'`) ? [at] : [])
            assert.ok(written.length > 0, `${file}: ${message}`)
            for (const at of written) {
                const run = source.findLastIndex((line, i) => i < at && line.includes('wholeAnswer.run('))
                const between = source.slice(run + 1, at)
                const letOut = source[at - 1].includes('wholeAnswerRetry?.wants(')
                const controllersCatch = run >= 0 && between.some(line => line.includes('} catch (error) {')) && !between.some(line => /\btry \{/.test(line))
                assert.ok(letOut || controllersCatch, `${file}:${at + 1}: ${message} is written where a retry may follow`)
            }
        }
    }
})

// Since Qwen2API-0c6 and Qwen2API-nch (2026-11-26): what the worker says beyond a status, and
// what the app says of an answer a reload cut.

test('a refusal qwen.ai put in the body of a 2xx is counted as the refusal it is, and said — not as a 200 (Qwen2API-0c6)', () => {
    // What the worker prints since Qwen2API-0c6. Before, the line of a refused chats/new read exactly like an accepted one (twice in the hour of 2026-11-26).
    const lines = [
        ...generation(1, { first: true }),
        `${at(11)} egress /api/v2/chats/new -> 200 (1/16 pages) — code unauthorized`,
        `${at(11)} request POST /egress -> 200 4ms`,
        `${at(11)} renew ok (forced) (1 sessions)`,
        `${at(11)} egress /api/v2/chats/new -> 200 (1/16 pages)`,
        `${at(11)} egress-stream ${COMPLETIONS} -> 200 (900 ms, 1/16 pages)`,
        `${at(11)} egress-stream ${COMPLETIONS} end (5200 ms)`,
        `${at(12)} egress /api/v2/files/parse/status -> 200 (1/16 pages) — code ParseFailed`,
        `${at(12)} egress /api/v1/tasks/status/x -> 200 (1/16 pages) — code FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x`,
        // A refusal that names no code is a refusal all the same; and a path is a path, dots or no dots.
        `${at(13)} egress /api/v2/chats/new -> 200 (1/16 pages) — refused, no code`,
        `${at(13)} egress /api/v2.1/tasks/status/x -> 200 (1/16 pages) — code RGV587_ERROR::SM::x`,
        // A code with a separator of the worker's own in it is not cut at it.
        `${at(13)} egress /api/v2/chats/new -> 200 (1/16 pages) — code a; b`,
        // Not a 2xx: said by its status, as before. What it quotes of a body is not looked into for a code.
        `${at(12)} egress /api/v2/files/getstsToken -> 405 (1/16 pages) — headers: content-type=text/html, x-region-restriction=true; body: <!doctype html><p>405; code in a body</p>`,
        `${at(13)} egress /api/v2/files/getstsToken -> 405 (1/16 pages) — code Method Not Allowed; headers: none; body: {"code":"Method Not Allowed"}`
    ]
    const report = watch.summarize(lines)
    // The accepted ones only.
    assert.equal(report.counts.get('egress.chatsNew.200'), 2)
    assert.equal(report.counts.get('egress.chatsNew.refused.unauthorized'), 1)
    assert.equal(report.counts.get('egress.chatsNew.refused.no_code'), 1)
    assert.equal(report.counts.get('egress./api/v2/files/parse/status.refused.ParseFailed'), 1)
    assert.equal(report.counts.get('egress./api/v1/tasks/status/x.refused.FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x'), 1)
    assert.equal(report.counts.get('egress./api/v2.1/tasks/status/x.refused.RGV587_ERROR::SM::x'), 1)
    assert.equal(report.counts.get('egress.chatsNew.refused.a; b'), 1)
    assert.equal(report.counts.get('egress./api/v2/files/getstsToken.405'), 2)
    assert.equal([...report.counts].filter(([name]) => name.startsWith('unparsed.')).length, 0)
    const { verdict, why, text } = watch.render(report)
    assert.equal(verdict, 'LOOK')
    assert.ok(why.includes('qwen.ai refused 6 call(s) in the body of a 2xx: chats/new unauthorized 1, ' +
        '/api/v2/files/parse/status ParseFailed 1, /api/v1/tasks/status/x FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x 1, ' +
        'chats/new no_code 1, /api/v2.1/tasks/status/x RGV587_ERROR::SM::x 1, chats/new a; b 1'), why.join('\n'))
    assert.ok(why.includes('egress./api/v2/files/getstsToken.405: 2'), why.join('\n'))
    assert.match(text, /refused\.unauthorized {2}1/)
})

test('a challenge page that is no 2xx is still a challenge, whatever is quoted after it', () => {
    const report = watch.summarize([
        `${at(5)} egress /api/v2/chats/new -> 403 (1/16 pages) — WAF challenge page — headers: server=Tengine; body: <html>…`
    ])
    assert.equal(report.counts.get('egress.chatsNew.challenge'), 1)
    assert.equal(report.counts.get('egress.chatsNew.403'), undefined)
    assert.equal([...report.counts].filter(([name]) => name.startsWith('unparsed.')).length, 0)
})

test('the worker’s new lines are counted: a page’s token renewed in place, a navigation that waited, a load that waited for its turn', () => {
    const lines = [
        `${at(0)} resident-open ok (1/16 pages, front-end 0.3.50)`,
        `${at(0)} page-load waited (12340 ms)`,
        // A line longer than its limit, packed closer: said so.
        `${at(15)} page-load waited (119300 ms, a long line packed)`,
        `${at(10)} token-refresh ok (412 ms, 15 min left)`,
        `${at(20)} token-refresh ok (380 ms, 15 min left, after a wait of 2130 ms)`,
        `${at(25)} resident-wait ended (waited 4312 ms for the page's streams)`,
        ...generation(25),
        `${at(27)} resident-wait ended (waited 900 ms for the page's streams)`,
        `${at(30)} resident-wait 1 still running (waited 20000 ms for the page's streams)`,
        `${at(30)} egress-stream ${COMPLETIONS} -> 200 (900 ms, 1/16 pages)`,
        `${at(30)} egress-stream ${COMPLETIONS} browser_error (20010 ms)`,
        // A renewal answered by a session that turned live while it waited: no page was loaded for it.
        `${at(31)} renew no reload (1 sessions)`
    ]
    const report = watch.summarize(lines)
    assert.equal(report.counts.get('tokenRefresh.ok'), 2)
    assert.equal(report.counts.get('renew.answered'), 1)
    // Two of one and one of the other: told apart, come what may.
    assert.equal(report.counts.get('pageWait.ended'), 2)
    assert.equal(report.counts.get('pageWait.timedOut'), 1)
    assert.equal(report.counts.get('pageLoad.waits'), 2)
    // One of them was made to begin closer than planned: there was more to load than the spacing fits in the limit.
    assert.equal(report.counts.get('pageLoad.packed'), 1)
    assert.equal([...report.counts].filter(([name]) => name.startsWith('unparsed.')).length, 0)
    const { text } = watch.render(report)
    assert.match(text, /ok {2}2/)
    assert.match(text, /packed {2}1/)
    assert.match(text, /longest wait for a turn to load a page: 119300 ms/)
    assert.match(text, /longest a navigation waited for the page's streams: 20000 ms/)
    // A wait that ran out cut a stream: that is what is said, not the wait.
    assert.deepEqual(watch.complaints(report), [
        '1 stream(s) ended with an error',
        '1 page load(s) began closer than planned: the line was longer than its limit'
    ])
})

test('a refresh of a page’s token that failed is said, by why', () => {
    for (const [line, name] of [
        ['token-refresh failed (refused, status 401, code unauthorized, 12 ms)', 'tokenRefresh.failed.refused'],
        ['token-refresh failed (refused, status 200, code unauthorized, 12 ms, after a wait of 2130 ms)', 'tokenRefresh.failed.refused'],
        ['token-refresh failed (network_error, 3 ms)', 'tokenRefresh.failed.network_error'],
        ['token-refresh failed (timeout, 10002 ms)', 'tokenRefresh.failed.timeout'],
        ['token-refresh failed (the page did not answer, 15000 ms)', 'tokenRefresh.failed.no answer']
    ]) {
        const report = watch.summarize([`${at(5)} ${line}`, ...generation(5)])
        assert.equal(report.counts.get(name), 1, line)
        assert.equal([...report.counts].filter(([name]) => name.startsWith('unparsed.')).length, 0)
        assert.deepEqual(watch.complaints(report), ["a page's token was not renewed 1 time(s)"], line)
    }
    // A line of a shape it does not know is said as such.
    for (const line of ['token-refresh something else', 'resident-wait for a while', 'page-load waited (a while)']) {
        assert.equal(watch.summarize([`${at(5)} ${line}`]).counts.get('unparsed.worker'), 1, line)
    }
})

test('the app’s own lines after a page was reloaded under its answers are counted as what they are (Qwen2API-nch)', () => {
    // What the application logged in the run without a network (NOTES Qwen2API-nch, "26.11, 09:45 UTC"): what the Bun runtime prints, dump included.
    const lines = [
        ...generation(1),
        appLine(1, 'WARN', 'REQUEST', '⚠️ 聊天请求传输错误 (尝试 1/2, code=ECONNRESET): signin-worker egress: browser_error (The resident page could not run the request.)'),
        appLine(1, 'WARN', 'REQUEST', '⚠️ 聊天请求传输错误 (尝试 1/2, code=ECONNRESET): signin-worker egress: browser_error (Signin worker rejected the request.)'),
        appLine(1, 'ERROR', 'CHAT', '❌ 非流式聊天处理错误'),
        '223 | // What qwen.ai did, or the road to it, as the page reports it.',
        'error: signin-worker egress: browser_error (The resident page could not run the request.)',
        appLine(1, 'ERROR', 'CHAT', '❌ 聊天处理错误'),
        `${at(1)} egress-stream ${COMPLETIONS} browser_error (1465 ms)`,
        `${at(1)} request POST /egress -> 500 1460ms`
    ]
    const report = watch.summarize(lines)
    assert.equal(report.counts.get('app.retried'), 2)
    assert.equal(report.counts.get('app.chatFailed'), 1)
    assert.equal(report.counts.get('app.wholeAnswerFailed'), 1)
    assert.equal(report.counts.get('app.unclassified.ERROR'), undefined)
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    assert.equal(report.unknown.size, 0)
    assert.deepEqual(watch.complaints(report), [
        '2 answer(s) failed while the application handled them: 1 with a stream, 1 without',
        'the worker answered 1 egress call(s) with HTTP 500',
        '1 stream(s) ended with an error'
    ])
})

// Since Qwen2API-j5f (2026-11-28): what the logs of 27.11 showed. The worker's clock is ISO, to the millisecond;
// the app's is the same moment without the zone (src/utils/logger.js#formatTimestamp). On production both
// containers take the host's time, which is UTC: the counter reads the app's lines as that.
const MOMENT = Date.parse('2026-11-24T10:20:18.321Z')
const workerAt = ms => new Date(ms).toISOString()
const said = (ms, level, module, message) =>
    `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} [${level}] [${module}] ${message}`
const noUnknown = report => {
    assert.equal(report.unknown.size, 0)
    assert.equal(report.counts.get('app.unclassified.ERROR'), undefined)
    assert.equal(report.counts.get('app.unclassified.WARN'), undefined)
    assert.equal([...report.counts].filter(([name]) => name.startsWith('unparsed.')).length, 0)
}

// The worker, of a reload: a navigation waited for the page's streams up to its limit — 20 s —, and went on.
const cut = ms => `${workerAt(ms)} resident-wait 1 still running (waited 20013 ms for the page's streams)`
// The pair one image request writes when a reload under its limit cut the generation (the client gets a 503):
// the main flow's line, and the OpenAI image endpoint's — as the logger prints them, emoji in front and the
// error on the lines after the first. As written on 27.11 (rollout-a).
const mediaPair = ms => [
    said(ms, 'ERROR', 'CHAT', '❌ 图片/视频主流程异常'),
    '  message: "signin-worker egress: browser_error (The resident page could not run the request.)",',
    '  code: "ECONNRESET",',
    said(ms, 'ERROR', 'CHAT', '❌ OpenAI 图片生成端点处理失败'),
    '  status: 503,'
]
// The app writes its line to the second; an offset is where the worker's line lies from that second.
const APP = Date.parse('2026-11-24T10:20:18.000Z')

test('a picture or a video a reload cut under its wait is named and not complained of; without such a wait it is said (Qwen2API-nch)', () => {
    const read = (offsets, media = mediaPair(APP)) => {
        const report = watch.summarize([...offsets.map(offset => cut(APP + offset)), ...media, ...generation(30)])
        return { report, ...watch.render(report) }
    }
    // Explained: the wait ran out under the generation — in the same second (as on 27.11: the worker at .321),
    // up to 30 s before the app's line (a slow reload), and up to a second after it (the app writes no fractions).
    for (const offset of [321, -30000, 1000]) {
        const { report, verdict, why, text } = read([offset])
        assert.equal(report.counts.get('app.mediaCutByReload'), 2, String(offset))
        assert.equal(report.counts.get('app.mediaFailed'), undefined, String(offset))
        noUnknown(report)
        assert.equal(verdict, 'OK', `${offset}: ${why.join('\n')}`)
        assert.match(text, /mediaCutByReload {2}2/)
    }
    // Not explained: no such wait, one just outside the window on either side — a millisecond before its
    // 30 s, a millisecond after its second —, and ones far outside.
    for (const [offsets, what] of [[[], 'no wait'], [[-30001], '30.001 s before'], [[1001], '1.001 s after'],
        [[-31000], '31 s before'], [[2000], '2 s after']]) {
        const { report, verdict, why } = read(offsets)
        assert.equal(report.counts.get('app.mediaFailed'), 2, what)
        assert.equal(report.counts.get('app.mediaCutByReload'), undefined, what)
        noUnknown(report)
        assert.equal(verdict, 'LOOK', what)
        assert.deepEqual(why, ['2 picture/video error line(s) in the app that no reload\'s wait for the page\'s streams explains: ' +
            'the reason is on the lines after'], what)
    }
    // A navigation that waited and had the streams end is no cut: the answer went on whole. Only a wait that
    // ran out explains a line, wherever in the window the ended one lies.
    for (const offset of [321, -30000, 1000]) {
        const ended = watch.summarize([
            `${workerAt(APP + offset)} resident-wait ended (waited 4312 ms for the page's streams)`, ...mediaPair(APP), ...generation(30)
        ])
        assert.equal(ended.counts.get('pageWait.ended'), 1, String(offset))
        assert.equal(ended.counts.get('app.mediaCutByReload'), undefined, String(offset))
        assert.equal(ended.counts.get('app.mediaFailed'), 2, String(offset))
        assert.equal(watch.render(ended).verdict, 'LOOK', String(offset))
    }
    // The app's log alone: the verdict it had when the tool did not know the lines — said by name now.
    const alone = watch.render(watch.summarize(mediaPair(APP)))
    assert.equal(alone.verdict, 'LOOK')
    assert.match(alone.text, /mediaFailed {2}2/)
    assert.doesNotMatch(alone.text, /does not know/)
    // Each line on its own — a route may write one of them alone: a first attempt that failed and was made
    // again leaves the request's line alone (src/controllers/chat.image.video.js) —, explained, and said when
    // nothing explains it: by the same complaint, counting it.
    for (const message of ['❌ 图片/视频请求失败', '❌ 图片/视频主流程异常', '❌ OpenAI 图片生成端点处理失败',
        '❌ OpenAI 图片编辑端点处理失败', '❌ OpenAI 视频生成端点处理失败', '❌ 图片视频资源处理错误']) {
        const explained = read([321], [said(APP, 'ERROR', 'CHAT', message)])
        assert.equal(explained.report.counts.get('app.mediaCutByReload'), 1, message)
        assert.equal(explained.verdict, 'OK', message)
        const unexplained = read([], [said(APP, 'ERROR', 'CHAT', message)])
        assert.equal(unexplained.report.counts.get('app.mediaFailed'), 1, message)
        assert.equal(unexplained.verdict, 'LOOK', message)
        assert.deepEqual(unexplained.why, ['1 picture/video error line(s) in the app that no reload\'s wait for the page\'s streams explains: ' +
            'the reason is on the lines after'], message)
    }
    // Judged by time, never by the order of the feed: the app's log may come first, or the two may be interleaved.
    assert.equal(watch.summarize([...mediaPair(APP), cut(APP + 321), ...generation(30)]).counts.get('app.mediaCutByReload'), 2)
    // A text answer the same reload cut is what it was: a failure the app handled, said as one. The wait is in
    // the feed — read as the navigation's that ran out —, and moves nothing: with it the reasons are those of the
    // same lines without it.
    const textAnswer = [said(APP, 'ERROR', 'CHAT', '❌ 聊天处理错误'), ...generation(30)]
    const cutText = watch.summarize([cut(APP), ...textAnswer])
    assert.equal(cutText.counts.get('pageWait.timedOut'), 1)
    assert.equal(cutText.counts.get('app.chatFailed'), 1)
    assert.equal(cutText.counts.get('app.mediaCutByReload'), undefined)
    assert.deepEqual(watch.complaints(cutText), watch.complaints(watch.summarize(textAnswer)))
    assert.deepEqual(watch.complaints(cutText), ['1 answer(s) failed while the application handled them: 1 with a stream, 0 without'])
    // What the tool keeps for this is its own: the report says counts.
    assert.doesNotMatch(read([321]).text, /cutWaits|mediaFailures/)
})

// What each route writes when a reload under its limit cuts the generation it asked for, as its handler wrote it
// on 28.11 with the stream dying after its first frame — as it did on 27.11: the main flow's line, then the line
// of the route that asked. Of a video, whose answer is read whole inside the request, the request's own line
// comes first; so it does of an image whose stream died before its first frame.
const CUT_ROUTES = [
    ['/v1/images/generations', ['❌ 图片/视频主流程异常', '❌ OpenAI 图片生成端点处理失败']],
    ['/v1/images/edits', ['❌ 图片/视频主流程异常', '❌ OpenAI 图片编辑端点处理失败']],
    ['/v1/videos', ['❌ 图片/视频请求失败', '❌ 图片/视频主流程异常', '❌ OpenAI 视频生成端点处理失败']],
    ['the image/video chat route', ['❌ 图片/视频请求失败', '❌ 图片/视频主流程异常', '❌ 图片视频资源处理错误']],
    ['/v1/images/generations, its stream dead before the first frame',
        ['❌ 图片/视频请求失败', '❌ 图片/视频主流程异常', '❌ OpenAI 图片生成端点处理失败']]
]

test('an edit, a video and the image/video chat route end a cut generation with a line of their own: the one media rule for all of them (Qwen2API-nch)', () => {
    for (const [route, lines] of CUT_ROUTES) {
        const written = lines.map(message => said(APP, 'ERROR', 'CHAT', message))
        const explained = watch.render(watch.summarize([cut(APP + 321), ...written, ...generation(30)]))
        assert.equal(explained.verdict, 'OK', `${route}: ${explained.why.join('\n')}`)
        assert.match(explained.text, new RegExp(`mediaCutByReload {2}${lines.length}\\b`), route)
        // Without such a wait every line of the request is a failure of its own, and the complaint counts them all.
        const unexplained = watch.render(watch.summarize([...written, ...generation(30)]))
        assert.equal(unexplained.verdict, 'LOOK', route)
        assert.match(unexplained.text, new RegExp(`mediaFailed {2}${lines.length}\\b`), route)
        assert.deepEqual(unexplained.why, [`${lines.length} picture/video error line(s) in the app that no reload's wait for the page's streams explains: ` +
            'the reason is on the lines after'], route)
        // The app's log alone reads the same: the lines are known, and named.
        assert.doesNotMatch(unexplained.text, /does not know/, route)
    }
})

test('the app’s time, which carries no zone, is read as UTC whatever zone the machine sits in', () => {
    // Both containers on production take the host's time, which is UTC. The worker's line is ISO with its zone;
    // the app's is the same moment written without one (src/utils/logger.js#formatTimestamp) — read as the
    // machine's own zone, it would move by hours against the worker's, and the pair would never be explained.
    const feed = [cut(MOMENT), ...mediaPair(APP)].join('\n')
    for (const zone of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
        const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'egress-log-watch.js')], {
            input: feed, encoding: 'utf8', env: { ...process.env, TZ: zone }
        })
        assert.equal(run.status, 0, `${zone}: ${run.stdout}${run.stderr}`)
        assert.match(run.stdout, /mediaCutByReload {2}2/, zone)
    }
})

// The app's start record as Bun prints it, with the data save mode among its lines (src/server.js): one that saves nothing, one that saves to a file.
const STARTUP_NONE = [...STARTUP.slice(0, -1), '  dataSaveMode: "none",', '}']
const STARTUP_FILE = [...STARTUP.slice(0, -1), '  dataSaveMode: "file",', '}']

test('a session the app could not save is counted and said — since the image with Qwen2API-jwh each costs a sign-in after a restart; the account goes nowhere (Qwen2API-2ae; Qwen2API-skb)', () => {
    // src/utils/v2-session-persistence.js: it costs a sign-in after a restart, not this request. Before the image with
    // Qwen2API-jwh (on production from 2026-11-28) the line was the price of an account added again, and no complaint;
    // since it an account added again keeps its session from its sign-in — in 104 minutes of that image, and in the
    // 5 h 18 min after it, the line did not come once. The counter takes no date from a log: it reads the line as the
    // defect it is now, in the logs of the older image too. The token an account's record was to follow and did not is
    // said by a line of its own, and is the same loss.
    const notSaved = [
        said(MOMENT, 'WARN', 'V2SESSION', '⚠️ v2 会话持久化失败 (kept@example.invalid)——重启后需重新登录'),
        said(MOMENT, 'WARN', 'V2SESSION', '⚠️ v2 会话持久化失败 (other@example.invalid)——重启后需重新登录'),
        said(MOMENT, 'WARN', 'V2SESSION', '⚠️ v2 会话 токен принят в памяти, но не сохранён (third@example.invalid)——после рестарта нужен повторный вход')
    ]
    const report = watch.summarize([...STARTUP, ...generation(1), ...notSaved])
    assert.equal(report.counts.get('app.sessionNotSaved'), 3)
    noUnknown(report)
    const { why, text } = watch.render(report)
    assert.deepEqual(why, ['3 session(s) the app could not save: each costs a sign-in after a restart'])
    assert.match(text, /sessionNotSaved {2}3/)
    assert.doesNotMatch(text, /example\.invalid/)
    // Where the app saves nothing the line is the mode's, not a defect's — as its start record says (src/utils/data-persistence.js:
    // with DATA_SAVE_MODE=none storage answers false to every session). Said where it saves, and where the record is not in the feed.
    const none = watch.summarize([...STARTUP_NONE, ...generation(1), ...notSaved])
    assert.equal(none.counts.get('app.sessionNotSaved'), 3)
    assert.deepEqual(watch.complaints(none), [])
    assert.equal(watch.render(none).verdict, 'OK')
    assert.equal(watch.complaints(watch.summarize([...STARTUP_FILE, ...notSaved])).length, 1)
    assert.equal(watch.complaints(watch.summarize(notSaved)).length, 1)
    // Where it is said: after what became of forgotten accounts' profiles, before the lines nobody knows.
    const withOthers = watch.summarize([
        notSaved[0],
        `${workerAt(MOMENT)} forget a mark could not be read: its profile stays as it is`,
        said(MOMENT, 'ERROR', 'CHAT', '❌ an error nobody classified')
    ])
    assert.deepEqual(watch.complaints(withOthers), [
        '1 mark(s) of a deletion put off could not be read',
        '1 session(s) the app could not save: each costs a sign-in after a restart',
        '1 error line(s) this tool does not know (listed below)'
    ])
})

test('a chat request that failed on every attempt is counted by what failed, and said — its client got an error', () => {
    // As the logger prints them (src/utils/request.js): of the bare line the message is on the line after — on the
    // console as it is, in the file log under the quotes the logger puts round a string.
    const failed = (message = '❌ 发送聊天请求失败') => said(MOMENT, 'ERROR', 'REQUEST', message)
    const report = watch.summarize([
        ...generation(1),
        failed(), 'Request failed with status code 502',
        failed(), 'Request failed with status code 503',
        failed(), '"Request failed with status code 502"',
        failed('❌ 发送聊天请求失败: 账户额度已耗尽'), 'Too Many Requests',
        failed('❌ 发送聊天请求失败: completions через signin-worker не прошёл (page_fault): signin-worker egress: page_fault'),
        // A message of another shape, and a form with a colon that says something else.
        failed(), 'socket hang up',
        failed('❌ 发送聊天请求失败: по другой причине')
    ])
    assert.equal(report.counts.get('app.chatRequestFailed'), 7)
    assert.equal(report.counts.get('app.chatRequestFailed.502'), 2)
    assert.equal(report.counts.get('app.chatRequestFailed.503'), 1)
    assert.equal(report.counts.get('app.chatRequestFailed.quota'), 1)
    assert.equal(report.counts.get('app.chatRequestFailed.worker.page_fault'), 1)
    assert.equal(report.counts.get('app.chatRequestFailed.other'), 2)
    // What the worker did not carry is the worker's refusal as well, as it always was counted.
    assert.equal(report.counts.get('app.workerRefused.completions.page_fault'), 1)
    noUnknown(report)
    // The messages stay "other" lines: nothing of the line counts moved.
    assert.equal(report.lines.other, 5)
    assert.equal(report.lines.app, 7)
    const { verdict, why, text } = watch.render(report)
    assert.equal(verdict, 'LOOK')
    // Said once: the one the worker did not carry is said by the worker's own reason, and counted above.
    assert.deepEqual(why, [
        'the worker could not serve 1 call(s)',
        '6 chat request(s) failed: 2 with status 502, 1 with status 503, 2 otherwise, 1 for a spent quota'
    ])
    assert.match(text, /chatRequestFailed {2}7/)
    assert.match(text, /chatRequestFailed\.502 {2}2/)
    // A feed that ends on the bare line, or one whose next line is a log line: no message came, it is "otherwise".
    for (const lines of [[failed()], [failed(), `${at(5)} resident-open ok (1/16 pages, front-end 0.3.50)`]]) {
        const bare = watch.summarize(lines)
        assert.equal(bare.counts.get('app.chatRequestFailed.other'), 1)
        assert.equal(bare.counts.get('app.chatRequestFailed'), 1)
        // And nothing is left waited for: a report fed again reads its next feed on its own.
        assert.equal(bare.chatRequestMessage, false)
    }
    // The first line of the next feed would have read as the message of the last line of the one before.
    const fed = watch.summarize([failed()])
    watch.summarize(['Request failed with status code 502', failed(), 'Request failed with status code 503'], fed)
    assert.equal(fed.counts.get('app.chatRequestFailed'), 2)
    assert.equal(fed.counts.get('app.chatRequestFailed.other'), 1)
    assert.equal(fed.counts.get('app.chatRequestFailed.502'), undefined)
    assert.equal(fed.counts.get('app.chatRequestFailed.503'), 1)
})

test('a model with no MODEL_MAP entry is counted once for all names, and is no complaint', () => {
    // src/utils/model-map.js: a client asked for a model the app does not know, and got the map's stand-in.
    const warned = (name, via) => said(MOMENT, 'WARN', 'MODEL', `⚠️ Model "${name}" has no MODEL_MAP entry, using "qwen3.8-max" (${via}))`)
    const report = watch.summarize([
        ...STARTUP,
        ...generation(1),
        warned('qwen3-vl-plus', 'MODEL_MAP "*" entry'),
        warned('qwen3.5-flash', 'MODEL_MAP "*" entry'),
        warned('qwen3.6-plus', 'MODEL_MAP "*" entry'),
        warned('a-model-nobody-knows', 'first upstream t2t model; add a MODEL_MAP entry to pin it')
    ])
    assert.equal(report.counts.get('app.modelMapFallback'), 4)
    noUnknown(report)
    // No name a client sent becomes a name of the report's: the listing would grow without end.
    assert.deepEqual([...report.counts.keys()].filter(name => /qwen|nobody|wildcard/.test(name)), [])
    const { verdict, why, text } = watch.render(report)
    assert.equal(verdict, 'OK', why.join('\n'))
    assert.match(text, /modelMapFallback {2}4/)
})

test('an answer that failed on the Anthropic route is said with the others, as its own count', () => {
    // src/controllers/anthropic.js: one handler for an answer with a stream and without.
    const failed = (...messages) => watch.render(watch.summarize([
        ...generation(1),
        ...messages.map(([module, message]) => said(MOMENT, 'ERROR', module, `❌ ${message}`))
    ]))
    // With none of them the reason is the line it was.
    assert.deepEqual(failed(['CHAT', '聊天处理错误'], ['CHAT', '非流式聊天处理错误']).why,
        ['2 answer(s) failed while the application handled them: 1 with a stream, 1 without'])
    assert.deepEqual(failed(['ANTHROPIC', 'Anthropic Messages 处理错误']).why,
        ['1 answer(s) failed while the application handled them: 0 with a stream, 0 without, 1 on the Anthropic route'])
    assert.deepEqual(failed(['CHAT', '聊天处理错误'], ['ANTHROPIC', 'Anthropic Messages 处理错误'], ['ANTHROPIC', 'Anthropic Messages 处理错误']).why,
        ['3 answer(s) failed while the application handled them: 1 with a stream, 0 without, 2 on the Anthropic route'])
    const report = watch.summarize([said(MOMENT, 'ERROR', 'ANTHROPIC', '❌ Anthropic Messages 处理错误')])
    assert.equal(report.counts.get('app.anthropicFailed'), 1)
    noUnknown(report)
    assert.match(failed(['ANTHROPIC', 'Anthropic Messages 处理错误']).text, /anthropicFailed {2}1/)
})

// Since Qwen2API-u50, read since Qwen2API-j5f: a request the app ended because its account was removed meanwhile.
// What the app prints of one, route by route, as its handlers wrote it on 28.11 with the account removed while its
// chats/new was out on the page: the WARN, then the chat that could not be made, then the handler's own line, then
// what the runtime prints of the error — the first three in one turn of the event loop, nothing between them.
// Of the Agent routes the chats/new that was out is a correcting round's: the first round the gate refused.
const REMOVED = '⚠️ The account was removed from the app while its request was out on it; the request ends here (gone@example.invalid)'
const NO_CHAT = '❌ Qwen chat creation failed: category=upstream_transport_error, status=503'
// What Bun prints after the handler's line: the error itself.
const CHAT_ERROR = [
    'ChatCreationError: Qwen chat creation transport failed',
    '    at removedRequest (/app/src/utils/browser-egress.js:149:12)',
    '    at async generateChatID (/app/src/utils/request.js:1002:45) {',
    '  code: "upstream_transport_error",',
    '}'
]
// ...and what it prints of the plain object the media controller throws for a chat that could not be made: the
// main flow logs nothing of its own then (src/controllers/chat.image.video.js), the endpoint's catch does.
const ENDPOINT_ERROR = [
    '{',
    '  status: 503,',
    '  error: "Qwen chat creation transport failed",',
    '  code: "upstream_transport_error",',
    '  chatCreation: true',
    '}'
]
// The handler's line by route, with the module the logger is given there, and what the runtime prints after it.
const HANDLER_LINES = [
    ['the OpenAI chat routes, with a stream and without', 'CHAT', '❌ 聊天处理错误', CHAT_ERROR],
    ['the Anthropic route, with a stream and without', 'ANTHROPIC', '❌ Anthropic Messages 处理错误', CHAT_ERROR],
    ['/v1/images/generations', 'CHAT', '❌ OpenAI 图片生成端点处理失败', ENDPOINT_ERROR],
    ['/v1/images/edits', 'CHAT', '❌ OpenAI 图片编辑端点处理失败', ENDPOINT_ERROR],
    ['/v1/videos', 'CHAT', '❌ OpenAI 视频生成端点处理失败', ENDPOINT_ERROR],
    // The image/video chat route (src/controllers/chat.image.video.js) and the two Agent routes (src/controllers/chat.js).
    ['the image/video chat route', 'CHAT', '❌ 图片视频资源处理错误', ENDPOINT_ERROR],
    ['the OpenAI Agent route, with a stream', 'AGENT', '❌ OpenAI Agent 回合处理失败', CHAT_ERROR],
    ['the OpenAI Agent route, without a stream', 'AGENT', '❌ OpenAI 非流式 Agent 回合处理失败', CHAT_ERROR]
]
// One such request as the app prints it, from its WARN on.
const removedRequest = ([, module, line, error]) => [
    said(MOMENT, 'WARN', 'CHAT', REMOVED),
    said(MOMENT, 'ERROR', 'CHAT', NO_CHAT),
    said(MOMENT, 'ERROR', module, line),
    ...error
]
// What no line of such a request is counted as: the request did not reach qwen.ai, and the account is gone.
const NOT_OF_ITS_OWN = ['app.chatFailed', 'app.wholeAnswerFailed', 'app.anthropicFailed', 'app.chatsNewRefused.upstream_transport_error',
    'app.mediaCutByReload', 'app.mediaFailed']

test('a request the app ended because its account was removed is counted as that — the lines it writes, by route — and is no complaint (Qwen2API-u50)', () => {
    for (const handler of HANDLER_LINES) {
        const route = handler[0]
        const report = watch.summarize([...generation(1), ...removedRequest(handler)])
        assert.equal(report.counts.get('app.removedAccount'), 1, route)
        assert.equal(report.counts.get('app.removedAccount.chatsNew'), 1, route)
        assert.equal(report.counts.get('app.removedAccount.answerFailed'), 1, route)
        // Not as a refusal of chats/new, not as an answer that failed, not as a picture that failed...
        for (const name of NOT_OF_ITS_OWN) assert.equal(report.counts.get(name), undefined, `${route}: ${name}`)
        // ...and not as an error nobody knows: a line of a route this tool does not read is not listed either.
        noUnknown(report)
        // Only what the runtime printed of the error is "other".
        assert.equal(report.lines.other, handler[3].length, route)
        const { verdict, why, text } = watch.render(report)
        assert.deepEqual(why, [], route)
        assert.equal(verdict, 'OK', route)
        assert.match(text, /removedAccount\.answerFailed {2}1/)
        assert.doesNotMatch(text, /gone@example\.invalid|was removed/, route)
    }

    // Without the WARN before them the same lines are what they always were.
    const alone = handler => watch.render(watch.summarize([
        said(MOMENT, 'ERROR', 'CHAT', NO_CHAT),
        said(MOMENT, 'ERROR', handler[1], handler[2]),
        ...handler[3]
    ]))
    const FAILED = '1 answer(s) failed while the application handled them'
    const PICTURE = '1 picture/video error line(s) in the app that no reload\'s wait for the page\'s streams explains: the reason is on the lines after'
    const UNKNOWN = '1 error line(s) this tool does not know (listed below)'
    const REFUSED = 'chats/new failed otherwise: upstream_transport_error 1'
    assert.deepEqual(alone(HANDLER_LINES[0]).why, [REFUSED, `${FAILED}: 1 with a stream, 0 without`])
    assert.deepEqual(alone(HANDLER_LINES[1]).why, [REFUSED, `${FAILED}: 0 with a stream, 0 without, 1 on the Anthropic route`])
    // The three media endpoints' lines, and the image/video chat route's, are the picture or video that failed
    // (the media rule, above); the Agent routes' lines are no shape this tool knows.
    for (const handler of HANDLER_LINES.slice(2, 6)) assert.deepEqual(alone(handler).why, [REFUSED, PICTURE], handler[0])
    for (const handler of HANDLER_LINES.slice(6)) assert.deepEqual(alone(handler).why, [REFUSED, UNKNOWN], handler[0])
    assert.equal(alone(HANDLER_LINES[7]).verdict, 'LOOK')
})

test('the echo of a removed account’s request is counted, not chained — a WARN, its chats/new line, its handler’s line — each within two seconds of the one before, and no other line of the app’s between', () => {
    const counts = lines => watch.summarize(lines).counts
    const WARN = () => said(MOMENT, 'WARN', 'CHAT', REMOVED)
    const NO_CHAT_LINE = () => said(MOMENT, 'ERROR', 'CHAT', NO_CHAT)
    const CHAT = () => said(MOMENT, 'ERROR', 'CHAT', '❌ 聊天处理错误')
    const ECHO = () => [NO_CHAT_LINE(), CHAT()]

    // After the echo an unrelated failure is another request's, and is said as always. (While the request was
    // held open for ten seconds, the next line of a handler was taken for its echo.) With what the runtime
    // printed of the error between the two, and without it — a feed of the app's WARN and ERROR lines alone.
    for (const printed of [CHAT_ERROR, []]) {
        const hole = watch.summarize([...generation(1), WARN(), ...ECHO(), ...printed, said(MOMENT + 500, 'ERROR', 'CHAT', '❌ 聊天处理错误')])
        assert.equal(hole.counts.get('app.removedAccount.answerFailed'), 1)
        assert.equal(hole.counts.get('app.chatFailed'), 1)
        assert.deepEqual(watch.complaints(hole), ['1 answer(s) failed while the application handled them: 1 with a stream, 0 without'])
    }
    // Nor is another request's chats/new that failed the same way right after: a refusal of its own, said as one.
    const after = watch.summarize([...generation(1), WARN(), ...ECHO(),
        said(MOMENT + 500, 'ERROR', 'CHAT', NO_CHAT), said(MOMENT + 500, 'ERROR', 'CHAT', '❌ 聊天处理错误')])
    assert.equal(after.counts.get('app.removedAccount.chatsNew'), 1)
    assert.equal(after.counts.get('app.removedAccount.answerFailed'), 1)
    assert.equal(after.counts.get('app.chatsNewRefused.upstream_transport_error'), 1)
    assert.equal(after.counts.get('app.chatFailed'), 1)
    assert.deepEqual(watch.complaints(after), [
        'chats/new failed otherwise: upstream_transport_error 1',
        '1 answer(s) failed while the application handled them: 1 with a stream, 0 without'
    ])

    // The bound in time stands where lines of neither side's might come between: the next line of the run must
    // come within two seconds of the last — the lines of one request share a second, except across a boundary.
    for (const [later, taken] of [[1000, true], [2000, true], [3000, false]]) {
        const late = counts([WARN(), said(MOMENT + later, 'ERROR', 'CHAT', NO_CHAT), said(MOMENT + later + 500, 'ERROR', 'CHAT', '❌ 聊天处理错误')])
        assert.equal(late.get('app.removedAccount.chatsNew'), taken ? 1 : undefined, String(later))
        assert.equal(late.get('app.removedAccount.answerFailed'), taken ? 1 : undefined, String(later))
        assert.equal(late.get('app.chatsNewRefused.upstream_transport_error'), taken ? undefined : 1, String(later))
        assert.equal(late.get('app.chatFailed'), taken ? undefined : 1, String(later))
    }
    // ...and between the lines of the echo.
    for (const [later, taken] of [[1000, true], [3000, false]]) {
        const late = counts([WARN(), NO_CHAT_LINE(), said(MOMENT + later, 'ERROR', 'CHAT', '❌ 聊天处理错误')])
        assert.equal(late.get('app.removedAccount.chatsNew'), 1, String(later))
        assert.equal(late.get('app.removedAccount.answerFailed'), taken ? 1 : undefined, String(later))
        assert.equal(late.get('app.chatFailed'), taken ? undefined : 1, String(later))
    }
    // The clock of the bound is the last line of the run's, not the WARN's: a handler's line two seconds after
    // the chat's is within it, three seconds after the WARN though that is.
    const moved = counts([WARN(), said(MOMENT + 1000, 'ERROR', 'CHAT', NO_CHAT), said(MOMENT + 3000, 'ERROR', 'CHAT', '❌ 聊天处理错误')])
    assert.equal(moved.get('app.removedAccount.chatsNew'), 1)
    assert.equal(moved.get('app.removedAccount.answerFailed'), 1)
    assert.equal(moved.get('app.chatFailed'), undefined)
    // A second WARN keeps the same clock: one too late opens a run of its own, and the first is over.
    const lateWarn = counts([WARN(), said(MOMENT + 3000, 'WARN', 'CHAT', REMOVED), NO_CHAT_LINE(), CHAT()])
    assert.equal(lateWarn.get('app.removedAccount'), 2)
    assert.equal(lateWarn.get('app.removedAccount.chatsNew'), 1)
    assert.equal(lateWarn.get('app.removedAccount.answerFailed'), 1)
    assert.equal(lateWarn.get('app.chatsNewRefused.upstream_transport_error'), undefined)

    // Blank lines, lines of neither side's log — what the runtime printed of an error, the start-up record —,
    // and the worker's do not close it: in one feed of both logs a line of the app's stdout may land between
    // its lines on stderr.
    const kept = counts([
        WARN(), '', '   ', '{', '  chatCreationTransport: "browser",',
        `${at(1)} request POST /forget -> 200 115ms`, '', `${at(1)} resident-close forgotten (0 pages)`,
        NO_CHAT_LINE(),
        'ChatCreationError: Qwen chat creation transport failed', `${at(1)} egress-stream ${COMPLETIONS} end (5200 ms)`, '',
        said(MOMENT, 'ERROR', 'ANTHROPIC', '❌ Anthropic Messages 处理错误')
    ])
    assert.equal(kept.get('app.removedAccount.chatsNew'), 1)
    assert.equal(kept.get('app.removedAccount.answerFailed'), 1)
    assert.equal(kept.get('app.anthropicFailed'), undefined)

    // Any other line of the app's between closes the run, wherever it comes — before the chat's line, or between
    // it and the handler's, where any ERROR would have been taken: what follows is read as it always was.
    for (const between of [
        said(MOMENT, 'INFO', 'ACCOUNT', '📝 something the app says in between'),
        said(MOMENT, 'WARN', 'V2SESSION', '⚠️ v2 会话失效 (gone@example.invalid, 原因: 401)——触发 signin-worker 续期')
    ]) {
        const cutEarly = counts([WARN(), between, ...ECHO()])
        assert.equal(cutEarly.get('app.removedAccount.chatsNew'), undefined)
        assert.equal(cutEarly.get('app.chatsNewRefused.upstream_transport_error'), 1)
        assert.equal(cutEarly.get('app.chatFailed'), 1)
        const cutLate = counts([WARN(), NO_CHAT_LINE(), between, CHAT()])
        assert.equal(cutLate.get('app.removedAccount.chatsNew'), 1)
        for (const cut of [cutEarly, cutLate]) assert.equal(cut.get('app.removedAccount.answerFailed'), undefined)
    }
    // So does an ERROR that fits neither: at most two ERROR lines a request — a handler's where the chat's was
    // due is another's...
    const early = counts([WARN(), CHAT(), NO_CHAT_LINE(), CHAT()])
    assert.equal(early.get('app.removedAccount.chatsNew'), undefined)
    assert.equal(early.get('app.removedAccount.answerFailed'), undefined)
    assert.equal(early.get('app.chatFailed'), 2)
    assert.equal(early.get('app.chatsNewRefused.upstream_transport_error'), 1)
    // ...and a chats/new line of another category: the error a removed account's request throws is the transport one.
    const other = counts([WARN(), said(MOMENT, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=401'), NO_CHAT_LINE(), CHAT()])
    assert.equal(other.get('app.chatsNewRefused.upstream_session_unauthorized'), 1)
    assert.equal(other.get('app.chatsNewRefused.upstream_transport_error'), 1)
    assert.equal(other.get('app.removedAccount.chatsNew'), undefined)
    assert.equal(other.get('app.removedAccount.answerFailed'), undefined)
    assert.equal(other.get('app.chatFailed'), 1)

    // The handler's line is any ERROR line the app writes where it is due, whatever its message: one this tool
    // does not know is not listed as unknown, and one it does know is not counted as it would be elsewhere.
    for (const [third, elsewhere] of [
        ['❌ 非流式聊天处理错误', 'app.wholeAnswerFailed'],
        ['❌ a line of a route this tool does not read', 'app.unclassified.ERROR'],
        ['❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=401', 'app.chatsNewRefused.upstream_session_unauthorized'],
        // A second chats/new line where the handler's was due is the handler's in its turn.
        [NO_CHAT, 'app.chatsNewRefused.upstream_transport_error']
    ]) {
        const taken = watch.summarize([WARN(), NO_CHAT_LINE(), said(MOMENT, 'ERROR', 'SOMETHING', third)])
        assert.equal(taken.counts.get('app.removedAccount.chatsNew'), 1, third)
        assert.equal(taken.counts.get('app.removedAccount.answerFailed'), 1, third)
        for (const name of [...NOT_OF_ITS_OWN, elsewhere]) assert.equal(taken.counts.get(name), undefined, `${third}: ${name}`)
        assert.equal(taken.unknown.size, 0, third)
    }
    // A media line so taken is neither a cut by a reload nor a failed picture, a wait lying by or not.
    const media = watch.summarize([cut(MOMENT), ...removedRequest(HANDLER_LINES[2]), ...removedRequest(HANDLER_LINES[3])])
    noUnknown(media)
    assert.equal(media.counts.get('app.mediaCutByReload'), undefined)
    assert.equal(media.counts.get('app.mediaFailed'), undefined)
    assert.equal(media.counts.get('app.removedAccount.answerFailed'), 2)

    // The WARN as the last line of a feed, or the feed cut between the lines: nothing is taken for the echo,
    // nothing is thrown, and what was read stands.
    const last = watch.summarize([...generation(1), WARN()])
    assert.equal(last.counts.get('app.removedAccount'), 1)
    assert.equal(last.counts.get('app.removedAccount.chatsNew'), undefined)
    assert.equal(last.counts.get('app.removedAccount.answerFailed'), undefined)
    assert.deepEqual(watch.render(last).why, [])
    const short = watch.summarize([WARN(), NO_CHAT_LINE()])
    assert.equal(short.counts.get('app.removedAccount.chatsNew'), 1)
    assert.equal(short.counts.get('app.removedAccount.answerFailed'), undefined)
    assert.deepEqual(watch.render(short).why, [])
})

test('two requests of a removed account that continue in one turn of the event loop are each read whole — a count of what is due, not one chain (Qwen2API-u50)', () => {
    const WARN = () => said(MOMENT, 'WARN', 'CHAT', REMOVED)
    const NO_CHAT_LINE = () => said(MOMENT, 'ERROR', 'CHAT', NO_CHAT)
    const CHAT = () => said(MOMENT, 'ERROR', 'CHAT', '❌ 聊天处理错误')
    // Two requests of the account that waited on one renewal continue in one microtask drain, and write their
    // lines as the handlers wrote them on 28.11: WARN, WARN, chats/new, chats/new, handler, handler. Read as one
    // chain, the second chats/new line was taken for a handler's, and both handlers' lines were left as two
    // answers that failed — a LOOK out of nothing. Three requests the same.
    for (const requests of [2, 3]) {
        const report = watch.summarize([
            ...generation(1),
            ...Array.from({ length: requests }, WARN),
            ...Array.from({ length: requests }, NO_CHAT_LINE),
            ...Array.from({ length: requests }, CHAT)
        ])
        assert.equal(report.counts.get('app.removedAccount'), requests)
        assert.equal(report.counts.get('app.removedAccount.chatsNew'), requests)
        assert.equal(report.counts.get('app.removedAccount.answerFailed'), requests)
        for (const name of NOT_OF_ITS_OWN) assert.equal(report.counts.get(name), undefined, name)
        noUnknown(report)
        const { verdict, why, text } = watch.render(report)
        assert.deepEqual(why, [], String(requests))
        assert.equal(verdict, 'OK', String(requests))
        assert.match(text, new RegExp(`removedAccount\\.answerFailed {2}${requests}\\b`))
    }
    // In another order too: a WARN while a run is open adds a request to it.
    const woven = watch.summarize([WARN(), NO_CHAT_LINE(), WARN(), NO_CHAT_LINE(), CHAT(), CHAT()]).counts
    assert.equal(woven.get('app.removedAccount'), 2)
    assert.equal(woven.get('app.removedAccount.chatsNew'), 2)
    assert.equal(woven.get('app.removedAccount.answerFailed'), 2)
    assert.equal(woven.get('app.chatFailed'), undefined)
})

test('a feed of nothing but WARN lines the tool has learned is judged as it was before it knew them', () => {
    // Before Qwen2API-j5f these were `app.unclassified.WARN` — itself a count under `app.`: the feed said OK,
    // never NOTHING TO JUDGE (checked against the tool of main 6497438). A line learned moves to a name of its
    // own and moves no verdict; the two lines of the echo stay in, they stand for ERROR lines that were counted.
    // Not every line learned is silent: a session that was not saved is complained of since Qwen2API-skb.
    const learned = watch.summarize([
        said(MOMENT, 'WARN', 'MODEL', '⚠️ Model "qwen3-vl-plus" has no MODEL_MAP entry, using "qwen3.8-max" (MODEL_MAP "*" entry)'),
        said(MOMENT, 'WARN', 'UPSTREAM_NORMALIZER', '⚠️ Dropped upstream role:function delta with phase "code_interpreter" and name "code_interpreter"'),
        said(MOMENT, 'WARN', 'CHAT', REMOVED)
    ])
    assert.equal(watch.render(learned).verdict, 'OK')
    assert.equal(watch.render(watch.summarize([said(MOMENT, 'WARN', 'ACCOUNT', '⚠️ a warning nobody classified')])).verdict, 'OK')
    // With the echo lines it is what the request made of them: a feed judged, and no complaint.
    assert.equal(watch.render(watch.summarize(removedRequest(HANDLER_LINES[0]))).verdict, 'OK')
})

test('the worker’s 504s are told apart by how long the call waited, against the limits the app gives its calls: half a minute, five minutes and ten (Qwen2API-jk9, Qwen2API-2ba)', () => {
    // `request POST /egress -> 504 <N>ms`: the line does not say which call it was; the time it took stands
    // against the limits the app gives its calls (src/utils/browser-egress.js, src/controllers/chat.image.video.js):
    // chats/new and the JSON calls half a minute, a picture or video generation five minutes, completions ten.
    // A slow page opening adds to any of them.
    const gaveUp = (duration, route = 'egress') => `${at(5)} request POST /${route} -> 504 ${duration}ms`
    const read = (durations, other = []) => {
        const report = watch.summarize([...other, ...durations.map(duration => gaveUp(duration))])
        return { report, ...watch.render(report) }
    }
    const kind = (report, name) => report.counts.get(`workerHttp.egress.504.${name}`)
    const UNDER = "in under five minutes (a call that did not return from the page in time — chats/new's limit is 30 s; Qwen2API-jk9)"
    const FIVE = 'after five minutes or more (a picture or video generation that did not finish in its limit of five)'
    const TEN = 'after ten minutes or more (completions gave no head — Qwen2API-2ba)'
    // As the worker logged them on 27.11: two in the first hour at about 30 s (the call did not return from the
    // page; the client got a 503), one in the rollout window at about ten minutes (completions gave no head).
    const short = read([30014, 30015])
    assert.equal(short.report.counts.get('workerHttp.egress.504'), 2)
    assert.equal(kind(short.report, 'noAnswer'), 2)
    assert.equal(kind(short.report, 'generation'), undefined)
    assert.equal(kind(short.report, 'noHead'), undefined)
    assert.deepEqual(short.why, [`the worker answered 2 egress call(s) with HTTP 504: 2 ${UNDER}`])
    const long = read([600016])
    assert.equal(long.report.counts.get('workerHttp.egress.504'), 1)
    assert.equal(kind(long.report, 'noHead'), 1)
    assert.deepEqual(long.why, [`the worker answered 1 egress call(s) with HTTP 504: 1 ${TEN}`])
    // A generation that did not finish in its five minutes.
    const generation = read([300016])
    assert.equal(generation.report.counts.get('workerHttp.egress.504'), 1)
    assert.equal(kind(generation.report, 'generation'), 1)
    assert.deepEqual(generation.why, [`the worker answered 1 egress call(s) with HTTP 504: 1 ${FIVE}`])
    // The lines between the kinds are the limits themselves: five minutes, and ten. One below each stays with
    // the kind before; the limit itself belongs to the kind after.
    for (const [duration, name] of [[155014, 'noAnswer'], [299999, 'noAnswer'], [300000, 'generation'], [599999, 'generation'], [600000, 'noHead']]) {
        const { report } = read([duration])
        assert.deepEqual(['noAnswer', 'generation', 'noHead'].filter(each => kind(report, each) === 1), [name], String(duration))
    }
    // All three kinds, each with its number, said in the order of the limits.
    const all = read([30014, 300016, 600016])
    assert.equal(all.report.counts.get('workerHttp.egress.504'), 3)
    assert.deepEqual(all.why, [`the worker answered 3 egress call(s) with HTTP 504: 1 ${UNDER}, 1 ${FIVE}, 1 ${TEN}`])
    assert.match(all.text, /egress\.504 {2}3/)
    assert.match(all.text, /egress\.504\.generation {2}1/)
    // Another status beside them keeps its wording, the kinds said after it.
    assert.deepEqual(read([30014], [`${at(5)} request POST /egress -> 500 12ms`]).why,
        [`the worker answered 2 egress call(s) with HTTP 500 and 504: 1 ${UNDER}`])
    // A 504 of another route of the worker's gets no kind: the limits are the egress calls'.
    const other = watch.summarize([gaveUp(600000, 'renew'), gaveUp(30014, 'session')])
    assert.equal(other.counts.get('workerHttp.renew.504'), 1)
    assert.equal(other.counts.get('workerHttp.session.504'), 1)
    assert.equal(other.counts.get('workerHttp.egress.504'), undefined)
    assert.deepEqual([...other.counts.keys()].filter(name => name.startsWith('workerHttp.egress.504.')), [])
    assert.deepEqual(watch.complaints(other), [])
    // A line that says no time is counted as it was, without the kinds.
    const timeless = watch.summarize([`${at(5)} request POST /egress -> 504 after a while`])
    assert.equal(timeless.counts.get('workerHttp.egress.504'), 1)
    assert.equal(kind(timeless, 'noAnswer'), undefined)
    assert.deepEqual(watch.complaints(timeless), ['the worker answered 1 egress call(s) with HTTP 504'])
})

test('what the worker forgot is counted by what became of the profile — never by the line’s text — and a profile that stayed or a mark that could not be read is said (Qwen2API-2l0, Qwen2API-t8s)', () => {
    // The worker's lines as signin-worker/server.js prints them: the answer of /forget, a removal that failed, a
    // deletion after a pause, and what the start of the worker made of the marks left in the profiles.
    const lines = [
        `${at(1)} forget session, page, profile deleted (2 sessions)`,
        `${at(1)} request POST /forget -> 200 115ms`,
        `${at(2)} forget no session, no page, profile deleted (2 sessions)`,
        `${at(3)} forget session, page, profile kept (1 sessions)`,
        `${at(4)} forget session, page, profile absent (0 sessions)`,
        `${at(5)} forget profile not removed (EBUSY)`,
        `${at(5)} forget session, page, profile left (1 sessions)`,
        // With a pause: the profile goes when it is over.
        `${at(6)} forget session, page, profile deferred (1 sessions)`,
        `${at(8)} forget profile deleted after the pause (1 sessions)`,
        `${at(9)} forget session, page, profile deferred (1 sessions)`,
        `${at(11)} forget profile not removed after the pause (error)`,
        `${at(11)} forget profile left after the pause (1 sessions)`,
        // A sign-in or a renewal of the account outlived /forget's patience: it may leave a session behind.
        `${at(12)} forget session, page, profile kept, a renewal still running (1 sessions)`,
        `${at(13)} forget session, page, profile deferred, a login still running (1 sessions)`,
        // The start of the worker.
        `${at(0)} forget a mark that names no profile of its own was left alone`,
        `${at(0)} forget a mark could not be read: its profile stays as it is`
    ]
    const report = watch.summarize(lines)
    assert.deepEqual(Object.fromEntries([...report.counts].filter(([name]) => name.startsWith('forget.'))), {
        'forget.deleted': 2, 'forget.kept': 2, 'forget.absent': 1, 'forget.left': 1, 'forget.deferred': 3,
        'forget.notRemoved': 1, 'forget.afterThePause.deleted': 1, 'forget.afterThePause.notRemoved': 1,
        'forget.afterThePause.left': 1, 'forget.pending': 2, 'forget.mark.leftAlone': 1, 'forget.mark.unreadable': 1
    })
    // Lines of the worker now — fifteen of /forget and the call's own —, and no longer "other".
    assert.equal(report.lines.worker, 16)
    assert.equal(report.lines.other, 0)
    assert.equal(report.counts.get('workerHttp.forget.200'), 1)
    const { verdict, why, text } = watch.render(report)
    // Nothing in them is about what qwen.ai did — and two things are not the norm, said so: a profile that stayed
    // on the disk, and a mark that could not be read. Every count by its name, as the listing under "accounts
    // forgotten" shows it.
    assert.equal(verdict, 'LOOK')
    assert.deepEqual(why, [
        '2 forgotten account(s): the browser profile could not be removed (left 1, not removed 1, left after the pause 1, not removed after the pause 1)',
        '1 mark(s) of a deletion put off could not be read'
    ])
    assert.match(text, /accounts forgotten: what became of their browser profiles\n {4}absent {2}1\n {4}afterThePause\.deleted {2}1/)
    assert.match(text, / {4}deferred {2}3\n {4}deleted {2}2\n {4}kept {2}2\n/)
    // The report says counts, never what a line said.
    assert.doesNotMatch(text, /\d+ sessions\)|still running|EBUSY|profile (deleted|left|kept|absent|deferred|not removed) /)
    // Each said by itself, by its names; and a feed cut between the two lines of a failed removal says it too.
    const complaintsOf = said => watch.complaints(watch.summarize(said.map(line => `${at(5)} ${line}`)))
    assert.deepEqual(complaintsOf(['forget profile not removed (EBUSY)', 'forget session, page, profile left (1 sessions)']),
        ['1 forgotten account(s): the browser profile could not be removed (left 1, not removed 1)'])
    assert.deepEqual(complaintsOf(['forget profile not removed after the pause (EPERM)']),
        ['1 forgotten account(s): the browser profile could not be removed (not removed after the pause 1)'])
    assert.deepEqual(complaintsOf(['forget a mark could not be read: its profile stays as it is']),
        ['1 mark(s) of a deletion put off could not be read'])
    // The lines that are the norm keep the verdict they had as "other" lines: nothing to judge — a mark that
    // names no profile of its own is left alone on purpose.
    const norm = watch.summarize(lines.filter(line => !/profile not removed|profile left|could not be read/.test(line)))
    assert.equal(norm.counts.get('forget.mark.leftAlone'), 1)
    assert.deepEqual(watch.complaints(norm), [])
    assert.equal(watch.render(norm).verdict, 'NOTHING TO JUDGE')
    // A shape it does not know is said as such.
    for (const line of ['forget something else entirely', 'forget profile exploded after the pause (1 sessions)', 'forget session, page, profile gone (1 sessions)']) {
        const unknown = watch.summarize([`${at(5)} ${line}`])
        assert.equal(unknown.counts.get('unparsed.worker'), 1, line)
        assert.deepEqual(watch.complaints(unknown), ['1 line(s) of a shape this tool does not know'], line)
    }
})

test('the app’s word that a forgotten account’s profile goes after a pause is counted, and is nothing to judge (Qwen2API-t8s)', () => {
    // src/utils/account.js, FORGET_PROFILE_NOTE: of the three notes only the pause is the counter's.
    const forgot = note => said(MOMENT, 'INFO', 'ACCOUNT', `📝 signin-worker 已忘掉账户 gone@example.invalid（会话已清除，页面已关闭${note}）`)
    const report = watch.summarize([
        forgot('，浏览器配置稍后删除'), forgot('，浏览器配置稍后删除'),
        forgot('，浏览器配置已删除'), forgot('，浏览器配置没能删除'), forgot('')
    ])
    assert.equal(report.counts.get('app.forgetProfileDeferred'), 2)
    assert.equal(report.lines.app, 5)
    noUnknown(report)
    const { verdict, text } = watch.render(report)
    assert.equal(verdict, 'NOTHING TO JUDGE')
    assert.match(text, /forgetProfileDeferred {2}2/)
    assert.doesNotMatch(text, /example\.invalid|浏览器配置/)
})

test('a 503 on the head of a stream is named and said as a 502 is', () => {
    // `egress-stream … -> <status>`: what qwen.ai answered the call of completions, on the worker's line.
    for (const status of [502, 503]) {
        const report = watch.summarize([
            `${at(5)} egress-stream ${COMPLETIONS} -> ${status} (172147 ms, 3/20 pages)`,
            `${at(5)} egress-stream ${COMPLETIONS} end (172200 ms)`
        ])
        assert.equal(report.counts.get(`stream.head.${status}`), 1)
        assert.equal(report.counts.get('stream.head.200'), undefined)
        assert.equal(watch.render(report).verdict, 'LOOK')
        assert.deepEqual(watch.complaints(report), [`stream.head.${status}: 1`])
    }
})

// Since Qwen2API-qic (2026-11-28): a refusal qwen.ai put in the body of a 2xx that streamed. The
// worker says it on the line that ends the stream — its end, or the error it ended with. Before,
// the stream read as accepted: `stream.head.200` off its head line, `stream.ended` off its end.
// Seen live once, on 2026-11-24 — a stream the page made as an XMLHttpRequest, answered with the
// punish envelope under 200 (docs/browser-egress-design.md); chats/new was refused so on
// 2026-11-26 (Qwen2API-0c6, above).

test('a refusal qwen.ai put in the body of a 2xx that streamed is counted as the refusal it is, beside the 200 of its head, and said — not as a stream that ended well (Qwen2API-qic)', () => {
    // The worker's lines, as signin-worker/server.js prints them: the head, then what the stream came to.
    const stream = (minute, ending) => [
        `${at(minute)} egress-stream ${COMPLETIONS} -> 200 (900 ms, 1/16 pages)`,
        `${at(minute)} egress-stream ${COMPLETIONS} ${ending}`
    ]
    const report = watch.summarize([
        ...generation(1, { first: true }),
        ...stream(11, 'end (120 ms) — code unauthorized'),
        ...stream(11, 'end (121 ms) — code FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x'),
        // A refusal that names no code is a refusal all the same.
        ...stream(12, 'end (120 ms) — refused, no code'),
        // The same said of a stream that ended with an error: beside its error, not instead of it.
        ...stream(13, 'egress_failed (1000 ms) — code unauthorized')
    ])
    // The head line said 200 of each of them; the line that ended the stream says what the answer was.
    assert.equal(report.counts.get('stream.head.200'), 5)
    assert.equal(report.counts.get('stream.ended'), 1)
    assert.equal(report.counts.get('stream.refused.unauthorized'), 2)
    assert.equal(report.counts.get('stream.refused.FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x'), 1)
    assert.equal(report.counts.get('stream.refused.no_code'), 1)
    assert.equal(report.counts.get('stream.failed.egress_failed'), 1)
    assert.equal(report.lines.worker, 14)
    assert.equal([...report.counts].filter(([name]) => name.startsWith('unparsed.')).length, 0)
    const { verdict, why, text } = watch.render(report)
    assert.equal(verdict, 'LOOK')
    assert.deepEqual(why, [
        'qwen.ai refused 4 stream(s) in the body of a 2xx: unauthorized 2, FAIL_SYS_USER_VALIDATE | RGV587_ERROR::SM::x 1, no_code 1',
        '1 stream(s) ended with an error'
    ])
    // The report says names and counts, and nothing more of a line.
    assert.match(text, /completions streams\n {4}ended {2}1\n {4}failed\.egress_failed {2}1\n {4}head\.200 {2}5\n/)
    assert.match(text, / {4}refused\.FAIL_SYS_USER_VALIDATE \| RGV587_ERROR::SM::x {2}1\n {4}refused\.no_code {2}1\n {4}refused\.unauthorized {2}2\n/)
    assert.doesNotMatch(text, /900 ms|120 ms|121 ms|1000 ms|refused, no code|chat\/completions/)
    // A refused stream is something to judge the egress by, as a refused call is.
    assert.equal(watch.render(watch.summarize(stream(5, 'end (120 ms) — code unauthorized'))).verdict, 'LOOK')
})

test('a stream qwen.ai refused in the body is no accepted one: the 401s are counted against the answers that were not refused (Qwen2API-qic)', () => {
    const stream = (minute, status, ending) => [
        `${at(minute)} egress-stream ${COMPLETIONS} -> ${status} (900 ms, 1/16 pages)`,
        `${at(minute)} egress-stream ${COMPLETIONS} ${ending}`
    ]
    // One answer that was a refusal in the body of a 200, and one refusal of the session: nothing accepted.
    const refused = watch.render(watch.summarize([
        ...stream(5, 200, 'end (120 ms) — code unauthorized'),
        ...stream(6, 401, 'end (20 ms)')
    ]))
    assert.deepEqual(refused.why, [
        'qwen.ai refused 1 stream(s) in the body of a 2xx: unauthorized 1',
        'streams refused as 401 more often than accepted: 1 refused, 0 accepted'
    ])
    // The same on a stream that ended with an error.
    assert.ok(watch.complaints(watch.summarize([
        ...stream(5, 200, 'egress_failed (1000 ms) — code unauthorized'),
        ...stream(6, 401, 'end (20 ms)')
    ])).includes('streams refused as 401 more often than accepted: 1 refused, 0 accepted'))
    // An end the line does not call a refusal is an accepted answer, as it always was: one against one is no pattern.
    assert.deepEqual(watch.complaints(watch.summarize([
        ...stream(5, 200, 'end (120 ms)'),
        ...stream(6, 401, 'end (20 ms)')
    ])), [])
})

test('a refusal’s code is read whole on the line that ends a stream — a bracket in it, or the words of a note — because the time in brackets is the line’s own (Qwen2API-qic)', () => {
    // refusalCode (signin-worker/lib/egress-fetch.js) passes the answer's `error`, `error.code` and `ret` lines
    // through as they are: a code may end with a bracket, or carry the words of a note. The line's own
    // brackets hold its time, `(N ms)`, and nothing else.
    const read = ending => watch.summarize([
        `${at(5)} egress-stream ${COMPLETIONS} -> 200 (900 ms, 1/16 pages)`,
        `${at(5)} egress-stream ${COMPLETIONS} ${ending}`
    ]).counts
    const refusals = counts => [...counts].filter(([name]) => name.startsWith('stream.refused.'))
    for (const ending of ['end (120 ms) — code invalid token (retry)', 'egress_failed (1000 ms) — code invalid token (retry)']) {
        const counts = read(ending)
        assert.deepEqual(refusals(counts), [['stream.refused.invalid token (retry)', 1]], ending)
        assert.equal([...counts].filter(([name]) => name.startsWith('unparsed.')).length, 0, ending)
    }
    // On the error line the refusal is beside the error, as ever.
    assert.equal(read('egress_failed (1000 ms) — code invalid token (retry)').get('stream.failed.egress_failed'), 1)
    // One refusal of one code: not one of `y`, read off what looks like a note inside the code.
    for (const ending of ['egress_failed (1000 ms) — code x) — code y', 'end (120 ms) — code x) — code y']) {
        assert.deepEqual(refusals(read(ending)), [['stream.refused.x) — code y', 1]], ending)
    }
    assert.equal(read('egress_failed (1000 ms) — code x) — code y').get('stream.failed.egress_failed'), 1)
    // Said as it is, once.
    assert.deepEqual(watch.complaints(watch.summarize([
        `${at(5)} egress-stream ${COMPLETIONS} -> 200 (900 ms, 1/16 pages)`,
        `${at(5)} egress-stream ${COMPLETIONS} egress_failed (1000 ms) — code x) — code y`
    ])), ['qwen.ai refused 1 stream(s) in the body of a 2xx: x) — code y 1', '1 stream(s) ended with an error'])
})

// Since Qwen2API-skb (2026-11-28): a WARN the logs of 27.11 and of 28.11 showed, named instead of listed as unknown.

test('what the app dropped of qwen.ai’s function-role deltas is counted — once for every phase and tool — and is no complaint (Qwen2API-2ae; Qwen2API-skb)', () => {
    // src/utils/chat-helpers.js: what qwen.ai's answer carried in the role of a function is an injection of the
    // platform's, never the model's answer; the app drops it and says so. As written on 27.11 (rollout-a) under a
    // long stream of numbers while the model called code_interpreter; twice more on 28.11, the same way.
    const report = watch.summarize([
        ...generation(1),
        said(MOMENT, 'WARN', 'UPSTREAM_NORMALIZER', '⚠️ Dropped upstream role:function delta with phase "code_interpreter" and name "code_interpreter"'),
        said(MOMENT, 'WARN', 'UPSTREAM_NORMALIZER', '⚠️ Dropped upstream role:function delta with phase "answer" and name "a_client_tool"'),
        said(MOMENT, 'WARN', 'UPSTREAM_NORMALIZER', '⚠️ Dropped upstream role:function delta with phase "answer" and name "unknown"'),
        // Another WARN the tool knows, beside: the one counter is told from any WARN.
        said(MOMENT, 'WARN', 'MODEL', '⚠️ Model "qwen3-vl-plus" has no MODEL_MAP entry, using "qwen3.8-max" (MODEL_MAP "*" entry)')
    ])
    assert.equal(report.counts.get('app.functionDeltaDropped'), 3)
    assert.equal(report.counts.get('app.modelMapFallback'), 1)
    noUnknown(report)
    const { why, text } = watch.render(report)
    assert.deepEqual(why, [])
    // Neither a phase nor a tool's name is a name of a counter.
    assert.match(text, /functionDeltaDropped {2}3/)
    assert.doesNotMatch(text, /code_interpreter|a_client_tool/)
})

// Since Qwen2API-byl (2026-12-01): the line of a failure on the road to qwen.ai ends with what it was — the proxy
// by the letter `v2-acc.sh state` prints for it, and the browser's word of the request (net::ERR_…); and the steps of
// a password sign-in are said as the flow reaches them. The wave of that day, as the worker writes it since.
const under = (report, prefix) => Object.fromEntries([...report.counts].filter(([name]) => name.startsWith(prefix)))
const unparsed = report => [...report.counts].filter(([name]) => name.startsWith('unparsed.'))
    .reduce((sum, [, hits]) => sum + hits, 0)

test('a failure on the road to qwen.ai is counted by proxy, by the browser’s word and by where the line said it (Qwen2API-byl)', () => {
    const report = watch.summarize([
        `${at(1)} token-refresh ok (1213 ms, 14 min left) — proxy A`,
        `${at(1)} token-refresh ok (1213 ms, 14 min left, after a wait of 2100 ms) — proxy A`,
        `${at(1)} token-refresh ok (1213 ms, 14 min left)`,
        `${at(1)} token-refresh failed (network_error, 8183 ms) — proxy C, net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh`,
        `${at(1)} token-refresh failed (network_error, 8183 ms, after a wait of 2100 ms) — proxy D, net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh`,
        `${at(1)} token-refresh failed (refused, status 401, code unauthorized, 12 ms) — proxy B`,
        `${at(2)} resident-close open_failed (3 pages) — proxy E, page.goto: net::ERR_CONNECTION_CLOSED at https://chat.qwen.ai/`,
        `${at(2)} request POST /egress -> 500 7780ms — browser_error, proxy E, page.goto: net::ERR_CONNECTION_CLOSED at https://chat.qwen.ai/`,
        `${at(2)} request POST /egress -> 502 8188ms — egress_failed, proxy C, net::ERR_CONNECTION_RESET chat.qwen.ai/api/v2/chats/new`,
        `${at(2)} request POST /egress -> 502 9355ms — egress_failed, proxy ?, page: net::ERR_TUNNEL_CONNECTION_FAILED auth.qwen.ai/api/v2/auths/refresh`,
        `${at(2)} egress-stream ${COMPLETIONS} egress_failed (1000 ms) — code unauthorized (message: x) — proxy G, net::ERR_HTTP2_STREAM_ERROR chat.qwen.ai/api/v2/chat/completions`,
        `${at(3)} request POST /renew -> 500 21932ms — browser_error, proxy J, page.goto: net::ERR_TIMED_OUT at https://chat.qwen.ai/`,
        `${at(3)} silent-renew failed (error) — proxy L, page.goto: net::ERR_CONNECTION_RESET at https://chat.qwen.ai/`,
        `${at(3)} request POST /egress -> 502 150ms — egress_failed, direct, In-page request failed (network_error: network error).`,
        // Not on the road, whatever proxy they name: a refused sign-in, a script of the page, a profile that no longer
        // authenticates, a renewal the session answered.
        `${at(3)} request POST /session -> 401 4000ms — invalid_credentials, proxy K, Qwen rejected the credentials.`,
        `${at(3)} request POST /egress -> 502 14ms — page_fault, proxy ?, In-page request failed (aborted_in_page).`,
        `${at(3)} resident-close open_failed (0 pages) — proxy B, The persisted profile no longer authenticates.`,
        `${at(3)} silent-renew failed (session_expired) — proxy B, The reloaded page produced no token.`,
        // Nor a code that could be the road's without the browser's word: a browser that would not serve the auth form
        // (a WAF page answering 403), a call cut by its own timer — and the same with the browser's word for that cut,
        // net::ERR_ABORTED, which is the page's, not the road's.
        `${at(3)} request POST /session -> 500 4000ms — browser_error, proxy K, Auth form load returned HTTP 403.`,
        `${at(3)} request POST /egress -> 504 30005ms — egress_timeout, proxy L, In-page request failed (timeout).`,
        `${at(3)} egress-stream ${COMPLETIONS} egress_timeout (35000 ms) — proxy G, net::ERR_ABORTED chat.qwen.ai/api/v2/chat/completions`,
        // A stream that died on the road after its head, with no refusal said before: the line's tail is the road's part alone.
        `${at(3)} egress-stream ${COMPLETIONS} egress_failed (1000 ms) — proxy H, net::ERR_HTTP2_STREAM_ERROR chat.qwen.ai/api/v2/chat/completions`,
        // The page's own network error with the word of an abort standing by it — whatever wrote it: the line is on the road
        // by the page's report, and net::ERR_ABORTED is not the browser's word of it.
        `${at(3)} request POST /egress -> 502 8188ms — egress_failed, proxy M, net::ERR_ABORTED chat.qwen.ai/api/v2/chats/new`
    ])
    assert.equal(unparsed(report), 0)
    assert.deepEqual(under(report, 'transport.proxy.'), {
        'transport.proxy.C': 2, 'transport.proxy.D': 1, 'transport.proxy.E': 2, 'transport.proxy.G': 1,
        'transport.proxy.H': 1, 'transport.proxy.J': 1, 'transport.proxy.L': 1, 'transport.proxy.M': 1,
        'transport.proxy.?': 1, 'transport.proxy.direct': 1
    })
    assert.deepEqual(under(report, 'transport.net.'), {
        'transport.net.ERR_CONNECTION_RESET': 4, 'transport.net.ERR_CONNECTION_CLOSED': 2,
        'transport.net.ERR_TUNNEL_CONNECTION_FAILED': 1, 'transport.net.ERR_HTTP2_STREAM_ERROR': 2,
        'transport.net.ERR_TIMED_OUT': 1
    })
    assert.deepEqual(under(report, 'transport.line.'), {
        'transport.line.tokenRefresh': 2, 'transport.line.page': 1, 'transport.line.request': 6,
        'transport.line.stream': 2, 'transport.line.silentRenew': 1
    })
    // What was counted before the tail is counted still — and a token renewed says its proxy.
    assert.deepEqual(under(report, 'tokenRefresh.'), {
        'tokenRefresh.ok': 3, 'tokenRefresh.ok.proxy.A': 2, 'tokenRefresh.failed.network_error': 2, 'tokenRefresh.failed.refused': 1
    })
    assert.deepEqual(under(report, 'silentRenew.'), { 'silentRenew.failed.error': 1, 'silentRenew.failed.session_expired': 1 })
    assert.equal(report.counts.get('pages.closed.open_failed'), 2)
    assert.deepEqual(under(report, 'workerHttp.'), {
        'workerHttp.egress.500': 1, 'workerHttp.egress.502': 5, 'workerHttp.egress.504': 1,
        'workerHttp.renew.500': 1, 'workerHttp.session.401': 1, 'workerHttp.session.500': 1,
        'workerHttp.egress.504.noAnswer': 1
    })
    assert.equal(report.counts.get('stream.failed.egress_failed'), 2)
    assert.equal(report.counts.get('stream.failed.egress_timeout'), 1)
    assert.equal(report.counts.get('stream.refused.unauthorized'), 1)
    // Said as a wave: how many failures, on how many proxies, which — and what the browser said.
    const wave = watch.complaints(report).find(line => /on the road to qwen\.ai/.test(line))
    assert.match(wave, /^12 failure\(s\) on the road to qwen\.ai, on 10 prox/)
    for (const said of ['C 2', 'D 1', 'E 2', 'G 1', 'H 1', 'J 1', 'L 1', 'M 1', '? 1', 'direct 1',
        'ERR_CONNECTION_RESET 4', 'ERR_CONNECTION_CLOSED 2', 'ERR_TIMED_OUT 1', 'ERR_TUNNEL_CONNECTION_FAILED 1', 'ERR_HTTP2_STREAM_ERROR 2']) {
        assert.ok(wave.includes(said), `${said} in: ${wave}`)
    }
    assert.equal(wave.includes('ABORTED'), false, wave)
    const { text } = watch.render(report)
    assert.match(text, /failures on the road to qwen\.ai, by proxy[^\n]*\n {4}\? {2}1\n {4}C {2}2\n {4}D {2}1\n/)
    assert.match(text, /failures on the road, by the browser’s word\n {4}ERR_CONNECTION_CLOSED {2}2\n {4}ERR_CONNECTION_RESET {2}4\n/)
    assert.match(text, /failures on the road, by where the line was said\n {4}page {2}1\n {4}request {2}6\n/)
    // A log from before the image has no tail: nothing of the road is counted in it, and nothing is unparsed.
    const before = watch.summarize([
        `${at(1)} token-refresh failed (network_error, 8183 ms)`,
        `${at(1)} request POST /egress -> 502 8188ms`,
        `${at(1)} resident-close open_failed (3 pages)`,
        `${at(1)} silent-renew failed (browser_error)`
    ])
    assert.deepEqual(under(before, 'transport.'), {})
    assert.equal(unparsed(before), 0)
    // One failure on one proxy is no wave: the other complaints say it, and this one does not make it look like one.
    const cut = `${at(1)} request POST /egress -> 502 8188ms — egress_failed, proxy C, net::ERR_CONNECTION_RESET chat.qwen.ai/api/v2/chats/new`
    const one = watch.summarize([cut])
    assert.deepEqual(under(one, 'transport.proxy.'), { 'transport.proxy.C': 1 })
    assert.equal(watch.complaints(one).some(line => /on the road to qwen\.ai/.test(line)), false)
    // Three on one proxy are; two proxies with one each are.
    const three = watch.complaints(watch.summarize([cut, cut, cut])).find(line => /on the road to qwen\.ai/.test(line))
    assert.equal(three, '3 failure(s) on the road to qwen.ai, on 1 proxy: C 3; the browser said: ERR_CONNECTION_RESET 3')
    assert.match(watch.complaints(watch.summarize([cut, cut.replace('proxy C', 'proxy D')])).find(line => /on the road/.test(line)),
        /^2 failure\(s\) on the road to qwen\.ai, on 2 proxies: C 1, D 1; /)
})

test('the steps of a password sign-in are counted as the flow reaches them, with their times (Qwen2API-byl)', () => {
    // One sign-in as the worker says it: seven steps, each with the time since the flow began — behind a proxy, by its letter, or not.
    const flow = (minute, times, proxy) => [
        ['begun', 0], ['/auth loaded', times[0]], ['form ready', times[1]], ['form filled', times[2]],
        ['submitted', times[3]], ['left /auth', times[4]], ['token read', times[5]]
    ].map(([step, ms]) => `${at(minute)} signin-step ${step} (${ms} ms)${proxy ? ` — proxy ${proxy}` : ''}`)
    const report = watch.summarize([
        ...flow(1, [400, 700, 2100, 2200, 6100, 6500], 'C'),
        ...flow(2, [1200, 1500, 3400, 3500, 9100, 9500]),
        // A sign-in that failed on the way: the steps it reached are counted, and the rest never came.
        ...flow(3, [900, 1300, 3300, 3400, 0, 0], 'C').slice(0, 4),
        `${at(3)} signin-step something else`,
        `${at(1)} session acquired (1 sessions)`,
        `${at(2)} session acquired (1 sessions)`
    ])
    assert.deepEqual(under(report, 'signinStep.'), {
        ...Object.fromEntries(['begun', 'authLoaded', 'formReady', 'formFilled'].map(step => [`signinStep.${step}`, 3])),
        ...Object.fromEntries(['submitted', 'leftAuth', 'tokenRead'].map(step => [`signinStep.${step}`, 2])),
        ...Object.fromEntries(['begun', 'authLoaded', 'formReady', 'formFilled'].map(step => [`signinStep.${step}.proxy.C`, 2])),
        ...Object.fromEntries(['submitted', 'leftAuth', 'tokenRead'].map(step => [`signinStep.${step}.proxy.C`, 1]))
    })
    assert.equal(unparsed(report), 1)
    assert.equal(report.counts.get('signin.acquired'), 2)
    const { text } = watch.render(report)
    // In the order of the flow; of three times the middle one, and the longest.
    assert.match(text, /password sign-ins, by step \(flows that reached it; median and longest ms since the flow began\)\n {4}begun {2}3; 0 \/ 0\n {4}authLoaded {2}3; 900 \/ 1200\n {4}formReady {2}3; 1300 \/ 1500\n/)
    assert.match(text, / {4}tokenRead {2}2; 9500 \/ 9500\n/)
    // By proxy, by its letter: two flows began behind C, one of them read its token.
    assert.match(text, / {4}by proxy — begun: C 2; token read: C 1\n/)
})
