// The quota mark of an account is for the pair "account + model", not for the whole account
// (Qwen2API-0mj, 2026-11-30).
//
// Caught live on prod, 30.11.2026: qwen3.8-max answered with the daily-limit notice on one account
// while qwen3.7-plus answered "pong" on the next one over. The limit is counted per model, so a mark
// on the whole account threw away an account that still had the other models to give. From here:
//
//   recordQuotaExhausted(email, wait, model)   the mark is for that model on that account;
//                                              without a model, for the whole account — as before
//   getNextAccount(excluded, model)            an account marked for ANOTHER model is still taken;
//                                              without a model, any mark in force keeps it out — as before
//   getStats() / /api/accountStats             told without a model, so careful: kind=cooldown while
//                                              any mark is in force, and `quotaCooldowns` says which
//
// What a model IS here: the `model` field of the body as it goes upstream — after the model map and
// after parserModel cut the mode suffix. Names that go to one upstream model are one key.
//
// Offline: the accounts are the manager's own, nothing reaches qwen.ai.
const test = require('node:test')
const { describe, it, before, beforeEach, afterEach, after } = test
const assert = require('node:assert/strict')
const Module = require('node:module')
const { Readable } = require('node:stream')
const axios = require('axios')

process.env.API_KEY = 'quota-per-model-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'
process.env.PROXY_URL = ''
process.env.CHAT_RETRY_COUNT = '0'
process.env.CHAT_RETRY_BACKOFF_MS = '0'

// qwen's catalog as the tests of the model map stub it: the two models that were in use on prod.
// The stub goes into the require cache BEFORE anything is required (chat-helpers.js takes
// getLatestModels at its first require).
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
const requestModule = require('../src/utils/request.js')
// The real one, for the test of the request module's own 429 branch; the controllers below get a stand-in.
const realSendChatRequest = requestModule.sendChatRequest
// What the stand-in answers, one { account, stream } per call in order; a call with nothing left in
// the plan is refused, as the real one refuses when it has no account to give.
let upstreamPlan = []
requestModule.sendChatRequest = async (_body, options = {}) => {
  const excluded = Array.isArray(options.excludeEmails) ? options.excludeEmails : []
  const next = upstreamPlan.shift()
  if (!next) return { status: false }
  if (next.account?.email && excluded.includes(next.account.email)) {
    return { status: false, response: null, message: 'offline test: no alternative account' }
  }
  return { status: true, response: next.stream(), currentAccount: next.account }
}
const { upstreamModelOf } = require('../src/utils/upstream-error')
const { recordFailedAccount } = require('../src/utils/agent-account-failover')
const { runOpenAIAgentTurn } = require('../src/utils/openai-agent-runtime')
const { assertNoUpstreamFailure, resetChatChallengeBreaker } = require('../src/utils/upstream-error')
const { handleAnthropicMessages } = require('../src/controllers/anthropic')
const { handleStreamResponse, handleNonStreamResponse } = require('../src/controllers/chat')
const { getAccountCliState } = require('../src/utils/cli-support')
const router = require('../src/routes/accounts')
const statsHandler = router.stack.find(layer => layer.route?.path === '/accountStats').route.stack.at(-1).handle
const config = require('../src/config/index.js')
const { processRequestBody } = require('../src/middlewares/chat-middleware')
const { resetModelMapState } = require('../src/utils/model-map')

const MAX = 'qwen3.8-max'
const PLUS = 'qwen3.7-plus'

// --- upstream frames and responses -------------------------------------------------

const QUOTA_MESSAGE = "You've reached the upper limit for today's usage."
const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const quotaFrame = (extra = {}) => frame({ success: false, data: { code: 'RateLimited', details: QUOTA_MESSAGE, ...extra } })

