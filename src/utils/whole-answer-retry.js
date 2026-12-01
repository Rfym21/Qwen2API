'use strict'

/*
 * The one retry of a whole answer (Qwen2API-jk9, 2026-11-27).
 *
 * A request without a stream — stream:false on /v1/chat/completions and on /v1/messages — is
 * answered whole: not a byte of the answer reaches the client before all of it is in. So when
 * the request's first attempt dies, the client has been told nothing yet, and the request can
 * be made once more from its start — a new chats/new, a new completions call, the answer read
 * from its first byte — and the client never learns there was a first one.
 *
 * What that is worth was measured in the first hour of real traffic on 27.11: 57 requests, 6
 * refused, and not one of the six asked for again. Two chats/new did not come back out of the
 * page in 30 s (the worker: 504 egress_timeout; the client: 503). Two answers qwen.ai refused
 * with a 502 on the head of completions (the client: 502). Two answers had their connection go
 * under them while they were being read (the worker: egress_failed; the application:
 * ECONNRESET) — both without a stream, 241 666 bytes and 147 128 bytes read, and not a byte
 * delivered.
 *
 * What gets the retry is the death of the request's first attempt, in three ways — and nothing
 * else about that attempt does:
 *
 *   upstream_broke      the answer broke while it was read. The relay ended in an error event
 *                       that is qwen.ai's or the road to it — egress_failed —, or the page's
 *                       doing — page_closed, browser_error; or, on a direct transport, the
 *                       connection went and qwen.ai said nothing at all
 *                       (request.js#isRetryableNetworkError).
 *   upstream_5xx        qwen.ai answered the head of completions with a status of 500 or more.
 *   chats_new_timeout   chats/new did not come back out of the page in time, and the worker
 *                       said so (504 egress_timeout).
 *
 * The handlers of a whole answer ask once more on their own at times: the empty-output
 * compensation of chat.js, and the correcting round the turn gate asks for in anthropic.js and
 * in the agent handler of chat.js. Of what happens on such a round of theirs, one thing gets the
 * whole retry — its answer breaking while it is read, for the client was told nothing of that
 * round either. A call refused on it, by any word, and qwen.ai's 5xx on the head of its
 * completions are the handler's to answer, as they always were.
 *
 * A refused call is told from a broken read by what the error is, never by the word on it. Every
 * refusal of chats/new is a ChatCreationError; the verdict the application reads off a frame —
 * a quota, a challenge, a business failure — is an UpstreamResponseError; a context attachment
 * that failed is a ContextExternalizationError, and its cause may well say "other side closed".
 * A broken read is the relay's plain Error with the worker's word on it
 * (browser-egress.js#relayFailure), or a direct transport's error with the network's code.
 *
 * Everything else is answered as it always was (the decisions of Qwen2API-jk9): the relay's
 * own silences and malformations — relay_silent, relay_closed, relay_malformed, relay_error —,
 * an account removed, a worker that is not there or misconfigured, qwen.ai's silence under an
 * answer that began (egress_timeout), an answer that ended early without an error
 * (upstream_incomplete), its 4xx and its 429, and every failure of the application's own.
 *
 * One retry per request. A retry that dies is answered as that second failure always was. The
 * retry is made only while the request is younger than WHOLE_ANSWER_RETRY_BUDGET_MS, and never
 * for a client that is gone: whether it is, is asked of the request and its socket and of
 * nothing else (utils/client-gone.js), as everywhere.
 *
 * A request with a stream gets the same retry (Qwen2API-6qx, 2026-11-29) on one condition: that
 * its first attempt died before a byte of it reached the client. A stream is not committed by
 * the request module's answer to it, nor by the headers set on the response — only by its first
 * write: a frame, a keepalive comment, an error. Until then the client has been told nothing,
 * exactly as with an answer read whole, and the request can be made once more from its start.
 * What it gets it for, in practice, is a chats/new that did not come back and qwen.ai's 5xx on the
 * head of completions; a relay that dies before its first frame is the transport's own retry
 * (request.js), as it is without a stream. After the first write what went out cannot be taken
 * back, and the failure is answered as it always was. Whether a byte went out is asked of the
 * response — res.headersSent, through `spoken` — and of nothing else. A stream's handler lets a
 * failure out to the retry only from before that first write: it asks `wants` before answering a
 * failure itself, as the handlers of a whole answer do, and resolves with true once the stream was
 * delivered to its end.
 *
 * The daily-limit notice is asked again too (Qwen2API-0mj, 2026-11-30). An answer that is the notice —
 * qwen's "You've reached today's <model> limit", which comes as a normal 200 — is not a death of the
 * attempt but a wall: the pair "account + model" is put out of rotation by the handler
 * (utils/upstream-error.js#noteDailyLimitNotice) and the error of the recognition is let out as a
 * DailyLimitNoticeError. Then the request is made again from its start, and the account is taken for
 * the model again — so it is another account, one whose mark is not for this model — and the client
 * never learns there was a first one. It is asked on the whole retry's own conditions — the request
 * still young enough, the client there and told nothing — and on one more: that the request is not
 * bound to one account (`pinned`), for a request whose pictures were uploaded from an account's page
 * cannot be served by another. A notice whose switch could not even start is answered as its refusal
 * says: with no account left for the model, the request module's refusal is the 429 of the quota with
 * the wait of the soonest mark (request.js#sendChatRequest); a switch refused for any other reason is
 * answered as what it is.
 *
 * The notice gets not one switch but as many as there are accounts left for the model (Qwen2API-jy9,
 * 2026-11-30). The limit is met on many accounts on a bad day, and with one switch the request was still
 * answered with the notice on the account it switched to — by a calculation, not a measurement, about a
 * quarter of the requests with half the pool out of the model. Every account that gives the notice is out
 * of the model's rotation for an hour, so the switches end by themselves: with the last account the next
 * request is refused by the request module, with the 429 of the quota. They are cut besides at
 * DAILY_LIMIT_SWITCHES_MAX, and by the same budget of age as the whole retry.
 *
 * The switches are counted apart from the whole retry, which stays the request's ONE: a death of the
 * attempt after two switches still gets its retry, and so does the notice after a death's. The two
 * handlers that switch inside their own stream and turn (anthropic.js#handleAnthropicStream,
 * openai-agent-runtime.js#runOpenAIAgentTurn) ask `takeNoticeSwitch` of the request's retry, so that the
 * three roads go by one ceiling and one clock; a round that was the notice is no attempt of theirs, and is not
 * counted as one. A notice with no switch left is answered as the 429 it is — with the wait of the soonest
 * mark when the switch was refused for want of an account, as the request module says it.
 *
 * A session qwen.ai refused gets its switches too (Qwen2API-27f, 2026-12-01). chats/new answered `unauthorized`
 * for the account the request was sent on, and the call's own recovery did not mend it — where the egress makes
 * one, a reload of the page or a sign-in and the call once more (browser-egress.js#createChat); on a direct
 * transport there is none to make. Until then the request was answered with the 502 of the refusal, and on prod
 * one account out of sixteen did so for every request of its turn for thirteen hours. What is wrong is the
 * account's session, not the request: the request is made again from its start with another account, which
 * passes over the one that refused — the account is named to the next send (send takes the accounts refused so
 * far) —, and the client never learns there was a first one. On the same conditions as the notice's switch: the
 * request still young enough, the client there and told nothing, the request not bound to one account. Under
 * SESSION_REFUSED_SWITCHES_MAX, and apart from the whole retry and from the notice's switches: a death of the
 * attempt after a switch still gets its retry. A refusal that climbs out of the handler of an answer — a send the
 * agent runtime makes inside a turn — is not switched here: it is the handler's, as it always was. A switch that
 * could not even start — no other account left to ask — is answered with the refusal it was made for, as before; where
 * the request module refuses by the quota's word, every other account out of the model, that is answered, as the
 * notice's switch is. What becomes of the
 * account is the session recovery's and the rotator's (v2-session-persistence.js#escalateToRelogin): after two
 * sign-ins in a row whose session was refused it is put out of rotation for half an hour.
 */

