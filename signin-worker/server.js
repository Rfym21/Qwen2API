'use strict'

/**
 * Signin worker sidecar (jik.3): acquires and silently renews chat.qwen.ai
 * sessions in a real Chromium via Playwright.
 *
 *   POST /session {email, password, proxy?, force?} -> {token, expiresAt, cookies[]}
 *   POST /renew   {email, proxy?, force?}   -> {token, expiresAt, cookies[]}
 *   GET  /health                             -> {ok, sessions, residentPages, headlessMode,
 *                                                pageTokenRefresh, streamWaitMs, loadMinIntervalMs,
 *                                                loadMaxWaitMs, pageLoadQueue}
 *
 * One persistent context (userDataDir) per account on the SIGNIN_DATA_DIR
 * volume: auth cookies survive restarts and renewal is a silent reload.
 * Tokens live in memory only; passwords are never stored or logged. The
 * worker must stay on an internal network (optionally guarded by
 * SIGNIN_WORKER_TOKEN as a shared bearer secret).
 *
 * Full logins are the risky part: batched ones from one IP feed the Baxia
 * score (Qwen2API-43a). So /session hands a live harvested session back
 * instead of logging in again, joins concurrent sign-ins of one account into
 * one, and every sign-in that does run takes a slot from the login pacer
 * (lib/login-pacer.js). `force` asks for a real sign-in all the same, for a
 * cached session that was just refused upstream. /renew takes the same flag
 * (Qwen2API-3ue.2): the same explicit invalidation, answered with a live page
 * reload.
 *
 * Since Qwen2API-3ue.1 it is also the egress service: a resident page per
 * active account carries qwen.ai API calls, sent from inside the page the way
 * the page's own code sends its requests, so upstream sees the browser's TLS,
 * its live cookies and its headers (Qwen2API-3ue.5).
 *
 *   POST /egress {email, url, method, headers, body, timeoutMs, proxy?}
 *                                          -> {status, headers, body, cookies[]}
 *
 * With `stream: true` (Qwen2API-3ue.3) /egress answers with a relay instead:
 * one JSON event per line while qwen.ai's answer arrives, and the app cutting
 * its connection cuts the request inside the page (relayEgress).
 *
 * Since Qwen2API-2l0 the app says when it drops an account, and the worker
 * drops it too — the cached session with its silent-renew timer, and the
 * resident page:
 *
 *   POST /forget  {email}                 -> {ok, session, page, profile[, pending]}
 *
 * The profile stays unless SIGNIN_FORGET_DELETES_PROFILE is set; `pending`
 * names a sign-in or renewal the route gave up waiting for (handleForget).
 * With that set the profile goes after a pause (SIGNIN_FORGET_GRACE_MS,
 * Qwen2API-t8s): the answer says `profile: "deferred"`, and a request the
 * worker takes for the account before the pause is over keeps the profile.
 *
 * qwen.ai's status and body always travel inside a 200: a WAF challenge page
 * too, under whatever status it came. The worker names it in its log (and
 * hands it on whether the page's scripts did or kept it back,
 * Qwen2API-3ue.6); what it means is the app's to say.
 *
 * Since Qwen2API-0c6 (2026-11-26) the log says more of a whole answer than
 * its status: a refusal qwen.ai puts in the body of a 200 by its code, and an
 * answer that is no 2xx by its code, its headers and the start of its body
 * (egress-fetch.js#answerNote) — none that could hold a credential.
 *
 * Since Qwen2API-qic (2026-11-28) the line that ends a stream says it too,
 * when qwen.ai's 2xx carried a refusal in the start of its body
 * (egress-fetch.js#streamRefusal), and the stream's last event carries the code.
 *
 * Since Qwen2API-nch, Qwen2API-ops and Qwen2API-xun (2026-11-26), for many
 * accounts:
 *
 *   - the page loads of every account — a lazy open, a renewal — take turns
 *     in one queue (lib/page-load-queue.js), so that a burst of openings after
 *     a restart, or of renewals in one tick of the app's timer, is not a burst
 *     of page loads from one address; a sign-in does not wait in that queue
 *     (the login pacer spaces sign-ins), it only tells it when it begins;
 *   - a navigation on a live page waits first for the streams running on it
 *     (RESIDENT_STREAM_WAIT_MS), which a reload cuts otherwise;
 *   - a page's token is renewed in place before a call that finds it nearly
 *     spent — the front end's own refresh call, no reload (SIGNIN_PAGE_TOKEN_REFRESH).
 *
 *   token-refresh ok (…), token-refresh failed (…)          the page's token, renewed in place
 *   resident-wait ended (…), resident-wait N still running (…)   what a navigation waited for
 *   page-load waited (…[, a long line packed])             how long a load waited for its turn
 *   renew no reload (…)                                      a renewal answered by a session that turned live meanwhile
 *
 * Since Qwen2API-byl (2026-12-01) the line of a failure says what it was: the
 * proxy the account is behind — by the letter the application sends with it
 * (`proxyLabel`: the letter `v2-acc.sh state` prints for that proxy, never its
 * address) —, and the browser's own word of a request that did not get
 * through, net::ERR_… (lib/net-failures.js). The same word is in the message
 * of the error the application gets. And the steps of a password sign-in are
 * said as they are reached:
 *
 *   signin-step <step> (N ms)[ — proxy <letter>]
 *   token-refresh failed (network_error, 8183 ms) — proxy C, net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh
 *   resident-close open_failed (3 pages) — proxy C, page.goto: net::ERR_CONNECTION_CLOSED at https://chat.qwen.ai/
 *   request POST /egress -> 502 8188ms — egress_failed, proxy C, net::ERR_CONNECTION_RESET chat.qwen.ai/api/v2/chats/new
 *
 * Design: docs/browser-egress-design.md.
 */
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { WorkerError, STATUS_FOR_CODE, proxySaid } = require('./lib/worker-errors')
const { firstLine, proxyHidden, FAILURE_GRACE_MS } = require('./lib/net-failures')
const { normalizeEgress, answerNote } = require('./lib/egress-fetch')
const { createResidents } = require('./lib/resident-pages')
const { createLoginPacer } = require('./lib/login-pacer')
const { createPageLoadQueue } = require('./lib/page-load-queue')
const { parseHeadlessMode } = require('./lib/browser-identity')

