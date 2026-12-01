const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const { createServer } = require('../signin-worker/server')
const signin = require('../signin-worker/lib/browser-signin')
const { proxySaid } = require('../signin-worker/lib/worker-errors')
const { firstLine, proxyHidden, requestNote, watchFailures } = require('../signin-worker/lib/net-failures')
const { pageGlobals } = require('./helpers/fake-xml-http-request')

// Qwen2API-byl: the lines of a transport failure say what it was — the proxy by
// the letter the application gives it (the one `v2-acc.sh state` prints), and
// the browser's own word of the request that did not get through. Until
// 2026-12-01 they said neither, and the wave of that day — 85 minutes of calls
// cut ≈8,15 s after they began, on every proxy — could not be called the
// proxy's or qwen.ai's (NOTES Qwen2API-atx, «РАЗБОР ВОЛНЫ»).

const CHAT = 'https://chat.qwen.ai'
const AUTH = { authorization: 'Bearer secret' }
const CHATS_NEW = '/api/v2/chats/new'
const REFRESH = 'https://auth.qwen.ai/api/v2/auths/refresh'
const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url')
// A persisted profile is what authorizes /renew.
const withProfile = (dataDir, email) => {
    fs.mkdirSync(path.join(dataDir, 'account-' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 32)), { recursive: true })
}

// What the front end keeps of its token once its refresh wrote it (main.js, IC): with little left, so
// that a call renews it first (Qwen2API-xun).
const keptToken = ({ leftMs }) => {
    const expiresAt = Date.now() + leftMs
    return {
        qwen_access_token_state: JSON.stringify({ version: 1, stateId: 'the-page', token: 'page-access-token', expiresAt, updatedAt: 0, sourceId: 'page' }),
        token: 'page-access-token',
        at_expire_time: String(expiresAt)
    }
}

const emitter = () => {
    const handlers = {}
    return {
        on(event, handler) { (handlers[event] ||= []).push(handler) },
        off(event, handler) { handlers[event] = (handlers[event] || []).filter(kept => kept !== handler) },
        emit(event, ...args) { for (const handler of [...handlers[event] || []]) handler(...args) },
        listenerCount(event) { return (handlers[event] || []).length }
    }
}

// A fake "Playwright" in the mold of signin-worker-egress.test.js's: a context and a page that record
// what the worker does, whose evaluate runs the REAL in-page function in a sandbox whose
// XMLHttpRequest answers from a scripted fetch (helpers/fake-xml-http-request.js). The page's
// network says nothing of a failure unless a test makes it: that is Playwright's 'requestfailed',
// emitted by hand — with the marker the call carried, or without.
function fakeBrowser() {
    const script = { fetch: () => Promise.resolve(new Response('{}', { status: 200 })), cookies: [], renew: null, signin: null, sessionLeft: 3600, storage: null }
    const contexts = []
    let generation = 0
    const harvest = source => ({
        token: `token-${source}-${++generation}`,
        // How long the harvested session has: a short one makes the worker's silent renewal run soon.
        exp: Math.floor(Date.now() / 1000) + script.sessionLeft,
        cookies: [{ name: 'cna', value: source, domain: 'chat.qwen.ai', path: '/' }]
    })
    const signer = {
        script, contexts, harvest,
        async openContext() {
            const page = { ...emitter(), evaluations: [], bindings: {}, storage: null }
            const pageScript = new Proxy(script, {
                get: (target, name) => (name === 'storage' ? page.storage ?? (target.storage ??= {}) : Reflect.get(target, name)),
                set: (target, name, value) => {
                    if (name === 'storage') page.storage = value
                    else Reflect.set(target, name, value)
                    return true
                }
            })
            page.exposeFunction = async (name, handler) => { page.bindings[name] = handler }
            page.evaluate = (fn, arg) => new Promise((resolve, reject) => {
                page.evaluations.push(arg)
                // Only what a page can see: no module scope leaks in. A test may take a question over, and still run it in the page itself.
                const inSandbox = (fn, arg) => {
                    const sandbox = { AbortController, setTimeout, clearTimeout, Blob, btoa, ...page.bindings, ...pageGlobals(pageScript, page) }
                    return vm.runInNewContext(`(${fn.toString()})`, sandbox)(arg)
                }
                try {
                    resolve(script.evaluate ? script.evaluate(fn, arg, inSandbox) : inSandbox(fn, arg))
                } catch (error) { reject(error) }
            })
            const context = {
                ...emitter(), page, closed: false,
                pages: () => [page],
                async cookies() { return script.cookies },
                async close() { context.closed = true; page.emit('close'); context.emit('close') }
            }
            contexts.push(context)
            return context
        },
        async signin(context, { email, onStep }) {
            if (script.signin) return script.signin(onStep)
            return harvest(`signin-${email}`)
        },
        async renew(context) {
            if (script.renew) return script.renew()
            return harvest('renew')
        }
    }
    return signer
}

