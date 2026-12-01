const { isJson, generateUUID } = require('../utils/tools.js')
const { createUsageObject, mergeUpstreamUsage, reportUsage } = require('../utils/precise-tokenizer.js')
const { sendChatRequest } = require('../utils/request.js')
const { buildContextPrefixKey } = require('../utils/context-prefix-cache.js')
const {
    stripToolCallResidue,
    TOOL_CALL_OPEN
} = require('../utils/tool-prompt.js')
const { stripAgentTags } = require('../utils/agent-turn.js')
const { createUpstreamResponseFilter } = require('../utils/sse.js')
const { watchClient, isClientGone, consumeWhileClientStays } = require('../utils/client-gone.js')
const { createWholeAnswerRetry } = require('../utils/whole-answer-retry.js')
const accountManager = require('../utils/account.js')
const config = require('../config/index.js')
const { logger } = require('../utils/logger')
const { createUpstreamDeltaNormalizer } = require('../utils/chat-helpers.js')
const {
    assertNoUpstreamFailure,
    describeUpstreamFailure,
    isRateLimitError,
    isWafChallengeError,
    noteRateLimitedAccount,
    unclassifiedFailure,
    openAIErrorShape,
    upstreamModelOf,
    assertAnswerIsNotDailyLimitNotice,
    createDailyLimitNoticeWatch,
    DailyLimitNoticeError,
    DAILY_LIMIT_NOTICE
} = require('../utils/upstream-error.js')
const { runOpenAIAgentTurn } = require('../utils/openai-agent-runtime.js')

const normalizeOpenAIFinishReason = (upstreamReason, upstreamCompleted) => {
    if (typeof upstreamReason === 'string' && upstreamReason.length > 0) {
        const aliases = {
            end_turn: 'stop',
            max_tokens: 'length',
            tool_use: 'tool_calls'
        }
        const normalized = aliases[upstreamReason] || upstreamReason
        const supported = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'function_call'])
        return supported.has(normalized) ? normalized : null
    }
    return upstreamCompleted ? 'stop' : null
}

const writeOpenAIStreamError = (res, message, code = 'upstream_incomplete', type = 'upstream_stream_error', retryAfterSeconds = null) => {
    const error = { message, type, code }
    // Gemelo de anthropic.js#writeAnthropicError: con las cabeceras ya enviadas no hay
    // Retry-After que poner, asi que la espera real viaja dentro del frame o se pierde.
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        error.retry_after = retryAfterSeconds
    }
    res.write(`data: ${JSON.stringify({ error })}\n\n`)
    res.write('data: [DONE]\n\n')
    if (typeof res.flush === 'function') res.flush()
    res.end()
}

/**
 * 设置响应头
 * @param {object} res - Express 响应对象
 * @param {boolean} stream - 是否流式响应
 */
const setResponseHeaders = (res, stream) => {
    try {
        if (stream) {
            res.set({
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            })
        } else {
            res.set({
                'Content-Type': 'application/json',
            })
        }
    } catch (e) {
        logger.error('处理聊天请求时发生错误', 'CHAT', '', e)
    }
}

/**
 * Since Qwen2API-0mj (2026-11-30): the text an answer is read by when the daily-limit notice is looked
 * for (utils/upstream-error.js#assertAnswerIsNotDailyLimitNotice). In the legacy mode the reasoning
 * travels inside the content, wrapped in <think>…</think> (the two handlers below): the wrapper is not
 * the answer. What comes after the closing tag is the answer and what sits between the tags is the
 * reasoning; with no closing tag the answer never came, and what followed the opening one is read as
 * the reasoning — so a notice that came in either channel is the notice all the same.
 * @param {string} content - The content of the answer as the client would get it
 * @param {string} [reasoning] - The reasoning of the new mode, which travels on its own
 * @returns {{answer: string, reasoning: string}}
 */
const answerForDailyLimitNotice = (content, reasoning = '') => {
    if (!config.legacyReasoningInContent) return { answer: content, reasoning }
    const text = String(content)
    const open = text.startsWith('<think>') ? '<think>'.length : 0
    const close = text.indexOf('</think>')
    if (close === -1) return { answer: '', reasoning: text.slice(open) }
    return { answer: text.slice(close + '</think>'.length), reasoning: text.slice(open, close) }
}

/** The recognizer of the notice (utils/upstream-error.js), asked of an answer as this controller holds it. */
const assertAnswerIsNotDailyLimitNoticeWhole = (content, reasoning, account, model) => {
    const whole = answerForDailyLimitNotice(content, reasoning)
    assertAnswerIsNotDailyLimitNotice(whole.answer, whole.reasoning, account, model)
}

const getImageMarkdownListFromDelta = (delta) => {
    // 常规聊天在触发 image_gen_tool 时，仅使用 image_list 中用于展示的图片链接
    const imageList = []
    const displayImages = delta?.extra?.image_list || []

    for (const item of displayImages) {
        if (item?.image) {
            imageList.push(`![image](${item.image})`)
        }
    }

    return imageList
}

const buildEmptyOutputRetryHint = () => [
    'Your previous reply produced no visible final answer or executable tool call.',
    `Continue the Agent task now. If any action remains, emit the required \`${TOOL_CALL_OPEN}\` block immediately with no preamble.`,
    'Only give a normal final answer when the task is actually complete; do not repeat hidden reasoning.'
].join(' ')

const appendRetryHintToRequestBody = (requestBody, hint) => {
    const messages = Array.isArray(requestBody?.messages)
        ? requestBody.messages.map(message => ({ ...message }))
        : []
    if (messages.length === 0) {
        messages.push({ role: 'user', content: hint })
    } else {
        const last = messages[messages.length - 1]
        if (typeof last.content === 'string') {
            last.content = `${last.content}\n\n# Tool-call retry\n${hint}`
        } else if (Array.isArray(last.content)) {
            const textPart = last.content.find(part => part?.type === 'text')
            if (textPart) {
                textPart.text = `${textPart.text || ''}\n\n# Tool-call retry\n${hint}`
            } else {
                last.content = [{ type: 'text', text: hint }, ...last.content]
            }
        }
    }
    return { ...requestBody, messages }
}

/**
 * 处理流式响应
 * @param {object} res - Express 响应对象
 * @param {object} response - 上游响应流
 * @param {boolean} enable_thinking - 是否启用思考模式
 * @param {boolean} enable_web_search - 是否启用网络搜索
 * @param {object} requestBody - 原始请求体，用于提取prompt信息
 * @param {object} [options] - 扩展选项
 * @param {boolean} [options.has_tools] - 是否走 Agent 工具处理器（是则不进入本函数）
 * @param {string|Object} [options.tool_choice] - OpenAI tool_choice 控制项
 */
/**
 * 安全累计 stats——任何异常都吞掉，不影响响应给客户端
 * @param {Object} account - 当前账户对象（含 email）
 * @param {Object} usage - { prompt_tokens, completion_tokens }
 */
const attributeChatUsage = (account, usage) => {
    if (!account || !account.email || !usage) return
    try {
        accountManager.accumulateStats(account.email, 'chat', {
            input: Number(usage.prompt_tokens) || 0,
            output: Number(usage.completion_tokens) || 0
        })
    } catch (e) {
        // 静默——stats 累计失败不应中断响应
    }
}

const writeOpenAIHttpError = (res, error = {}) => {
    const status = Number(error.status) || 502
    const message = error.message || '上游未能生成有效响应'
    const code = error.code || 'upstream_error'
    const type = error.type || (status === 429 ? 'rate_limit_error' : 'upstream_error')
    if (res.headersSent) {
        // A media transmision el status ya se fue: el `type` del frame es lo unico que le
        // queda al cliente para distinguir cuota de averia. Fuera de la cuota, el frame
        // conserva su etiqueta de siempre (`upstream_stream_error`, pinchada en
        // tests/agent-protocol.test.js:210 por su `code`).
        if (!res.writableEnded) {
            // La espera baja al frame por la misma razon que el `type`: la cabecera
            // Retry-After ya no existe en esta fase.
            writeOpenAIStreamError(
                res, message, code, error.type || 'upstream_stream_error', Number(error.retry_after) || null
            )
        }
        return
    }
    // Solo con una espera que mando el upstream de verdad (utils/upstream-error.js).
    if (Number(error.retry_after) > 0) res.set({ 'Retry-After': String(error.retry_after) })
    res.status(status)
    res.set({ 'Content-Type': 'application/json' })
    res.json({
        error: {
            message,
            type,
            code
        }
    })
}

