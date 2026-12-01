// The line of a retry that is not made (Qwen2API-056, 2026-12-01): a retryable failure of the
// first attempt, cancelled by a client that has left, writes one line of its own — the request
// module's failure line is already in the journal, and without this one the reader sees a refusal
// delivered to a client nobody has (fact 29.11, 17:00:17: a head of completions 502 after 170 s,
// a client gone by then, and no word of either). Unit: the retry is driven by stand-ins; nothing
// reaches qwen.ai.
const test = require('node:test')
const { describe, it } = test
const assert = require('node:assert/strict')

process.env.API_KEY = 'client-left-line-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'

const { logger } = require('../src/utils/logger')
const { createWholeAnswerRetry } = require('../src/utils/whole-answer-retry')

// A read of an answer that broke under the client: a transport interruption, retryable by
// upstream-error.js#isTransportInterruption.
const brokenRead = () => {
    const error = new Error('the read of the answer broke')
    error.code = 'ECONNRESET'
    return error
}

const capture = () => {
    const lines = { warn: [], info: [] }
    const warn = logger.warn
    const info = logger.info
    logger.warn = message => { lines.warn.push(String(message)) }
    logger.info = message => { lines.info.push(String(message)) }
    return { lines, restore: () => { logger.warn = warn; logger.info = info } }
}

describe('the client-left line of a whole answer retry (Qwen2API-056)', () => {
    it('is written when the retryable failure of the first attempt is cancelled by the client leaving — whole and streamed', async () => {
        for (const streamed of [false, true]) {
            const retry = createWholeAnswerRetry({ client: { gone: () => true }, streamed, spoken: () => false })
            const logs = capture()
            let sends = 0
            try {
                const delivered = await retry.run({
                    send: async () => { sends += 1; return { status: true, response: {} } },
                    answer: async () => { throw brokenRead() },
                    refused: async () => {}
                })
                assert.equal(delivered, false)
                assert.equal(sends, 1, 'the client is gone: the request is not asked again')
                const word = streamed ? '流式整体重试不需要' : '非流式整体重试不需要'
                assert.ok(logs.lines.warn.some(line => line.includes(word) && line.includes('(原因: client_left)')),
                    `${word} in the journal: ${JSON.stringify(logs.lines.warn)}`)
            } finally {
                logs.restore()
            }
        }
    })

    it('is not written when the client stays — the begun line of the retry itself is what the reader reads', async () => {
        const retry = createWholeAnswerRetry({ client: { gone: () => false }, streamed: false, spoken: () => false })
        const logs = capture()
        let sends = 0
        try {
            const delivered = await retry.run({
                send: async () => { sends += 1; return { status: true, response: {} } },
                answer: async () => { if (sends === 1) throw brokenRead(); return true },
                refused: async () => {}
            })
            assert.equal(delivered, true)
            assert.equal(sends, 2, 'the client stays: the request is asked once more')
            assert.ok(logs.lines.warn.some(line => line.includes('非流式整体重试 (原因:')), 'the begun line is there')
            assert.ok(!logs.lines.warn.some(line => line.includes('不需要')), 'no client-left line')
        } finally {
            logs.restore()
        }
    })
})