/** Generador crudo: Readable.from precargaria los frames y el corte no se observaria. */
const streamOf = chunks => {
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

before(async () => { await accountManager._initPromise })
after(() => { accountManager.destroy() })

/** Waits until the mark that ends at `ends` is over, by the rotator's own record — not by a guessed sleep; two seconds at most. */
const untilAfter = ends => new Promise(resolve => setTimeout(resolve, Math.min(2000, Math.max(0, ends - Date.now()) + 10)))

// ===================================================================================
describe('the rotator: a quota mark is for "account + model"', () => {
  const accounts = ['a', 'b', 'c'].map(name => ({ email: `${name}@x.io`, token: `t-${name}` }))
  const fresh = () => {
    const rotator = new AccountRotator()
    rotator.setAccounts(accounts)
    return rotator
  }
  /** The models an account is marked for, as the rotator keeps them, in the order the list gives them. */
  const marksOf = (rotator, email) => [...(rotator.quotaCooldownUntil.get(email)?.keys() || [])]
  /** Two models sorted the way JavaScript sorts them: 'qwen3.7-plus' before 'qwen3.8-max'. */
  const sorted = models => [...models].sort()

  it('a mark for one model takes the account out of THAT model’s rotation only', () => {
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, MAX)

    for (let count = 0; count < 6; count++) {
      assert.notEqual(rotator.getNextAccount([], MAX).email, 'a@x.io', 'not for the model that ran out')
      const other = rotator.getNextAccount([], PLUS)
      assert.ok(other && ['a@x.io', 'b@x.io', 'c@x.io'].includes(other.email), 'an account is taken for the other model')
    }
    // With the other two excluded, the model in question has nobody left — and no fallback to the marked one.
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null)
    // The other model still gets it: it is the least recently used now.
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], PLUS).email, 'a@x.io')
  })

  it('without a model the mark is for the whole account, as before', () => {
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io')
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], PLUS), null)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io']), null)
    // An empty or blank model is no model.
    rotator.recordQuotaExhausted('b@x.io', null, '   ')
    assert.equal(rotator.getNextAccount(['c@x.io'], MAX), null)
  })

  it('a whole-account mark outranks the per-model ones: no model gets the account', () => {
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, PLUS)
    rotator.recordQuotaExhausted('a@x.io')
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], PLUS), null)
  })

  it('asked without a model, only a whole-account mark keeps the account out: a per-model mark does not', () => {
    // The callers that name no model — the catalog of models, the image and video road — are served by an
    // account that is out of a chat model's limit, as they were before the limit was counted per model.
    // Otherwise, once every account met the notice for the model most asked for, they would have had no
    // account at all (found by the second review of Qwen2API-0mj).
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    for (let count = 0; count < 6; count++) {
      assert.ok(rotator.getNextAccount(), 'an account is taken')
    }
    rotator.recordQuotaExhausted('b@x.io', null, PLUS)
    rotator.recordQuotaExhausted('c@x.io', null, 'a-third-model')
    // Every account carries a mark for some model: a model-less caller is still served.
    assert.ok(rotator.getNextAccount(), 'served: no whole-account mark')
    // The careful view of getStats is as the task asks: any mark in force is cooldown there.
    assert.equal(rotator.getStats().available, 0)
    assert.equal(rotator.getStats().inCooldown, 3)
    assert.equal(rotator.getStats().usageStats['a@x.io'].available, false)
    // A whole-account mark keeps the account out of a model-less caller's way too.
    rotator.recordQuotaExhausted('a@x.io')
    rotator.recordQuotaExhausted('b@x.io')
    rotator.recordQuotaExhausted('c@x.io')
    assert.equal(rotator.getNextAccount(), null)
    assert.equal(rotator.getAccountByEmail('a@x.io'), null)
  })

  it('quotaWaitMs: how long every valid account is out for the model — the soonest of the marks; null while one serves, or with no valid account', () => {
    const rotator = fresh()
    assert.equal(rotator.quotaWaitMs(MAX), null, 'nobody is out')
    rotator.recordQuotaExhausted('a@x.io', 600, MAX)
    assert.equal(rotator.quotaWaitMs(MAX), null, 'two accounts still serve the model')
    rotator.recordQuotaExhausted('b@x.io', 1200, MAX)
    rotator.recordQuotaExhausted('c@x.io', 3600, MAX)
    const wait = rotator.quotaWaitMs(MAX)
    assert.ok(wait > 599 * 1000 && wait <= 600 * 1000, `the soonest of the marks: ${wait} ms`)
    assert.equal(rotator.quotaWaitMs(PLUS), null, 'for another model they all serve')
    assert.equal(rotator.quotaWaitMs(), null, 'and for a caller that names no model: two accounts have no whole-account mark')
    rotator.recordQuotaExhausted('a@x.io')
    rotator.recordQuotaExhausted('b@x.io')
    rotator.recordQuotaExhausted('c@x.io')
    const everyOne = rotator.quotaWaitMs()
    assert.ok(everyOne > 0 && everyOne <= 3600 * 1000, `a whole-account mark on every account: the soonest of those — ${everyOne} ms`)
    // With no valid token at all the quota keeps nobody out: a request that got no account did not get it for the quota's sake.
    const none = new AccountRotator(() => false)
    none.setAccounts(accounts)
    for (const account of accounts) none.recordQuotaExhausted(account.email, null, MAX)
    assert.equal(none.quotaWaitMs(MAX), null, 'every account marked, and not one with a valid token: not the quota’s doing')
  })

  it('the model key ignores case and edge whitespace', () => {
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, ' Qwen3.8-MAX ')
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], 'qwen3.8-max'), null)
    assert.deepEqual(sorted(marksOf(rotator, 'a@x.io')), [MAX])
  })

  it('the five-minute transport cooldown stays on the whole account, and comes first', () => {
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, PLUS)
    for (let count = 0; count < rotator.maxFailures; count++) rotator.recordFailure('a@x.io', 'ECONNRESET')
    // Cooled for transport: out for every model, whatever its quota marks say.
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], PLUS), null)
    const record = rotator.getStats().usageStats['a@x.io']
    assert.ok(record.cooldownEndsAt > Date.now(), 'the transport cooldown is on the record')
    assert.ok(record.quotaCooldownEndsAt > Date.now(), 'and so is the quota mark')
  })

  it('a second confirmation keeps the hour: the term is not doubled, 1 → 2 → 4', () => {
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    const again = Date.now()
    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    const ends = rotator.getStats().usageStats['a@x.io'].quotaCooldownEndsAt
    assert.ok(ends >= again + 3600 * 1000 && ends <= again + 3600 * 1000 + 5000, 'one hour from the last confirmation, no more')
    assert.deepEqual(marksOf(rotator, 'a@x.io'), [MAX], 'one entry, not two')
  })

  it('a mark ends by time, and is dropped from the records', async () => {
    const rotator = fresh()
    rotator.quotaCooldownPeriod = 60
    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    const ends = rotator.getStats().usageStats['a@x.io'].quotaCooldowns[0].cooldownEndsAt
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null, 'in force')
    await untilAfter(ends)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX).email, 'a@x.io', 'the quota comes back')
    assert.equal(rotator.quotaCooldownUntil.has('a@x.io'), false, 'and nothing is left behind')
    const record = rotator.getStats().usageStats['a@x.io']
    assert.equal(record.quotaCooldownEndsAt, null)
    assert.deepEqual(record.quotaCooldowns, [])
    // Only one of two marks ended: the other keeps the account out of its own model, and of nothing else.
    const other = fresh()
    other.quotaCooldownPeriod = 60
    other.recordQuotaExhausted('a@x.io', null, MAX)
    other.recordQuotaExhausted('a@x.io', 3600, PLUS)
    const endsOfTheShort = Math.min(...other.getStats().usageStats['a@x.io'].quotaCooldowns.map(mark => mark.cooldownEndsAt))
    await untilAfter(endsOfTheShort)
    assert.equal(other.getNextAccount(['b@x.io', 'c@x.io'], MAX).email, 'a@x.io')
    assert.equal(other.getNextAccount(['b@x.io', 'c@x.io'], PLUS), null)
    assert.deepEqual(other.getStats().usageStats['a@x.io'].quotaCooldowns.map(mark => mark.model), [PLUS])
  })

  it('getStats: quotaCooldownEndsAt is the latest end in force; quotaCooldowns lists the marks with their models', () => {
    const rotator = fresh()
    assert.equal(rotator.getStats().usageStats['a@x.io'].quotaCooldownEndsAt, null)
    assert.deepEqual(rotator.getStats().usageStats['a@x.io'].quotaCooldowns, [])

    const before = Date.now()
    rotator.recordQuotaExhausted('a@x.io', 600, MAX)
    rotator.recordQuotaExhausted('a@x.io', 3600, PLUS)
    rotator.recordQuotaExhausted('b@x.io')
    const record = rotator.getStats().usageStats['a@x.io']
    const byModel = Object.fromEntries(record.quotaCooldowns.map(mark => [mark.model, mark.cooldownEndsAt]))
    assert.deepEqual(Object.keys(byModel).sort(), [PLUS, MAX])
    assert.ok(byModel[MAX] >= before + 600 * 1000 && byModel[MAX] <= Date.now() + 600 * 1000)
    assert.equal(record.quotaCooldownEndsAt, byModel[PLUS], 'the latest of the marks in force')
    assert.equal(record.available, false, 'told without a model: careful')
    assert.equal(record.lastErrorCode, 'RateLimited')
    assert.deepEqual(rotator.getStats().usageStats['b@x.io'].quotaCooldowns.map(mark => mark.model), [AccountRotator.ALL_MODELS],
      'a whole-account mark is listed under *')
  })

  it('the token refresh does not end a mark: resetFailures leaves it, as it leaves the whole-account one', () => {
    // account.js calls resetFailures for every account after each successful refresh, on a timer.
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    rotator.resetFailures('a@x.io')
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null)
    assert.deepEqual(marksOf(rotator, 'a@x.io'), [MAX])
  })

  it('reset() and a removed account clear the marks, per model included', () => {
    const rotator = fresh()
    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    rotator.reset()
    assert.equal(rotator.quotaCooldownUntil.size, 0)
    assert.equal(rotator.getStats().available, 3)

    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    rotator.recordQuotaExhausted('a@x.io', null, PLUS)
    rotator.setAccounts(accounts.slice(1))
    assert.equal(rotator.quotaCooldownUntil.has('a@x.io'), false, 'the record of an account that is gone does not survive')
    rotator.setAccounts(accounts)
    assert.equal(rotator.getStats().available, 3)
  })
})