async function start(t, options) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-signin-transport-'))
    const server = createServer({
        dataDir, token: 'secret', timeoutMs: 120000, maxPages: 16,
        minRenewDelayMs: 60000, keepAliveMs: 60000, drainMs: 1000, backstopMs: 5000, frontEndMs: 100,
        settleStableMs: 40, settlePollMs: 10, settleTimeoutMs: 300,
        minLoginIntervalMs: 1, loadMinIntervalMs: 1, tokenRefreshMinIntervalMs: 1,
        // Short: a test makes the network speak well inside it, or not at all.
        failureGraceMs: 150,
        ...options
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    // A POST to the worker as the application makes it — and what the worker said meanwhile. Every account has a
    // profile: what authorizes the lazy open.
    const post = (route, payload) => {
        withProfile(dataDir, payload.email)
        return logged(() => fetch(`http://127.0.0.1:${port}${route}`, {
            method: 'POST', headers: { 'content-type': 'application/json', ...AUTH }, body: JSON.stringify(payload)
        }))
    }
    // The answer, and what the worker said meanwhile.
    const call = async (route, payload) => {
        const response = await post(route, payload)
        return { status: response.status, body: await response.json(), lines: response.lines }
    }
    const egress = (email, extra = {}) => call('/egress', {
        email, url: `${CHAT}${CHATS_NEW}`, method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{"chatId":""}', timeoutMs: 5000, ...extra
    })
    t.after(async () => {
        await server.workerShutdown()
        await new Promise(resolve => server.close(resolve))
        fs.rmSync(dataDir, { recursive: true, force: true })
    })
    return { call, egress, post, dataDir }
}

// qwen.ai for a stream, as signin-worker-egress-stream.test.js feeds it: a body fed by hand, that a test can fail.
function feedable() {
    const upstream = { url: null, init: null, status: 200, headers: { 'content-type': 'text/event-stream' } }
    let body = null
    upstream.fetch = (url, init) => {
        upstream.url = url
        upstream.init = init
        return Promise.resolve(new Response(new ReadableStream({
            start(stream) {
                body = stream
                init.signal.addEventListener('abort', () => {
                    try { stream.error(init.signal.reason) } catch { /* the body was already over */ }
                }, { once: true })
            }
        }), { status: upstream.status, headers: upstream.headers }))
    }
    upstream.push = text => body.enqueue(new TextEncoder().encode(text))
    upstream.fail = error => body.error(error)
    return upstream
}

// A streamed /egress as the application opens it: its events one by one, as JSON; null at the end.
async function openRelay(post, email, extra = {}) {
    const response = await post('/egress', {
        email, url: `${CHAT}/api/v2/chat/completions`, method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{"model":"m"}', timeoutMs: 5000, stream: true, ...extra
    })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    // `lines`: what the worker said until the relay's head came — the rest is said while the events are read.
    return {
        lines: response.lines,
        async next() {
            for (;;) {
                const newline = pending.indexOf('\n')
                if (newline >= 0) {
                    const line = pending.slice(0, newline)
                    pending = pending.slice(newline + 1)
                    if (line.trim()) return JSON.parse(line)
                    continue
                }
                const { value, done } = await reader.read()
                if (done) return pending.trim() ? JSON.parse(pending) : null
                pending += decoder.decode(value, { stream: true })
            }
        }
    }
}

// What the worker logs while `fn` runs.
async function logged(fn) {
    const lines = []
    const real = console.log
    console.log = (...args) => lines.push(args.join(' '))
    try {
        const result = await fn(lines)
        if (result && typeof result === 'object') result.lines = lines
        return result
    } finally {
        console.log = real
    }
}

const bare = lines => lines.map(line => line.replace(/^\S+ /, ''))
// What the worker said, without its time stamps and the milliseconds that were its own — and without how long a
// refresh stood in the queue of refreshes, which is a matter of the machine's load and not of these tests.
const said = lines => bare(lines).map(line => line
    .replace(/ (\d+)ms(?= — |$)/, ' Nms')
    .replace(/, after a wait of \d+ ms/, '')
    // The times of the worker's own that say how long a call or a refresh took — not the steps' `(N ms)`, which a test
    // gives itself.
    .replace(/^((?:egress-stream|token-refresh) .*?)\(\d+ ms/, '$1(N ms')
    .replace(/\(\d+ ms,/, '(N ms,')
    .replace(/, \d+ ms\)/, ', N ms)'))

// A request of the page's network that failed, as Playwright's 'requestfailed' hands it.
const failedRequest = (errorText, url, marker) => ({
    url: () => url,
    headers: () => (marker ? { 'x-request-id': marker } : {}),
    failure: () => ({ errorText })
})

// The page of the last context the worker opened.
const pageOf = signer => signer.contexts.at(-1).page

// An error as Playwright throws it of a navigation that did not get through: the browser's word,
// then its call log on the lines after.
const navigationError = code => new Error(`page.goto: ${code} at ${CHAT}/\nCall log:\n  - navigating to "${CHAT}/", waiting until "domcontentloaded"`)

test('proxySaid: the proxy by its letter, `direct` without one, and unknown when nothing was said', () => {
    assert.equal(proxySaid('C'), 'proxy C')
    assert.equal(proxySaid('direct'), 'direct')
    assert.equal(proxySaid(null), 'proxy ?')
    assert.equal(proxySaid(undefined), 'proxy ?')
})

test('firstLine: an error’s first line, masked — no address, no credential of a URL, none of a body, none of what is hidden, nothing longer than 160', () => {
    assert.equal(firstLine(navigationError('net::ERR_CONNECTION_CLOSED')), `page.goto: net::ERR_CONNECTION_CLOSED at ${CHAT}/`)
    // A string, not an Error.
    assert.equal(firstLine('net::ERR_FAILED\nCall log:'), 'net::ERR_FAILED')
    // An address, the credentials of a URL, a Bearer: none of them is for a line.
    assert.equal(firstLine(new Error('asked of someone@example.invalid through http://user:secret@proxy.invalid:8080/ as Bearer abc.def.ghi')),
        'asked of <address> through http://<credential>@proxy.invalid:8080/ as <credential>')
    // What the caller knows of the proxy: its address is not for a line either.
    const proxy = 'http://user:secret@203.0.113.7:8080'
    assert.deepEqual(proxyHidden(proxy), [proxy, '203.0.113.7:8080'])
    assert.equal(firstLine(new Error(`browserType.launchPersistentContext: net::ERR_PROXY_CONNECTION_FAILED for 203.0.113.7:8080 (${proxy})`), proxyHidden(proxy)),
        'browserType.launchPersistentContext: net::ERR_PROXY_CONNECTION_FAILED for <proxy> (<proxy>)')
    assert.deepEqual(proxyHidden(null), [])
    assert.deepEqual(proxyHidden('not an address'), ['not an address'])
    // Control characters make one line; the rest is cut.
    assert.equal(firstLine(new Error('a\u0000b\u001fc\nd')), 'a b c')
    assert.equal(firstLine(new Error('x'.repeat(400))).length, 160)
    // Not through a mask's own word: the cut falls back to the `<`, and half of `<credential>` is not shown.
    assert.equal(firstLine(new Error(`${'x'.repeat(150)}<credential> tail`)), 'x'.repeat(150))
    assert.equal(firstLine(new Error(`${'x'.repeat(155)}<a> tail`)), `${'x'.repeat(155)}<a> t`)
    assert.equal(firstLine(new Error('x'.repeat(400)), [], 10).length, 10)
    assert.equal(firstLine(new Error('')), '')
    assert.equal(firstLine(null), '')
})

test('requestNote: the browser’s error text, and where the request was going — its host and path, never its query', () => {
    assert.equal(requestNote(failedRequest('net::ERR_CONNECTION_RESET', `${CHAT}${CHATS_NEW}?token=abc#x`)), `net::ERR_CONNECTION_RESET chat.qwen.ai${CHATS_NEW}`)
    assert.equal(requestNote(failedRequest('net::ERR_TUNNEL_CONNECTION_FAILED', 'http://host.invalid:8080/path')), 'net::ERR_TUNNEL_CONNECTION_FAILED host.invalid:8080/path')
    // Nothing Playwright could say of it.
    assert.equal(requestNote({ url: () => '', headers: () => ({}), failure: () => null }), 'net::ERR_FAILED')
})

test('watchFailures: the call’s own failure by its marker, the page’s last other one apart, an aborted request no failure', async () => {
    const page = emitter()
    const failures = watchFailures(page, 'the-marker', 40)
    assert.equal(page.listenerCount('requestfailed'), 1)
    assert.equal(failures.note(), null)
    // Another's: said as the page's.
    page.emit('requestfailed', failedRequest('net::ERR_CONNECTION_RESET', `${REFRESH}`))
    assert.equal(failures.note(), 'page: net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh')
    // An aborted request was taken by a navigation or a script: no failure of the road, and it says nothing.
    page.emit('requestfailed', failedRequest('net::ERR_ABORTED', 'https://cdn.invalid/font.woff'))
    assert.equal(failures.note(), 'page: net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh')
    // The call's own, aborted — its timer cut a silent request: no word of the road either, and not the page's.
    page.emit('requestfailed', failedRequest('net::ERR_ABORTED', `${CHAT}${CHATS_NEW}`, 'the-marker'))
    assert.equal(failures.note(), 'page: net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh')
    // The call's own, by the marker: said first, and the page's with it when it says something else.
    page.emit('requestfailed', failedRequest('net::ERR_FAILED', `${CHAT}${CHATS_NEW}`, 'the-marker'))
    assert.equal(failures.note(), `net::ERR_FAILED chat.qwen.ai${CHATS_NEW}; page: net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh`)
    // Once seen, settled is over at once; and the listener is gone with stop.
    await failures.settled()
    failures.stop()
    assert.equal(page.listenerCount('requestfailed'), 0)
})

test('watchFailures: the network’s word may come after the page’s — settled waits for it, up to the grace, and no longer', async t => {
    const page = emitter()
    // The grace timer is unref'd — it must not keep a stopping worker up —, and with a page of this test's own there
    // is nothing else to keep the event loop alive under the wait (the worker's files run without a forced exit).
    const alive = setInterval(() => {}, 1000)
    t.after(() => clearInterval(alive))
    const failures = watchFailures(page, 'late', 300)
    setTimeout(() => page.emit('requestfailed', failedRequest('net::ERR_TIMED_OUT', `${CHAT}/`, 'late')), 30)
    const since = Date.now()
    await failures.settled()
    assert.ok(Date.now() - since < 250, 'settled waited the whole grace although the failure was seen')
    assert.equal(failures.note(), 'net::ERR_TIMED_OUT chat.qwen.ai/')
    failures.stop()
    // Nothing comes: the grace, and null.
    const silent = watchFailures(page, 'none', 40)
    await silent.settled()
    assert.equal(silent.note(), null)
    silent.stop()
    // A watch that made its own marker: no request of the page carries it, so none is the call's.
    const own = watchFailures(page, undefined, 10)
    assert.match(own.marker, /^[0-9a-f-]{36}$/)
    page.emit('requestfailed', failedRequest('net::ERR_FAILED', `${CHAT}/`, undefined))
    assert.match(own.note(), /^page: /)
    own.stop()
})

test('Qwen2API-byl: a call the page reports as not getting through is said with the browser’s word of it and the proxy’s letter — on the line, and in the message to the app', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    // A long grace: the network's word is made to come after the page's own report, and must land inside it on a loaded machine too.
    const { egress } = await start(t, { signer, failureGraceMs: 3000 })
    // The road cut the request: the page's call learns "network error", and the page's network the code.
    signer.script.fetch = (url, init) => {
        // After the page's own report, as it may come: the worker waits for it (its grace).
        setTimeout(() => pageOf(signer).emit('requestfailed', failedRequest('net::ERR_CONNECTION_RESET', `${url}?x=1`, init.headers['x-request-id'])), 30)
        return Promise.reject(new TypeError('Failed to fetch'))
    }
    const { status, body, lines } = await egress('reset@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'C' })
    assert.equal(status, 502)
    assert.deepEqual([body.code, body.message], ['egress_failed',
        `In-page request failed (network_error: network error). — net::ERR_CONNECTION_RESET chat.qwen.ai${CHATS_NEW}`])
    assert.deepEqual(said(lines).filter(line => /request POST \/egress/.test(line)),
        [`request POST /egress -> 502 Nms — egress_failed, proxy C, net::ERR_CONNECTION_RESET chat.qwen.ai${CHATS_NEW}`])
    // The listener is not left on the page.
    assert.equal(pageOf(signer).listenerCount('requestfailed'), 0)
    // The proxy's address is on no line, and the account's neither.
    assert.equal(lines.some(line => /proxy\.invalid|example\.invalid/.test(line)), false, lines.join('\n'))
})

test('Qwen2API-byl: what the worker says of the proxy is what it was told — the letter, `direct`, or that nothing was said; a failure of the page’s own is said as the page’s', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { egress } = await start(t, { signer })
    signer.script.fetch = () => Promise.reject(new TypeError('Failed to fetch'))
    // Nothing the network says: the code, and no net::ERR_… — and the call is not held past the grace.
    // A label that is no letter is as none.
    const silent = await egress('nobody@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'lower' })
    assert.equal(silent.status, 502)
    assert.equal(silent.body.message, 'In-page request failed (network_error: network error).')
    assert.deepEqual(said(silent.lines).filter(line => /request POST \/egress/.test(line)), ['request POST /egress -> 502 Nms — egress_failed, proxy ?, In-page request failed (network_error: network error).'])
    // Nor is a small one: the script's letters are capitals, and `c` is no name of a proxy.
    const small = await egress('small@example.invalid', { proxyLabel: 'c' })
    assert.deepEqual(said(small.lines).filter(line => /request POST \/egress/.test(line)), ['request POST /egress -> 502 Nms — egress_failed, proxy ?, In-page request failed (network_error: network error).'])
    const direct = await egress('direct@example.invalid', { proxyLabel: 'direct' })
    assert.deepEqual(said(direct.lines).filter(line => /request POST \/egress/.test(line)), ['request POST /egress -> 502 Nms — egress_failed, direct, In-page request failed (network_error: network error).'])
    // A failure of the page's own, in the call's window and not the call's: said as the page's.
    signer.script.fetch = url => {
        if (url !== REFRESH) pageOf(signer).emit('requestfailed', failedRequest('net::ERR_TUNNEL_CONNECTION_FAILED', REFRESH))
        return Promise.reject(new TypeError('Failed to fetch'))
    }
    const { lines } = await egress('preflight@example.invalid', { proxyLabel: 'B' })
    assert.deepEqual(said(lines).filter(line => /request POST \/egress/.test(line)),
        ['request POST /egress -> 502 Nms — egress_failed, proxy B, page: net::ERR_TUNNEL_CONNECTION_FAILED auth.qwen.ai/api/v2/auths/refresh'])
})

test('Qwen2API-byl: a page that does not open is said of what the navigation failed — the first line of the error, the proxy by its letter, its address nowhere', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { egress } = await start(t, { signer })
    signer.script.renew = () => Promise.reject(navigationError('net::ERR_CONNECTION_CLOSED'))
    const { status, body, lines } = await egress('unopened@example.invalid', { proxy: 'http://user:secret@203.0.113.7:8080', proxyLabel: 'C' })
    assert.equal(status, 500)
    assert.deepEqual([body.code, body.message], ['browser_error', `page.goto: net::ERR_CONNECTION_CLOSED at ${CHAT}/`])
    assert.deepEqual(said(lines).filter(line => /resident-close|request POST \/egress/.test(line)), [
        `resident-close open_failed (0 pages) — proxy C, page.goto: net::ERR_CONNECTION_CLOSED at ${CHAT}/`,
        `request POST /egress -> 500 Nms — browser_error, proxy C, page.goto: net::ERR_CONNECTION_CLOSED at ${CHAT}/`
    ])
    // Not the call log, not the proxy's address or credentials, not the account's.
    assert.equal(lines.some(line => /Call log|10\.9\.8\.7|secret|example\.invalid/.test(line)), false, lines.join('\n'))
})

test('Qwen2API-byl: a browser that cannot be launched for the proxy is said of it with the proxy’s address hidden', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { egress } = await start(t, { signer })
    signer.openContext = async () => {
        throw new Error('browserType.launchPersistentContext: net::ERR_PROXY_CONNECTION_FAILED for 203.0.113.7:8080 (asked of someone@example.invalid)\nCall log:')
    }
    const { lines } = await egress('unlaunched@example.invalid', { proxy: 'http://user:secret@203.0.113.7:8080', proxyLabel: 'A' })
    assert.deepEqual(said(lines).filter(line => /resident-close open_failed/.test(line)), [
        'resident-close open_failed (0 pages) — proxy A, browserType.launchPersistentContext: net::ERR_PROXY_CONNECTION_FAILED for <proxy> (asked of <address>)'
    ])
})

