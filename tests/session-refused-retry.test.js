// A request whose chats/new was refused as `unauthorized` is not answered with the refusal (Qwen2API-27f, 2026-12-01):
// it is asked again from its start with another account (src/utils/whole-answer-retry.js), the one that refused passed
// over by name (request.js#refusedSessionAccount; the roads' send), under a ceiling, by the age of the request, apart
// from the whole retry's one and from the notice's switches, and never for a request bound to one account or told
// something already. On prod one account out of sixteen cost every request of its turn a 502, for thirteen hours.
//
// Driven through the retry itself, through the whole controllers with the request module's answer planned per call,
// and through the real request module on the road of the pages — the worker a stand-in — so that the account of the
// next request is the rotator's own choice and the refused one is passed over by name.
//
// What the refusal makes of the account is tests/session-refused-cooldown.test.js. Both stand on helpers/refused-session-stand.
const test = require('node:test')
const { describe, it, before, beforeEach, afterEach, after } = test
const assert = require('node:assert/strict')
const stand = require('./helpers/refused-session-stand')
const {
    accountManager, v2sessions, sessionPersistence, registry, worker, workerStub, notHere, requestModule, axios,
    ChatCreationError, DailyLimitNoticeError, unclassifiedFailure,
    createWholeAnswerRetry, setWholeAnswerRetryForTests, WHOLE_ANSWER_RETRY_BUDGET_MS, SESSION_REFUSED_SWITCHES_MAX,
    REFUSED, MAX, PLUS, MESSAGES, sessionOf, accountOf, FIRST, SECOND, THIRD, within, answer, streamOf, rotator, lines, markLines
} = stand
before(stand.init); beforeEach(stand.reset); afterEach(stand.restore); after(stand.close)

