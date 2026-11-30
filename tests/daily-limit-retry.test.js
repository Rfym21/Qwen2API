// The daily-limit notice in a stream is held back and never shown; and a request that met it is asked
// once more, silently, on another account for the same model (Qwen2API-0mj, commit 3 of 3).
//
// The recognizer and the mark are tests/daily-limit-notice.test.js. Here: what the client sees, how
// many times qwen is asked, which account is taken the second time, and when there is no second time —
// a client that was already told something, a request bound to one account, a second notice on the
// account it switched to, no account left for the model.
//
// Driven through the whole controllers (handleChatCompletion, handleAnthropicMessages), since the
// retry of a request is made by them (utils/whole-answer-retry.js), with the request module's answer
// planned per call. One test goes through the real request module, so that the account of the second
// request is the rotator's own choice and not the test's.
//
// Offline: the accounts are the manager's own, nothing reaches qwen.ai.
const test = require('node:test')
const { describe, it, before, beforeEach, after } = test
const assert = require('node:assert/strict')
const Module = require('node:module')
const axios = require('axios')

process.env.API_KEY = 'daily-limit-retry-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'
process.env.PROXY_URL = ''
process.env.CHAT_RETRY_COUNT = '0'
process.env.CHAT_RETRY_BACKOFF_MS = '0'
process.env.COMPLETIONS_TRANSPORT = 'axios'

// qwen's catalog as the tests of the model map stub it; the stub goes into the require cache first.
const UPSTREAM = [
  { id: 'qwen3.8-max', info: { meta: { chat_type: ['t2t', 'search'], think_skip: { enable: true } } } },
  { id: 'qwen3.7-plus', info: { meta: { chat_type: ['t2t', 'search'], think_skip: { enable: true } } } }
]
const modelsMapPath = require.resolve('../src/models/models-map.js')
const modelsMapStub = new Module(modelsMapPath)
modelsMapStub.filename = modelsMapPath
modelsMapStub.loaded = true
modelsMapStub.exports = { getLatestModels: async () => UPSTREAM }
require.cache[modelsMapPath] = modelsMapStub

const accountManager = require('../src/utils/account')
const AccountRotator = require('../src/utils/account-rotator')
// The controllers capture sendChatRequest at their first require: the stand-in goes in first, and keeps
// the real one for the test that goes through it.
const requestModule = require('../src/utils/request.js')
const realSendChatRequest = requestModule.sendChatRequest
const upstreamError = require('../src/utils/upstream-error')
const { createDailyLimitNoticeWatch, unclassifiedFailure, DAILY_LIMIT_RETRY_LOG } = upstreamError
const { logger } = require('../src/utils/logger')

// --- material ------------------------------------------------------------------------------

const NOTICE = "You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue."
const MAX = 'qwen3.8-max'
const PLUS = 'qwen3.7-plus'
const MESSAGES = [{ role: 'user', content: 'Reply with the single word: pong' }]
const HOUR = 60 * 60
const FIRST = { email: 'first@example.invalid', token: 'first-test-token' }
const SECOND = { email: 'second@example.invalid', token: 'second-test-token' }
const THIRD = { email: 'third@example.invalid', token: 'third-test-token' }

// --- frames --------------------------------------------------------------------------------

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
const thinkFrame = content => frame({ choices: [{ delta: { phase: 'think', content }, finish_reason: null }] })
const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
const done = 'data: [DONE]\n\n'
/** The notice as a stream, in the given pieces; then the end of the answer. */
const notice = (pieces = [NOTICE]) => [...pieces.map(answerFrame), stopFrame(), done]
const answer = content => [answerFrame(content), stopFrame(), done]
/** A turn the agent gate accepts: the final answer in its wrapper. */
const agentAnswer = () => answer('<agent_final>OK</agent_final>')

function streamOf(chunks) {
  async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
  const stream = gen()
  stream.on = () => stream
  return stream
}

// --- the request module's stand-in -----------------------------------------------------------