// ===================================================================================
describe('what a model is: the `model` field of the body as it goes upstream', () => {
  beforeEach(() => { config.modelMap = ''; resetModelMapState() })
  after(() => { config.modelMap = ''; resetModelMapState() })

  const runOpenAI = async model => {
    const req = { body: { model, messages: [{ role: 'user', content: 'hi' }] } }
    let error = null
    await processRequestBody(req, jsonRes(), e => { error = e || null })
    assert.equal(error, null, error && error.message)
    return req
  }

  it('upstreamModelOf reads `model` off the sent body; null without one', () => {
    assert.equal(upstreamModelOf({ model: MAX }), MAX)
    assert.equal(upstreamModelOf({ model: '  ' }), null)
    assert.equal(upstreamModelOf({ models: [MAX] }), null, 'the list `models` is not the field')
    assert.equal(upstreamModelOf({}), null)
    assert.equal(upstreamModelOf(null), null)
    assert.equal(upstreamModelOf({ model: 42 }), null)
  })

  it('names that go to one upstream model are one key; the other model is its own', async () => {
    // The rule of the map (model-map.js#resolveModel): an exact entry → its target; a name qwen knows → as is.
    config.modelMap = `qwen3.6-plus=${MAX}`
    const byMap = await runOpenAI('qwen3.6-plus')
    const withSuffix = await runOpenAI('qwen3.8-max-thinking')
    const plain = await runOpenAI(MAX)
    const other = await runOpenAI(PLUS)
    assert.equal(byMap.body.model, MAX)
    assert.equal(withSuffix.body.model, MAX, 'the mode suffix is cut before the body is sent')
    assert.equal(plain.body.model, MAX)
    assert.equal(other.body.model, PLUS)

    // So the three names that reach qwen as one model cool together, and the fourth does not.
    const rotator = new AccountRotator()
    rotator.setAccounts([{ email: 'a@x.io', token: 'ta' }, { email: 'b@x.io', token: 'tb' }])
    for (const req of [byMap, plain]) rotator.recordQuotaExhausted('a@x.io', null, req.body.model)
    assert.equal(rotator.getNextAccount(['b@x.io'], upstreamModelOf(withSuffix.body)), null, 'qwen3.6-plus, qwen3.8-max and qwen3.8-max-thinking: one mark')
    assert.equal(rotator.getNextAccount(['b@x.io'], upstreamModelOf(other.body)).email, 'a@x.io', 'qwen3.7-plus is another model')
  })
})

