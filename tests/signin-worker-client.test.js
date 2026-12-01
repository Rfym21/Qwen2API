const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const axios = require('axios')

// A loopback fake signin-worker exercises the client's HTTP contract: request
// shape, auth header, response parsing and error-code mapping. The client
// resolves config at require time, so each scenario re-requires with a
// controlled SIGNIN_WORKER_URL.
function freshClient(env) {
  const saved = {}
  const keys = ['SIGNIN_WORKER_URL', 'SIGNIN_WORKER_TOKEN', 'SIGNIN_WORKER_TIMEOUT_MS', 'V2_SESSION_MODE',
    'QWEN_CHAT_PROXY_URL', 'PROXY_URL', 'API_KEY']
  for (const key of keys) {
    saved[key] = process.env[key]
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
  for (const mod of ['../src/config', '../src/utils/proxy-helper', '../src/utils/proxy-label', '../src/utils/v2-session-store', '../src/utils/signin-worker-client']) {
    delete require.cache[require.resolve(mod)]
  }
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    for (const mod of ['../src/config', '../src/utils/proxy-helper', '../src/utils/proxy-label', '../src/utils/v2-session-store', '../src/utils/signin-worker-client']) {
      delete require.cache[require.resolve(mod)]
    }
  }
}

const cookies = [
  { name: 'cna', value: 'chat', domain: 'chat.qwen.ai', path: '/', secure: true, httpOnly: false, expires: -1 },
  { name: 'authsess', value: 'auth', domain: 'auth.qwen.ai', path: '/', secure: true, httpOnly: false, expires: -1 }
]

function reply(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

test('signin worker client maps worker responses onto sessions and sign-in errors', async t => {
  const requests = []
  let behavior = 'ok'
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) })
      if (req.url === '/session' && behavior === 'ok') {
        return reply(res, 200, { token: 'worker-token', expiresAt: 1893456000, cookies })
      }
      if (req.url === '/session' && behavior === 'bad_credentials') {
        return reply(res, 401, { code: 'invalid_credentials', message: 'Qwen rejected the credentials.' })
      }
      if (req.url === '/session' && behavior === 'paced') {
        return reply(res, 429, { code: 'signin_paced', message: 'Too many sign-ins are waiting; retry later.', retryAfterMs: 45000 })
      }
      if (req.url === '/renew' && behavior === 'no_profile') {
        return reply(res, 404, { code: 'no_profile', message: 'No persisted profile for this account.' })
      }
      if (req.url === '/renew' && behavior === 'ok') {
        return reply(res, 200, { token: 'renewed-token', expiresAt: 1893456000, cookies })
      }
      if (behavior === 'malformed') {
        return reply(res, 200, { token: '', cookies: [] })
      }
      reply(res, 500, { code: 'browser_error', message: 'boom' })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  t.after(() => new Promise(resolve => server.close(resolve)))

  const restore = freshClient({
    API_KEY: 'offline',
    V2_SESSION_MODE: 'browser',
    QWEN_CHAT_PROXY_URL: 'https://chat.qwen.ai',
    SIGNIN_WORKER_URL: `http://127.0.0.1:${port}`,
    SIGNIN_WORKER_TOKEN: 'shared-secret'
  })
  let client
  try {
    client = require('../src/utils/signin-worker-client')

    const session = await client.acquireSession('a@example.invalid', 'pw123', { proxy: 'http://p:8080' })
    assert.equal(session.token, 'worker-token')
    assert.equal(session.expiresAt, 1893456000)
    assert.deepEqual(requests[0].body, { email: 'a@example.invalid', password: 'pw123', proxy: 'http://p:8080' })
    assert.equal(requests[0].auth, 'Bearer shared-secret')
    const jarCookies = session.jar.getCookiesSync('https://chat.qwen.ai/')
    assert.deepEqual(jarCookies.map(cookie => cookie.key).sort(), ['cna'])
    assert.equal(jarCookies[0].value, 'chat')
    assert.equal(session.jar.getCookiesSync('https://auth.qwen.ai/').length, 1)

    const renewed = await client.renewSession('a@example.invalid', null)
    assert.equal(renewed.token, 'renewed-token')
    assert.equal(requests[1].url, '/renew')
    assert.deepEqual(requests[1].body, { email: 'a@example.invalid', proxy: null })

    behavior = 'bad_credentials'
    await assert.rejects(client.acquireSession('a@example.invalid', 'pw123', null),
      { code: 'signin_rejected', status: 401 })

    behavior = 'no_profile'
    await assert.rejects(client.renewSession('a@example.invalid', null), error => {
      assert.equal(error.code, 'signin_session_lost')
      assert.equal(error.sessionLost, true)
      return true
    })

    behavior = 'malformed'
    await assert.rejects(client.acquireSession('a@example.invalid', 'pw123', null),
      { code: 'signin_upstream_error' })

    // force is what asks the worker for a real sign-in; nothing else changes the body.
    behavior = 'ok'
    await client.acquireSession('a@example.invalid', 'pw123', null, { force: true })
    assert.deepEqual(requests.at(-1).body, { email: 'a@example.invalid', password: 'pw123', proxy: null, force: true })

    // The worker paces full logins (Qwen2API-43a). A refused slot is a
    // retryable "busy": not a dead worker and not a lost profile, so no
    // caller falls back to another full sign-in over it.
    behavior = 'paced'
    await assert.rejects(client.acquireSession('a@example.invalid', 'pw123', null), error => {
      assert.equal(error.code, 'signin_busy')
      assert.equal(error.status, 429)
      assert.equal(error.upstreamStatus, 429)
      assert.equal(error.sessionLost, false)
      assert.equal(error.retryAfterMs, 45000)
      return true
    })
  } finally {
    restore()
  }

  // Worker unreachable: connection refused maps onto the transport error.
  const second = freshClient({
    API_KEY: 'offline',
    V2_SESSION_MODE: 'browser',
    QWEN_CHAT_PROXY_URL: 'https://chat.qwen.ai',
    SIGNIN_WORKER_URL: 'http://127.0.0.1:1'
  })
  try {
    const offline = require('../src/utils/signin-worker-client')
    await assert.rejects(offline.acquireSession('a@example.invalid', 'pw123', null),
      { code: 'signin_transport_error' })
  } finally {
    second()
  }
})