test('Qwen2API-byl: a renewal that fails on a live page is said the same way — its close, and the line of the request; a letter sent once stands for the page', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { call, egress, dataDir } = await start(t, { signer })
    const email = 'renewed@example.invalid'
    const proxy = 'http://proxy.invalid:8080'
    withProfile(dataDir, email)
    assert.equal((await egress(email, { proxy, proxyLabel: 'C' })).status, 200)
    // A call that sends no letter: the page's stands.
    signer.script.fetch = () => Promise.reject(new TypeError('Failed to fetch'))
    const later = await egress(email, { proxy })
    assert.deepEqual(said(later.lines).filter(line => /request POST \/egress/.test(line)), ['request POST /egress -> 502 Nms — egress_failed, proxy C, In-page request failed (network_error: network error).'])
    signer.script.renew = () => Promise.reject(navigationError('net::ERR_TIMED_OUT'))
    const { status, body, lines } = await call('/renew', { email, proxy, proxyLabel: 'C', force: true })
    assert.equal(status, 500)
    assert.equal(body.code, 'browser_error')
    assert.deepEqual(said(lines).filter(line => /resident-close|request POST \/renew/.test(line)), [
        `resident-close operation_failed (0 pages) — proxy C, page.goto: net::ERR_TIMED_OUT at ${CHAT}/`,
        `request POST /renew -> 500 Nms — browser_error, proxy C, page.goto: net::ERR_TIMED_OUT at ${CHAT}/`
    ])
    // A request that names no account says nothing of any proxy.
    const nameless = await call('/renew', { email: 'nope', force: true })
    assert.equal(nameless.status, 400)
    assert.deepEqual(said(nameless.lines).filter(line => /request POST \/renew/.test(line)),
        ['request POST /renew -> 400 Nms — invalid_request, A valid email is required.'])
})

