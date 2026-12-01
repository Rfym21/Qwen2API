// An account whose session qwen.ai refuses whatever a password sign-in gets is put out of rotation (Qwen2API-27f,
// 2026-12-01). On prod one account out of sixteen was refused on chats/new for thirteen hours, and every request of
// its turn was a refused chats/new, a sign-in, a second refused chats/new and a 502.
//
// The session a password sign-in just got is refused again — counted by the session recovery (v2-session-persistence.js#
// escalateToRelogin), and the second in a row puts the account out for half an hour (src/utils/account-rotator.js#
// recordSessionRefused). Meanwhile no recovery of its session is made: neither a reload nor a sign-in (renew). The
// mark ends by its time, and when qwen.ai accepts a session of the account (markSessionAccepted). /accountStats shows
// the account as `cooldown`, and since then says why (src/utils/cli-support.js#getAccountCliState).
//
// What the refusal makes of the request is tests/session-refused-retry.test.js. Both stand on helpers/refused-session-stand.
const test = require('node:test')
const { describe, it, before, beforeEach, afterEach, after } = test
const assert = require('node:assert/strict')
const stand = require('./helpers/refused-session-stand')
const {
    accountManager, AccountRotator, v2sessions, sessionPersistence, registry, worker, getAccountCliState,
    REFUSED, MAX, PLUS, HOUR, EXPIRES_AT, FIRST, SECOND, THIRD, MINUTE, THIRTY, MARK_LINE, SESSION_REFUSALS_BEFORE_COOLDOWN,
    sessionOf, signedIn, accountOf, within, rotator, lines, markLines, clock, wall
} = stand
before(stand.init); beforeEach(stand.reset); afterEach(stand.restore); after(stand.close)

