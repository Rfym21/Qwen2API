// The daily-limit notice of qwen arrives as a normal answer: recognized in one place, the pair
// "account + model" put out of rotation for an hour, and — read without a stream — answered 429
// (Qwen2API-0mj, commit 2 of 3).
//
// Caught live on prod, 30.11.2026 11:20:43 UTC, without a stream. A request of qwen3.6-plus (qwen3.8-max
// by the map) that asked for "pong" was answered HTTP 200 with this body (id and created left out):
//
//   {"object":"chat.completion","model":"qwen3.8-max","choices":[{"index":0,"message":{"role":"assistant",
//   "content":"You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another
//   model above to continue."},"finish_reason":"stop"}],"usage":{"prompt_tokens":14,
//   "completion_tokens":26,"total_tokens":40}}
//
// Nothing in it says failure, so the service counted the request a success and kept giving the account
// to the next request of that model. How the notice looks in a stream — one piece or several, with
// reasoning before it or without — was not seen: both are covered here.
//
// In a stream the text is held back while it is still the start of the notice, so the notice never
// reaches the client; the retry on another account is tests/daily-limit-retry.test.js.
//
// Offline: the accounts are the manager's own, nothing reaches qwen.ai.
const test = require('node:test')
const { describe, it, before, beforeEach, after } = test
const assert = require('node:assert/strict')
const Module = require('node:module')

process.env.API_KEY = 'daily-limit-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'
process.env.PROXY_URL = ''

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
// The controllers capture sendChatRequest at their first require: the stand-in goes in first.
const requestModule = require('../src/utils/request.js')
// What the stand-in answers, one { account, stream } per call in order; a call with nothing left in the
// plan is refused, as the real one refuses when it has no account to give.
let upstreamPlan = []
requestModule.sendChatRequest = async (_body, options = {}) => {
  const next = upstreamPlan.shift()
  if (!next) return { status: false, response: null, message: "Today's limit of the model is reached on every account; ask again after Retry-After, or switch to another model", failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 3600 } }
  if (next.account?.email && Array.isArray(options.excludeEmails) && options.excludeEmails.includes(next.account.email)) {
    return { status: false, response: null, message: "Today's limit of the model is reached on every account; ask again after Retry-After, or switch to another model", failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 3600 } }
  }
  return { status: true, response: next.stream(), currentAccount: next.account }
}
const upstreamError = require('../src/utils/upstream-error')
const {
  UpstreamResponseError, isRateLimitError, rateLimitRetryAfterSeconds, describeUpstreamFailure, openAIErrorShape,
  isDailyLimitNotice, isDailyLimitNoticeAnswer, DailyLimitNoticeError, DAILY_LIMIT_NOTICE_LOG,
  DAILY_LIMIT_COOLDOWN_SECONDS
} = upstreamError
const { handleAnthropicMessages } = require('../src/controllers/anthropic')
const { handleStreamResponse, handleNonStreamResponse } = require('../src/controllers/chat')
const { logger } = require('../src/utils/logger')
const { processRequestBody } = require('../src/middlewares/chat-middleware')

// --- material ------------------------------------------------------------------------------

/** Word for word, as the live answer carried it (src/utils/upstream-error.js#DAILY_LIMIT_NOTICE). */
const NOTICE = "You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue."
const MAX = 'qwen3.8-max'
const PLUS = 'qwen3.7-plus'
const MESSAGES = [{ role: 'user', content: 'Reply with the single word: pong' }]
const HOUR = 60 * 60

// --- frames and responses ------------------------------------------------------------------

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
const thinkFrame = content => frame({ choices: [{ delta: { phase: 'think', content }, finish_reason: null }] })
const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
const done = 'data: [DONE]\n\n'
/** The notice as a stream: in the given pieces, then the end of the answer. */
const noticeStream = (pieces = [NOTICE]) => {
  const stream = { frames: [...pieces.map(answerFrame), stopFrame(), done] }
  return stream
}
const answerStream = content => ({ frames: [answerFrame(content), stopFrame(), done] })
/** A planned answer holds the frames; each call gets a fresh stream of them (the gate may read twice). */
const planned = (account, content) => ({ account, stream: () => streamOf(content.frames || content) })