test('Qwen2API-byl: the token refresh is said with the proxy’s letter — failed, with the browser’s word of the auth call; refused, with the letter alone; renewed, with the letter alone', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { egress } = await start(t, { signer, tokenRefreshCircuitMs: 60000, failureGraceMs: 3000 })
    // Every page keeps a token with a minute left: a call renews it first.
    signer.script.storage = keptToken({ leftMs: 60000 })
    const sent = []
    signer.script.fetch = (url, init) => {
        sent.push({ url, id: init.headers['x-request-id'] })
        if (url !== REFRESH) return Promise.resolve(new Response('{"success":true}', { status: 200 }))
        setTimeout(() => pageOf(signer).emit('requestfailed', failedRequest('net::ERR_CONNECTION_RESET', url, init.headers['x-request-id'])), 20)
        return Promise.reject(new TypeError('Failed to fetch'))
    }
    const { status, lines } = await egress('fresh@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'C' })
    assert.equal(status, 200, 'the call went out on the token there was')
    assert.deepEqual(said(lines).filter(line => /token-refresh/.test(line)),
        ['token-refresh failed (network_error, N ms) — proxy C, net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh'])
    // The refresh carried the id the worker gave it: that is how its request was known on the page's network.
    const asked = pageOf(signer).evaluations.find(arg => arg && arg.url === REFRESH)
    assert.match(asked.requestId, /^[0-9a-f-]{36}$/)
    assert.equal(sent.find(call => call.url === REFRESH).id, asked.requestId)
    assert.equal(pageOf(signer).listenerCount('requestfailed'), 0)

    // Another page, behind another proxy, whose auth call qwen.ai refuses: the letter, and no word of the road.
    const answer = (refresh) => {
        signer.script.fetch = url => (url === REFRESH ? refresh() : Promise.resolve(new Response('{"success":true}', { status: 200 })))
    }
    answer(() => Promise.resolve(new Response('{"success":false,"code":"unauthorized"}', { status: 401 })))
    const refused = await egress('refused@example.invalid', { proxy: 'http://other.invalid:8080', proxyLabel: 'E' })
    assert.equal(refused.status, 200)
    assert.deepEqual(said(refused.lines).filter(line => /token-refresh/.test(line)), ['token-refresh failed (refused, status 401, code unauthorized, N ms) — proxy E'])

    // A third, whose token is renewed: said with the letter too, for the next comparison is of proxies.
    answer(() => Promise.resolve(new Response(JSON.stringify({
        success: true, data: { access_token: 'new-token', expires_at: Math.floor(Date.now() / 1000) + 900 }
    }), { status: 200 })))
    const renewed = await egress('renewed-token@example.invalid', { proxy: 'http://third.invalid:8080', proxyLabel: 'F' })
    assert.equal(renewed.status, 200)
    assert.deepEqual(said(renewed.lines).filter(line => /token-refresh/.test(line)), ['token-refresh ok (N ms, 15 min left) — proxy F'])
})