// What it answers, one { account, frames } per call in order; a call with nothing left in the plan is
// refused, as the real one refuses when it has no account to give.
let upstreamPlan = []
// Every call it got: what the request named, and what the caller asked of it.
let sends = []
// When set, answers the call itself (the second of two, as a rule); the plan is for the rest.
let responder = null
let throughTheRealOne = false
requestModule.sendChatRequest = async (body, options = {}) => {
  sends.push({ model: body?.model, excluded: [...(options.excludeEmails || [])], pinned: options.currentAccount?.email || null })
  if (throughTheRealOne) return realSendChatRequest(body, options)
  if (responder) {
    const result = responder(body, options)
    if (result !== undefined) return result
  }
  const next = upstreamPlan.shift()
  if (!next) return { status: false, response: null, message: 'offline test: no more answers planned', failure: unclassifiedFailure(503) }
  return { status: true, response: streamOf(next.frames), currentAccount: next.account }
}
// The controllers, after the stand-in is in place: they take sendChatRequest as they load.
const { handleAnthropicMessages, handleAnthropicStream } = require('../src/controllers/anthropic')
const { handleChatCompletion } = require('../src/controllers/chat')

// --- responses ------------------------------------------------------------------------------

const jsonRes = () => ({
  statusCode: 200, body: null, headers: {}, headersSent: false, writableEnded: false,
  set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
  removeHeader(name) { delete this.headers[name] },
  status(code) { this.statusCode = code; return this },
  json(payload) { this.body = payload; this.headersSent = true; this.writableEnded = true; return this },
  write(chunk) { this.headersSent = true; this.output = (this.output || '') + String(chunk); return true },
  end(chunk = '') { if (chunk) this.output = (this.output || '') + String(chunk); this.writableEnded = true }
})
const streamRes = () => ({
  output: '', body: null, headers: {}, statusCode: 200, headersSent: false, writableEnded: false,
  set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
  removeHeader(name) { delete this.headers[name] },
  status(code) { this.statusCode = code; return this },
  write(chunk) { this.headersSent = true; this.output += String(chunk); return true },
  end(chunk = '') { if (chunk) this.output += String(chunk); this.writableEnded = true },
  json(payload) { this.headersSent = true; this.output += JSON.stringify(payload); this.writableEnded = true; return this },
  flush() {}, flushHeaders() {}
})
/** OpenAI frames of a stream: the parsed `data: {...}` objects, without [DONE]. */
const openaiFrames = output => String(output).split('\n\n')
  .map(block => /(?:^|\n)?data: ([\s\S]+)/.exec(block))
  .filter(match => match && match[1].trim() !== '[DONE]')
  .map(match => JSON.parse(match[1]))
/** Anthropic events of a stream: { event, data }. */
const anthropicEvents = output => String(output).split('\n\n')
  .map(block => {
    const event = /(?:^|\n)event: (.+)/.exec(block)
    const data = /(?:^|\n)data: (.+)/.exec(block)
    if (!event || !data) return null
    try { return { event: event[1].trim(), data: JSON.parse(data[1]) } } catch (_) { return null }
  })
  .filter(Boolean)
const anthropicText = output => anthropicEvents(output)
  .filter(item => item.event === 'content_block_delta' && item.data.delta?.type === 'text_delta')
  .map(item => item.data.delta.text).join('')
/** What a whole answer said, on either road. */
const answeredText = res => res.body?.choices?.[0]?.message?.content ??
  (res.body?.content || []).filter(block => block.type === 'text').map(block => block.text).join('')

// --- the two roads, as their controllers are asked once the middleware is through ----------------