// ===================================================================================
// The whole retry's switch for a refused session — the retry itself
// ===================================================================================
describe('the whole retry: a chats/new that threw `upstream_session_unauthorized` has the request asked again, apart from the retry’s one', () => {
    const refusal = () => new ChatCreationError(REFUSED)
    const upstream = () => ({ status: true, response: {}, currentAccount: accountOf(FIRST) })
    const relayBreak = () => Object.assign(new Error('signin-worker egress: egress_failed'), { code: 'ECONNRESET', workerCode: 'egress_failed' })
    /**
     * What each send does, in order: `{ throws }` — the send rejects with it; `{ refuses }` — it answers that
     * refusal; anything else — it answers an upstream. A send past the script answers an upstream.
     */
    const scripted = steps => {
        const calls = []
        const send = async excluded => {
            calls.push([...excluded])
            const step = steps[calls.length - 1]
            if (step?.throws) throw step.throws
            if (step?.refuses) return step.refuses
            return upstream()
        }
        return { send, calls }
    }
    const retryLines = () => lines().filter(line => /整体重试/.test(line))

    it('the request is asked again, and the answer reaches the client: two lines, with the reason and how many switches it took', async () => {
        const { send, calls } = scripted([{ throws: refusal() }])
        const delivered = await createWholeAnswerRetry().run({ send, answer: async () => true, refused: () => assert.fail('not refused') })
        assert.equal(delivered, true)
        assert.equal(calls.length, 2)
        assert.deepEqual(retryLines(), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'info REQUEST 非流式整体重试成功 (原因: session_refused, 1 switch)'
        ])
    })

    it('a stream asks again too, while nothing of it was written — in the stream’s own words', async () => {
        const { send } = scripted([{ throws: refusal() }])
        const delivered = await createWholeAnswerRetry({ streamed: true, spoken: () => false }).run({ send, answer: async () => true, refused: () => {} })
        assert.equal(delivered, true)
        assert.deepEqual(retryLines(), [
            'warn REQUEST 流式整体重试 (原因: session_refused)',
            'info REQUEST 流式整体重试成功 (原因: session_refused, 1 switch)'
        ])
    })

    it('as many switches as accounts refuse, under the ceiling; past it the refusal goes back to the client', async () => {
        setWholeAnswerRetryForTests({ sessionSwitches: SESSION_REFUSED_SWITCHES_MAX })
        const refused = [FIRST, SECOND, THIRD, 'fourth@example.invalid', 'fifth@example.invalid']
        const steps = refused.map(() => ({ throws: refusal() }))
        // Four accounts refuse, the fifth answers: delivered after four switches, the ceiling's number.
        const four = scripted([...steps.slice(0, 4), {}])
        assert.equal(await createWholeAnswerRetry().run({ send: four.send, answer: async () => true, refused: () => {} }), true)
        assert.equal(four.calls.length, 5)
        assert.equal(retryLines().filter(line => line.startsWith('warn')).length, 4)
        assert.equal(retryLines().at(-1), 'info REQUEST 非流式整体重试成功 (原因: session_refused, 4 switches)')
        lines().length = 0
        // Five refuse: the fifth refusal is the client's, after four switches.
        const five = scripted(steps)
        await assert.rejects(createWholeAnswerRetry().run({ send: five.send, answer: async () => true, refused: () => {} }),
            error => error instanceof ChatCreationError && error.code === REFUSED)
        assert.equal(five.calls.length, 5)
        assert.equal(retryLines().filter(line => line.startsWith('warn')).length, 4)
        assert.equal(retryLines().filter(line => line.includes('成功')).length, 0)
    })

    it('the ceiling can be set to none: the refusal is the client’s at once, as it was before', async () => {
        setWholeAnswerRetryForTests({ sessionSwitches: 0 })
        const { send, calls } = scripted([{ throws: refusal() }])
        await assert.rejects(createWholeAnswerRetry().run({ send, answer: async () => true, refused: () => {} }), error => error.code === REFUSED)
        assert.equal(calls.length, 1)
        assert.deepEqual(retryLines(), [])
    })

    it('only while the request is as young as the whole retry asks: a refusal past the budget goes back at once', async () => {
        let clock = 1_000_000
        setWholeAnswerRetryForTests({ now: () => clock })
        const { send, calls } = scripted([{ throws: refusal() }])
        const sendThatTookItsTime = async excluded => {
            clock += WHOLE_ANSWER_RETRY_BUDGET_MS
            return send(excluded)
        }
        await assert.rejects(createWholeAnswerRetry().run({ send: sendThatTookItsTime, answer: async () => true, refused: () => {} }), error => error.code === REFUSED)
        assert.equal(calls.length, 1)
        assert.deepEqual(retryLines(), [])
    })

    it('not for a request bound to one account, nor for a stream that already said something, nor for a client that is gone', async () => {
        const pinned = scripted([{ throws: refusal() }])
        await assert.rejects(createWholeAnswerRetry({ pinned: () => true }).run({ send: pinned.send, answer: async () => true, refused: () => {} }), error => error.code === REFUSED)
        assert.equal(pinned.calls.length, 1)
        const spoken = scripted([{ throws: refusal() }])
        await assert.rejects(createWholeAnswerRetry({ spoken: () => true }).run({ send: spoken.send, answer: async () => true, refused: () => {} }), error => error.code === REFUSED)
        assert.equal(spoken.calls.length, 1)
        const left = scripted([{ throws: refusal() }])
        assert.equal(await createWholeAnswerRetry({ client: { gone: () => true } }).run({ send: left.send, answer: async () => true, refused: () => {} }), false)
        assert.equal(left.calls.length, 1)
        assert.deepEqual(retryLines(), [])
    })

    it('apart from the whole retry’s one: a death of the attempt after a switch still gets it, and the notice after a switch gets its own', async () => {
        // A switch, then the answer breaks under its read: the request's one whole retry, after the switch.
        const broke = scripted([{ throws: refusal() }, {}, {}])
        assert.equal(await createWholeAnswerRetry().run({ send: broke.send, answer: async () => {
            if (broke.calls.length === 2) throw relayBreak()
            return true
        }, refused: () => {} }), true)
        assert.equal(broke.calls.length, 3)
        assert.deepEqual(retryLines(), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'warn REQUEST 非流式整体重试 (原因: upstream_broke, egress_failed)',
            'info REQUEST 非流式整体重试成功 (原因: upstream_broke, egress_failed)'
        ])
        lines().length = 0
        // A switch, then the notice: the notice's own switch, counted as the notice's.
        const notice = scripted([{ throws: refusal() }, {}])
        assert.equal(await createWholeAnswerRetry().run({ send: notice.send, answer: async () => {
            if (notice.calls.length === 2) throw new DailyLimitNoticeError()
            return true
        }, refused: () => {} }), true)
        assert.equal(notice.calls.length, 3)
        assert.deepEqual(retryLines(), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)',
            'info REQUEST 非流式整体重试成功 (原因: daily_limit_notice, 1 switch)'
        ])
    })

    it('nothing else is switched: another category of chats/new, a refusal that climbed out of the answer, a send that is not a request module’s', async () => {
        for (const thrown of [new ChatCreationError('upstream_waf_challenge', 503), new ChatCreationError('v2_session_required', 409), new ChatCreationError(), new Error('other'),
            // The category's code on an error that is not the request module's refusal of a chat: a worker's own, say. Not it.
            Object.assign(new Error('other'), { code: REFUSED })]) {
            lines().length = 0
            const { send, calls } = scripted([{ throws: thrown }])
            await assert.rejects(createWholeAnswerRetry().run({ send, answer: async () => true, refused: () => {} }), error => error === thrown)
            assert.equal(calls.length, 1, thrown.code)
            assert.deepEqual(retryLines(), [], thrown.code)
        }
        // The agent runtime sends inside a turn: a refusal of its send comes out of the answer. The handler's.
        const outOfTheAnswer = scripted([{}, {}])
        await assert.rejects(createWholeAnswerRetry().run({
            send: outOfTheAnswer.send, answer: async () => { throw refusal() }, refused: () => {}
        }), error => error.code === REFUSED)
        assert.equal(outOfTheAnswer.calls.length, 1)
        assert.deepEqual(retryLines(), [])
        // Asked by a handler before it answers a failure itself: not the retry's.
        assert.equal(createWholeAnswerRetry().wants(refusal()), false)
    })

    it('a switch that could not start — the request module refused to send — is answered with the refusal it was made for; by the quota’s word, where the module refuses with it', async () => {
        // No other account to ask: the module's refusal says so. The client reads the session's refusal, as before the switch existed.
        const noAccount = { status: false, response: null, message: '没有可用的账户令牌', failure: unclassifiedFailure(503) }
        const once = scripted([{ throws: refusal() }, { refuses: noAccount }])
        await assert.rejects(createWholeAnswerRetry().run({
            send: once.send, answer: async () => assert.fail('no answer came'), refused: async refusal => assert.fail(`answered with the module's refusal: ${JSON.stringify(refusal)}`)
        }), error => error instanceof ChatCreationError && error.code === REFUSED && error.status === 502)
        assert.equal(once.calls.length, 2)
        assert.deepEqual(retryLines(), ['warn REQUEST 非流式整体重试 (原因: session_refused)'])
        // Every other account out of the model: the quota's 429 with its wait is what the client should read — as the notice's switch answers it.
        const quota = { status: false, response: null, message: 'Today’s limit…', failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 3600 } }
        const byQuota = scripted([{ throws: refusal() }, { refuses: quota }])
        const answered = []
        assert.equal(await createWholeAnswerRetry().run({
            send: byQuota.send, answer: async () => assert.fail('no answer came'), refused: async refusal => { answered.push(refusal) }
        }), false)
        assert.deepEqual(answered, [quota])
        // A first attempt that is refused for want of an account, with no switch under way, is the module's own: as it always was.
        const first = scripted([{ refuses: noAccount }])
        answered.length = 0
        assert.equal(await createWholeAnswerRetry().run({ send: first.send, answer: async () => assert.fail('no answer came'), refused: async refusal => { answered.push(refusal) } }), false)
        assert.deepEqual(answered, [noAccount])
        assert.equal(first.calls.length, 1)
    })
    it('a switch that started is a switch: what the second attempt ends in is answered as that, and not as the refusal the switch was made for', async () => {
        // The second send is made, and its answer breaks under its read: the death gets the whole retry's one, and when that
        // dies too the client reads the death — not the refusal of the account before.
        const broke = scripted([{ throws: refusal() }, {}, { throws: relayBreak() }])
        await assert.rejects(createWholeAnswerRetry().run({
            send: broke.send, answer: async () => { throw relayBreak() }, refused: () => {}
        }), error => error.workerCode === 'egress_failed')
        assert.equal(broke.calls.length, 3)
        assert.deepEqual(retryLines(), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'warn REQUEST 非流式整体重试 (原因: upstream_broke, egress_failed)'
        ])
        lines().length = 0
        // …and when that whole retry is one the module refuses to send — no account —, it is the module's refusal
        // that is answered: the switch had started, and the refusal it was made for is spent with it.
        const noAccount = { status: false, response: null, message: '没有可用的账户令牌', failure: unclassifiedFailure(503) }
        const spent = scripted([{ throws: refusal() }, {}, { refuses: noAccount }])
        const answered = []
        assert.equal(await createWholeAnswerRetry().run({
            send: spent.send, answer: async () => { throw relayBreak() }, refused: async refusal => { answered.push(refusal) }
        }), false)
        assert.equal(spent.calls.length, 3)
        assert.deepEqual(answered, [noAccount], 'the death’s retry refused for want of an account is answered as what it is')
        // …and when the second send started and qwen.ai refused it by a status — completions answered 403 —, that
        // refusal is the client's: not the session's refusal the switch was made for (a reading review of 01.12.2026).
        lines().length = 0
        const onStatus = { status: false, response: null, failure: { rateLimited: false, overloaded: false, status: 502, retryAfter: null }, upstreamStatus: 403 }
        const refusedOnStatus = scripted([{ throws: refusal() }, { refuses: onStatus }])
        answered.length = 0
        assert.equal(await createWholeAnswerRetry().run({
            send: refusedOnStatus.send, answer: async () => assert.fail('no answer came'), refused: async refusal => { answered.push(refusal) }
        }), false)
        assert.deepEqual(answered, [onStatus])
        // …and when it died with a 5xx, whose whole retry finds no account: that refusal for want of an account is the client's too.
        lines().length = 0
        const died = { status: false, response: null, failure: { rateLimited: false, overloaded: false, status: 502, retryAfter: null }, upstreamStatus: 502 }
        const deathThenNone = scripted([{ throws: refusal() }, { refuses: died }, { refuses: noAccount }])
        answered.length = 0
        assert.equal(await createWholeAnswerRetry().run({
            send: deathThenNone.send, answer: async () => assert.fail('no answer came'), refused: async refusal => { answered.push(refusal) }
        }), false)
        assert.deepEqual(answered, [noAccount])
        assert.deepEqual(retryLines(), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'warn REQUEST 非流式整体重试 (原因: upstream_5xx, 502)'
        ])
        // …and when the answer to the second send was the notice, and the notice's switch finds no account: the
        // module's refusal is answered — the session's refusal is spent the moment a send of the switch came back.
        lines().length = 0
        const noticeThenNone = scripted([{ throws: refusal() }, {}, { refuses: noAccount }])
        answered.length = 0
        assert.equal(await createWholeAnswerRetry().run({
            send: noticeThenNone.send, answer: async () => { throw new DailyLimitNoticeError() }, refused: async refusal => { answered.push(refusal) }
        }), false)
        assert.deepEqual(answered, [noAccount])
        assert.deepEqual(retryLines(), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)'
        ])
    })
    it('the ceiling a test sets: none, a negative or a fraction is the ceiling of the code', async () => {
        const five = () => Array.from({ length: 5 }, () => ({ throws: refusal() }))
        for (const asked of [{}, { sessionSwitches: -1 }, { sessionSwitches: 1.5 }, { sessionSwitches: '3' }, { sessionSwitches: NaN }]) {
            lines().length = 0
            setWholeAnswerRetryForTests(asked)
            const script = scripted(five())
            await assert.rejects(createWholeAnswerRetry().run({ send: script.send, answer: async () => true, refused: () => {} }), error => error.code === REFUSED, JSON.stringify(asked))
            assert.equal(script.calls.length, 5, `${JSON.stringify(asked)}: four switches, then the refusal`)
        }
    })
})