test('Qwen2API-byl: the worker’s silent renewal says of what it failed with the letter an earlier call gave the account', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    // The harvested session is short, and the silent renewal runs as soon as the worker allows. The page's
    // opening gave the account its letter; the renewal has no request of the application to hear it again.
    signer.script.sessionLeft = 10
    let renewals = 0
    signer.script.renew = () => (++renewals === 1 ? Promise.resolve(signer.harvest('renew')) : Promise.reject(navigationError('net::ERR_CONNECTION_RESET')))
    const { egress } = await start(t, { signer, minRenewDelayMs: 80, renewFraction: 0.0001 })
    const first = await egress('silent@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'D' })
    assert.equal(first.status, 200)
    const line = first.lines.find(word => /silent-renew/.test(word)) || await logged(async lines => {
        const until = Date.now() + 5000
        while (!lines.some(word => /silent-renew/.test(word))) {
            if (Date.now() > until) throw new Error('no line of the silent renewal:\n' + lines.join('\n'))
            await new Promise(resolve => setTimeout(resolve, 20))
        }
        return lines.find(word => /silent-renew/.test(word))
    })
    // A navigation's error carries no code of the worker's: the line says `error`, as it always did.
    assert.equal(said([line])[0], `silent-renew failed (error) — proxy D, page.goto: net::ERR_CONNECTION_RESET at ${CHAT}/`)
})

