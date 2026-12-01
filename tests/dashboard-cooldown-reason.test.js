// The panel names what keeps a cooldown (Qwen2API-jjw, 2026-12-01): status.cooldownReason, which
// /api/accountStats has carried since Qwen2API-27f, stands next to the countdown — failures /
// quota / session_refused, in the words of each locale of the panel.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const dashboard = fs.readFileSync(require.resolve('../public/src/views/dashboard.vue'), 'utf8')

test('the countdown is followed by the reason of the cooldown, in the known reasons of the API', () => {
    assert.match(dashboard, /v-if="getCooldownReasonText\(token\.email\)"/)
    assert.match(dashboard, /\{\{ getCooldownReasonText\(token\.email\) \}\}/)
    // The values of src/utils/cli-support.js, and none invented:
    assert.match(dashboard, /failures: 'dash\.acct\.status\.reasonFailures'/)
    assert.match(dashboard, /quota: 'dash\.acct\.status\.reasonQuota'/)
    assert.match(dashboard, /session_refused: 'dash\.acct\.status\.reasonSessionRefused'/)
})

test('every locale names the three reasons', () => {
    for (const lang of ['ru', 'zh', 'en']) {
        const messages = JSON.parse(fs.readFileSync(require.resolve(`../public/src/locales/${lang}.json`), 'utf8'))
        assert.ok(messages.dash.acct.status.reasonFailures, `${lang}: dash.acct.status.reasonFailures`)
        assert.ok(messages.dash.acct.status.reasonQuota, `${lang}: dash.acct.status.reasonQuota`)
        assert.ok(messages.dash.acct.status.reasonSessionRefused, `${lang}: dash.acct.status.reasonSessionRefused`)
    }
})