const askOpenAI = (res, { stream, model = MAX, tools = false, request = {} }) => handleChatCompletion({
  body: { model, max_tokens: 64, stream, messages: MESSAGES },
  enable_thinking: false, enable_web_search: false,
  has_tools: tools, allowed_tool_names: tools ? ['get_time'] : [], tool_choice: tools ? 'auto' : undefined,
  tool_schemas: null, tool_history_calls: [],
  // The request's pictures were uploaded from this account's page, when it has any: its chat is made on it too.
  upload_account: null,
  ...request
}, res)
const askAnthropic = (res, { stream, model = PLUS, extra = {} }) => handleAnthropicMessages({
  body: { model, max_tokens: 64, stream, messages: MESSAGES, ...extra }
}, res)
/** The first answer and the second, as the plan gives them. */
const plan = (first, second) => { upstreamPlan = [{ account: FIRST, frames: first }, { account: SECOND, frames: second }] }
const modelsMarked = email => [...(accountManager.accountRotator.quotaCooldownUntil.get(email)?.keys() || [])]

before(async () => { await accountManager._initPromise })
beforeEach(() => {
  upstreamPlan = []
  sends = []
  responder = null
  throughTheRealOne = false
  accountManager.accountTokens = [FIRST, SECOND, THIRD]
  accountManager.isInitialized = true
  accountManager.accountRotator = new AccountRotator()
  accountManager.accountRotator.setAccounts([FIRST, SECOND, THIRD])
})
after(() => { accountManager.destroy() })

/** Runs `fn` with the logger collected — level, tag, message — and gives back the collector. */
const withLogs = async fn => {
  const taken = { warn: logger.warn, info: logger.info, error: logger.error }
  const lines = []
  for (const level of ['warn', 'info', 'error']) {
    logger[level] = (message, tag = '') => { lines.push(`${level} ${tag} ${String(message)}`) }
  }
  try {
    await fn()
    return () => lines
  } finally {
    Object.assign(logger, taken)
  }
}
const named = (lines, name) => lines().filter(line => line.includes(name))

// ===================================================================================
describe('the watch: the text is held while it is a start of the notice, and given back whole when it stops', () => {
  it('holds every piece while they are the notice’s start; releases all of it, in order, at the first difference', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push("You've"), null)
    assert.equal(watch.push(" reached today's Qwen3.8-Max"), null)
    // The next piece goes past the notice's text: not the notice — everything held comes back at once.
    assert.equal(watch.push(' banner. The word is pong.'), "You've reached today's Qwen3.8-Max banner. The word is pong.")
    // Off from now on: each piece as it went in.
    assert.equal(watch.push(' More.'), ' More.')
    assert.deepEqual(watch.end(), { notice: false, held: '' })
  })

  it('the notice, whole, in one piece and in several, is held to the end and never given back', () => {
    for (const pieces of [[NOTICE], [NOTICE.slice(0, 30), NOTICE.slice(30, 70), NOTICE.slice(70)]]) {
      assert.equal(pieces.join(''), NOTICE)
      const watch = createDailyLimitNoticeWatch()
      for (const piece of pieces) assert.equal(watch.push(piece), null, JSON.stringify(piece))
      assert.deepEqual(watch.end(), { notice: true, held: '' })
    }
  })

  it('edge whitespace at the start is allowed, at the end too; inside it is another text', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push(' \n'), ' \n', 'whitespace alone is written at once — the notice is judged without it')
    assert.equal(watch.push(`${NOTICE}\n`), null)
    assert.deepEqual(watch.end(), { notice: true, held: '' })

    const doubled = createDailyLimitNoticeWatch()
    const where = NOTICE.indexOf('limit. Upgrade')
    assert.equal(doubled.push(NOTICE.slice(0, where + 7)), null)
    assert.equal(doubled.push('  Upgrade'), `${NOTICE.slice(0, where + 7)}  Upgrade`, 'a space more inside is not the notice')
  })

  it('a start of the notice that ends before the notice does is not the notice: written, whole', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push("You've reached today's"), null)
    assert.deepEqual(watch.end(), { notice: false, held: "You've reached today's" })
    // After end: off.
    assert.equal(watch.push('!'), '!')
  })

  it('whitespace alone is never held: it goes out at once, and the watch stays on for the words after it', () => {
    // An answer that opens with a line break keeps it in front of what follows — a tool call, a block —,
    // as it always did (the agent-turn corpus of the gate holds the delivered order).
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push('\n\n'), '\n\n')
    assert.equal(watch.push('  \n'), '  \n')
    assert.equal(watch.push("You've"), null, 'still on: the words after the whitespace are watched')
    assert.deepEqual(watch.end(), { notice: false, held: "You've" })
  })

  it('release(): what was held comes back, in order, and the watch is off from here', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.release(), '', 'nothing held: nothing comes back, and the watch stays on')
    assert.equal(watch.push("You've reached"), null)
    assert.equal(watch.release(), "You've reached")
    assert.equal(watch.release(), '', 'nothing held twice')
    assert.equal(watch.push(NOTICE), NOTICE, 'off: even the notice itself comes back as it went in')
    assert.deepEqual(watch.end(), { notice: false, held: '' })
  })

  it('a text from inside the notice, not at its start, is not held', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push('Upgrade your membership or switch'), 'Upgrade your membership or switch')
    assert.equal(watch.push(' to another model above to continue.'), ' to another model above to continue.')
  })

  it('after a release the watch is off, even for a piece that would have been held', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push('pong'), 'pong')
    assert.equal(watch.push("You've"), "You've")
    assert.deepEqual(watch.end(), { notice: false, held: '' })
  })

  it('an answer that does not begin like the notice is not held at all', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push('pong'), 'pong')
    assert.equal(watch.push('!'), '!')
    assert.deepEqual(watch.end(), { notice: false, held: '' })
  })
})