// ===================================================================================
// Through the controllers
// ===================================================================================

// The request module's stand-in: the controllers take sendChatRequest as they load. It records what each send
// was given — the accounts it was told to pass over included —, answers `responder` when there is one, and the
// plan after: one account with its frames per call; a call with nothing left is refused as the real one refuses.
const realSendChatRequest = requestModule.sendChatRequest
let sends = []
let responder = null
let upstreamPlan = []
// When set, the stand-in steps aside for the real request module (the tests of the refused account's name).
let throughTheRealOne = false
requestModule.sendChatRequest = async (body, options = {}) => {
    sends.push({ model: body?.model, excluded: [...(options.excludeEmails || [])], pinned: options.currentAccount?.email || null })
    if (throughTheRealOne) return realSendChatRequest(body, options)
    if (responder) {
        const result = responder(body, options, sends.length)
        if (result !== undefined) return result
    }
    const next = upstreamPlan.shift()
    if (!next) return { status: false, response: null, message: '没有可用的账户令牌', failure: unclassifiedFailure(503) }
    return { status: true, response: streamOf(next.frames), currentAccount: next.account, ...(next.extra || {}) }
}
const { handleChatCompletion } = require('../src/controllers/chat')
const { handleAnthropicMessages } = require('../src/controllers/anthropic')

