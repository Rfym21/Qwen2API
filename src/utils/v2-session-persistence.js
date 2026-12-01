const { CookieJar } = require('tough-cookie')
const config = require('../config')
const store = require('./v2-session-store')
const DataPersistence = require('./data-persistence')
const signinWorker = require('./signin-worker-client')
const { accountRemoved, noteRemoved, ACCOUNT_REMOVED } = require('./account-registry')
const { logger } = require('./logger')
const { JwtDecode } = require('./tools')

/**
 * v2 browser-session persistence (Qwen2API-jik.4). The session store
 * (v2-session-store) is process memory; this module survives restarts:
 *
 *   restoreSessions()  startup: load persisted {token, expiresAt, jar} per
 *                      account back into the store, pruning dead records;
 *   publishSession()   token-manager's setSession + persist in one step;
 *   invalidateSession() the upstream refused the session as unauthorized:
 *                      drop store + disk record and trigger a renewal through
 *                      the signin worker.
 *
 * Scope is browser mode only — lab sessions come from the .test stand's own
 * sign-in flow and stay ephemeral, and off mode has no sessions at all.
 * Storage lives in data-persistence (file 0600 / redis hash); the token is a
 * bearer credential, so every write path here treats it as secret (never
 * logged, never merged into data.json).
 *
 * Since Qwen2API-3ue.2 a refused session is recovered for real (epic
 * Qwen2API-3ue, docs/browser-egress-design.md):
 *
 *   recoverSession()   in-request: replace the refused (or missing) session by
 *                      a live one — the page is reloaded, a dead profile is
 *                      re-logged in — and hand it back so the caller can retry;
 *   syncCookies()      jar sync: the cookies the browser holds now, folded into
 *                      the stored session;
 *   readSetCookies()   the same for responses the app fetched itself.
 *
 * A renewal is live, never cached: the cached /renew is what made
 * "unauthorized → renewed" replay the refused jar for as long as its token had
 * TTL left (prod, 2026-11-23). Being live, it rotates the token — and the
 * account record follows it, or the next request would fail 409
 * v2_session_required until the periodic refresh. Every recovery is
 * single-flight per account and throttled, and so is every password sign-in
 * on top of that (with a doubling backoff), so a failing account cannot turn
 * its requests into a series of page reloads and logins.
 *
 * A WAF challenge is not a verdict on the session. It never drops one and
 * never earns a password login: the challenge is the IP's or the request's
 * doing, and a burst of logins is what gets an IP blocked (21.11).
 *
 * A session that sign-ins do not mend takes the account out of rotation for a
 * while (Qwen2API-27f): when the session a password sign-in just got is refused
 * again, that is counted per account — the second in a row puts the account out
 * through the account manager, for the rotator's own kind of mark (account-
 * rotator.js#recordSessionRefused), and no password is spent on the account
 * until the mark ends (renew) or qwen.ai accepts a session of the account
 * (markSessionAccepted). The mark has a probe: once every five minutes the
 * account is taken again, and its page may be reloaded — a refusal qwen.ai
 * withdrew is found by the next probe, not half an hour later.
 */

const persistence = new DataPersistence()

const WAF_CHALLENGE = 'upstream_waf_challenge'

// email -> in-flight renewal promise; parallel refusals on one account must
// not stampede the signin worker with N concurrent page reloads.
const renewals = new Map()
// email -> when its last recovery finished. One recovery per interval.
const recoveredAt = new Map()
// email -> when its last password sign-in was attempted.
const reloggedInAt = new Map()
// email -> sign-ins that did not lead to an accepted session. Each one doubles
// the wait before the next attempt, up to the periodic refresh's cadence: an
// account nothing helps must settle there, not keep logging in for as long as
// requests keep failing.
const reloginFailures = new Map()
const RELOGIN_BACKOFF_CEILING_MS = 15 * 60 * 1000
// Accounts whose session survived a page reload and was refused again. For
// those the next recovery is a sign-in — whenever one is allowed.
const reloginNeeded = new Set()
// email -> sessions in a row that a password sign-in got and qwen.ai refused at once (escalateToRelogin).
// At SESSION_REFUSALS_BEFORE_COOLDOWN the account is put out of rotation for a while, and no recovery of
// its session is made until that ends (Qwen2API-27f, 2026-12-01): on prod one account was refused for
// thirteen hours, and every request of its turn was a refused chats/new, a sign-in, a second refused
// chats/new and a 502 — nothing took the account out. The count ends with a session qwen.ai accepted
// (markSessionAccepted), not with the cooldown: an account that is refused again once its cooldown is
// over is put out at once, for one sign-in more and not for two.
const sessionRefusals = new Map()
const SESSION_REFUSALS_BEFORE_COOLDOWN = 2