test('Qwen2API-byl: the steps of a password sign-in are said as they are reached, with the letter of the proxy', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { call } = await start(t, { signer })
    signer.script.signin = async onStep => {
        onStep('begun', 0)
        onStep('/auth loaded', 120)
        throw new Error('page.waitForURL: Timeout 30000ms exceeded.\nCall log:')
    }
    const failed = await call('/session', { email: 'signin@example.invalid', password: 'w', proxy: 'http://proxy.invalid:8080', proxyLabel: 'C' })
    assert.equal(failed.status, 500)
    assert.deepEqual(said(failed.lines).filter(line => /signin-step|request POST \/session/.test(line)), [
        'signin-step begun (0 ms) — proxy C',
        'signin-step /auth loaded (120 ms) — proxy C',
        'request POST /session -> 500 Nms — browser_error, proxy C, page.waitForURL: Timeout 30000ms exceeded.'
    ])
    // Without a letter: the steps are said all the same, and of no proxy.
    signer.script.signin = async onStep => {
        onStep('begun', 0)
        onStep('token read', 900)
        return signer.harvest('signin')
    }
    const done = await call('/session', { email: 'signin2@example.invalid', password: 'w' })
    assert.equal(done.status, 200)
    assert.deepEqual(said(done.lines).filter(line => /signin-step|^session acquired/.test(line)), [
        'signin-step begun (0 ms)', 'signin-step token read (900 ms)', 'session acquired (1 sessions)'
    ])
})