// ===================================================================================
describe('the old RateLimited path (the error frame, qwen’s 429) marks "account + model" where the body names one', () => {
  const ACCOUNTS = ['first', 'second', 'third'].map(name => ({ email: `${name}@example.invalid`, token: `${name}-test-token` }))
  const BURNED = { email: 'burned@x.io', token: 't' }
  const messages = [{ role: 'user', content: 'hola' }]
  const AGENT_OPTS = { has_tools: true, tool_choice: 'auto', allowed_tool_names: ['get_time'], agent_turn_max_attempts: 2 }
  const original = accountManager.recordAccountQuotaExhausted
  let seen

  beforeEach(() => {
    seen = []
    upstreamPlan = []
    resetChatChallengeBreaker()
    accountManager.accountTokens = [...ACCOUNTS]
    accountManager.isInitialized = true
    accountManager.accountRotator = new AccountRotator()
    accountManager.accountRotator.setAccounts([...ACCOUNTS, BURNED])
  })
  afterEach(() => { accountManager.recordAccountQuotaExhausted = original })

  const watchMarks = () => { accountManager.recordAccountQuotaExhausted = (...args) => { seen.push(args) } }

  it('/v1/chat/completions without a stream: the model of the sent body travels with the mark', async () => {
    watchMarks()
    const res = jsonRes()
    await handleNonStreamResponse(res, streamOf([quotaFrame({ num: 2 })]), false, false, MAX,
      { model: MAX, messages }, { currentAccount: BURNED })
    assert.equal(res.statusCode, 429)
    assert.deepEqual(seen, [[BURNED.email, 7200, MAX]])
  })

  it('/v1/chat/completions with a stream: the same', async () => {
    watchMarks()
    const res = streamRes()
    await handleStreamResponse(res, streamOf([quotaFrame()]), false, false,
      { model: MAX, messages }, { currentAccount: BURNED })
    assert.equal(res.statusCode, 429)
    assert.deepEqual(seen, [[BURNED.email, null, MAX]])
  })

  it('/v1/messages: the model after the map and the suffix, as the body was sent', async () => {
    watchMarks()
    upstreamPlan = [{ account: BURNED, stream: () => streamOf([quotaFrame()]) }]
    const res = jsonRes()
    await handleAnthropicMessages({
      body: { model: 'qwen3.8-max-thinking', max_tokens: 64, stream: false, messages }
    }, res)
    assert.equal(res.statusCode, 429)
    assert.deepEqual(seen, [[BURNED.email, null, MAX]])
  })

  it('/v1/messages with a stream, the failover inside the stream: the failed account is marked for the model', async () => {
    watchMarks()
    // The first account answers with the quota frame; the one that takes over answers the turn.
    const answer = () => streamOf([
      frame({ choices: [{ delta: { phase: 'answer', content: 'pong' }, finish_reason: null }] }),
      frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n'
    ])
    upstreamPlan = [
      { account: BURNED, stream: () => streamOf([quotaFrame()]) },
      { account: ACCOUNTS[0], stream: answer }
    ]
    const res = streamRes()
    await handleAnthropicMessages({
      body: { model: PLUS, max_tokens: 64, stream: true, messages }
    }, res)
    assert.match(res.output, /pong/)
    assert.deepEqual(seen, [[BURNED.email, null, PLUS]])
  })

  it('the agent path: the same mark, through recordFailedAccount', async () => {
    watchMarks()
    const res = jsonRes()
    await handleNonStreamResponse(res, streamOf([quotaFrame()]), false, false, MAX,
      { model: MAX, messages },
      { ...AGENT_OPTS, currentAccount: BURNED, sendChatRequest: async () => ({ status: false, message: 'no replacement' }) })
    assert.equal(res.statusCode, 429)
    assert.deepEqual(seen, [[BURNED.email, null, MAX]], 'marked once, with its model')
  })

  it('a body that names no model marks the whole account, as before', async () => {
    const res = jsonRes()
    await handleNonStreamResponse(res, streamOf([quotaFrame()]), false, false, undefined,
      { messages }, { currentAccount: BURNED })
    assert.equal(res.statusCode, 429)
    assert.deepEqual([...accountManager.accountRotator.quotaCooldownUntil.get(BURNED.email).keys()], [AccountRotator.ALL_MODELS])
  })

  it('with a model, the mark in the rotator is that model’s entry — and the other model still takes the account', async () => {
    const res = jsonRes()
    await handleNonStreamResponse(res, streamOf([quotaFrame()]), false, false, MAX,
      { model: MAX, messages }, { currentAccount: BURNED })
    assert.equal(res.statusCode, 429)
    assert.deepEqual([...accountManager.accountRotator.quotaCooldownUntil.get(BURNED.email).keys()], [MAX])
    assert.equal(accountManager.getAccount([ACCOUNTS[0].email, ACCOUNTS[1].email, ACCOUNTS[2].email], MAX), null)
    assert.equal(accountManager.getAccount([ACCOUNTS[0].email, ACCOUNTS[1].email, ACCOUNTS[2].email], PLUS).email, BURNED.email)
  })

  it('qwen’s 429 on the head of completions (the request module’s own branch) marks the request’s model', async () => {
    const originalPost = axios.post
    axios.post = async () => {
      const error = new Error('Request failed with status code 429')
      error.response = { status: 429, headers: {}, data: '' }
      throw error
    }
    try {
      const result = await realSendChatRequest({ model: MAX, messages }, { chatId: 'quota-per-model-chat', currentAccount: BURNED })
      assert.equal(result.status, false)
      assert.equal(result.failure.rateLimited, true)
    } finally {
      axios.post = originalPost
    }
    assert.deepEqual([...accountManager.accountRotator.quotaCooldownUntil.get(BURNED.email).keys()], [MAX])
    assert.equal(accountManager.getAccount([ACCOUNTS[0].email, ACCOUNTS[1].email, ACCOUNTS[2].email], MAX), null)
    assert.equal(accountManager.getAccount([ACCOUNTS[0].email, ACCOUNTS[1].email, ACCOUNTS[2].email], PLUS).email, BURNED.email)
  })

  it('a real token refresh — the record replaced, setAccounts and resetFailures, as the timer makes it — leaves the mark (acceptance 13)', async () => {
    const rotator = accountManager.accountRotator
    rotator.recordQuotaExhausted(ACCOUNTS[0].email, null, 'qwen-test')
    const originalRefresh = accountManager.tokenManager.refreshToken
    const originalSave = accountManager.dataPersistence.saveAccount
    accountManager.tokenManager.refreshToken = async account => ({ ...account, token: `${account.token}-refreshed` })
    accountManager.dataPersistence.saveAccount = async () => true
    try {
      assert.equal(await accountManager.refreshAccountToken(ACCOUNTS[0].email), true)
    } finally {
      accountManager.tokenManager.refreshToken = originalRefresh
      accountManager.dataPersistence.saveAccount = originalSave
    }
    assert.equal(accountManager.getAccount([], 'qwen-test')?.email, ACCOUNTS[1].email, 'still out of the model’s rotation after the refresh')
    assert.equal(accountManager.getAccount([], 'another-model')?.email, ACCOUNTS[0].email, 'and its other model still served')
    assert.deepEqual([...(rotator.quotaCooldownUntil.get(ACCOUNTS[0].email)?.keys() || [])], ['qwen-test'])
  })

  it('recordFailedAccount carries the model to the mark', () => {
    watchMarks()
    let caught = null
    try { assertNoUpstreamFailure({ success: false, data: { code: 'RateLimited' } }) } catch (error) { caught = error }
    assert.equal(recordFailedAccount(caught, BURNED, PLUS), undefined)
    assert.deepEqual(seen, [[BURNED.email, null, PLUS]])
    assert.equal(caught.accountFailureRecorded, true)
  })
})

