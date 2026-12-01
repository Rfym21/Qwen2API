const { resolveProxyUrl } = require('./proxy-helper')

/**
 * A proxy's letter, as `v2-acc.sh state` prints it (tools/prod-host/v2-acc.sh,
 * Qwen2API-z76) — for the lines of the signin worker's log (Qwen2API-byl).
 *
 * On 2026-12-01, for 85 minutes, calls of every page to qwen.ai were cut
 * ≈8,15 s after they began, behind 12 proxies; which proxies failed and
 * whether others stood at the same seconds, the worker's log could not say,
 * for it names no account and no proxy (NOTES Qwen2API-atx, «РАЗБОР ВОЛНЫ»).
 * The worker has no list of the application's accounts and cannot count the
 * way the script does, so the application counts for it and sends the letter
 * with every call (`proxyLabel`, src/utils/signin-worker-client.js).
 *
 * The rule is the script's, to the letter: the accounts in the order
 * /api/getAllAccounts lists them; a proxy is met at its first account; A is
 * the first proxy met, B the next; accounts on one proxy share its letter.
 * A proxy is known by the host of its address, and its address is never
 * named. What follows from the rule holds here too: an account removed shifts
 * the letters of the proxies after it — a letter is true of the moment it
 * was given, as the script's is.
 */

/**
 * The letter of every proxy the accounts are behind.
 * @param {Object[]} accounts - In the order the application lists them
 * @returns {Map<string, string>} host of the proxy's address -> its letter
 */
const proxyLetters = accounts => {
  const letters = new Map()
  for (const account of accounts || []) {
    // As the script: an account without a proxy meets none, and an address that does not parse gets no letter and counts for none.
    if (!account || !account.proxy) continue
    let host
    try { host = new URL(account.proxy).host } catch { continue }
    if (!letters.has(host)) letters.set(host, String.fromCharCode(65 + letters.size))
  }
  return letters
}

/**
 * What the worker is told of the proxy an account goes by (Qwen2API-byl).
 * @param {Object} account
 * @param {Object[]} accounts - In the order the application lists them
 * @returns {?string} the proxy's letter; `direct` for an account that goes by no proxy;
 *   null when there is nothing to say — the account has no proxy of its own but goes by the
 *   application's (PROXY_URL), which the script does not count and so gives no letter, or the
 *   twenty-seventh proxy and after, past the alphabet
 */
function proxyLabelOf(account, accounts) {
  if (!resolveProxyUrl(account)) return 'direct'
  if (!account || !account.proxy) return null
  let host
  try { host = new URL(account.proxy).host } catch { return null }
  const letter = proxyLetters(accounts).get(host)
  return letter && /^[A-Z]$/.test(letter) ? letter : null
}

module.exports = { proxyLetters, proxyLabelOf }