const { logger } = require('./logger')
const { isRetryableNetworkError, refusedSessionAccount } = require('./request.js')
const {
  ChatCreationError, UpstreamResponseError, isContextAttachmentError, DailyLimitNoticeError
} = require('./upstream-error.js')
const { COMPLETIONS_TIMEOUT_MS } = require('./browser-egress.js')

// How old a request may be and still get its whole retry: half of what qwen.ai may take to
// answer one (browser-egress.js#COMPLETIONS_TIMEOUT_MS). The age is counted from the moment
// the controller began with the request, ahead of its first chats/new.
const WHOLE_ANSWER_RETRY_BUDGET_MS = COMPLETIONS_TIMEOUT_MS / 2

// Before the request is asked again, with chats/new that did not come back in time.
const CHATS_NEW_TIMEOUT_PAUSE_MS = 2000

// How the relay says an answer broke under its reader, and the break is qwen.ai's or the
// road's (browser-egress.js#relayFailure). Any other word on it is not this retry's to mend.
const BROKEN_ANSWER_CODES = new Set(['egress_failed', 'page_closed', 'browser_error'])

// The worker's word for a call its page did not answer in time
// (signin-worker/lib/egress-fetch.js#CODE_FOR_OUTCOME).
const CHATS_NEW_TIMEOUT = 'egress_timeout'