test('a worker call waits in the worker’s login line: the budget is SIGNIN_WORKER_TIMEOUT_MS', async t => {
  // 240 s covers the worker's longest sign-in wait (120 s) plus the browser
  // flow (120 s); below that the app gives up on a sign-in the worker still runs.
  const defaults = freshClient({ API_KEY: 'offline' })
  try {
    assert.equal(require('../src/config').signinWorkerTimeoutMs, 240000)
  } finally {
    defaults()
  }

  const restore = freshClient({ API_KEY: 'offline', SIGNIN_WORKER_TIMEOUT_MS: '9000' })
  try {
    const post = t.mock.method(axios, 'post',
      async () => ({ status: 200, data: { token: 'worker-token', expiresAt: 1893456000, cookies } }))
    const client = require('../src/utils/signin-worker-client')
    await client.acquireSession('a@example.invalid', 'pw123', null)
    await client.renewSession('a@example.invalid', null)
    assert.deepEqual(post.mock.calls.map(call => call.arguments[2].timeout), [9000, 9000])
  } finally {
    restore()
  }
})

test('signin worker client carries egress calls and the forced renewal (Qwen2API-3ue.2)', async t => {
  const requests = []
  let scripted = { status: 200, body: {} }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) })
      reply(res, scripted.status, scripted.body)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))

  const restore = freshClient({
    API_KEY: 'offline',
    V2_SESSION_MODE: 'browser',
    QWEN_CHAT_PROXY_URL: 'https://chat.qwen.ai',
    PROXY_URL: 'http://global:8080',
    SIGNIN_WORKER_URL: `http://127.0.0.1:${server.address().port}`,
    SIGNIN_WORKER_TOKEN: 'shared-secret'
  })
  const realPost = axios.post
  let config
  axios.post = async (url, payload, requestConfig) => {
    config = requestConfig
    return realPost(url, payload, requestConfig)
  }
  t.after(() => { axios.post = realPost })
  try {
    const client = require('../src/utils/signin-worker-client')
    const email = 'a@example.invalid'

    // The call as the page runs it; the account's proxy opens the page.
    scripted = { status: 200, body: {
      status: 401, headers: { 'content-type': 'application/json' }, body: '{"success":false}',
      url: 'https://chat.qwen.ai/api/v2/chats/new', redirected: false, cookies
    } }
    const result = await client.egress(email, { proxy: 'http://p:8080' }, {
      url: '/api/v2/chats/new', headers: { 'content-type': 'application/json' }, body: '{"chatId":""}', timeoutMs: 5000
    })
    assert.deepEqual(result, scripted.body, "qwen.ai's status and body come back as they are")
    assert.deepEqual(requests.at(-1), {
      url: '/egress', auth: 'Bearer shared-secret', body: {
        email, url: '/api/v2/chats/new', method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{"chatId":""}', timeoutMs: 5000, proxy: 'http://p:8080'
      }
    })
    // The HTTP budget is the call, the worker's own budget (which covers a
    // sign-in the account's call may wait behind) and the page's open.
    const { signinWorkerTimeoutMs } = require('../src/config')
    assert.equal(config.timeout, 5000 + signinWorkerTimeoutMs + client.EGRESS_OPEN_MARGIN_MS)
    assert.ok(signinWorkerTimeoutMs >= 120000 + 120000, 'the worker budget covers its longest sign-in wait plus the sign-in itself')

    // No account proxy: the global one applies, as for every worker call.
    await client.egress(email, null, { url: '/api/v2/models', method: 'GET', timeoutMs: 1000 })
    assert.equal(requests.at(-1).body.proxy, 'http://global:8080')
    assert.equal(requests.at(-1).body.method, 'GET')

    // A forced renewal asks the worker for a live reload; the plain one is unchanged.
    scripted = { status: 200, body: { token: 'renewed-token', expiresAt: 1893456000, cookies } }
    const renewed = await client.renewSession(email, null, { force: true })
    assert.equal(renewed.token, 'renewed-token')
    assert.deepEqual(requests.at(-1), { url: '/renew', auth: 'Bearer shared-secret', body: { email, proxy: 'http://global:8080', force: true } })
    await client.renewSession(email, null)
    assert.deepEqual(requests.at(-1).body, { email, proxy: 'http://global:8080' })

    // Worker-side failures keep the worker's own code for the log.
    for (const [status, code, expected] of [
      [504, 'egress_timeout', { code: 'signin_upstream_error', status: 502, workerCode: 'egress_timeout', sessionLost: false }],
      [502, 'page_closed', { code: 'signin_upstream_error', status: 502, workerCode: 'page_closed', sessionLost: false }],
      [422, 'session_expired', { code: 'signin_session_lost', status: 422, workerCode: 'session_expired', sessionLost: true }]
    ]) {
      scripted = { status, body: { code, message: 'scripted' } }
      await assert.rejects(client.egress(email, null, { url: '/api/v2/chats/new' }), error => {
        for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value, `${code}: ${key}`)
        return true
      })
    }

    // An answer that is not an egress result is the worker's fault, not an empty upstream body.
    for (const body of [{ status: 200, body: {} }, { status: '200', body: '', cookies: [] }, { status: 200, body: '' }, { status: 200, body: '', cookies: 'jar' }]) {
      scripted = { status: 200, body }
      await assert.rejects(client.egress(email, null, { url: '/api/v2/chats/new' }), { code: 'signin_upstream_error', status: 502 })
    }

    // A worker that is up but has not answered yet is not "unreachable": the
    // code is the same, the log line is not.
    axios.post = async () => { throw Object.assign(new Error('timeout of 1ms exceeded'), { code: 'ECONNABORTED' }) }
    await assert.rejects(client.egress(email, null, { url: '/api/v2/chats/new' }),
      { code: 'signin_transport_error', status: 502, message: 'Signin worker did not answer in time.' })
    axios.post = async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }
    await assert.rejects(client.egress(email, null, { url: '/api/v2/chats/new' }),
      { code: 'signin_transport_error', status: 502, message: 'Signin worker unreachable.' })
  } finally {
    restore()
  }
})

