'use strict'

/**
 * What the browser says of a request that did not get through (Qwen2API-byl).
 *
 * On 2026-12-01, for 85 minutes, about every other call of every page to
 * qwen.ai was cut ≈8,15 s after it began — a token refresh, a chats/new, the
 * opening of a page —, and the log could not say whose cut it was, the
 * proxy's or qwen.ai's. What tells them apart is the browser's own word,
 * net::ERR_…: ERR_TUNNEL_CONNECTION_FAILED and ERR_PROXY_* are the proxy's;
 * ERR_CONNECTION_RESET, ERR_CONNECTION_CLOSED, ERR_EMPTY_RESPONSE and
 * ERR_HTTP2_* lie beyond it. Of that word a call made in the page knows
 * nothing — its XMLHttpRequest says "network error", and no more —, but the
 * page's network tells the worker, as Playwright's 'requestfailed' event: the
 * request, and the browser's error text. And a navigation says it of itself:
 * the first line of the error it throws.
 *
 * So, for the lines of a failure (Qwen2API-byl):
 *
 *   - watchFailures(page, marker) keeps what became of the request carrying
 *     the marker — the x-request-id the worker gives a call it makes in a
 *     page —, and of the last other request of the page that failed
 *     meanwhile: the page's own front end asks too, and its failures are
 *     evidence of the same road (a preflight of the refresh call, for one, is
 *     no request of the worker's and carries no marker). An aborted request is
 *     none of this, whoever's it is: a navigation or a script of the page took
 *     it, or the call's own timer did when qwen.ai fell silent — the browser
 *     says net::ERR_ABORTED of it, which is a word of the page's, not of the road;
 *   - firstLine(error, hide) is an error's first line as a line of log may
 *     show it.
 *
 * Nothing here reaches a line unmasked: no address, no credential of a URL,
 * none of a body — masked(), as of every quote of the worker's log.
 */

const crypto = require('node:crypto')
const { quoted, masked } = require('./egress-fetch')

// An address, wherever it stands in what is quoted: the worker's log names none.
const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g
// The credentials of a URL.
const USERINFO = /\/\/[^/\s@]+@/g
// What an error's first line may be long.
const SAID_CHARS = 160
// The two reports of one failure travel apart — the page's to its call, the
// network's to Playwright —, and either may come first. This is how long the
// worker waits for the network's when the page's is there and the other is not.
const FAILURE_GRACE_MS = 250
// What the page's own last failure is worth: one from long before the call ended is not this call's.
const RECENT_MS = 5000

/**
 * An error's first line as a line of log may show it: where a navigation's
 * net::ERR_… stands (Playwright's message is the error, then its call log on
 * the lines after). On one line, nothing longer than `max`, with no address
 * in it, no credential of a URL, none of a body — and none of `hide`: what the
 * caller knows that is not for a line, the proxy's address.
 * @param {Error|string} error
 * @param {string[]} [hide]
 * @param {number} [max]
 */
function firstLine(error, hide = [], max = SAID_CHARS) {
    let text = String(error?.message ?? error ?? '').split(/\r?\n/, 1)[0]
    for (const secret of hide) if (secret) text = text.split(secret).join('<proxy>')
    // The credentials of a URL first: its password would read as the local part of an address.
    const shown = quoted(masked(text.replace(USERINFO, '//<credential>@').replace(ADDRESS, '<address>')), max)
    // Not through a mask's own word: half of `<credential>` shows less than none of it.
    const open = shown.lastIndexOf('<')
    const close = shown.lastIndexOf('>')
    return open > close ? shown.slice(0, open).trim() : shown.trim()
}

/**
 * What is known of a proxy that is not for a line (Qwen2API-byl): its address
 * as the application gave it, and its host — to be hidden from what is quoted.
 * @param {?string} proxy
 * @returns {string[]}
 */
const proxyHidden = proxy => {
    if (!proxy) return []
    let host = ''
    try { host = new URL(proxy).host } catch { /* not an address: nothing more to hide than itself */ }
    return host && host !== proxy ? [proxy, host] : [proxy]
}

/**
 * A failed request as a line says it: the browser's error text, and where the
 * request was going — its host and its path, never its query (a query may
 * name a session).
 * @param {object} request - As Playwright's 'requestfailed' hands it
 */
function requestNote(request) {
    let where = ''
    try {
        const url = new URL(request.url())
        where = `${url.host}${url.pathname}`
    } catch { /* no address the network could describe */ }
    const code = quoted(masked(request.failure()?.errorText), 80).trim() || 'net::ERR_FAILED'
    return `${code} ${quoted(where, 160).trim()}`.trim()
}

/**
 * Listen to the failures of a page's network while the worker makes a call in
 * it, and say what they were.
 * @param {object} page - The resident page
 * @param {string} [marker] - The x-request-id of the call: the request carrying it is the call's own
 * @param {number} [graceMs] - How long to wait for the network's word of a failure the page already reported
 * @returns {{marker: string, settled: () => Promise<void>, note: () => ?string, stop: () => void}}
 *   `marker`, for the call to carry; `settled`, to await once the page said the call did not get through;
 *   `note`, what the line says of it — the call's own failure, and the page's last one when it says
 *   something else —, or null when neither is known; `stop`, when the call is over
 */
function watchFailures(page, marker = crypto.randomUUID(), graceMs = FAILURE_GRACE_MS) {
    // The call's own failure, as a line says it; and the last other one of the page, with when it came.
    let own = null
    let last = null
    let tell
    const seen = new Promise(resolve => { tell = resolve })
    const onRequestFailed = request => {
        try {
            // An aborted request was taken by a navigation, by a script of the page, or by the call's own timer
            // when qwen.ai fell silent: no failure of the road, and it says nothing — the call's own as well
            // as another's. (On a real browser every timeout of a call would otherwise be said as net::ERR_ABORTED.)
            if (request.failure()?.errorText === 'net::ERR_ABORTED') return
            if (marker && request.headers()['x-request-id'] === marker) {
                own = requestNote(request)
                tell()
            } else {
                last = { note: requestNote(request), at: Date.now() }
            }
        } catch {
            // The same for a request Playwright cannot describe.
        }
    }
    page.on('requestfailed', onRequestFailed)
    return {
        marker,
        // As soon as the call's own failure is seen, or when the grace is over: whichever comes first.
        settled: () => (own ? Promise.resolve() : Promise.race([seen, new Promise(resolve => {
            const timer = setTimeout(resolve, graceMs)
            timer.unref?.()
        })])),
        note: () => {
            const recent = last && Date.now() - last.at <= RECENT_MS ? last.note : null
            if (!own) return recent ? `page: ${recent}` : null
            return recent && recent !== own ? `${own}; page: ${recent}` : own
        },
        stop: () => page.off('requestfailed', onRequestFailed)
    }
}

module.exports = { firstLine, proxyHidden, requestNote, watchFailures, FAILURE_GRACE_MS }
