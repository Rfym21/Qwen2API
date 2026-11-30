const test = require('node:test')
const assert = require('node:assert/strict')
const { Readable } = require('node:stream')

process.env.API_KEY = 'failover-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'
process.env.PROXY_URL = ''

const accountManager = require('../src/utils/account')
const AccountRotator = require('../src/utils/account-rotator')
const { runOpenAIAgentTurn } = require('../src/utils/openai-agent-runtime')
const { createAccountReplayBody } = require('../src/utils/agent-account-failover')
const { setWholeAnswerRetryForTests } = require('../src/utils/whole-answer-retry')
const { assertNoUpstreamFailure, isRateLimitError, isWafChallengeError, resetChatChallengeBreaker, describeUpstreamFailure } = require('../src/utils/upstream-error')
const { handleStreamResponse, handleNonStreamResponse } = require('../src/controllers/chat')

const accounts = ['first', 'second', 'third'].map(name => ({ email: `${name}@example.invalid`, token: `${name}-test-token` }))
const requestBody = { model: 'qwen-test', messages: [{ role: 'user', content: 'Complete the task.' }] }
const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content }, finish_reason: null }] })
const failureFrame = (code = 'quota_limit') => frame({ success: false, data: { code } })
const finishedStream = (content = '<agent_final>OK</agent_final>') => Readable.from([
  answerFrame(content),
  frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 1 } }),
  'data: [DONE]\n\n'
])
const options = overrides => ({
  has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto',
  currentAccount: accounts[0], requestBody, agent_turn_max_attempts: 3,
  ...overrides
})

test.before(async () => { await accountManager._initPromise })
test.beforeEach(() => {
  accountManager.accountTokens = [...accounts]
  accountManager.isInitialized = true
  accountManager.accountRotator = new AccountRotator()
  accountManager.accountRotator.setAccounts(accounts)
  // WAF frames here feed the process-wide chat-challenge breaker; start every test closed.
  resetChatChallengeBreaker()
})
test.after(() => { accountManager.destroy() })

test('quota_limit is recognized without an English message; explicit WAF is not quota', () => {
  assert.throws(() => assertNoUpstreamFailure({ error: { code: 'quota_limit', num: 2 } }), error =>
    isRateLimitError(error) && error.details.waitHours === 2)
  assert.throws(() => assertNoUpstreamFailure({ success: false, data: { code: 'upstream_waf_challenge' } }), error =>
    isWafChallengeError(error) && !isRateLimitError(error))
})

test('exhausted pools never fall back to cooled accounts', () => {
  const rotator = accountManager.accountRotator
  rotator.recordQuotaExhausted(accounts[0].email)
  for (let count = 0; count < rotator.maxFailures; count += 1) rotator.recordFailure(accounts[2].email, 'ECONNRESET')
  assert.equal(rotator.getNextAccount().email, accounts[1].email)
  assert.equal(rotator.getNextAccount([accounts[1].email]), null)
})

test('mid-stream buffered quota failure closes the old stream and accepts a fresh account', async () => {
  let oldStreamClosed = false
  const originalStream = Readable.from((async function* () {
    try {
      yield answerFrame('Uncommitted draft that must not leak.')
      yield failureFrame()
      yield answerFrame('unreachable')
    } finally { oldStreamClosed = true }
  })())
  const result = await runOpenAIAgentTurn(originalStream, options({
    sendChatRequest: async (body, requestOptions) => {
      assert.equal(oldStreamClosed, true)
      assert.equal(requestOptions.currentAccount.email, accounts[1].email)
      assert.equal(requestOptions.chatId, null)
      assert.equal(requestOptions.parentId, null)
      return { status: true, response: finishedStream(), currentAccount: requestOptions.currentAccount }
    }
  }))
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 2)
  assert.equal(result.currentAccount.email, accounts[1].email)
  assert.equal(result.attempt.visibleText, 'OK')
  assert.ok(accountManager.accountRotator.quotaCooldownUntil.has(accounts[0].email))
})

test('failover replays full text rather than old account context attachments and IDs', async () => {
  const originalBody = {
    ...requestBody, chat_id: 'old-chat', parentId: 'old-parent',
    messages: [{ role: 'user', content: 'Full history and tools', parent_id: 'old-parent' }]
  }
  const submittedBody = { messages: [{ role: 'user', content: 'Shortened prompt', files: [{ id: 'old-file' }] }] }
  const result = await runOpenAIAgentTurn(Readable.from([failureFrame()]), options({
    requestBody: originalBody, upstream_request_body: submittedBody,
    upstream_context: { chatId: 'old-chat', responseId: 'old-response' },
    upstreamOptions: { contextPrefixKey: 'old-prefix', allowContextCompaction: true },
    sendChatRequest: async (body, requestOptions) => {
      assert.deepEqual(body, { model: 'qwen-test', messages: [{ role: 'user', content: 'Full history and tools' }] })
      assert.equal(requestOptions.contextPrefixKey, null)
      assert.equal(requestOptions.allowContextCompaction, false)
      return { status: true, response: finishedStream(), currentAccount: requestOptions.currentAccount }
    }
  }))
  assert.equal(result.ok, true)
  assert.equal(originalBody.chat_id, 'old-chat', 'the caller request is not mutated')
})