/**
 * Traduce un fallo de upstream a la forma de cable de OpenAI. La cuota diaria agotada es
 * 429 `insufficient_quota` como en la API nativa — no un 502 `upstream_error`, con el que
 * un cliente agentico no puede distinguir "sin cuota" de "servidor roto" y reintenta
 * contra un muro. Gemelo: anthropic.js (429 `rate_limit_error`). La deteccion es unica,
 * en utils/upstream-error.js#describeUpstreamFailure.
 * @param {Error} error - Error capturado
 * @param {string} fallbackMessage - Mensaje cuando el error no trae `publicMessage`
 * @param {string} [fallbackCode] - `code` cuando el error no trae uno
 * @returns {{status: number, message: string, code: string, type?: string, retry_after?: number}}
 */
const upstreamErrorShape = (error, fallbackMessage, fallbackCode = 'upstream_error') => {
    // 529 es un status de Anthropic; en el cable OpenAI el adjunto caido es 503.
    // La traduccion al cable vive en utils/upstream-error.js#openAIErrorShape, junto a los dos
    // vocabularios: la comparten esta via, la de retorno y el runtime de agente.
    return openAIErrorShape(
        describeUpstreamFailure(error, 502, 503),
        error?.publicMessage || fallbackMessage,
        error?.code || fallbackCode
    )
}

const runWithProcessingHeartbeat = async (res, work, intervalMs = 15000) => {
    if (typeof res?.writeProcessing !== 'function') return work()
    const heartbeatMs = Math.max(1, Number(intervalMs) || 15000)
    const heartbeat = setInterval(() => {
        if (res.headersSent || res.writableEnded || res.destroyed) return
        try {
            // 102 是临时响应，不会提交最终状态码/响应头。这样既能保持长 thinking
            // 连接活跃，又能在门禁耗尽时返回真正的 HTTP 429/503。
            res.writeProcessing()
        } catch (_) {
            // 某些 HTTP/2/反代适配器不实现临时响应；跳过即可，不能改发 SSE 注释。
        }
    }, heartbeatMs)
    heartbeat.unref?.()
    try {
        return await work()
    } finally {
        clearInterval(heartbeat)
    }
}

const runWithSSEHeartbeat = async (res, work, intervalMs = 15000, beforeBeat = null) => {
    const heartbeatMs = Math.max(1, Number(intervalMs) || 15000)
    const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return
        try {
            // 用注释帧保活。注释不会进入 OpenAI delta，但能阻止反代在长 thinking 或纠正
            // attempt 期间把连接判为空闲。beforeBeat 先提交 SSE 首帧（延迟提交的上限）。
            if (typeof beforeBeat === 'function') beforeBeat()
            res.write(': qwen2api-agent-keepalive\n\n')
            if (typeof res.flush === 'function') res.flush()
        } catch (_) {
            // 客户端断开会由后续流消费/写入路径统一收敛。
        }
    }, heartbeatMs)
    heartbeat.unref?.()
    try {
        return await work()
    } finally {
        clearInterval(heartbeat)
    }
}

const normalizeAgentUsage = (attempt, requestBody, completionText) => {
    // attempt.upstreamUsage：runtime 逐帧累计的上游 usage（DashScope 命名已归一化；null = 没报）。
    // 只对上游没报的字段补本地估算。
    return reportUsage(attempt?.upstreamUsage ?? null, () => createUsageObject(requestBody?.messages || [], completionText), 'CHAT')
}

/**
 * Residuo de protocolo que TODAVÍA se puede pelar en la entrega.
 *
 * Lo que ya salió en vivo por el canal de contenido es irrecuperable, y borrarlo del buffer
 * rompería el descuento de handleOpenAIAgentStream (`bufferedContent.startsWith(...)`) y lo
 * duplicaría en el cliente: un residuo entregado una vez es mejor que la respuesta entera
 * entregada dos. Hoy ninguna ronda aceptada llega aquí con texto ya emitido y residuo a la
 * vez (el gate 422 corta antes), así que este filtro es defensa, no un camino vivo.
 */
const deliverableResidueSpans = (attempt, alreadyStreamed = 0) =>
    (attempt?.residueSpans || []).filter(span =>
        span && typeof span.text === 'string' && Number.isInteger(span.at) && span.at >= alreadyStreamed)

/**
 * Pelado de ENTREGA, gemelo literal de anthropic.js:2278.
 *
 * Orden obligatorio: primero el residuo por POSICIÓN —sobre el texto crudo, que es el
 * sistema de coordenadas en el que el parser registró los spans— y sólo después las
 * etiquetas de control. Al revés, quitar las etiquetas desplazaría los offsets y el residuo
 * sobreviviría (lo pinta el gemelo en anthropic-toolcall-salvage: "strip-before-tags keeps
 * offsets honest").
 *
 * Va DENTRO de la guarda `spans.length > 0` por la misma razón que en el gemelo ("零残渣轮
 * 逐字节保持今天的交付"): una ronda sin residuo se entrega byte a byte como hoy. Pelar
 * etiquetas siempre además rompería el descuento de handleOpenAIAgentStream —
 * `acceptedVisibleText.startsWith(streamedVisibleText)`— cuando una etiqueta anidada ya salió
 * en vivo SIN pelar, y el turno entero se reenviaría detrás de ella. Por eso los dos únicos
 * llamadores (el contenido y el descuento) comparten esta función: si divergen, se duplica.
 */
const peelDeliverableText = (rawText, spans) => {
    const text = String(rawText || '')
    if (!Array.isArray(spans) || spans.length === 0) return text
    return stripAgentTags(stripToolCallResidue(text, spans))
}

const prepareAgentOutput = async (attempt, enableThinking, enableWebSearch, { suppressVisibleText = false, residueSpans = null } = {}) => {
    let reasoning = String(attempt?.reasoning || '')
    // 工具调用旁的正文照常交付（OpenAI 允许 content 与 tool_calls 并存）：严格门禁下文本
    // 通道的调用到这里 visibleText 必为空白；原生晋升的回合带着调用前的正文过来 —— 除非
    // 门禁判定那段正文混着写坏的文本 [TOOL CALL]（suppressVisibleText），那就一个字节不发。
    //
    // 交付层剥残渣（与 anthropic.js:1501/:2164 同一层）：解析器**当场登记**的协议残渣按
    // 位置剥掉，绝不搜索 —— 围栏里引用同一个标记的文档不带 span，原样交付。检测输入
    // （attempt.visibleText）从未被碰过：malformed_protocol 重试仍照旧点火。
    const rawVisibleText = String(attempt?.visibleText || '')
    const spans = residueSpans || deliverableResidueSpans(attempt)
    const visibleText = suppressVisibleText ? '' : peelDeliverableText(rawVisibleText, spans)
    // Juicio de pureza de residuo (gemelo de anthropic.js:2269 `residueOnlyTurn`). El pelado
    // ya corrió, así que `visibleText` ES el texto que iría al cliente: si la ronda entera era
    // residuo condenado, lo que queda es vacío y esta ronda pertenece a la misma clase de
    // fallo que una con tool_errors → error, JAMÁS un 200 con `content: ""` (frozen matrix:
    // never an empty-content message / raw protocol never reaches a client). Se exige que el
    // texto PRE-pelado tuviera cuerpo: así el veredicto culpa al pelado y no se solapa con las
    // rondas que ya estaban vacías por otras razones, que tienen su propio camino.
    const residueOnly = !suppressVisibleText &&
        spans.length > 0 &&
        !(attempt?.toolCalls?.length > 0) &&
        !!rawVisibleText.trim() &&
        !visibleText.trim()
    let content = attempt?.toolCalls?.length > 0 && !visibleText.trim() ? '' : visibleText

    if (attempt?.webSearchInfo) {
        const table = await accountManager.generateMarkdownTable(attempt.webSearchInfo, config.searchInfoMode)
        if (enableThinking && reasoning) reasoning = `${table}\n\n${reasoning}`
        else if (enableWebSearch && config.searchInfoMode === 'text') {
            content = `${content}${content ? '\n\n' : ''}---\n${table}`
        }
    }

    if (config.legacyReasoningInContent && reasoning) {
        content = `<think>\n\n${reasoning}\n\n</think>${content ? `\n${content}` : ''}`
        reasoning = ''
    }
    return { reasoning, content, residueOnly }
}

/**
 * Error de entrega para la ronda 100% residuo. Misma clase de fallo que el gemelo
 * (anthropic.js:2307 -> 502 `invalid_tool_call_error`), con la forma que este camino ya usa:
 * `writeOpenAIHttpError` emite JSON si aun no salieron cabeceras y un evento de error SSE si
 * ya salieron -- el mismo mecanismo por el que viaja el 422 del gate.
 */
