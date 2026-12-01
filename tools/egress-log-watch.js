#!/usr/bin/env node
'use strict'

/**
 * Reads the logs of the signin worker and of the app and says what qwen.ai
 * did with the browser egress (Qwen2API-3ue.4). The hour of watching that
 * decides whether the epic is done is a count, not an impression.
 *
 *   docker logs --since 1h <signin-worker container> 2>&1 | node tools/egress-log-watch.js
 *   docker logs --since 1h <qwen2api container>     2>&1 | node tools/egress-log-watch.js
 *   cat worker.log app.log | node tools/egress-log-watch.js      # any mix, any order
 *
 * Lines are told apart by their shape. It ends with a verdict and leaves its
 * code behind: 0 = OK, 1 = look at this, 2 = nothing to judge, and 3 = it fell
 * of its own — a code of its own since Qwen2API-zps (2026-12-01), so what runs
 * it can tell a verdict of LOOK from a run that said nothing (fetch-logs.sh
 * keeps the logs on the host while the counter has not passed). It reads text
 * and does nothing else: no network, no container access of its own. What it
 * does not recognize among the app's errors is listed rather than dropped.
 *
 * A WAF challenge page comes under status 200 (Qwen2API-3ue.6): the worker
 * says so on the line, and this tool counts it as a challenge, not as a 200.
 *
 * Since Qwen2API-0c6 (2026-11-26) the worker says on that line what a whole
 * answer was beyond its status: a refusal qwen.ai put in the body of a 2xx by
 * its code, and an answer that is no 2xx by its code, its headers and the start
 * of its body. A refusal in the body of a 200 is counted as the refusal it is:
 * on 2026-11-26 two refused chats/new read as accepted calls here. Since
 * Qwen2API-xun and Qwen2API-nch the worker also says when it renewed a page's
 * token in place, when a navigation waited for the page's streams, and when a
 * page load waited for its turn (and when a long line of them was packed
 * closer than planned); and three of the app's own lines — an answer
 * that failed while the app handled it, and a call the app made again after
 * the relay broke — are counted as what they are, not listed as unknown.
 *
 * Since Qwen2API-byl (2026-12-01) the line of a failure on the road to
 * qwen.ai — a page that did not open, a call the page reported as not getting
 * through, a token refresh, a renewal — ends with what it was: the proxy the
 * page is behind, by the letter `v2-acc.sh state` prints for it, and the
 * browser's own word of the request, net::ERR_…. Until then it was a status
 * and a time: the wave of 2026-12-01 — 85 minutes, twelve proxies, about every
 * second call cut ≈8,15 s after it began — read the same whoever cut it. It is
 * counted by proxy (`transport.proxy.`, the letter; `direct`; `?` when the
 * application said none), by the browser's word (`transport.net.`, by its
 * code: ERR_TUNNEL_CONNECTION_FAILED and ERR_PROXY_* are the proxy's;
 * ERR_CONNECTION_RESET, ERR_CONNECTION_CLOSED, ERR_EMPTY_RESPONSE and
 * ERR_HTTP2_* lie beyond it), and by where the line was said
 * (`transport.line.`). A token renewed says its proxy too
 * (`tokenRefresh.ok.proxy.`): a wave is told by the proxies that failed and
 * stood in the same minutes. And the steps of a password sign-in are counted
 * as the flow reaches them (`signinStep.`), with their times.
 *
 * Since Qwen2API-jk9 (2026-11-27) the two lines of a whole answer asked for
 * once more are counted the same way: one request whose first attempt died
 * before a byte reached its client is made again — without a stream always,
 * with a stream while nothing of it was written (Qwen2API-6qx, 2026-11-29) —
 * `app.wholeAnswerRetry`, by why —, and its answer is delivered —
 * `app.wholeAnswerRetry.delivered`. A stream's retries are counted on their
 * own as well: `app.wholeAnswerRetry.stream`, `.stream.delivered`. Of the
 * daily-limit notice (Qwen2API-0mj, 2026-11-30), asked again while another
 * account is left for the model (Qwen2API-jy9): the requests delivered after
 * it on this road — `app.dailyLimitRetry.delivered` —, the switches they took
 * in all — `app.dailyLimitRetry.switches` —, and the ones among them that took
 * more than one — `app.dailyLimitRetry.multi`; the stream's and the turn's own
 * switches were always `app.dailyLimitRetry.stream` and `.agent`. They are a
 * symptom, not a verdict: what
 * broke is said by the lines that already make the verdict (a stream that
 * ended with an error, an answer that failed under the application), and a
 * retry that was not delivered is not a failure by itself — its client may
 * have gone away while it was under way.
 *
 * Since Qwen2API-j5f (2026-11-28) it knows what the logs of 27.11 showed,
 * and names it instead of listing it as unknown. Of the app: a picture or a
 * video whose generation failed — explained when the worker's log says a
 * navigation's wait ran out from 30 s before the app's line to a second
 * after it (a reload under its limit cutting the generation; the client
 * gets a 503), and said when nothing does; a chat request that failed on
 * every attempt, by what qwen.ai answered, by quota, or by the worker's
 * code; a model with no MODEL_MAP entry; a session that was not saved; an
 * answer that failed on the Anthropic route, said with the others; and
 * requests the app ended because their account was removed meanwhile:
 * each writes a WARN and up to two ERROR lines after it — the chat that
 * could not be made, and whatever its handler writes —, read as that
 * request's echo while each comes within two seconds of the one before,
 * counted under the removal, and no complaint. Requests that continue
 * together in one turn of the event loop — two that waited on one renewal
 * write WARN, WARN, chats/new, chats/new, handler, handler — are told
 * apart by a count of what is due, not by one chain. Of the worker: what
 * became of a forgotten account's browser profile, by outcome, and a
 * profile that could not be removed said so; and a 504 of an egress call
 * by how long the call waited, against the limits the app gives its calls:
 * under five minutes a call that did not return from the page in time
 * (chats/new's own limit is half a minute), from five minutes a picture or
 * video generation that did not finish, from ten minutes completions giving
 * no head. The app's clock carries no zone: its lines are read as UTC, the
 * host's time that both containers take.
 *
 * Since Qwen2API-qic (2026-11-28) a stream is read for a refusal as a whole
 * answer is: the worker says on the line that ends a stream — its `end`, or
 * the error it ended with — when qwen.ai's 2xx carried a refusal in the start
 * of its body, and this tool counts it as `stream.refused.<code>` beside the
 * 200 the head line already said, complains of it, and counts no such stream
 * among the accepted. Seen live once, on 2026-11-24 — a stream the page made
 * as an XMLHttpRequest, answered with the punish envelope under status 200 —
 * and none recorded since the stream is a fetch (Qwen2API-3ue.9).
 *
 * Since Qwen2API-skb (2026-11-28) a WARN that the app dropped what qwen.ai's
 * answer carried in the role of a function is named instead of listed as
 * unknown — `app.functionDeltaDropped`: seen under a long stream of numbers
 * while the model called code_interpreter, once on 27.11 and twice on 28.11.
 * The phase and the name the line says go into no name of a counter, and the
 * verdict does not move. And a session the app could not save is complained
 * of: since the image with Qwen2API-jwh (2026-11-28) an account added again
 * keeps its session from its sign-in, so the line is no longer the price of
 * an account added again — each is a sign-in after a restart. Both lines that
 * say it are counted there, a session's and a token's; and not where the app
 * saves nothing (DATA_SAVE_MODE=none, as its start record says).
 *
 * Since Qwen2API-056 (2026-11-30) a failure the whole retry took with it is
 * not said as failed: its client was told nothing of it. Which retry takes
 * which line is read off the code, by road (TAKES_A_FAILURE) — a retry begun
 * for a 5xx on the head of completions follows the request module's own
 * `发送聊天请求失败`, written the moment before. "N chat request(s) failed"
 * names the lines no retry took; the lines taken are said apart, with how many
 * of their answers reached the client, and counted as
 * `app.wholeAnswerRetry.taken` and `.taken.delivered`. Of those not delivered
 * by the end of the feed the verdict complains — the retry may have failed
 * without a line of its own —, so no refusal is hidden by the subtraction. The
 * lines are counted as every line is — the names of the old counters do not move.
 *
 * Since Qwen2API-27f (2026-12-01) it knows a session qwen.ai refuses whatever
 * sign-ins get, and what the app does about it. Of the app: the rotator's mark —
 * an account out of rotation for half an hour after two sign-ins in a row whose
 * session was refused at once — `app.sessionRefused.cooldowns`, no complaint of
 * its own; and the request's whole retry made for a refused session — the same
 * two lines, with the reason session_refused: a begun line per switch
 * (`app.wholeAnswerRetry.session_refused`, as every reason), and a delivered
 * line that says how many there were, counted apart like the notice's switches
 * (`app.sessionRefusedRetry.delivered`, `.switches`, `.multi`). The complaint of
 * the refused chats/new stays — it is of qwen.ai —, said with how many switches
 * to another account were made and how many requests were delivered by the switch's own answer. Of the worker: a refusal in the body of a 2xx
 * may end with qwen.ai's message in a bracket of its own (` — code unauthorized
 * (message: …)`); the code is read as it was, and the message goes into no
 * name of a counter.
 *
 * Since Qwen2API-zps (2026-12-01) the rule the whole retry reads by (Qwen2API-056)
 * holds on the chats/new road too: a retry made for a chats/new that did not come
 * back out of the page in time — the reason chats_new_timeout — takes the two
 * lines written the moment before it, the worker's refusal of the call and the
 * request module's «Qwen chat creation failed», and neither is named as a refusal
 * while its client was told nothing of it (`app.wholeAnswerRetry.taken`,
 * `.taken.delivered`, the same counters as the other road's). And it knows what
 * became of a switch that had nowhere to start — a pool that a pass-over empties:
 * the three lines the app writes then are its own words, counted
 * (`app.switchNowhere.excluded`, `.tokens`, `.token`) and complained of nowhere —
 * the refusal the switch was asked for is counted and said on its own road. And
 * the line PR #91 brought — the retry the request had but was not made, its client
 * gone while the first attempt was out — is counted
 * (`app.wholeAnswerRetry.clientLeft`, the stream's with a word of its own), not
 * listed as unknown.
 */