// ===================================================================================
describe('the account is taken for the request’s model', () => {
  const accounts = ['first', 'second', 'third'].map(name => ({ email: `${name}@example.invalid`, token: `${name}-test-token` }))
  const requestBody = { model: 'qwen-test', messages: [{ role: 'user', content: 'Complete the task.' }] }
  const frameOf = payload => `data: ${JSON.stringify(payload)}\n\n`
  const finishedStream = (content = '<agent_final>OK</agent_final>') => Readable.from([
    frameOf({ choices: [{ delta: { phase: 'answer', content }, finish_reason: null }] }),
    frameOf({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 1 } }),
    'data: [DONE]\n\n'
  ])

  beforeEach(() => {
    upstreamPlan = []
    resetChatChallengeBreaker()
    accountManager.accountTokens = [...accounts]
    accountManager.isInitialized = true
    accountManager.accountRotator = new AccountRotator()
    accountManager.accountRotator.setAccounts(accounts)
  })

  it('accountManager.getAccount(excluded, model) passes an account marked for another model', () => {
    accountManager.accountRotator.recordQuotaExhausted(accounts[0].email, null, 'qwen-test')
    accountManager.accountRotator.recordQuotaExhausted(accounts[1].email, null, 'another-model')
    assert.equal(accountManager.getAccount([], 'qwen-test').email, accounts[1].email)
    assert.equal(accountManager.getAccount([], 'another-model').email, accounts[0].email)
    assert.equal(accountManager.getAccount([], 'a-third-model').email, accounts[2].email, 'the one with no mark at all goes first')
    // Without a model the per-model marks keep nobody out, and the choice is the rotator's usual one — the least
    // recently used —, not the marks'. The second account is taken once more first, so that the two are apart by
    // more than the millisecond between two lines: the gate of Qwen2API-27f read this red once in four runs.
    assert.equal(accountManager.getAccount([accounts[0].email, accounts[2].email])?.email, accounts[1].email)
    assert.equal(accountManager.getAccount([accounts[2].email])?.email, accounts[0].email,
      'the one taken before is the least recently used, as before the marks')
  })

  it('sendChatRequest takes the account for the body’s model, before anything is sent', async () => {
    const rotator = accountManager.accountRotator
    rotator.recordQuotaExhausted(accounts[0].email, null, 'qwen-test')
    rotator.recordQuotaExhausted(accounts[1].email, null, 'qwen-test')
    const originalPost = axios.post
    // Nothing leaves: the chat's creation is refused, and the refusal says nothing of which account was taken.
    axios.post = async () => { throw Object.assign(new Error('offline test: no network'), { code: 'ECONNREFUSED' }) }
    const send = async model => {
      try {
        await realSendChatRequest({ model, messages: [{ role: 'user', content: 'hi' }] }, {})
      } catch (error) {
        assert.equal(error.name, 'ChatCreationError', error.message)
      }
    }
    try {
      await send('qwen-test')
      let taken = Object.fromEntries(Object.entries(rotator.getStats().usageStats).map(([email, record]) => [email.split('@')[0], record.lastUsed]))
      assert.deepEqual(Object.keys(taken).filter(name => taken[name] !== null), ['third'],
        'the two accounts out of qwen-test are not taken for it')
      await send('another-model')
      taken = Object.fromEntries(Object.entries(rotator.getStats().usageStats).map(([email, record]) => [email.split('@')[0], record.lastUsed]))
      assert.deepEqual(Object.keys(taken).filter(name => taken[name] !== null).sort(), ['first', 'third'],
        'for another model the first of them is taken — the least recently used of those it may have')
    } finally {
      axios.post = originalPost
    }
  })

  it('the agent failover takes its replacement for the request’s model', async () => {
    const rotator = accountManager.accountRotator
    rotator.recordQuotaExhausted(accounts[1].email, null, 'qwen-test')
    rotator.recordQuotaExhausted(accounts[2].email, null, 'another-model')
    const result = await runOpenAIAgentTurn(Readable.from([frameOf({ success: false, data: { code: 'quota_limit' } })]), {
      has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto',
      currentAccount: accounts[0], requestBody, agent_turn_max_attempts: 3,
      sendChatRequest: async (body, requestOptions) => {
        assert.equal(requestOptions.currentAccount.email, accounts[2].email,
          'the second account is out of THIS model; the third is only out of another one')
        return { status: true, response: finishedStream(), currentAccount: requestOptions.currentAccount }
      }
    })
    assert.equal(result.ok, true)
    assert.equal(result.currentAccount.email, accounts[2].email)
    assert.deepEqual([...rotator.quotaCooldownUntil.get(accounts[0].email).keys()], ['qwen-test'],
      'the account that ran out is marked for the model the request named')
  })

  it('a quota error thrown by the agent’s own re-send marks the account that re-send was bound to, for the model', async () => {
    const rotator = accountManager.accountRotator
    let sends = 0
    await assert.rejects(runOpenAIAgentTurn(Readable.from([frameOf({ success: false, data: { code: 'quota_limit' } })]), {
      has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto',
      currentAccount: accounts[0], requestBody, agent_turn_max_attempts: 3,
      sendChatRequest: async () => {
        sends += 1
        if (sends === 1) return { status: true, response: finishedStream('Still working'), currentAccount: accounts[1] }
        assertNoUpstreamFailure({ error: { code: 'quota_limit' } })
      }
    }), error => error.accountFailureRecorded === true)
    assert.equal(sends, 2)
    assert.deepEqual([...rotator.quotaCooldownUntil.get(accounts[0].email).keys()], ['qwen-test'])
    assert.deepEqual([...rotator.quotaCooldownUntil.get(accounts[1].email).keys()], ['qwen-test'],
      'the second account: the re-send that failed was bound to it')
  })
})