// ===================================================================================
describe('/v1/chat/completions: the notice is held, and the request is asked again on another account', () => {
  const AGENT = { tools: true }

  for (const stream of [true, false]) {
    it(`${stream ? 'stream' : 'no stream'}: one piece and several — the client gets the other account’s answer, and never the notice`, async () => {
      for (const pieces of [[NOTICE], [NOTICE.slice(0, 20), NOTICE.slice(20, 80), NOTICE.slice(80)]]) {
        assert.equal(pieces.join(''), NOTICE)
        accountManager.accountRotator.reset()
        sends = []
        const lines = await withLogs(async () => {
          plan(notice(pieces), answer('pong'))
          const res = stream ? streamRes() : jsonRes()
          await askOpenAI(res, { stream })
          if (stream) {
            const frames = openaiFrames(res.output)
            const text = frames.map(item => item.choices?.[0]?.delta?.content || '').join('')
            assert.equal(text, 'pong')
            // Not one frame of content while the notice was held: nothing empty, nothing null — the client is
            // told nothing until there is something to tell.
            assert.deepEqual(frames.filter(item => Object.hasOwn(item.choices?.[0]?.delta || {}, 'content')).map(item => item.choices[0].delta.content),
              ['pong'])
            assert.equal(frames.filter(item => item.error).length, 0, 'no error: as far as the client knows there was one answer')
            assert.match(res.output, /data: \[DONE\]/)
            assert.equal(res.writableEnded, true)
          } else {
            assert.equal(res.statusCode, 200)
            assert.equal(answeredText(res), 'pong')
          }
        })
        assert.equal(sends.length, 2, 'asked twice: once for the notice, once for the answer')
        assert.equal(sends[1].pinned, null, 'the second request names no account: the rotator takes one for the model')
        assert.deepEqual(modelsMarked(FIRST.email), [MAX], 'the pair that gave the notice is out of rotation')
        assert.deepEqual(modelsMarked(SECOND.email), [])
        const words = stream ? '流式整体重试' : '非流式整体重试'
        assert.equal(named(lines, `warn REQUEST ${words} (原因: daily_limit_notice)`).length, 1, lines().join('\n'))
        assert.equal(named(lines, `info REQUEST ${words}成功 (原因: daily_limit_notice)`).length, 1, lines().join('\n'))
        assert.equal(named(lines, '(daily_limit_notice)：账户').length, 1, 'one recognition, one line of its own')
      }
    })
  }

  it('stream: the notice on the compensating round is held too — shown to nobody, though the reasoning before it leaves no retry', async () => {
    // The stream's own compensating send (a round of reasoning and no text) met the notice. The reasoning of
    // the first round was shown, so the response is committed and no other account can answer; the notice of
    // the compensating round is still kept from the client, and the pair that gave it is put out of rotation.
    plan([thinkFrame('pong is a word')], notice())
    const res = streamRes()
    await askOpenAI(res, { stream: true })
    const frames = openaiFrames(res.output)
    assert.ok(frames.some(item => item.choices?.[0]?.delta?.reasoning_content === 'pong is a word'), 'the reasoning of the first round was delivered')
    assert.deepEqual(frames.filter(item => Object.hasOwn(item.choices?.[0]?.delta || {}, 'content')).map(item => item.choices[0].delta.content),
      [], 'not a frame of the notice')
    const errors = frames.filter(item => item.error)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error.type, 'insufficient_quota')
    assert.equal(sends.length, 2, 'the first answer and the compensating one; no retry after shown reasoning')
    assert.deepEqual(modelsMarked(SECOND.email), [MAX], 'the account of the compensating round met the limit')
    assert.deepEqual(modelsMarked(FIRST.email), [])
  })

  it('the agent road, with and without a stream: the same, through the switch the agent runtime makes', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      const lines = await withLogs(async () => {
        plan(notice(), agentAnswer())
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream, ...AGENT })
        const wire = stream ? res.output : JSON.stringify(res.body)
        assert.doesNotMatch(wire, /"content":"You've reached/, 'no content carries the notice')
        assert.match(wire, /OK/)
      })
      assert.equal(sends.length, 2, `${stream ? 'stream' : 'no stream'}: one switch, no more`)
      assert.equal(sends[1].pinned, SECOND.email, 'the switch is bound to the replacement account')
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
      assert.deepEqual(modelsMarked(SECOND.email), [])
      assert.equal(named(lines, `(${DAILY_LIMIT_RETRY_LOG}); retrying with a different healthy account`).length, 1, lines().join('\n'))
    }
  })

  it('the agent road, both accounts give the notice: one switch, then the 429 — the request’s own retry is not added on top', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      plan(notice(), notice())
      const res = stream ? streamRes() : jsonRes()
      await askOpenAI(res, { stream, ...AGENT })
      assert.equal(sends.length, 2, `${stream ? 'stream' : 'no stream'}: the runtime's one switch, and no whole retry after it`)
      assert.match(stream ? res.output : JSON.stringify(res.body), /insufficient_quota/)
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
      assert.deepEqual(modelsMarked(SECOND.email), [MAX])
    }
  })

  it('no stream: with reasoning before the notice nothing was shown, so the retry is made all the same', async () => {
    plan([thinkFrame('pong is a word'), ...notice()], answer('pong'))
    const res = jsonRes()
    await askOpenAI(res, { stream: false })
    assert.equal(res.statusCode, 200)
    assert.equal(answeredText(res), 'pong')
    assert.equal(sends.length, 2)
  })

  it('stream: reasoning before the notice — the client was told something, so there is no retry; the error frame follows the reasoning', async () => {
    plan([thinkFrame('The word is pong.'), ...notice()])
    const res = streamRes()
    await askOpenAI(res, { stream: true })
    const frames = openaiFrames(res.output)
    assert.ok(frames.some(item => item.choices?.[0]?.delta?.reasoning_content === 'The word is pong.'), 'the reasoning was delivered')
    assert.equal(frames.map(item => item.choices?.[0]?.delta?.content || '').join(''), '', 'the notice itself is not')
    const errors = frames.filter(item => item.error)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error.type, 'insufficient_quota')
    assert.equal(errors[0].error.retry_after, HOUR)
    assert.equal(sends.length, 1, 'what went out cannot be taken back')
    assert.deepEqual(modelsMarked(FIRST.email), [MAX], 'marked all the same')
  })

  it('an answer that begins like the notice and goes on is delivered whole and in order, and is not the limit', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      const starts = `${NOTICE.slice(0, 64)} — that is how the notice begins; the word you asked for is pong.`
      upstreamPlan = [{ account: FIRST, frames: [answerFrame(starts.slice(0, 40)), answerFrame(starts.slice(40)), stopFrame(), done] }]
      const res = stream ? streamRes() : jsonRes()
      await askOpenAI(res, { stream })
      const text = stream
        ? openaiFrames(res.output).map(item => item.choices?.[0]?.delta?.content || '').join('')
        : answeredText(res)
      assert.equal(text, starts, stream ? 'stream' : 'no stream')
      assert.equal(sends.length, 1)
      assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
    }
  })

  it('a start of the notice on which the answer ends is not the notice: delivered as it is, on both roads', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      const starts = "You've reached today's"
      upstreamPlan = [{ account: FIRST, frames: [answerFrame(starts), stopFrame(), done] }]
      const res = stream ? streamRes() : jsonRes()
      await askOpenAI(res, { stream })
      const text = stream
        ? openaiFrames(res.output).map(item => item.choices?.[0]?.delta?.content || '').join('')
        : answeredText(res)
      assert.equal(text, starts, stream ? 'stream' : 'no stream')
      assert.equal(sends.length, 1)
      assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
    }
  })

  it('a retry whose answer is not delivered is not said as delivered', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      // The second account answers with the old quota frame (tests/upstream-quota-429.test.js): the client gets
      // the failure of that answer, not an answer.
      plan(notice(), [frame({ success: false, data: { code: 'RateLimited', details: "You've reached the upper limit for today's usage." } })])
      const lines = await withLogs(async () => {
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream })
        const wire = stream ? res.output : JSON.stringify(res.body)
        assert.doesNotMatch(wire, /"content":"pong?"/, `${stream ? 'stream' : 'no stream'}: no answer was delivered`)
        assert.match(wire, /insufficient_quota/, `${stream ? 'stream' : 'no stream'}: the failure of the second answer`)
      })
      const words = stream ? '流式整体重试' : '非流式整体重试'
      assert.equal(named(lines, `warn REQUEST ${words} (原因: daily_limit_notice)`).length, 1, lines().join('\n'))
      assert.equal(named(lines, `${words}成功`).length, 0, `said as delivered: ${lines().join(' | ')}`)
    }
  })

  it('both accounts give the notice: one retry, then 429 — never a chain', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      plan(notice(), notice())
      const res = stream ? streamRes() : jsonRes()
      await askOpenAI(res, { stream })
      assert.equal(sends.length, 2, `${stream ? 'stream' : 'no stream'}: the second notice is not asked a third time`)
      // Nothing reached the client, the response is still free: a real 429 with the hour.
      assert.equal(res.statusCode, 429)
      const error = JSON.parse(stream ? res.output : JSON.stringify(res.body)).error
      assert.equal(error.type, 'insufficient_quota')
      assert.equal(String(res.headers['Retry-After']), String(HOUR))
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
      assert.deepEqual(modelsMarked(SECOND.email), [MAX], 'the second pair is out of rotation too')
    }
  })

  it('no other account for the model: one 429 with Retry-After, no loop', async () => {
    // The other accounts are out of this model already; the refusal of the second request is the rotator's own.
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, null, MAX)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, null, MAX)
    responder = (body, options) => {
      if (sends.length === 1) return undefined
      assert.equal(accountManager.getAccount([], body.model), null, 'the rotator has nobody for the model')
      return { status: false, response: null, message: '没有可用的账户令牌', failure: unclassifiedFailure(503) }
    }
    plan(notice())
    const res = jsonRes()
    await askOpenAI(res, { stream: false })
    assert.equal(res.statusCode, 429, 'the notice’s 429, not the refusal’s 503')
    assert.equal(res.body.error.type, 'insufficient_quota')
    assert.equal(String(res.headers['Retry-After']), String(HOUR))
    assert.equal(sends.length, 2)
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('a request bound to one account — its pictures are on it — is not asked again: 429, the pair marked', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      plan(notice())
      const res = stream ? streamRes() : jsonRes()
      await askOpenAI(res, { stream, request: { upload_account: FIRST } })
      assert.equal(sends.length, 1, `${stream ? 'stream' : 'no stream'}: no other account can serve a request with pictures`)
      assert.equal(res.statusCode, 429)
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
    }
  })

  it('through the real request module: the second request is the rotator’s choice for the model — an account marked for ANOTHER model will do', async () => {
    // Three accounts. The second is out of qwen3.7-plus only; for qwen3.8-max it is as good as any.
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, null, PLUS)
    const byToken = Object.fromEntries([FIRST, SECOND, THIRD].map(account => [account.token, account.email]))
    const completions = []
    const originalPost = axios.post
    axios.post = async (url, _payload, requestConfig) => {
      if (String(url).endsWith('/chats/new')) {
        return { status: 200, headers: {}, data: { success: true, data: { id: `chat-${completions.length}` } } }
      }
      const bearer = String(requestConfig.headers.Authorization || requestConfig.headers.authorization || '')
      const account = byToken[bearer.replace(/^Bearer /, '')]
      completions.push(account)
      // The first account gives the notice; whoever is taken next answers.
      const frames = completions.length === 1 ? notice() : answer('pong')
      return { status: 200, headers: { 'content-type': 'text/event-stream' }, data: streamOf(frames) }
    }
    throughTheRealOne = true
    try {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    } finally {
      axios.post = originalPost
    }
    assert.deepEqual(completions, [FIRST.email, SECOND.email],
      'the first request went to the first account; the second, for the model, to the one marked only for another model')
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS], 'its own mark is untouched')
  })
})

