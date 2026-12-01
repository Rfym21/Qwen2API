'use strict'

/**
 * Structured worker failures. Shared by the HTTP layer (server.js) and the
 * resident page service (lib/resident-pages.js) so every caller throws the
 * same error and the status map lives in one place.
 */

// Error codes -> HTTP statuses; unknown browser failures land on 500.
const STATUS_FOR_CODE = {
    invalid_request: 400,
    unauthorized: 401,
    invalid_credentials: 401,
    no_profile: 404,
    session_expired: 422,
    captcha_stuck: 502,
    form_not_found: 502,
    signin_timeout: 504,
    browser_error: 500,
    // Full logins are paced (Qwen2API-43a): retry after retryAfterMs
    signin_paced: 429,
    // Egress (Qwen2API-3ue.1)
    page_closed: 502,
    egress_failed: 502,
    egress_too_large: 502,
    // A script of the page cut the call or broke its reporting: the page's
    // doing, not qwen.ai's and not the account's (Qwen2API-3ue.6)
    page_fault: 502,
    resident_capacity: 503,
    egress_timeout: 504
}

class WorkerError extends Error {
    constructor(code, message) {
        super(message)
        this.code = code
    }
}

/**
 * How a line names the proxy an account is behind (Qwen2API-byl): by the
 * letter the application sends with the account — the letter `v2-acc.sh state`
 * prints for that proxy (tools/prod-host/v2-acc.sh): accounts on one proxy
 * share it, and its address is on no line —, as `direct` for an account with
 * none, and as unknown when nothing was said.
 * @param {?string} label
 */
const proxySaid = label => label === 'direct' ? 'direct' : label ? `proxy ${label}` : 'proxy ?'

module.exports = { WorkerError, STATUS_FOR_CODE, proxySaid }