/** Generador crudo: Readable.from precargaria los frames y el corte no se observaria. */
function streamOf(chunks) {
  async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
  const stream = gen()
  stream.on = () => stream
  return stream
}

const jsonRes = () => ({
  statusCode: 200, body: null, headers: {}, headersSent: false, writableEnded: false,
  set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
  status(code) { this.statusCode = code; return this },
  json(payload) { this.body = payload; this.headersSent = true; this.writableEnded = true; return this },
  write(chunk) { this.headersSent = true; this.output = (this.output || '') + String(chunk); return true },
  end(chunk = '') { if (chunk) this.output = (this.output || '') + String(chunk); this.writableEnded = true }
})
const streamRes = () => ({
  output: '', headers: {}, statusCode: 200, headersSent: false, writableEnded: false,
  set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
  status(code) { this.statusCode = code; return this },
  write(chunk) { this.headersSent = true; this.output += String(chunk); return true },
  end(chunk = '') { if (chunk) this.output += String(chunk); this.writableEnded = true },
  json(payload) { this.headersSent = true; this.output += JSON.stringify(payload); return this },
  flush() {}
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

// --- accounts -------------------------------------------------------------------------------

const FIRST = { email: 'first@example.invalid', token: 'first-test-token' }
const SECOND = { email: 'second@example.invalid', token: 'second-test-token' }
const modelsMarked = email => [...(accountManager.accountRotator.quotaCooldownUntil.get(email)?.keys() || [])]
/** Everything the rotator keeps of an account's quota marks: model -> time left, in ms. */
const marksLeft = email => Object.fromEntries([...(accountManager.accountRotator.quotaCooldownUntil.get(email) || [])]
  .map(([model, until]) => [model, until - Date.now()]))

before(async () => { await accountManager._initPromise })
beforeEach(() => {
  upstreamPlan = []
  accountManager.accountTokens = [FIRST, SECOND]
  accountManager.isInitialized = true
  accountManager.accountRotator = new AccountRotator()
  accountManager.accountRotator.setAccounts([FIRST, SECOND])
})
after(() => { accountManager.destroy() })

/** Runs `fn` with logger.warn and logger.error collected, and gives the collector back. */
const withLogs = async fn => {
  const originalWarn = logger.warn
  const originalError = logger.error
  const lines = []
  logger.warn = message => { lines.push(String(message)) }
  logger.error = message => { lines.push(String(message)) }
  try {
    await fn(() => lines)
    return () => lines
  } finally {
    logger.warn = originalWarn
    logger.error = originalError
  }
}

// ===================================================================================
describe('the recognizer: only an answer that IS the notice, whole, is the limit', () => {
  it('the material of the live answer is what the code carries', () => {
    assert.equal(upstreamError.DAILY_LIMIT_NOTICE, NOTICE)
    assert.equal(DAILY_LIMIT_COOLDOWN_SECONDS, HOUR, 'an hour, by the owner’s decision — not until midnight')
    assert.equal(DAILY_LIMIT_NOTICE_LOG, 'daily_limit_notice')
  })

  it('the notice is the limit; anything that is not exactly it is an answer', () => {
    assert.equal(isDailyLimitNotice(NOTICE), true)
    assert.equal(isDailyLimitNotice(NOTICE.trim()), true)
    assert.equal(isDailyLimitNotice(`  \n${NOTICE}\r\n `), true, 'whitespace at the edges is nothing')
    assert.equal(isDailyLimitNotice(NOTICE.slice(0, -1)), false, 'not whole: the last character is missing')
    assert.equal(isDailyLimitNotice(NOTICE + ' '), true)
    assert.equal(isDailyLimitNotice(NOTICE.replace('membership', 'plan')), false, 'another word')
    assert.equal(isDailyLimitNotice(NOTICE.toUpperCase()), false, 'another case')
    assert.equal(isDailyLimitNotice(NOTICE.replace('Qwen3.8-Max', 'Qwen3.7-Plus')), false,
      'the same form for another model was never seen: it is not recognized')
    assert.equal(isDailyLimitNotice(NOTICE.replace(/\s+/g, ' ')), true, 'the spacing of the material as it is')
    assert.equal(isDailyLimitNotice(NOTICE + '\n'), true, 'a newline at the end is edge whitespace, as a space is')
    assert.equal(isDailyLimitNotice(NOTICE.replace('limit. Upgrade', 'limit.  Upgrade')), false, 'a space more INSIDE is another text')
    assert.equal(isDailyLimitNotice(NOTICE.replace('limit. Upgrade', 'limit.\nUpgrade')), false, 'a line break inside is another text')
    for (const notText of ['', '   ', null, undefined, 42, { text: NOTICE }, ['x']]) {
      assert.equal(isDailyLimitNotice(notText), false, String(notText))
    }
  })

  it('carried inside an answer, the notice is an answer', () => {
    assert.equal(isDailyLimitNotice(`He wrote: "${NOTICE}"`), false)
    assert.equal(isDailyLimitNotice(`${NOTICE} However, here is pong.`), false)
    assert.equal(isDailyLimitNotice(`Sure. ${NOTICE}`), false)
    assert.equal(isDailyLimitNotice(`${NOTICE}\n\n${NOTICE}`), false)
  })

  it('an answer with no text at all is judged by its reasoning; with text, by the text', () => {
    assert.equal(isDailyLimitNoticeAnswer('', NOTICE), true)
    assert.equal(isDailyLimitNoticeAnswer('   ', ` ${NOTICE} `), true)
    assert.equal(isDailyLimitNoticeAnswer(NOTICE, 'The user wants pong.'), true)
    assert.equal(isDailyLimitNoticeAnswer('pong', NOTICE), false, 'the text is the answer')
    assert.equal(isDailyLimitNoticeAnswer('', 'Thinking about the limit…'), false)
    assert.equal(isDailyLimitNoticeAnswer(NOTICE, NOTICE), true)
  })

  it('the old notice is the old notice: it keeps its own road', () => {
    assert.equal(isDailyLimitNotice("You've reached the upper limit for today's usage."), false)
    assert.equal(isDailyLimitNoticeAnswer("You've reached the upper limit for today's usage.", ''), false)
  })

  it('the error the notice becomes is a quota error: 429, with the hour as its Retry-After', () => {
    const error = new DailyLimitNoticeError()
    assert.ok(error instanceof UpstreamResponseError)
    assert.equal(isRateLimitError(error), true)
    assert.equal(error.publicMessage, NOTICE, 'the client is told what qwen said')
    assert.equal(rateLimitRetryAfterSeconds(error), HOUR)
    assert.deepEqual(describeUpstreamFailure(error), { rateLimited: true, overloaded: false, status: 429, retryAfter: HOUR })
    const shape = openAIErrorShape(describeUpstreamFailure(error), error.publicMessage, error.code)
    assert.equal(shape.status, 429)
    assert.equal(shape.type, 'insufficient_quota')
    assert.equal(shape.retry_after, HOUR)
    assert.equal(error.dailyLimitNotice, true)
  })

  it('the words of the notice in an ERROR are the limit by text — the backup recognizer knows them', () => {
    // An error frame that says the notice in its details and carries no code of its own.
    assert.equal(isRateLimitError(new UpstreamResponseError(NOTICE, 'upstream_business_error')), true)
    assert.equal(isRateLimitError(new UpstreamResponseError(NOTICE.replace('Qwen3.8-Max', 'qwen3-max'), 'upstream_business_error')), true)
    assert.equal(isRateLimitError(new UpstreamResponseError('switch to another model above to continue', 'upstream_business_error')), true)
    // The rest of the backup's vocabulary is where it was (tests/upstream-quota-429.test.js), and a
    // message that merely speaks of a limit is not the limit.
    assert.equal(isRateLimitError(new UpstreamResponseError('The context limit was reached', 'upstream_business_error')), false)
    assert.equal(isRateLimitError(new UpstreamResponseError("You've reached the end of the document", 'upstream_business_error')), false)
    assert.equal(isRateLimitError(new UpstreamResponseError("You've reached today's inbox zero", 'upstream_business_error')), false,
      'today’s what? Without the limit it is not the limit')
    assert.equal(isRateLimitError(new UpstreamResponseError('Please switch to another model and continue', 'upstream_business_error')), false)
  })
})

// ===================================================================================
describe('what a recognition leaves behind: the mark, the line', () => {
  const AGENT_OPTS = { has_tools: true, tool_choice: 'auto', allowed_tool_names: ['get_time'], agent_turn_max_attempts: 3 }
  /** A turn the gate accepts: the final answer in its wrapper. */
  const agentAnswer = () => answerStream('<agent_final>OK</agent_final>')

  it('the mark is the pair "account + model", for the hour; the line is one, under its name', async () => {
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await handleNonStreamResponse(res, streamOf(noticeStream().frames), false, false, MAX,
        { model: MAX, messages: MESSAGES }, { currentAccount: FIRST })
      assert.equal(res.statusCode, 429)
    })
    const named = lines().filter(line => line.includes(`(${DAILY_LIMIT_NOTICE_LOG})`))
    assert.equal(named.length, 1, `one line per recognition, got ${named.length}`)
    // The rotator's own line as it marks — once too: the error says the failure was recorded, so no catch
    // marks the pair a second time.
    assert.equal(lines().filter(line => line.includes('额度已耗尽，该模型暂停轮询 60 分钟')).length, 1, lines().join(' | '))
    assert.match(named[0], new RegExp(`^Qwen 日限额通知 \\(${DAILY_LIMIT_NOTICE_LOG}\\)：账户 ${FIRST.email.replace(/[.]/g, '\\.')} 的模型 ${MAX} 今日额度已用尽，该模型暂停轮询 60 分钟$`))
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
    assert.deepEqual(modelsMarked(SECOND.email), [])
    const left = marksLeft(FIRST.email)[MAX]
    assert.ok(left > HOUR * 1000 - 5000 && left <= HOUR * 1000, `an hour, not a day: ${left} ms`)
    assert.equal(accountManager.accountRotator.getStats().usageStats[FIRST.email].lastErrorCode, 'RateLimited')
    // The other model of the same account is not touched.
    assert.equal(accountManager.getAccount([SECOND.email], PLUS).email, FIRST.email)
    assert.equal(accountManager.getAccount([SECOND.email], MAX), null)
  })

  it('no account known: the client still gets its 429, nobody is marked, the line says so', async () => {
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await handleNonStreamResponse(res, streamOf(noticeStream().frames), false, false, MAX,
        { model: MAX, messages: MESSAGES }, {})
      assert.equal(res.statusCode, 429)
    })
    assert.equal(lines().filter(line => line.includes(`(${DAILY_LIMIT_NOTICE_LOG})`)).length, 1)
    assert.match(lines().find(line => line.includes(`(${DAILY_LIMIT_NOTICE_LOG})`)), /account unknown|unknown/)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
  })

  it('a request that names no model marks the whole account', async () => {
    await withLogs(async () => {
      const res = jsonRes()
      await handleNonStreamResponse(res, streamOf(noticeStream().frames), false, false, undefined,
        { messages: MESSAGES }, { currentAccount: FIRST })
      assert.equal(res.statusCode, 429)
    })
    assert.deepEqual(modelsMarked(FIRST.email), [AccountRotator.ALL_MODELS])
  })

  it('the agent path, nothing delivered: the account is marked and another one answers', async () => {
    const lines = await withLogs(async () => {
      for (const stream of [false, true]) {
        accountManager.accountRotator.reset()
        const res = stream ? streamRes() : jsonRes()
        const options = {
          ...AGENT_OPTS, currentAccount: FIRST,
          sendChatRequest: async (body, requestOptions) => {
            assert.equal(requestOptions.currentAccount.email, SECOND.email)
            return { status: true, response: streamOf(agentAnswer().frames), currentAccount: requestOptions.currentAccount }
          }
        }
        if (stream) await handleStreamResponse(res, streamOf(noticeStream().frames), false, false,
          { model: MAX, messages: MESSAGES }, options)
        else await handleNonStreamResponse(res, streamOf(noticeStream().frames), false, false, MAX,
          { model: MAX, messages: MESSAGES }, options)
        const wire = stream ? res.output : JSON.stringify(res.body)
        assert.doesNotMatch(wire, /reached today's/, `${stream ? 'stream' : 'no stream'}: the notice does not reach the client`)
        assert.match(wire, /OK/, `${stream ? 'stream' : 'no stream'}: the turn is answered by the other account`)
        assert.deepEqual(modelsMarked(FIRST.email), [MAX])
        assert.deepEqual(modelsMarked(SECOND.email), [])
      }
    })
    assert.equal(lines().filter(line => line.includes(`(${DAILY_LIMIT_NOTICE_LOG})`)).length, 2, 'one per recognition')
  })

  it('the agent path, reasoning delivered before the notice: marked, no switch, the error after the reasoning', async () => {
    // The client has been told something — the reasoning — so no other account can answer this request.
    const lines = await withLogs(async () => {
      const res = streamRes()
      await handleStreamResponse(res, streamOf([
        thinkFrame('The user wants a single word.'), ...noticeStream().frames
      ]), true, false, { model: MAX, messages: MESSAGES }, {
        ...AGENT_OPTS, currentAccount: FIRST,
        sendChatRequest: async () => assert.fail('nothing may be asked of another account')
      })
      const frames = openaiFrames(res.output)
      assert.ok(frames.some(item => item.choices?.[0]?.delta?.reasoning_content === 'The user wants a single word.'),
        'the reasoning was delivered')
      const errors = frames.filter(item => item.error)
      assert.equal(errors.length, 1)
      assert.equal(errors[0].error.type, 'insufficient_quota')
      assert.equal(errors[0].error.retry_after, HOUR)
      assert.match(res.output, /data: \[DONE\]/)
      assert.equal(res.writableEnded, true)
    })
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
    assert.equal(lines().filter(line => line.includes(`(${DAILY_LIMIT_NOTICE_LOG})`)).length, 1)
  })
})