const envInt = (name, fallback) => {
    const raw = parseInt(process.env[name], 10)
    return Number.isFinite(raw) && raw > 0 ? raw : fallback
}
// Like envInt, where 0 is a value of its own and not "unset".
const envCount = (name, fallback) => {
    const raw = parseInt(process.env[name], 10)
    return Number.isFinite(raw) && raw >= 0 ? raw : fallback
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const REQUEST_BODY_LIMIT = 131072
// How many times /forget waits for a sign-in or renewal that started for the
// account while it was already at work (handleForget). A bound: requests that
// keep coming for a removed account must not keep /forget here forever.
const FORGET_ROUNDS = 5

/**
 * Write one event of a relay, and say when the app has taken it: at once, or
 * once the socket drained when the app is behind. A socket that goes is as
 * good as drained — nothing will ever drain it, and the relay is over anyway —
 * which is what keeps a handler from waiting on an app that left.
 * @param {http.ServerResponse} res
 * @param {() => boolean} gone - The app left: say it is written, write nothing
 * @returns {(event: object) => Promise<void>|undefined}
 */
const relayWriter = (res, gone) => event => {
    // Gone: say it is written. The page must not wait on a socket nobody will drain.
    if (gone()) return
    if (res.write(`${JSON.stringify(event)}\n`)) return
    // The app is behind: the page (and behind it qwen.ai) waits until it catches up.
    return new Promise(resolve => {
        const taken = () => {
            res.off('drain', taken)
            res.off('close', taken)
            resolve()
        }
        res.once('drain', taken)
        res.once('close', taken)
    })
}
// Egress relays request bodies built by the app (agent contexts, images).
const EGRESS_BODY_LIMIT = 32 * 1024 * 1024

// How the log names a WAF challenge page (Qwen2API-3ue.6), by who got to see
// qwen.ai's answer: the page's scripts handed it to the call ('page'), or
// kept it back and the worker read it off the page's network ('network').
// Nothing to say for any other answer. tools/egress-log-watch.js reads these.
const CHALLENGE_NOTE = { page: ' — WAF challenge page', network: ' — WAF challenge page, kept from the call by the page' }

function createServer(overrides = {}) {
    const signer = overrides.signer || require('./lib/browser-signin')
    const config = {
        port: overrides.port ?? envInt('PORT', 3100),
        dataDir: overrides.dataDir || process.env.SIGNIN_DATA_DIR || path.join(__dirname, 'profiles'),
        headless: overrides.headless ?? process.env.SIGNIN_HEADLESS !== 'false',
        // Which headless browser that is (Qwen2API-3ue.4): the shell, or the
        // full Chromium presenting as one with a window. Nothing when headed.
        // Strict: createServer throws on a value it does not know.
        headlessMode: overrides.headlessMode ?? parseHeadlessMode(process.env.SIGNIN_HEADLESS_MODE),
        chatOrigin: overrides.chatOrigin || process.env.SIGNIN_CHAT_ORIGIN || 'https://chat.qwen.ai',
        timeoutMs: overrides.timeoutMs ?? envInt('SIGNIN_TIMEOUT_MS', 120000),
        renewFraction: overrides.renewFraction ?? 0.6,
        minRenewDelayMs: overrides.minRenewDelayMs ?? envInt('SIGNIN_MIN_RENEW_DELAY_MS', 30000),
        minCacheSeconds: overrides.minCacheSeconds ?? 120,
        // Full logins start at least this far apart, plus up to the same
        // again as jitter; 1 turns pacing off. A /session that would wait
        // longer than maxLoginWaitMs for its slot is refused (signin_paced).
        minLoginIntervalMs: overrides.minLoginIntervalMs ?? envInt('SIGNIN_LOGIN_MIN_INTERVAL_MS', 30000),
        maxLoginWaitMs: overrides.maxLoginWaitMs ?? envInt('SIGNIN_LOGIN_MAX_WAIT_MS', 120000),
        // Shared bearer secret; empty = no auth (internal network only).
        token: overrides.token !== undefined ? overrides.token : (process.env.SIGNIN_WORKER_TOKEN || ''),
        // Resident pages (Qwen2API-3ue.1). ~200-300 MB of Chromium each.
        maxPages: overrides.maxPages ?? envInt('MAX_RESIDENT_PAGES', 16),
        keepAliveMs: overrides.keepAliveMs ?? envInt('RESIDENT_KEEPALIVE_MS', 300000),
        // An /egress timeoutMs is clamped to this; unset, it is config.timeoutMs.
        egressMaxTimeoutMs: overrides.egressMaxTimeoutMs ?? envInt('SIGNIN_EGRESS_MAX_TIMEOUT_MS', 600000),
        egressMaxBytes: overrides.egressMaxBytes ?? 8 * 1024 * 1024,
        // A stream is relayed, not buffered: the whole-answer cap is not its.
        // Off unless set.
        egressMaxStreamBytes: overrides.egressMaxStreamBytes ?? envInt('SIGNIN_EGRESS_MAX_STREAM_BYTES', 0),
        // A WAF challenge page the page's scripts keep from the call is read
        // off the page's network this long after qwen.ai answered
        // (Qwen2API-3ue.6).
        keptGraceMs: overrides.keptGraceMs ?? 1000,
        // After a page (re)loads its token changes more than once; a call
        // before it has settled is refused (Qwen2API-3ue.5).
        settleStableMs: overrides.settleStableMs ?? 2500,
        settlePollMs: overrides.settlePollMs ?? 250,
        settleTimeoutMs: overrides.settleTimeoutMs ?? 20000,
        // Grace periods, all bounded so a wedged browser cannot stall a request.
        drainMs: overrides.drainMs ?? 5000,
        backstopMs: overrides.backstopMs ?? 5000,
        closeMs: overrides.closeMs ?? 5000,
        shutdownMs: overrides.shutdownMs ?? 8000,
        // The page's token is renewed in place before a call that finds it
        // nearly spent (Qwen2API-xun): by the front end's own refresh call to
        // the auth host, not by a reload of the page. Off — and a refused call
        // is the app's recovery's alone, as before: a reload, a retry.
        pageTokenRefresh: overrides.pageTokenRefresh ?? process.env.SIGNIN_PAGE_TOKEN_REFRESH !== 'false',
        authOrigin: overrides.authOrigin || process.env.SIGNIN_AUTH_ORIGIN || 'https://auth.qwen.ai',
        // The front end's own margin: a token with less than this left is renewed.
        tokenRefreshMarginMs: overrides.tokenRefreshMarginMs ?? 180000,
        tokenRefreshTimeoutMs: overrides.tokenRefreshTimeoutMs ?? 10000,
        // After a refresh that failed, none is tried for this long.
        tokenRetryMs: overrides.tokenRetryMs ?? 30000,
        // What was read of a page's token stands this long at most before it is read again.
        tokenReadAgainMs: overrides.tokenReadAgainMs ?? 60000,
        // After a refresh that did not get through (the auth host not
        // answering), no other page tries its own for this long.
        tokenRefreshCircuitMs: overrides.tokenRefreshCircuitMs ?? 60000,
        // Token refreshes of every page together are kept this far apart; 1 turns that off.
        tokenRefreshMinIntervalMs: overrides.tokenRefreshMinIntervalMs ?? envInt('SIGNIN_TOKEN_REFRESH_MIN_INTERVAL_MS', 2000),
        // A navigation on a live page waits this long for the streams running
        // on it (Qwen2API-nch); 0 = it does not wait, and cuts them.
        streamWaitMs: overrides.streamWaitMs ?? envCount('RESIDENT_STREAM_WAIT_MS', 20000),
        // Every page load of every account starts at least this far from the
        // previous one, plus up to the same again as jitter (Qwen2API-nch,
        // Qwen2API-ops); 1 turns the queue off. Sign-ins are not in that line:
        // the login pacer spaces them.
        loadMinIntervalMs: overrides.loadMinIntervalMs ?? envInt('RESIDENT_LOAD_MIN_INTERVAL_MS', 10000),
        // No page load waits longer than this for its turn; a longer line is
        // packed closer instead. One exception: a sign-in that begins just
        // before a load's turn holds it back by up to one interval more — one
        // interval in all, however many begin. A renewal waits, inside the
        // application's budget for /renew (SIGNIN_WORKER_TIMEOUT_MS), for the
        // streams on its page (streamWaitMs), for the calls in flight
        // (drainMs), then here, then for the reload and for the token to
        // settle after it: this must leave all of them room.
        // 0 = no limit.
        loadMaxWaitMs: overrides.loadMaxWaitMs ?? envCount('RESIDENT_LOAD_MAX_WAIT_MS', 120000),
        // Whether /forget deletes the account's browser profile as well
        // (Qwen2API-2l0). Off, a profile kept lets an account added again
        // skip the sign-in. Only an exact "true" turns it on.
        forgetDeletesProfile: overrides.forgetDeletesProfile ?? process.env.SIGNIN_FORGET_DELETES_PROFILE === 'true',
        // How long the worker waits before it deletes a removed account's
        // profile (forgetDeletesProfile): /forget answers at once, and the
        // profile goes after this pause — an
        // account added again inside it keeps its profile and skips the
        // password sign-in (Qwen2API-t8s). 0 = at once, as before. Any
        // request the worker takes for the account takes the deletion back.
        forgetGraceMs: overrides.forgetGraceMs ?? envCount('SIGNIN_FORGET_GRACE_MS', 120000),
        // How many rounds /forget takes (handleForget); tests make it one.
        forgetRounds: overrides.forgetRounds ?? FORGET_ROUNDS,
        // How long the worker waits for a page's network to say what became of a call the page reported as not
        // getting through (Qwen2API-byl; lib/net-failures.js).
        failureGraceMs: overrides.failureGraceMs ?? FAILURE_GRACE_MS
    }

    fs.mkdirSync(config.dataDir, { recursive: true })

    // email -> {token, exp, cookies, proxy, timer}; tokens stay in RAM only.
    const sessions = new Map()
    // email -> the live renewal in flight; every caller of one moment shares
    // one page reload.
    const renewing = new Map()
    // The accounts whose renewal in flight has a caller that insists on a live
    // reload: for these the cache answers nothing, whoever started the renewal.
    const insisting = new Set()
    // Set when the worker begins to stop: no browser is launched for a request that lands after it.
    let halting = false
    // Chromium locks a profile directory: serialize every launch per account.
    const locks = new Map()
    // email -> the full sign-in now running for it. A /session that lands on
    // an account whose sign-in is already in flight takes that result.
    const logins = new Map()
    // What names a stream while it runs: the app going away aborts "its" stream.
    let streamSequence = 0
    // email -> {at, timer}: a removed account's profile, to be deleted when
    // its pause is over (Qwen2API-t8s).
    const deletions = new Map()
    // email -> how many requests the worker has taken for the account. /forget
    // compares it: an account asked for while /forget was at work is being
    // added again, and its profile is not put down for deletion.
    const askings = new Map()
    // email -> the last operation on the account's mark, for the one after it to wait for.
    // The operation's own outcome is the caller's; the line itself goes on.
    const markOps = new Map()
    const withMark = (email, operation) => {
        const task = (markOps.get(email) || Promise.resolve()).then(operation)
        const line = task.then(() => {}, () => {})
        markOps.set(email, line)
        line.then(() => { if (markOps.get(email) === line) markOps.delete(email) })
        return task
    }
    const pacer = createLoginPacer({
        minIntervalMs: config.minLoginIntervalMs,
        maxWaitMs: config.maxLoginWaitMs
    })

    const log = (event, extra) => console.log(`${new Date().toISOString()} ${event}${extra ? ' ' + extra : ''}`)
    // Every page qwen.ai is asked to serve the worker, from whatever account,
    // takes a turn (lib/page-load-queue.js): a burst of openings after a
    // restart, or of renewals in one tick of the app's timer, would be a burst
    // of page loads from one address. A sign-in does not wait in that line —
    // the login pacer spaces sign-ins, and the application's budget for one
    // accounts for that pacer alone — it only tells the queue when it begins.
    // The pages' token refreshes take turns of their own, closer together —
    // they are no page loads.
    const pageLoads = createPageLoadQueue({ minIntervalMs: config.loadMinIntervalMs, maxWaitMs: config.loadMaxWaitMs, log })
    // The refreshes take the queue's default limit of two minutes: with a gap of two to four
    // seconds it would take more than sixty pages in one moment for a line to be packed.
    const tokenRefreshes = createPageLoadQueue({ minIntervalMs: config.tokenRefreshMinIntervalMs })
    const profileDir = email => path.join(config.dataDir,
        'account-' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 32))
    const now = () => Math.floor(Date.now() / 1000)

    function serialized(email, operation) {
        const previous = locks.get(email) || Promise.resolve()
        const result = previous.then(operation, operation)
        const tail = result.then(() => {}, () => {})
        locks.set(email, tail)
        tail.then(() => { if (locks.get(email) === tail) locks.delete(email) })
        return result
    }

    async function withBrowser(email, proxy, operation) {
        const context = await signer.openContext({
            dataDir: profileDir(email), proxy, headless: config.headless, headlessMode: config.headlessMode
        })
        try {
            return await operation(context)
        } finally {
            await context.close().catch(() => {})
        }
    }

    const shape = entry => ({
        token: entry.token,
        expiresAt: entry.exp,
        chatOrigin: config.chatOrigin,
        harvestedAt: new Date(entry.harvestedAt).toISOString(),
        cookies: entry.cookies
    })

    // What an error says to the application and to the log (Qwen2API-byl): the first line of its message — of a
    // navigation, where its net::ERR_… stands —, and what the page's network said of a call that did not get through.
    // Nothing of the proxy's address is in it.
    const said = (error, proxy) => [firstLine(error, proxyHidden(proxy)), error?.net].filter(Boolean).join(' — ')
    // What a line says of a failure: the network's word when there is one — it is the diagnosis —, else the first
    // line of the message. The proxy by its letter comes first — and is not spoken of when nothing is known of the
    // account (`proxyLabel` undefined).
    const lineSaid = (error, proxy, proxyLabel) => [
        proxyLabel === undefined ? '' : proxySaid(proxyLabel),
        error?.net || firstLine(error, proxyHidden(proxy))
    ].filter(Boolean).join(', ')

    // What the worker knows of an account's road (Qwen2API-byl) before anything is done for it: the proxy its page
    // goes by, and the letter the application gives it — what this request says first, then what the page kept, then the session.
    const roadOf = (email, proxy, proxyLabel) => ({
        proxy: proxy ?? residents.get(email)?.proxy ?? sessions.get(email)?.proxy ?? null,
        proxyLabel: proxyLabel ?? residents.proxyLabelOf(email) ?? sessions.get(email)?.proxyLabel ?? null
    })

    // The letter the application gives an account's proxy (Qwen2API-byl): a capital letter, or `direct` for an account
    // with none. Anything else is as nothing — a wrong word must not cost a call.
    const parseProxyLabel = body => (body.proxyLabel === 'direct' || (typeof body.proxyLabel === 'string' && /^[A-Z]$/.test(body.proxyLabel))
        ? body.proxyLabel
        : undefined)

    function remember(email, harvested, proxy, proxyLabel = residents.proxyLabelOf(email)) {
        const previous = sessions.get(email)
        clearTimeout(previous?.timer)
        const entry = {
            token: harvested.token,
            exp: harvested.exp,
            cookies: harvested.cookies,
            harvestedAt: Date.now(),
            proxy: proxy ?? previous?.proxy ?? null,
            // The letter stands until the application says another (Qwen2API-byl).
            proxyLabel: proxyLabel ?? previous?.proxyLabel ?? null,
            timer: null
        }
        // Keep the profile warm: renew silently at a fraction of the remaining TTL.
        const delay = Math.max(config.minRenewDelayMs, (entry.exp - now()) * config.renewFraction * 1000)
        entry.timer = setTimeout(() => {
            silentRenew(email).catch(() => {})
        }, delay)
        entry.timer.unref?.()
        sessions.set(email, entry)
        return entry
    }

    // Drop the cached session together with its silent-renew timer.
    const forget = email => {
        clearTimeout(sessions.get(email)?.timer)
        sessions.delete(email)
    }

    // What marks a profile whose deletion waits for the end of its pause —
    // inside the profile directory, so that it outlives the worker.
    const FORGET_MARK = '.qwen2api-forget-at'
    const markPath = email => path.join(profileDir(email), FORGET_MARK)

    /**
     * The account is asked for — a sign-in, a renewal, a call. A deletion
     * waiting for its profile is taken back: at once, and before anything
     * else of the account runs, so that a deletion whose moment came while
     * the account's lock was taken finds nothing to do when it gets the lock.
     * Nothing is put in the account's turn for it: the account's mark is not
     * what the sign-in, a renewal or a call wait for. An account with no
     * deletion waiting costs nothing here.
     */
    const askedFor = email => {
        askings.set(email, (askings.get(email) || 0) + 1)
        const entry = deletions.get(email)
        if (!entry) return
        clearTimeout(entry.timer)
        deletions.delete(email)
        withMark(email, () => fs.promises.rm(markPath(email), { force: true }))
    }

    /** The profile of `email` is deleted when `at` (epoch ms) comes — unless the account is asked for first. */
    const armDeletion = (email, at) => {
        clearTimeout(deletions.get(email)?.timer)
        const entry = { at, timer: null, due: false }
        // Not what keeps the worker up: a stop does not wait for it, and the mark is read at the next start.
        // Capped at what a timer takes: a longer wait would come at once.
        entry.timer = setTimeout(() => { entry.due = true; runDeletion(email) }, Math.min(2 ** 31 - 1, Math.max(0, at - Date.now())))
        entry.timer.unref?.()
        deletions.set(email, entry)
    }

    const runDeletion = email => serialized(email, async () => {
        // Taken back, or put off to a later moment, while this waited for the account's lock.
        const entry = deletions.get(email)
        if (!entry?.due) return
        deletions.delete(email)
        let profile = 'deleted'
        try {
            // /forget closed the account's browsers within its bound (closeMs) before it answered,
            // and the pause is over by now. A session a sign-in that outlived /forget may have put
            // back is not this's to touch: /forget said so in its answer (`pending`).
            await fs.promises.rm(profileDir(email), { recursive: true, force: true })
        } catch (error) {
            profile = 'left'
            log('forget', `profile not removed after the pause (${error.code || 'error'})`)
        }
        log('forget', `profile ${profile} after the pause (${sessions.size} sessions)`)
    }).catch(() => {})

    // Profiles whose deletion was waiting when the worker stopped are seen to
    // here — before the worker takes a request, so that no account's sign-in
    // races the mark it would take back. One whose moment has passed is
    // deleted at once by the same timer: its wait is nothing.
    const swept = (async () => {
        let names
        try { names = await fs.promises.readdir(config.dataDir) } catch { return }
        for (const name of names) {
            if (!name.startsWith('account-')) continue
            const dir = path.join(config.dataDir, name)
            let mark
            try { mark = JSON.parse(await fs.promises.readFile(path.join(dir, FORGET_MARK), 'utf8')) } catch (error) {
                if (error.code !== 'ENOENT') log('forget', 'a mark could not be read: its profile stays as it is')
                continue
            }
            // A mark acts on the profile it lies in and on no other: one that does not name it is left alone.
            if (!mark || typeof mark.email !== 'string' || !Number.isFinite(mark.at) || profileDir(mark.email) !== dir) {
                log('forget', 'a mark that names no profile of its own was left alone')
                continue
            }
            if (!config.forgetDeletesProfile) {
                // The worker no longer deletes profiles: the mark is worth nothing.
                await fs.promises.rm(path.join(dir, FORGET_MARK), { force: true }).catch(() => {})
            } else armDeletion(mark.email, mark.at)
        }
    })()

    // The live page is the source of truth for the jar: what the browser holds
    // now replaces the cached cookies, so a cached /renew never hands out a
    // jar the browser has already rotated away from.
    const syncCookies = (email, cookies) => {
        const cached = sessions.get(email)
        if (cached && Array.isArray(cookies)) cached.cookies = cookies
    }

    // email -> resident page on chat.qwen.ai; fetches run inside it.
    const residents = createResidents({
        signer,
        profileDir,
        chatOrigin: config.chatOrigin,
        headless: config.headless,
        headlessMode: config.headlessMode,
        openTimeoutMs: config.timeoutMs,
        maxPages: config.maxPages,
        keepAliveMs: config.keepAliveMs,
        maxBytes: config.egressMaxBytes,
        maxStreamBytes: config.egressMaxStreamBytes,
        keptGraceMs: config.keptGraceMs,
        settleStableMs: config.settleStableMs,
        settlePollMs: config.settlePollMs,
        settleTimeoutMs: config.settleTimeoutMs,
        drainMs: config.drainMs,
        backstopMs: config.backstopMs,
        closeMs: config.closeMs,
        log,
        onHarvest: remember,
        onCookies: syncCookies,
        pageTokenRefresh: config.pageTokenRefresh,
        authOrigin: config.authOrigin,
        tokenRefreshMarginMs: config.tokenRefreshMarginMs,
        tokenRefreshTimeoutMs: config.tokenRefreshTimeoutMs,
        tokenRetryMs: config.tokenRetryMs,
        tokenReadAgainMs: config.tokenReadAgainMs,
        tokenRefreshCircuitMs: config.tokenRefreshCircuitMs,
        streamWaitMs: config.streamWaitMs,
        failureGraceMs: config.failureGraceMs,
        beforeTokenRefresh: tokenRefreshes.wait,
        // A sign-in on a resident page tells the queue itself, when it begins (fullLogin).
        beforeLoad: ({ turn } = {}) => (turn === false ? undefined : pageLoads.wait())
    })

    async function silentRenew(email) {
        // Read before the cache is dropped: the session's entry is where the proxy was last named.
        const road = sessions.get(email)
        try {
            // Shared like any other renewal: a forced /renew that lands while
            // the timer's reload is running joins it, not a second reload.
            await liveRenewShared(email, null, false, true)
            log('silent-renew', `ok (${sessions.size} sessions)`)
            return null
        } catch (error) {
            // Drop the cache; the app re-logins with the password via /session.
            forget(email)
            // What the renewal failed of (Qwen2API-byl): the proxy by its letter, and the browser's word of it.
            log('silent-renew', `failed (${error.code || 'error'}) — ${[proxySaid(road?.proxyLabel), firstLine(error, proxyHidden(road?.proxy))].filter(Boolean).join(', ')}`)
            return null
        }
    }

    async function liveRenew(email, proxy, proxyLabel = null) {
        const cached = sessions.get(email)
        const effectiveProxy = proxy ?? cached?.proxy ?? null
        if (!cached && !fs.existsSync(profileDir(email))) {
            throw new WorkerError('no_profile', 'No persisted profile for this account.')
        }
        // Asked once the account is this renewal's, before any turn is taken or page
        // touched: the session may have turned live while it waited for the account's
        // page — another load of it settled a fresh one. A renewal that stood in the
        // line of page loads behind the page's own opening, for one, has nothing left
        // to reload for: it answers that session, and loads no page. A caller whose
        // session was refused gets its reload, whoever joined the renewal.
        const outcome = await withBrowserContext(email, effectiveProxy,
            async context => ({ reloaded: await signer.renew(context, { chatOrigin: config.chatOrigin, timeoutMs: config.timeoutMs }) }),
            { unless: () => (insisting.has(email) ? undefined : fresh(email)), proxyLabel })
        // The cache answered: its entry. Else what the reload harvested.
        return outcome.reloaded ? outcome : { answered: outcome }
    }

    /**
     * `turn` false: the operation is a sign-in, which does not wait in the
     * line of page loads (lib/page-load-queue.js) — the login pacer spaces
     * sign-ins — and tells the queue itself when it begins.
     *
     * `unless` is asked under the account's lock, before anything else: when it
     * returns something other than undefined, that is the operation's answer, and
     * no turn is taken and no page touched.
     *
     * `proxyLabel` (Qwen2API-byl) is the letter the application gives the account's proxy: a resident page keeps it for its lines.
     */
    async function withBrowserContext(email, proxy, operation, { turn = true, unless, proxyLabel = null } = {}) {
        return serialized(email, async () => {
            // The worker is stopping: a request that reached it late launches and reloads nothing.
            if (halting) throw new WorkerError('page_closed', 'The worker is shutting down.')
            const instead = unless?.()
            if (instead !== undefined) return instead
            // A resident page owns the profile directory (Chromium locks it):
            // sign-in and renewal run on that page instead of a second launch.
            // A null proxy means "whatever the account already uses".
            const resident = residents.get(email)
            const wanted = proxy ?? resident?.proxy ?? null
            if (resident && resident.proxy === wanted) {
                if (proxyLabel) resident.proxyLabel = proxyLabel
                return residents.exclusive(resident, operation, { turn })
            }
            if (resident) await residents.close(resident, 'proxy_changed')
            // The page may still be closing (crash, eviction): its browser
            // holds the profile lock until it is gone.
            await residents.whenClosed(email)
            // No page to run on: one is opened for the operation. That is a
            // page load, and waits for the worker's turn like every other.
            if (turn) await pageLoads.wait()
            return withBrowser(email, proxy, operation)
        })
    }

    const parseEmail = body => {
        if (typeof body.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(body.email) || body.email.length > 254) {
            throw new WorkerError('invalid_request', 'A valid email is required.')
        }
        return body.email
    }

    const parseProxy = body => {
        const { proxy } = body
        if (proxy !== undefined && proxy !== null && (typeof proxy !== 'string' || proxy.length > 2048)) {
            throw new WorkerError('invalid_request', 'Invalid proxy URL.')
        }
        return proxy || null
    }

    // The session is live for as long as /renew would answer from the cache.
    const fresh = email => {
        const entry = sessions.get(email)
        return entry && entry.exp - now() > config.minCacheSeconds ? entry : undefined
    }

    /** One real sign-in: in line for a slot first, the browser flow under the account lock. */
    async function fullLogin(email, password, proxy, force, proxyLabel = null) {
        const slot = pacer.admit()
        if (slot.waitMs > 0) {
            log('session', `queued (${Math.ceil(slot.waitMs)}ms)`)
            await sleep(slot.waitMs)
        }
        // The proxy by its letter, on the lines of the flow (Qwen2API-byl), when the application gave one.
        const road = proxyLabel ? ` — ${proxySaid(proxyLabel)}` : ''
        const harvested = await withBrowserContext(email, proxy, async context => {
            // The wait above is long enough for a lazy page open or a silent
            // renewal to have produced the session asked for here.
            if (!force && fresh(email)) return null
            await pacer.enter(slot)
            // A sign-in is a page load too, but not one in line for a turn:
            // the login pacer spaces sign-ins, and the app's budget for one
            // accounts for it alone. The queue is told right here, as late as
            // may be, so that what follows keeps a gap away from this load.
            pageLoads.note()
            // What the flow says of itself as it goes (Qwen2API-byl): which step it reached, and how long it took to get there.
            return signer.signin(context, {
                email, password, chatOrigin: config.chatOrigin, timeoutMs: config.timeoutMs,
                onStep: (step, ms) => log('signin-step', `${step} (${ms} ms)${road}`)
            })
        }, { turn: false, proxyLabel })
        if (!harvested) {
            log('session', 'cached')
            return shape(sessions.get(email))
        }
        const entry = remember(email, harvested, proxy, proxyLabel)
        log('session', `acquired (${sessions.size} sessions)`)
        return shape(entry)
    }

    /**
     * `force` on /session and /renew is the explicit invalidation: the
     * caller's session was refused upstream, so the answer has to be live
     * even while the cache looks fresh.
     */
    const parseForce = body => {
        if (body.force !== undefined && typeof body.force !== 'boolean') {
            throw new WorkerError('invalid_request', 'force must be a boolean.')
        }
        return body.force === true
    }

    async function handleSession(body, scope = {}) {
        const email = parseEmail(body)
        askedFor(email)
        const { password } = body
        if (typeof password !== 'string' || !password || password.length > 1024) {
            throw new WorkerError('invalid_request', 'A password is required.')
        }
        const force = parseForce(body)
        const proxy = parseProxy(body)
        // What the request says of the account's road (Qwen2API-byl), for the line of a failure.
        Object.assign(scope, roadOf(email, proxy, parseProxyLabel(body)))
        // A live session answers for the password. One "add account" is one
        // login, however many /session calls the app makes of it.
        const live = force ? undefined : fresh(email)
        if (live) {
            log('session', 'cached')
            return shape(live)
        }
        const running = logins.get(email)
        if (running) {
            log('session', 'joined')
            return running
        }
        const login = fullLogin(email, password, proxy, force, scope.proxyLabel)
        const tracked = login.finally(() => { if (logins.get(email) === tracked) logins.delete(email) })
        logins.set(email, tracked)
        return tracked
    }

    /**
     * One live renewal per account: callers that arrive while one is running
     * share its result instead of queueing a reload of their own.
     * @param {boolean} [forced] - The caller that starts it invalidated the session
     * @param {boolean} [quiet] - The caller reports the outcome in its own words
     * @param {?string} [proxyLabel] - The letter the application gives the account's proxy (Qwen2API-byl)
     */
    function liveRenewShared(email, proxy, forced = false, quiet = false, proxyLabel = null) {
        if (!renewing.has(email)) {
            const task = liveRenew(email, proxy, proxyLabel).then(outcome => {
                // Nothing reloaded: the session turned live while the renewal waited (liveRenew).
                if (outcome.reloaded) remember(email, outcome.reloaded, proxy, proxyLabel)
                // One line per reload: the callers that joined it do not log
                // their own, or a burst would read as a burst of reloads.
                if (!quiet) log('renew', `${outcome.reloaded ? `ok${forced ? ' (forced)' : ''}` : 'no reload'} (${sessions.size} sessions)`)
                return shape(sessions.get(email))
            }).finally(() => {
                renewing.delete(email)
                insisting.delete(email)
            })
            renewing.set(email, task)
        }
        // A caller whose session was refused needs the reload, whoever started the renewal it joins.
        if (forced) insisting.add(email)
        return renewing.get(email)
    }

    /**
     * `force` is the explicit invalidation (Qwen2API-3ue.2): the caller's
     * session was refused upstream, so the answer has to be a live reload
     * even while the cached token still has TTL left. Answering from the
     * cache here is what made "unauthorized → renew" replay the refused jar
     * for as long as that lasted. The refused entry is dropped first, so a
     * reload that fails leaves nothing behind to hand it out again.
     */
    async function handleRenew(body, scope = {}) {
        const email = parseEmail(body)
        askedFor(email)
        const proxy = parseProxy(body)
        const force = parseForce(body)
        // Before the refused entry is dropped: the road is read off the page and the session too (Qwen2API-byl).
        Object.assign(scope, roadOf(email, proxy, parseProxyLabel(body)))
        if (force) forget(email)
        else if (fresh(email)) return shape(fresh(email))
        return liveRenewShared(email, proxy, force, false, scope.proxyLabel)
    }

    async function handleEgress(req, res, body, scope = {}) {
        const email = parseEmail(body)
        askedFor(email)
        const request = normalizeEgress(body, {
            chatOrigin: config.chatOrigin,
            defaultTimeoutMs: config.timeoutMs,
            maxTimeoutMs: config.egressMaxTimeoutMs
        })
        // The proxy the page goes by, and the letter the application gives it (Qwen2API-byl), for the lines of a failure.
        Object.assign(scope, roadOf(email, parseProxy(body), parseProxyLabel(body)))
        // The lock covers finding or opening the page only; the call itself
        // runs free, so calls on one page stay concurrent.
        const entry = await serialized(email, () => residents.acquire(email, scope.proxy, scope.proxyLabel))
        if (request.stream) return relayEgress(req, res, entry, request)
        const result = await residents.fetch(entry, request)
        // What qwen.ai answered, beyond the status (Qwen2API-0c6): a challenge page, a refusal in the body, the headers and the start of a body that is no 2xx.
        log('egress', `${new URL(request.url).pathname} -> ${result.status} (${residents.stats().residentPages}/${config.maxPages} pages)` +
            (CHALLENGE_NOTE[result.challenge] || '') + answerNote(result))
        return result
    }

    /**
     * The streaming /egress: what the page reports, written out as it comes
     * in. One JSON event per line:
     *
     *   {"type":"head","status":200,"url":"…","redirected":false,"headers":{…},"cookies":[…]}
     *   {"type":"chunk","data":"<base64 of the bytes qwen.ai just delivered>"}
     *   {"type":"end","cookies":[…]}
     *   {"type":"error","code":"egress_timeout","message":"…"}
     *
     * Nothing is written until qwen.ai answered: whatever goes wrong before
     * that is an ordinary error status, with the codes /egress always had.
     * After it the status is spent, so a failure travels as the last event.
     *
     * Since Qwen2API-qic (2026-11-28) the last event, and the line that ends
     * the stream, say when qwen.ai's 2xx carried a refusal in the start of its
     * body — `{"success":false,"code":"unauthorized"}`, or the punish
     * envelope's `ret` lines: `end` and `error` then carry `refusal`, the code
     * as the line shows it (`no_code` for a refusal that names none), and the
     * line says ` — code …` or ` — refused, no code`. Read once the call is
     * over, off the start of the body the relay keeps anyway for a challenge
     * page; only of an answer whose head says JSON, never of a stream of SSE
     * frames (egress-fetch.js#streamRefusal; seen live once, on 2026-11-24,
     * before the stream was a fetch). The app reads `cookies` of `end` and
     * `code` with `message` of `error`, so the field changes nothing on its
     * side.
     *
     * The app cancelling is it closing the connection — the body of its own
     * request is long gone by then. That ends the stream here AND the request
     * in the page (resident-pages.js#abort): a request already running there is
     * beyond a Node-side timer, let alone a socket this process no longer holds.
     */
    async function relayEgress(req, res, entry, request) {
        const pathname = new URL(request.url).pathname
        const id = ++streamSequence
        // The app may have gone while its page was opening, before there was
        // anything to listen with: the socket says so all the same.
        let gone = req.socket.destroyed
        // The socket, not the response: under Bun a server-side response
        // never emits 'close' when its client goes.
        const onGone = () => {
            gone = true
            residents.abort(id)
        }
        req.socket.on('close', onGone)
        // The app may be gone by the time a frame is written. Not this handler's error.
        res.on('error', () => {})
        const started = Date.now()
        const frame = relayWriter(res, () => gone)
        try {
            // The app gave up while its page was opening: nothing to run.
            if (gone) return residents.release(entry)
            const result = await residents.stream(entry, request, {
                id,
                onEvent: async event => {
                    // The app left while the page was busy (reading its jar,
                    // say): nothing is written — and nothing is logged as if it were.
                    if (gone) return
                    if (event.type === 'head') {
                        res.writeHead(200, {
                            'content-type': 'application/x-ndjson',
                            'cache-control': 'no-cache',
                            'x-accel-buffering': 'no'
                        })
                        res.flushHeaders()
                        log('egress-stream',
                            `${pathname} -> ${event.status} (${Date.now() - started} ms, ` +
                            `${residents.stats().residentPages}/${config.maxPages} pages)`)
                    }
                    await frame(event)
                }
            })
            if (result.aborted) {
                log('egress-stream', `${pathname} cancelled (${Date.now() - started} ms)`)
                return
            }
            // What a 2xx answer carried in the start of its body (Qwen2API-qic): said on the line, and carried to the app.
            const { refusal } = result
            await frame({ type: 'end', cookies: result.cookies, ...(refusal ? { refusal: refusal.code } : {}) })
            res.end()
            log('egress-stream', `${pathname} end (${Date.now() - started} ms)${CHALLENGE_NOTE[result.challenge] || ''}${refusal ? refusal.note : ''}`)
        } catch (error) {
            const code = error.code && STATUS_FOR_CODE[error.code] ? error.code : 'browser_error'
            if (!res.headersSent) {
                if (!gone) throw error
                return
            }
            // A stream that ends with an error is said the same of a 2xx answer that began as a
            // refusal: the error carries it (resident-pages.js#stream).
            const { refusal } = error
            // And of what the failure was (Qwen2API-byl): the proxy by its letter, and the browser's word of it.
            const road = lineSaid(error, entry.proxy, entry.proxyLabel)
            log('egress-stream', `${pathname} ${code} (${Date.now() - started} ms)` + (refusal ? refusal.note : '') +
                (road ? ` — ${road}` : ''))
            await frame({
                type: 'error', code, message: said(error, entry.proxy) || 'Signin worker failure.',
                ...(refusal ? { refusal: refusal.code } : {})
            })
            res.end()
        } finally {
            req.socket.off('close', onGone)
        }
    }

    /**
     * The app dropped the account (Qwen2API-2l0): nothing here may keep it
     * alive — not the cached session with its silent-renew timer, not the
     * resident page with its background traffic. An account the worker never
     * saw is forgotten all the same.
     *
     * A sign-in or renewal running for the account ends in remember(), and so
     * does the lazy opening of its page: left alone, they would put the
     * session — and with it a new timer — back the moment this was done. So
     * each round here waits for what is running — a renewal may be standing
     * in the line of page loads meanwhile, holding the account's lock until
     * its turn — then takes the account lock (which a renewal needs itself:
     * waiting for one under it would never end), closes the page (its streams
     * get their moment to finish first, as with any close) and drops the
     * session — and goes round again if something started for the account
     * meanwhile. /forget itself takes no turn: it loads no page.
     *
     * The profile stays, so that an account added again skips the sign-in —
     * unless the worker is told to delete profiles (forgetDeletesProfile): a
     * removed account's auth cookies go with it. It is deleted once every
     * browser of the account is closed — its own, and one an eviction began
     * closing under another account's lock — bounded, like every close
     * (closeMs): a browser that would not close in time may keep pieces of its
     * profile. A profile that could not be removed is said so (`profile:
     * "left"`), not failed over: the session and the page are gone by then,
     * which is what was asked.
     *
     * With a pause (forgetGraceMs) the profile is not removed here: a mark
     * with the moment of its removal is put into it, and the answer says
     * `profile: "deferred"`. Any request the worker takes for the account
     * before that moment takes the removal back — the account was added again
     * —; one that came while this was at work, or a sign-in of the account
     * that was in flight, keeps the profile outright. The mark outlives the
     * worker: at its start the worker removes what is past its moment and
     * waits for the rest (Qwen2API-t8s).
     *
     * A sign-in or renewal that keeps starting for the account for all the
     * rounds outlives this: the answer says so (`pending`). It is not a
     * refusal — the session and the page are dropped — but what is still
     * running ends in remember(), and may leave a session behind.
     */
    async function handleForget(body) {
        const email = parseEmail(body)
        const askingsBefore = askings.get(email) || 0
        // A sign-in of the account in flight here, or at any moment while this
        // waits: the account is being added again — its sign-in is not in line
        // behind the app's removal, and so may have reached the worker first.
        let signingIn = Boolean(logins.get(email))
        // First of all: no timer may start a reload of this account from here
        // on, and nothing hands its session out while this waits.
        clearTimeout(sessions.get(email)?.timer)
        let session = sessions.delete(email)
        let page = false
        for (let round = 0; round < config.forgetRounds; round++) {
            signingIn ||= logins.has(email)
            await Promise.allSettled([logins.get(email), renewing.get(email)])
            const found = await serialized(email, async () => {
                const resident = residents.get(email)
                if (resident) await residents.close(resident, 'forgotten')
                const cached = sessions.has(email)
                forget(email)
                return { page: Boolean(resident), session: cached }
            })
            page ||= found.page
            session ||= found.session
            if (!logins.has(email) && !renewing.has(email)) break
        }
        const pending = logins.has(email) ? 'login' : renewing.has(email) ? 'renewal' : undefined
        let profile = 'kept'
        if (config.forgetDeletesProfile) {
            const dir = profileDir(email)
            profile = fs.existsSync(dir) ? 'deleted' : 'absent'
            if (profile === 'deleted' && config.forgetGraceMs > 0) {
                // Not at once: after the pause, which an adding of the account
                // inside it takes back (Qwen2API-t8s). The account's turn
                // decides whether the mark is put — it is what the worker
                // reads at its next start — after a request that came
                // meanwhile is seen; the file itself is written in the order
                // of the account's marks, so that one taken back just before
                // is not written back over. The pause is counted from the account's turn, and
                // the account is asked once more once the mark is written: an asking that came
                // while it was being written found no deletion to take back yet.
                const put = await serialized(email, async () => {
                    const askedMeanwhile = () => signingIn || (askings.get(email) || 0) !== askingsBefore
                    if (askedMeanwhile()) return { put: 'asked' }
                    const at = Date.now() + config.forgetGraceMs
                    try {
                        await withMark(email, () => fs.promises.writeFile(markPath(email), `${JSON.stringify({ email, at })}\n`))
                        if (askedMeanwhile()) {
                            await withMark(email, () => fs.promises.rm(markPath(email), { force: true }))
                            return { put: 'asked' }
                        }
                        return { put: 'marked', at }
                    } catch {
                        return { put: 'unmarked' }
                    }
                })
                if (put.put === 'marked') {
                    profile = 'deferred'
                    armDeletion(email, put.at)
                } else if (put.put === 'asked') {
                    // Asked for again since /forget began, or its sign-in was in flight — an adding
                    // again, most likely: the account keeps its profile.
                    profile = 'kept'
                }
                // A mark that could not be written would not outlive the worker: the profile goes now, as it used to.
            }
            if (profile === 'deleted') {
                try {
                    // No page of the account is left to close here; a browser of
                    // its that is closing still (an eviction, under another
                    // account's lock) holds the directory till it is gone.
                    await residents.whenClosed(email)
                    await fs.promises.rm(dir, { recursive: true, force: true })
                } catch (error) {
                    profile = 'left'
                    log('forget', `profile not removed (${error.code || 'error'})`)
                }
            }
        }
        log('forget', `${session ? 'session' : 'no session'}, ${page ? 'page' : 'no page'}, profile ${profile}` +
            `${pending ? `, a ${pending} still running` : ''} (${sessions.size} sessions)`)
        return { ok: true, session, page, profile, ...(pending ? { pending } : {}) }
    }

    function authorized(req) {
        if (!config.token) return true
        const header = Buffer.from(String(req.headers.authorization || ''))
        const expected = Buffer.from(`Bearer ${config.token}`)
        return header.length === expected.length && crypto.timingSafeEqual(header, expected)
    }

    function send(res, status, payload) {
        const body = JSON.stringify(payload)
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
        res.end(body)
    }

    async function readJson(req, limit) {
        const chunks = []
        let size = 0
        for await (const chunk of req) {
            size += chunk.length
            if (size > limit) throw new WorkerError('invalid_request', 'Request body too large.')
            chunks.push(chunk)
        }
        if (!chunks.length) return {}
        let parsed
        try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
            throw new WorkerError('invalid_request', 'Request body must be JSON.')
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new WorkerError('invalid_request', 'Request body must be a JSON object.')
        }
        return parsed
    }

    const server = http.createServer((req, res) => {
        const started = Date.now()
        // What the request said of its account's road (Qwen2API-byl): for the line of its failure.
        const scope = {}
        let failure = null
        handle(req, res, scope)
            .catch(error => {
                const code = error.code && STATUS_FOR_CODE[error.code] ? error.code : 'browser_error'
                const status = STATUS_FOR_CODE[code] || 500
                failure = { code, message: said(error, scope.proxy), said: lineSaid(error, scope.proxy, 'proxyLabel' in scope ? scope.proxyLabel : undefined) }
                send(res, status, {
                    code, message: failure.message || 'Signin worker failure.',
                    ...(Number.isFinite(error.retryAfterMs) ? { retryAfterMs: Math.ceil(error.retryAfterMs) } : {})
                })
            })
            .finally(() => {
                if (req.url !== '/health') {
                    // Of a failure the line says what it was (Qwen2API-byl): the worker's code; the proxy by its
                    // letter — never an address —, when the request named its account; and the browser's word of it.
                    const tail = res.statusCode >= 400 ? ` — ${[failure?.code, failure?.said].filter(Boolean).join(', ')}` : ''
                    log('request', `${req.method} ${req.url} -> ${res.statusCode} ${Date.now() - started}ms${tail}`)
                }
            })
    })

    async function handle(req, res, scope = {}) {
        if (req.method === 'GET' && req.url === '/health') {
            // The headless mode is here to be checked after a flip, before the
            // first request that depends on it. So are the settings of
            // 2026-11-26 (Qwen2API-xun, Qwen2API-nch, Qwen2API-ops), how
            // long the line of page loads is, whether removing an account
            // in the app deletes its profile (Qwen2API-2l0), and how long it
            // waits before it does (Qwen2API-t8s).
            return send(res, 200, {
                ok: true, sessions: sessions.size, ...residents.stats(),
                headless: config.headless, headlessMode: config.headless ? config.headlessMode : null,
                pageTokenRefresh: config.pageTokenRefresh, streamWaitMs: config.streamWaitMs,
                loadMinIntervalMs: config.loadMinIntervalMs, loadMaxWaitMs: config.loadMaxWaitMs,
                pageLoadQueue: pageLoads.stats(),
                forgetDeletesProfile: config.forgetDeletesProfile, forgetGraceMs: config.forgetGraceMs
            })
        }
        // Nothing is taken for an account before the profiles left for deletion are seen to.
        await swept
        if (req.method === 'POST' && req.url === '/forget') {
            if (!authorized(req)) throw new WorkerError('unauthorized', 'Invalid worker token.')
            const body = await readJson(req, REQUEST_BODY_LIMIT)
            return send(res, 200, await handleForget(body))
        }
        if ((req.method === 'POST' && req.url === '/session') || (req.method === 'POST' && req.url === '/renew')) {
            if (!authorized(req)) throw new WorkerError('unauthorized', 'Invalid worker token.')
            const body = await readJson(req, REQUEST_BODY_LIMIT)
            return send(res, 200, req.url === '/session' ? await handleSession(body, scope) : await handleRenew(body, scope))
        }
        if (req.method === 'POST' && req.url === '/egress') {
            if (!authorized(req)) throw new WorkerError('unauthorized', 'Invalid worker token.')
            const body = await readJson(req, EGRESS_BODY_LIMIT)
            // A relay answers for itself, as it goes; there is nothing left to send after it.
            if (body.stream === true) return handleEgress(req, res, body, scope)
            return send(res, 200, await handleEgress(req, res, body, scope))
        }
        throw new WorkerError('invalid_request', 'Unknown route.')
    }

    server.workerConfig = config
    server.workerShutdown = () => {
        // Nobody waits for a turn any more: a page that was to load is closed instead.
        halting = true
        pageLoads.stop()
        tokenRefreshes.stop()
        return residents.shutdown(config.shutdownMs)
    }
    return server
}