// Terminal colors, as the logger writes them on a console.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const WORKER_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (request|egress-stream|egress|resident-open|resident-close|resident-shutdown|token-refresh|resident-wait|page-load|renew|session|silent-renew|signin-step|signin-worker|stopping|forget)\b ?(.*)$/
const APP_LINE = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) \[(ERROR|WARN|INFO|SUCCESS|DEBUG)\] \[([^\]]+)\] ?(.*)$/
// The app's start-up record prints its flags as an object on the lines after
// it, and its data save mode (src/server.js): where nothing is meant to be
// saved, a session that was not saved is no defect (complaints). The app runs on Bun,
// which quotes strings with double quotes; Node, on a developer's machine, with single ones.
const FLAG_LINE = /^ {2}(chatCreationTransport|completionsTransport|dataSaveMode): (["'])([a-z]+)\2,?$/

const CHATS_NEW = '/api/v2/chats/new'
// What the worker's log says of an answer that was a WAF challenge page, and
// of one the page's scripts kept from the call (the worker read it off the
// page's network): signin-worker/server.js, CHALLENGE_NOTE.
const CHALLENGE = ' — WAF challenge page'
const KEPT = ', kept from the call by the page'
const REFUSED_PREFIX = 'app.chatsNewRefused.'
// Why a resident page closes other than on purpose (evicted, shut down, proxy changed).
const PAGE_DEATHS = ['unresponsive', 'page_crashed', 'context_closed', 'keepalive_failed', 'open_failed', 'operation_failed']
const REFUSALS = ['upstream_session_unauthorized', 'upstream_waf_challenge']
// How a refusal in the body of a 2xx that names no code is counted.
const NO_CODE = 'no_code'
const CHAT_REQUEST_FAILED = 'app.chatRequestFailed.'
// Since Qwen2API-056 (2026-11-30): the reason of a begun whole retry that follows a failure line of the app's —
// the only one, as the code writes the lines of each road (src/utils/whole-answer-retry.js#reasonFor,
// src/utils/request.js#sendChatRequest, the handlers of src/controllers/chat.js and src/controllers/anthropic.js):
//
//   upstream_5xx         `发送聊天请求失败` — the request module's line, written before it answers with the
//                        status the retry is made for; the line "chat request(s) failed" is made of.
//   chats_new_timeout    `Qwen chat creation failed: …`, and before it the worker's `chats/new через signin-worker
//                        не прошёл` — said by the verdict under chats/new and under the worker; not taken here.
//   upstream_broke,      none. The three lines "answer(s) failed while the application handled them" is made of
//   network_error        are written only where no retry of that request follows — none is the request's to make,
//                        or the one made failed itself: chat.js asks `wholeAnswerRetry.wants` and lets the failure
//                        out to the retry before its handlers write their own, and its controller's catch comes
//                        after `wholeAnswer.run`; the handlers of anthropic.js have no catch of the main read at
//                        all, and its controller's catch comes after `run` too.
//   daily_limit_notice   the notice's WARN (app.dailyLimitNotice), which is no failure; since Qwen2API-jy9 a begun
//                        line for every switch, and a delivered line with their count.
//
// So a retry of any other reason takes nothing: the nearest failure line before it in the log would be another
// request's, for requests are logged as they interleave.
const TAKES_A_FAILURE = 'upstream_5xx'
// Since Qwen2API-zps (2026-12-01): the same rule on the other road that writes its failure lines before the retry
// (TAKES_A_FAILURE). A retry made for a chats/new that did not come back out of the page in time — the reason
// chats_new_timeout, the one a worker code of the call's own brings (src/utils/whole-answer-retry.js#reasonFor) —
// follows two lines written the moment before it: the worker's refusal of the call, and the request module's
// «Qwen chat creation failed». Taken, neither is named as a refusal: their client was told nothing of it. The
// reason comes from one worker code's own, so the worker line that pairs with a taken refusal is one code's own too.
const TAKES_CHATS_NEW = 'chats_new_timeout'
const CHATS_NEW_TIMEOUT_CODE = 'egress_timeout'
// How long before an app line a navigation's wait that ran out may lie and still be the reload
// that cut the picture or the video the line is about: that long after the worker gave up
// waiting, the app may still be writing its error (a slow reload).
const MEDIA_CUT_BEFORE_MS = 30000
// ...and how long after it: the app writes its lines to the second, the worker to the millisecond.
const MEDIA_CUT_AFTER_MS = 1000
// An egress call the worker answered with a 504, by the limit the app gave the call — the line says
// only how long it waited (src/utils/browser-egress.js, src/controllers/chat.image.video.js): chats/new
// and the JSON calls have half a minute (CHAT_TIMEOUT_MS, JSON_TIMEOUT_MS), a picture or video
// generation five minutes (GENERATION_TIMEOUT_MS), completions ten (COMPLETIONS_TIMEOUT_MS). A slow
// page opening adds to any of them. The values are the app's: tests/egress-log-watch.test.js reads
// them off its source, and fails when one moves.
const GENERATION_LIMIT_MS = 5 * 60 * 1000
const COMPLETIONS_LIMIT_MS = 10 * 60 * 1000
// How long after the last line of the echo of a removed account's request its next line may come: the
// lines of one request are written in one turn of the event loop, and share a second of the app's clock
// except across a boundary.
const REMOVED_ECHO_MS = 2000
// The app's WARN that it ended a request because its account was removed meanwhile
// (src/utils/browser-egress.js#removedRequest); the account stands in the brackets.
const REMOVED_REQUEST = 'The account was removed from the app while its request was out on it; the request ends here ('
// What the app writes of a picture or a video that failed while it handled the request
// (src/controllers/chat.image.video.js): the request for the generation itself failing —
// which the cut of a video always writes, its answer being read whole inside that request —,
// the main flow's line, and the line of the route that asked: the OpenAI endpoints of image
// generation, image edit and video generation, and the image/video chat route. Seen live on
// 27.11: the pair of image generation. The rest is the same family by the code, and by its
// handlers run on 28.11: an edit writes the pair of its endpoint, a video three lines.
const MEDIA_FAILED = [
    '图片/视频请求失败', '图片/视频主流程异常', 'OpenAI 图片生成端点处理失败', 'OpenAI 图片编辑端点处理失败',
    'OpenAI 视频生成端点处理失败', '图片视频资源处理错误'
]

/**
 * An app line's time — local time with no zone — read as UTC, the host's
 * time that both containers take on production. Not Date.parse: of a string
 * without a zone it makes the machine's own, and on a developer's machine
 * the moment moves by hours.
 * @param {string} at - `YYYY-MM-DD HH:MM:SS`, as APP_LINE reads it
 * @returns {number} milliseconds of the epoch
 */
function appTime(at) {
    const [date, time] = at.split(' ')
    const [year, month, day] = date.split('-').map(Number)
    const [hour, minute, second] = time.split(':').map(Number)
    return Date.UTC(year, month - 1, day, hour, minute, second)
}

/** One log line, stripped of terminal colors. */
const plain = line => line.replace(ANSI, '')

/** What a summary starts from. */
const newReport = () => ({
    first: null, last: null, lines: { worker: 0, app: 0, other: 0 },
    counts: new Map(), unknown: new Map(), flags: null, browser: null, pages: { peak: 0, cap: 0 },
    // How long the worker's waits were: for a turn to load a page, and of a navigation for the page's streams.
    waits: { load: 0, loadLongest: 0, stream: 0, streamLongest: 0 },
    // When the worker's waits for a page's streams ran out under an answer, on the worker's clock; and when
    // the app said a picture or a video failed, on its own. The one is matched against the other when the
    // feed is over (judgeMediaFailures). Not printed.
    cutWaits: [], mediaFailures: [],
    // What is due of the echo of the requests the app ended because their account was removed (Qwen2API-u50):
    // how many chats/new lines, how many handler's lines, and when the last line of the run came on the
    // app's clock — or null when no such request is being read (readRemovedEcho). Not printed.
    removedEcho: null,
    // A chat request failed and its message is on the next line (src/utils/request.js): that line is waited for.
    chatRequestMessage: false,
    // Since Qwen2API-056 (2026-11-30): chat requests that failed and no whole retry has taken yet — the names of
    // their counters, the latest line last (TAKES_A_FAILURE); the lines taken, by the counter of the line; and how
    // many retries that took one are not delivered yet. Not printed as they are.
    untaken: [], taken: new Map(),
    // How many retries that took a failure line are not delivered yet — by the reason the retry was begun for:
    // a delivery closes one of its own reason, never another road's (TAKES_A_FAILURE, TAKES_CHATS_NEW).
    takenOpen: { [TAKES_A_FAILURE]: 0, [TAKES_CHATS_NEW]: 0 },
    // Since Qwen2API-zps (2026-12-01): the same of the chats/new road — the worker's refusal lines of the one code a
    // chats_new_timeout retry follows (untakenWorkerChatsNew), and the pairs — the refusal's counter with the worker's
    // line paired with it, or null where the call went without one — that no such retry has taken yet
    // (untakenChatsNew). The worker's lines taken are subtracted from "the worker could not serve" as `taken` is
    // from "chat request(s) failed". And a switch-nowhere run open: the three lines of a switch that had nowhere to
    // start are written one after another (src/utils/account-rotator.js, src/utils/account.js,
    // src/utils/request.js#sendChatRequest), and the run ends at the first line of the app's that is none of them.
    untakenWorkerChatsNew: [], untakenChatsNew: [], takenWorker: new Map(), switchNowhere: false,
    // Since Qwen2API-byl (2026-12-01): the steps of a password sign-in the flow reached, and for each how long it
    // took to get there, in ms. Rendered apart, as a median and a longest. Not printed as they are.
    signinSteps: new Map()
})

function bump(report, name, by = 1) {
    report.counts.set(name, (report.counts.get(name) || 0) + by)
}

function note(report, at) {
    if (!report.first || at < report.first) report.first = at
    if (!report.last || at > report.last) report.last = at
}

/**
 * What a line's note makes of a 200: the name of a WAF challenge page, or
 * nothing for an ordinary answer.
 * @param {string} [said] - What the worker wrote after the status
 * @returns {string|null}
 */
const challengeName = said => {
    if (!said || !said.startsWith(CHALLENGE)) return null
    return said.slice(CHALLENGE.length).startsWith(KEPT) ? 'challenge.kept' : 'challenge'
}

/**
 * A refusal qwen.ai put in the body of a 2xx — of a whole answer, or of a
 * stream, said on the line that ends it (Qwen2API-qic) —, as the worker's
 * line says of it (Qwen2API-0c6): by its code ("code …"), or, one that
 * names none, by being one ("refused, no code"). Null when the line says
 * neither. Such an answer carries one note and no more — no headers, no
 * body —, so the code is the whole rest of the note, whatever is in it.
 * Since Qwen2API-27f the note may end with qwen.ai's message in a bracket
 * of its own, " (message: …)": the code is what stands before it, and the
 * message goes into no name of a counter.
 * @param {string} [said] - What the worker wrote after " — "
 * @returns {{code: string}|null}
 */
function bodyRefusal(said) {
    if (!said) return null
    // The bracket of the message, at the end of the note; a code that ends in a bracket of its own is not one.
    const parts = /^(.*?)\s*\(message: .*\)$/.exec(said)
    const note = parts ? parts[1] : said
    if (note.startsWith('code ')) return { code: note.slice(5).trim().slice(0, 80) }
    return note === 'refused, no code' ? { code: NO_CODE } : null
}

/**
 * Of the app's lines that say a picture or a video failed, which are what a
 * navigation's wait that ran out cut — the worker's `resident-wait N still
 * running`, from MEDIA_CUT_BEFORE_MS before the app's line to
 * MEDIA_CUT_AFTER_MS after it — and which are failures of their own, said so.
 * Judged when the feed is over, by time and never by the order of the feed:
 * the two logs may come in either order, or interleaved.
 * @param {object} report
 */
function judgeMediaFailures(report) {
    for (const time of report.mediaFailures) {
        const cut = report.cutWaits.some(wait => time - MEDIA_CUT_BEFORE_MS <= wait && wait <= time + MEDIA_CUT_AFTER_MS)
        bump(report, cut ? 'app.mediaCutByReload' : 'app.mediaFailed')
    }
    report.mediaFailures = []
}

/**
 * A chat request that failed on every attempt, by what failed (src/utils/request.js): counted — and, since
 * Qwen2API-056, kept as one no whole retry has taken yet, the latest line last: the nearest before a retry
 * that takes a failure (TAKES_A_FAILURE) is its own.
 * @param {object} report
 * @param {string} kind - What failed: the status, "quota", "worker.<code>" or "other"
 */
function failedChatRequest(report, kind) {
    const name = CHAT_REQUEST_FAILED + kind
    bump(report, name)
    // Kept as not taken yet only where a whole retry can take it (TAKES_A_FAILURE): the line a 5xx on the head of
    // completions makes the request module write is the bare one — its kind, the status, or "other" where its
    // message has another shape. The quota's and the worker's forms carry no status of qwen.ai's, and no retry follows them.
    if (kind !== 'quota' && !kind.startsWith('worker.')) report.untaken.push(name)
}

/**
 * The kind of a failed chat request whose message came on the line after
 * (src/utils/request.js): qwen.ai's status when it is axios's "Request
 * failed with status code N" — as the console prints it, or under the quotes
 * the file log puts round a string —; else "other".
 * @param {object} report
 * @param {string|null} said - The line after, or null when the feed ended on the bare line
 */
function saidChatRequestFailure(report, said) {
    const found = said && /^"?Request failed with status code (\d{3})"?$/.exec(said)
    failedChatRequest(report, found ? found[1] : 'other')
}

/**
 * The echo of the requests the app ended because their account was removed
 * meanwhile (Qwen2API-u50). Each request writes a WARN, then up to two
 * ERROR lines: the chat that could not be made, and whatever its handler
 * writes. Requests of one account that waited on one renewal continue in one
 * turn of the event loop, and write WARN, WARN, chats/new, chats/new,
 * handler, handler: so what is due is counted, not followed as one chain.
 * The WARN adds one to the chats/new lines due. An ERROR line of that shape,
 * while one is due, is counted under the removal and makes a handler's line
 * due; any ERROR line of the app's while one of those is due is counted the
 * same way. With nothing due the run takes no line; the next line of it
 * must come within REMOVED_ECHO_MS of the last. Any other line of the app's
 * closes it. A line of neither side's log, or the worker's, does not: in one
 * feed of both, a line of the app's stdout may land between its lines on stderr.
 * @param {object} report
 * @param {string} level - The line's level
 * @param {string} message - The line's message, its emoji off
 * @param {string} at - The line's time on the app's clock
 * @param {boolean} opens - Whether the line is the WARN that ends a request
 * @returns {boolean} Whether the line was read as the echo's, and nothing more is to be read of it
 */
function readRemovedEcho(report, level, message, at, opens) {
    const time = report.removedEcho || opens ? appTime(at) : null
    if (report.removedEcho && (time - report.removedEcho.at > REMOVED_ECHO_MS || (level !== 'ERROR' && !opens))) {
        // Too late, or no line of the echo: the run is over, whatever this line is.
        report.removedEcho = null
    }
    if (opens) {
        // One request more of the removed account: its chats/new line is due.
        const due = report.removedEcho || { chatsNew: 0, handler: 0 }
        report.removedEcho = { chatsNew: due.chatsNew + 1, handler: due.handler, at: time }
        return false
    }
    const run = report.removedEcho
    if (!run) return false
    if (run.chatsNew > 0 && message.startsWith('Qwen chat creation failed: category=upstream_transport_error')) {
        // Only that category: the error a removed account's request throws is the transport one, status 503.
        bump(report, 'app.removedAccount.chatsNew')
        run.chatsNew--
        run.handler++
    } else if (run.handler > 0) {
        // The handler's line, whatever the route wrote — `聊天处理错误`, `Anthropic Messages 处理错误`,
        // a media endpoint's, an Agent round's —: the request is over.
        bump(report, 'app.removedAccount.answerFailed')
        run.handler--
    } else {
        // An ERROR that fits neither is not the echo: the line is another's, and reads as it always did.
        report.removedEcho = null
        return false
    }
    // With nothing due any more, the run takes no line: the next of the echo's shape is another's.
    run.at = time
    return true
}

// Since Qwen2API-byl (2026-12-01) the line of a failure on the road to qwen.ai ends with what it was: ` — …`,
// comma-separated — the proxy the page is behind by its letter (`proxy C`: the letter `v2-acc.sh state` prints
// for it; `direct`; `proxy ?` when the application said nothing), the browser's word of a request that did not
// get through (`net::ERR_… host/path`, said of the call's own, or of the page's as `page: …`), and otherwise the
// first line of the error's message. The tail of a failed stream's line keeps what it said before — a refusal's
// code —, and has the road's part after it, a dash of its own.
const ROAD_START = / — (?=(?:proxy [A-Z?]|direct)(?:,|$))/
const ROAD_ONLY = /^(?:proxy [A-Z?]|direct)(?:,|$)/
const ROAD_PROXY = /(?:^|, )((?:proxy [A-Z?])|direct)(?=,|$)/
// The browser's word of a request that did not get through — not net::ERR_ABORTED: that one is an aborted request,
// taken by a navigation, by a script of the page or by the call's own timer when qwen.ai fell silent — a word of
// the page's, not of the road (signin-worker/lib/net-failures.js).
const ROAD_NET = /\bnet::(ERR_(?!ABORTED\b)[A-Z0-9_]+)/g
// The worker's codes of a call that did not get through the page, or of a browser that would not run, are
// `egress_failed`, `egress_timeout` and `browser_error` (signin-worker/lib/worker-errors.js). Of them, a line is a
// failure on the road when the page itself reported a network error (`egress_failed`: the call's request failed in
// the browser) or when the browser's word is on the line. `egress_timeout` and `browser_error` alone are none:
// silence past a timer, a wedged renderer, a WAF page answering the auth form with 403 — whatever proxy they
// name. Nor is a refusal of qwen.ai's, bad credentials, a page's own script.
const onRoad = (code, road) => code === 'egress_failed' || saidNet(road)

/**
 * The tail of a line of failure, and its part about the road since Qwen2API-byl.
 * @param {string} [tail] - What the line says after its first ` — `
 * @returns {[?string, ?string]} what was said before the road's part, and the road's part; either may be null
 */
const splitRoad = tail => {
    if (!tail) return [null, null]
    // The road's part alone — a failed stream's line that says nothing of a refusal before it.
    if (ROAD_ONLY.test(tail)) return [null, tail]
    const at = tail.search(ROAD_START)
    return at < 0 ? [tail, null] : [tail.slice(0, at) || null, tail.slice(at + 3)]
}

/** Whether the browser's word is on what a line says: a net::ERR_… code that is not ERR_ABORTED. (A pattern of its own, without the flag that counts.) */
const ROAD_NET_AT = /\bnet::ERR_(?!ABORTED\b)[A-Z0-9_]+/
const saidNet = road => Boolean(road) && ROAD_NET_AT.test(road)

/**
 * Count what a line of failure on the road says (Qwen2API-byl): the proxy — under `transport.proxy.`, by its
 * letter, `direct` and `?` being names of their own —, the browser's word of it under `transport.net.`, by its
 * code, and the line itself under `transport.line.`, by where it was said. Only of a failure on the road: a line
 * that names a proxy and is none (a refused sign-in, a script of the page) counts for nothing here.
 * @param {string} road - What the line says after its last dash
 * @param {string} where - `request`, `stream`, `page`, `tokenRefresh` or `silentRenew`
 * @param {boolean} isRoad - Whether the line is a failure on the road
 */
function readTransport(report, road, where, isRoad) {
    if (!road || !isRoad) return
    const proxy = ROAD_PROXY.exec(road)
    if (proxy) {
        const name = proxy[1]
        bump(report, `transport.proxy.${name === 'direct' ? 'direct' : name === 'proxy ?' ? '?' : name.slice('proxy '.length)}`)
    }
    for (const found of road.matchAll(ROAD_NET)) bump(report, `transport.net.${found[1]}`)
    bump(report, `transport.line.${where}`)
}

function readWorkerLine(report, event, detail, at) {
    report.lines.worker++
    let found
    switch (event) {
        case 'egress': {
            if ((found = /^(\S+) -> (\d{3}) \((\d+)\/(\d+) pages\)( — (.+))?$/.exec(detail))) {
                const name = found[1] === CHATS_NEW ? 'chatsNew' : found[1]
                const challenge = challengeName(found[5])
                const refusal = challenge ? null : bodyRefusal(found[6])
                // A refusal in the body of a 2xx is counted as the refusal it is, and not as a 200 (Qwen2API-0c6).
                if (challenge) bump(report, `egress.${name}.${challenge}`)
                else if (refusal && found[2][0] === '2') bump(report, `egress.${name}.refused.${refusal.code}`)
                else bump(report, `egress.${name}.${found[2]}`)
                report.pages.peak = Math.max(report.pages.peak, Number(found[3]))
                report.pages.cap = Number(found[4])
            } else bump(report, 'unparsed.worker')
            return
        }
        case 'egress-stream':
            if ((found = /^(\S+) -> (\d{3}) \(/.exec(detail))) bump(report, `stream.head.${found[2]}`)
            else if ((found = /^(\S+) end \(\d+ ms\)( — (.+))?$/.exec(detail))) {
                // What the line says after its time: a challenge page, or — since Qwen2API-qic — a refusal
                // qwen.ai put in the body of the 2xx. A challenge page is HTML and never a refusal; an end
                // that says neither is a stream that ended.
                const challenge = challengeName(found[2])
                const refusal = challenge ? null : bodyRefusal(found[3])
                if (challenge) bump(report, `stream.${challenge}`)
                else if (refusal) bump(report, `stream.refused.${refusal.code}`)
                else bump(report, 'stream.ended')
            } else if (/^(\S+) cancelled \(/.test(detail)) bump(report, 'stream.cancelled')
            // The line's time is read as the worker writes it, `(N ms)`, and not as anything in brackets up to the
            // last bracket on the line: a refusal's code may end with a bracket of its own, or carry the words of a note.
            else if ((found = /^(\S+) ([a-z_]+) \(\d+ ms\)( — (.+))?$/.exec(detail))) {
                bump(report, `stream.failed.${found[2]}`)
                // A stream that ended with an error is said the same of a 2xx answer that began as a refusal
                // (Qwen2API-qic): counted beside its error, not instead of it. Since Qwen2API-byl the line ends
                // with what the failure was, after the refusal's part (splitRoad).
                const [refused, road] = splitRoad(found[4])
                const refusal = bodyRefusal(refused)
                if (refusal) bump(report, `stream.refused.${refusal.code}`)
                readTransport(report, road, 'stream', onRoad(found[2], road))
            } else bump(report, 'unparsed.worker')
            return
        case 'request': {
            // The app's calls are POSTs to a route; anything else that reached the
            // worker is listed under "other". The line ends with how long the call took, and since Qwen2API-byl a
            // failure's with what the failure was.
            if ((found = /^(\w+) (\S+) -> (\d{3}) (\d+)ms(?: — (.+))?$/.exec(detail)) || (found = /^(\w+) (\S+) -> (\d{3}) /.exec(detail))) {
                const route = found[1] === 'POST' && /^\/\w+$/.test(found[2]) ? found[2].slice(1) : 'other'
                bump(report, `workerHttp.${route}.${found[3]}`)
                // Since Qwen2API-byl a failure's line ends with what the failure was: its code first, then the road (readTransport).
                readTransport(report, found[5], 'request', onRoad(found[5]?.split(',')[0], found[5]))
                // An egress call the worker gave up on, by how long it waited (Qwen2API-jk9, Qwen2API-2ba): the
                // line does not say which call it was, the time it took does — against the limits the app gives
                // its calls (GENERATION_LIMIT_MS, COMPLETIONS_LIMIT_MS). A line without one is counted as it is.
                if (route === 'egress' && found[3] === '504' && found[4]) {
                    const waited = Number(found[4])
                    bump(report, `workerHttp.egress.504.${
                        waited >= COMPLETIONS_LIMIT_MS ? 'noHead' : waited >= GENERATION_LIMIT_MS ? 'generation' : 'noAnswer'}`)
                }
            } else bump(report, 'unparsed.worker')
            return
        }
        case 'resident-open':
            if ((found = /^ok \((\d+)\/(\d+) pages, front-end (\S+)\)$/.exec(detail))) {
                bump(report, 'pages.opened')
                // What front end the page runs, as the address of its scripts shows it.
                bump(report, `pages.frontEnd.${found[3]}`)
                report.pages.peak = Math.max(report.pages.peak, Number(found[1]))
                report.pages.cap = Number(found[2])
            } else bump(report, 'unparsed.worker')
            return
        case 'resident-close':
            if ((found = /^([a-z_]+) \((\d+) pages\)( — (.+))?$/.exec(detail))) {
                bump(report, `pages.closed.${found[1]}`)
                // A page that did not open, or whose navigation failed, says since Qwen2API-byl what the failure was: on the road
                // when the browser's word is in it.
                readTransport(report, found[4], 'page', saidNet(found[4]))
            } else bump(report, 'unparsed.worker')
            return
        case 'token-refresh': {
            // The page's token, renewed in place (Qwen2API-xun). Of a failure, why — by what the line says before the time it took;
            // since Qwen2API-byl, of what it was after it (readTransport). A token renewed says behind which proxy since then.
            if ((found = /^ok \(.+?(?:, after a wait of \d+ ms)?\)(?: — proxy ([A-Z]))?$/.exec(detail))) {
                bump(report, 'tokenRefresh.ok')
                if (found[1]) bump(report, `tokenRefresh.ok.proxy.${found[1]}`)
            } else if ((found = /^failed \((.+?), \d+ ms(?:, after a wait of \d+ ms)?\)(?: — (.+))?$/.exec(detail))) {
                bump(report, `tokenRefresh.failed.${/^(refused|network_error|timeout|aborted|page_error)/.exec(found[1])?.[1] || 'no answer'}`)
                // On the road when the page reported a network error, or the browser's word is on the line; a refusal
                // of qwen.ai's is not, nor is a timeout by itself.
                readTransport(report, found[2], 'tokenRefresh', found[1].startsWith('network_error') || saidNet(found[2]))
            } else bump(report, 'unparsed.worker')
            return
        }
        case 'resident-wait': {
            // A navigation waited for the streams on its page (Qwen2API-nch): until they ended, or until its limit.
            if ((found = /^(ended|(\d+) still running) \(waited (\d+) ms for the page's streams\)$/.exec(detail))) {
                bump(report, found[1] === 'ended' ? 'pageWait.ended' : 'pageWait.timedOut')
                report.waits.stream++
                report.waits.streamLongest = Math.max(report.waits.streamLongest, Number(found[3]))
                // The answer the wait ran out under may be a picture or a video the app says failed: the
                // worker's time of it is kept for the app's lines (judgeMediaFailures).
                if (found[1] !== 'ended') report.cutWaits.push(Date.parse(at))
            } else bump(report, 'unparsed.worker')
            return
        }
        case 'page-load': {
            // A page load waited for the worker's turn (Qwen2API-nch, Qwen2API-ops). A
            // line longer than its limit is packed closer, and the line says so.
            if ((found = /^waited \((\d+) ms(, a long line packed)?\)$/.exec(detail))) {
                bump(report, 'pageLoad.waits')
                if (found[2]) bump(report, 'pageLoad.packed')
                report.waits.load++
                report.waits.loadLongest = Math.max(report.waits.loadLongest, Number(found[1]))
            } else bump(report, 'unparsed.worker')
            return
        }
        case 'resident-shutdown':
            bump(report, 'pages.shutdown')
            return
        case 'renew':
            if (/^ok \(forced\)/.test(detail)) bump(report, 'renew.forced')
            else if (/^ok \(/.test(detail)) bump(report, 'renew.live')
            // The session turned live while the renewal waited for the account's page: nothing was loaded for it.
            else if (/^no reload \(/.test(detail)) bump(report, 'renew.answered')
            else bump(report, 'unparsed.worker')
            return
        case 'session':
            if ((found = /^(acquired|queued|cached|joined)\b/.exec(detail))) bump(report, `signin.${found[1]}`)
            else bump(report, 'unparsed.worker')
            return
        case 'silent-renew':
            if ((found = /^failed \((\w+)\)(?: — (.+))?$/.exec(detail))) {
                bump(report, `silentRenew.failed.${found[1]}`)
                readTransport(report, found[2], 'silentRenew', saidNet(found[2]))
            } else if (/^ok/.test(detail)) bump(report, 'silentRenew.ok')
            else bump(report, 'unparsed.worker')
            return
        case 'signin-step': {
            // A step of a password sign-in as the flow reached it (Qwen2API-byl), and how long it took to get there:
            // the sign-ins of 2026-12-01 took 2,7 s longer than the day's before them, and no line said which step had grown.
            if ((found = /^([^\d(]+?) \((\d+) ms\)(?: — proxy ([A-Z]))?$/.exec(detail))) {
                // `/auth loaded` is authLoaded, `token read` is tokenRead: a name of a counter, each step its own.
                const step = found[1].split(/[^a-z]+/i).filter(Boolean)
                    .map((word, at) => (at ? word[0].toUpperCase() + word.slice(1) : word)).join('')
                bump(report, `signinStep.${step}`)
                if (found[3]) bump(report, `signinStep.${step}.proxy.${found[3]}`)
                report.signinSteps.set(step, [...(report.signinSteps.get(step) || []), Number(found[2])])
            } else bump(report, 'unparsed.worker')
            return
        }
        case 'signin-worker':
            if ((found = /\(browser: (.+)\)$/.exec(detail))) {
                bump(report, 'worker.started')
                report.browser = found[1]
            }
            return
        case 'forget': {
            // What became of a removed account's session, page and browser profile (Qwen2API-2l0, Qwen2API-t8s):
            // the answer of /forget, by the profile's outcome; what came of a deletion put off to after a pause,
            // said when the pause is over; what the worker's start made of the marks that outlived it. A profile
            // that could not be removed is two lines — why, a code of the file system's, and the outcome —: the
            // first is counted by itself, the code goes into no name.
            if ((found = /^(?:session|no session), (?:page|no page), profile (deleted|left|deferred|kept|absent)(, a (?:login|renewal) still running)? \(\d+ sessions\)$/.exec(detail))) {
                bump(report, `forget.${found[1]}`)
                // A sign-in or a renewal of the account outlived /forget's patience: it may leave a session behind.
                if (found[2]) bump(report, 'forget.pending')
            } else if ((found = /^profile not removed (after the pause )?\(\w+\)$/.exec(detail))) {
                bump(report, found[1] ? 'forget.afterThePause.notRemoved' : 'forget.notRemoved')
            } else if ((found = /^profile (deleted|left) after the pause \(\d+ sessions\)$/.exec(detail))) {
                bump(report, `forget.afterThePause.${found[1]}`)
            } else if (detail === 'a mark that names no profile of its own was left alone') {
                bump(report, 'forget.mark.leftAlone')
            } else if (detail === 'a mark could not be read: its profile stays as it is') {
                bump(report, 'forget.mark.unreadable')
            } else bump(report, 'unparsed.worker')
            return
        }
        default:
            bump(report, 'worker.stopping')
    }
}

function readAppLine(report, level, message, at) {
    report.lines.app++
    // The logger puts its emoji in front of the message, and no message starts
    // with something that is not a letter, a digit or a quote.
    const first = /^\S+/.exec(message)?.[0]
    if (first && !/[\p{L}\p{N}"'`]/u.test(first)) message = message.slice(first.length).trimStart()
    let found
    // A switch-nowhere run is one line wide: the next line of the app's that is none of its three closes it
    // (the run's lines are written one after another, one turn of the event loop — a line of the worker's
    // between them, in one feed of both, leaves it as it was).
    const nowhereOpen = report.switchNowhere
    report.switchNowhere = false
    // The echo of the requests the app ended because their account was removed meanwhile (Qwen2API-u50):
    // read before the line is sorted, for the echo is not read as what it looks like — not a refusal of
    // chats/new, not an answer that failed, not a picture that failed, not an error nobody knows.
    if (readRemovedEcho(report, level, message, at, message.startsWith(REMOVED_REQUEST) && message.endsWith(')'))) return
    if ((found = /^Qwen chat creation failed: category=([a-z0-9_]+)/.exec(message))) {
        bump(report, `app.chatsNewRefused.${found[1]}`)
        // Since Qwen2API-zps: a refusal a chats_new_timeout retry can take (TAKES_CHATS_NEW) — the one the worker's
        // line of the code the retry reads (CHATS_NEW_TIMEOUT_CODE) came before, paired with it. A refused session
        // throws before the worker's line, a call on the direct road writes none, and another code's line no retry
        // of this reason follows: none of the three is kept as takeable — a pair taken that no retry of the road
        // could have begun would hide a refusal a client read (src/utils/request.js, src/utils/browser-egress.js).
        const worker = REFUSALS.includes(found[1]) ? undefined : report.untakenWorkerChatsNew.pop()
        if (worker) report.untakenChatsNew.push({ refused: `app.chatsNewRefused.${found[1]}`, worker })
    } else if (message.includes('chats/new через signin-worker не прошёл')) {
        const name = `app.workerRefused.chatsNew.${(/\(([a-z_]+)\)/.exec(message) || [null, 'unreachable'])[1]}`
        bump(report, name)
        // Since Qwen2API-zps: the one code a chats_new_timeout retry follows (CHATS_NEW_TIMEOUT_CODE) — kept as
        // one no such retry has taken yet, to pair with the «Qwen chat creation failed» line after it.
        if (name.endsWith(`.${CHATS_NEW_TIMEOUT_CODE}`)) report.untakenWorkerChatsNew.push(name)
    } else if (message === '发送聊天请求失败' || message.startsWith('发送聊天请求失败: ')) {
        // Every attempt of a chat request failed (src/utils/request.js): its client got an error. Counted altogether,
        // and by what failed. The forms with a colon say it on the line; of the bare one it is the message, which
        // the logger prints on the line after it (saidChatRequestFailure).
        bump(report, 'app.chatRequestFailed')
        if (message.includes('completions через signin-worker не прошёл')) {
            const code = (/\(([a-z_]+)\)/.exec(message) || [null, 'unreachable'])[1]
            // The worker could not carry the completions call: counted as the refusal of the worker it always was...
            bump(report, `app.workerRefused.completions.${code}`)
            // ...and as the chat request that failed with it.
            failedChatRequest(report, `worker.${code}`)
        } else if (message === '发送聊天请求失败: 账户额度已耗尽') {
            failedChatRequest(report, 'quota')
        } else if (message === '发送聊天请求失败') {
            report.chatRequestMessage = true
        } else {
            failedChatRequest(report, 'other')
        }
    } else if (message.includes('completions через signin-worker не прошёл')) {
        bump(report, `app.workerRefused.completions.${(/\(([a-z_]+)\)/.exec(message) || [null, 'unreachable'])[1]}`)
    } else if (message.includes('v2 会话已续期')) {
        bump(report, 'app.recovered')
    } else if (message.includes('v2 会话续期失败')) {
        bump(report, `app.recoveryFailed.${(/\): ([A-Za-z_]+)/.exec(message) || [null, 'error'])[1]}`)
    } else if (message.includes('v2 会话失效')) {
        bump(report, 'app.sessionDropped')
    } else if (message.startsWith('v2 会话持久化失败 (') || message.startsWith('v2 会话 токен принят в памяти, но не сохранён (')) {
        // A session was not saved to storage (src/utils/v2-session-persistence.js) — the session of a sign-in or of a recovery,
        // or the token the account's record was to follow —: it costs a sign-in after a restart, not this request, and since the
        // image with Qwen2API-jwh it is a defect, complained of when the feed is over (complaints). The account on the line goes nowhere.
        bump(report, 'app.sessionNotSaved')
    } else if (message.includes('v2 полный вход отложен')) {
        bump(report, 'app.reloginDeferred')
    } else if (message.includes('v2 полный вход невозможен')) {
        bump(report, 'app.reloginImpossible')
    } else if (message.startsWith(REMOVED_REQUEST) && message.endsWith(')')) {
        // The app ended a request because its account was removed meanwhile (src/utils/browser-egress.js): what is
        // asked of a removed account, said once a request. Its own error lines follow, and are read as its echo
        // (readRemovedEcho): this line opens the run, or adds a request to the one that is open.
        bump(report, 'app.removedAccount')
    } else if (message === '聊天处理错误') {
        // An answer failed while the app was handling it (src/controllers/chat.js): one it had
        // begun to hand to its client ends in an error frame. The error is on the lines after.
        bump(report, 'app.chatFailed')
    } else if (message === '非流式聊天处理错误') {
        // The same of an answer without a stream: the client gets a 502.
        bump(report, 'app.wholeAnswerFailed')
    } else if (message === 'Anthropic Messages 处理错误') {
        // The same on the Anthropic route (src/controllers/anthropic.js), with a stream and without.
        bump(report, 'app.anthropicFailed')
    } else if (MEDIA_FAILED.includes(message)) {
        // A picture or a video failed while the app handled its request: one line or several of one request
        // (MEDIA_FAILED), each judged for itself. They are what a page reload that cut the generation under its
        // limit leaves (the client gets a 503) where the worker says a navigation's wait ran out right there;
        // elsewhere they are failures of their own. Which is which is judged when the feed is over
        // (judgeMediaFailures).
        report.mediaFailures.push(appTime(at))
    } else if ((found = /^(非流式|流式)整体重试 \(原因: ([a-z_0-9]+)(?:, .*)?\)$/.exec(message))) {
        // Since Qwen2API-jk9 (2026-11-27): a request whose first attempt died before a byte of its answer
        // reached the client is made once more, whole (src/utils/whole-answer-retry.js) — without a stream,
        // and since Qwen2API-6qx (2026-11-29) with one while nothing of it was written, said with the stream's
        // own word. Counted altogether, and by why: upstream_broke, network_error, upstream_5xx,
        // chats_new_timeout. What the reason carries after its comma — the relay's code, the status — stays
        // in the line. A stream's begun retries are counted on their own as well.
        // The daily-limit notice's switches (Qwen2API-0mj, Qwen2API-jy9) are a begun line each, by their
        // reason (daily_limit_notice); so since Qwen2API-27f are the switches for a session qwen.ai refused
        // (session_refused): one begun line per switch, under the same two words of the retry.
        bump(report, 'app.wholeAnswerRetry')
        bump(report, `app.wholeAnswerRetry.${found[2]}`)
        if (found[1] === '流式') bump(report, 'app.wholeAnswerRetry.stream')
        // Since Qwen2API-056 (2026-11-30): does the retry take a failure line with it? On the one road where
        // the code writes one before it (TAKES_A_FAILURE) — the nearest of the request module's, its own.
        if (found[2] === TAKES_A_FAILURE && report.untaken.length) {
            const line = report.untaken.pop()
            bump(report, 'app.wholeAnswerRetry.taken')
            report.taken.set(line, (report.taken.get(line) || 0) + 1)
            report.takenOpen[TAKES_A_FAILURE]++
        }
        // Since Qwen2API-zps (2026-12-01): the same on the chats/new road (TAKES_CHATS_NEW) — the nearest pair
        // not taken yet is its own, the worker's line with it. Both are no longer named as refusals; the counters
        // are the other road's own (app.wholeAnswerRetry.taken, .taken.delivered).
        if (found[2] === TAKES_CHATS_NEW && report.untakenChatsNew.length) {
            const pair = report.untakenChatsNew.pop()
            bump(report, 'app.wholeAnswerRetry.taken')
            report.taken.set(pair.refused, (report.taken.get(pair.refused) || 0) + 1)
            report.takenWorker.set(pair.worker, (report.takenWorker.get(pair.worker) || 0) + 1)
            report.takenOpen[TAKES_CHATS_NEW]++
        }
    } else if ((found = /^(非流式|流式)整体重试成功 \(原因: daily_limit_notice, (\d+) switch(?:es)?\)$/.exec(message))) {
        // ...and the answer reached the client, after as many switches for the daily-limit notice as the line
        // says (Qwen2API-jy9, 2026-11-30; src/utils/whole-answer-retry.js): the request was asked again while
        // another account was left for the model. Counted with the notice's other switches, by road
        // (app.dailyLimitRetry.*): the requests of this road that were delivered after the notice, the
        // switches they took in all, and the ones among them that needed more than one — which is what one
        // switch did not mend.
        bump(report, 'app.wholeAnswerRetry.delivered')
        bump(report, 'app.dailyLimitRetry.delivered')
        bump(report, 'app.dailyLimitRetry.switches', Number(found[2]))
        if (Number(found[2]) > 1) bump(report, 'app.dailyLimitRetry.multi')
        if (found[1] === '流式') bump(report, 'app.wholeAnswerRetry.stream.delivered')
    } else if ((found = /^(非流式|流式)整体重试成功 \(原因: session_refused, (\d+) switch(?:es)?\)$/.exec(message))) {
        // ...and the answer reached the client, after as many switches for a session qwen.ai refused as the line
        // says (Qwen2API-27f, 2026-12-01; src/utils/whole-answer-retry.js): the request was asked again while the
        // account that refused was passed over. Counted apart, like the notice's switches (app.sessionRefusedRetry.*):
        // the requests of this road that were delivered after a refused session, the switches they took in all, and
        // the ones among them that needed more than one — which is what one switch did not mend.
        bump(report, 'app.wholeAnswerRetry.delivered')
        bump(report, 'app.sessionRefusedRetry.delivered')
        bump(report, 'app.sessionRefusedRetry.switches', Number(found[2]))
        if (Number(found[2]) > 1) bump(report, 'app.sessionRefusedRetry.multi')
        if (found[1] === '流式') bump(report, 'app.wholeAnswerRetry.stream.delivered')
    } else if ((found = /^(非流式|流式)整体重试成功 \(原因: ([a-z_0-9]+)(?:, .*)?\)$/.exec(message))) {
        // ...and the retried answer reached the client.
        bump(report, 'app.wholeAnswerRetry.delivered')
        if (found[1] === '流式') bump(report, 'app.wholeAnswerRetry.stream.delivered')
        // Of the retries that took a failure, the earliest one still open is delivered. The delivered line carries
        // the reason of the request's last attempt (utils/whole-answer-retry.js, `run`): upstream_5xx where the
        // retried answer came, or — where that answer was the daily-limit notice and the request was switched for it —
        // daily_limit_notice. A taken retry that ended in such a switch is not closed here, and reads as not delivered:
        // the safer side, for a delivery read too many would hide what became of the request. Since Qwen2API-zps the
        // chats/new road's reason closes its own too.
        if ((found[2] === TAKES_A_FAILURE || found[2] === TAKES_CHATS_NEW) && report.takenOpen[found[2]] > 0) {
            report.takenOpen[found[2]]--
            bump(report, 'app.wholeAnswerRetry.taken.delivered')
        }
    } else if ((found = /^(非流式|流式)整体重试不需要 \(原因: client_left\)$/.exec(message))) {
        // The retry the request had was not made: its client went away while the first attempt was out
        // (src/utils/whole-answer-retry.js, CLIENT_LEFT; Qwen2API-zps, 2026-12-01 — the line PR #91 brought,
        // which this tool did not know). No retry begun, so none counted: its own count, the stream's with a
        // word of its own. The failure line the request module wrote before stays said — nothing reached a
        // client that had left, and no complaint of this line's own.
        bump(report, 'app.wholeAnswerRetry.clientLeft')
        if (found[1] === '流式') bump(report, 'app.wholeAnswerRetry.stream.clientLeft')
    } else if (message.startsWith('聊天请求传输错误')) {
        // A call the app makes once more, nothing having reached its client yet (src/utils/request.js).
        bump(report, 'app.retried')
    } else if (message.includes('服务器启动成功') || message.includes('v2 会话恢复完成')) {
        bump(report, 'app.started')
    } else if (/^Model "[^"]*" has no MODEL_MAP entry, using "[^"]*" \(/.test(message)) {
        // A client asked for a model the app does not know, and is answered with the map's stand-in for it
        // (src/utils/model-map.js). One counter for all of them: the names are the clients' to send, and
        // a listing does not grow by them.
        bump(report, 'app.modelMapFallback')
    } else if (message.startsWith('signin-worker 已忘掉账户 ') && message.endsWith('，浏览器配置稍后删除）')) {
        // The app had the worker forget a removed account, and its browser profile goes after a pause
        // (Qwen2API-t8s; src/utils/account.js): the worker's own `forget` lines say what came of it.
        bump(report, 'app.forgetProfileDeferred')
    } else if (message.startsWith('Dropped upstream role:function delta with phase "')) {
        // The app dropped what qwen.ai's answer carried in the role of a function (src/utils/chat-helpers.js): an
        // injection of the platform's, never the model's answer. Seen live on 27.11 and on 28.11, under a long
        // stream of numbers while the model called code_interpreter. The line says the phase and the name — a
        // client's tool to name, or "unknown" —: one counter for all of them, as of a model with no MODEL_MAP entry.
        bump(report, 'app.functionDeltaDropped')
    } else if (message.includes('(daily_limit_notice)：账户')) {
        // qwen answered a request with the daily-limit notice of a model (Qwen2API-0mj; src/utils/upstream-error.js
        // #noteDailyLimitNotice): the pair "account + model" went out of rotation for an hour. Counted, and no
        // complaint of this line's own — the limit is qwen's, and the request was asked again on another account
        // where it could be. The account on the line goes nowhere. The 429 a client gets where it could not be
        // is still counted, and said, as a failed answer by the line of the handler that answered it — as the
        // old quota frame's 429 is. The retry of a whole answer or of a stream for the notice is counted with
        // the others, by its reason (daily_limit_notice); the two lines below are the switches the Anthropic
        // stream and the agent runtime make inside a turn, where the request is not made from its start.
        bump(report, 'app.dailyLimitNotice')
    } else if (message.startsWith('Anthropic 流式日限额静默重试成功 (daily_limit_retry_ok)')) {
        bump(report, 'app.dailyLimitRetry.stream.delivered')
    } else if (message.startsWith('Anthropic 流式日限额静默重试 (daily_limit_retry)')) {
        bump(report, 'app.dailyLimitRetry.stream')
    } else if (/\(daily_limit_retry\); retrying with a different healthy account$/.test(message)) {
        bump(report, 'app.dailyLimitRetry.agent')
    } else if (message.includes(' 的额度在所有可用账户上已用尽，最早 ')) {
        // Every account with a valid token is out of the request's model (Qwen2API-0mj; src/utils/request.js
        // #sendChatRequest): the client got a 429 with the wait of the soonest mark. Counted, and no complaint
        // of this line's own — the limit is qwen's. The account goes nowhere: there is none on the line.
        bump(report, 'app.dailyLimitExhausted')
    } else if (/^账户 \S+ 模型 \S+ 额度已耗尽，该模型暂停轮询 \d+ 分钟$/.test(message)) {
        // The rotator put the pair "account + model" out of rotation (Qwen2API-0mj; src/utils/account-rotator.js
        // #recordQuotaExhausted): once per mark, after the line of the recognition. The account goes nowhere.
        bump(report, 'app.quotaMarked.model')
    } else if (/^账户 \S+ 额度已耗尽，暂停轮询 \d+ 分钟$/.test(message)) {
        // The same for the whole account — the old quota frame and qwen's 429 where no model is known.
        bump(report, 'app.quotaMarked.account')
    } else if (/^账户 \S+ 会话连续 \d+ 次在完整登录后被拒 \(session_refused\)，暂停轮询 \d+ 分钟，至 \d\d:\d\d UTC$/.test(message)) {
        // The rotator put an account out of rotation for a session its sign-ins do not mend (Qwen2API-27f; src/utils/
        // account-rotator.js#recordSessionRefused): chats/new was refused again right after a password sign-in, twice
        // in a row. Once per mark. Counted, and no complaint of this line's own — the refusals are counted and said
        // by the line of the chats/new that failed; this is what the app did about them. The account goes nowhere.
        bump(report, 'app.sessionRefused.cooldowns')
    } else if (message === '没有未排除且可用的账户，停止重试') {
        // A switch — a session's, or an agent turn's replacement — had nowhere to start: the accounts it passes
        // over are all there were (src/utils/account-rotator.js#getNextAccount; Qwen2API-zps, 2026-12-01). The
        // refusal the switch was asked for is counted and said on its own road, so no complaint of this line's
        // own; the run's other two lines follow it, and read as its (nowhereOpen).
        bump(report, 'app.switchNowhere.excluded')
        report.switchNowhere = true
    } else if (nowhereOpen && (message === '所有账户令牌都不可用' || message === '无法获取有效的访问令牌')) {
        // The second and third lines of the switch-nowhere run (src/utils/account.js#getAccount,
        // src/utils/request.js#sendChatRequest): part of the run the excluded line opened, no complaint of their
        // own. Outside one they are the app's word that it has no account to send on at all — a fault of its
        // own, left to the unknown errors below. The window stays open only where the third line is still owed —
        // after the second; the third, or the run ending short of it, closes.
        bump(report, `app.switchNowhere.${message === '所有账户令牌都不可用' ? 'tokens' : 'token'}`)
        report.switchNowhere = message === '所有账户令牌都不可用'
    } else if (level === 'ERROR' || level === 'WARN') {
        bump(report, `app.unclassified.${level}`)
        // What the message is, without the account in it: a log owes nobody those.
        const shape = message.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<account>').slice(0, 160)
        report.unknown.set(shape, (report.unknown.get(shape) || 0) + 1)
    }
}

/** Feed it lines; it returns the report. */
function summarize(lines, report = newReport()) {
    for (const raw of lines) {
        const line = plain(raw).replace(/\r$/, '')
        let found
        // The line after a bare `发送聊天请求失败` is its message when it is a line of neither side's log:
        // read before the line is sorted, for that is what tells the two apart. It stays an "other" line;
        // a line of a log, or none at all, means the message did not come.
        if (report.chatRequestMessage) {
            const logLine = WORKER_LINE.test(line) || APP_LINE.test(line) || FLAG_LINE.test(line)
            saidChatRequestFailure(report, logLine ? null : line)
        }
        report.chatRequestMessage = false
        if ((found = WORKER_LINE.exec(line))) {
            note(report, found[1])
            readWorkerLine(report, found[2], found[3], found[1])
        } else if ((found = APP_LINE.exec(line))) {
            // The app's clock is local time without a zone: it does not feed the window.
            readAppLine(report, found[2], found[4], found[1])
        } else if ((found = FLAG_LINE.exec(line))) {
            report.flags = { ...(report.flags || {}), [found[1]]: found[3] }
        } else if (line.trim()) {
            // Neither a line of the app's nor of the worker's: the echo of a removed account's request is
            // not touched by it (readRemovedEcho) — in one feed of both, a line of the app's stdout may
            // land between its lines on stderr.
            report.lines.other++
        }
    }
    // When the feed is over: which of the app's picture and video failures a navigation's wait that ran out
    // explains — by time, whichever log came first —, and the kind of a chat request whose message did not come.
    judgeMediaFailures(report)
    if (report.chatRequestMessage) saidChatRequestFailure(report, null)
    // The report may be fed again: nothing of this feed is waited for any more.
    report.chatRequestMessage = false
    return report
}

const total = (report, prefix) => [...report.counts]
    .filter(([name]) => name.startsWith(prefix)).reduce((sum, [, count]) => sum + count, 0)

/** The window the worker's logs cover, in minutes; at least one, so a lone line is not a rate. */
function minutesOf(report) {
    if (!report.first || !report.last) return null
    return Math.max(1, (Date.parse(report.last) - Date.parse(report.first)) / 60000)
}

/** Why this is not OK, in the order an operator should look at it. */
function complaints(report) {
    const count = name => report.counts.get(name) || 0
    const minutes = minutesOf(report)
    const why = []
    for (const code of REFUSALS) {
        if (count(`app.chatsNewRefused.${code}`)) {
            // Since Qwen2API-27f: a session qwen.ai refused has the request asked again from another account
            // (src/utils/whole-answer-retry.js), and the client learns nothing of the refusal. The complaint stays,
            // for it is of qwen.ai and not of what the client got — said with what became of the switches: a begun
            // line is a switch, not a request (a request is switched once per account that refuses), and a delivered
            // line is a request. Since Qwen2API-zps the sentence says what the delivered count is, no more than it
            // is: the delivered lines of this road are the ones whose reason is session_refused — the switch's own
            // answer. A request switched for a session and delivered after a later death carries that death's
            // reason on its delivered line, and is counted by no number of this complaint — the lines carry no
            // request's name, and a count read wider than its reason would take another request's delivery for it.
            const switched = code === 'upstream_session_unauthorized' ? count('app.wholeAnswerRetry.session_refused') : 0
            why.push(`qwen.ai refused chats/new as ${code}: ${count(`app.chatsNewRefused.${code}`)}` +
                (switched ? `; ${switched} switch(es) to another account, ${count('app.sessionRefusedRetry.delivered')} request(s) delivered by the switch's own answer` : ''))
        }
    }
    // Any other way chats/new failed (a 409 with no session, an answer of an unknown shape, a quota):
    // in an hour through the pages there is no such thing as a harmless one. Since Qwen2API-zps a refusal a
    // chats_new_timeout retry took (TAKES_CHATS_NEW) is not named here, as the other road's taken lines are not:
    // its client was told nothing of it (report.taken holds both roads' taken lines).
    const otherwise = [...report.counts]
        .filter(([name]) => name.startsWith(REFUSED_PREFIX) && !REFUSALS.includes(name.slice(REFUSED_PREFIX.length)))
        .map(([name, hits]) => [name, hits - (report.taken.get(name) || 0)])
        .filter(([, hits]) => hits > 0)
        .sort(([a], [b]) => a.localeCompare(b))
    if (otherwise.length) {
        why.push(`chats/new failed otherwise: ${
            otherwise.map(([name, hits]) => `${name.slice(REFUSED_PREFIX.length)} ${hits}`).join(', ')}`)
    }
    // A refusal qwen.ai put in the body of a 2xx (Qwen2API-0c6): invisible until the worker said it.
    // The name is egress.<path>.refused.<code>, and neither a path nor a code is without dots.
    const inBody = []
    for (const [name, hits] of report.counts) {
        const at = name.indexOf('.refused.')
        if (name.startsWith('egress.') && at > 'egress.'.length) inBody.push([name.slice('egress.'.length, at), name.slice(at + '.refused.'.length), hits])
    }
    if (inBody.length) {
        // Said by the path, as the other complaints say chats/new.
        const said = path => (path === 'chatsNew' ? 'chats/new' : path)
        why.push(`qwen.ai refused ${inBody.reduce((sum, [, , hits]) => sum + hits, 0)} call(s) in the body of a 2xx: ${
            inBody.map(([path, code, hits]) => `${said(path)} ${code} ${hits}`).join(', ')}`)
    }
    // The same of a stream (Qwen2API-qic): said on the line that ended it, or on the error it ended with.
    // The name is stream.refused.<code>, by the code as the worker's line shows it.
    const inStream = [...report.counts].filter(([name]) => name.startsWith('stream.refused.'))
    if (inStream.length) {
        why.push(`qwen.ai refused ${inStream.reduce((sum, [, hits]) => sum + hits, 0)} stream(s) in the body of a 2xx: ${
            inStream.map(([name, hits]) => `${name.slice('stream.refused.'.length)} ${hits}`).join(', ')}`)
    }
    // Since Qwen2API-zps a worker line a chats_new_timeout retry took with its refusal (TAKES_CHATS_NEW) is not
    // named here either — the call the retry made once more is counted by `taken` above its refusal.
    const workerServed = total(report, 'app.workerRefused.') -
        [...report.takenWorker.values()].reduce((sum, hits) => sum + hits, 0)
    if (workerServed > 0) why.push(`the worker could not serve ${workerServed} call(s)`)
    // What the app answers its client with when a page was reloaded under its answer, and the relay broke (Qwen2API-nch).
    // On the Anthropic route there is one handler for an answer with a stream and without: said as its own count.
    const failedAnswers = count('app.chatFailed') + count('app.wholeAnswerFailed') + count('app.anthropicFailed')
    if (failedAnswers) {
        why.push(`${failedAnswers} answer(s) failed while the application handled them: ` +
            `${count('app.chatFailed')} with a stream, ${count('app.wholeAnswerFailed')} without` +
            (count('app.anthropicFailed') ? `, ${count('app.anthropicFailed')} on the Anthropic route` : ''))
    }
    // The same of a picture or a video (src/controllers/chat.image.video.js) where no navigation's wait that ran
    // out lies by it (judgeMediaFailures): a failure of its own, not the cut a reload under its limit makes.
    if (count('app.mediaFailed')) {
        why.push(`${count('app.mediaFailed')} picture/video error line(s) in the app that no reload's wait for the page's streams explains: the reason is on the lines after`)
    }
    // A chat request that failed on every attempt (src/utils/request.js): its client got an error. Said by what
    // failed, a request once. One the worker did not carry is said by "the worker could not serve" above, though
    // it is counted here as well (readAppLine). Since Qwen2API-056: a line a whole retry took with it is not
    // named here — its client was told nothing of it; said apart, under "taken by the whole retry" (render).
    const failedRequests = [...report.counts]
        .filter(([name]) => name.startsWith(CHAT_REQUEST_FAILED) && !name.startsWith(`${CHAT_REQUEST_FAILED}worker.`))
        .map(([name, hits]) => [name, hits - (report.taken.get(name) || 0)])
        .filter(([, hits]) => hits > 0)
        .sort(([a], [b]) => a.localeCompare(b))
    if (failedRequests.length) {
        const said = ([name, hits]) => {
            const kind = name.slice(CHAT_REQUEST_FAILED.length)
            if (/^\d{3}$/.test(kind)) return `${hits} with status ${kind}`
            return kind === 'quota' ? `${hits} for a spent quota` : `${hits} otherwise`
        }
        why.push(`${failedRequests.reduce((sum, [, hits]) => sum + hits, 0)} chat request(s) failed: ${failedRequests.map(said).join(', ')}`)
    }
    // ...and of the failures a whole retry took with it (readAppLine, TAKES_A_FAILURE), those whose retried answer
    // has not reached the client by the end of the feed. A taken failure is no refusal while its answer is on the
    // way; not delivered, it may be one: the retry can fail without a line of its own — an answer that came back
    // empty or cut, a stream's error frame, an agent's gate —, or its client can have gone away, or it can still be
    // under way. The lines do not tell these apart, and the verdict stays on the refusal's side, where it was
    // before the subtraction. A delivery read too few (the comment at the delivered line) lands here too.
    const notDelivered = count('app.wholeAnswerRetry.taken') - count('app.wholeAnswerRetry.taken.delivered')
    if (notDelivered > 0) {
        why.push(`${notDelivered} failure(s) the whole retry took whose retried answer has not reached the client — the retry failed without a line of its own, or its client went away, or it is still under way`)
    }
    // The worker's own answer to an egress call that was not a success. The app's
    // line says which code when the app's log is in the feed; the worker's alone still says it happened.
    const notServed = [...report.counts].filter(([name]) => /^workerHttp\.egress\.([3-5]\d\d)$/.test(name))
    if (notServed.length) {
        const statuses = notServed.map(([name]) => name.slice('workerHttp.egress.'.length)).sort().join(' and ')
        // Of 504s, by how long the call waited against the limits the app gives its calls (readWorkerLine).
        // Said of the kinds there are.
        const kinds = []
        if (count('workerHttp.egress.504.noAnswer')) kinds.push(`${count('workerHttp.egress.504.noAnswer')} in under five minutes (a call that did not return from the page in time — chats/new's limit is 30 s; Qwen2API-jk9)`)
        if (count('workerHttp.egress.504.generation')) kinds.push(`${count('workerHttp.egress.504.generation')} after five minutes or more (a picture or video generation that did not finish in its limit of five)`)
        if (count('workerHttp.egress.504.noHead')) kinds.push(`${count('workerHttp.egress.504.noHead')} after ten minutes or more (completions gave no head — Qwen2API-2ba)`)
        why.push(`the worker answered ${notServed.reduce((sum, [, hits]) => sum + hits, 0)} egress call(s) with HTTP ${statuses}${kinds.length ? `: ${kinds.join(', ')}` : ''}`)
    }
    if (total(report, 'stream.failed.')) why.push(`${total(report, 'stream.failed.')} stream(s) ended with an error`)
    // Status 200, and a page: qwen.ai asked for a verification. Counted by
    // itself — a 200 reads as nothing wrong.
    const challenges = [...report.counts].filter(([name]) => /^egress\..*\.challenge(\.kept)?$/.test(name))
    const challenged = challenges.reduce((sum, [, hits]) => sum + hits, 0) + count('stream.challenge') + count('stream.challenge.kept')
    const kept = challenges.filter(([name]) => name.endsWith('.kept')).reduce((sum, [, hits]) => sum + hits, 0) +
        count('stream.challenge.kept')
    if (challenged) {
        why.push(`qwen.ai answered ${challenged} call(s) with a WAF challenge page under status 200` +
            (kept ? `; the page's scripts kept ${kept} of them from the call (the worker read those off its network)` : ''))
    }
    if (count('pages.frontEnd.unknown')) {
        why.push(`${count('pages.frontEnd.unknown')} resident page(s) showed no front-end version: their calls carry no version header`)
    }
    // What qwen.ai answered.
    for (const [name, hits] of report.counts) {
        const found = /^(egress\..+|stream\.head)\.([1-5]\d\d)$/.exec(name)
        if (!found || found[2] === '200' || (found[1] === 'stream.head' && found[2] === '401')) continue
        why.push(`${name}: ${hits}`)
    }
    // A 401 head of a stream is the app's to recover from inside the request (one
    // reload, one retry), so one is counted and not complained of. Refused more
    // often than accepted is the shape of 23.11: every call refused, the page
    // reloaded for each, refused again. A challenged stream is no accepted one,
    // nor is one qwen.ai refused in the body of a 2xx (Qwen2API-qic).
    const refused = count('stream.head.401')
    const accepted = count('stream.head.200') - count('stream.challenge') - count('stream.challenge.kept') -
        total(report, 'stream.refused.')
    if (refused > accepted) why.push(`streams refused as 401 more often than accepted: ${refused} refused, ${accepted} accepted`)
    if (count('renew.forced') && total(report, 'stream.head.') && !count('stream.ended')) {
        why.push(`${count('renew.forced')} forced reload(s), and not one stream finished`)
    }
    if (total(report, 'app.recoveryFailed.') || total(report, 'silentRenew.failed.')) {
        why.push(`a refused session was not replaced: recovery failed ${total(report, 'app.recoveryFailed.')}, silent renewal failed ${total(report, 'silentRenew.failed.')}`)
    }
    // A page's token the worker could not renew in place (Qwen2API-xun): the call went out on the old one.
    if (total(report, 'tokenRefresh.failed.')) {
        why.push(`a page's token was not renewed ${total(report, 'tokenRefresh.failed.')} time(s)`)
    }
    // A line of page loads longer than its limit (lib/page-load-queue.js): more loads at once than
    // the spacing fits in it, so they began closer to each other than planned.
    if (count('pageLoad.packed')) why.push(`${count('pageLoad.packed')} page load(s) began closer than planned: the line was longer than its limit`)
    const died = PAGE_DEATHS.reduce((sum, reason) => sum + count(`pages.closed.${reason}`), 0)
    if (died) why.push(`${died} resident page(s) died (not evicted or shut down)`)
    // Since Qwen2API-byl a failure on the road names the proxy, by its letter, and the browser's word of it. One on
    // several proxies in one window is the shape of 2026-12-01 — 85 minutes, twelve proxies —, and what tells the
    // proxy's from qwen.ai's is the word: said by both, the proxies and the words.
    const roads = [...report.counts].filter(([name]) => name.startsWith('transport.proxy.'))
    // A wave is several: on more than one proxy, or three and more failures. One or two on one proxy are said by the
    // complaints above already, and are not made to look like a wave.
    if (roads.length >= 2 || total(report, 'transport.line.') >= 3) {
        const words = [...report.counts].filter(([name]) => name.startsWith('transport.net.'))
        why.push(`${total(report, 'transport.line.')} failure(s) on the road to qwen.ai, on ${roads.length} prox${roads.length === 1 ? 'y' : 'ies'}: ${
            roads.sort(([a], [b]) => a.localeCompare(b)).map(([name, hits]) => `${name.slice('transport.proxy.'.length)} ${hits}`).join(', ')}${
            words.length ? `; the browser said: ${words.sort((a, b) => b[1] - a[1]).map(([name, hits]) => `${name.slice('transport.net.'.length)} ${hits}`).join(', ')}` : ''
        }`)
    }
    // What became of a removed account's browser profile (the worker's `forget` lines, readWorkerLine): one
    // that could not be removed stays on the disk, and a mark that could not be read leaves its profile for good.
    // Each count is said by its name, as the listing under "accounts forgotten" shows it.
    const leftNow = count('forget.left')
    const leftLater = count('forget.afterThePause.left')
    const notRemoved = count('forget.notRemoved') + count('forget.afterThePause.notRemoved')
    if (leftNow + leftLater + notRemoved) {
        const byName = []
        if (leftNow) byName.push(`left ${leftNow}`)
        if (count('forget.notRemoved')) byName.push(`not removed ${count('forget.notRemoved')}`)
        if (leftLater) byName.push(`left after the pause ${leftLater}`)
        if (count('forget.afterThePause.notRemoved')) byName.push(`not removed after the pause ${count('forget.afterThePause.notRemoved')}`)
        why.push(`${leftNow + leftLater || notRemoved} forgotten account(s): the browser profile could not be removed (${byName.join(', ')})`)
    }
    if (count('forget.mark.unreadable')) why.push(`${count('forget.mark.unreadable')} mark(s) of a deletion put off could not be read`)
    // A session the app could not save to storage (src/utils/v2-session-persistence.js; Qwen2API-2ae). Since the image with
    // Qwen2API-jwh — on production from 2026-11-28 — an account added again keeps its session from its sign-in, and the line
    // is a defect: each is a sign-in after a restart. In logs older than that image it was the price of an account added
    // again; the counter reads it the same way there, for nothing on the line says which image wrote it. Not where nothing is
    // meant to be saved: with DATA_SAVE_MODE=none storage answers false to every session (src/utils/data-persistence.js,
    // saveV2Session), and the line is the mode's. The mode is read off the app's start record when the feed has it; without
    // it the line is complained of — production saves to a file.
    if (count('app.sessionNotSaved') && report.flags?.dataSaveMode !== 'none') why.push(`${count('app.sessionNotSaved')} session(s) the app could not save: each costs a sign-in after a restart`)
    // Per account the limits are one reload in 30 s and one sign-in in 60 s; logs
    // name no account, so this is the weaker bound over all of them together.
    if (minutes !== null) {
        if (count('renew.forced') > Math.max(1, Math.floor(minutes * 2))) {
            why.push(`${count('renew.forced')} forced reloads in ${minutes.toFixed(1)} min: more than one in 30 s`)
        }
        if (count('signin.acquired') > Math.max(1, Math.floor(minutes))) {
            why.push(`${count('signin.acquired')} full sign-ins in ${minutes.toFixed(1)} min: more than one in 60 s`)
        }
    }
    if (count('app.unclassified.ERROR')) why.push(`${count('app.unclassified.ERROR')} error line(s) this tool does not know (listed below)`)
    if (total(report, 'unparsed.')) why.push(`${total(report, 'unparsed.')} line(s) of a shape this tool does not know`)
    return why
}

const listing = (report, prefix) => [...report.counts]
    .filter(([name]) => name.startsWith(prefix))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `    ${name.slice(prefix.length)}  ${count}`)
    .join('\n')

/** The report as text, and its verdict. */
function render(report) {
    const count = name => report.counts.get(name) || 0
    const minutes = minutesOf(report)
    const out = []
    out.push(`lines: ${report.lines.worker} from the worker, ${report.lines.app} from the app, ${report.lines.other} other`)
    if (minutes !== null) out.push(`window: ${report.first} .. ${report.last} (${minutes.toFixed(1)} min)`)
    const flags = report.flags
        ? `chats/new=${report.flags.chatCreationTransport || '?'}, completions=${report.flags.completionsTransport || '?'}`
        : 'not in these logs'
    out.push(`flags at the app's start: ${flags}; worker browser: ${report.browser || 'not in these logs'}`)
    const section = (title, prefix) => {
        if (!total(report, prefix)) return
        out.push(title)
        out.push(listing(report, prefix))
    }
    section('qwen.ai calls from the pages', 'egress.')
    section('completions streams', 'stream.')
    section("the worker's own HTTP answers", 'workerHttp.')
    section('what the app made of it', 'app.')
    for (const prefix of ['renew.', 'signin.', 'silentRenew.']) {
        if (total(report, prefix)) {
            out.push('sessions')
            out.push(listing(report, prefix))
        }
    }
    if (report.signinSteps.size) {
        // The steps of a password sign-in (Qwen2API-byl): how many flows reached each, and how long it took to get
        // there since the flow began — the median, and the longest. In the order of the flow; a step not of it, first.
        const flow = ['begun', 'authLoaded', 'formReady', 'formFilled', 'submitted', 'leftAuth', 'tokenRead']
        const place = step => (flow.includes(step) ? flow.indexOf(step) : -1)
        out.push('password sign-ins, by step (flows that reached it; median and longest ms since the flow began)')
        for (const step of [...report.signinSteps.keys()].sort((a, b) => place(a) - place(b))) {
            const times = [...report.signinSteps.get(step)].sort((a, b) => a - b)
            out.push(`    ${step}  ${times.length}; ${times[Math.floor(times.length / 2)]} / ${times[times.length - 1]}`)
        }
        // By proxy, by its letter: how many flows began behind one, and how many of them read their token.
        const byProxy = step => [...report.counts]
            .filter(([name]) => name.startsWith(`signinStep.${step}.proxy.`))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, hits]) => `${name.slice(`signinStep.${step}.proxy.`.length)} ${hits}`).join(', ')
        if (byProxy('begun') || byProxy('tokenRead')) {
            out.push(`    by proxy — begun: ${byProxy('begun') || 'none'}; token read: ${byProxy('tokenRead') || 'none'}`)
        }
    }
    section('resident pages', 'pages.')
    section("the page's token, renewed in place", 'tokenRefresh.')
    // Since Qwen2API-byl: a failure on the road to qwen.ai, by what its line says of it.
    section('failures on the road to qwen.ai, by proxy (the letter of v2-acc.sh state; ? = the application named none)', 'transport.proxy.')
    section('failures on the road, by the browser’s word', 'transport.net.')
    section('failures on the road, by where the line was said', 'transport.line.')
    section('navigations that waited for the page’s streams', 'pageWait.')
    section('page loads that waited for a turn', 'pageLoad.')
    section('accounts forgotten: what became of their browser profiles', 'forget.')
    if (report.waits.load) out.push(`longest wait for a turn to load a page: ${report.waits.loadLongest} ms`)
    if (report.waits.stream) out.push(`longest a navigation waited for the page's streams: ${report.waits.streamLongest} ms`)
    section('other', 'worker.')
    section('other', 'unparsed.')
    out.push(`resident pages at most at once: ${report.pages.peak}${report.pages.cap ? ` of ${report.pages.cap}` : ''}`)
    if (report.unknown.size) {
        out.push('app errors and warnings this tool does not know (first 10):')
        for (const [shape, hits] of [...report.unknown].slice(0, 10)) out.push(`    ${hits}x  ${shape}`)
    }
    // Since Qwen2API-056 (2026-11-30): the failures the whole retry took with their requests, and how many of the
    // retried answers reached the client. The listing above counts their lines as it counts every line; the verdict
    // below does not name them as failed — but for those not delivered, which it complains of (complaints).
    const taken = count('app.wholeAnswerRetry.taken')
    if (taken) {
        const delivered = count('app.wholeAnswerRetry.taken.delivered')
        out.push(`taken by the whole retry before their clients were told of them: ${taken} failure(s), delivered ${delivered}, not delivered ${taken - delivered}`)
    }
    const why = complaints(report)
    let verdict = 'OK'
    if (why.length) verdict = 'LOOK'
    // Without any, there is nothing to judge the egress by: a start-up line alone
    // says nothing about what qwen.ai did; nor does the app's word of a profile that
    // goes after a pause.
    else {
        const judged = total(report, 'egress.') + total(report, 'stream.') + total(report, 'workerHttp.egress.') +
            total(report, 'app.') - count('app.started') - count('app.forgetProfileDeferred')
        if (!judged) verdict = 'NOTHING TO JUDGE'
    }
    out.push(`verdict: ${verdict}${why.length ? `\n  - ${why.join('\n  - ')}` : ''}`)
    return { text: out.join('\n'), verdict, why }
}

async function main() {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const report = summarize(Buffer.concat(chunks).toString('utf8').split('\n'))
    const { text, verdict } = render(report)
    console.log(text)
    process.exitCode = verdict === 'OK' ? 0 : verdict === 'LOOK' ? 1 : 2
}

module.exports = { summarize, render, complaints, plain }

if (require.main === module) {
    main().catch(error => {
        console.error(error.stack || error)
        // Its own code since Qwen2API-zps (2026-12-01): a run that fell is not a verdict of LOOK, and what runs
        // it (fetch-logs.sh) keeps the logs while it has not passed — a verdict of LOOK or of NOTHING TO JUDGE is.
        process.exitCode = 3
    })
}