test('user media prevents unsafe cross-account replay', async () => {
  const mediaBody = { ...requestBody, messages: [{ role: 'user', content: 'Look at this', files: [{ id: 'user-file' }] }] }
  assert.equal(createAccountReplayBody(mediaBody), null)
  await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame()]), options({
    requestBody: mediaBody, sendChatRequest: async () => assert.fail('must not replay uploaded media')
  })), isRateLimitError)
})

test('no account rotation after client-visible final text or reasoning', async () => {
  for (const channel of ['content', 'reasoning']) {
    accountManager.accountRotator.reset()
    let delivered = ''
    const initial = channel === 'content'
      ? answerFrame('<agent_final>Already delivered')
      : frame({ choices: [{ delta: { phase: 'think', content: 'Already thinking.' }, finish_reason: null }] })
    await assert.rejects(runOpenAIAgentTurn(Readable.from([initial, failureFrame()]), options({
      [`on_${channel}_delta`]: text => { delivered += text },
      sendChatRequest: async () => assert.fail('must not mix another generation into visible output')
    })), isRateLimitError)
    assert.ok(delivered.length > 0, `${channel} guard was actually exercised`)
  }
})

test('WAF can switch once but never fans out through the entire account pool, and cools no account', async () => {
  let retries = 0
  const prefixKeys = []
  await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame('upstream_waf_challenge')]), options({
    agent_turn_max_attempts: 6,
    upstreamOptions: { contextPrefixKey: 'session-prefix' },
    sendChatRequest: async (body, requestOptions) => {
      retries += 1
      prefixKeys.push(requestOptions.contextPrefixKey)
      return { status: true, response: Readable.from([failureFrame('upstream_waf_challenge')]), currentAccount: requestOptions.currentAccount }
    }
  })), error => isWafChallengeError(error) && error.failedAccountEmail === accounts[1].email)
  assert.equal(retries, 1)
  assert.deepEqual(prefixKeys, ['session-prefix'], 'Qwen refused before reading the history: the switch reuses it')
  // A chat challenge follows Qwen's load, not the account (prod 2026-09-23..26: the same
  // accounts were challenged by day and answered by night). Both stay in rotation.
  for (const account of accounts.slice(0, 2)) {
    assert.ok(accountManager.accountRotator.getAccountByEmail(account.email), `${account.email} stays available`)
  }
})

test('quota failover respects the total attempt budget and preserves the final quota error', async () => {
  let retries = 0
  const prefixKeys = []
  await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame()]), options({
    agent_turn_max_attempts: 2,
    upstreamOptions: { contextPrefixKey: 'session-prefix' },
    sendChatRequest: async (body, requestOptions) => {
      retries += 1
      prefixKeys.push(requestOptions.contextPrefixKey)
      return { status: true, response: Readable.from([failureFrame()]), currentAccount: requestOptions.currentAccount }
    }
  })), error => isRateLimitError(error) && error.failedAccountEmail === accounts[1].email)
  assert.equal(retries, 1)
  assert.deepEqual(prefixKeys, [null], 'a quota switch re-uploads the full history on the new account')
})

test('no healthy replacement or disconnected client stops without new upstream requests', async () => {
  for (const disconnected of [false, true]) {
    accountManager.accountRotator.reset()
    if (!disconnected) accountManager.accountRotator.setAccounts([accounts[0]])
    else accountManager.accountRotator.setAccounts(accounts)
    await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame()]), options({
      isClientDisconnected: () => disconnected,
      sendChatRequest: async () => assert.fail('no retry is permitted')
    })), isRateLimitError)
  }
})

test('unrelated upstream errors are neither rotated nor marked as account exhaustion', async () => {
  await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame('Bad_Request')]), options({
    sendChatRequest: async () => assert.fail('business error must not rotate')
  })), error => error.code === 'Bad_Request')
  assert.equal(accountManager.accountRotator.getStats().available, accounts.length)
})