// How the log lines name each reason. A reason may carry a detail after a comma: the relay's
// code, the network error's, the status qwen.ai answered with.
const BROKEN = 'upstream_broke'
const NETWORK_ERROR = 'network_error'
const UPSTREAM_5XX = 'upstream_5xx'
const CHATS_NEW_TIMED_OUT = 'chats_new_timeout'

// How they name the retry made for the daily-limit notice (Qwen2API-0mj): the same two lines, with
// this reason — the counter of the logs reads it as it reads the others.
const DAILY_LIMIT = 'daily_limit_notice'

// How many times, at the very most, one request is asked again for the daily-limit notice (Qwen2API-jy9). The
// switches end by themselves while the marks take — an account that gave the notice is out of the model's
// rotation for an hour, so no switch asks the same account twice — and a request never needs more of them than
// the pool has accounts. This is for the case in which that does not hold: a pool that keeps handing back an
// account which gave the notice already, its mark not taken. There the request is answered with the notice's
// 429 at this number, and is not asked on until its budget of age has run out.
const DAILY_LIMIT_SWITCHES_MAX = 32

// How the log lines name the switch made for a session qwen.ai refused (Qwen2API-27f): the same two lines,
// with this reason — the counter of the logs reads it as it reads the others.
const SESSION_REFUSED = 'session_refused'
// The category of that refusal, as the request module's send throws it (upstream-error.js#ChatCreationError).
const SESSION_REFUSED_CODE = 'upstream_session_unauthorized'
// How many times, at the very most, one request is asked again for a refused session. Each switch passes over
// the account that refused, so no switch asks the same account twice, and a request never needs more of them
// than the pool has accounts; this is for the case in which that does not hold — an account handed back although
// it refused. Four leaves every request the chance of a healthy account in a pool of five and more, and cuts
// a pool that refuses wholesale at five chats/new for one request, where the client is answered with the refusal.
const SESSION_REFUSED_SWITCHES_MAX = 4

// How the log lines name the retry — begun, and delivered — of an answer read whole, and of a
// stream (Qwen2API-6qx). The counter of the logs reads both (tools/egress-log-watch.js).
const LINES = {
    whole: ['非流式整体重试', '非流式整体重试成功'],
    streamed: ['流式整体重试', '流式整体重试成功']
}

// Injectable, like setRecoveryClockForTests in v2-session-persistence.js and setTimingForTests
// in browser-egress.js: tests move the clock instead of waiting the budget out, shorten or
// hold the pause instead of sleeping through it, and lower the ceiling of the notice's switches
// and of a refused session's instead of riding out thirty-odd rounds.
let clock = () => Date.now()
let sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let noticeSwitchesMax = DAILY_LIMIT_SWITCHES_MAX
let sessionSwitchesMax = SESSION_REFUSED_SWITCHES_MAX
const setWholeAnswerRetryForTests = ({ now = null, pause = null, switchesMax = null, sessionSwitches = null } = {}) => {
    clock = typeof now === 'function' ? now : () => Date.now()
    sleep = typeof pause === 'function' ? pause : ms => new Promise(resolve => setTimeout(resolve, ms))
    noticeSwitchesMax = Number.isInteger(switchesMax) && switchesMax >= 0 ? switchesMax : DAILY_LIMIT_SWITCHES_MAX
    sessionSwitchesMax = Number.isInteger(sessionSwitches) && sessionSwitches >= 0 ? sessionSwitches : SESSION_REFUSED_SWITCHES_MAX
}

/**
 * `ms`, or less: the pause of a retry is not sat out for a client that goes away meanwhile.
 * @param {number} ms
 * @param {object|null} client - What watchClient(req) returns; without one nobody leaves
 */