test('Qwen2API-byl: a letter sent later stands from then on — for a page opened without one, and for a page that had none', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { call, egress } = await start(t, { signer })
    const email = 'relabeled@example.invalid'
    const proxy = 'http://proxy.invalid:8080'
    // Opened by a call that says nothing of the proxy.
    assert.equal((await egress(email, { proxy })).status, 200)
    signer.script.fetch = () => Promise.reject(new TypeError('Failed to fetch'))
    // A renewal that arrives with the letter: the page keeps it, and its own close says so.
    signer.script.renew = () => Promise.reject(navigationError('net::ERR_TIMED_OUT'))
    const renewed = await call('/renew', { email, proxy, proxyLabel: 'C', force: true })
    assert.ok(said(renewed.lines).includes(`resident-close operation_failed (0 pages) — proxy C, page.goto: net::ERR_TIMED_OUT at ${CHAT}/`),
        renewed.lines.join('\n'))
    // Opened again without a letter — the navigation is well again —; a later call brings one — the application's letters
    // shift when an account is removed —, and from then on the page is behind that one, whatever the next calls say.
    signer.script.renew = null
    assert.equal((await egress(email, { proxy })).status, 502)
    const relabeled = await egress(email, { proxy, proxyLabel: 'K' })
    assert.deepEqual(said(relabeled.lines).filter(line => /request POST \/egress/.test(line)),
        ['request POST /egress -> 502 Nms — egress_failed, proxy K, In-page request failed (network_error: network error).'])
    const kept = await egress(email, { proxy })
    assert.deepEqual(said(kept.lines).filter(line => /request POST \/egress/.test(line)),
        ['request POST /egress -> 502 Nms — egress_failed, proxy K, In-page request failed (network_error: network error).'])
})

test('Qwen2API-byl: a session keeps its letter through a silent renewal that reloaded — the next one, failing, still says it', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    signer.script.sessionLeft = 10
    // The opening, then one silent renewal that reloads the page; every reload after it fails.
    let renewals = 0
    signer.script.renew = () => (++renewals <= 2 ? Promise.resolve(signer.harvest('renew')) : Promise.reject(navigationError('net::ERR_CONNECTION_RESET')))
    const { egress } = await start(t, { signer, minRenewDelayMs: 60, renewFraction: 0.0001 })
    const first = await egress('kept@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'D' })
    assert.equal(first.status, 200)
    const later = await logged(async lines => {
        const until = Date.now() + 5000
        while (!lines.some(word => /silent-renew failed/.test(word))) {
            if (Date.now() > until) throw new Error('no failed silent renewal:\n' + lines.join('\n'))
            await new Promise(resolve => setTimeout(resolve, 20))
        }
        return lines
    })
    const lines = [...first.lines, ...later]
    assert.ok(lines.some(word => /silent-renew ok/.test(word)), lines.join('\n'))
    assert.deepEqual(said(lines).filter(line => /silent-renew/.test(line)).slice(-1),
        [`silent-renew failed (error) — proxy D, page.goto: net::ERR_CONNECTION_RESET at ${CHAT}/`])
})

test('Qwen2API-byl: a stream that dies on the road after its head is said so on its line and in its error event', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { post } = await start(t, { signer })
    // qwen.ai answers the stream's head and gives a piece of its body — and the connection drops under it.
    const upstream = feedable()
    signer.script.fetch = upstream.fetch
    const { rest, lines: later, opened } = await logged(async lines => {
        const opened = await openRelay(post, 'cut-stream@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'C' })
        const seen = []
        const next = async () => { const event = await opened.next(); seen.push(event); return event }
        assert.equal((await next()).type, 'head', JSON.stringify(seen))
        upstream.push('data: a piece\n\n')
        assert.equal((await next()).type, 'chunk', JSON.stringify(seen))
        // The page's network says what became of the request, by the id the call carried; the call in the page
        // learns no more than "Failed to fetch".
        pageOf(signer).emit('requestfailed', failedRequest('net::ERR_CONNECTION_RESET', upstream.url, upstream.init.headers['x-request-id']))
        upstream.fail(new TypeError('Failed to fetch'))
        const rest = []
        for (let event; (event = await next());) rest.push(event)
        return { rest, opened }
    })
    const lines = [...opened.lines, ...later]
    assert.deepEqual(rest.map(event => event.type), ['error'])
    assert.deepEqual([rest[0].code, rest[0].message], ['egress_failed',
        'In-page request failed (network_error: Failed to fetch). — net::ERR_CONNECTION_RESET chat.qwen.ai/api/v2/chat/completions'])
    assert.deepEqual(said(lines).filter(line => /egress-stream|request POST/.test(line)), [
        'egress-stream /api/v2/chat/completions -> 200 (N ms, 1/16 pages)',
        'egress-stream /api/v2/chat/completions egress_failed (N ms) — proxy C, net::ERR_CONNECTION_RESET chat.qwen.ai/api/v2/chat/completions',
        'request POST /egress -> 200 Nms'
    ], lines.join('\n'))
    assert.equal(pageOf(signer).listenerCount('requestfailed'), 0)
})

test('Qwen2API-byl: a call cut by its own timer is no failure of the road — the browser says net::ERR_ABORTED of it, and the line does not, nor waits for it', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    // A grace far longer than the call may take: were the network waited for here, the call would be held by it.
    const { egress } = await start(t, { signer, failureGraceMs: 3000 })
    // qwen.ai falls silent: the call's timer in the page cuts the request, and the browser reports the cut.
    signer.script.fetch = (url, init) => {
        pageOf(signer).emit('requestfailed', failedRequest('net::ERR_ABORTED', url, init.headers['x-request-id']))
        return new Promise(() => {})
    }
    const since = Date.now()
    const { status, body, lines } = await egress('silent-road@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'C', timeoutMs: 100 })
    assert.ok(Date.now() - since < 2500, 'the call was held for the network')
    assert.deepEqual([status, body.code, body.message], [504, 'egress_timeout', 'In-page request failed (timeout).'])
    assert.deepEqual(said(lines).filter(line => /request POST \/egress/.test(line)),
        ['request POST /egress -> 504 Nms — egress_timeout, proxy C, In-page request failed (timeout).'])
})