test('a protocol retry after failover stays bound to the replacement account and its context', async () => {
  let retries = 0
  const replacementBody = { messages: [{ role: 'user', content: 'new-short-prompt', files: [{ id: 'new-file' }] }] }
  const result = await runOpenAIAgentTurn(Readable.from([failureFrame()]), options({
    upstream_context: { chatId: 'old-chat', responseId: 'old-response' },
    sendChatRequest: async (body, requestOptions) => {
      retries += 1
      assert.equal(requestOptions.currentAccount.email, accounts[1].email)
      if (retries === 1) return {
        status: true, response: finishedStream('Still working'), chatId: 'new-chat',
        currentAccount: requestOptions.currentAccount, requestBody: replacementBody
      }
      assert.equal(requestOptions.chatId, 'new-chat')
      assert.equal(requestOptions.parentId, null, 'must not keep the old response ID')
      assert.equal(requestOptions.contextPrefixKey, null)
      assert.deepEqual(body.messages[0].files, [{ id: 'new-file' }])
      return { status: true, response: finishedStream(), currentAccount: requestOptions.currentAccount }
    }
  }))
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 3)
  assert.equal(result.currentAccount.email, accounts[1].email)
})

test('an exception during a later protocol retry names the replacement account, not the original', async () => {
  let retries = 0
  await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame()]), options({
    sendChatRequest: async (body, requestOptions) => {
      retries += 1
      if (retries === 1) return { status: true, response: finishedStream('Still working'), currentAccount: requestOptions.currentAccount }
      assertNoUpstreamFailure({ error: { code: 'quota_limit' } })
    }
  })), error => isRateLimitError(error) && error.failedAccountEmail === accounts[1].email && error.accountFailureRecorded)
  assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 2)
})

function createResponse() {
  return {
    output: '', headers: {}, headersSent: false, writableEnded: false, statusCode: 200,
    set(headers) { Object.assign(this.headers, headers); return this },
    status(statusCode) { this.statusCode = statusCode; return this },
    write(chunk) { this.headersSent = true; this.output += chunk; return true },
    end() { this.writableEnded = true },
    json(payload) { this.output = JSON.stringify(payload); this.headersSent = true; this.writableEnded = true }
  }
}

test('agent stream: a first-frame challenge switches accounts before anything is committed', async () => {
  const response = createResponse()
  await handleStreamResponse(response, Readable.from([failureFrame('upstream_waf_challenge')]), false, false, requestBody, options({
    sendChatRequest: async (body, requestOptions) => ({ status: true, response: finishedStream(), currentAccount: requestOptions.currentAccount })
  }))
  assert.equal(response.statusCode, 200)
  const chunks = response.output.split('\n\n').filter(block => block.startsWith('data: {')).map(block => JSON.parse(block.slice(6)))
  const roles = chunks.filter(chunk => chunk.choices?.[0]?.delta?.role)
  assert.equal(roles.length, 1, 'exactly one role chunk')
  assert.equal(chunks[0].choices[0].delta.role, 'assistant', 'and it comes first')
  assert.doesNotMatch(response.output, /"error"/)
  assert.match(response.output, /OK/)
})

test('agent stream: challenged on both accounts is a real 503 with Retry-After, not a 200 error frame', async () => {
  const response = createResponse()
  await handleStreamResponse(response, Readable.from([failureFrame('upstream_waf_challenge')]), false, false, requestBody, options({
    sendChatRequest: async (body, requestOptions) => ({
      status: true, response: Readable.from([failureFrame('upstream_waf_challenge')]), currentAccount: requestOptions.currentAccount
    })
  }))
  assert.equal(response.statusCode, 503)
  assert.ok(Number(response.headers['Retry-After']) > 0)
  assert.equal(JSON.parse(response.output).error.code, 'upstream_unavailable')
})

test('a switch that cannot start keeps its cause (challenge or quota) instead of an opaque 502', async () => {
  await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame('upstream_waf_challenge')]), options({
    sendChatRequest: async () => ({ status: false, message: 'chat creation failed' })
  })), isWafChallengeError)
  accountManager.accountRotator.reset()
  await assert.rejects(runOpenAIAgentTurn(Readable.from([failureFrame()]), options({
    sendChatRequest: async () => ({ status: false, message: 'chat creation failed' })
  })), isRateLimitError)
})