// Injectable, like parseClock in upload.js: tests advance the windows without sleeping.
let clock = () => Date.now()
const setRecoveryClockForTests = fn => { clock = typeof fn === 'function' ? fn : () => Date.now() }

const withinInterval = (since, email, minIntervalMs) => {
    const at = since.get(email)
    return at !== undefined && clock() - at < Math.max(0, minIntervalMs)
}
const recoveryThrottled = email => withinInterval(recoveredAt, email, config.sessionRecoveryMinIntervalMs)
const reloginIntervalMs = email => Math.min(
    config.sessionReloginMinIntervalMs * 2 ** (reloginFailures.get(email) || 0), RELOGIN_BACKOFF_CEILING_MS)
const reloginAllowed = email => !withinInterval(reloggedInAt, email, reloginIntervalMs(email))

function serializeSession(session) {
    return { token: session.token, expiresAt: session.expiresAt, jar: session.jar.toJSON() }
}

function deserializeJar(serialized) {
    try {
        const jar = CookieJar.fromJSON(
            typeof serialized === 'string' ? serialized : JSON.stringify(serialized)
        )
        return jar instanceof CookieJar ? jar : null
    } catch (error) {
        logger.warn(`v2 会话 jar 反序列化失败: ${error.message}`, 'V2SESSION')
        return null
    }
}

/**
 * Startup restore. Sessions whose token no longer decodes to a live expiry
 * are pruned from storage instead of restored — they could never match a
 * request anyway. A live session already in the store (this boot signed in
 * before the restore ran) always wins over the disk record.
 * @returns {Promise<number>} number of sessions restored into the store
 */
async function restoreSessions() {
    if (!store.browser) return 0
    const persisted = await persistence.loadV2Sessions()
    const now = Math.floor(Date.now() / 1000)
    let restored = 0
    let pruned = 0
    for (const [email, record] of Object.entries(persisted || {})) {
        const decoded = record && typeof record.token === 'string'
            ? JwtDecode(record.token)
            : null
        const jar = record ? deserializeJar(record.jar) : null
        if (!decoded || decoded.exp <= now || !jar) {
            // 死记录当场剔除：不剔除就会在存储里无限堆积
            await persistence.deleteV2Session(email)
            pruned++
            continue
        }
        if (store.sessions.has(email)) continue
        store.setSession(email, { token: record.token, expiresAt: decoded.exp, jar })
        restored++
    }
    if (restored || pruned) {
        logger.info(`v2 会话恢复完成: ${restored} 个有效, ${pruned} 个过期剔除`, 'V2SESSION', '🔁')
    }
    return restored
}

/**
 * Storage switched off — DATA_SAVE_MODE=none, as the gate and the smokes run the
 * app — is a mode, not a failure: nothing is saved there by design, saveV2Session
 * answering false. A warning of it on every published session says a sign-in is
 * at stake where none is; the two warnings are for storage that is on
 * (Qwen2API-9gu, item 7).
 */
const storageOff = () => config.dataSaveMode === 'none'

/**
 * Publish a freshly harvested session: memory store first (requests can use
 * it immediately), then persistence. Never throws — callers may fire and
 * forget; a persist failure costs a re-signin after the next restart, not
 * this request.
 * @param {Object} [options]
 * @param {boolean} [options.allowCreate] - The session is the sign-in's that
 *   adds an account: storage takes it for an account removed and not added
 *   again yet, whose other sessions it still refuses (Qwen2API-jwh)
 * @returns {Promise<boolean>} whether the session reached storage
 */