test('Qwen2API-byl: a token refresh cut by its own timer is said as the timeout it is — with the proxy’s letter, and no word of the road waited for', { timeout: 10000 }, async t => {
    const signer = fakeBrowser()
    const { egress } = await start(t, { signer, tokenRefreshCircuitMs: 60000, failureGraceMs: 3000 })
    // Every page keeps a token with a minute left: a call renews it first; the refresh's timer in the page cuts it.
    signer.script.storage = keptToken({ leftMs: 60000 })
    signer.script.evaluate = (fn, arg, inSandbox) => (fn.name === 'pageRefreshToken'
        ? { ok: false, status: 0, code: null, reason: 'timeout', tookMs: 100 }
        : inSandbox(fn, arg))
    const since = Date.now()
    const { status, lines } = await egress('slow-auth@example.invalid', { proxy: 'http://proxy.invalid:8080', proxyLabel: 'C' })
    assert.ok(Date.now() - since < 2500, 'the call was held for the network')
    assert.equal(status, 200, 'the call went out on the token there was')
    assert.deepEqual(said(lines).filter(line => /token-refresh/.test(line)), ['token-refresh failed (timeout, N ms) — proxy C'])
    assert.equal(pageOf(signer).listenerCount('requestfailed'), 0)
})

// A page as browser-signin's flow finds it: what it asks of Playwright, answered from one script.
function authPage({ signedIn = false } = {}) {
    const calls = []
    const locator = () => ({
        first: () => locator(),
        waitFor: async () => locator(),
        click: async () => calls.push('click'),
        fill: async () => calls.push('fill'),
        press: async () => calls.push('press'),
        count: async () => 1
    })
    const token = `${b64url({ alg: 'HS256' })}.${b64url({ exp: Math.floor(Date.now() / 1000) + 3600 })}.signature`
    return {
        calls,
        url: () => (signedIn ? `${CHAT}/` : `${CHAT}/auth`),
        async goto() { calls.push('goto'); return { ok: () => true } },
        // A still-valid token only where the profile is signed in: else the form flow.
        async waitForFunction() { if (!signedIn) throw new Error('no token') },
        locator,
        keyboard: { press: async () => calls.push('enter') },
        async waitForURL() { calls.push('left') },
        async content() { return '' },
        async evaluate() { return token }
    }
}

test('Qwen2API-byl: browser-signin’s flow tells of its steps in order, each with the time since the flow began — and of no credential', async () => {
    const page = authPage()
    const steps = []
    const context = { pages: () => [page], cookies: async () => [] }
    const harvested = await signin.signin(context, {
        email: 'who@example.invalid', password: 'hunter2', chatOrigin: CHAT,
        onStep: (name, ms) => steps.push([name, ms])
    })
    assert.equal(harvested.token, await page.evaluate())
    assert.deepEqual(steps.map(([name]) => name), ['begun', '/auth loaded', 'form ready', 'form filled', 'submitted', 'left /auth', 'token read'])
    // The times grow, and the first is the flow's start — a millisecond may pass between the clock's reading and the step.
    assert.ok(steps[0][1] <= 5, JSON.stringify(steps))
    assert.ok(steps.every(([, ms], at) => at === 0 || ms >= steps[at - 1][1]), JSON.stringify(steps))
    // The flow took the password-mode path, typed both fields, submitted and waited for the page to leave /auth.
    assert.equal(page.calls[0], 'goto')
    assert.equal(page.calls.filter(call => call === 'fill').length, 2)
    assert.equal(page.calls.filter(call => call === 'press').length, 'who@example.invalid'.length + 'hunter2'.length)
    assert.ok(page.calls.includes('left'), page.calls.join(','))
    assert.equal(JSON.stringify(steps).includes('hunter2'), false)
    assert.equal(JSON.stringify(steps).includes('who@'), false)
})

test('Qwen2API-byl: a profile still signed in is done in three steps, and a flow told nothing is told nothing', async () => {
    const page = authPage({ signedIn: true })
    const steps = []
    await signin.signin({ pages: () => [page], cookies: async () => [] }, {
        email: 'who@example.invalid', password: 'w', chatOrigin: CHAT, onStep: name => steps.push(name)
    })
    assert.deepEqual(steps, ['begun', '/auth loaded', 'token read'])
    // No step listener: nothing is told, and nothing breaks. Nor does a renewal, which has no steps of its own.
    const context = { pages: () => [authPage({ signedIn: true })], cookies: async () => [] }
    await signin.signin(context, { email: 'who@example.invalid', password: 'w', chatOrigin: CHAT })
    await signin.renew(context, { chatOrigin: CHAT })
})