test('OpenAI controllers attribute successful JSON and SSE usage to the replacement only', async context => {
  const recorded = []
  context.mock.method(accountManager, 'accumulateStats', (email, kind, usage) => recorded.push({ email, kind, usage }))
  for (const stream of [false, true]) {
    accountManager.accountRotator.reset()
    const response = createResponse()
    const runtimeOptions = options({ sendChatRequest: async (body, requestOptions) => ({
      status: true, response: finishedStream(), currentAccount: requestOptions.currentAccount
    }) })
    if (stream) await handleStreamResponse(response, Readable.from([failureFrame()]), false, false, requestBody, runtimeOptions)
    else await handleNonStreamResponse(response, Readable.from([failureFrame()]), false, false, 'qwen-test', requestBody, runtimeOptions)
    assert.match(response.output, /OK/)
    assert.doesNotMatch(response.output, /insufficient_quota/)
  }
  assert.deepEqual(recorded.map(record => record.email), [accounts[1].email, accounts[1].email])
  assert.ok(recorded.every(record => record.usage.input === 4 && record.usage.output === 1))
})

test('controller reports exhausted pool with 429 and does not double-mark the original account', async context => {
  const recorded = []
  context.mock.method(accountManager, 'recordAccountQuotaExhausted', email => {
    recorded.push(email)
    accountManager.accountRotator.recordQuotaExhausted(email)
  })
  accountManager.accountRotator.setAccounts(accounts.slice(0, 2))
  const response = createResponse()
  await handleNonStreamResponse(response, Readable.from([failureFrame()]), false, false, 'qwen-test', requestBody, options({
    sendChatRequest: async (body, requestOptions) => ({ status: true, response: Readable.from([failureFrame()]), currentAccount: requestOptions.currentAccount })
  }))
  assert.equal(response.statusCode, 429)
  assert.deepEqual(recorded, accounts.slice(0, 2).map(account => account.email))
  assert.equal(JSON.parse(response.output).error.type, 'insufficient_quota')
})

// The daily-limit notice — qwen's answer that is the limit, in a normal 200 (Qwen2API-0mj) — gets the turn a
// switch to another account while one is left for the model, under a ceiling and by the age of the request
// (Qwen2API-jy9). Asked here of the runtime on its own, with no retry of a controller: it keeps its own count.
const NOTICE = "You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue."
const noticeStream = () => Readable.from([
  answerFrame(NOTICE),
  frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
  'data: [DONE]\n\n'
])

test('the daily-limit notice is switched while another account is left for the model, and is no attempt of the model’s', async () => {
  const asked = []
  const result = await runOpenAIAgentTurn(noticeStream(), options({
    agent_turn_max_attempts: 2,
    sendChatRequest: async (body, requestOptions) => {
      asked.push(requestOptions.currentAccount.email)
      return { status: true, response: asked.length === 1 ? noticeStream() : finishedStream(), currentAccount: requestOptions.currentAccount }
    }
  }))
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 1, 'the round that replaced the notice is the first attempt: the notice was none')
  assert.deepEqual(asked, [accounts[1].email, accounts[2].email])
  assert.equal(result.currentAccount.email, accounts[2].email)
  assert.equal(result.attempt.visibleText, 'OK')
  const rotator = accountManager.accountRotator
  for (const account of accounts.slice(0, 2)) {
    assert.deepEqual([...rotator.quotaCooldownUntil.get(account.email).keys()], ['qwen-test'])
  }
  assert.equal(rotator.quotaCooldownUntil.has(accounts[2].email), false)
})

test('the daily-limit notice with nobody left to switch to: the 429 of the quota, with the wait of the soonest mark', async () => {
  // The third account was put out of the model ten minutes ago by another request.
  accountManager.accountRotator.recordQuotaExhausted(accounts[2].email, 600, 'qwen-test')
  const asked = []
  await assert.rejects(runOpenAIAgentTurn(noticeStream(), options({
    sendChatRequest: async (body, requestOptions) => {
      asked.push(requestOptions.currentAccount.email)
      return { status: true, response: noticeStream(), currentAccount: requestOptions.currentAccount }
    }
  })), error => {
    assert.equal(error.dailyLimitNotice, true)
    assert.equal(describeUpstreamFailure(error).retryAfter, 600)
    return true
  })
  assert.deepEqual(asked, [accounts[1].email])
})

test('the daily-limit notice: the runtime keeps to the ceiling of the request’s switches, with no controller behind it', async () => {
  setWholeAnswerRetryForTests({ switchesMax: 1 })
  try {
    const asked = []
    await assert.rejects(runOpenAIAgentTurn(noticeStream(), options({
      sendChatRequest: async (body, requestOptions) => {
        asked.push(requestOptions.currentAccount.email)
        return { status: true, response: noticeStream(), currentAccount: requestOptions.currentAccount }
      }
    })), error => error.dailyLimitNotice === true)
    assert.deepEqual(asked, [accounts[1].email], 'one switch; the notice on the second account is the 429')
  } finally {
    setWholeAnswerRetryForTests()
  }
})