async function publishSession(email, session, { allowCreate = false } = {}) {
    if (!store.browser || !email || !session) return false
    store.setSession(email, session)
    const saved = await persistence.saveV2Session(email, serializeSession(session), { allowCreate })
    if (!saved && !storageOff()) {
        logger.warn(`v2 会话持久化失败 (${email})——重启后需重新登录`, 'V2SESSION')
    }
    return saved
}

/**
 * The account record follows a session that rotated the token. Only a manager
 * that is already loaded can follow: this module must not be what pulls
 * account.js (and its timers) in. The manager says of itself where it loads
 * (account-registry.js): a lookup of account.js by its path on disk does not
 * work in the compiled binary the app runs as in production.
 */
async function adoptToken(email, session) {
    const manager = require('./account-registry').manager
    const saved = manager ? await manager.adoptSessionToken(email, session) : null
    if (saved === false && !storageOff()) {
        logger.warn(`v2 会话 токен принят в памяти, но не сохранён (${email})——после рестарта нужен повторный вход`, 'V2SESSION')
    }
}

/**
 * One password sign-in — forced past the worker's live-session shortcut
 * (Qwen2API-43a) — at most one per interval per account. Resolves to the
 * harvested session, or to null when this account has to wait or has no
 * password. An attempt that fails counts like one whose session is refused
 * later: what the WAF counts is attempts.
 */
async function relogin(email, account) {
    // The one guard on this road (Qwen2API-u50): a renewal that was out when the
    // account was removed comes back with a lost session once the worker has
    // closed its page — or deleted its profile — and the sign-in would follow.
    if (accountRemoved(email)) return null
    if (!reloginAllowed(email)) {
        logger.warn(`v2 полный вход отложен (${email}): чаще одного раза в ${reloginIntervalMs(email)} мс входы не выполняются`, 'V2SESSION')
        return null
    }
    if (!account?.password) {
        logger.warn(`v2 полный вход невозможен (${email}): у аккаунта нет пароля`, 'V2SESSION')
        return null
    }
    reloggedInAt.set(email, clock())
    try {
        return await signinWorker.acquireSession(email, account.password, account, { force: true })
    } catch (error) {
        // Removed while the sign-in was out: not a failure of the account added again.
        if (!accountRemoved(email)) reloginFailures.set(email, (reloginFailures.get(email) || 0) + 1)
        throw error
    }
}

/**
 * One live session for an account whose session the upstream refused. The
 * page is reloaded live; a dead profile falls back to a password sign-in (the
 * semantics token-manager's refreshBrowserSession uses), and an account whose
 * session survived a reload goes straight to that sign-in — whenever one is
 * allowed, else back to the reload, which is what can still heal a refusal
 * that was merely transient. Never throws.
 *
 * @param {string} email
 * @param {Object} [account]
 * @param {*} reason - What the upstream said; a WAF challenge never earns a sign-in
 * @param {Object} [refused] - The session that was refused, if it is still in
 *   the store. A session published meanwhile with a token of its own (a
 *   login, the periodic refresh) is newer and is not displaced.
 * @returns {Promise<Object|null>} the published session, or null
 */
