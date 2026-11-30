const { isRateLimitError, noteRateLimitedAccount } = require('./upstream-error')

/**
 * @param {Error} error - The failure the account's answer ended in
 * @param {{email?: string}|null} account - The account that served
 * @param {string|null} [model] - The upstream model of the request (upstream-error.js#upstreamModelOf).
 *   Since Qwen2API-0mj (2026-11-30) a quota failure marks the pair "account + model"; without a
 *   model the whole account, as before.
 */
function recordFailedAccount(error, account, model = null) {
  // Errors are logged; never attach the account object containing its token/password.
  error.failedAccountEmail = account?.email || null
  // A chat challenge follows Qwen's load, not the account: nothing to record against it.
  if (isRateLimitError(error)) {
    error.accountFailureRecorded = noteRateLimitedAccount(error, account, model)
  }
}

function createAccountReplayBody(requestBody) {
  if (!requestBody || !Array.isArray(requestBody.messages) || requestBody.messages.length === 0) return null
  const hasAttachments = message =>
    (Array.isArray(message?.files) && message.files.length > 0) ||
    (Array.isArray(message?.media) && message.media.length > 0) ||
    (Array.isArray(message?.content) && message.content.some(part => part?.type !== 'text'))
  // Use the original full text, never a shortened prompt whose attachment was
  // created on another account. User-uploaded media cannot safely be recreated here.
  if (hasAttachments(requestBody) || requestBody.messages.some(hasAttachments)) return null

  const replayBody = JSON.parse(JSON.stringify(requestBody))
  for (const message of [replayBody, ...replayBody.messages]) {
    for (const key of ['chatId', 'chat_id', 'parentId', 'parent_id', 'responseId', 'response_id']) {
      delete message[key]
    }
  }
  return replayBody
}

module.exports = { recordFailedAccount, createAccountReplayBody }
