const test = require('node:test')
const assert = require('node:assert/strict')

// GET /accountStats says when the rotator took each account last — `lastUsed`, as the rotator keeps it
// (Qwen2API-i3p, item 3). The rotator's order is not the order of /api/getAllAccounts, so neither the list
// nor the logs tell which account a request will go to; the host scripts read it off this field, which the
// route did not give. Offline: the accounts are the manager's own, nothing reaches qwen.ai.
process.env.API_KEY = 'account-stats-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'

const accountManager = require('../src/utils/account')
const router = require('../src/routes/accounts')
const handler = router.stack.find(layer => layer.route?.path === '/accountStats').route.stack.at(-1).handle

test.before(async () => { await accountManager._initPromise; accountManager.destroy() })

const token = exp => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`
const exp = Math.floor(Date.now() / 1000) + 3600

// What the route answers for the accounts installed meanwhile; the manager's own accounts are put back after.
async function withAccounts(accounts, fn) {
    const original = accountManager.accountTokens
    accountManager.accountTokens = accounts
    accountManager.accountRotator.setAccounts(accounts)
    try {
        return await fn(async () => {
            const res = {
                statusCode: 200,
                status(code) { this.statusCode = code; return this },
                json(payload) { this.body = payload; return this }
            }
            await handler({}, res)
            return res
        })
    } finally {
        accountManager.accountTokens = original
        accountManager.accountRotator.setAccounts(original)
    }
}

test('accountStats carries lastUsed of each account — null until the rotator takes it, the moment it did after (Qwen2API-i3p)', async () => {
    const accounts = ['one', 'two', 'three'].map(name => ({
        email: `${name}@example.invalid`, password: 'synthetic', token: token(exp)
    }))
    await withAccounts(accounts, async read => {
        let res = await read()
        assert.equal(res.statusCode, 200)
        assert.deepEqual(res.body.accounts.map(({ email, lastUsed }) => [email, lastUsed]), [
            ['one@example.invalid', null],
            ['two@example.invalid', null],
            ['three@example.invalid', null]
        ])
        // The rotator takes an account — the least used of those available — and keeps the moment it did.
        const before = Date.now()
        const taken = accountManager.accountRotator.getNextAccount()
        const after = Date.now()
        assert.ok(taken, 'an account is taken')
        res = await read()
        const kept = accountManager.accountRotator.getStats().usageStats
        const first = {}
        for (const [i, account] of res.body.accounts.entries()) {
            if (account.email === taken.email) {
                const lastUsed = account.lastUsed
                assert.ok(Number.isInteger(lastUsed) && before <= lastUsed && lastUsed <= after, `${account.email}: ${lastUsed}`)
                // What the route says is what the rotator keeps, not a time of its own.
                assert.equal(lastUsed, kept[account.email].lastUsed)
                first[account.email] = lastUsed
            } else {
                assert.equal(account.lastUsed, null, account.email)
            }
        }
        // Asked again later, the moment is the same: the time the rotator took the account, not the time of asking.
        await new Promise(resolve => setTimeout(resolve, 10))
        res = await read()
        assert.deepEqual(res.body.accounts.map(account => [account.email, account.lastUsed]), res.body.accounts.map(account =>
            [account.email, first[account.email] === undefined ? null : first[account.email]]))
        // The rest of an account's record is as it was: one field more, none moved.
        assert.deepEqual(Object.keys(res.body.accounts[0]).sort(),
            ['cliQuotaLimit', 'cliRequestNumber', 'email', 'lastUsed', 'stats', 'status'])
        assert.deepEqual(Object.keys(res.body).sort(), ['accounts', 'cliQuotaLimit'])
    })
})

test('an account the rotator’s list does not hold says lastUsed null — the field is there, not gone (Qwen2API-i3p)', async () => {
    const accounts = ['one', 'two', 'three'].map(name => ({
        email: `${name}@example.invalid`, password: 'synthetic', token: token(exp)
    }))
    await withAccounts(accounts, async read => {
        // In the app the manager's list and the rotator's are one list; here they are not — the rotator was given
        // two of the three, and the route is asked of all three. An undefined would be left out of the JSON on the wire.
        accountManager.accountRotator.setAccounts(accounts.slice(1))
        try {
            const res = await read()
            assert.equal(res.statusCode, 200)
            assert.deepEqual(res.body.accounts.map(({ email, lastUsed }) => [email, lastUsed]), [
                ['one@example.invalid', null],
                ['two@example.invalid', null],
                ['three@example.invalid', null]
            ])
            assert.equal(JSON.stringify(res.body).match(/"lastUsed":null/g).length, 3)
        } finally {
            accountManager.accountRotator.setAccounts(accounts)
        }
    })
})