async function renew(email, account, reason, refused) {
    try {
        // Out of rotation for a session its sign-ins do not mend (Qwen2API-27f). While the mark's probe is closed,
        // nothing is recovered — neither a reload nor a sign-in. While it is open — the account is taken again once
        // every five minutes —, the page may be reloaded, and by no password a sign-in made: the probe finds a
        // session qwen.ai accepts again, or the mark runs out, and the sign-in after it.
        const cooling = sessionCoolingDown(email)
        if (cooling === 'closed') return null
        if (cooling === 'open') noteSessionProbe(email)
        let harvested
        let relogged = false
        // An account waiting for its next sign-in gets it — unless what was
        // refused is a WAF challenge: that is not a verdict on the session,
        // and never earns a password (whatever state the account is in).
        if (cooling === null && reason !== WAF_CHALLENGE && reloginNeeded.has(email) && reloginAllowed(email)) {
            harvested = await relogin(email, account)
            relogged = Boolean(harvested)
        } else {
            try {
                harvested = await signinWorker.renewSession(email, account, { force: true })
            } catch (error) {
                // Мёртвый профиль — полный вход с паролем (та же семантика, что в
                // token-manager.refreshBrowserSession). Not after a WAF challenge:
                // a page that produced no token is then the challenge itself. Not on
                // a probe of a marked account either: by no password (Qwen2API-27f).
                if (!error.sessionLost || reason === WAF_CHALLENGE || cooling === 'open') throw error
                harvested = await relogin(email, account)
                relogged = Boolean(harvested)
            }
        }
        if (!harvested) return null
        // Removed while the renewal was out: nothing of it is kept — the account is gone (Qwen2API-u50).
        if (accountRemoved(email)) return null
        const decoded = JwtDecode(harvested.token)
        if (!decoded || decoded.exp <= Math.floor(Date.now() / 1000)) {
            throw new Error('renewed token has no live expiry')
        }
        // Пока шло продление, кто-то мог опубликовать более свежую сессию
        // (вход или авто-refresh) — сессию с другим токеном не вытесняем. Said by the
        // token, not by the object: the periodic refresh publishes what the
        // worker still holds as a new object, and while a sign-in is out that
        // is the refused token still — dropping the sign-in's result for it
        // spent a password sign-in for nothing (Qwen2API-cke).
        const current = store.sessions.get(email)
        if (current && current.token !== refused?.token) {
            logger.info(`v2 会话续期完成但已有更新会话 (${email})，丢弃续期结果`, 'V2SESSION')
            return null
        }
        const session = { token: harvested.token, expiresAt: decoded.exp, jar: harvested.jar }
        if (relogged) session.reloggedIn = true
        await publishSession(email, session)
        await adoptToken(email, session)
        logger.success(`v2 会话已续期 (${email}, 触发原因: ${reason})`, 'V2SESSION')
        return session
    } catch (error) {
        // The app no longer has the account (Qwen2API-u50): no failure of any session, and nothing to say —
        // neither of a call refused as removed, nor of a renewal or sign-in that was out when it was removed.
        if (error.code === ACCOUNT_REMOVED || accountRemoved(email)) return null
        logger.error(
            `v2 会话续期失败 (${email}, 触发原因: ${reason}): ${error.code || 'error'}${error.workerCode ? ` (${error.workerCode})` : ''}`,
            'V2SESSION'
        )
        return null
    }
}

/**
 * The account is gone from the app (Qwen2API-2l0, Qwen2API-u50): nothing of
 * its session's recovery stays behind. The maps are kept by email, so without
 * this an account added again would inherit the old one's backoff and its
 * "needs a sign-in" mark, and the old one's session would be in the store.
 * A renewal of the old one still in flight keeps nothing when it ends (renew).
 */
function forgetRecovery(email) {
    // From here on no call of the app reaches the worker for this account (Qwen2API-u50).
    noteRemoved(email)
    recoveredAt.delete(email)
    reloggedInAt.delete(email)
    reloginFailures.delete(email)
    reloginNeeded.delete(email)
    // The count of the sign-ins refused after is the account's too (Qwen2API-27f), and so is the cooldown it set:
    // an account added again does not inherit either.
    sessionRefusals.delete(email)
    try {
        require('./account-registry').manager?.clearAccountSessionRefused?.(email)
    } catch { /* the rotator drops the records of an account it no longer holds (account-rotator.js#_cleanupRecords) */ }
    store.deleteSession(email)
}