// ===================================================================================
describe('statuses: told without a model — careful — and the old fields where they were', () => {
  const token = exp => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`
  const exp = Math.floor(Date.now() / 1000) + 3600
  const accounts = ['one', 'two', 'three'].map(name => ({
    email: `${name}@example.invalid`, password: 'synthetic', token: token(exp)
  }))
  const original = accountManager.accountTokens

  /** What /api/accountStats answers for the accounts installed meanwhile; the manager's own are put back after. */
  const withAccounts = async fn => {
    accountManager.accountTokens = accounts
    accountManager.accountRotator = new AccountRotator()
    accountManager.accountRotator.setAccounts(accounts)
    try {
      return await fn(async () => {
        const res = {
          statusCode: 200,
          status(code) { this.statusCode = code; return this },
          json(payload) { this.body = payload; return this }
        }
        await statsHandler({}, res)
        return res
      })
    } finally {
      accountManager.accountTokens = original
      accountManager.accountRotator = new AccountRotator()
      accountManager.accountRotator.setAccounts(original)
    }
  }
  const byEmail = (res, email) => res.body.accounts.find(account => account.email === email)

  it('a mark for one model: kind cooldown, the end of the mark in cooldownEndsAt, the model in quotaCooldowns', async () => {
    await withAccounts(async read => {
      const before = Date.now()
      accountManager.accountRotator.recordQuotaExhausted(accounts[0].email, 3600, MAX)
      // The rotator takes an account for the OTHER model — the marked one, as the least recently used.
      const taken = accountManager.accountRotator.getNextAccount([], PLUS)
      assert.equal(taken.email, accounts[0].email, 'its other model still serves')
      const res = await read()
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.body.accounts.map(account => account.email), accounts.map(account => account.email))

      const marked = byEmail(res, accounts[0].email)
      // The record's keys are what they were: the new list sits inside `status`, nothing moved.
      assert.deepEqual(Object.keys(marked).sort(), ['cliQuotaLimit', 'cliRequestNumber', 'email', 'lastUsed', 'stats', 'status'])
      assert.equal(marked.lastUsed, accountManager.accountRotator.getStats().usageStats[accounts[0].email].lastUsed)
      assert.equal(marked.status.kind, 'cooldown')
      assert.equal(marked.status.lastErrorCode, 'RateLimited')
      assert.equal(marked.status.quotaCooldowns.length, 1)
      assert.equal(marked.status.quotaCooldowns[0].model, MAX)
      const ends = marked.status.quotaCooldowns[0].cooldownEndsAt
      assert.ok(ends >= before + 3600 * 1000 && ends <= Date.now() + 3600 * 1000)
      assert.equal(marked.status.cooldownEndsAt, ends, 'the countdown the panel shows is the mark’s')
      for (const key of ['kind', 'cli', 'cooldownEndsAt', 'lastErrorAt', 'lastErrorCode', 'cliUnavailableReason']) {
        assert.ok(key in marked.status, `status.${key} is where it was`)
      }

      const untouched = byEmail(res, accounts[1].email)
      assert.equal(untouched.lastUsed, null)
      assert.equal(untouched.status.kind, 'active')
      assert.deepEqual(untouched.status.quotaCooldowns, [])
    })
  })

  it('two marks: the latest end is cooldownEndsAt, both models are listed', async () => {
    await withAccounts(async read => {
      accountManager.accountRotator.recordQuotaExhausted(accounts[1].email, 600, MAX)
      accountManager.accountRotator.recordQuotaExhausted(accounts[1].email, 3600, PLUS)
      const status = byEmail(await read(), accounts[1].email).status
      assert.equal(status.kind, 'cooldown')
      assert.deepEqual(status.quotaCooldowns.map(mark => mark.model).sort(), [PLUS, MAX])
      const latest = Math.max(...status.quotaCooldowns.map(mark => mark.cooldownEndsAt))
      assert.equal(status.cooldownEndsAt, latest)
    })
  })

  it('once the mark has ended it is gone from the status', async () => {
    await withAccounts(async read => {
      accountManager.accountRotator.quotaCooldownPeriod = 60
      accountManager.accountRotator.recordQuotaExhausted(accounts[2].email, null, MAX)
      const ends = accountManager.accountRotator.getStats().usageStats[accounts[2].email].quotaCooldowns[0].cooldownEndsAt
      assert.equal(byEmail(await read(), accounts[2].email).status.kind, 'cooldown')
      await untilAfter(ends)
      const status = byEmail(await read(), accounts[2].email).status
      assert.deepEqual(status.quotaCooldowns, [])
      assert.notEqual(status.kind, 'cooldown')
      // The error itself is still recent: the 15-minute warn window is its own thing, as before.
      assert.equal(status.lastErrorCode, 'RateLimited')
    })
  })

  it('a record of a rotator that has no list yet reads as no marks', () => {
    const state = getAccountCliState({ email: 'a@x.io' }, { quotaCooldownEndsAt: Date.now() + 1000 }, Date.now())
    assert.equal(state.status.kind, 'cooldown')
    assert.deepEqual(state.status.quotaCooldowns, [])
  })
})