const resOf = stream => ({
    output: '', body: null, headers: {}, statusCode: 200, headersSent: false, writableEnded: false,
    set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
    removeHeader(name) { delete this.headers[name] },
    status(code) { this.statusCode = code; return this },
    write(chunk) { this.headersSent = true; this.output += String(chunk); return true },
    end(chunk = '') { if (chunk) this.output += String(chunk); this.writableEnded = true },
    json(payload) { this.body = payload; this.headersSent = true; this.writableEnded = true; return this },
    flush() {}, flushHeaders() {}
})
const askOpenAI = (res, { stream, model = MAX, request = {} } = {}) => handleChatCompletion({
    body: { model, max_tokens: 64, stream, messages: MESSAGES },
    enable_thinking: false, enable_web_search: false,
    has_tools: false, allowed_tool_names: [], tool_choice: undefined,
    tool_schemas: null, tool_history_calls: [],
    // The request's pictures were uploaded from this account's page, when it has any: its chat is made on it too.
    upload_account: null,
    ...request
}, res)
const askAnthropic = (res, { stream, model = PLUS } = {}) => handleAnthropicMessages({ body: { model, max_tokens: 64, stream, messages: MESSAGES } }, res)
const openaiText = output => String(output).split('\n\n').map(block => /(?:^|\n)data: ([\s\S]+)/.exec(block))
    .filter(match => match && match[1].trim() !== '[DONE]').map(match => JSON.parse(match[1]))
    .map(frame => frame.choices?.[0]?.delta?.content || '').join('')
const anthropicText = output => String(output).split('\n\n').map(block => {
    const data = /(?:^|\n)data: (.+)/.exec(block)
    if (!data) return null
    try { return JSON.parse(data[1]) } catch (_) { return null }
}).filter(event => event?.type === 'content_block_delta').map(event => event.delta?.text || '').join('')
const plan = (...accounts) => { upstreamPlan = accounts.map(account => ({ account, frames: answer('pong') })) }
const refusals = count => { let left = count; return () => { if (left-- > 0) throw new ChatCreationError(REFUSED) } }