const RESIDUE_ONLY_DETAIL = '整轮内容只有协议残渣，剥离后为空'
const writeResidueOnlyError = (res, label) => {
    logger.warn(
        `OpenAI ${label} Agent 工具协议失败，放弃交付 (${RESIDUE_ONLY_DETAIL})`,
        'AGENT'
    )
    writeOpenAIHttpError(res, {
        status: 502,
        message: `上游返回了残缺、非法或不存在的工具调用 (${RESIDUE_ONLY_DETAIL})`,
        code: 'invalid_tool_call'
    })
}

const handleOpenAIAgentStream = async (
    res,
    response,
    enableThinking,
    enableWebSearch,
    requestBody,
    options
) => {
    setResponseHeaders(res, true)
    const messageId = generateUUID()
    const created = Math.round(Date.now() / 1000)
    const writeChunk = (delta) => {
        res.write(`data: ${JSON.stringify({
            id: `chatcmpl-${messageId}`,
            object: 'chat.completion.chunk',
            created,
            choices: [{ index: 0, delta, finish_reason: null }]
        })}\n\n`)
        if (typeof res.flush === 'function') res.flush()
    }
    // SSE 首帧（role 单独一块）在上游第一帧通过校验时提交，不等整个 attempt 收完；
    // 裸正文/工具调用仍由下方门禁缓冲，安全思考与已确认的正文按上游节奏增量输出。
    // Compromiso perezoso: si el primer frame de Qwen es un chat challenge o la cuota, la
    // respuesta sigue libre y sale un 503/429 real con Retry-After en vez de un frame de error.
    let committed = false
    const commitStream = () => {
        if (committed) return
        committed = true
        if (typeof res.flushHeaders === 'function') res.flushHeaders()
        writeChunk({ role: 'assistant' })
    }
    const writeDelta = (delta) => {
        if (!delta || Object.keys(delta).length === 0) return
        commitStream()
        writeChunk(delta)
    }

    const liveReasoningByAttempt = new Map()
    const onReasoningDelta = enableThinking && !config.legacyReasoningInContent
        ? async (text, metadata = {}) => {
            const attemptNumber = Math.max(1, Number(metadata.attemptNumber) || 1)
            if (!liveReasoningByAttempt.has(attemptNumber)) {
                liveReasoningByAttempt.set(attemptNumber, '')
            }
            if (text) {
                liveReasoningByAttempt.set(
                    attemptNumber,
                    `${liveReasoningByAttempt.get(attemptNumber)}${text}`
                )
                writeDelta({ reasoning_content: text })
            }
        }
        : null
    const onContentDelta = !config.legacyReasoningInContent
        ? async (text) => {
            if (text) writeDelta({ content: text })
        }
        : null

    let runtime
    try {
        runtime = await runWithSSEHeartbeat(
            res,
            () => runOpenAIAgentTurn(response, {
                ...options,
                requestBody,
                sendChatRequest: options.sendChatRequest || sendChatRequest,
                on_reasoning_delta: onReasoningDelta,
                on_content_delta: onContentDelta,
                on_upstream_frame: commitStream
            }),
            options.agent_processing_heartbeat_ms,
            commitStream
        )
    } catch (error) {
        // The client went away and the upstream was closed for it: nothing failed.
        if (isClientGone(error)) return
        // Since Qwen2API-6qx (2026-11-29): a stream that died before its first byte reached the client is the
        // request's whole retry to make, and making it is the caller's (utils/whole-answer-retry.js) — as in the
        // handler of a whole answer below. Asked of the retry first: wants() is false once anything was written.
        // Since Qwen2API-0mj (2026-11-30): the daily-limit notice does not get the request's retry here either —
        // its switch to another account is the runtime's own, made inside the turn; and by the time its error
        // comes out the stream is committed (the notice's first frame committed it), which wants() reads.
        // Since Qwen2API-jy9: the switches are as many as the request has left for the notice (the runtime asks
        // the same retry), and they are the runtime's own still.
        if (options.wholeAnswerRetry?.wants(error)) throw error
        logger.error('OpenAI Agent 回合处理失败', 'AGENT', '', error)
        if (!error.accountFailureRecorded) {
            noteRateLimitedAccount(error, error.failedAccountEmail ? { email: error.failedAccountEmail } : options.currentAccount, upstreamModelOf(requestBody))
        }
        // Solo el chat challenge y la cuota salen como status real sin compromiso previo; el
        // resto conserva el frame de error de siempre (no un 5xx que los SDK reintentan).
        if (!isWafChallengeError(error) && !isRateLimitError(error)) commitStream()
        writeOpenAIHttpError(res, upstreamErrorShape(
            error, '上游 Agent 回合处理失败', 'upstream_stream_error'
        ))
        return
    }
    commitStream()
    if (!runtime.ok) {
        writeOpenAIHttpError(res, runtime.error)
        return
    }

    const { attempt, finishReason, suppressVisibleText } = runtime
    const streamedVisibleText = String(attempt.streamedVisibleText || '')
    // Un único juego de spans para el contenido y para el descuento de abajo: si se pelara
    // el buffer contra un `acceptedVisibleText` sin pelar, el `startsWith` fallaría y el
    // turno entero se reenviaría detrás de lo ya emitido.
    const residueSpans = deliverableResidueSpans(attempt, streamedVisibleText.length)
    const output = await prepareAgentOutput(attempt, enableThinking, enableWebSearch, { suppressVisibleText, residueSpans })
    // Gemelo de la guarda no-streaming: la ronda entera era residuo condenado y el pelado la
    // dejó vacía → falla, no un `finish_reason: stop` sin un solo delta de contenido. Sólo
    // cuando NADA salió aún por el canal de contenido: si ya se emitió texto en vivo, el
    // cliente tiene media respuesta y el 422 del gate es quien cubre ese caso.
    if (output.residueOnly && !streamedVisibleText) {
        writeResidueOnlyError(res, '流式')
        return
    }
    let bufferedReasoning = output.reasoning
    const acceptedReasoningWasStreamed = liveReasoningByAttempt.has(runtime.attempts)
    const rawAcceptedReasoning = String(attempt.reasoning || '')
    if (acceptedReasoningWasStreamed && rawAcceptedReasoning && bufferedReasoning.endsWith(rawAcceptedReasoning)) {
        // 已实时发送的安全思考不能在门禁通过后再重复回放。若前面附加了搜索表格，
        // 只补发这一段派生前缀。
        bufferedReasoning = bufferedReasoning.slice(0, -rawAcceptedReasoning.length)
    }

    let bufferedContent = output.content
    const acceptedVisibleText = peelDeliverableText(attempt.visibleText, residueSpans)
    if (
        streamedVisibleText &&
        acceptedVisibleText.startsWith(streamedVisibleText) &&
        bufferedContent.startsWith(acceptedVisibleText)
    ) {
        // 正式回复的包装体已经按上游节奏实时发送，只补发极少数尚未发送的尾部，
        // 以及门禁通过后追加的搜索信息等派生内容。
        bufferedContent = `${acceptedVisibleText.slice(streamedVisibleText.length)}${bufferedContent.slice(acceptedVisibleText.length)}`
    } else if (streamedVisibleText && finishReason !== 'stop' && attempt.streamedControlState?.opened) {
        // length/content_filter 等中止发生在包装闭合前时，不能把带控制标签的原始
        // 缓冲再次作为正文回放；已发送的安全正文由对应 finish_reason 正常收尾。
        bufferedContent = ''
    }

    if (bufferedReasoning) writeDelta({ reasoning_content: bufferedReasoning })
    if (bufferedContent) writeDelta({ content: bufferedContent })

    const ARG_CHUNK_SIZE = 32
    for (const call of attempt.toolCalls || []) {
        writeDelta({
            tool_calls: [{
                index: call.index,
                id: call.id,
                type: 'function',
                function: { name: call.function.name, arguments: '' }
            }]
        })
        const args = call.function.arguments || '{}'
        for (let offset = 0; offset < args.length; offset += ARG_CHUNK_SIZE) {
            writeDelta({
                tool_calls: [{
                    index: call.index,
                    function: { arguments: args.slice(offset, offset + ARG_CHUNK_SIZE) }
                }]
            })
        }
    }
    const completionText = `${output.reasoning}${output.content}${JSON.stringify(attempt.toolCalls || [])}`
    const usage = normalizeAgentUsage(attempt, requestBody, completionText)
    attributeChatUsage(runtime.currentAccount || options.currentAccount, usage)
    res.write(`data: ${JSON.stringify({
        id: `chatcmpl-${messageId}`,
        object: 'chat.completion.chunk',
        created,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
    })}\n\n`)
    res.write(`data: ${JSON.stringify({
        id: `chatcmpl-${messageId}`,
        object: 'chat.completion.chunk',
        created,
        choices: [],
        usage
    })}\n\n`)
    res.write('data: [DONE]\n\n')
    if (typeof res.flush === 'function') res.flush()
    res.end()
    // The stream was delivered to its end (utils/whole-answer-retry.js).
    return true
}

