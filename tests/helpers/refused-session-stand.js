// The stand of the tests of Qwen2API-27f — a session qwen.ai refuses whatever a password sign-in gets: the
// application's modules loaded once, in browser mode, with the signin worker a stand-in in the require cache; the
// manager's three accounts; the material of sessions and frames; the recovery's clock and the logger's lines, reset
// before every test by the hooks a test file registers as it loads this. Nothing reaches qwen.ai: a call of the
// worker's the test did not script is refused with an error, never sent.
//
//   const stand = require('./helpers/refused-session-stand')
//   before(stand.init); beforeEach(stand.reset); afterEach(stand.restore); after(stand.close)
//
// The stand is loaded before anything else of the application's: it sets the environment and puts the stand-in in
// the require cache first. tests/session-refused-cooldown.test.js and tests/session-refused-retry.test.js stand on it.
const Module = require('node:module')
const axios = require('axios')
const { CookieJar } = require('tough-cookie')

process.env.API_KEY = 'session-refused-test-key'
process.env.V2_SESSION_MODE = 'browser'
process.env.QWEN_CHAT_PROXY_URL = 'https://chat.qwen.ai'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'
process.env.PROXY_URL = ''
process.env.CHAT_RETRY_COUNT = '0'
process.env.CHAT_RETRY_BACKOFF_MS = '0'
process.env.COMPLETIONS_TRANSPORT = 'axios'
// A worker is configured, and none is there: chats/new takes the road of the pages (CHAT_CREATION_TRANSPORT auto), and
// the stand-in below answers the worker's calls — nothing is sent to the address.
process.env.SIGNIN_WORKER_URL = 'http://127.0.0.1:1'
// The recovery's waits are read from the environment: a value set outside would move them.
delete process.env.V2_SESSION_RELOGIN_MIN_INTERVAL_MS
delete process.env.V2_SESSION_RECOVERY_MIN_INTERVAL_MS

// --- the signin worker's stand-in: in the require cache before anything loads the real one -----------------

const worker = {
    calls: { renew: [], acquire: [] },
    // What a reload and a sign-in harvest; a test may replace either.
    renew: () => null,
    acquire: () => null
}
const workerPath = require.resolve('../../src/utils/signin-worker-client')
const workerStub = new Module(workerPath)
workerStub.filename = workerPath
workerStub.loaded = true
const notHere = async call => { throw new Error(`offline test: the worker's ${call} is not driven from this file`) }
workerStub.exports = {
    renewSession: async (email, account, options) => {
        worker.calls.renew.push(email)
        return worker.renew(email, account, options)
    },
    acquireSession: async (email, password, account, options) => {
        worker.calls.acquire.push(email)
        return worker.acquire(email, password, account, options)
    },
    forgetAccount: () => notHere('forgetAccount'),
    egress: () => notHere('egress'),
    egressStream: () => notHere('egressStream'),
    EGRESS_OPEN_MARGIN_MS: 15000,
    FORGET_TIMEOUT_MS: 20000
}
require.cache[workerPath] = workerStub

// qwen's catalog as the tests of the model map stub it; the stub goes into the require cache first.
const UPSTREAM = [
    { id: 'qwen3.8-max', info: { meta: { chat_type: ['t2t', 'search'], think_skip: { enable: true } } } },
    { id: 'qwen3.7-plus', info: { meta: { chat_type: ['t2t', 'search'], think_skip: { enable: true } } } }
]
const modelsMapPath = require.resolve('../../src/models/models-map.js')
const modelsMapStub = new Module(modelsMapPath)
modelsMapStub.filename = modelsMapPath
modelsMapStub.loaded = true
modelsMapStub.exports = { getLatestModels: async () => UPSTREAM }
require.cache[modelsMapPath] = modelsMapStub

const accountManager = require('../../src/utils/account')
const AccountRotator = require('../../src/utils/account-rotator')
const v2sessions = require('../../src/utils/v2-session-store')
const sessionPersistence = require('../../src/utils/v2-session-persistence')
const registry = require('../../src/utils/account-registry')
const { getAccountCliState } = require('../../src/utils/cli-support')
const { ChatCreationError, DailyLimitNoticeError, unclassifiedFailure } = require('../../src/utils/upstream-error')
const { createWholeAnswerRetry, setWholeAnswerRetryForTests, WHOLE_ANSWER_RETRY_BUDGET_MS, SESSION_REFUSED_SWITCHES_MAX } =
    require('../../src/utils/whole-answer-retry')
const requestModule = require('../../src/utils/request.js')
const { logger } = require('../../src/utils/logger')

// --- material ----------------------------------------------------------------------------------