describe('through the controllers: the client gets the answer of another account, and never learns of the refusal', () => {
    beforeEach(() => {
        sends = []
        responder = null
        upstreamPlan = []
        throughTheRealOne = false
    })

    for (const [road, stream, ask, text] of [
        ['OpenAI, without a stream', false, res => askOpenAI(res, { stream: false }), res => res.body?.choices?.[0].message.content],
        ['OpenAI, with a stream', true, res => askOpenAI(res, { stream: true }), res => openaiText(res.output)],
        ['Anthropic, without a stream', false, res => askAnthropic(res, { stream: false }), res => (res.body?.content || []).filter(block => block.type === 'text').map(block => block.text).join('')],
        ['Anthropic, with a stream', true, res => askAnthropic(res, { stream: true }), res => anthropicText(res.output)]
    ]) {
        it(`${road}: one account refuses, the next answers`, async () => {
            responder = refusals(1)
            plan(accountOf(SECOND))
            const res = resOf(stream)
            await ask(res)
            // No failure reached the client: no error line of a handler's.
            assert.equal(lines().filter(line => line.startsWith('error')).length, 0, lines().join('\n'))
            assert.equal(sends.length, 2)
            // What the client got, on failure: the response and the lines the app wrote.
            const seen = JSON.stringify({ status: res.statusCode, body: res.body, head: String(res.output || '').slice(0, 400), lines: lines() }, null, 1)
            assert.equal(text(res), 'pong', seen.slice(0, 1800))
            const words = stream ? '流式' : '非流式'
            assert.deepEqual(lines().filter(line => /整体重试/.test(line)), [
                `warn REQUEST ${words}整体重试 (原因: session_refused)`,
                `info REQUEST ${words}整体重试成功 (原因: session_refused, 1 switch)`
            ])
        })
    }

    it('as many as refuse, under the ceiling, and delivered with the count of the switches', async () => {
        responder = refusals(2)
        plan(accountOf(THIRD))
        const res = resOf(false)
        await askOpenAI(res, { stream: false })
        assert.equal(res.body?.choices?.[0].message.content, 'pong')
        assert.equal(sends.length, 3)
        assert.equal(lines().filter(line => line.includes('(原因: session_refused)')).length, 2)
        assert.equal(lines().at(-1), 'info REQUEST 非流式整体重试成功 (原因: session_refused, 2 switches)')
    })

    it('past the ceiling the refusal is the client’s: the 502 of the category, as it always was', async () => {
        setWholeAnswerRetryForTests({ sessionSwitches: 1 })
        responder = refusals(2)
        plan(accountOf(THIRD))
        const res = resOf(false)
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 502)
        assert.equal(res.body?.error?.code, REFUSED)
        assert.equal(sends.length, 2)
        assert.equal(lines().filter(line => line.startsWith('warn REQUEST')).length, 1)
        assert.equal(lines().filter(line => line === 'error CHAT 聊天处理错误').length, 1)
    })

    it('a request bound to the account of its upload is answered with the refusal, as before: one send', async () => {
        responder = refusals(1)
        plan(accountOf(SECOND))
        const res = resOf(false)
        await askOpenAI(res, { stream: false, request: { upload_account: accountOf(FIRST) } })
        assert.equal(res.statusCode, 502)
        assert.equal(sends.length, 1)
        assert.equal(sends[0].pinned, FIRST)
        assert.deepEqual(lines().filter(line => /整体重试/.test(line)), [])
    })

    it('with no other account to ask, the switch cannot start: the client gets the refusal as before — the 502 of the category, not a want of accounts', async () => {
        responder = refusals(1)
        const res = resOf(false)
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 502)
        assert.equal(res.body?.error?.code, REFUSED)
        assert.equal(sends.length, 2, 'the switch was tried: the module was asked for another account, and had none')
        assert.deepEqual(lines().filter(line => /整体重试/.test(line)), ['warn REQUEST 非流式整体重试 (原因: session_refused)'])
    })

    it('every other account out of the model: the client reads the quota’s 429 with its wait, as the notice’s switch answers it', async () => {
        const first = refusals(1)
        const quota = { status: false, response: null, message: 'Today’s limit of the model is reached on every account', failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 3600 } }
        responder = (body, options, call) => (call === 1 ? first() : quota)
        const res = resOf(false)
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(sends.length, 2)
        assert.deepEqual(lines().filter(line => /整体重试/.test(line)), ['warn REQUEST 非流式整体重试 (原因: session_refused)'])
    })
})