const handleOpenAIAgentNonStream = async (
    res,
    response,
    enableThinking,
    enableWebSearch,
    model,
    requestBody,
    options
) => {
    let runtime
    try {
        runtime = await runWithProcessingHeartbeat(
            res,
            () => runOpenAIAgentTurn(response, {
                ...options,
                requestBody,
                sendChatRequest: options.sendChatRequest || sendChatRequest
            }),
            options.agent_processing_heartbeat_ms
        )
    } catch (error) {
        // The client went away and the upstream was closed for it: nothing failed.
        if (isClientGone(error)) return
        // Since Qwen2API-jk9 (2026-11-27): an answer that broke while it was read, before a byte of it reached
        // the client, is the request's whole retry to make, and making it is the caller's
        // (utils/whole-answer-retry.js): it sends the request again and calls this again on the new answer, the
        // turn read from its first frame. Only such a break is let out — of a round's answer as it was read;
        // never a call refused on a correcting round of this turn's, whatever the word on it — and only while
        // the request still has its retry. Every other failure is answered below, as before.
        // Since Qwen2API-0mj (2026-11-30): not for the daily-limit notice — its switches to other accounts
        // are the runtime's own, made inside the turn (as many as the request has left for the notice since
        // Qwen2API-jy9); the request's retry is not one more.
        if (!(error instanceof DailyLimitNoticeError) && options.wholeAnswerRetry?.wants(error)) throw error
        logger.error('OpenAI 非流式 Agent 回合处理失败', 'AGENT', '', error)
        if (!error.accountFailureRecorded) {
            noteRateLimitedAccount(error, error.failedAccountEmail ? { email: error.failedAccountEmail } : options.currentAccount, upstreamModelOf(requestBody))
        }
        writeOpenAIHttpError(res, upstreamErrorShape(error, '上游 Agent 回合处理失败'))
        return
    }
    if (!runtime.ok) {
        writeOpenAIHttpError(res, runtime.error)
        return
    }

    setResponseHeaders(res, false)
    const { attempt, finishReason, suppressVisibleText } = runtime
    const output = await prepareAgentOutput(attempt, enableThinking, enableWebSearch, { suppressVisibleText })
    // Un turno cuyo cuerpo entero era residuo condenado no tiene nada que entregar: 502 de la
    // misma clase que el gemelo (anthropic.js:2269), nunca un 200 con `content: ""`.
    if (output.residueOnly) {
        writeResidueOnlyError(res, '非流式')
        return
    }
    const assistantMessage = {
        role: 'assistant',
        content: output.content || (attempt.toolCalls.length > 0 ? null : '')
    }
    if (output.reasoning) assistantMessage.reasoning_content = output.reasoning
    if (attempt.toolCalls.length > 0) {
        assistantMessage.tool_calls = attempt.toolCalls.map(call => ({
            id: call.id,
            type: 'function',
            function: { ...call.function }
        }))
    }
    const completionText = `${output.reasoning}${output.content}${JSON.stringify(attempt.toolCalls || [])}`
    const usage = normalizeAgentUsage(attempt, requestBody, completionText)
    attributeChatUsage(runtime.currentAccount || options.currentAccount, usage)
    res.json({
        id: `chatcmpl-${generateUUID()}`,
        object: 'chat.completion',
        created: Math.round(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: assistantMessage, finish_reason: finishReason }],
        usage
    })
    // Since Qwen2API-jk9 (2026-11-27): the answer was delivered. It is what the whole retry goes by to tell
    // its second request's answer from a failure this answered on the way (utils/whole-answer-retry.js).
    return true
}