test('signin worker client carries a streaming egress call, and its failures (Qwen2API-3ue.3)', { timeout: 10000 }, async t => {
  const CHAT = 'https://chat.qwen.ai'
  const requests = []
  let behavior = 'relay'
  let scriptedLine = ''
  let hungUp
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) })
      // The worker's side of the app hanging up, with whether the relay had ended.
      res.on('close', () => hungUp?.(res.writableEnded))
      if (behavior === 'refused') return reply(res, 504, { code: 'egress_timeout', message: 'scripted' })
      if (behavior === 'lost') return reply(res, 404, { code: 'no_profile', message: 'scripted' })
      if (behavior === 'mute') return // took the request, says nothing
      if (behavior === 'line') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        return res.end(`${scriptedLine}\n`)
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write('{"type":"head","status":200,"url":"' + CHAT + '/api/v2/chat/completions","redirected":false,' +
        '"headers":{"content-type":"text/event-stream"},"cookies":[]}\n')
      if (behavior === 'hold') return // the answer is still coming
      if (behavior === 'garbage') return res.end('not an event\n')
      res.write('{"type":"chunk","data":"' + Buffer.from('data: x\n\n').toString('base64') + '"}\n')
      return res.end('{"type":"end","cookies":[{"name":"cna","value":"live","domain":"chat.qwen.ai","path":"/"}]}\n')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }))
  // Resolves once the worker saw its app close the connection.
  const closed = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the app never closed the relay')), 3000)
    hungUp = ended => { clearTimeout(timer); resolve(ended) }
  })

  const restore = freshClient({
    API_KEY: 'offline',
    V2_SESSION_MODE: 'browser',
    QWEN_CHAT_PROXY_URL: CHAT,
    SIGNIN_WORKER_URL: `http://127.0.0.1:${server.address().port}`,
    SIGNIN_WORKER_TOKEN: 'shared-secret'
  })
  const realPost = axios.post
  let httpConfig
  axios.post = async (url, payload, requestConfig) => {
    httpConfig = requestConfig
    return realPost(url, payload, requestConfig)
  }
  t.after(() => { axios.post = realPost })
  try {
    const client = require('../src/utils/signin-worker-client')
    const email = 'a@example.invalid'
    const request = { url: '/api/v2/chat/completions', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 5000 }

    // The call as the page runs it, asked of the worker as a stream.
    behavior = 'relay'
    const relay = await client.egressStream(email, { proxy: 'http://p:8080' }, request)
    assert.deepEqual(requests.at(-1), {
      url: '/egress', auth: 'Bearer shared-secret', body: {
        email, url: '/api/v2/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{}', timeoutMs: 5000, proxy: 'http://p:8080', stream: true
      }
    })
    // Streamed, and on no timer of axios's: the budget is the module's own,
    // and a stream outlives it.
    assert.deepEqual(
      { responseType: httpConfig.responseType, timeout: httpConfig.timeout, maxRedirects: httpConfig.maxRedirects },
      { responseType: 'stream', timeout: 0, maxRedirects: 0 })
    const events = []
    for await (const event of relay.frames) events.push(event)
    assert.deepEqual(events, [
      { type: 'head', status: 200, url: `${CHAT}/api/v2/chat/completions`, redirected: false, headers: { 'content-type': 'text/event-stream' }, cookies: [] },
      { type: 'chunk', data: Buffer.from('data: x\n\n').toString('base64') },
      { type: 'end', cookies: [{ name: 'cna', value: 'live', domain: 'chat.qwen.ai', path: '/' }] }
    ])

    // A refusal to a streamed call is the same SigninError as to any other:
    // the worker's JSON arrives as a stream too, and is read.
    for (const [mode, expected] of [
      ['refused', { code: 'signin_upstream_error', status: 502, workerCode: 'egress_timeout', sessionLost: false }],
      ['lost', { code: 'signin_session_lost', status: 404, workerCode: 'no_profile', sessionLost: true }]
    ]) {
      behavior = mode
      await assert.rejects(client.egressStream(email, null, request), error => {
        for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value, `${mode}: ${key}`)
        return true
      })
    }

    // A line that is not an event is the worker's fault.
    behavior = 'garbage'
    await assert.rejects(async () => {
      for await (const event of (await client.egressStream(email, null, request)).frames) void event
    }, error => {
        // The egress's fault and nobody else's: the caller does not retry it and does not charge it.
        assert.equal(error.code, 'EGRESS_RELAY_MALFORMED')
        assert.equal(error.workerCode, 'relay_malformed')
        assert.equal(error.notAccountFault, true)
        assert.equal(error.message.includes('not an event'), true)
        return true
    })

    // An old worker answers a streamed call with a whole answer; an event out of shape is the same thing.
    for (const [line, detail] of [
      ['{"status":200,"headers":{},"body":"","cookies":[]}', 'not an event'],
      ['{"type":"surprise"}', 'event type surprise'],
      ['{"type":"chunk"}', 'event type chunk'],
      ['{"type":"head","status":"200","headers":{}}', 'event type head']
    ]) {
      behavior = 'line'
      scriptedLine = line
      await assert.rejects(async () => {
        for await (const event of (await client.egressStream(email, null, request)).frames) void event
      }, error => error.workerCode === 'relay_malformed' && error.message.includes(detail))
    }

    // A worker that is up and has not started the relay: given up on in
    // time — and not reported as unreachable.
    behavior = 'mute'
    await assert.rejects(client.egressStream(email, null, request, { budgetMs: 150 }),
      { code: 'signin_transport_error', status: 502, message: 'Signin worker did not answer in time.' })

    // The app cancelling is it closing the connection: a relay it is done
    // reading ends on the worker's side, answer or no answer.
    behavior = 'hold'
    const waiting = closed()
    const unread = await client.egressStream(email, null, request)
    unread.close()
    assert.equal(await waiting, false)
    const reading = closed()
    for await (const event of (await client.egressStream(email, null, request)).frames) {
      if (event.type === 'head') break // what the consumer's "stop" amounts to
    }
    assert.equal(await reading, false)
  } finally {
    restore()
  }
})