describe('through the real request module, on the road of the pages: a refusal the recovery did not mend, and the account passed over by name', () => {
    const first = accountOf(FIRST)
    const second = accountOf(SECOND)
    const third = accountOf(THIRD)
    /**
     * qwen as the worker's pages answer it: chats/new refused — in the body of a 200 — for `refusing` (an address, or
     * several), whatever recovery is made (a reload gives a session, and the call is refused again); accepted for any
     * other account. Completions come from axios (COMPLETIONS_TRANSPORT=axios): what `completions` returns for the
     * call's number — the answer's chunks, or a function that makes its stream (a transport that broke before its
     * first byte, tests/daily-limit-retry.test.js).
     */
    const qwenRefusing = (refusing, t, completions = () => answer('pong')) => {
        const refusingAll = (Array.isArray(refusing) ? refusing : [refusing])
        const chatsNewOn = []
        workerStub.exports.egress = async (email, account, { url, body }) => {
            if (!String(url).endsWith('/chats/new')) throw new Error(`offline test: no egress call to ${url} is scripted`)
            chatsNewOn.push(email)
            const data = refusingAll.includes(email)
                ? { success: false, code: 'unauthorized' }
                : { success: true, data: { id: `chat-${chatsNewOn.length}` } }
            return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), url, redirected: false, cookies: [] }
        }
        t.after(() => { workerStub.exports.egress = () => notHere('egress') })
        const originalPost = axios.post
        let completionsCalls = 0
        axios.post = async () => {
            completionsCalls += 1
            const what = completions(completionsCalls)
            return { status: 200, headers: { 'content-type': 'text/event-stream' }, data: typeof what === 'function' ? what() : streamOf(what) }
        }
        t.after(() => { axios.post = originalPost })
        return chatsNewOn
    }
    /** What the module asked the manager for, with the accounts it was told to pass over. */
    const askedOfTheManager = t => {
        const asked = []
        const getAccount = accountManager.getAccount
        accountManager.getAccount = function (excluded, model) {
            asked.push([...excluded])
            return getAccount.call(this, excluded, model)
        }
        t.after(() => { accountManager.getAccount = getAccount })
        return asked
    }
    const withSessions = (...accounts) => {
        for (const account of accounts) v2sessions.setSession(account.email, sessionOf(`of-${account.email}`))
    }

    beforeEach(() => {
        sends = []
        responder = null
        upstreamPlan = []
        throughTheRealOne = true
    })

    it('two accounts: the first is refused twice, a reload between; the second answers; the second send passes the first over by name', async t => {
        accountManager.accountTokens = [first, second]
        rotator().setAccounts(accountManager.accountTokens)
        withSessions(first, second)
        const chatsNewOn = qwenRefusing(first.email, t)
        const asked = askedOfTheManager(t)
        const res = resOf(false)
        await askOpenAI(res, { stream: false })
        // What became of the request: the lines are read after the escalation's own renewal ended.
        if (sessionPersistence.renewals.has(first.email)) await within(sessionPersistence.renewals.get(first.email), 5000, 'the escalation’s renewal')
        const seen = JSON.stringify({ status: res.statusCode, body: res.body, chatsNewOn, asked, calls: worker.calls, lines: lines(),
            hasSession: v2sessions.sessions.has(first.email), removed: registry.accountRemoved(first.email), browser: v2sessions.browser }, null, 1)
        assert.equal(res.body?.choices?.[0].message.content, 'pong', seen.slice(0, 2500))
        // chats/new: refused, refused again after the reload, made on the other account.
        assert.deepEqual(chatsNewOn, [first.email, first.email, second.email], seen)
        assert.deepEqual(asked, [[], [first.email]], 'the second send passes the first account over by name')
        assert.deepEqual(lines().filter(line => /整体重试/.test(line)), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'info REQUEST 非流式整体重试成功 (原因: session_refused, 1 switch)'
        ])
        // The refusal is on the line it always was, and it is the only error: the client was not told of it.
        assert.equal(lines().filter(line => line === `error CHAT Qwen chat creation failed: category=${REFUSED}, status=502`).length, 1)
        assert.equal(lines().filter(line => line.startsWith('error')).length, 1, seen)
        // What the refusal made of the account is as before the switch (Qwen2API-3ue.2): a reload inside the call, then
        // the escalation to a sign-in in the background — prod's cycle, by one request — and no mark: the session that
        // was refused the second time was a reload's, not a sign-in's.
        assert.deepEqual(worker.calls.renew, [first.email])
        assert.deepEqual(worker.calls.acquire, [first.email])
        assert.equal(rotator().sessionRefusedUntil(first.email), null)
        assert.equal(markLines().length, 0)
    })

    it('the Anthropic road too: the account that refused is passed over by name on the second send', async t => {
        accountManager.accountTokens = [first, second]
        rotator().setAccounts(accountManager.accountTokens)
        withSessions(first, second)
        const chatsNewOn = qwenRefusing(first.email, t)
        const asked = askedOfTheManager(t)
        const res = resOf(false)
        await askAnthropic(res, { stream: false })
        if (sessionPersistence.renewals.has(first.email)) await within(sessionPersistence.renewals.get(first.email), 5000, 'the escalation’s renewal')
        const seen = JSON.stringify({ status: res.statusCode, body: res.body, chatsNewOn, asked, lines: lines() }, null, 1)
        assert.equal((res.body?.content || []).filter(block => block.type === 'text').map(block => block.text).join(''), 'pong', seen.slice(0, 2500))
        assert.deepEqual(chatsNewOn, [first.email, first.email, second.email], seen)
        assert.deepEqual(asked, [[], [first.email]], seen)
        assert.deepEqual(lines().filter(line => /整体重试/.test(line)), [
            'warn REQUEST 非流式整体重试 (原因: session_refused)',
            'info REQUEST 非流式整体重试成功 (原因: session_refused, 1 switch)'
        ])
    })

    // Since Qwen2API-m2o / Qwen2API-jjw (2026-12-01): the sends a handler makes on its own — the Anthropic stream's failover of a break
    // and its switch for the notice, the agent runtime's failover, the empty-output compensation of chat.js — take an account themselves,
    // and the rotator hands back the least recently used one: the account that refused a moment ago, once the whole retry switched away
    // from it. Asked again, it refused again, and the client got the 502 the retry had just spared it. The retry names the accounts
    // (refusedSessions), and each of those sends passes them over with the account it switches from. What the manager was asked, send by
    // send: the retry's own (the account that refused), then the handler's — that account and the one it switches from.
    const SWITCHED_ASKED = [[], [first.email], [second.email, first.email]]
    const brokenStream = () => {
        async function* gen() {
            yield* []
            throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
        }
        const stream = gen()
        stream.on = () => stream
        return stream
    }
    const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
    const NOTICE = "You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue."
    const notice = () => [
        frame({ choices: [{ delta: { phase: 'answer', content: NOTICE, status: null }, finish_reason: null }] }),
        frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n'
    ]
    // Reasoning and nothing else: an answer the handler of chat.js compensates with one more send.
    const reasoningOnly = () => [
        frame({ choices: [{ delta: { phase: 'think', content: 'hm' }, finish_reason: null }] }),
        frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n'
    ]
    // A turn the agent gate accepts.
    const agentAnswer = () => answer('<agent_final>OK</agent_final>')
    // The escalation's sign-in of a refused account runs in the background: the manager and the lines are read once it is over.
    const afterRenewals = async (...emails) => {
        for (const email of emails) {
            if (sessionPersistence.renewals.has(email)) await within(sessionPersistence.renewals.get(email), 5000, 'the escalation’s renewal')
        }
    }

    it('refusedSessions: the accounts that refused, in the order they did — and a copy each time', async t => {
        accountManager.accountTokens = [first, second, third]
        rotator().setAccounts(accountManager.accountTokens)
        withSessions(first, second, third)
        qwenRefusing([first.email, second.email], t)
        const retry = createWholeAnswerRetry()
        retry.refusedSessions().push('nobody@example.invalid')
        assert.deepEqual(retry.refusedSessions(), [], 'nothing refused yet — and a copy: what a handler does with it does not touch the list')
        const delivered = await retry.run({
            send: excluded => realSendChatRequest({ model: MAX, max_tokens: 64, messages: MESSAGES }, { excludeEmails: excluded }),
            answer: async () => true,
            refused: () => assert.fail('not refused')
        })
        await afterRenewals(first.email, second.email)
        const seen = JSON.stringify({ delivered, lines: lines() }, null, 1)
        assert.equal(delivered, true, seen.slice(0, 2500))
        assert.deepEqual(retry.refusedSessions(), [first.email, second.email], seen.slice(0, 2500))
        retry.refusedSessions().push('nobody@example.invalid')
        assert.deepEqual(retry.refusedSessions(), [first.email, second.email], 'a copy')
    })

    it('the Anthropic stream: the failover of a break passes the account that refused over too — the third answers, and the refusal is not the client’s', async t => {
        withSessions(first, second, third)
        // The second account's answer breaks before a byte of it: the stream's failover, its one.
        const chatsNewOn = qwenRefusing(first.email, t, call => (call === 1 ? brokenStream : answer('pong')))
        const asked = askedOfTheManager(t)
        const res = resOf(true)
        await askAnthropic(res, { stream: true })
        await afterRenewals(first.email)
        const seen = JSON.stringify({ status: res.statusCode, head: String(res.output || '').slice(0, 600), chatsNewOn, asked, lines: lines() }, null, 1)
        assert.equal(anthropicText(res.output), 'pong', seen.slice(0, 2500))
        assert.doesNotMatch(res.output, /"type":"error"/, seen.slice(0, 2500))
        // chats/new: refused, refused again after the reload; made on the second, whose answer broke; made on the third.
        assert.deepEqual(chatsNewOn, [first.email, first.email, second.email, third.email], seen)
        assert.deepEqual(asked, SWITCHED_ASKED, seen)
    })

    it('the Anthropic stream: the switch for the daily-limit notice passes the account that refused over too', async t => {
        withSessions(first, second, third)
        // The second account's answer is the notice: the stream switches to another account for the model.
        const chatsNewOn = qwenRefusing(first.email, t, call => (call === 1 ? notice() : answer('pong')))
        const asked = askedOfTheManager(t)
        const res = resOf(true)
        await askAnthropic(res, { stream: true })
        await afterRenewals(first.email)
        const seen = JSON.stringify({ status: res.statusCode, head: String(res.output || '').slice(0, 600), chatsNewOn, asked, lines: lines() }, null, 1)
        assert.equal(anthropicText(res.output), 'pong', seen.slice(0, 2500))
        assert.doesNotMatch(res.output, /"type":"error"/, seen.slice(0, 2500))
        assert.deepEqual(chatsNewOn, [first.email, first.email, second.email, third.email], seen)
        assert.deepEqual(asked, SWITCHED_ASKED, seen)
    })

    it('the agent runtime’s failover: the account that refused is passed over too', async t => {
        withSessions(first, second, third)
        // The second account's turn is the notice: the runtime switches to another account for the model.
        const chatsNewOn = qwenRefusing(first.email, t, call => (call === 1 ? notice() : agentAnswer()))
        const asked = askedOfTheManager(t)
        const res = resOf(true)
        await askOpenAI(res, { stream: true, request: { has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto' } })
        await afterRenewals(first.email)
        const seen = JSON.stringify({ status: res.statusCode, head: String(res.output || '').slice(0, 600), chatsNewOn, asked, lines: lines() }, null, 1)
        assert.match(res.output, /OK/, seen.slice(0, 2500))
        assert.doesNotMatch(res.output, /You've reached/, seen.slice(0, 2500))
        assert.deepEqual(chatsNewOn, [first.email, first.email, second.email, third.email], seen)
        assert.deepEqual(asked, SWITCHED_ASKED, seen)
    })

    for (const stream of [false, true]) {
        it(`the empty-output compensation of chat.js, ${stream ? 'with' : 'without'} a stream: the resend passes the account that refused over too`, async t => {
            withSessions(first, second, third)
            // The second account's answer is reasoning and nothing else: the handler asks once more.
            const chatsNewOn = qwenRefusing(first.email, t, call => (call === 1 ? reasoningOnly() : answer('pong')))
            const asked = askedOfTheManager(t)
            const res = resOf(stream)
            await askOpenAI(res, { stream })
            await afterRenewals(first.email)
            const seen = JSON.stringify({ status: res.statusCode, body: res.body, head: String(res.output || '').slice(0, 600), chatsNewOn, asked, lines: lines() }, null, 1)
            assert.equal(openaiText(res.output) || res.body?.choices?.[0]?.message?.content, 'pong', seen.slice(0, 2500))
            assert.deepEqual(chatsNewOn, [first.email, first.email, second.email, third.email], seen)
            // The compensation names no account of its own: only the one that refused is passed over.
            assert.deepEqual(asked, [[], [first.email], [first.email]], seen)
        })
    }

    it('one account: it is not asked a third time — the switch cannot start, and the client gets the refusal as it was', async t => {
        accountManager.accountTokens = [first]
        rotator().setAccounts(accountManager.accountTokens)
        withSessions(first)
        const chatsNewOn = qwenRefusing(first.email, t)
        const asked = askedOfTheManager(t)
        const res = resOf(false)
        await askOpenAI(res, { stream: false })
        if (sessionPersistence.renewals.has(first.email)) await within(sessionPersistence.renewals.get(first.email), 5000, 'the escalation’s renewal')
        const seen = JSON.stringify({ status: res.statusCode, body: res.body, chatsNewOn, asked, lines: lines() }, null, 1)
        assert.equal(res.statusCode, 502, seen.slice(0, 2500))
        assert.equal(res.body?.error?.code, REFUSED, seen)
        // Refused, refused again after the reload — and the third call would have been the same account: the module asked for none.
        assert.deepEqual(chatsNewOn, [first.email, first.email], seen)
        assert.deepEqual(asked, [[], [first.email]], 'the one account passed over by name on the second send, and nothing left')
        assert.deepEqual(lines().filter(line => /整体重试/.test(line)), ['warn REQUEST 非流式整体重试 (原因: session_refused)'])
    })

    it('a session that is there no more is no refusal of one: the 409 is answered as it was, and nothing is switched', async t => {
        accountManager.accountTokens = [first, second]
        rotator().setAccounts(accountManager.accountTokens)
        // No session for the first account, and its recovery harvests nothing: chats/new is not even made.
        worker.renew = () => null
        const chatsNewOn = qwenRefusing(first.email, t)
        const asked = askedOfTheManager(t)
        const res = resOf(false)
        await askOpenAI(res, { stream: false })
        const seen = JSON.stringify({ status: res.statusCode, body: res.body, chatsNewOn, asked, lines: lines() }, null, 1)
        assert.equal(res.statusCode, 409, seen.slice(0, 2500))
        assert.equal(res.body?.error?.code, 'v2_session_required')
        assert.deepEqual(chatsNewOn, [])
        assert.deepEqual(asked, [[]], 'one send: the request was not asked again')
        assert.deepEqual(lines().filter(line => /整体重试/.test(line)), [])
    })

    it('an error the module did not send names no account — nor one of another category, nor anything that is not an error', () => {
        const refused = new ChatCreationError(REFUSED)
        const other = new ChatCreationError('upstream_waf_challenge', 503)
        assert.equal(requestModule.refusedSessionAccount(refused), null, 'not sent through the module: nothing is kept')
        assert.equal(requestModule.refusedSessionAccount(other), null)
        assert.equal(requestModule.refusedSessionAccount(null), null)
        assert.equal(requestModule.refusedSessionAccount('a string'), null)
        // And nothing of the account stands on the error itself: it is the seam the client's answer is made from.
        assert.deepEqual(Object.keys(refused).sort(), ['code', 'details', 'name', 'publicMessage', 'status'])
    })
})

