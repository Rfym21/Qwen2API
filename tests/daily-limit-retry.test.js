// The daily-limit notice in a stream is held back and never shown; and a request that met it is asked
// again, silently, on another account for the same model (Qwen2API-0mj, commit 3 of 3) — and since
// Qwen2API-jy9 as long as another account is left for the model: one switch per account that gives the
// notice, under a ceiling and by the age of the request.
//
// The recognizer and the mark are tests/daily-limit-notice.test.js. Here: what the client sees, how
// many times qwen is asked, which account is taken the next time, and when there is no next time —
// a client that was already told something, a request bound to one account, the last account, a request
// too old for another switch, a pool whose marks do not take.
//
// Driven through the whole controllers (handleChatCompletion, handleAnthropicMessages), since the
// retry of a request is made by them (utils/whole-answer-retry.js), with the request module's answer
// planned per call. Some go through the real request module, so that the account of the next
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
const { createDailyLimitNoticeWatch, unclassifiedFailure, DAILY_LIMIT_RETRY_LOG, DailyLimitNoticeError, withQuotaWait, describeUpstreamFailure } = upstreamError
const { createWholeAnswerRetry, setWholeAnswerRetryForTests, WHOLE_ANSWER_RETRY_BUDGET_MS, DAILY_LIMIT_SWITCHES_MAX } = require('../src/utils/whole-answer-retry')
const { oneAccountForRequest } = require('../src/utils/chat-helpers')
const { runOpenAIAgentTurn } = require('../src/utils/openai-agent-runtime')
const config = require('../src/config/index.js')
const { logger } = require('../src/utils/logger')
// What the Anthropic handler asks the request module to forget of a reused history prefix.
const invalidatedPrefixes = []
requestModule.invalidateContextPrefix = key => { invalidatedPrefixes.push(key) }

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
  sends.push({
    model: body?.model, excluded: [...(options.excludeEmails || [])], pinned: options.currentAccount?.email || null,
    prefixKey: options.contextPrefixKey ?? null
  })
  if (throughTheRealOne) return realSendChatRequest(body, options)
  if (responder) {
    const result = responder(body, options)
    if (result !== undefined) return result
  }
  const next = upstreamPlan.shift()
  // With nothing left in the plan there is no account to serve the request: said as the real module says it.
  if (!next) {
    return { status: false, response: null, message: "Today's limit of the model is reached on every account; ask again after Retry-After, or switch to another model", failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 3600 } }
  }
  return {
    status: true, response: next.stream ? next.stream() : streamOf(next.frames), currentAccount: next.account,
    ...(next.extra || {})
  }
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
/** The answers of the request, as the plan gives them: the first, the second, the third — one per account, in order. */
const plan = (...answers) => {
  upstreamPlan = answers.map((frames, index) => ({ account: [FIRST, SECOND, THIRD][index], frames }))
}
const modelsMarked = email => [...(accountManager.accountRotator.quotaCooldownUntil.get(email)?.keys() || [])]

/**
 * qwen's two calls as the real request module makes them, answered from the test: chats/new always, and
 * completions by `answer` — given the account it was made on and the call’s number. Records what it was asked.
 */
const stubbingQwen = (answer) => {
  const byToken = Object.fromEntries([FIRST, SECOND, THIRD].map(account => [account.token, account.email]))
  const calls = { chatsNew: 0, completions: [] }
  const originalPost = axios.post
  axios.post = async (url, _payload, requestConfig) => {
    if (String(url).endsWith('/chats/new')) {
      calls.chatsNew += 1
      return { status: 200, headers: {}, data: { success: true, data: { id: `chat-${calls.chatsNew}` } } }
    }
    const bearer = String(requestConfig.headers.Authorization || requestConfig.headers.authorization || '')
    const email = byToken[bearer.replace(/^Bearer /, '')]
    calls.completions.push(email)
    return { status: 200, headers: { 'content-type': 'text/event-stream' }, data: streamOf(answer(email, calls.completions.length)) }
  }
  return { calls, restore: () => { axios.post = originalPost } }
}