const REFUSED = 'upstream_session_unauthorized'
const MAX = 'qwen3.8-max'
const PLUS = 'qwen3.7-plus'
const MESSAGES = [{ role: 'user', content: 'Reply with the single word: pong' }]
const HOUR = 3600
// A fixture token expires a fixed moment in the future.
const EXPIRES_AT = Math.floor(Date.now() / 1000) + HOUR
const tokenWith = label => 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({
    sub: 'a@example.invalid', label, exp: EXPIRES_AT
})).toString('base64url') + '.fixture'
const jarWith = () => {
    const jar = new CookieJar()
    jar.setCookieSync('cna=fixture; Domain=.qwen.ai; Path=/; Secure', 'https://chat.qwen.ai/')
    return jar
}
/** A session as the store holds one: `reloggedIn` is what a sign-in's carries (v2-session-persistence.js#renew). */
const sessionOf = (label, extra = {}) => ({ token: tokenWith(label), expiresAt: EXPIRES_AT, jar: jarWith(), ...extra })
const signedIn = label => sessionOf(label, { reloggedIn: true })
const accountOf = (email, password = 'fixture-password') => ({ email, password, token: tokenWith(email) })
const FIRST = 'first@example.invalid'
const SECOND = 'second@example.invalid'
const THIRD = 'third@example.invalid'
const MINUTE = 60 * 1000
const THIRTY = 30 * MINUTE
/** What the counter of the logs reads the rotator's line by (tools/egress-log-watch.js). */
const MARK_LINE = /^账户 (\S+) 会话连续 (\d+) 次在完整登录后被拒 \(session_refused\)，暂停轮询 (\d+) 分钟，至 (\d\d:\d\d) UTC$/

// `pending`, or a failure after `ms`: nothing a test waits for may keep it for ever.
const within = (pending, ms = 5000, what = 'it') => new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error(`${what} did not happen in ${ms} ms`)), ms)
    Promise.resolve(pending).then(value => { clearTimeout(guard); resolve(value) }, error => { clearTimeout(guard); reject(error) })
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// --- frames ------------------------------------------------------------------------------------

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
const answer = content => [answerFrame(content), stopFrame(), 'data: [DONE]\n\n']
function streamOf(chunks) {
    async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
    const stream = gen()
    stream.on = () => stream
    return stream
}

// --- the manager, the clock, the logs ------------------------------------------------------------

// The clock the recovery reads and the collected lines, as two the tests move and read; the hooks as functions,
// for a test file to register where it loads the stand.
const rotator = () => accountManager.accountRotator
const clock = { now: 0 }
// The clock of the rotator's mark of a refused session (account-rotator.js#setSessionClockForTests), moved as the
// recovery's is: a test goes past the mark's five minutes without sleeping through them.
const wall = { now: 0 }
const held = { lines: () => [] }
const lines = () => held.lines()
const init = async () => { await accountManager._initPromise; accountManager.destroy() }
const reset = () => {
    worker.calls.renew.length = 0
    worker.calls.acquire.length = 0
    worker.renew = () => sessionOf('reloaded')
    worker.acquire = () => sessionOf('signed-in')
    // The recovery keeps its own clock, so that its waits can be gone past without sleeping.
    sessionPersistence.resetRecoveryForTests()
    clock.now = Date.now()
    sessionPersistence.setRecoveryClockForTests(() => clock.now)
    wall.now = Date.now()
    AccountRotator.setSessionClockForTests(() => wall.now)
    setWholeAnswerRetryForTests({})
    const accounts = [accountOf(FIRST), accountOf(SECOND), accountOf(THIRD)]
    accountManager.accountTokens = accounts
    accountManager.isInitialized = true
    accountManager.accountRotator = new AccountRotator()
    rotator().setAccounts(accounts)
    for (const email of v2sessions.sessions.keys()) v2sessions.deleteSession(email)
    // The logger collected: level, tag, message.
    const taken = { warn: logger.warn, info: logger.info, error: logger.error, success: logger.success }
    const collected = []
    for (const level of Object.keys(taken)) logger[level] = (message, tag = '') => { collected.push(`${level} ${tag} ${String(message)}`) }
    held.lines = () => collected
}
const restore = () => {
    sessionPersistence.setRecoveryClockForTests(null)
    sessionPersistence.resetRecoveryForTests()
    AccountRotator.setSessionClockForTests(null)
    setWholeAnswerRetryForTests({})
}
const close = () => { accountManager.destroy() }
/** The rotator's lines of a mark, as the logger was asked to print them (account-rotator.js#recordSessionRefused). */
const markLines = () => lines().filter(line => line.includes('(session_refused)'))

module.exports = {
    accountManager, AccountRotator, v2sessions, sessionPersistence, registry, worker, workerStub, notHere, requestModule, axios, logger,
    getAccountCliState, ChatCreationError, DailyLimitNoticeError, unclassifiedFailure,
    createWholeAnswerRetry, setWholeAnswerRetryForTests, WHOLE_ANSWER_RETRY_BUDGET_MS, SESSION_REFUSED_SWITCHES_MAX,
    REFUSED, MAX, PLUS, MESSAGES, HOUR, EXPIRES_AT, tokenWith, sessionOf, signedIn, accountOf, FIRST, SECOND, THIRD, MINUTE, THIRTY, MARK_LINE,
    within, sleep, answer, streamOf, rotator, lines, markLines, clock, wall, init, reset, restore, close,
    SESSION_REFUSALS_BEFORE_COOLDOWN: sessionPersistence.SESSION_REFUSALS_BEFORE_COOLDOWN
}