/** Single-flight per account: every caller of one moment shares one renewal. */
function scheduleRenewal(email, account, reason, refused) {
    if (renewals.has(email)) return renewals.get(email)
    const task = renew(email, account, reason, refused).finally(() => {
        // Removed meanwhile: its recovery leaves no trace for an account added again (forgetRecovery).
        if (!accountRemoved(email)) recoveredAt.set(email, clock())
        renewals.delete(email)
    })
    renewals.set(email, task)
    return task
}

/**
 * In-request recovery: the session the upstream just refused (or a missing
 * one) is replaced by a live one — now, so the caller can retry inside its
 * request. The refused session stays in place meanwhile: a failed recovery
 * leaves the account exactly as it was, not in a state nothing will renew.
 * Resolves to null at once inside the interval of the account's last recovery —
 * and for an account the app has removed: there is no session of it to
 * recover, and nothing is asked of the worker for it (Qwen2API-u50).
 * @returns {Promise<Object|null>} the live session, or null
 */
function recoverSession(email, account, reason) {
    if (!store.browser || !email) return Promise.resolve(null)
    if (accountRemoved(email)) return Promise.resolve(null)
    if (renewals.has(email)) return renewals.get(email)
    if (recoveryThrottled(email)) return Promise.resolve(null)
    return scheduleRenewal(email, account, reason, store.sessions.get(email))
}

/**
 * The reloaded session was refused as unauthorized again: a page reload
 * cannot help this account, its next recovery is a sign-in. One starts now,
 * in the background (a reload instead while the sign-in has to wait). A
 * sign-in whose session was refused counts as a failed attempt — once per
 * sign-in: the requests that found its session refused share it.
 */
function escalateToRelogin(email, account, reason) {
    if (!store.browser || !email) return
    // Removed from the app while a request of its was out: nothing is left to sign in, and no note of it is kept (Qwen2API-u50).
    if (accountRemoved(email)) return
    const refused = store.sessions.get(email)
    if (refused?.reloggedIn && !refused.reloginRefused) {
        refused.reloginRefused = true
        reloginFailures.set(email, (reloginFailures.get(email) || 0) + 1)
        // One more sign-in whose session was refused at once (Qwen2API-27f). At the second in a row the
        // account is put out of rotation, and nothing recovers its session until that ends.
        const refusals = (sessionRefusals.get(email) || 0) + 1
        sessionRefusals.set(email, refusals)
        if (refusals >= SESSION_REFUSALS_BEFORE_COOLDOWN) {
            // Bookkeeping of the rotation, like the mark of a quota (upstream-error.js#noteDailyLimitNotice): the
            // manager is asked when it is loaded — this module must not be what pulls account.js in (adoptToken) —,
            // and a failure of it must not fail the request that found the refusal.
            try {
                require('./account-registry').manager?.recordAccountSessionRefused?.(email, refusals)
            } catch { /* the account stays in rotation, as it was before Qwen2API-27f */ }
        }
    }
    reloginNeeded.add(email)
    scheduleRenewal(email, account, reason, refused)
}

/**
 * Since Qwen2API-27f: the state of an account's mark for a session its sign-ins do not mend, told by the manager
 * when it is loaded — 'closed' while the mark keeps the account out and nothing recovers its session; 'open' while
 * the mark's probe lets the page be reloaded, by no password; null without a mark, or without a manager.
 * @param {string} email
 * @returns {'closed'|'open'|null}
 */
function sessionCoolingDown(email) {
    const manager = require('./account-registry').manager
    if (manager?.accountSessionRefusedUntil?.(email) == null) return null
    return manager.accountSessionProbeOpen(email) ? 'open' : 'closed'
}

/** The mark's probe was made by a recovery of the session (Qwen2API-27f): the next one is a probe interval on. */
function noteSessionProbe(email) {
    try {
        require('./account-registry').manager?.noteAccountSessionProbe?.(email)
    } catch { /* bookkeeping of the probe: the account is probed once more, at worst */ }
}