// ===================================================================================
describe('/v1/chat/completions without a stream: 429 insufficient_quota where a 200 with the notice was', () => {
  const run = async (frames, body = { model: MAX, messages: MESSAGES }, options = {}) => {
    const res = jsonRes()
    await handleNonStreamResponse(res, streamOf(frames), false, false, body.model,
      body, { currentAccount: FIRST, ...options })
    return res
  }

  it('the notice in one piece', async () => {
    await withLogs(async () => {
      const res = await run(noticeStream().frames)
      assert.equal(res.statusCode, 429, 'a 200 whose content is the notice is not a success')
      assert.equal(res.body.error.type, 'insufficient_quota')
      assert.equal(res.body.error.message, NOTICE)
      assert.equal(String(res.headers['Retry-After']), String(HOUR))
      assert.equal(res.body.choices, undefined, 'no completion is built out of the notice')
    })
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('the notice in several pieces', async () => {
    const words = NOTICE.split(' ')
    const pieces = []
    for (let index = 0; index < words.length; index += 3) pieces.push(words.slice(index, index + 3).join(' ') + (index + 3 < words.length ? ' ' : ''))
    assert.equal(pieces.join(''), NOTICE)
    await withLogs(async () => {
      const res = await run(noticeStream(pieces).frames)
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'insufficient_quota')
    })
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('with edge whitespace, and with reasoning before it', async () => {
    for (const frames of [
      noticeStream([` \n${NOTICE}\n `]).frames,
      [thinkFrame('One word, pong.'), ...noticeStream().frames]
    ]) {
      accountManager.accountRotator.reset()
      const res = await run(frames)
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'insufficient_quota')
    }
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('the notice in the reasoning channel, with no text after it', async () => {
    // Never seen live — the notice came as text — but an answer that is nothing but the notice is the
    // same wall whichever channel carried it.
    const res = await run([thinkFrame(NOTICE), stopFrame(), done])
    assert.equal(res.statusCode, 429)
    assert.equal(res.body.error.type, 'insufficient_quota')
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('the mark is for the upstream model: the name as the body goes upstream, the mode suffix cut', async () => {
    // Through the middleware, as a real request is: qwen3.8-max-thinking is qwen3.8-max with thinking on,
    // and it is qwen3.8-max that the body sent upstream names (chat-middleware.js#processRequestBody).
    const req = { body: { model: 'qwen3.8-max-thinking', messages: MESSAGES } }
    await processRequestBody(req, jsonRes(), error => { if (error) throw error })
    assert.equal(req.body.model, MAX)
    assert.equal(req.enable_thinking, true)
    await withLogs(async () => {
      const res = await run(noticeStream().frames, req.body)
      assert.equal(res.statusCode, 429)
    })
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('the notice as the answer of the compensating round is the limit too, on the account that served it', async () => {
    // A round of reasoning and no text asks for one compensating send; that one ran into the limit.
    const res = await run([thinkFrame('Thinking, and nothing else.'), stopFrame(), done], { model: MAX, messages: MESSAGES }, {
      sendChatRequest: async () => ({ status: true, response: streamOf(noticeStream().frames), currentAccount: SECOND })
    })
    assert.equal(res.statusCode, 429)
    assert.equal(res.body.error.type, 'insufficient_quota')
    assert.deepEqual(modelsMarked(SECOND.email), [MAX])
    assert.deepEqual(modelsMarked(FIRST.email), [], 'the account of the first round is not the one that met the limit')
  })

  it('an answer that carries the notice inside is an answer: nothing is marked, the text is the client’s', async () => {
    const quoted = `Sure, here is the sentence you asked for:\n\n"${NOTICE}"\n\nAnything else?`
    const lines = await withLogs(async () => {
      const res = await run(answerStream(quoted).frames)
      assert.equal(res.statusCode, 200)
      assert.equal(res.body.choices[0].message.content, quoted)
    })
    assert.equal(lines().filter(line => line.includes(`(${DAILY_LIMIT_NOTICE_LOG})`)).length, 0)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
  })

  it('an answer that begins like the notice and goes on is not the limit', async () => {
    const starts = `${NOTICE} …is what the banner says; the word you asked for is pong.`
    const res = await run(answerStream(starts).frames)
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.choices[0].message.content, starts)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
  })
})

// ===================================================================================
describe('/v1/chat/completions with a stream: the notice is held back, never shown, and the answer is a real 429', () => {
  const run = async (frames, options = {}) => {
    const res = streamRes()
    await handleStreamResponse(res, streamOf(frames), false, false, { model: MAX, messages: MESSAGES },
      { currentAccount: FIRST, ...options })
    return res
  }

  it('in one piece, and in several', async () => {
    for (const pieces of [[NOTICE], [NOTICE.slice(0, 40), NOTICE.slice(40, 90), NOTICE.slice(90)]]) {
      assert.equal(pieces.join(''), NOTICE)
      accountManager.accountRotator.reset()
      const lines = await withLogs(() => run(noticeStream(pieces).frames))
      // The pair is marked once: the recognition did it, and the catch marks nobody again.
      assert.equal(lines().filter(line => line.includes('额度已耗尽，该模型暂停轮询 60 分钟')).length, 1, lines().join(' | '))
      const res = await run(noticeStream(pieces).frames)
      // Nothing was written while the text could still be the notice, so the response was still free:
      // a real 429, not an error frame inside a 200 that already showed the notice. The message of the
      // error is the notice — it is what qwen said —; no completion carries it as an answer.
      assert.equal(openaiFrames(res.output).length, 0, 'held back: no frame of the notice reaches the client')
      assert.equal(res.statusCode, 429)
      const error = JSON.parse(res.output).error
      assert.equal(error.type, 'insufficient_quota', 'the answer says quota, so a client does not take the notice for an answer')
      assert.equal(String(res.headers['Retry-After']), String(HOUR), 'the header, as with a whole answer')
      assert.equal(error.message, NOTICE)
      assert.deepEqual(modelsMarked(FIRST.email), [MAX])
    }
  })

  it('reasoning first: delivered, then the error frame', async () => {
    const res = await run([thinkFrame('Let me think.'), ...noticeStream().frames])
    assert.ok(openaiFrames(res.output).some(item => item.choices?.[0]?.delta?.reasoning_content === 'Let me think.'))
    const errors = openaiFrames(res.output).filter(item => item.error)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error.type, 'insufficient_quota')
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('the notice in the reasoning channel, with no text after it: marked, and the error frame closes the stream', async () => {
    // Never seen live — the notice came as text — but an answer that is nothing but the notice is the
    // same wall whichever channel carried it.
    const res = await run([thinkFrame(NOTICE), stopFrame(), done])
    const errors = openaiFrames(res.output).filter(item => item.error)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error.type, 'insufficient_quota')
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('an answer that only begins like the notice is delivered whole and unchanged', async () => {
    const starts = `${NOTICE.slice(0, 60)} is how the notice begins, and here it stops being it.`
    const res = await run(answerStream(starts).frames)
    const text = openaiFrames(res.output).map(item => item.choices?.[0]?.delta?.content || '').join('')
    assert.equal(text, starts)
    assert.doesNotMatch(res.output, /"error"/)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
  })
})

// ===================================================================================
describe('/v1/messages: 429 rate_limit_error where a 200 with the notice was', () => {
  // A name qwen knows goes as it is (model-map.js#resolveModel), and the mode suffix is cut in the
  // request builder. The other model of the catalog, so that the key is visibly the request's own.
  const request = (stream, model = PLUS) => ({
    body: { model, max_tokens: 64, stream, messages: MESSAGES }
  })

  it('without a stream, in one piece and in several', async () => {
    for (const pieces of [[NOTICE], [NOTICE.slice(0, 50), NOTICE.slice(50)]]) {
      assert.equal(pieces.join(''), NOTICE)
      accountManager.accountRotator.reset()
      upstreamPlan = [planned(FIRST, noticeStream(pieces))]
      const res = jsonRes()
      await handleAnthropicMessages(request(false), res)
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.type, 'error')
      assert.equal(res.body.error.type, 'rate_limit_error')
      // The second request found no account for the model: the 429 is the request module's refusal, said as what
      // it is — not the notice's text, which is the answer of one account.
      assert.match(res.body.error.message, /reached on every account/)
      assert.equal(String(res.headers['Retry-After']), String(HOUR))
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    }
  })

  it('without a stream, with reasoning before it', async () => {
    upstreamPlan = [planned(FIRST, [thinkFrame('A word.'), ...noticeStream().frames])]
    const res = jsonRes()
    await handleAnthropicMessages(request(false), res)
    assert.equal(res.statusCode, 429)
    assert.equal(res.body.error.type, 'rate_limit_error')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('the notice in the reasoning channel, with no text after it — without a stream and with one', async () => {
    // Never seen live — the notice came as text — but an answer that is nothing but the notice is the same
    // wall whichever channel carried it.
    for (const stream of [false, true]) {
      accountManager.accountRotator.reset()
      upstreamPlan = [planned(FIRST, [thinkFrame(NOTICE), stopFrame(), done])]
      const res = stream ? streamRes() : jsonRes()
      await handleAnthropicMessages(request(stream), res)
      if (stream) {
        // The reasoning was shown as it came: no switch; the quota's event ends the stream.
        const events = anthropicEvents(res.output)
        assert.ok(events.some(item => item.event === 'content_block_delta' && item.data.delta?.type === 'thinking_delta'))
        const errors = events.filter(item => item.event === 'error')
        assert.equal(errors.length, 1)
        assert.equal(errors[0].data.error.type, 'rate_limit_error')
      } else {
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'rate_limit_error')
      }
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS], stream ? 'stream' : 'no stream')
    }
  })

  it('the mark is for the upstream model: the mode suffix is cut in the request builder', async () => {
    upstreamPlan = [planned(FIRST, noticeStream().frames)]
    const res = jsonRes()
    await handleAnthropicMessages(request(false, 'qwen3.8-max-thinking'), res)
    assert.equal(res.statusCode, 429)
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('with a stream: the notice is held back — never shown — and the quota’s event ends it', async () => {
    // One answer planned: the switch to another account has nothing to switch to, and the error is the way out.
    upstreamPlan = [planned(FIRST, noticeStream().frames)]
    const res = streamRes()
    await handleAnthropicMessages(request(true), res)
    const events = anthropicEvents(res.output)
    assert.equal(events[0].event, 'message_start')
    const text = events.filter(item => item.event === 'content_block_delta' && item.data.delta?.type === 'text_delta')
      .map(item => item.data.delta.text).join('')
    assert.equal(text, '', 'held back while it could be the notice: it never reaches the client')
    assert.equal(events.filter(item => item.event === 'content_block_start').length, 0, 'not a single content block')
    const errors = events.filter(item => item.event === 'error')
    assert.equal(errors.length, 1)
    assert.equal(errors[0].data.error.type, 'rate_limit_error')
    assert.equal(errors[0].data.error.retry_after, HOUR)
    assert.equal(events.at(-1).event, 'error')
    assert.equal(res.writableEnded, true)
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('an answer that carries the notice inside is an answer, delivered as it is', async () => {
    const quoted = `"${NOTICE}"\n\nThat is the sentence.`
    upstreamPlan = [planned(FIRST, answerStream(quoted).frames)]
    const res = streamRes()
    await handleAnthropicMessages(request(true), res)
    const events = anthropicEvents(res.output)
    const text = events.filter(item => item.event === 'content_block_delta' && item.data.delta?.type === 'text_delta')
      .map(item => item.data.delta.text).join('')
    assert.equal(text, quoted)
    assert.equal(events.filter(item => item.event === 'error').length, 0)
    assert.ok(events.some(item => item.event === 'message_stop'))
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
  })

  it('with tools, on the Anthropic road too: the notice is the limit, not a tool turn', async () => {
    upstreamPlan = [planned(FIRST, noticeStream().frames)]
    const res = jsonRes()
    await handleAnthropicMessages({
      body: {
        model: 'qwen3-max', max_tokens: 64, stream: false, messages: MESSAGES,
        tools: [{ name: 'get_time', description: 't', input_schema: { type: 'object', properties: {} } }]
      }
    }, res)
    assert.equal(res.statusCode, 429)
    assert.equal(res.body.error.type, 'rate_limit_error')
    assert.deepEqual(modelsMarked(FIRST.email), [MAX])
  })

  it('the notice as the answer of a correcting round is the limit too, on the account that served that round', async () => {
    // tool_choice=any and a round of prose: the gate asks for one correcting round, and that one met the limit.
    upstreamPlan = [
      planned(FIRST, answerStream('pong, and no tool at all').frames),
      planned(SECOND, noticeStream().frames)
    ]
    const res = jsonRes()
    await handleAnthropicMessages({
      body: {
        model: PLUS, max_tokens: 64, stream: false, messages: MESSAGES, tool_choice: { type: 'any' },
        tools: [{ name: 'get_time', description: 't', input_schema: { type: 'object', properties: {} } }]
      }
    }, res)
    assert.equal(res.statusCode, 429, 'not a 502 of a failed tool turn, and not a 200')
    assert.equal(res.body.error.type, 'rate_limit_error')
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
    assert.deepEqual(modelsMarked(FIRST.email), [], 'the account of the first round is not the one that met the limit')
  })
})