// ===================================================================================
// The rotator's mark
// ===================================================================================
describe('the rotator: an account whose session sign-ins do not mend is put out of rotation for half an hour, and taken again when that is over', () => {
    it('the mark keeps the account from every selection, and says so once: the reason, how long, until when', () => {
        const rotator = new AccountRotator()
        rotator.setAccounts([accountOf(FIRST), accountOf(SECOND)])
        // The mark reads the stand's clock of it (account-rotator.js#setSessionClockForTests).
        const before = wall.now
        const until = rotator.recordSessionRefused(FIRST, 2)
        assert.equal(until, before + THIRTY, 'half an hour from now')
        // One line, in the shape the counter of the logs reads.
        const marked = markLines()
        assert.equal(marked.length, 1)
        assert.ok(marked[0].startsWith('warn ACCOUNT '), `a warning, under ACCOUNT, as the quota mark's is: ${marked[0]}`)
        const found = MARK_LINE.exec(marked[0].slice(marked[0].indexOf('账户')))
        assert.ok(found, marked[0])
        assert.equal(found[1], FIRST)
        assert.equal(found[2], '2')
        assert.equal(found[3], '30')
        assert.equal(found[4], new Date(until).toISOString().slice(11, 16), 'the line says when the mark ends, in UTC')
        // Kept out of every way the rotator has of taking an account.
        assert.equal(rotator.getNextAccount().email, SECOND)
        assert.equal(rotator.getNextAccount([SECOND]), null, 'with the other one excluded there is nobody: the marked one is not taken')
        assert.equal(rotator.getAccountByEmail(FIRST), null)
        // Said in the stats /accountStats is made of.
        const stats = rotator.getStats()
        assert.equal(stats.available, 1)
        assert.equal(stats.inCooldown, 1)
        assert.equal(stats.usageStats[FIRST].available, false)
        assert.equal(stats.usageStats[FIRST].sessionCooldownEndsAt, until)
        assert.equal(stats.usageStats[FIRST].lastErrorCode, AccountRotator.SESSION_REFUSED)
        assert.equal(stats.usageStats[FIRST].quotaCooldowns.length, 0, 'a session mark is no quota mark')
        // Not the quota's "every account is out": a request that gets no account here is not answered with a wait.
        assert.equal(rotator.quotaWaitMs(MAX), null)
        assert.equal(rotator.sessionRefusedUntil(FIRST), until)
        assert.equal(rotator.sessionRefusedUntil(SECOND), null)
        // Without an account there is nothing to mark, and nothing is said.
        assert.equal(rotator.recordSessionRefused('', 2), null)
        assert.equal(markLines().length, 1)
    })

    it('the mark ends by its time — the account is taken again, its record of it gone', () => {
        const rotator = new AccountRotator()
        rotator.setAccounts([accountOf(FIRST)])
        // The mark has its own clock (account-rotator.js#setSessionClockForTests): moved, not slept through.
        let now = Date.now()
        AccountRotator.setSessionClockForTests(() => now)
        try {
            const until = rotator.recordSessionRefused(FIRST, 2)
            assert.equal(until, now + THIRTY)
            assert.equal(rotator.getNextAccount(), null, 'out, with the other accounts none')
            now += THIRTY - 1
            assert.equal(rotator.sessionRefusedUntil(FIRST), until)
            now += 1
            assert.equal(rotator.sessionRefusedUntil(FIRST), null)
            assert.equal(rotator.getNextAccount().email, FIRST)
            assert.equal(rotator.getStats().usageStats[FIRST].sessionCooldownEndsAt, null)
            assert.equal(rotator.getStats().inCooldown, 0)
            assert.equal(rotator.sessionCooldownUntil.has(FIRST), false, 'the record does not stay behind')
            assert.equal(rotator.sessionProbeAt.has(FIRST), false)
        } finally {
            AccountRotator.setSessionClockForTests(null)
        }
    })

    it('the mark has a probe: once every five minutes, while it lasts, the account is taken again — one request, then none for five more minutes', () => {
        const rotator = new AccountRotator()
        rotator.setAccounts([accountOf(FIRST), accountOf(SECOND)])
        let now = Date.now()
        AccountRotator.setSessionClockForTests(() => now)
        try {
            rotator.recordSessionRefused(FIRST, 2)
            const onlyFirst = [SECOND]
            assert.equal(rotator.sessionProbeOpen(FIRST), false)
            // Five minutes of the mark: the account is taken by nothing.
            now += 5 * MINUTE - 1000
            assert.equal(rotator.getNextAccount(onlyFirst), null)
            // Then the probe opens: one request takes it — and arms the next probe five minutes on. The careful count
            // of the stats keeps it out even now.
            now += 1000
            assert.equal(rotator.sessionProbeOpen(FIRST), true)
            assert.equal(rotator.getStats().available, 1, 'a probed account is counted out for the whole mark')
            assert.equal(rotator.getNextAccount(onlyFirst)?.email, FIRST)
            assert.equal(rotator.sessionProbeOpen(FIRST), false, 'the probe was made')
            now += 1000
            assert.equal(rotator.getNextAccount(onlyFirst), null, 'not twice in one interval')
            now += 5 * MINUTE - 1000
            assert.equal(rotator.getNextAccount(onlyFirst)?.email, FIRST, 'the next probe')
            // The careful count of the stats keeps it out for the whole mark, probe or no probe.
            const stats = rotator.getStats()
            assert.equal(stats.available, 1)
            assert.equal(stats.usageStats[FIRST].available, false)
            assert.equal(stats.usageStats[FIRST].sessionCooldownEndsAt, now + (THIRTY - 10 * MINUTE), 'ten minutes of the mark have gone')
            // An account without a mark has no probe.
            assert.equal(rotator.sessionProbeOpen(SECOND), false)
            rotator.noteSessionProbe(SECOND)
            // The mark over: the account is every request's again.
            now += THIRTY - 10 * MINUTE
            assert.equal(rotator.getNextAccount(onlyFirst)?.email, FIRST)
            now += 1
            assert.equal(rotator.getNextAccount(onlyFirst)?.email, FIRST)
        } finally {
            AccountRotator.setSessionClockForTests(null)
        }
    })

    it('an accepted session ends the mark with what it said of the account’s last error; a later error of another kind stays', () => {
        const rotator = new AccountRotator()
        rotator.setAccounts([accountOf(FIRST), accountOf(SECOND)])
        rotator.recordSessionRefused(FIRST, 2)
        assert.equal(rotator.lastErrorCode.get(FIRST), AccountRotator.SESSION_REFUSED)
        rotator.clearSessionRefused(FIRST)
        assert.equal(rotator.lastErrorCode.get(FIRST), undefined, 'not `warn` for a refusal that is over')
        assert.equal(rotator.lastErrorAt.get(FIRST), undefined)
        rotator.recordSessionRefused(FIRST, 2)
        rotator.recordError(FIRST, 429)
        rotator.clearSessionRefused(FIRST)
        assert.equal(rotator.lastErrorCode.get(FIRST), 429, 'what came after the mark is not the mark’s to end')
    })

    it('the quota’s wait is asked of the accounts the quota keeps out: an account out for its session is passed over by it', () => {
        const rotator = new AccountRotator()
        rotator.setAccounts([accountOf(FIRST), accountOf(SECOND)])
        rotator.recordSessionRefused(FIRST, 2)
        // Only the session's mark: no quota keeps an account out, and there is no wait to give.
        assert.equal(rotator.quotaWaitMs(MAX), null)
        // Every other account out of the model by the quota: the wait is the quota's, as it would be without the mark.
        rotator.recordQuotaExhausted(SECOND, 1200, MAX)
        assert.ok(rotator.quotaWaitMs(MAX) > 1100 * 1000 && rotator.quotaWaitMs(MAX) <= 1200 * 1000)
        assert.equal(rotator.quotaWaitMs(PLUS), null, 'for a model the quota does not keep out')
    })

    it('qwen.ai accepting a session of the account ends the mark at once; a token refresh does not; a removed account’s record goes', () => {
        const rotator = new AccountRotator()
        rotator.setAccounts([accountOf(FIRST), accountOf(SECOND)])
        rotator.recordSessionRefused(FIRST, 2)
        // account.js calls this after every token refresh (a timer's doing): were the mark to end there, the
        // account would be back in rotation at the next tick.
        rotator.resetFailures(FIRST)
        assert.notEqual(rotator.sessionRefusedUntil(FIRST), null)
        rotator.clearSessionRefused(FIRST)
        assert.equal(rotator.sessionRefusedUntil(FIRST), null)
        assert.equal(rotator.getNextAccount().email, FIRST, 'taken again at once')
        // Marked again, then gone from the list: nothing of it stays for an account added again.
        rotator.recordSessionRefused(FIRST, 2)
        rotator.setAccounts([accountOf(SECOND)])
        assert.equal(rotator.sessionCooldownUntil.has(FIRST), false)
        assert.equal(rotator.sessionProbeAt.has(FIRST), false, 'the probe’s record goes with the mark')
        rotator.recordSessionRefused(SECOND, 2)
        rotator.reset()
        assert.equal(rotator.sessionRefusedUntil(SECOND), null)
        assert.equal(rotator.sessionProbeAt.has(SECOND), false)
    })
})