test('signin worker client takes the end and error events of a stream qwen.ai refused in the body of a 200 as the worker writes them, and yields the refusal (Qwen2API-qic)', { timeout: 10000 }, async t => {
  // Since Qwen2API-qic the worker says on the stream's last event when its 2xx began as a refusal:
  // the lines signin-worker/server.js#relayEgress writes, to the byte — the same ones
  // tests/signin-worker-egress-stream.test.js checks the worker for. The reader of the relay
  // accepts them and yields what they carry; what it means is the caller's to say.
  const CHAT = 'https://chat.qwen.ai'
  const head = '{"type":"head","status":200,"url":"' + CHAT + '/api/v2/chat/completions","redirected":false,' +
    '"headers":{"content-type":"application/json"},"cookies":[]}'
  const chunk = '{"type":"chunk","data":"' + Buffer.from('{"success":false,"code":"unauthorized"}').toString('base64') + '"}'
  const refused = { type: 'end', cookies: [], refusal: 'unauthorized' }
  const scripted = new Map([
    ['{"type":"end","cookies":[],"refusal":"unauthorized"}', [refused]],
    ['{"type":"end","cookies":[],"refusal":"no_code"}', [{ type: 'end', cookies: [], refusal: 'no_code' }]],
    ['{"type":"error","code":"egress_failed","message":"In-page request failed (network_error: Failed to fetch).","refusal":"unauthorized"}',
      [{ type: 'error', code: 'egress_failed', message: 'In-page request failed (network_error: Failed to fetch).', refusal: 'unauthorized' }]],
    // The same end behind the head and the body it was read off, as the worker always writes them.
    [[head, chunk, '{"type":"end","cookies":[],"refusal":"unauthorized"}'].join('\n'),
      [{ type: 'head', status: 200, url: `${CHAT}/api/v2/chat/completions`, redirected: false, headers: { 'content-type': 'application/json' }, cookies: [] },
        { type: 'chunk', data: Buffer.from('{"success":false,"code":"unauthorized"}').toString('base64') }, refused]]
  ])
  let line = ''
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    return req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.end(`${line}\n`)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }))
  const restore = freshClient({
    API_KEY: 'offline',
    V2_SESSION_MODE: 'browser',
    QWEN_CHAT_PROXY_URL: CHAT,
    SIGNIN_WORKER_URL: `http://127.0.0.1:${server.address().port}`,
    SIGNIN_WORKER_TOKEN: 'shared-secret'
  })
  try {
    const client = require('../src/utils/signin-worker-client')
    const request = { url: '/api/v2/chat/completions', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 5000 }
    for (const [written, expected] of scripted) {
      line = written
      const events = []
      for await (const event of (await client.egressStream('a@example.invalid', null, request)).frames) events.push(event)
      assert.deepEqual(events, expected, written)
    }
  } finally {
    restore()
  }
})