const handleStreamResponse = async (res, response, enable_thinking, enable_web_search, requestBody = null, options = {}) => {
    if (options.has_tools) {
        return handleOpenAIAgentStream(
            res,
            response,
            enable_thinking,
            enable_web_search,
            requestBody,
            options
        )
    }
    try {
        const message_id = generateUUID()
        let web_search_info = null
        let thinking_start = false
        let thinking_end = false
        const normalizeDelta = createUpstreamDeltaNormalizer()
        const acceptUpstreamFrame = createUpstreamResponseFilter()
        let emittedImageMarkdownSet = new Set()
        let pendingImageMarkdownList = []

        const requestSender = options.sendChatRequest || sendChatRequest
        // Since Qwen2API-jjw (2026-12-01): the accounts whose session refused this request so far, for a resend of this
        // handler's to pass over (utils/whole-answer-retry.js#refusedSessions). The resend takes an account itself, and
        // the rotator hands back the least recently used one — the account that refused a moment ago, once the whole
        // retry switched the request away from it: asked again, it refused again, and the client got the 502 of the
        // refusal. Nothing when there are none: the options travel as they always did.
        const passOver = () => {
            const refused = options.wholeAnswerRetry?.refusedSessions?.() || []
            return refused.length ? { excludeEmails: [...refused] } : {}
        }
        let upstreamFinishReason = null
        let upstreamCompleted = false
        let upstreamEventCount = 0

        // Token消耗量统计
        let totalTokens = {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0
        }
        let upstreamUsage = null // 上游逐帧累计的 usage（DashScope 命名已归一化；null = 还没报）
        let completionContent = '' // 收集完整的回复内容用于token估算
        let visibleContent = ''
        // Since Qwen2API-0mj (2026-11-30): the reasoning of the answer, for the daily-limit notice read
        // when the stream is over — an answer with no text at all is judged by it (isDailyLimitNoticeAnswer).
        let reasoningText = ''

        // Since Qwen2API-0mj (2026-11-30): the text of the answer is held back while it is still the start of
        // qwen's daily-limit notice (utils/upstream-error.js#createDailyLimitNoticeWatch), so that an answer
        // that turns out to be the notice never reaches the client, and the response stays free to be asked
        // again on another account. Decided by settleDailyLimitNotice when the answer is over.
        let noticeWatch = createDailyLimitNoticeWatch()

        // 提取prompt文本用于token估算
        let promptText = ''
        if (requestBody && requestBody.messages) {
            promptText = requestBody.messages.map(msg => {
                if (typeof msg.content === 'string') {
                    return msg.content
                } else if (Array.isArray(msg.content)) {
                    return msg.content.map(item => item.text || '').join('')
                }
                return ''
            }).join('\n')
        }

        /**
         * 写一个标准 OpenAI 文本增量
         * @param {string} text - 文本内容
         */
        const writeContentDelta = (text) => {
            if (!text) return
            // Since Qwen2API-0mj (2026-11-30): null while the text is held back as a possible start of the
            // daily-limit notice; otherwise everything to write now — what was held and this piece, in order.
            const out = noticeWatch.push(text)
            if (out === null) return
            visibleContent += out
            res.write(`data: ${JSON.stringify({
                "id": `chatcmpl-${message_id}`,
                "object": "chat.completion.chunk",
                "created": Math.round(new Date().getTime() / 1000),
                "choices": [
                    {
                        "index": 0,
                        "delta": { "content": out },
                        "finish_reason": null
                    }
                ]
            })}\n\n`)
        }

        /**
         * Since Qwen2API-0mj (2026-11-30): the answer is over — what the watch held back is decided.
         * Not the notice: the text is written now, whole and unchanged, and the answer goes on as before.
         * The notice: the pair "account + model" is put out of rotation and the error is thrown, before a
         * byte of it reached the client.
         * @param {Object|null} account - 本次答复的账户
         */
        const settleDailyLimitNotice = (account) => {
            const { notice, held } = noticeWatch.end()
            if (!notice && held) writeContentDelta(held)
            if (notice) assertAnswerIsNotDailyLimitNotice(DAILY_LIMIT_NOTICE, '', account, upstreamModelOf(requestBody))
        }

        /**
         * 写一个推理增量（DeepSeek-R1 风格 reasoning_content 字段）
         * @param {string} text - 推理文本
         */
        const writeReasoningDelta = (text) => {
            if (!text) return
            res.write(`data: ${JSON.stringify({
                "id": `chatcmpl-${message_id}`,
                "object": "chat.completion.chunk",
                "created": Math.round(new Date().getTime() / 1000),
                "choices": [
                    {
                        "index": 0,
                        "delta": { "reasoning_content": text },
                        "finish_reason": null
                    }
                ]
            })}\n\n`)
        }

        /**
         * 处理一个 SSE data 段（已剥离 'data: ' 前缀）
         * @param {string} dataContent - 原始 data 段
         */
        const processSSEPayload = async (dataContent, upstreamResponse) => {
            const decodeJson = isJson(dataContent) ? JSON.parse(dataContent) : null
            if (decodeJson === null) return
            assertNoUpstreamFailure(decodeJson, upstreamResponse)
            // 丢弃其余候选回答的帧：上游多路并发会让内容重复
            if (!acceptUpstreamFrame(decodeJson)) return

            // Qwen 的 usage 用 DashScope 命名（input_tokens/output_tokens），每个 typing 帧带累计值
            upstreamUsage = mergeUpstreamUsage(upstreamUsage, decodeJson.usage)

            if (!decodeJson.choices || decodeJson.choices.length === 0) return

            const choice = decodeJson.choices[0]
            const reportedFinishReason = choice.finish_reason ?? choice.delta?.finish_reason
            if (reportedFinishReason !== undefined && reportedFinishReason !== null) {
                upstreamFinishReason = reportedFinishReason
            }

            const delta = choice.delta || {}
            if (delta && delta.name === 'web_search') {
                web_search_info = delta.extra.web_search_info
            }

            const imageMarkdownList = getImageMarkdownListFromDelta(delta)
            if (imageMarkdownList.length > 0) {
                const newImageMarkdownList = imageMarkdownList.filter(item => !emittedImageMarkdownSet.has(item))

                if (thinking_start && !thinking_end) {
                    for (const imageMarkdown of newImageMarkdownList) {
                        if (!pendingImageMarkdownList.includes(imageMarkdown)) {
                            pendingImageMarkdownList.push(imageMarkdown)
                        }
                    }
                } else if (newImageMarkdownList.length > 0) {
                    const imageContent = `${newImageMarkdownList.join('\n\n')}\n\n`
                    completionContent += imageContent
                    newImageMarkdownList.forEach(item => emittedImageMarkdownSet.add(item))
                    writeContentDelta(imageContent)
                }
            }

            // 兼容 think / thinking_summary；summary 内容来自 extra
            const normalized = normalizeDelta(delta)
            if (!normalized) {
                return
            }
            // 后续逻辑统一用 phase=think|answer
            delta.phase = normalized.phase
            let content = normalized.content
            completionContent += content
            if (delta.phase === 'think') reasoningText += content

            if (config.legacyReasoningInContent) {
                // 旧版：推理以 <think>...</think> 包裹并入 content
                if (delta.phase === 'think' && !thinking_start) {
                    thinking_start = true
                    if (web_search_info) {
                        content = `<think>\n\n${await accountManager.generateMarkdownTable(web_search_info, config.searchInfoMode)}\n\n${content}`
                    } else {
                        content = `<think>\n\n${content}`
                    }
                }
                if (delta.phase === 'answer' && !thinking_end && thinking_start) {
                    thinking_end = true
                    if (pendingImageMarkdownList.length > 0) {
                        const pendingImageContent = `${pendingImageMarkdownList.join('\n\n')}\n\n`
                        content = `\n\n</think>\n${pendingImageContent}${content}`
                        completionContent += pendingImageContent
                        pendingImageMarkdownList.forEach(item => emittedImageMarkdownSet.add(item))
                        pendingImageMarkdownList = []
                    } else {
                        content = `\n\n</think>\n${content}`
                    }
                }

                writeContentDelta(content)
                return
            }

            // 新版（默认）：推理走 reasoning_content，content 仅为回复正文
            if (delta.phase === 'think') {
                if (!thinking_start) {
                    thinking_start = true
                    if (web_search_info) {
                        const webSearchTable = await accountManager.generateMarkdownTable(web_search_info, config.searchInfoMode)
                        content = `${webSearchTable}\n\n${content}`
                    }
                }
                writeReasoningDelta(content)
                return
            }

            // delta.phase === 'answer'：首次进入 answer 时结束思考，并冲刷 think 阶段缓存的图片
            if (!thinking_end && thinking_start) {
                thinking_end = true
                if (pendingImageMarkdownList.length > 0) {
                    const pendingImageContent = `${pendingImageMarkdownList.join('\n\n')}\n\n`
                    completionContent += pendingImageContent
                    pendingImageMarkdownList.forEach(item => emittedImageMarkdownSet.add(item))
                    pendingImageMarkdownList = []
                    content = `${pendingImageContent}${content}`
                }
            }
            writeContentDelta(content)
        }

        /**
         * 把一个上游响应流接入解析与转发管线，等其结束
         * @param {object} upstreamResponse - axios stream 响应
         * @returns {Promise<void>} 流处理完成的 Promise
         */
        const pipeUpstream = async (upstreamResponse) => {
            const result = await consumeWhileClientStays(upstreamResponse, async (frame) => {
                if (!frame.data || frame.data.trim() === '[DONE]') return
                try {
                    await processSSEPayload(frame.data, upstreamResponse)
                } catch (error) {
                    logger.error('流式数据处理错误', 'CHAT', '', error)
                    throw error
                }
            }, { client: options.client })
            upstreamCompleted = result.completed
            upstreamEventCount = result.eventCount
        }

        await pipeUpstream(response)

        // Since Qwen2API-0mj (2026-11-30): what the watch held back is decided first — a start of the notice
        // that is not the notice is written whole — and then the answer is read as a whole one is: qwen's
        // daily-limit notice is the limit, not an answer. The pair "account + model" is put out of rotation,
        // and the catch below asks for the retry on another account or answers the quota's error.
        settleDailyLimitNotice(options.currentAccount)
        assertAnswerIsNotDailyLimitNoticeWhole(visibleContent, reasoningText, options.currentAccount, upstreamModelOf(requestBody))

        // 空回合补偿：只有思考、没有正文时自动重试一次。
        // Con herramientas la peticion no llega aqui — entra por el handler de agente en el
        // despacho de arriba — asi que este camino ya no tiene parser ni acumulador que
        // reconstruir por intento.
        const needsEmptyOutputRetry = !!(
            !visibleContent.trim() &&
            !['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason)
        )
        if (needsEmptyOutputRetry) {
            const retryBody = appendRetryHintToRequestBody(requestBody, buildEmptyOutputRetryHint())
            logger.warn('Agent 首次响应没有正文或工具调用，进行一次补偿重试', 'CHAT')
            try {
                // Mismas opciones que la peticion original: sin ellas el reenvio no puede
                // compactar ni reutilizar el prefijo de historial y quema un parse mas.
                const retryResp = await requestSender(retryBody, {
                    ...options.upstreamOptions,
                    ...passOver()
                })
                if (retryResp.status && retryResp.response) {
                    upstreamFinishReason = null
                    noticeWatch = createDailyLimitNoticeWatch()
                    await pipeUpstream(retryResp.response)
                    settleDailyLimitNotice(retryResp.currentAccount || options.currentAccount)
                    assertAnswerIsNotDailyLimitNoticeWhole(visibleContent, reasoningText,
                        retryResp.currentAccount || options.currentAccount, upstreamModelOf(requestBody))
                }
            } catch (e) {
                // The client went away and the upstream was closed for it: nothing failed.
                if (isClientGone(e)) throw e
                logger.error('Agent 补偿重试失败', 'CHAT', '', e)
                if (e.publicMessage) throw e
            }
        }

        if (!visibleContent.trim() &&
            !['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason)) {
            writeOpenAIStreamError(res, '上游重试后仍未返回正文或工具调用', 'upstream_empty_output')
            return
        }

        const finishReason = normalizeOpenAIFinishReason(upstreamFinishReason, upstreamCompleted)
        if (!finishReason) {
            const detail = upstreamEventCount === 0 ? '上游未返回任何 SSE 事件' : '上游流在结束标记前断开'
            writeOpenAIStreamError(res, detail, 'upstream_incomplete')
            return
        }

        // 处理最终的搜索信息
        // 旧版：维持原行为（outThink 关闭或未思考时把搜索表格追加到 content 末尾）
        // 新版：搜索表格已在 think 阶段写入 reasoning_content，思考开启时不再追加到 content，避免重复
        const appendSearchToContent = config.legacyReasoningInContent
            ? (config.outThink === false || !enable_thinking)
            : !enable_thinking
        if (appendSearchToContent && web_search_info && config.searchInfoMode === "text") {
            const webSearchTable = await accountManager.generateMarkdownTable(web_search_info, "text")
            writeContentDelta(`\n\n---\n${webSearchTable}`)
        }

        // 计算最终的token使用量：只对上游没报的字段补本地估算
        totalTokens = reportUsage(upstreamUsage, () => createUsageObject(requestBody?.messages || promptText, completionContent), 'CHAT')

        // Daily stats 累计——一次性归属到主请求账户
        // 注：tool_choice=required retry 走的可能是另一个账户，但 retry 路径罕见，
        // 全归属主账户是可接受的精度损失（PR #3wg.1 epic notes 已记）
        attributeChatUsage(options.currentAccount, totalTokens)

        res.write(`data: ${JSON.stringify({
            "id": `chatcmpl-${message_id}`,
            "object": "chat.completion.chunk",
            "created": Math.round(new Date().getTime() / 1000),
            "choices": [
                {
                    "index": 0,
                    "delta": {},
                    "finish_reason": finishReason
                }
            ]
        })}\n\n`)

        res.write(`data: ${JSON.stringify({
            "id": `chatcmpl-${message_id}`,
            "object": "chat.completion.chunk",
            "created": Math.round(new Date().getTime() / 1000),
            "choices": [],
            "usage": totalTokens
        })}\n\n`)

        res.write(`data: [DONE]\n\n`)
        res.end()
        // The stream was delivered to its end. It is what the whole retry goes by to tell its second
        // request's answer from a failure this answered on the way (utils/whole-answer-retry.js).
        return true
    } catch (error) {
        // The client went away and the upstream was closed for it: nothing failed,
        // and there is nobody to answer with an error.
        if (isClientGone(error)) return
        // Since Qwen2API-6qx (2026-11-29): a stream that died before its first byte reached the client is the
        // request's whole retry to make, and making it is the caller's (utils/whole-answer-retry.js): it sends
        // the request again and calls this again on the new answer. Asked of the retry first — wants() is false
        // once anything was written — so a break it takes is no failure to log. Every other failure, and every
        // break after the stream began, is answered below, as before.
        if (options.wholeAnswerRetry?.wants(error)) throw error
        logger.error('聊天处理错误', 'CHAT', '', error)
        // Cuota agotada -> 429 `insufficient_quota`; adjunto caido o chat challenge -> 503
        // `upstream_unavailable` (529 es de Anthropic); cualquier otro fallo conserva su
        // etiqueta de siempre. Deteccion unica en utils/upstream-error.js; la forma, en
        // upstreamErrorShape (la misma que el modo agente).
        const failure = describeUpstreamFailure(error, 502, 503)
        const shape = upstreamErrorShape(error, '上游流式传输失败', 'upstream_stream_error')
        // An error that says its account was already marked (the daily-limit notice:
        // utils/upstream-error.js#noteDailyLimitNotice) marks nobody again.
        if (!error.accountFailureRecorded) {
            noteRateLimitedAccount(error, options.currentAccount, upstreamModelOf(requestBody))
        }
        if (res.headersSent) {
            if (!res.writableEnded) {
                writeOpenAIStreamError(
                    res,
                    shape.message,
                    failure.rateLimited || failure.overloaded || error.publicMessage ? shape.code : 'upstream_stream_error',
                    shape.type || 'upstream_stream_error',
                    failure.retryAfter
                )
            }
        } else {
            writeOpenAIHttpError(res, { type: 'upstream_stream_error', ...shape })
        }
    }
}

/**
 * 处理非流式响应（从流式数据累积完整响应）
 * @param {object} res - Express 响应对象
 * @param {object} response - 上游响应流
 * @param {boolean} enable_thinking - 是否启用思考模式
 * @param {boolean} enable_web_search - 是否启用网络搜索
 * @param {string} model - 模型名称
 * @param {object} requestBody - 原始请求体，用于提取prompt信息
 * @param {object} [options] - 扩展选项
 * @param {boolean} [options.has_tools] - 是否走 Agent 工具处理器（是则不进入本函数）
 */
const handleNonStreamResponse = async (res, response, enable_thinking, enable_web_search, model, requestBody = null, options = {}) => {
    if (options.has_tools) {
        return handleOpenAIAgentNonStream(
            res,
            response,
            enable_thinking,
            enable_web_search,
            model,
            requestBody,
            options
        )
    }
    try {
        let fullContent = ''
        let fullReasoning = '' // 新版模式下累积的推理内容（reasoning_content）
        let web_search_info = null
        let thinking_start = false
        let thinking_end = false
        const normalizeDelta = createUpstreamDeltaNormalizer()
        const acceptUpstreamFrame = createUpstreamResponseFilter()
        let appendedImageMarkdownSet = new Set()
        let pendingImageMarkdownList = []

        const requestSender = options.sendChatRequest || sendChatRequest
        // Since Qwen2API-jjw (2026-12-01): the accounts whose session refused this request so far, for a resend of this
        // handler's to pass over (utils/whole-answer-retry.js#refusedSessions). The resend takes an account itself, and
        // the rotator hands back the least recently used one — the account that refused a moment ago, once the whole
        // retry switched the request away from it: asked again, it refused again, and the client got the 502 of the
        // refusal. Nothing when there are none: the options travel as they always did.
        const passOver = () => {
            const refused = options.wholeAnswerRetry?.refusedSessions?.() || []
            return refused.length ? { excludeEmails: [...refused] } : {}
        }
        let upstreamFinishReason = null
        let upstreamCompleted = false
        let upstreamEventCount = 0

        // Token消耗量统计
        let totalTokens = {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0
        }
        let upstreamUsage = null // 上游逐帧累计的 usage（DashScope 命名已归一化；null = 还没报）

        // 提取prompt文本用于token估算
        let promptText = ''
        if (requestBody && requestBody.messages) {
            promptText = requestBody.messages.map(msg => {
                if (typeof msg.content === 'string') {
                    return msg.content
                } else if (Array.isArray(msg.content)) {
                    return msg.content.map(item => item.text || '').join('')
                }
                return ''
            }).join('\n')
        }

        /**
         * 把一个上游响应流读完并累积到 fullContent
         * @param {object} upstreamResponse - axios stream 响应
         * @returns {Promise<void>} 流处理完成的 Promise
         */
        const processAccumulatedPayload = async (dataContent, upstreamResponse) => {
            const decodeJson = isJson(dataContent) ? JSON.parse(dataContent) : null
            if (decodeJson === null) return
            assertNoUpstreamFailure(decodeJson, upstreamResponse)
            // 丢弃其余候选回答的帧：上游多路并发会让内容重复
            if (!acceptUpstreamFrame(decodeJson)) return

            // Qwen 的 usage 用 DashScope 命名（input_tokens/output_tokens），每个 typing 帧带累计值
            upstreamUsage = mergeUpstreamUsage(upstreamUsage, decodeJson.usage)
            if (!decodeJson.choices || decodeJson.choices.length === 0) return

            const choice = decodeJson.choices[0]
            const reportedFinishReason = choice.finish_reason ?? choice.delta?.finish_reason
            if (reportedFinishReason !== undefined && reportedFinishReason !== null) {
                upstreamFinishReason = reportedFinishReason
            }
            const delta = choice.delta || {}
            if (delta.name === 'web_search') {
                web_search_info = delta.extra?.web_search_info
            }

            const imageMarkdownList = getImageMarkdownListFromDelta(delta)
            if (imageMarkdownList.length > 0) {
                const newImageMarkdownList = imageMarkdownList.filter(it => !appendedImageMarkdownSet.has(it))
                if (thinking_start && !thinking_end) {
                    for (const imageMarkdown of newImageMarkdownList) {
                        if (!pendingImageMarkdownList.includes(imageMarkdown)) pendingImageMarkdownList.push(imageMarkdown)
                    }
                } else if (newImageMarkdownList.length > 0) {
                    fullContent += `${newImageMarkdownList.join('\n\n')}\n\n`
                    newImageMarkdownList.forEach(it => appendedImageMarkdownSet.add(it))
                }
            }

            const normalized = normalizeDelta(delta)
            if (!normalized) return
            delta.phase = normalized.phase
            let content = normalized.content

            if (config.legacyReasoningInContent) {
                if (delta.phase === 'think' && !thinking_start) {
                    thinking_start = true
                    if (web_search_info) {
                        const webSearchTable = await accountManager.generateMarkdownTable(web_search_info, config.searchInfoMode)
                        content = `<think>\n\n${webSearchTable}\n\n${content}`
                    } else {
                        content = `<think>\n\n${content}`
                    }
                }
                if (delta.phase === 'answer' && !thinking_end && thinking_start) {
                    thinking_end = true
                    if (pendingImageMarkdownList.length > 0) {
                        content = `\n\n</think>\n${pendingImageMarkdownList.join('\n\n')}\n\n${content}`
                        pendingImageMarkdownList.forEach(it => appendedImageMarkdownSet.add(it))
                        pendingImageMarkdownList = []
                    } else {
                        content = `\n\n</think>\n${content}`
                    }
                }
                fullContent += content
            } else if (delta.phase === 'think') {
                if (!thinking_start && web_search_info) {
                    const webSearchTable = await accountManager.generateMarkdownTable(web_search_info, config.searchInfoMode)
                    content = `${webSearchTable}\n\n${content}`
                }
                thinking_start = true
                fullReasoning += content
            } else {
                if (!thinking_end && thinking_start) {
                    thinking_end = true
                    if (pendingImageMarkdownList.length > 0) {
                        fullContent += `${pendingImageMarkdownList.join('\n\n')}\n\n`
                        pendingImageMarkdownList.forEach(it => appendedImageMarkdownSet.add(it))
                        pendingImageMarkdownList = []
                    }
                }
                fullContent += content
            }
        }

        const accumulateUpstream = async (upstreamResponse) => {
            const result = await consumeWhileClientStays(upstreamResponse, async (frame) => {
                if (!frame.data || frame.data.trim() === '[DONE]') return
                await processAccumulatedPayload(frame.data, upstreamResponse)
            }, { client: options.client })
            upstreamCompleted = result.completed
            upstreamEventCount = result.eventCount
        }

        await accumulateUpstream(response)

        if (!upstreamCompleted && !upstreamFinishReason) {
            const detail = upstreamEventCount === 0 ? '上游未返回任何 SSE 事件' : '上游流在结束标记前断开'
            return res.status(502).json({
                error: { message: detail, type: 'upstream_stream_error', code: 'upstream_incomplete' }
            })
        }

        // Since Qwen2API-0mj (2026-11-30): an answer that is qwen's daily-limit notice is the limit, not
        // an answer — the pair "account + model" is put out of rotation, and the catch below answers 429.
        assertAnswerIsNotDailyLimitNoticeWhole(fullContent, fullReasoning, options.currentAccount, upstreamModelOf(requestBody))

        // Sin herramientas no hay protocolo que parsear: lo acumulado es la respuesta tal
        // cual. Las peticiones con tools entran por el handler de agente, en el despacho de
        // arriba, y nunca llegan a esta funcion.
        let assistantContent = fullContent

        // 空回合补偿：只有思考、没有正文时重试一次。
        const needsEmptyOutputRetry = !assistantContent.trim() &&
            !['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason)
        if (needsEmptyOutputRetry) {
            const retryBody = appendRetryHintToRequestBody(requestBody, buildEmptyOutputRetryHint())
            logger.warn('Agent 首次响应没有正文或工具调用，进行一次补偿重试', 'CHAT')
            try {
                const retryResp = await requestSender(retryBody, {
                    ...options.upstreamOptions,
                    ...passOver()
                })
                if (retryResp.status && retryResp.response) {
                    const before = fullContent
                    upstreamFinishReason = null
                    await accumulateUpstream(retryResp.response)
                    if (!upstreamCompleted && !upstreamFinishReason) {
                        // 消息维持原样: 这条 rama solo se alcanza desde el reintento por
                        // respuesta vacia, pero el texto es el que ya viajaba al cliente y
                        // este cambio no altera lo observable.
                        return res.status(502).json({
                            error: {
                                message: '工具调用重试流在结束标记前断开',
                                type: 'upstream_stream_error',
                                code: 'upstream_incomplete'
                            }
                        })
                    }
                    assistantContent = fullContent.slice(before.length)
                    assertAnswerIsNotDailyLimitNoticeWhole(assistantContent, '',
                        retryResp.currentAccount || options.currentAccount, upstreamModelOf(requestBody))
                }
            } catch (e) {
                // The client went away and the upstream was closed for it: nothing failed.
                if (isClientGone(e)) throw e
                // Since Qwen2API-jk9 (2026-11-27): the compensating answer broke under its reader with the client
                // still told nothing — the request's whole retry to make, and the catch below lets it out to it.
                // Asked of the retry first: a break it takes is no failure of the compensation to log. A call
                // refused on this round is not a broken read, whatever the worker's word on it, and is logged.
                if (options.wholeAnswerRetry?.wants(e)) throw e
                logger.error('Agent 补偿重试失败', 'CHAT', '', e)
                if (e.publicMessage) throw e
            }
        }

        if (!assistantContent.trim() &&
            !['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason)) {
            return res.status(502).json({
                error: {
                    message: '上游重试后仍未返回正文或工具调用',
                    type: 'upstream_empty_output',
                    code: 'upstream_empty_output'
                }
            })
        }

        const finishReason = normalizeOpenAIFinishReason(upstreamFinishReason, upstreamCompleted)
        if (!finishReason) {
            return res.status(502).json({
                error: {
                    message: '上游流在结束标记前断开',
                    type: 'upstream_stream_error',
                    code: 'upstream_incomplete'
                }
            })
        }

        // 处理最终的搜索信息（同流式分支：新版模式思考开启时搜索表格已在 reasoning_content，不再追加到 content）
        const appendSearchToContent = config.legacyReasoningInContent
            ? (config.outThink === false || !enable_thinking)
            : !enable_thinking
        if (appendSearchToContent && web_search_info && config.searchInfoMode === "text") {
            const webSearchTable = await accountManager.generateMarkdownTable(web_search_info, "text")
            assistantContent += `\n\n---\n${webSearchTable}`
        }

        // 计算最终的token使用量：只对上游没报的字段补本地估算
        //（推理内容计入 completion，与 DeepSeek 一致；旧版 fullReasoning 为空）
        totalTokens = reportUsage(upstreamUsage, () => createUsageObject(requestBody?.messages || promptText, fullReasoning + fullContent), 'CHAT')

        // Daily stats 累计——一次性归属到主请求账户（同 stream 分支注释）
        attributeChatUsage(options.currentAccount, totalTokens)

        const assistantMessage = { role: 'assistant', content: assistantContent || null }
        if (fullReasoning) {
            assistantMessage.reasoning_content = fullReasoning
        }

        const bodyTemplate = {
            "id": `chatcmpl-${generateUUID()}`,
            "object": "chat.completion",
            "created": Math.round(new Date().getTime() / 1000),
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "message": assistantMessage,
                    "finish_reason": finishReason
                }
            ],
            "usage": totalTokens
        }
        res.json(bodyTemplate)
        // Since Qwen2API-jk9 (2026-11-27): the answer was delivered. It is what the whole retry goes by to tell
        // its second request's answer from a failure this answered on the way (utils/whole-answer-retry.js).
        return true
    } catch (error) {
        // The client went away and the upstream was closed for it: nothing failed,
        // and there is nobody to answer with an error.
        if (isClientGone(error)) return
        // Since Qwen2API-jk9 (2026-11-27): an answer that broke while it was read, before a byte of it reached
        // the client, is the request's whole retry to make, and making it is the caller's
        // (utils/whole-answer-retry.js): it sends the request again and calls this again on the new answer, read
        // from its first byte. Only such a break is let out — of this answer's or of the compensating answer's
        // read; never a call refused on a round of this handler's own, whatever the word on it — and only while
        // the request still has its retry. Every other failure is answered here, as before.
        if (options.wholeAnswerRetry?.wants(error)) throw error
        logger.error('非流式聊天处理错误', 'CHAT', '', error)
        // An error that says its account was already marked (the daily-limit notice:
        // utils/upstream-error.js#noteDailyLimitNotice) marks nobody again.
        if (!error.accountFailureRecorded) {
            noteRateLimitedAccount(error, options.currentAccount, upstreamModelOf(requestBody))
        }
        if (!res.headersSent) writeOpenAIHttpError(res, upstreamErrorShape(error, '上游响应处理失败'))
    }
}


/**
 * 主要的聊天完成处理函数
 * @param {object} req - Express 请求对象
 * @param {object} res - Express 响应对象
 */
const handleChatCompletion = async (req, res) => {
    const { stream, model } = req.body

    const enable_thinking = req.enable_thinking
    const enable_web_search = req.enable_web_search

    // Watched until the response is over: a client that goes away takes its
    // upstream with it, on the signal of req and its socket (utils/client-gone.js).
    const client = watchClient(req)
    // Since Qwen2API-jk9 (2026-11-27): a request without a stream whose first attempt dies before a byte of
    // its answer reached the client is made once more, whole (utils/whole-answer-retry.js). Since Qwen2API-6qx
    // (2026-11-29) a request with a stream gets the same retry while none of it has reached the client —
    // `spoken` says whether anything has. Its budget is counted from here — the handler's start, ahead of its
    // first chats/new — so it is made now.
    const wholeAnswer = createWholeAnswerRetry({
        client,
        streamed: !!stream,
        spoken: stream ? () => res.headersSent === true : null,
        // Since Qwen2API-0mj (2026-11-30): a request whose pictures were uploaded from an account's page is
        // served by that account and no other, so the daily-limit notice is not asked again for it.
        pinned: () => Boolean(req.upload_account)
    })
    // Whether the attempt being answered warned the client of a context it had to cut
    // (utils/request.js#contextCompacted): the warning is set as the attempt is answered, and taken back
    // when a second request is made for the client — the attempt before it died with nothing answered.
    let compactedWarning = false
    try {
        // Gemelo de anthropic.js: compactar solo sin tools; con tools el fallo del
        // adjunto sale como 503 reintentable (catch de abajo). La clave de sesion permite
        // reutilizar el prefijo de historial ya subido (utils/context-prefix-cache.js);
        // sin ella cada turno largo sube y parsea el historial entero. Las MISMAS opciones
        // viajan en los reenvios de correccion (upstreamOptions).
        const requestMessages = Array.isArray(req.body.messages) ? req.body.messages : []
        const upstreamOptions = {
            allowContextCompaction: req.has_tools !== true,
            // `client`: a client that goes away ends the chat's creation and the attachment of a
            // context too, before the completions call — on the agent's turns and the compensating
            // sends as well, which take these same options (Qwen2API-4l1).
            client,
            contextPrefixKey: buildContextPrefixKey({
                userId: req.body.user,
                model,
                system: requestMessages.find(message => message?.role === 'system')?.content ?? '',
                tools: req.body.tools,
                firstMessage: requestMessages.find(message => message?.role !== 'system') ?? null
            })
        }
        // One request as the client made it: the first, and the whole retry after it — the same body and the
        // same options again (Qwen2API-jk9).
        // Since Qwen2API-27f it takes the accounts whose session refused this request's chats/new so far, when the
        // whole retry switches from one of them: the request module passes them over (excludeEmails).
        let second = false
        const send = (refusedSessions = []) => {
            // The second request is the whole retry. The attempt before it died with nothing answered, and
            // the warning it set for a context it had to cut is not the warning of whatever is answered next,
            // delivered or not. Taken back before the request is made, while the answer is still free: every
            // way the retry can end — a read, a refusal, a call that throws — then finds it gone.
            if (second && compactedWarning) {
                res.removeHeader('X-Qwen2API-Context-Compacted')
                compactedWarning = false
            }
            second = true
            return sendChatRequest(req.body, {
                ...upstreamOptions,
                ...(refusedSessions.length ? { excludeEmails: [...refusedSessions] } : {}),
                // The request's pictures were uploaded from this account's page: its chat is made
                // on it too (Qwen2API-fjk). A request that uploaded nothing names no account here.
                ...(req.upload_account ? { currentAccount: req.upload_account } : {})
            })
        }
        // The request refused outright — no chat, no answer —, for the client to be told of it.
        // El fallo dice por que fallo: cuota 429 `insufficient_quota`, sobrecarga o
        // transporte 503, sin clasificar 502. Antes: un 500 mudo para todo, con el que
        // un cliente agentico no podia distinguir "vuelve luego" de "servidor roto".
        const refuse = (response_data) => writeOpenAIHttpError(res, openAIErrorShape(
            response_data.failure || unclassifiedFailure(502),
            response_data.message || 'Upstream did not produce a usable response'
        ))
        // One answer of this request read whole and handed to the client; true once it was. Anything else
        // this resolves with is a failure it answered itself — an answer that ended early, a turn the gate
        // refused —, which is no delivery.
        const answerWithoutStream = async (response_data) => {
            // Aviso al cliente cuando el contexto se recortó en silencio. El fallback por fallo
            // del adjunto deja pasar un 200 con una fracción del contexto original: sin esta
            // cabecera el cliente cree que el modelo lo vio todo. Convención existente:
            // anthropic.compatibility.js#X-Qwen2API-Anthropic-Warnings.
            if (response_data.contextCompacted) {
                res.set('X-Qwen2API-Context-Compacted', String(response_data.contextSerializedBytes || 0))
                compactedWarning = true
            }
            setResponseHeaders(res, false)
            return (await handleNonStreamResponse(res, response_data.response, enable_thinking, enable_web_search, model, req.body, {
                has_tools: req.has_tools,
                tool_choice: req.tool_choice,
                allowed_tool_names: req.allowed_tool_names,
                // Puertas de schema del parser (reparacion de comillas / aceptacion tras
                // prosa). Sin esto ambas fallan cerradas en el runtime de Agent.
                tool_schemas: req.tool_schemas,
                // Semilla del ledger de deduplicacion (chat-middleware.js). Informa, no suprime.
                tool_history_calls: req.tool_history_calls,
                currentAccount: response_data.currentAccount,
                upstreamOptions,
                client,
                upstream_request_body: response_data.requestBody,
                upstream_context: {
                    chatId: response_data.chatId,
                    parentId: response_data.parentId
                },
                // Since Qwen2API-jk9 (2026-11-27): asked of a read that ended in an error, before the
                // failure is answered — the request's whole retry to make, or not.
                wholeAnswerRetry: wholeAnswer
            })) === true
        }
        // One answer of this request streamed to the client as it comes; true once it was delivered to its
        // end. Anything else this resolves with is a failure it answered itself. Since Qwen2API-6qx
        // (2026-11-29): a stream that died before its first byte reached the client is let out to the
        // request's whole retry — handleStreamResponse asks the retry before it answers the failure itself.
        const answerWithStream = async (response_data) => {
            // Aviso al cliente cuando el contexto se recortó en silencio. El fallback por fallo
            // del adjunto deja pasar un 200 con una fracción del contexto original: sin esta
            // cabecera el cliente cree que el modelo lo vio todo. Convención existente:
            // anthropic.compatibility.js#X-Qwen2API-Anthropic-Warnings.
            if (response_data.contextCompacted) {
                res.set('X-Qwen2API-Context-Compacted', String(response_data.contextSerializedBytes || 0))
                compactedWarning = true
            }

            setResponseHeaders(res, true)
            return (await handleStreamResponse(res, response_data.response, enable_thinking, enable_web_search, req.body, {
                has_tools: req.has_tools,
                tool_choice: req.tool_choice,
                allowed_tool_names: req.allowed_tool_names,
                // Puertas de schema del parser (reparacion de comillas / aceptacion tras
                // prosa). Sin esto ambas fallan cerradas en el runtime de Agent.
                tool_schemas: req.tool_schemas,
                // Semilla del ledger de deduplicacion (chat-middleware.js). Informa, no suprime.
                tool_history_calls: req.tool_history_calls,
                currentAccount: response_data.currentAccount,
                upstreamOptions,
                client,
                upstream_request_body: response_data.requestBody,
                upstream_context: {
                    chatId: response_data.chatId,
                    parentId: response_data.parentId
                },
                // Since Qwen2API-6qx (2026-11-29): asked of a stream that died before its first byte reached the
                // client, before the failure is answered — the request's whole retry to make, or not.
                wholeAnswerRetry: wholeAnswer
            })) === true
        }
        // Since Qwen2API-jk9 (2026-11-27): the first attempt, and — when it dies in a way the whole retry is
        // for — the request made once more, answered by this same handler on the new answer. The request is over
        // when this returns: delivered, or answered with the failure of its second attempt, or gone with its
        // client. With a stream (Qwen2API-6qx) the retry takes only a first attempt that died before a byte of
        // it reached the client.
        await wholeAnswer.run({ send, refused: refuse, answer: stream ? answerWithStream : answerWithoutStream })

    } catch (error) {
        // The client went away and its request was ended for it (the chat's creation, the
        // attachment of a context, the read): nothing failed, and nobody is left to answer.
        if (isClientGone(error)) return
        logger.error('聊天处理错误', 'CHAT', '', error)
        // Adjunto de contexto caido con tools: 503 reintentable (gemelo del 529 de
        // anthropic.js). Cualquier otra cosa conserva el 500 de siempre.
        const failure = describeUpstreamFailure(error, 500, 503)
        if (failure.overloaded || failure.code) {
            // Misma forma que produce el traductor compartido para "upstream sobrecargado".
            return writeOpenAIHttpError(res, openAIErrorShape(
                failure,
                error.publicMessage || 'Upstream context attachment unavailable; retry'
            ))
        }
        res.status(500)
            .json({
                error: "Invalid token, request failed"
            })
    } finally {
        // The socket outlives the request on keep-alive: its closing later is not this client leaving.
        client.dispose()
    }
}

module.exports = {
    handleChatCompletion,
    handleStreamResponse,
    handleNonStreamResponse,
    setResponseHeaders,
    normalizeOpenAIFinishReason
}