const waitFor = async (ms, client) => {
    if (!client) return sleep(ms)
    let unsubscribe = () => {}
    const leaving = new Promise(resolve => { unsubscribe = client.onGone(resolve) })
    try {
        await Promise.race([sleep(ms), leaving])
    } finally {
        unsubscribe()
    }
}

/**
 * Why a first attempt that died gets the request's whole retry — or null: it does not.
 * @param {{thrown?: Error, refused?: object, broke?: Error}} failure - How the attempt died:
 *   `thrown` — sendChatRequest threw; `refused` — it answered {status: false}; `broke` — what
 *   came out of the handler answering it: the read of its answer ended in an error, or the
 *   handler let out the failure of a round of its own, which is no break of a read (see below)
 * @returns {string|null} The reason, as the log lines name it
 */
const reasonFor = ({ thrown = null, refused = null, broke = null }) => {
    if (thrown) {
        // chats/new: the worker's code travels on the error the request module throws
        // (request.js#generateChatID). A transport that went with no word from any worker
        // carries none, and is not this one.
        return thrown instanceof ChatCreationError && thrown.workerCode === CHATS_NEW_TIMEOUT
            ? CHATS_NEW_TIMED_OUT
            : null
    }
    if (refused) {
        // The HTTP status that stands on the refusal, when one does — which status that can be,
        // and that a 401 among them may be the egress's own, request.js#postChatRequest says. A
        // 5xx is qwen.ai refusing the call, by the only measure the request module has; the 401
        // is not taken even where it is qwen.ai's, for the egress recovers from that inside the call.
        const status = refused.upstreamStatus
        return Number.isInteger(status) && status >= 500 ? `${UPSTREAM_5XX}, ${status}` : null
    }
    if (!broke || typeof broke !== 'object') return null
    // A refused call, or a failure of the application's own, is no break of a read — whatever
    // stands on it. Every refusal of chats/new is a ChatCreationError, with the worker's word on
    // it (request.js#generateChatID), and a handler that asked for a call on a round of its own
    // lets its refusal out like a broken read; the word on it may be page_closed. The verdict the
    // application reads off a frame — a quota, a challenge — is an UpstreamResponseError. A
    // context attachment that failed is a ContextExternalizationError, and its cause may well
    // say "other side closed". The handler that asked, or read, answers these as it always did.
    // What is left is a read of an answer that broke: the relay's plain Error with the worker's
    // word on it (browser-egress.js#relayFailure), or a direct transport's error with the
    // network's code.
    if (broke instanceof UpstreamResponseError || isContextAttachmentError(broke)) return null
    // What the relay said of it is the whole of it: with a worker's code on it, the break is
    // judged by that code and by nothing else — a relay that fell silent cuts like a socket
    // does (ECONNRESET, ETIMEDOUT), and is no break of qwen.ai's.
    const workerCode = typeof broke.workerCode === 'string' ? broke.workerCode : ''
    if (workerCode) return BROKEN_ANSWER_CODES.has(workerCode) ? `${BROKEN}, ${workerCode}` : null
    return isRetryableNetworkError(broke)
        ? `${NETWORK_ERROR}, ${broke.code || broke.cause?.code || 'unknown'}`
        : null
}

// What a first attempt's death gets when its client is gone: nothing is retried, nothing is
// answered, and nothing of it is logged as a failure.
const CLIENT_LEFT = Symbol('client left')

/**
 * The whole retry of one request. The controller makes it as it begins with the request: that
 * moment is where the budget is counted from.
 * @param {object} [request]
 * @param {object|null} [request.client] - What watchClient(req) returns (utils/client-gone.js);
 *   a request without one is a client that stays
 * @param {boolean} [request.streamed] - The request has a stream: its retry is said in the log
 *   with the stream's own words
 * @param {() => boolean|null} [request.spoken] - Whether the response has already said something
 *   to the client (res.headersSent). A first attempt that died after that is not the retry's:
 *   what a stream delivered cannot be taken back. A request without a stream has none — its
 *   answer is not written until it is whole.
 * @param {() => boolean} [request.pinned] - Whether the request can be served by the account it began
 *   on and no other (its pictures were uploaded from that account's page). Such a request is not
 *   asked again for the daily-limit notice, nor for a session qwen.ai refused (Qwen2API-27f); the
 *   whole retry is not touched by it (Qwen2API-0mj).
 * @returns {{run: Function, wants: Function, takeNoticeSwitch: Function, refusedSessions: Function}}
 */