test('Qwen2API-byl: what the worker said of a failure is the error’s message — its first line, masked — and no stub', async t => {
  // Until 2026-12-01 a stub stood here whatever the worker had said, and with it the browser's word
  // of the failure (net::ERR_…) was lost on the way to the app's log.
  const scripted = { message: 'boom' }
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => reply(res, 502, { code: 'egress_failed', ...(scripted.message === null ? {} : { message: scripted.message }) }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const restore = freshClient({
    API_KEY: 'offline',
    V2_SESSION_MODE: 'browser',
    QWEN_CHAT_PROXY_URL: 'https://chat.qwen.ai',
    SIGNIN_WORKER_URL: `http://127.0.0.1:${server.address().port}`
  })
  try {
    const client = require('../src/utils/signin-worker-client')
    const said = async message => {
      scripted.message = message
      let caught
      try { await client.egress('a@example.invalid', null, { url: '/api/v2/chats/new', body: '{}' }) } catch (error) { caught = error }
      assert.equal(caught?.code, 'signin_upstream_error')
      assert.equal(caught.workerCode, 'egress_failed')
      return caught.message
    }
    // The browser's word of the failure, as the worker's own line ends with it.
    const reset = 'In-page request failed (network_error: network error). — net::ERR_CONNECTION_RESET chat.qwen.ai/api/v2/chats/new'
    assert.equal(await said(reset), reset)
    // A navigation's error: the first line, where its net::ERR_… stands — and none of the call log after.
    assert.equal(await said('page.goto: net::ERR_CONNECTION_CLOSED at https://chat.qwen.ai/\nCall log:\n  - navigating to "https://chat.qwen.ai/"'),
      'page.goto: net::ERR_CONNECTION_CLOSED at https://chat.qwen.ai/')
    // Masked again on this side: an address, the credentials of a URL, a Bearer — to its last character that is no space, the
    // bracket with it, as the worker's own mask takes it.
    assert.equal(await said('browserType.launchPersistentContext: net::ERR_PROXY_CONNECTION_FAILED (asked of who@example.invalid through http://user:secret@p.invalid:8080/ as Bearer abc.def.ghi)'),
      'browserType.launchPersistentContext: net::ERR_PROXY_CONNECTION_FAILED (asked of <address> through http://<credential>@p.invalid:8080/ as <credential>')
    assert.equal(await said('a\u0000b\nline two'), 'a b')
    assert.equal((await said('x'.repeat(400))).length, 160)
    // Nothing said — no message, an empty one, one of another type: the stub stands.
    for (const nothing of [null, '', '   ', 42]) assert.equal(await said(nothing), 'Signin worker rejected the request.')
  } finally {
    restore()
  }
})

test('Qwen2API-byl: every call of an account says which proxy it is behind, by the letter `v2-acc.sh state` gives it', async t => {
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      requests.push({ url: req.url, body: JSON.parse(raw) })
      if (req.url === '/egress') return reply(res, 200, {
        status: 200, headers: {}, body: '{}', url: 'https://chat.qwen.ai/api/v2/models', redirected: false, cookies
      })
      reply(res, 200, { token: 'worker-token', expiresAt: 1893456000, cookies })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const env = { API_KEY: 'offline', V2_SESSION_MODE: 'browser', QWEN_CHAT_PROXY_URL: 'https://chat.qwen.ai',
    SIGNIN_WORKER_URL: `http://127.0.0.1:${server.address().port}` }
  const accounts = [
    { email: 'a@example.invalid', proxy: 'http://user:pw@p1.invalid:8080' },
    { email: 'b@example.invalid', proxy: 'http://p1.invalid:8080' },
    { email: 'c@example.invalid', proxy: 'http://p2.invalid:8080' },
    { email: 'd@example.invalid', proxy: null },
    { email: 'e@example.invalid', proxy: 'not a proxy' }
  ]
  const restore = freshClient(env)
  try {
    const client = require('../src/utils/signin-worker-client')
    // Until account.js said where the accounts are read, nothing is said of any proxy: the payloads are as they were.
    await client.renewSession('b@example.invalid', accounts[1])
    assert.deepEqual(requests.at(-1).body, { email: 'b@example.invalid', proxy: 'http://p1.invalid:8080' })
    client.setAccountList(() => accounts)
    // The script's letters: A for the proxy of the first account — credentials do not make it another proxy —, B for the next met.
    await client.renewSession('b@example.invalid', accounts[1])
    assert.deepEqual(requests.at(-1).body, { email: 'b@example.invalid', proxy: 'http://p1.invalid:8080', proxyLabel: 'A' })
    await client.acquireSession('c@example.invalid', 'pw123', accounts[2])
    assert.deepEqual(requests.at(-1).body, { email: 'c@example.invalid', password: 'pw123', proxy: 'http://p2.invalid:8080', proxyLabel: 'B' })
    await client.egress('d@example.invalid', accounts[3], { url: '/api/v2/models', method: 'GET' })
    assert.deepEqual(requests.at(-1).body, {
      email: 'd@example.invalid', url: '/api/v2/models', method: 'GET', headers: {}, timeoutMs: 30000, proxy: null, proxyLabel: 'direct'
    })
    // An address that is no proxy: nothing is said of it.
    await client.egress('e@example.invalid', accounts[4], { url: '/api/v2/models', method: 'GET' })
    assert.equal(Object.hasOwn(requests.at(-1).body, 'proxyLabel'), false)
    // The streamed call too.
    const relay = await client.egressStream('a@example.invalid', accounts[0], { url: '/api/v2/chat/completions', body: '{}' })
    relay.close()
    assert.equal(requests.at(-1).body.proxyLabel, 'A')
    assert.equal(requests.at(-1).body.stream, true)
    assert.equal(requests.at(-1).body.proxy, 'http://user:pw@p1.invalid:8080')
    // A list that cannot be read costs no call: the call goes out, and says nothing.
    client.setAccountList(() => { throw new Error('no list today') })
    await client.renewSession('b@example.invalid', accounts[1])
    assert.deepEqual(requests.at(-1).body, { email: 'b@example.invalid', proxy: 'http://p1.invalid:8080' })
    // No address of any proxy was sent under the letter's name.
    assert.equal(requests.some(request => /invalid:8080/.test(request.body.proxyLabel || '')), false)
  } finally {
    restore()
  }
  // An account without a proxy of its own behind the application's own (PROXY_URL): the script counts no letter for that
  // proxy, so none is made up — the worker will say it was told nothing.
  const global = freshClient({ ...env, PROXY_URL: 'http://global:8080' })
  try {
    const client = require('../src/utils/signin-worker-client')
    client.setAccountList(() => accounts)
    await client.renewSession('d@example.invalid', accounts[3])
    assert.deepEqual(requests.at(-1).body, { email: 'd@example.invalid', proxy: 'http://global:8080' })
  } finally {
    global()
  }
})
