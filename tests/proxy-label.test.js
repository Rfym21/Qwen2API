const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

// A proxy's letter for the worker's lines (Qwen2API-byl): the one `v2-acc.sh state` prints. The rule
// is the script's, so that a letter in the worker's log is found in the script's table; and account.js
// tells the client where the accounts are read, for the worker cannot count — it has no list. Browser
// mode, as on prod; the worker is a stand-in on loopback. Nothing reaches qwen.ai.
process.env.API_KEY = 'proxy-label-test-key'
process.env.V2_SESSION_MODE = 'browser'
process.env.QWEN_CHAT_PROXY_URL = 'https://chat.qwen.ai'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'
process.env.PROXY_URL = ''

const config = require('../src/config')
const { proxyLetters, proxyLabelOf } = require('../src/utils/proxy-label')

// The sixteen accounts of production on 2026-12-01, by their proxies alone (NOTES Qwen2API-atx, the
// table «маска → буква прокси»): twelve proxies, met in this order. A host is spelled in lower case,
// as the URL parser spells it — the script's and this one's alike.
const PRODUCTION = [
    'A', 'B', 'B', 'C', 'C', 'D', 'D', 'E', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'
].map((letter, at) => ({ email: `account-${at}@example.invalid`, proxy: `http://proxy-${letter.toLowerCase()}.invalid:8080` }))

test('Qwen2API-byl: the letters are v2-acc.sh state’s — by the first account behind each proxy, in the order the accounts are listed', () => {
    const letters = proxyLetters(PRODUCTION)
    // Twelve proxies, A to L, each by its host.
    assert.deepEqual([...letters], [...'ABCDEFGHIJKL'].map(letter => [`proxy-${letter.toLowerCase()}.invalid:8080`, letter]))
    // The first account's proxy is A wherever it stands in the list of hosts; an account met later does not re-letter its proxy.
    assert.equal(proxyLabelOf(PRODUCTION[5], PRODUCTION), 'D')
    assert.equal(proxyLabelOf(PRODUCTION[6], PRODUCTION), 'D')
    assert.equal(proxyLabelOf(PRODUCTION[15], PRODUCTION), 'L')
    // What the script's `proxyOf` makes of the same list, one letter per account.
    const script = accounts => {
        const proxies = new Map()
        return accounts.map(a => {
            if (!a.proxy) return 'no proxy'
            const host = new URL(a.proxy).host
            if (!proxies.has(host)) proxies.set(host, String.fromCharCode(65 + proxies.size))
            return proxies.get(host)
        })
    }
    assert.deepEqual(PRODUCTION.map(account => proxyLabelOf(account, PRODUCTION)), script(PRODUCTION))
})

test('Qwen2API-byl: what is said of an account — `direct` with no proxy, nothing for one the script gives no letter', () => {
    const accounts = [
        { email: 'plain@example.invalid', proxy: 'http://p.invalid:8080' },
        { email: 'with-credentials@example.invalid', proxy: 'http://user:secret@p.invalid:8080' },
        { email: 'none@example.invalid', proxy: null },
        { email: 'unparsed@example.invalid', proxy: 'not a proxy' }
    ]
    // The host is what names a proxy: credentials on the same host are the same proxy.
    assert.equal(proxyLabelOf(accounts[1], accounts), 'A')
    // An account without a proxy, with none of the application's own either: direct.
    assert.equal(proxyLabelOf(accounts[2], accounts), 'direct')
    assert.equal(proxyLabelOf({}, accounts), 'direct')
    // An address that does not parse gets no letter — and counts for none: the proxies after it are not shifted.
    assert.equal(proxyLabelOf(accounts[3], accounts), null)
    assert.deepEqual([...proxyLetters([{ proxy: 'not a proxy' }, { proxy: 'http://q.invalid:1' }])], [['q.invalid:1', 'A']])
    // The application's own proxy (PROXY_URL) is not in the script's table: no letter is made up for it.
    const saved = config.proxyUrl
    config.proxyUrl = 'http://global:8080'
    try {
        assert.equal(proxyLabelOf(accounts[2], accounts), null)
        assert.equal(proxyLabelOf({}, accounts), null)
    } finally {
        config.proxyUrl = saved
    }
    // Past the alphabet: the script goes on with brackets; a letter is a letter.
    const many = Array.from({ length: 27 }, (_, at) => ({ email: `m${at}@example.invalid`, proxy: `http://p${at}.invalid:1` }))
    assert.equal(proxyLabelOf(many[25], many), 'Z')
    assert.equal(proxyLabelOf(many[26], many), null)
    // Nothing to read the list from.
    assert.equal(proxyLabelOf(accounts[0], null), null)
    assert.equal(proxyLabelOf(accounts[0], undefined), null)
    assert.deepEqual([...proxyLetters(null)], [])
})

test('Qwen2API-byl: account.js tells the client where the accounts are, and a call of an account carries its proxy’s letter', async t => {
    const requests = []
    const server = http.createServer((req, res) => {
        let raw = ''
        req.on('data', chunk => { raw += chunk })
        req.on('end', () => {
            requests.push({ url: req.url, body: JSON.parse(raw) })
            const body = JSON.stringify({ token: 'worker-token', expiresAt: 1893456000, cookies: [] })
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
            res.end(body)
        })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const saved = { url: config.signinWorkerUrl, token: config.signinWorkerToken, accounts: null }
    config.signinWorkerUrl = `http://127.0.0.1:${server.address().port}`
    config.signinWorkerToken = ''
    const accountManager = require('../src/utils/account')
    const signinWorker = require('../src/utils/signin-worker-client')
    t.after(async () => {
        await accountManager._initPromise
        accountManager.destroy()
        if (saved.accounts) accountManager.accountTokens = saved.accounts
        Object.assign(config, { signinWorkerUrl: saved.url, signinWorkerToken: saved.token })
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
    })
    await accountManager._initPromise
    accountManager.destroy()
    saved.accounts = accountManager.accountTokens
    const accounts = [PRODUCTION[0], PRODUCTION[1], { email: 'later@example.invalid', proxy: PRODUCTION[0].proxy }]
    accountManager.accountTokens = accounts
    // Read at every call: the list as it is now.
    await signinWorker.renewSession(PRODUCTION[1].email, PRODUCTION[1])
    assert.equal(requests.at(-1).body.proxyLabel, 'B')
    await signinWorker.renewSession('later@example.invalid', accounts[2])
    assert.equal(requests.at(-1).body.proxyLabel, 'A')
    // An account removed shifts the letters after it, as the script's do.
    accountManager.accountTokens = [PRODUCTION[1], accounts[2]]
    await signinWorker.renewSession(PRODUCTION[1].email, PRODUCTION[1])
    assert.equal(requests.at(-1).body.proxyLabel, 'A')
})