/** qwen.ai accepted the account's session: a later refusal starts over — a reload, and the base sign-in interval. */
const markSessionAccepted = email => {
    reloginNeeded.delete(email)
    reloginFailures.delete(email)
    // Since Qwen2API-27f: a session qwen.ai accepted ends the count of the sign-ins it refused after, and the
    // cooldown that count set — the account is taken in rotation again at once.
    if (sessionRefusals.delete(email)) {
        try {
            require('./account-registry').manager?.clearAccountSessionRefused?.(email)
        } catch { /* the cooldown ends by its time then */ }
    }
}

function dropSession(email, reason) {
    store.deleteSession(email)
    logger.warn(`v2 会话失效 (${email}, 原因: ${reason})——触发 signin-worker 续期`, 'V2SESSION')
    return persistence.deleteV2Session(email)
}

/**
 * The upstream refused the session as unauthorized (401). Drop it from
 * memory and storage, then trigger one live renewal via the signin worker so
 * the NEXT request finds a live session. An invalidation inside the interval
 * of the account's last recovery changes nothing: dropping the session there
 * would only leave 409 v2_session_required behind until a renewal is allowed
 * again. A WAF challenge changes nothing either — it is not about the session.
 * No-op outside browser mode and when no session exists (nothing to void,
 * and a renewal storm on a worker-less deployment must not be possible).
 */
function invalidateSession(email, account, reason) {
    if (!store.browser || !email) return
    if (!store.sessions.has(email)) return
    // Removed from the app (Qwen2API-u50): a session in the store is a re-add's, published before its
    // record is; it is not dropped, and no renewal is scheduled for it.
    if (accountRemoved(email)) return
    if (reason === WAF_CHALLENGE || recoveryThrottled(email)) return
    // Since Qwen2API-27f: a session the mark of a refused session keeps is not dropped either — no renewal
    // would follow it while the mark's probe is closed, and the account would be left with no session at all.
    if (sessionCoolingDown(email) === 'closed') return
    const drop = dropSession(email, reason)
    // A renewal already in flight publishes a session of its own.
    if (!renewals.has(email)) scheduleRenewal(email, account, reason)
    return drop
}

/**
 * Jar sync: a changed jar is written through, so storage stays at what the
 * browser holds. The write is not awaited — the next request reads memory.
 */
function persistJar(email, changed) {
    if (!changed || !store.browser) return false
    const session = store.sessions.get(email)
    if (session) persistence.saveV2Session(email, serializeSession(session))
    return true
}

const syncCookies = (email, cookies) => persistJar(email, store.mergeCookies(email, cookies))
const readSetCookies = (email, headers, url) => persistJar(email, store.ingestSetCookie(email, headers, url))

/**
 * The token the store holds for this account. A session recovered while a
 * chat was being created rotated it; the generation that follows must ride
 * the token prepareChat accepts, not the one the request started with.
 * @param {Object} [account]
 * @param {string} token - The token the request holds
 * @returns {string}
 */
function sessionToken(account, token) {
    const session = store.browser && account && store.sessions.get(account.email)
    return session ? session.token : token
}

function resetRecoveryForTests() {
    recoveredAt.clear()
    reloggedInAt.clear()
    reloginFailures.clear()
    reloginNeeded.clear()
    // The cooldowns the counts set go with them (Qwen2API-27f): a test's account must not still be out of rotation for the test before.
    for (const email of sessionRefusals.keys()) {
        try {
            require('./account-registry').manager?.clearAccountSessionRefused?.(email)
        } catch { /* the rotator drops the records of an account it no longer holds */ }
    }
    sessionRefusals.clear()
}

module.exports = {
    restoreSessions,
    publishSession,
    invalidateSession,
    recoverSession,
    escalateToRelogin,
    markSessionAccepted,
    sessionCoolingDown,
    forgetRecovery,
    syncCookies,
    readSetCookies,
    sessionToken,
    renewals,
    serializeSession,
    deserializeJar,
    resetRecoveryForTests,
    setRecoveryClockForTests,
    SESSION_REFUSALS_BEFORE_COOLDOWN,
    // тот же инстанс DataPersistence, что используют publish/invalidate —
    // тестам нужно подменить пути на tmpdir
    persistence
}