const createWholeAnswerRetry = ({ client = null, streamed = false, spoken = null, pinned = null } = {}) => {
    const startedAt = clock()
    const gone = () => client?.gone() === true
    // The ceiling of the notice's switches for this request, as it stands when the request begins
    const switchesMax = noticeSwitchesMax
    // The ceiling of the switches for a refused session, as it stands when the request begins (Qwen2API-27f)
    const sessionMax = sessionSwitchesMax
    // The words of this request's two lines
    const [begunLine, deliveredLine] = streamed ? LINES.streamed : LINES.whole
    // Said once the whole retry is under way: a death of the attempt gets the request's ONE retry.
    let spent = false
    // The switches made for the daily-limit notice (Qwen2API-jy9): their own count, apart from the whole retry.
    let noticeSwitches = 0
    // The switches made for a session qwen.ai refused (Qwen2API-27f): apart from the whole retry and from the
    // notice's; and the accounts that refused, in order — the next send passes over them.
    let sessionSwitches = 0
    const refusedSessions = []

    /**
     * Whether the request has a switch more for the daily-limit notice: under the ceiling, and while the
     * request is as young as the whole retry asks. Nothing else is asked here — whether the client is gone,
     * whether it was told something, whether the request is bound to one account is the road's that switches,
     * as it was.
     * @returns {boolean}
     */
    const noticeSwitchLeft = () => noticeSwitches < switchesMax &&
        clock() - startedAt < WHOLE_ANSWER_RETRY_BUDGET_MS

    /**
     * `noticeSwitchLeft`, and the switch taken when there is one: asked by the two handlers that switch
     * inside their own stream and turn, and by `run` on the ordinary road — once, where the switch is made.
     * @returns {boolean}
     */
    const takeNoticeSwitch = () => {
        if (!noticeSwitchLeft()) return false
        noticeSwitches += 1
        return true
    }

    /**
     * Whether the daily-limit notice gets this request asked again: on the whole retry's own conditions
     * — the request still young enough, under the ceiling of switches, the client told nothing — and on
     * one more, that the request is not bound to one account. Whether the client is gone is not asked here:
     * `wants` and `run` read it first, as they do for a death.
     * @returns {boolean}
     */
    const wantsNotice = () => spoken?.() !== true && pinned?.() !== true && noticeSwitchLeft()

    /**
     * Whether the request has a switch more for a session qwen.ai refused (Qwen2API-27f): under the ceiling, and
     * while the request is as young as the whole retry asks — and the switch taken when there is one, where the
     * switch is made: in `run`, the only road that makes it.
     * @returns {boolean}
     */
    const takeSessionSwitch = () => {
        if (sessionSwitches >= sessionMax || clock() - startedAt >= WHOLE_ANSWER_RETRY_BUDGET_MS) return false
        sessionSwitches += 1
        return true
    }

    /**
     * What a first attempt's death gets: the reason of the retry, CLIENT_LEFT — or null, and
     * the failure is answered as it always was.
     * @param {{thrown?: Error, refused?: object, broke?: Error}} failure
     * @returns {string|Symbol|null}
     */
    const judge = (failure) => {
        const reason = reasonFor(failure)
        if (!reason) return null
        if (gone()) return CLIENT_LEFT
        // The stream has said something to its client: what went out is not taken back, and the
        // failure is the handler's to answer.
        if (spoken?.() === true) return null
        return clock() - startedAt < WHOLE_ANSWER_RETRY_BUDGET_MS ? reason : null
    }

    return {
        /**
         * Whether the handler of a whole answer lets an error of its read out instead of answering
         * it — for the handler to ask before it answers a failure itself. True for a break of a
         * read that the request still has its retry for, and true when the client is gone: in
         * both nothing is the handler's to answer — `run` makes the request once more, or ends it
         * for the client that left. False for everything else, and then the handler answers as it
         * always did — a stream too once it has said something to its client.
         * Since Qwen2API-0mj: the same for the daily-limit notice — true while the request has a
         * switch for it, and true when the client is gone, for the same reason.
         * @param {Error} error - As the read of the answer ended
         * @returns {boolean}
         */
        wants: (error) => error instanceof DailyLimitNoticeError
            ? (gone() || wantsNotice())
            : !spent && judge({ broke: error }) !== null,

        /**
         * Whether the request has one switch more for the daily-limit notice, and the switch taken if it
         * has (Qwen2API-jy9): under DAILY_LIMIT_SWITCHES_MAX, and while the request is younger than the
         * whole retry's budget — counted from the controller's start, as that is. Asked by the handlers that
         * switch inside their own stream or turn, and by `run` on the ordinary road, each where it makes
         * the switch: what it answers is what the caller goes by, read once.
         * @returns {boolean}
         */
        takeNoticeSwitch: takeNoticeSwitch,

        /**
         * The accounts whose session refused this request's chats/new so far (Qwen2API-27f), in the order they
         * refused, for the sends a handler makes on its own inside its stream or turn (Qwen2API-m2o, Qwen2API-jjw):
         * the switch for the daily-limit notice and the failover of a mid-stream break in the Anthropic stream, the
         * agent runtime's failover, the empty-output compensation of chat.js. Each of them takes an account itself,
         * and the rotator's choice is the least recently used — the very account that refused a moment ago, once the
         * request has been switched away from it: asked again, it refused again, and the client got the 502 of the
         * refusal where the whole retry had just spared it one. So they pass these over as the whole retry's own send
         * does (excludeEmails). A copy: what a handler does with it does not touch the retry's list. Empty until the
         * first switch for a refused session was made — and always, for a request bound to one account, which is never
         * switched for a refusal.
         * @returns {string[]}
         */
        refusedSessions: () => [...refusedSessions],

        /**
         * One request answered whole, with its one retry — and with as many switches for the daily-limit
         * notice as the request has (Qwen2API-jy9), and for a session qwen.ai refused (Qwen2API-27f).
         * @param {object} handlers
         * @param {(refusedSessions?: string[]) => Promise<object>} handlers.send - One sendChatRequest, as the client made the request.
         *   It takes the accounts whose session refused this request's chats/new so far (Qwen2API-27f), for the
         *   request module to pass over: the roads give them to it as excludeEmails.
         * @param {(upstream: object) => Promise<boolean|void>} handlers.answer - Reads one answer and answers the
         *   client with it — whole, or streamed as it comes to its end; resolves with true once it was
         *   delivered. Whatever else it resolves with is a failure it answered itself.
         * @param {(refusal: object) => Promise<void>|void} handlers.refused - Answers a request sendChatRequest refused
         * @returns {Promise<boolean>} Whether the client got its answer. What is not retried here is thrown back,
         *   or given to `refused`, for the controller to answer as it always did.
         */
        run: async ({ send, answer, refused }) => {
            // The reason of the retry under way; null while this is the first attempt.
            let reason = null
            // The refusal a switch for a refused session is made for (Qwen2API-27f), while that switch has not started
            // yet — no send of it has come back with an answer of any kind. A switch that cannot start is answered with it.
            let sessionCause = null
            for (;;) {
                let failure = null
                let upstream = null
                try {
                    upstream = await send(refusedSessions)
                } catch (error) {
                    // A rejection with nothing in it is still a failure, and goes back as one: thrown
                    // back as it is, it would leave the controller's catch with nothing to read.
                    failure = { thrown: error ?? new TypeError('sendChatRequest rejected with nothing said') }
                }
                // sendChatRequest answers an object — {status: true, response, …} or {status: false,
                // failure, …}. Anything else is no answer of its: it goes back to the controller as the
                // failure it always was, and not as a refusal that is not one.
                if (!failure && (!upstream || typeof upstream !== 'object')) {
                    failure = {
                        thrown: new TypeError('sendChatRequest answered nothing that could be read as the result of a request')
                    }
                }
                if (!failure && (!upstream.status || !upstream.response)) failure = { refused: upstream }
                if (!failure) {
                    // The request was made: a switch under way has started.
                    sessionCause = null
                    try {
                        const delivered = await answer(upstream)
                        if (reason && delivered === true) {
                            // Since Qwen2API-jy9: how many switches the notice took to get here, said in the line; since
                            // Qwen2API-27f the same of a refused session.
                            const count = reason === DAILY_LIMIT ? noticeSwitches : reason === SESSION_REFUSED ? sessionSwitches : 0
                            const switches = count > 0 ? `, ${count} switch${count === 1 ? '' : 'es'}` : ''
                            logger.info(`${deliveredLine} (原因: ${reason}${switches})`, 'REQUEST')
                        }
                        return delivered === true
                    } catch (error) {
                        failure = { broke: error }
                    }
                }

                // Since Qwen2API-0mj (2026-11-30): the answer was the daily-limit notice. The client left:
                // nothing is retried, nothing answered, and nothing of it is logged as a failure. Asked again
                // while the request has a switch for it; otherwise the notice's error goes back as it is,
                // for the controller to answer the 429. Since Qwen2API-jy9 the switch is one per account that
                // gives the notice — under the ceiling and the budget of the request —, and does not spend the
                // whole retry: a death of a switch of the notice's still gets the request's one retry.
                if (failure.broke instanceof DailyLimitNoticeError) {
                    if (gone()) return false
                    // The switch is asked of takeNoticeSwitch, and taken, in one: its answer is what the request
                    // goes by — the clock is read once, and a switch is never made that was not counted.
                    if (spoken?.() === true || pinned?.() === true || !takeNoticeSwitch()) throw failure.broke
                    reason = DAILY_LIMIT
                    logger.warn(`${begunLine} (原因: ${reason})`, 'REQUEST')
                    continue
                }
                // Since Qwen2API-27f (2026-12-01): chats/new refused the session of the account the request was sent
                // on — a ChatCreationError of that category, thrown by the send; what climbs out of the answer is not
                // looked at here (judge, below, as it always was). The request is asked again from its start with
                // another account, on the notice's switch's conditions; the account that refused is passed over.
                if (failure.thrown instanceof ChatCreationError && failure.thrown.code === SESSION_REFUSED_CODE) {
                    if (gone()) return false
                    if (spoken?.() === true || pinned?.() === true || !takeSessionSwitch()) throw failure.thrown
                    const refusedOn = refusedSessionAccount(failure.thrown)
                    if (refusedOn && !refusedSessions.includes(refusedOn)) refusedSessions.push(refusedOn)
                    reason = SESSION_REFUSED
                    sessionCause = failure.thrown
                    logger.warn(`${begunLine} (原因: ${reason})`, 'REQUEST')
                    continue
                }
                // A refusal is answered with what it says (refused, below) — on the notice's switch too: with no
                // account left for the model the request module's refusal is the 429 of the quota, with the wait
                // of the soonest mark; for any other reason it is what it is.

                const verdict = spent ? null : judge(failure)
                if (verdict === CLIENT_LEFT) {
                    // Since Qwen2API-056 (2026-12-01): the request module's failure line is already in the
                    // journal — without this one the reader sees a refusal delivered to a client that had
                    // left, and nothing says why the request was not asked again.
                    logger.warn(`${begunLine}不需要 (原因: client_left)`, 'REQUEST')
                    return false
                }
                if (reason && gone()) return false
                if (!verdict) {
                    // Not the retry's to mend — a first attempt that is not its, or the retry itself.
                    if (!failure.refused) throw failure.thrown || failure.broke
                    // A switch for a refused session that could not start — the request module refused to send, and its
                    // refusal carries no status of qwen.ai's (request.js#sendChatRequest answers so with no account left,
                    // or by the quota's word) — is answered with the refusal the switch was made for, as before
                    // Qwen2API-27f: the client reads the session's refusal, and not a want of accounts. Where the module
                    // refuses by the quota's word — every other account out of the model —, that is answered instead, with
                    // its wait, as the notice's switch is. A refusal that stands on a status of qwen.ai's is a send that
                    // started: the switch is over, and the failure is answered as what it is.
                    if (sessionCause && failure.refused.upstreamStatus === undefined &&
                        failure.refused.failure?.rateLimited !== true) throw sessionCause
                    await refused(failure.refused)
                    return false
                }
                if (failure.thrown) {
                    // chats/new did not come back in time: a pause first, which the client's leaving ends.
                    await waitFor(CHATS_NEW_TIMEOUT_PAUSE_MS, client)
                    if (gone()) return false
                }
                reason = verdict
                // A death's retry begins: whatever switch was under way is over with.
                sessionCause = null
                spent = true
                logger.warn(`${begunLine} (原因: ${reason})`, 'REQUEST')
            }
        }
    }
}

module.exports = {
    createWholeAnswerRetry,
    setWholeAnswerRetryForTests,
    reasonFor,
    WHOLE_ANSWER_RETRY_BUDGET_MS,
    CHATS_NEW_TIMEOUT_PAUSE_MS,
    DAILY_LIMIT_SWITCHES_MAX,
    SESSION_REFUSED_SWITCHES_MAX
}