before(async () => { await accountManager._initPromise })
beforeEach(() => {
  upstreamPlan = []
  sends = []
  responder = null
  throughTheRealOne = false
  invalidatedPrefixes.length = 0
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
      assert.deepEqual(watch.end(), { notice: true, held: NOTICE })
    }
  })

  it('edge whitespace at the start is allowed, at the end too; inside it is another text', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.push(' \n'), ' \n', 'whitespace alone is written at once — the notice is judged without it')
    assert.equal(watch.push(`${NOTICE}\n`), null, 'the newline after the notice waits for a word that may follow')
    assert.deepEqual(watch.end(), { notice: true, held: `${NOTICE}\n` }, 'the notice, with what it held — never to be written')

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

  it('commit(): what was held comes back, in order, and the watch stays on for the words after the block', () => {
    const watch = createDailyLimitNoticeWatch()
    assert.equal(watch.commit(), '', 'nothing held: nothing comes back, and the watch stays on')
    assert.equal(watch.push("You've reached"), null)
    assert.equal(watch.commit(), "You've reached")
    assert.equal(watch.commit(), '', 'nothing held twice')
    assert.equal(watch.push(NOTICE), null, 'still on: the words after the block are watched')
    assert.deepEqual(watch.end(), { notice: true, held: NOTICE })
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
        // Since Qwen2API-jy9: the delivered line says how many switches it took — one here.
        assert.equal(named(lines, `info REQUEST ${words}成功 (原因: daily_limit_notice, 1 switch)`).length, 1, lines().join('\n'))
        assert.equal(named(lines, `${words}成功`).length, 1, lines().join('\n'))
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

  it('the agent road, every account gives the notice: one switch per account, then the 429 — the request’s own retry is not added on top', async () => {
    // Since Qwen2API-jy9: three accounts, two switches. (Before it: one switch, and the notice on the second
    // account was answered with the 429 while a third account stood by for the model.)
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      const lines = await withLogs(async () => {
        plan(notice(), notice(), notice())
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream, ...AGENT })
        assert.match(stream ? res.output : JSON.stringify(res.body), /insufficient_quota/)
      })
      assert.equal(sends.length, 3, `${stream ? 'stream' : 'no stream'}: the runtime's two switches, and no whole retry after them`)
      assert.equal(named(lines, `(${DAILY_LIMIT_RETRY_LOG}); retrying with a different healthy account`).length, 2, lines().join('\n'))
      // One line of the rotator per notice: the pair is marked where the answer was read, and not again by the switch.
      assert.equal(named(lines, '额度已耗尽，该模型暂停轮询').length, 3, lines().join('\n'))
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
      assert.deepEqual(modelsMarked(SECOND.email), [MAX])
      assert.deepEqual(modelsMarked(THIRD.email), [MAX])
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
        if (stream) {
          // The second answer was the old quota frame, and nothing had been written: a real 429, not one frame of content.
          assert.equal(res.statusCode, 429, 'the failure of the second answer: the old quota frame')
          assert.equal(JSON.parse(res.output).error.type, 'insufficient_quota')
          assert.equal(openaiFrames(res.output).length, 0, 'no answer was delivered')
        } else {
          assert.equal(res.statusCode, 429, 'the failure of the second answer: the old quota frame')
          assert.equal(res.body.choices, undefined, 'no answer was delivered')
        }
      })
      const words = stream ? '流式整体重试' : '非流式整体重试'
      assert.equal(named(lines, `warn REQUEST ${words} (原因: daily_limit_notice)`).length, 1, lines().join('\n'))
      assert.equal(named(lines, `${words}成功`).length, 0, `said as delivered: ${lines().join(' | ')}`)
    }
  })

  it('every account gives the notice: one switch per account, then 429 — the switches end with the pool', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      const words = stream ? '流式整体重试' : '非流式整体重试'
      const lines = await withLogs(async () => {
        plan(notice(), notice(), notice())
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream })
        // Three answers that were the notice, each asked away from; the fourth request is refused — no account for the model.
        assert.equal(sends.length, 4, `${stream ? 'stream' : 'no stream'}: the last notice is asked away from once, and the refusal ends it`)
        // Nothing reached the client, the response is still free: a real 429 with the hour.
        assert.equal(res.statusCode, 429)
        const error = JSON.parse(stream ? res.output : JSON.stringify(res.body)).error
        assert.equal(error.type, 'insufficient_quota')
        assert.equal(error.code, 'insufficient_quota', 'the wire’s native code, whichever catch answered')
        assert.equal(String(res.headers['Retry-After']), String(HOUR))
      })
      assert.equal(named(lines, `warn REQUEST ${words} (原因: daily_limit_notice)`).length, 3, lines().join('\n'))
      assert.equal(named(lines, `${words}成功`).length, 0, 'nothing was delivered')
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
      assert.deepEqual(modelsMarked(SECOND.email), [MAX], 'the second pair is out of rotation too')
      assert.deepEqual(modelsMarked(THIRD.email), [MAX])
    }
  })

  it('no other account for the model: one 429 with Retry-After, no loop (through the request module’s own refusal)', async () => {
    // The other accounts are out of this model already; the refusal of the second request is the rotator's own.
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, null, MAX)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, null, MAX)
    responder = (body, options) => {
      if (sends.length === 1) return undefined
      assert.equal(accountManager.getAccount([], body.model), null, 'the rotator has nobody for the model')
      return { status: false, response: null, message: "Today's limit of the model is reached on every account; ask again after Retry-After, or switch to another model", failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 3600 } }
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

  it('a switch refused for another reason is answered as what it is — not as the notice’s 429', async () => {
    // qwen answered the head of the second request with a 502: the request module hands the refusal on with its
    // own verdict. The second account is healthy; saying "insufficient quota" of it would lie.
    // Since Qwen2API-jy9: the refusal is a death of the notice's switch, and the request's one whole retry is
    // still its own — a third request is made, and refused the same way; the second refusal is answered.
    responder = () => {
      if (sends.length >= 2) {
        return { status: false, response: null, message: 'Unexpected status 502', failure: unclassifiedFailure(502), upstreamStatus: 502 }
      }
    }
    plan(notice())
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 502)
      assert.equal(res.body.error.type, 'upstream_error')
      assert.equal(res.headers['Retry-After'], undefined)
    })
    assert.equal(sends.length, 3, 'the notice, the refused switch, the refused whole retry')
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: upstream_5xx, 502)').length, 1, lines().join('\n'))
    assert.equal(named(lines, '非流式整体重试成功').length, 0)
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
    assert.deepEqual(modelsMarked(SECOND.email), [], 'the healthy account is not marked')
  })

  it('a request older than the retry’s budget is not asked again for the notice: 429', async () => {
    // The whole retry of a death is made only while the request is younger than half of qwen's own time for an
    // answer; the notice's retry is the same request made from its start, and asks the same.
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now })
    try {
      responder = () => { if (sends.length === 1) now += WHOLE_ANSWER_RETRY_BUDGET_MS + 1 }
      plan(notice(), answer('pong'))
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 429)
      assert.equal(sends.length, 1)
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('a client that went away as the answer ended is not asked again for, and is answered nothing', async () => {
    const req = {
      body: { model: MAX, max_tokens: 64, stream: false, messages: MESSAGES },
      enable_thinking: false, enable_web_search: false, has_tools: false, allowed_tool_names: [], upload_account: null
    }
    // The client leaves as the last frame of the answer is read: the notice is on it, whole.
    async function* gen() {
      try { for (const chunk of notice()) yield Buffer.from(chunk) } finally { req.aborted = true }
    }
    const stream = gen()
    stream.on = () => stream
    upstreamPlan = [{ account: FIRST, stream: () => stream }]
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await handleChatCompletion(req, res)
      assert.equal(res.writableEnded, false, 'nothing is answered to a client that left')
      assert.equal(res.body, null)
    })
    assert.equal(sends.length, 1)
    assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, 'and nothing of it is logged as a failure')
  })

  it('the notice inside the legacy <think> wrapper is the notice too — the mode that folds the reasoning into the content', async () => {
    const legacyBefore = config.legacyReasoningInContent
    config.legacyReasoningInContent = true
    try {
      for (const [name, frames] of [
        ['the reasoning came, then the notice as the text', [thinkFrame('The word is pong.'), ...notice()]],
        ['the notice in the reasoning, and no text after it', [thinkFrame(NOTICE), stopFrame(), done]]
      ]) {
        for (const stream of [true, false]) {
          accountManager.accountRotator.reset()
          sends = []
          upstreamPlan = [{ account: FIRST, frames }]
          const res = stream ? streamRes() : jsonRes()
          await askOpenAI(res, { stream })
          if (stream) {
            // In the legacy mode the wrapper is written as it comes, so the stream is committed: the error frame ends it.
            const errors = openaiFrames(res.output).filter(item => item.error)
            assert.equal(errors.length, 1, name)
            assert.equal(errors[0].error.type, 'insufficient_quota', name)
          } else {
            assert.equal(res.statusCode, 429, name)
            assert.equal(res.body.error.type, 'insufficient_quota', name)
          }
          assert.deepEqual(modelsMarked(FIRST.email), [MAX], name)
        }
      }
      // An answer that quotes the notice after its own words is an answer, wrapper or not.
      accountManager.accountRotator.reset()
      upstreamPlan = [{ account: FIRST, frames: answer(`Sure, here it is: "${NOTICE}"`) }]
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200)
      assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
    } finally {
      config.legacyReasoningInContent = legacyBefore
    }
  })

  it('the agent’s switch keeps the history prefix: qwen answered the notice without reading it', async () => {
    plan(notice(), agentAnswer())
    const res = jsonRes()
    await askOpenAI(res, { stream: false, ...AGENT })
    assert.equal(sends.length, 2)
    assert.ok(sends[0].prefixKey, 'the request carries a prefix key of its history')
    assert.equal(sends[1].prefixKey, sends[0].prefixKey, 'the switch re-sends with it: no upload and parse of the history again')
  })

  it('a line break in front of the notice commits the stream: the line break goes out as it always did, the notice does not; marked, the error, no retry', async () => {
    // Whitespace alone is never held — the order of what a round delivers does not change for the notice's sake
    // (the agent-turn corpus of the gate holds that order). The notice was only ever seen starting with its word.
    upstreamPlan = [{ account: FIRST, frames: [answerFrame('\n\n'), ...notice()] }]
    const res = streamRes()
    await askOpenAI(res, { stream: true })
    const frames = openaiFrames(res.output)
    assert.deepEqual(frames.filter(item => Object.hasOwn(item.choices?.[0]?.delta || {}, 'content')).map(item => item.choices[0].delta.content),
      ['\n\n'])
    const errors = frames.filter(item => item.error)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error.type, 'insufficient_quota')
    assert.equal(sends.length, 1)
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('through the real request module: the notice, and every other account already out of the model — the 429 carries the wait of the soonest mark', async () => {
    // The refusal of the second request is the real one here: no account left for the model, said with the wait.
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, 600, MAX)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 3600, MAX)
    const qwen = stubbingQwen(() => notice())
    throughTheRealOne = true
    try {
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        const retryAfter = Number(res.headers['Retry-After'])
        assert.ok(retryAfter > 0 && retryAfter <= 600, `the soonest of the marks, not the notice’s hour: ${retryAfter} s`)
      })
      assert.match(lines().find(line => line.includes('的额度在所有可用账户上已用尽，最早 ')), /最早 \d+ 秒后恢复/)
    } finally {
      qwen.restore()
      throughTheRealOne = false
    }
    assert.deepEqual(qwen.calls.completions, [FIRST.email], 'one request to qwen: the second found no account')
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('through the real request module: a request that finds every account already out of its model — 429 with the wait, and nothing asked of qwen', async () => {
    for (const road of ['openai', 'anthropic']) {
      // The roads ask for different models: the OpenAI one for qwen3.8-max, the Anthropic one for qwen3.7-plus.
      const asked = road === 'openai' ? MAX : PLUS
      accountManager.accountRotator.reset()
      accountManager.accountRotator.recordQuotaExhausted(FIRST.email, 1200, asked)
      accountManager.accountRotator.recordQuotaExhausted(SECOND.email, 1800, asked)
      accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 3600, asked)
      const qwen = stubbingQwen(() => answer('pong'))
      throughTheRealOne = true
      try {
        const lines = await withLogs(async () => {
          const res = jsonRes()
          if (road === 'openai') await askOpenAI(res, { stream: false })
          else await askAnthropic(res, { stream: false })
          assert.equal(res.statusCode, 429, road)
          assert.equal(res.body.error.type, road === 'openai' ? 'insufficient_quota' : 'rate_limit_error', road)
          const retryAfter = Number(res.headers['Retry-After'])
          assert.ok(retryAfter > 0 && retryAfter <= 1200, `${road}: the wait of the soonest mark — ${retryAfter} s`)
        })
        assert.equal(lines().filter(line => line.includes('的额度在所有可用账户上已用尽，最早 ')).length, 1, road)
        assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, `${road}: the limit is qwen’s, not an error of the service`)
      } finally {
        qwen.restore()
        throughTheRealOne = false
      }
      assert.equal(qwen.calls.chatsNew, 0, `${road}: no chat is made`)
      assert.deepEqual(qwen.calls.completions, [], `${road}: nothing is asked of qwen`)
    }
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

  it('stream: every account gives the notice — one switch per account, then the error event', async () => {
    const lines = await withLogs(async () => {
      plan(notice(), notice(), notice())
      const res = streamRes()
      await askAnthropic(res, { stream: true })
      const events = anthropicEvents(res.output)
      assert.equal(events.filter(item => item.event === 'message_start').length, 1)
      assert.equal(anthropicText(res.output), '')
      assert.equal(events.filter(item => item.event === 'error').length, 1)
      assert.equal(events.at(-1).event, 'error')
      assert.equal(events.at(-1).data.error.type, 'rate_limit_error')
    })
    // Three answers that were the notice, each switched away from; the fourth request is refused — no account for
    // the model —, and the notice's error ends the stream.
    assert.equal(sends.length, 4)
    assert.deepEqual(sends[1].excluded, [FIRST.email])
    assert.deepEqual(sends[2].excluded, [SECOND.email])
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
    assert.deepEqual(modelsMarked(THIRD.email), [PLUS])
    assert.equal(named(lines, `(${DAILY_LIMIT_RETRY_LOG})`).length, 3, 'each switch is said once, the last one included — its request is the refusal')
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

  it('the reused history prefix is not forgotten after the notice: qwen answered without reading it', async () => {
    // Any other upstream error may be the stale prefix and is forgotten (tests/chat-challenge.test.js); the
    // notice is not — forgetting it would make every later request upload and parse the whole history again.
    // The notice comes back as an error once the request has no switch left: the ceiling, lowered for the test.
    setWholeAnswerRetryForTests({ switchesMax: 1 })
    try {
      upstreamPlan = [
        { account: FIRST, frames: notice(), extra: { contextPrefixReused: true } },
        { account: SECOND, frames: notice(), extra: { contextPrefixReused: true } }
      ]
      const res = jsonRes()
      await askAnthropic(res, { stream: false })
      assert.equal(res.statusCode, 429)
      assert.equal(sends.length, 2)
      assert.deepEqual(invalidatedPrefixes, [])
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('stream, with tools: the notice followed by a brace the text parser still holds is not the notice — delivered whole', async () => {
    upstreamPlan = [{ account: FIRST, frames: [answerFrame(NOTICE), answerFrame('\n{'), stopFrame(), done] }]
    const res = streamRes()
    await askAnthropic(res, { stream: true, extra: { tools: [{ name: 'get_time', description: 't', input_schema: { type: 'object', properties: {} } }] } })
    const text = anthropicText(res.output)
    assert.ok(text.startsWith(NOTICE), JSON.stringify(text))
    assert.ok(text.includes('{'), 'the brace the parser held came after it')
    assert.equal(anthropicEvents(res.output).filter(item => item.event === 'error').length, 0)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
  })

  it('stream: the round that was the notice is no attempt of the turn gate — the first round judged is the first attempt', async () => {
    // tool_choice=any and prose: the gate rejects the round; the number of the attempt it names is the count
    // of the rounds the model answered, the notice's not among them.
    upstreamPlan = [
      { account: FIRST, frames: notice() },
      { account: SECOND, frames: answer('pong, and no tool at all') },
      { account: SECOND, frames: answer('pong, and no tool at all') }
    ]
    const lines = await withLogs(async () => {
      const res = streamRes()
      await askAnthropic(res, { stream: true, extra: { tool_choice: { type: 'any' }, tools: [{ name: 'get_time', description: 't', input_schema: { type: 'object', properties: {} } }] } })
      assert.equal(anthropicText(res.output), 'pong, and no tool at allpong, and no tool at all')
    })
    assert.equal(sends.length, 3, 'the notice, the prose round the gate rejected, and the correcting round')
    const judged = lines().find(line => line.includes('被拒绝'))
    assert.match(judged, /attempt 1\/3/, judged)
  })

  it('stream: a line break in front of the notice goes out as it always did; the notice does not — marked, the error event, no switch', async () => {
    upstreamPlan = [{ account: FIRST, frames: [answerFrame('\n\n'), ...notice()] }]
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    assert.equal(anthropicText(res.output), '\n\n')
    const errors = anthropicEvents(res.output).filter(item => item.event === 'error')
    assert.equal(errors.length, 1)
    assert.equal(errors[0].data.error.type, 'rate_limit_error')
    assert.equal(sends.length, 1)
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('stream: text held as a start of the notice is written before a block of another kind that opens after it — in order', async () => {
    // The watch holds "You've reached"; a thinking block opens before the text goes on: the held words go out
    // first, and the block does not get ahead of them. (Phases do not go back from answer to thinking in
    // practice; the order is what is pinned here, not the shape.)
    const start = "You've reached"
    upstreamPlan = [{ account: FIRST, frames: [answerFrame(start), thinkFrame('and so on.'), answerFrame(' that.'), stopFrame(), done] }]
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    const blocks = anthropicEvents(res.output)
      .filter(item => item.event === 'content_block_start')
      .map(item => item.data.content_block.type)
    assert.deepEqual(blocks, ['text', 'thinking', 'text'])
    assert.equal(anthropicText(res.output), `${start} that.`)
    assert.equal(sends.length, 1)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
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

// ===================================================================================
describe('the account of a request with pictures is taken for the request’s model', () => {
  it('oneAccountForRequest(model): an account out of another model’s limit uploads; without a model a per-model mark keeps nobody out', () => {
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email, null, MAX)
    assert.equal(oneAccountForRequest(PLUS).get().email, FIRST.email, 'its qwen3.7-plus is intact')
    accountManager.accountRotator.reset()
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email, null, MAX)
    assert.equal(oneAccountForRequest(MAX).get().email, SECOND.email)
    accountManager.accountRotator.reset()
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email, null, MAX)
    assert.equal(oneAccountForRequest().get().email, FIRST.email, 'without a model: the per-model mark keeps nobody out, as before the marks')
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email)
    accountManager.accountRotator.reset()
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email)
    assert.equal(oneAccountForRequest().get().email, SECOND.email, 'a whole-account mark does')
  })
})

// ===================================================================================
describe('the request’s retry for the notice, asked of the retry itself', () => {
  it('a client that went away with the answer: the handler lets the error out, run asks nothing again and answers nothing', async () => {
    let gone = false
    const retry = createWholeAnswerRetry({ client: { gone: () => gone }, spoken: () => false })
    let sends = 0
    let answered = false
    // The handler's question first, while the client is there: the error goes out to run, not to the handler's own answer.
    assert.equal(retry.wants(new DailyLimitNoticeError()), true)
    const result = await retry.run({
      send: async () => { sends += 1; return { status: true, response: {} } },
      answer: async () => { gone = true; throw new DailyLimitNoticeError() },
      refused: async () => { answered = true }
    })
    assert.equal(result, false)
    assert.equal(sends, 1, 'asked once: nothing is asked for a client that left')
    assert.equal(answered, false, 'and nothing is answered')
  })

  it('with the client already gone the handler lets the error out too — nothing is the handler’s to answer, whatever else', () => {
    // Gone outweighs the rest: the stream shown, the request bound to one account — none of it is answered now.
    const retry = createWholeAnswerRetry({ client: { gone: () => true }, spoken: () => true, pinned: () => true })
    assert.equal(retry.wants(new DailyLimitNoticeError()), true)
    assert.equal(retry.wants(Object.assign(new Error('other side closed'), { code: 'ECONNRESET' })), true, 'as for a death')
  })
})

// ===================================================================================
describe('Qwen2API-jy9: the notice is switched while another account is left for the model', () => {
  const AGENT = { tools: true }
  const wordsOf = stream => (stream ? '流式整体重试' : '非流式整体重试')
  /** An answer whose connection goes under its reader before a frame: the mid-stream break of tests/anthropic-midstream-failover.test.js. */
  const brokenStream = () => {
    async function* gen() {
      yield* []
      throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    }
    const stream = gen()
    stream.on = () => stream
    return stream
  }

  it('/v1/chat/completions: the notice twice, then the answer — two switches, and the delivered line says so', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      const lines = await withLogs(async () => {
        plan(notice(), notice(), answer('pong'))
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream })
        const text = stream
          ? openaiFrames(res.output).map(item => item.choices?.[0]?.delta?.content || '').join('')
          : answeredText(res)
        assert.equal(text, 'pong', stream ? 'stream' : 'no stream')
      })
      assert.equal(sends.length, 3)
      const words = wordsOf(stream)
      assert.equal(named(lines, `warn REQUEST ${words} (原因: daily_limit_notice)`).length, 2, lines().join('\n'))
      assert.equal(named(lines, `info REQUEST ${words}成功 (原因: daily_limit_notice, 2 switches)`).length, 1, lines().join('\n'))
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
      assert.deepEqual(modelsMarked(SECOND.email), [MAX])
      assert.deepEqual(modelsMarked(THIRD.email), [])
    }
  })

  it('no stream: the notice, then qwen’s 5xx on the head of the switch — the death still gets the request’s one whole retry', async () => {
    // The switches of the notice and the whole retry are counted apart. Before, the refusal of a switch was
    // answered as it was, and the client got a 502 from a request whose whole retry was unused.
    responder = () => {
      if (sends.length === 2) {
        return { status: false, response: null, message: 'Unexpected status 502', failure: unclassifiedFailure(502), upstreamStatus: 502 }
      }
    }
    const lines = await withLogs(async () => {
      plan(notice(), answer('pong'))
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200)
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3, 'the request, the switch, the whole retry')
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: upstream_5xx, 502)').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'info REQUEST 非流式整体重试成功 (原因: upstream_5xx, 502)').length, 1, lines().join('\n'))
  })

  it('no stream: the whole retry meets the notice — it is switched all the same, the request’s retry spent or not', async () => {
    responder = () => {
      if (sends.length === 1) {
        return { status: false, response: null, message: 'Unexpected status 502', failure: unclassifiedFailure(502), upstreamStatus: 502 }
      }
    }
    const lines = await withLogs(async () => {
      plan(notice(), answer('pong'))
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3, 'the request, the whole retry, the switch')
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: upstream_5xx, 502)').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'info REQUEST 非流式整体重试成功 (原因: daily_limit_notice, 1 switch)').length, 1, lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('no stream: a pool whose marks do not take — the ceiling of switches ends the request, not its budget of age', async () => {
    // The account that answers has no email to mark: the rotator has nobody to keep out, and every switch finds
    // an account again. Thirty-odd rounds are not ridden out here: the ceiling is lowered for the test. The
    // stand-in answers the notice forty times and refuses after that — a ceiling that failed would run to the
    // refusal, and be caught by the count, not by a hang.
    setWholeAnswerRetryForTests({ switchesMax: 2 })
    try {
      let answers = 0
      const accountless = { token: 'nobody-test-token' }
      responder = () => {
        answers += 1
        if (answers > 40) {
          return { status: false, response: null, message: 'no account for the model', failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: HOUR } }
        }
        return { status: true, response: streamOf(notice()), currentAccount: accountless }
      }
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        assert.equal(String(res.headers['Retry-After']), String(HOUR))
      })
      assert.equal(sends.length, 3, 'the request, and two switches: the ceiling')
      assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 2, lines().join('\n'))
      assert.equal(named(lines, '(daily_limit_notice)：账户 unknown').length, 3, 'every answer was the notice')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('no stream: the second switch is not made once the request is as old as the budget — 429', async () => {
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now })
    try {
      responder = () => { if (sends.length === 2) now += WHOLE_ANSWER_RETRY_BUDGET_MS }
      plan(notice(), notice(), answer('pong'))
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 429)
      assert.equal(sends.length, 2, 'the request and one switch; the second notice found the request too old')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('through the real request module: every account gives the notice — three answers, three marks, then the request module’s 429', async () => {
    const qwen = stubbingQwen(() => notice())
    throughTheRealOne = true
    try {
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        const retryAfter = Number(res.headers['Retry-After'])
        assert.ok(retryAfter > 0 && retryAfter <= HOUR, `the wait of the soonest mark: ${retryAfter} s`)
      })
      assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 3, lines().join('\n'))
      assert.equal(named(lines, '非流式整体重试成功').length, 0, lines().join('\n'))
      assert.equal(lines().filter(line => line.includes('的额度在所有可用账户上已用尽，最早 ')).length, 1, lines().join('\n'))
    } finally {
      qwen.restore()
      throughTheRealOne = false
    }
    assert.deepEqual(qwen.calls.completions, [FIRST.email, SECOND.email, THIRD.email], 'each account asked once')
    for (const account of [FIRST, SECOND, THIRD]) assert.deepEqual(modelsMarked(account.email), [MAX])
  })

  it('the agent road: a round that was the notice is no attempt of the model’s — two switches with a budget of two attempts', async () => {
    // Before Qwen2API-jy9 a switch was made from every attempt but the last: with two attempts, the notice on
    // the second account ended the turn with the 429 while a third stood by for the model.
    const before = config.agentTurnMaxAttempts
    config.agentTurnMaxAttempts = 2
    try {
      for (const stream of [true, false]) {
        accountManager.accountRotator.reset()
        sends = []
        plan(notice(), notice(), agentAnswer())
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream, ...AGENT })
        const wire = stream ? res.output : JSON.stringify(res.body)
        assert.match(wire, /OK/, `${stream}: the third account’s answer is delivered`)
        assert.doesNotMatch(wire, /insufficient_quota/)
        assert.equal(sends.length, 3)
      }
    } finally {
      config.agentTurnMaxAttempts = before
    }
  })

  it('the agent road: the last account gives the notice — the 429 carries the wait of the soonest mark, not the notice’s hour', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      // The third account was put out of the model ten minutes ago by another request; the first two give the notice now.
      accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 600, MAX)
      plan(notice(), notice())
      const res = stream ? streamRes() : jsonRes()
      await askOpenAI(res, { stream, ...AGENT })
      // Without a stream the wait is the header; with one the stream is committed, and the wait is in the error frame.
      const retryAfter = stream
        ? openaiFrames(res.output).filter(item => item.error).at(-1)?.error.retry_after
        : Number(res.headers['Retry-After'])
      assert.ok(retryAfter > 0 && retryAfter <= 600, `${stream ? 'stream' : 'no stream'}: the soonest of the marks, not the notice’s hour: ${retryAfter} s`)
      assert.equal(sends.length, 2)
      assert.match(stream ? res.output : JSON.stringify(res.body), /insufficient_quota/)
    }
  })

  it('/v1/messages: the last account gives the notice — the 429 and the error event carry the wait of the soonest mark', async () => {
    // Without a stream, through the real request module: its own refusal, with the wait of the mark another
    // request wrote ten minutes ago.
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 600, PLUS)
    const qwen = stubbingQwen(() => notice())
    throughTheRealOne = true
    try {
      const res = jsonRes()
      await askAnthropic(res, { stream: false })
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'rate_limit_error')
      const retryAfter = Number(res.headers['Retry-After'])
      assert.ok(retryAfter > 0 && retryAfter <= 600, `the soonest of the marks: ${retryAfter} s`)
    } finally {
      qwen.restore()
      throughTheRealOne = false
    }
    assert.deepEqual(qwen.calls.completions, [FIRST.email, SECOND.email], 'two accounts asked; the third request found none')

    // With a stream: the handler's own switch is refused the same way, and the error event says the same.
    accountManager.accountRotator.reset()
    sends = []
    let refused = false
    responder = () => {
      // The request after the third notice: the request module has no account for the model.
      if (sends.length === 4 && !refused) {
        refused = true
        return { status: false, response: null, message: "Today's limit of the model is reached on every account; ask again after Retry-After, or switch to another model", failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 600 } }
      }
    }
    plan(notice(), notice(), notice())
    const streamed = streamRes()
    await askAnthropic(streamed, { stream: true })
    const events = anthropicEvents(streamed.output)
    assert.equal(anthropicText(streamed.output), '')
    assert.equal(events.filter(item => item.event === 'error').length, 1)
    assert.equal(events.at(-1).data.error.type, 'rate_limit_error')
    assert.equal(events.at(-1).data.error.retry_after, 600, 'the wait of the refusal, in the event')
    assert.equal(sends.length, 4)
  })

  it('/v1/messages stream: the second switch is not made once the request is as old as the budget — the error event ends the stream', async () => {
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now })
    try {
      responder = () => { if (sends.length === 2) now += WHOLE_ANSWER_RETRY_BUDGET_MS }
      plan(notice(), notice(), answer('pong'))
      const res = streamRes()
      await askAnthropic(res, { stream: true })
      const events = anthropicEvents(res.output)
      assert.equal(anthropicText(res.output), '')
      assert.equal(events.filter(item => item.event === 'error').length, 1)
      assert.equal(events.at(-1).data.error.type, 'rate_limit_error')
      assert.equal(sends.length, 2, 'the request and one switch; the second notice found the request too old')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('/v1/messages stream: the ceiling of switches — one allowed, and the second notice is the error event', async () => {
    setWholeAnswerRetryForTests({ switchesMax: 1 })
    try {
      plan(notice(), notice(), answer('pong'))
      const res = streamRes()
      await askAnthropic(res, { stream: true })
      const events = anthropicEvents(res.output)
      assert.equal(anthropicText(res.output), '')
      assert.equal(events.filter(item => item.event === 'error').length, 1)
      assert.equal(sends.length, 2)
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('the agent road: the ceiling of switches — one allowed, and the second notice is the 429', async () => {
    setWholeAnswerRetryForTests({ switchesMax: 1 })
    try {
      for (const stream of [true, false]) {
        accountManager.accountRotator.reset()
        sends = []
        plan(notice(), notice(), agentAnswer())
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream, ...AGENT })
        assert.match(stream ? res.output : JSON.stringify(res.body), /insufficient_quota/)
        assert.equal(sends.length, 2, stream ? 'stream' : 'no stream')
      }
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('the agent road: a notice on the last attempt is switched too — the round that replaces it is that attempt again', async () => {
    // tool_choice=required, and prose: the gate rejects the first round and asks for a correcting one; that is the
    // second and last attempt of a budget of two, and it is the notice. No attempt of the model's: it is switched,
    // and the round that answers — a clean call of the declared tool — is the second attempt still.
    const before = config.agentTurnMaxAttempts
    config.agentTurnMaxAttempts = 2
    try {
      const lines = await withLogs(async () => {
        plan(answer('pong, and no tool at all'), notice(), answer('[TOOL CALL]{"name":"get_time","arguments":{}}[END TOOL CALL]'))
        const res = jsonRes()
        await askOpenAI(res, { stream: false, ...AGENT, request: { tool_choice: 'required' } })
        assert.equal(res.statusCode, 200, JSON.stringify(res.body))
        assert.match(JSON.stringify(res.body), /get_time/, 'the call the gate wanted, from the third account')
        assert.doesNotMatch(JSON.stringify(res.body), /insufficient_quota/)
      })
      assert.equal(sends.length, 3, 'the round the gate rejected, the notice, the answer')
      assert.equal(sends[1].pinned, FIRST.email, 'the correcting round stayed on the first account')
      assert.equal(sends[2].pinned, THIRD.email, 'the switch went to the third')
      assert.equal(named(lines, 'Agent attempt 2/2: insufficient_quota (daily_limit_retry); retrying with a different healthy account').length, 1,
        `the notice came on the second and last attempt, and was switched: ${lines().join('\n')}`)
      assert.equal(named(lines, '尝试次数用尽').length, 0, 'no attempt of the budget was spent on it')
      assert.equal(named(lines, `(${DAILY_LIMIT_RETRY_LOG}); retrying with a different healthy account`).length, 1, lines().join('\n'))
    } finally {
      config.agentTurnMaxAttempts = before
    }
  })

  // Since Qwen2API-m2o / Qwen2API-jjw (2026-12-01): the failover passes over the accounts whose session refused the request too
  // (utils/whole-answer-retry.js#refusedSessions) — filled, that list is the subject of tests/session-refused-retry.test.js. Here the
  // one case that is the runtime's own: told to pass an account over, the manager hands it back all the same — it is not switched to.
  it('the agent road: a manager that hands back an account the request was refused by, told to pass it over — the runtime does not switch to it: the notice’s error goes out as it is', async () => {
    const getAccount = accountManager.getAccount
    const asked = []
    accountManager.getAccount = (excluded, model) => { asked.push([...excluded]); return THIRD }
    const sent = []
    try {
      await assert.rejects(runOpenAIAgentTurn(streamOf(notice()), {
        has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto', currentAccount: FIRST, requestBody: { model: MAX, messages: MESSAGES },
        wholeAnswerRetry: { refusedSessions: () => [THIRD.email], takeNoticeSwitch: () => true },
        sendChatRequest: async (body, options) => { sent.push(options); return { status: true, response: streamOf(agentAnswer()), currentAccount: THIRD } }
      }), error => error instanceof DailyLimitNoticeError)
    } finally {
      accountManager.getAccount = getAccount
    }
    assert.deepEqual(asked, [[FIRST.email, THIRD.email]], 'the manager was told to pass over the account that gave the notice, and the one that refused')
    assert.deepEqual(sent, [], 'no switch to an account the request was refused by')
  })

  it('/v1/messages stream: a notice switch and the failover of a mid-stream break are counted apart — a stream gets both', async () => {
    // The first account gives the notice; the second's answer breaks before any block; the third answers.
    plan(notice(), [], answer('pong'))
    upstreamPlan[1] = { account: SECOND, stream: brokenStream }
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    assert.equal(anthropicText(res.output), 'pong')
    const events = anthropicEvents(res.output)
    assert.equal(events.filter(item => item.event === 'message_start').length, 1, 'one message')
    assert.equal(events.filter(item => item.event === 'error').length, 0)
    assert.equal(events.at(-1).event, 'message_stop')
    assert.equal(sends.length, 3)
    assert.deepEqual(sends[1].excluded, [FIRST.email], 'the notice: away from the account that gave it')
    assert.deepEqual(sends[2].excluded, [SECOND.email], 'the break: away from the account that broke')
  })

  // Since Qwen2API-m2o / Qwen2API-jjw (2026-12-01): the stream's own sends — the switch for the notice, the failover of a break — take an
  // account themselves, and the rotator hands back the least recently used one: the account whose session refused this request a moment
  // ago, once the whole retry switched away from it (Qwen2API-27f). Asked again, it refused again — the 502 the retry had just spared the
  // client. So the retry's list is merged into what each send passes over. Where the list is filled — through the real request module —
  // is tests/session-refused-retry.test.js.
  it('/v1/messages stream: both sends pass over the accounts whose session refused the request, besides the one each switches from', async () => {
    for (const [round, first] of [['the notice', notice()], ['a break', null]]) {
      const excluded = []
      const res = streamRes()
      await handleAnthropicStream(res, {
        message_id: 'msg_refused', model: PLUS, hasTools: false, historyToolCalls: [], allowedToolNames: [],
        toolSchemas: null, requestBody: { model: PLUS, messages: MESSAGES }, currentAccount: FIRST,
        accountPinned: false, upstreamOptions: {}, client: null,
        // The request's retry: an account that refused the session is on its list, and the notice has a switch.
        wholeAnswerRetry: { refusedSessions: () => [THIRD.email], takeNoticeSwitch: () => true },
        sendRequest: async (body, options) => {
          excluded.push(options.excludeEmails)
          return { status: true, response: streamOf(answer('pong')), currentAccount: SECOND }
        }
      }, first ? streamOf(first) : brokenStream())
      assert.equal(anthropicText(res.output), 'pong', round)
      assert.deepEqual(excluded, [[FIRST.email, THIRD.email]], `${round}: away from the account it switches from, and from the one that refused`)
    }
  })

  it('/v1/messages stream: a break, then the notice on the account that took over — switched all the same, and the third answers', async () => {
    // The other way round: the break used its one failover, and that is no reason to leave the notice unswitched.
    plan([], notice(), answer('pong'))
    upstreamPlan[0] = { account: FIRST, stream: brokenStream }
    const res = streamRes()
    await askAnthropic(res, { stream: true })
    assert.equal(anthropicText(res.output), 'pong')
    const events = anthropicEvents(res.output)
    assert.equal(events.filter(item => item.event === 'message_start').length, 1, 'one message')
    assert.equal(events.filter(item => item.event === 'error').length, 0)
    assert.equal(events.at(-1).event, 'message_stop')
    assert.equal(sends.length, 3)
    assert.deepEqual(sends[1].excluded, [FIRST.email], 'the break: away from the account that broke')
    assert.deepEqual(sends[2].excluded, [SECOND.email], 'the notice: away from the account that gave it')
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
    assert.deepEqual(modelsMarked(FIRST.email), [], 'a break marks nobody')
  })

  it('/v1/messages stream, asked on its own — no retry of a controller: the same switches, counted from the handler', async () => {
    const accounts = [FIRST, SECOND, THIRD]
    let calls = 0
    const res = streamRes()
    await handleAnthropicStream(res, {
      message_id: 'msg_own', model: PLUS, hasTools: false, historyToolCalls: [], allowedToolNames: [],
      toolSchemas: null, requestBody: { model: PLUS, messages: MESSAGES }, currentAccount: FIRST,
      accountPinned: false, upstreamOptions: {}, client: null,
      sendRequest: async () => {
        calls += 1
        return { status: true, response: streamOf(calls < 2 ? notice() : answer('pong')), currentAccount: accounts[calls] }
      }
    }, streamOf(notice()))
    assert.equal(calls, 2, 'the notice on the first account, and on the second; the third answered')
    assert.equal(anthropicText(res.output), 'pong')
    assert.equal(anthropicEvents(res.output).filter(item => item.event === 'message_start').length, 1)
    assert.equal(anthropicEvents(res.output).at(-1).event, 'message_stop')
  })

  it('takeNoticeSwitch: taken once per call while the request has them — to the ceiling, and to the budget', () => {
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now, switchesMax: 2 })
    try {
      const retry = createWholeAnswerRetry()
      assert.equal(retry.wants(new DailyLimitNoticeError()), true)
      assert.equal(retry.takeNoticeSwitch(), true)
      assert.equal(retry.takeNoticeSwitch(), true)
      assert.equal(retry.takeNoticeSwitch(), false, 'the ceiling')
      assert.equal(retry.wants(new DailyLimitNoticeError()), false, 'and wants says the same')
      // A request that is shown something, or bound to one account, has no switch whatever is left of them.
      const shown = createWholeAnswerRetry({ spoken: () => true })
      assert.equal(shown.wants(new DailyLimitNoticeError()), false)
      const bound = createWholeAnswerRetry({ pinned: () => true })
      assert.equal(bound.wants(new DailyLimitNoticeError()), false)
      // The budget of age: the same one as the whole retry's.
      const young = createWholeAnswerRetry()
      assert.equal(young.takeNoticeSwitch(), true)
      now += WHOLE_ANSWER_RETRY_BUDGET_MS
      assert.equal(young.takeNoticeSwitch(), false, 'as old as the budget')
      // A ceiling that does not cut a pool short: the service runs with sixteen accounts.
      assert.ok(DAILY_LIMIT_SWITCHES_MAX >= 16, String(DAILY_LIMIT_SWITCHES_MAX))
    } finally {
      setWholeAnswerRetryForTests()
    }
    assert.equal(createWholeAnswerRetry().takeNoticeSwitch(), true, 'the default ceiling is back')
  })

  it('withQuotaWait: the notice’s error carries the wait of a quota’s verdict, and nothing else changes it', () => {
    const error = new DailyLimitNoticeError()
    assert.equal(describeUpstreamFailure(error).retryAfter, HOUR)
    assert.equal(withQuotaWait(error, { rateLimited: true, retryAfter: 600 }), error, 'the same error, with the wait on it')
    assert.equal(describeUpstreamFailure(error).retryAfter, 600)
    for (const failure of [null, undefined, unclassifiedFailure(502), { rateLimited: false, retryAfter: 600 }, { rateLimited: true, retryAfter: null }]) {
      const other = new DailyLimitNoticeError()
      assert.equal(withQuotaWait(other, failure), other)
      assert.equal(describeUpstreamFailure(other).retryAfter, HOUR, JSON.stringify(failure))
    }
    assert.equal(describeUpstreamFailure(withQuotaWait(new DailyLimitNoticeError(), { rateLimited: true, retryAfter: 300 })).retryAfter, 300)
    assert.equal(describeUpstreamFailure(withQuotaWait(new DailyLimitNoticeError(), { rateLimited: true, retryAfter: 0 })).retryAfter, HOUR, 'no wait said: the hour')
  })
})