// ===================================================================================
// The session recovery's count
// ===================================================================================
describe('the session recovery: two sign-ins in a row whose session is refused at once put the account out; and while it is out, nothing is recovered', () => {
    it('one refusal is no mark; the second in a row is; the mark’s own renewal and every recovery after it make no call to the worker', async () => {
        const account = accountOf(FIRST)
        // Cycle 1, as prod had it: the session a sign-in got is refused, and the recovery signs the account in.
        v2sessions.setSession(FIRST, signedIn('sign-in-1'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST), 5000, 'the cycle’s renewal')
        assert.equal(rotator().sessionRefusedUntil(FIRST), null, 'one sign-in refused its session: not yet')
        assert.equal(markLines().length, 0)
        assert.deepEqual(worker.calls.acquire, [FIRST], 'the background renewal signed the account in, as a recovery does for an account that needs a sign-in')
        assert.equal(v2sessions.sessions.get(FIRST).reloggedIn, true)
        // Cycle 2, ten minutes on: that session is refused at once.
        clock.now += 10 * MINUTE
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST), 5000, 'the marked cycle’s renewal')
        const until = rotator().sessionRefusedUntil(FIRST)
        assert.ok(until > Date.now() + 29 * MINUTE, 'half an hour from now')
        assert.equal(markLines().length, 1)
        assert.match(markLines()[0].slice(markLines()[0].indexOf('账户')), MARK_LINE)
        assert.match(markLines()[0], /会话连续 2 次/)
        assert.deepEqual(worker.calls.acquire, [FIRST], 'the renewal the second refusal scheduled made no sign-in')
        assert.deepEqual(worker.calls.renew, [], 'nor a reload')
        // While the mark is in force, no recovery of the account's session reaches the worker — asked of a
        // request, of a refusal that escalates, of an invalidation.
        clock.now += 10 * MINUTE
        assert.equal(await sessionPersistence.recoverSession(FIRST, account, REFUSED), null)
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST), 5000, 'the renewal while marked')
        // Past the recovery interval, so that the invalidation is not waved off as throttled: it reaches the mark's check.
        clock.now += MINUTE
        v2sessions.setSession(FIRST, signedIn('sign-in-2b'))
        sessionPersistence.invalidateSession(FIRST, account, 401)
        await within(sessionPersistence.renewals.get(FIRST), 5000, 'the renewal after an invalidation')
        assert.ok(v2sessions.sessions.has(FIRST), 'and the session the mark keeps is not dropped either: no renewal would follow it')
        assert.equal(sessionPersistence.sessionCoolingDown(FIRST), 'closed')
        assert.equal(sessionPersistence.sessionCoolingDown(SECOND), null)
        assert.deepEqual(worker.calls.acquire, [FIRST])
        assert.deepEqual(worker.calls.renew, [])
        // Another account is not touched by it.
        assert.equal(rotator().sessionRefusedUntil(SECOND), null)
        assert.equal(rotator().getNextAccount().email !== FIRST, true)
        assert.equal(SESSION_REFUSALS_BEFORE_COOLDOWN, 2, 'two sign-ins in a row, as the tests above count them')
    })

    it('a session that was got by a reload, not by a sign-in, is not counted; a sign-in is counted once, by every request that finds its session refused', async () => {
        const account = accountOf(FIRST)
        // A reload's session refused again: the next recovery is a sign-in (that is what escalateToRelogin is for), nothing is counted.
        v2sessions.setSession(FIRST, sessionOf('reload'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        assert.equal(rotator().sessionRefusedUntil(FIRST), null)
        // The sign-in that followed has its session refused: one.
        assert.equal(v2sessions.sessions.get(FIRST).reloggedIn, true)
        clock.now += 10 * MINUTE
        // Two requests of one moment find that session refused: the second shares the renewal the first
        // scheduled, and the count — once per sign-in.
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        assert.equal(rotator().sessionRefusedUntil(FIRST), null, 'one sign-in refused its session, by two requests: not yet')
        assert.equal(markLines().length, 0)
    })

    it('qwen.ai accepting a session of the account ends the count and the mark: the next refusal is a first one again', async () => {
        const account = accountOf(FIRST)
        for (const label of ['sign-in-1', 'sign-in-2']) {
            v2sessions.setSession(FIRST, signedIn(label))
            sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
            await within(sessionPersistence.renewals.get(FIRST))
        }
        assert.notEqual(rotator().sessionRefusedUntil(FIRST), null)
        assert.equal(markLines().length, 1)
        // chats/new passed on the account (browser-egress.js#accepted).
        sessionPersistence.markSessionAccepted(FIRST)
        assert.equal(rotator().sessionRefusedUntil(FIRST), null)
        assert.equal(rotator().getNextAccount([SECOND, THIRD])?.email, FIRST, 'taken again at once: with the other two passed over, it is the one left')
        // The next sign-in whose session is refused is the first of a new count.
        clock.now += 20 * MINUTE
        v2sessions.setSession(FIRST, signedIn('sign-in-3'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        assert.equal(rotator().sessionRefusedUntil(FIRST), null)
        assert.equal(markLines().length, 1, 'no second line')
    })

    it('the tests’ own reset drops the count and the cooldown it set, on the rotator the tests keep: a test’s account is not still out of rotation for the test before', async () => {
        const account = accountOf(FIRST)
        for (const label of ['sign-in-1', 'sign-in-2']) {
            v2sessions.setSession(FIRST, signedIn(label))
            sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
            await within(sessionPersistence.renewals.get(FIRST))
        }
        assert.notEqual(rotator().sessionRefusedUntil(FIRST), null)
        // What the stand does before every test — here on the same rotator, as a test file does that keeps its
        // rotator from test to test (tests/browser-egress.test.js): without this, 46 of its tests went red in a row.
        sessionPersistence.resetRecoveryForTests()
        assert.equal(rotator().sessionRefusedUntil(FIRST), null, 'the cooldown went with the count')
        // The count is gone too: one refused sign-in is a first one again.
        clock.now += 20 * MINUTE
        v2sessions.setSession(FIRST, signedIn('sign-in-3'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        assert.equal(rotator().sessionRefusedUntil(FIRST), null)
        assert.equal(markLines().length, 1, 'no second line')
    })

    it('an account refused again once its mark is over is put out at once — for one sign-in more, not two — and the line says three', async () => {
        const account = accountOf(FIRST)
        // The mark's clock is the stand's: gone past the half-hour, so that the mark is over before the third cycle.
        for (const label of ['sign-in-1', 'sign-in-2']) {
            v2sessions.setSession(FIRST, signedIn(label))
            sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
            await within(sessionPersistence.renewals.get(FIRST))
        }
        assert.equal(markLines().length, 1)
        wall.now += THIRTY
        assert.equal(rotator().sessionRefusedUntil(FIRST), null, 'over by its time; the count stayed')
        clock.now += 20 * MINUTE
        v2sessions.setSession(FIRST, signedIn('sign-in-3'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        assert.notEqual(rotator().sessionRefusedUntil(FIRST), null, 'put out at once')
        assert.equal(markLines().length, 2)
        assert.match(markLines()[1], /会话连续 3 次/)
    })

    it('a removed account leaves its count and its mark: one added again does not inherit either', async () => {
        const account = accountOf(FIRST)
        v2sessions.setSession(FIRST, signedIn('sign-in-1'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        clock.now += 10 * MINUTE
        v2sessions.setSession(FIRST, signedIn('sign-in-2'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        assert.notEqual(rotator().sessionRefusedUntil(FIRST), null)
        // What removeAccount does with the session's recovery (account.js, through forgetRecovery), and what
        // adding the account again does (registry.noteAdded): from here on its calls reach the worker again.
        sessionPersistence.forgetRecovery(FIRST)
        registry.noteAdded(FIRST)
        assert.equal(rotator().sessionRefusedUntil(FIRST), null, 'the mark went with the account')
        // Added again: a sign-in whose session is refused is a first one.
        clock.now += 20 * MINUTE
        v2sessions.setSession(FIRST, signedIn('sign-in-again'))
        sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
        await within(sessionPersistence.renewals.get(FIRST))
        const seen = JSON.stringify({ calls: worker.calls, removed: registry.accountRemoved(FIRST), inFlight: sessionPersistence.renewals.has(FIRST), lines: lines() })
        // Cycle 1 signed in once; the marked cycle made no call; this one, a first refusal again, signs in once more.
        assert.equal(worker.calls.acquire.length, 2, `the account added again is signed in again: a first refusal’s renewal, as for any account that needs a sign-in\n${seen}`)
        assert.deepEqual(worker.calls.renew, [])
        assert.equal(rotator().sessionRefusedUntil(FIRST), null)
        assert.equal(markLines().length, 1)
    })

    it('without the account manager loaded — nowhere to put the account out of — a refusal costs nothing but its line of recovery', async () => {
        const account = accountOf(FIRST)
        const manager = require('../src/utils/account-registry').manager
        require('../src/utils/account-registry').manager = null
        try {
            for (const label of ['sign-in-1', 'sign-in-2']) {
                v2sessions.setSession(FIRST, signedIn(label))
                sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
                await within(sessionPersistence.renewals.get(FIRST))
                clock.now += 10 * MINUTE
            }
            assert.equal(markLines().length, 0)
            assert.deepEqual(worker.calls.acquire, [FIRST, FIRST], 'the recovery went on as it did before: nothing was put out')
        } finally {
            require('../src/utils/account-registry').manager = manager
        }
    })
})

// ===================================================================================
// The mark's probe in the recovery — a reload, by no password; and the refresh passes the account by
// ===================================================================================
describe('the mark’s probe: once every five minutes the account’s page may be reloaded, and by no password a sign-in is made; the token refresh passes the account by', () => {
    /** Two sign-ins in a row refused their session: the account is out of rotation, its probe closed. */
    const marked = async () => {
        const account = accountOf(FIRST)
        for (const label of ['sign-in-1', 'sign-in-2']) {
            v2sessions.setSession(FIRST, signedIn(label))
            sessionPersistence.escalateToRelogin(FIRST, account, REFUSED)
            await within(sessionPersistence.renewals.get(FIRST))
        }
        assert.notEqual(rotator().sessionRefusedUntil(FIRST), null)
        worker.calls.renew.length = 0
        worker.calls.acquire.length = 0
        return account
    }

    it('closed for five minutes, then open: the open probe recovers by a reload, arms the next one five minutes on, and never signs in', async () => {
        const account = await marked()
        assert.equal(sessionPersistence.sessionCoolingDown(FIRST), 'closed')
        // Five minutes on: open. The account waits for a sign-in, and one would be allowed — and is not made: the page is reloaded.
        wall.now += 5 * MINUTE
        clock.now += 5 * MINUTE
        assert.equal(sessionPersistence.sessionCoolingDown(FIRST), 'open')
        const live = await sessionPersistence.recoverSession(FIRST, account, REFUSED)
        assert.equal(live?.token, sessionOf('reloaded').token, 'the reload’s session')
        assert.deepEqual(worker.calls.renew, [FIRST])
        assert.deepEqual(worker.calls.acquire, [], 'no password on a probe')
        // The probe was made: closed again, five minutes more.
        assert.equal(rotator().sessionProbeOpen(FIRST), false)
        clock.now += MINUTE
        assert.equal(await sessionPersistence.recoverSession(FIRST, account, REFUSED), null)
        assert.equal(worker.calls.renew.length, 1, 'no second reload inside the interval')
        // A dead profile on a probe fails the recovery, and still costs no password.
        worker.renew = () => { throw Object.assign(new Error('no profile'), { sessionLost: true }) }
        wall.now += 5 * MINUTE
        clock.now += 5 * MINUTE
        assert.equal(await sessionPersistence.recoverSession(FIRST, account, REFUSED), null)
        assert.deepEqual(worker.calls.acquire, [])
        // What the mark is against — the same dead profile, the mark over: the sign-in is made, as for any account that needs one.
        wall.now += THIRTY - 10 * MINUTE
        clock.now += 20 * MINUTE
        assert.equal(sessionPersistence.sessionCoolingDown(FIRST), null)
        assert.notEqual(await sessionPersistence.recoverSession(FIRST, account, REFUSED), null)
        assert.deepEqual(worker.calls.acquire, [FIRST])
    })

    it('the timer’s cycle of the token refresh passes the account by, and counts it neither way', async () => {
        await marked()
        const refreshed = []
        accountManager.refreshAccountToken = async email => { refreshed.push(email); return true }
        accountManager._delay = async () => {}
        const taken = await accountManager._refreshDueTokens(24, false)
        assert.equal(refreshed.includes(FIRST), false, 'the marked account is not asked for its session')
        assert.deepEqual(refreshed, [SECOND, THIRD])
        assert.equal(taken, 2, 'neither a success nor a failure of the cycle')
        assert.equal(lines().filter(line => line.startsWith('info TOKEN') && line.includes(FIRST) && line.includes(`(${AccountRotator.SESSION_REFUSED})`) && line.includes('跳过刷新')).length, 1)
    })

    it('a refresh that finds the profile dead does not sign the account in while it is marked — and does once it is not', async () => {
        await marked()
        worker.renew = () => { throw Object.assign(new Error('no profile'), { sessionLost: true }) }
        const { tokenManager } = accountManager
        // Asked for by hand (routes /refreshAccount, /forceRefreshAllAccounts): it ends as the failure it is, and no password is spent.
        assert.equal(await tokenManager.refreshBrowserSession(accountOf(FIRST)), null)
        assert.deepEqual(worker.calls.acquire, [], 'no password while marked')
        // Another account, not marked: the dead profile is signed in, as it always was.
        assert.notEqual(await tokenManager.refreshBrowserSession(accountOf(SECOND)), null)
        assert.deepEqual(worker.calls.acquire, [SECOND])
    })
})

// ===================================================================================
// /accountStats: the account is `cooldown`, and says why
// ===================================================================================
describe('/accountStats: an account put out for its session is `cooldown`, and cooldownReason says it is the session', () => {
    const account = { email: FIRST, stats: {}, expires: EXPIRES_AT + 48 * HOUR }
    const record = (extra = {}) => ({ cooldownEndsAt: null, quotaCooldownEndsAt: null, sessionCooldownEndsAt: null, lastErrorAt: null, lastErrorCode: null, quotaCooldowns: [], ...extra })
    it('the session’s mark; the quota’s when it ends later; the five-minute cooldown’s when it is the only one; nothing while none is in force', () => {
        const now = Date.now()
        const none = getAccountCliState(account, record(), now).status
        assert.equal(none.kind, 'active')
        assert.equal(none.cooldownReason, null)
        const sessionEnds = now + 10 * MINUTE
        const session = getAccountCliState(account, record({ sessionCooldownEndsAt: sessionEnds, lastErrorCode: 'session_refused' }), now).status
        assert.equal(session.kind, 'cooldown')
        assert.equal(session.cooldownReason, 'session_refused')
        assert.equal(session.cooldownEndsAt, sessionEnds)
        // A quota mark ending later is what keeps the account out longest: it is the reason, as its end is cooldownEndsAt.
        const quotaEnds = now + 60 * MINUTE
        const both = getAccountCliState(account, record({ sessionCooldownEndsAt: sessionEnds, quotaCooldownEndsAt: quotaEnds }), now).status
        assert.equal(both.kind, 'cooldown')
        assert.equal(both.cooldownReason, 'quota')
        assert.equal(both.cooldownEndsAt, quotaEnds)
        // The session's when it ends later than a quota mark; and the five-minute cooldown's when it is the one.
        const later = getAccountCliState(account, record({ sessionCooldownEndsAt: quotaEnds, quotaCooldownEndsAt: sessionEnds }), now).status
        assert.equal(later.cooldownReason, 'session_refused')
        const failures = getAccountCliState(account, record({ cooldownEndsAt: now + 4 * MINUTE, sessionCooldownEndsAt: sessionEnds - 20 * MINUTE }), now).status
        assert.equal(failures.kind, 'cooldown')
        assert.equal(failures.cooldownReason, 'failures')
        assert.equal(failures.cooldownEndsAt, now + 4 * MINUTE)
        // A record of a mark that is over is no mark: the account is what the rest says of it.
        const over = getAccountCliState(account, record({ sessionCooldownEndsAt: now - MINUTE }), now).status
        assert.equal(over.kind, 'active')
        assert.equal(over.cooldownReason, null)
    })
    it('through the manager’s own stats: the marked account is `cooldown` for the session, the others are as they were', () => {
        rotator().recordSessionRefused(FIRST, 2)
        const stats = rotator().getStats()
        const state = email => getAccountCliState(accountOf(email), stats.usageStats[email], Date.now()).status
        assert.equal(state(FIRST).kind, 'cooldown')
        assert.equal(state(FIRST).cooldownReason, 'session_refused')
        assert.equal(state(FIRST).lastErrorCode, 'session_refused')
        assert.equal(state(SECOND).kind, 'active')
        assert.equal(state(SECOND).cooldownReason, null)
    })
})