// ===================================================================================
describe('/v1/messages: held, and the round made again inside the stream', () => {
  it('no stream: asked again, answered from the other account', async () => {
    const lines = await withLogs(async () => {
      plan(notice(), answer('pong'))
      const res = jsonRes()
      await askAnthropic(res, { stream: false })
      assert.equal(res.statusCode, 200)
      assert.equal(answeredText(res), 'pong')
      assert.equal(res.body.stop_reason, 'end_turn')
    })
    assert.equal(sends.length, 2)
    assert.equal(sends[1].pinned, null)
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 1, lines().join('\n'))
  })

  it('stream: message_start once, no notice, the other account’s text, message_stop — one stream to the client', async () => {
    for (const pieces of [[NOTICE], [NOTICE.slice(0, 50), NOTICE.slice(50)]]) {
      assert.equal(pieces.join(''), NOTICE)
      accountManager.accountRotator.reset()
      sends = []
      const lines = await withLogs(async () => {
        plan(notice(pieces), answer('pong'))
        const res = streamRes()
        await askAnthropic(res, { stream: true })
        const events = anthropicEvents(res.output)
        assert.equal(events.filter(item => item.event === 'message_start').length, 1, 'one message, not two')
        assert.equal(anthropicText(res.output), 'pong')
        assert.doesNotMatch(res.output, /reached today's/, 'the notice never reaches the client')
        assert.equal(events.filter(item => item.event === 'error').length, 0)
        assert.equal(events.at(-1).event, 'message_stop')
        assert.equal(res.writableEnded, true)
      })
      assert.equal(sends.length, 2)
      assert.deepEqual(sends[1].excluded, [FIRST.email], 'the account that gave the notice is left out of the second request')
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
      assert.deepEqual(modelsMarked(SECOND.email), [])
      assert.equal(named(lines, `warn ANTHROPIC Anthropic 流式日限额静默重试 (${DAILY_LIMIT_RETRY_LOG})`).length, 1, lines().join('\n'))
      assert.equal(named(lines, `info ANTHROPIC Anthropic 流式日限额静默重试成功 (${DAILY_LIMIT_RETRY_LOG}_ok)`).length, 1, lines().join('\n'))
    }
  })

  it('stream: reasoning before the notice — a block was shown, so no switch; the error event ends the stream', async () => {
    plan([thinkFrame('The word is pong.'), ...notice()])
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    const events = anthropicEvents(res.output)
    assert.ok(events.some(item => item.event === 'content_block_delta' && item.data.delta?.type === 'thinking_delta'))
    assert.equal(anthropicText(res.output), '', 'the notice itself is not shown')
    const errors = events.filter(item => item.event === 'error')
    assert.equal(errors.length, 1)
    assert.equal(errors[0].data.error.type, 'rate_limit_error')
    assert.equal(errors[0].data.error.retry_after, HOUR)
    assert.equal(sends.length, 1)
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('stream: both accounts give the notice — one switch, then the error event; no third request', async () => {
    const lines = await withLogs(async () => {
      plan(notice(), notice())
      const res = streamRes()
      await askAnthropic(res, { stream: true })
      const events = anthropicEvents(res.output)
      assert.equal(events.filter(item => item.event === 'message_start').length, 1)
      assert.equal(anthropicText(res.output), '')
      assert.equal(events.filter(item => item.event === 'error').length, 1)
      assert.equal(events.at(-1).event, 'error')
    })
    assert.equal(sends.length, 2)
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
    assert.equal(named(lines, `(${DAILY_LIMIT_RETRY_LOG})`).length, 1, 'the switch is said once')
    assert.equal(named(lines, `${DAILY_LIMIT_RETRY_LOG}_ok`).length, 0, 'and not as delivered')
  })

  it('stream: an answer that begins like the notice and goes on is delivered whole, and is not the limit', async () => {
    const starts = `${NOTICE.slice(0, 70)} — is how it begins. pong.`
    upstreamPlan = [{ account: FIRST, frames: [answerFrame(starts.slice(0, 30)), answerFrame(starts.slice(30)), stopFrame(), done] }]
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    assert.equal(anthropicText(res.output), starts)
    assert.equal(sends.length, 1)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
    assert.ok(anthropicEvents(res.output).some(item => item.event === 'message_stop'))
  })

  it('stream: an answer that opens with whitespace keeps it in front of what follows — as it always did', async () => {
    // Whitespace alone is never held, and a block of another kind releases whatever is: the order of what
    // the client gets is the order it always got it in (the agent-turn corpus holds the same for tool calls).
    upstreamPlan = [{
      account: FIRST,
      frames: [answerFrame('\n\n'), thinkFrame('The word is pong.'), answerFrame('pong'), stopFrame(), done]
    }]
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    const blocks = anthropicEvents(res.output)
      .filter(item => item.event === 'content_block_start')
      .map(item => item.data.content_block.type)
    assert.deepEqual(blocks, ['text', 'thinking', 'text'])
    assert.deepEqual(anthropicEvents(res.output)
      .filter(item => item.event === 'content_block_delta' && item.data.delta?.type === 'text_delta')
      .map(item => item.data.delta.text), ['\n\n', 'pong'])
    assert.equal(sends.length, 1)
  })

  it('stream: a start of the notice on which the answer ends is delivered as it is', async () => {
    const starts = "You've reached today's Qwen3.8-Max"
    upstreamPlan = [{ account: FIRST, frames: [answerFrame(starts), stopFrame(), done] }]
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    assert.equal(anthropicText(res.output), starts)
    assert.equal(sends.length, 1)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
    assert.ok(anthropicEvents(res.output).some(item => item.event === 'message_stop'))
  })

  it('stream: a request bound to one account is not switched — the error is the way out', async () => {
    let switched = 0
    const res = streamRes()
    await assert.rejects(handleAnthropicStream(res, {
      message_id: 'msg_bound', model: PLUS, hasTools: false, historyToolCalls: [], allowedToolNames: [],
      toolSchemas: null, requestBody: { model: PLUS, messages: MESSAGES }, currentAccount: FIRST,
      accountPinned: true, upstreamOptions: {}, client: null,
      sendRequest: async () => { switched += 1; return { status: true, response: streamOf(answer('pong')), currentAccount: SECOND } }
    }, streamOf(notice())), error => error.dailyLimitNotice === true)
    assert.equal(switched, 0, 'no other account can serve a request with pictures')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.equal(anthropicText(res.output), '')
  })
})