/**
 * Handler for a stop signal (container stop).
 *
 * Node runs as PID 1 in the container, where a signal without a handler is
 * ignored altogether — and the SIGKILL 10 s later would skip the clean
 * browser close that flushes every profile (auth cookies) to disk.
 *
 * @param {http.Server} server created by createServer()
 * @param {(code: number) => void} [exit]
 * @returns {(signal: string) => void}
 */
function shutdownHandler(server, exit = code => process.exit(code)) {
    let stopping = false
    return signal => {
        // A second signal means "now": do not wait for the first to finish.
        if (stopping) return exit(0)
        stopping = true
        console.log(`${new Date().toISOString()} stopping on ${signal}`)
        server.close()
        // Either way the process goes: a shutdown that failed has nothing left to say.
        server.workerShutdown().then(() => exit(0), () => exit(0))
    }
}

module.exports = { createServer, WorkerError, shutdownHandler, relayWriter }

if (require.main === module) {
    const server = createServer()
    server.listen(server.workerConfig.port, () => {
        const { headless, headlessMode } = server.workerConfig
        console.log(`${new Date().toISOString()} signin-worker listening on :${server.workerConfig.port}` +
            ` (browser: ${headless ? `headless ${headlessMode}` : 'headed'})`)
    })
    const stop = shutdownHandler(server)
    process.on('SIGTERM', () => stop('SIGTERM'))
    process.on('SIGINT', () => stop('SIGINT'))
}
