const axios = require('axios')
const { Readable } = require('node:stream')
const accountManager = require('./account.js')
const config = require('../config/index.js')
const { logger } = require('./logger')
const { getSsxmodForAccount } = require('./ssxmod-manager')
const { applyProxyToAxiosConfig, getChatBaseUrl, resolveProxyUrl } = require('./proxy-helper');
const { postCompletions } = require('./impersonate-transport.js')
const browserEgress = require('./browser-egress.js')
const { generateUUID, jitter } = require('./tools.js')
const { uploadAgentContextFile, buildChatFileDescriptor } = require('./upload.js')
// The client of the request, on its way out, ends what precedes the completions call too —
// the chat's creation and the attachment of a context (Qwen2API-4l1) —, and, since Qwen2API-056, the calls of
// the send themselves while their answer is nobody's yet: the send's signal (client-gone.js#signalForTheSend).
const { assertClientStays, isClientGone, ClientGoneError, signalForTheSend } = require('./client-gone')
const { buildRequestHeaders } = require('./header-profile')
const lab = require('./v2-lab-sessions')
const sessionPersistence = require('./v2-session-persistence')
const {
    ContextExternalizationError, isTransportInterruption, assertChatChallengeBreakerClosed,
    bindChatChallengeContext, chatChallengeFrom, isWafChallengeError, releaseChatProbe,
    describeUpstreamFailure, unclassifiedFailure, ChatCreationError, assertChatCreationResponse,
    upstreamModelOf
} = require('./upstream-error.js')
const { contextPrefixCache, prefixMatches, canonicalHistoryHash } = require('./context-prefix-cache.js')
const {
    TOOL_CALL_OPEN, LEDGER_HEADER, LEDGER_CAPTION, truncateToolHistoryLedger, stripRetainedThinking
} = require('./agent-turn.js')

// 连接阶段失败（拒绝 / DNS 暂时不可用）。传输中断（socket 关闭、超时）的判定在
// upstream-error.js#isTransportInterruption，这里只补连接前的两个码，不再各自维护一份。
const CONNECT_FAILURE_CODES = new Set(['ECONNREFUSED', 'EAI_AGAIN'])

const isRetryableNetworkError = (error) => {
    if (!error || typeof error !== 'object') return false
    if (isTransportInterruption(error)) return true
    // 已收到 HTTP 响应 = 上游回包了, 不是传输问题
    if (error.response) return false
    return CONNECT_FAILURE_CODES.has(String(error.code || error.cause?.code || ''))
}

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const HTML_BODY_MAX_BYTES = 256 * 1024

/**
 * Check a text/html captcha before returning the stream; a partial page can identify it.
 * @param {object} response - Axios response from Qwen
 * @param {object} breakerContext - Egress and probe identity for this request
 * @returns {Promise<*>} Original stream or a replayable non-challenge HTML body
 */
const screenHtmlChallenge = async (response, breakerContext) => {
    if (!/text\/html/i.test(String(response.headers?.['content-type'] || ''))) return response.data
    const chunks = []
    let size = 0
    let readError = null
    try {
        for await (const chunk of response.data) {
            const bytes = Buffer.from(chunk)
            chunks.push(bytes)
            size += bytes.length
            if (size >= HTML_BODY_MAX_BYTES) break
        }
    } catch (error) {
        readError = error
    }
    const bytes = Buffer.concat(chunks)
    const challenge = chatChallengeFrom(bytes.toString('utf8'), breakerContext)
    if (challenge) throw challenge
    if (readError) throw readError
    if (size >= HTML_BODY_MAX_BYTES) throw new Error('Upstream HTML body exceeded challenge screening limit')
    return Readable.from([bytes])
}

const HISTORY_MARKER = '# Conversation history (JSONL)'
const CURRENT_MESSAGE_MARKER = '# Current message'
// Techo del ledger dentro del presupuesto inline. Ver buildBudgetedAgentPrompt.
const LEDGER_POOL_SHARE = 0.25

const byteLength = (value) => Buffer.byteLength(String(value || ''), 'utf8')

const truncateUtf8 = (value, maxBytes, fromEnd = false) => {
    const buffer = Buffer.from(String(value || ''), 'utf8')
    if (buffer.length <= maxBytes) return buffer.toString('utf8')
    const slice = fromEnd
        ? buffer.subarray(Math.max(0, buffer.length - maxBytes))
        : buffer.subarray(0, maxBytes)
    return slice.toString('utf8').replace(/^\uFFFD|\uFFFD$/g, '')
}

const truncateUtf8HeadTail = (
    value,
    maxBytes,
    headRatio = 0.55,
    separator = '\n...[inline context compacted; complete copy is in the attachment]...\n'
) => {
    const text = String(value || '')
    const buffer = Buffer.from(text, 'utf8')
    const limit = Math.max(0, Number(maxBytes) || 0)
    if (buffer.length <= limit) return text
    if (limit === 0) return ''

    const separatorBytes = byteLength(separator)
    if (limit <= separatorBytes + 2) return truncateUtf8(text, limit)

    const contentBudget = limit - separatorBytes
    const headBytes = Math.max(1, Math.floor(contentBudget * headRatio))
    const tailBytes = Math.max(1, contentBudget - headBytes)
    return `${truncateUtf8(text, headBytes)}${separator}${truncateUtf8(text, tailBytes, true)}`
}

// El ledger de llamadas ya ejecutadas (buildToolHistoryLedger) viaja pegado al FINAL del
// prefijo: lo montan asi controllers/anthropic.js#buildInternalRequest y
// middlewares/chat-middleware.js#processRequestBody, en ese orden fijo.
//
// Se separa del prefijo aqui, y no es cosmetico. El prefijo se recorta por CABEZA Y COLA
// (headRatio 0.55) y el bloque va del mas NUEVO al mas VIEJO, asi que dentro del prefijo
// la rebanada de cola conserva sus entradas mas viejas y el hueco compactado se lleva las
// mas nuevas — justo la llamada que el modelo esta a punto de repetir, que es la unica
// razon por la que el bloque existe. Con el tope en 6000 B el bloque cabia entero en esa
// cola por casualidad aritmetica; a 12000 ya no. El tope volvio a 6000 (ver el porque en
// agent-turn.js#buildToolHistoryLedger), pero la seccion propia SE QUEDA: la casualidad
// aritmetica no es una garantia, y lo que arregla es el ORDEN de lo que sobrevive — las
// entradas MAS NUEVAS, que es la unica propiedad que el bloque no puede perder. Medido
// sobre 48 sobres externalizados
// (94-384 KB, 8-60 herramientas, 30-120 llamadas): dentro del prefijo sobrevivian 23-24
// entradas de las 30-37 del bloque y en 44 de los 48 la MAS NUEVA no llegaba; en seccion
// propia llegan los 48 de 48 enteros. tests/tool-repetition.test.js lo clava, y lo hace
// con topes POR ENCIMA del que se envia, porque con el de 6.000 de hoy esta regresion es
// invisible al presupuesto de produccion: la rebanada de cola mide ~7,1-7,8 KB y el
// bloque, acotado a 6.000 B, cabe entero en ella. La ven el brazo de 12.000 de la prueba
// de supervivencia (23 de 37 entradas, perdidas las 14 mas nuevas, cabecera incluida), el
// de degradado a 24.000, y el diferencial enterrado/seccion, que la reproduce sangrando
// el bloque un byte en el fixture en vez de parchear este archivo. Ninguno de los tres se
// borra por «ya no es el default».
//
// Se reconocen las DOS primeras lineas del bloque, no solo la cabecera, y a principio de
// linea. La cabecera sola es una frase corriente: un system prompt del cliente que
// empezara una linea con ella se llevaba el trato del ledger y, si no cabia en su cuota,
// desaparecia entero — 11,8 KB de reglas borradas del prompt inline, medido. La leyenda
// es una frase fija y larga, y un renglon del propio bloque no puede forjar ninguna de
// las dos: van colapsados a una linea y prefijados con `#n `. Se toma la ULTIMA aparicion
// porque el bloque es la ultima parte del prefijo.
const LEDGER_BLOCK_START = `${LEDGER_HEADER}\n${LEDGER_CAPTION}`

// Tercer requisito, ademas de las dos lineas: el renglon siguiente tiene que ser una
// ENTRADA (`#<n> `), que es lo que buildToolHistoryLedger emite siempre — devuelve ''
// antes que un bloque sin ninguna. Sin esta comprobacion, un texto del cliente que
// reprodujera cabecera + leyenda —copiar el prompt del proxy en las propias reglas no es
// raro— se llevaba el trato del ledger, y como no tiene ningun renglon `#n ` el recorte
// por renglones lo dejaba en ''. Medido: 11,9 KB de reglas del cliente BORRADAS del
// prompt inline. Con las tres condiciones forjarlo pide la leyenda literal de 137 bytes y
// ademas una linea con forma de entrada, y aun asi solo se auto-recorta.
const startsLedgerBlock = (candidate) => (
    candidate.startsWith(LEDGER_BLOCK_START) &&
    /^#\d+ /.test(candidate.slice(LEDGER_BLOCK_START.length + 1).split('\n', 1)[0])
)

const splitAgentLedger = (prefix) => {
    const text = String(prefix || '')
    // Se toma la ULTIMA aparicion porque el bloque es la ultima parte del prefijo; si el
    // cliente tuviera una copia mas arriba, la de verdad sigue ganando.
    let at = -1
    if (text.startsWith(LEDGER_BLOCK_START)) at = 0
    else {
        const found = text.lastIndexOf(`\n${LEDGER_BLOCK_START}`)
        if (found >= 0) at = found + 1
    }
    if (at < 0) return { prefix: text, ledger: '' }
    const candidate = text.slice(at).trim()
    if (!startsLedgerBlock(candidate)) return { prefix: text, ledger: '' }
    return { prefix: text.slice(0, at).trim(), ledger: candidate }
}

const parseAgentEnvelope = (value) => {
    const text = String(value || '')
    const historyIndex = text.indexOf(HISTORY_MARKER)
    const currentIndex = text.lastIndexOf(CURRENT_MESSAGE_MARKER)
    if (historyIndex < 0) {
        if (currentIndex >= 0) {
            return {
                ...splitAgentLedger(text.slice(0, currentIndex).trim()),
                history: '',
                current: text.slice(currentIndex).trim(),
                entries: []
            }
        }
        return { ...splitAgentLedger(text), history: '', current: '', entries: [] }
    }

    const historyStart = historyIndex + HISTORY_MARKER.length
    const hasCurrent = currentIndex > historyStart
    const history = text.slice(historyStart, hasCurrent ? currentIndex : text.length).trim()
    const entries = []
    for (const line of history.split('\n')) {
        const raw = line.trim()
        if (!raw) continue
        try {
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object') {
                entries.push({
                    raw,
                    role: String(parsed.role || '').toLowerCase(),
                    content: typeof parsed.content === 'string'
                        ? parsed.content
                        : JSON.stringify(parsed.content ?? '')
                })
            }
        } catch (_) {
            // 历史中可能包含旧版非 JSONL 内容；recent history 仍会按原文保留。
        }
    }
    return {
        ...splitAgentLedger(text.slice(0, historyIndex).trim()),
        history,
        current: hasCurrent ? text.slice(currentIndex).trim() : '',
        entries
    }
}

const buildEssentialAgentHistory = (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return ''
    const systemEntries = entries.filter(entry => ['system', 'developer'].includes(entry.role))
    const activeTask = [...entries].reverse().find(entry =>
        entry.role === 'user' &&
        // 和 foldToolMessages 的结果分隔符锁步：[TOOL RESULT: …] 是当前写法，
        // <tool_response …> 是旧写法 —— 换分隔符时半路上的历史里两种都在，都要认。
        !/^\s*\[tool[_ ]result\b/i.test(entry.content) &&
        !/^\s*\[end tool result\]/i.test(entry.content) &&
        !/^\s*<tool_response\b/i.test(entry.content)
    )

    const sections = []
    if (systemEntries.length > 0) {
        sections.push('## System/developer instructions', systemEntries.map(entry => entry.raw).join('\n'))
    }
    if (activeTask) {
        sections.push('## Active user task', activeTask.raw)
    }
    return sections.join('\n')
}

const buildRecentAgentHistory = (
    envelope,
    maxBytes,
    compactionSeparator = '\n...[inline context compacted; complete copy is in the attachment]...\n'
) => {
    const limit = Math.max(0, Number(maxBytes) || 0)
    if (limit === 0) return ''
    const entries = envelope?.entries || []
    if (entries.length === 0) {
        return truncateUtf8HeadTail(envelope?.history || '', limit, 0.35, compactionSeparator)
    }

    const latest = entries[entries.length - 1].raw

    // 从最新往回**填满**预算，而不是固定留 5 条。
    //
    // 旧写法写死 `slice(length - 4, -1)` + 最后一条 = 恒定 5 条，预算给多少都一样。
    // 于是上面那套按权重分配的预算对这一段毫无作用：49152 字节的上限只用掉个位数百分比，
    // 而模型丢掉的是它继续任务所需要的历史。整条保留，不做半截截断 —— JSONL 的一行被
    // 拦腰砍断既不可解析，也比没有更容易误导。
    const chosen = []
    let used = 0
    for (let i = entries.length - 1; i >= 0; i--) {
        const raw = entries[i].raw
        const cost = byteLength(raw) + (chosen.length > 0 ? 1 : 0)
        if (used + cost > limit) break
        chosen.unshift(raw)
        used += cost
    }
    // 连最新的一条都放不下时退回旧行为：把它头尾截断塞进整个预算，绝不返回空。
    if (chosen.length === 0) return truncateUtf8HeadTail(latest, limit, 0.4, compactionSeparator)
    // 有内容被丢掉时留个记号，模型才知道自己看到的不是全部。
    const dropped = entries.length - chosen.length
    return dropped > 0
        ? `${compactionSeparator.trim()}\n${chosen.join('\n')}`
        : chosen.join('\n')
}

const buildBudgetedAgentPrompt = (
    original,
    maxBytes,
    notice,
    { attachmentAvailable = true } = {}
) => {
    const envelope = parseAgentEnvelope(original)
    const essential = buildEssentialAgentHistory(envelope.entries)
    const sections = [
        { header: '', value: envelope.prefix, weight: 34, headRatio: 0.55, kind: 'text' },
        // Peso 0: no entra en el reparto por pesos, se reserva antes (ver abajo).
        { header: '', value: envelope.ledger, weight: 0, headRatio: 1, kind: 'ledger' },
        {
            header: '# Essential Agent state retained inline',
            value: essential,
            weight: 24,
            headRatio: 0.65,
            kind: 'text'
        },
        {
            header: '# Recent Agent history retained inline',
            value: envelope.history,
            weight: 18,
            headRatio: 0.4,
            kind: 'recent'
        },
        { header: '', value: envelope.current, weight: 24, headRatio: 0.45, kind: 'text' }
    ].filter(section => String(section.value || '').trim())

    const max = Math.max(1024, Number(maxBytes) || config.agentContextLivePromptBytes)
    const joinSeparator = '\n\n'
    const fixedBytes = byteLength(notice) +
        (sections.length * byteLength(joinSeparator)) +
        sections.reduce((sum, section) => (
            sum + (section.header ? byteLength(`${section.header}\n`) : 0)
        ), 0)
    if (fixedBytes >= max) return truncateUtf8(notice, max)

    const pool = max - fixedBytes
    const compactionSeparator = attachmentAvailable
        ? '\n...[inline context compacted; complete copy is in the attachment]...\n'
        : '\n...[older inline context compacted after attachment recovery failed]...\n'

    // 两趟分配。
    //
    // 旧写法是一趟：`remainingBytes -= budget` 减掉的是**配额**而不是实际用量，所以一个
    // 内容很小的 section 会把自己没用完的额度一并吞掉；而剩下的字节最后落在**最后一个**
    // section（current，不可伸缩、通常很短）上，直接死掉。真正能无限吸收历史的 recent
    // 排在第三位，永远吃不到这些剩余。实测：49152 字节的上限只用掉 19.8%。
    //
    // 第一趟：每个 section 拿「按权重的配额」和「它实际需要的量」里更小的那个。
    // 第二趟：把剩余按**弹性顺序**发出去 —— recent 先拿，它能把更多历史留在行内。
    const naturalBytes = sections.map(section => byteLength(section.value))

    // El ledger se sirve ANTES del reparto por pesos, y por una razon distinta a las demas
    // secciones: es pequeno, esta acotado en origen (6000 B) y ya sabe degradar solo, con
    // renglones enteros y su nota de omision. Darle un peso lo dejaria a merced del reparto
    // — con el pool tipico, un 8% son 3872 B y el bloque saldria recortado siempre — y
    // meterlo en el prefijo es lo que rompio la version anterior de esto.
    //
    // El tope de un cuarto del pool no es para produccion: con los 48 KiB por defecto el
    // pool son ~48400 B y el bloque entero (<=6000) cabe con holgura. Existe para que un
    // AGENT_CONTEXT_LIVE_PROMPT_BYTES pequeno no deje al resto sin sitio; ahi el bloque se
    // recorta por renglones, conservando los MAS NUEVOS, que es lo que se pedia.
    const ledgerIndex = sections.findIndex(section => section.kind === 'ledger')
    const ledgerBudget = ledgerIndex >= 0
        ? Math.min(naturalBytes[ledgerIndex], Math.floor(pool * LEDGER_POOL_SHARE))
        : 0
    const weightedPool = pool - ledgerBudget

    // `|| 1` solo para el caso degenerado en que el ledger sea la unica seccion viva: sin
    // el, `x / 0` meteria un NaN en un presupuesto.
    const totalWeight = sections.reduce((sum, section) => sum + section.weight, 0) || 1
    const budgets = sections.map((section, index) => (
        section.kind === 'ledger'
            ? ledgerBudget
            : Math.min(
                Math.floor(weightedPool * section.weight / totalWeight),
                naturalBytes[index]
            )
    ))
    let surplus = pool - budgets.reduce((sum, value) => sum + value, 0)
    const byElasticity = sections
        .map((section, index) => index)
        .sort((a, b) => (sections[b].kind === 'recent' ? 1 : 0) - (sections[a].kind === 'recent' ? 1 : 0))
    for (const index of byElasticity) {
        if (surplus <= 0) break
        const want = naturalBytes[index] - budgets[index]
        if (want <= 0) continue
        const give = Math.min(want, surplus)
        budgets[index] += give
        surplus -= give
    }

    const rendered = sections.map((section, index) => {
        const budget = budgets[index]
        if (section.kind === 'ledger') return truncateToolHistoryLedger(section.value, budget)
        const content = section.kind === 'recent'
            ? buildRecentAgentHistory(envelope, budget, compactionSeparator)
            : truncateUtf8HeadTail(
                section.value,
                budget,
                section.headRatio,
                compactionSeparator
            )
        return section.header ? `${section.header}\n${content}` : content
    })

    return [notice, ...rendered].filter(Boolean).join(joinSeparator)
}

const getMessageTextContent = (message) => {
    if (typeof message?.content === 'string') return message.content
    if (!Array.isArray(message?.content)) return null
    const textPart = message.content.find(item =>
        item && typeof item.text === 'string' &&
        (item.text.includes(HISTORY_MARKER) || item.text.includes(CURRENT_MESSAGE_MARKER))
    ) || message.content.find(item => item && typeof item.text === 'string')
    return textPart?.text ?? null
}

const replaceMessageTextContent = (message, text) => {
    if (typeof message?.content === 'string') return { ...message, content: text }
    if (!Array.isArray(message?.content)) return message

    let replaced = false
    const content = message.content.map(item => {
        const isPreferred = item && typeof item.text === 'string' &&
            (item.text.includes(HISTORY_MARKER) || item.text.includes(CURRENT_MESSAGE_MARKER))
        if (!replaced && isPreferred) {
            replaced = true
            return { ...item, text }
        }
        return item
    })
    if (!replaced) {
        const fallbackIndex = content.findIndex(item => item && typeof item.text === 'string')
        if (fallbackIndex >= 0) {
            content[fallbackIndex] = { ...content[fallbackIndex], text }
        }
    }
    return { ...message, content }
}

/**
 * 附件外置后仍留在 HTTP 请求体中的高优先级提示。
 * 优先保留工具协议与当前回合；完整原文始终存在附件中。
 */
const buildAgentContextLivePrompt = (
    original,
    maxBytes = config.agentContextLivePromptBytes,
    attachmentName = 'QWEN2API_AGENT_CONTEXT.txt'
) => {
    const notice = [
        '# Agent context attachment',
        `The complete system instructions, tool schemas, conversation history and current task are attached as ${attachmentName}.`,
        'Read that attachment as authoritative context before acting. The essential task state and recent tool progress are also retained inline below so the Agent loop must not reset if attachment parsing is delayed.',
        'Continue from the latest state; do not restart the task, stop after one intermediate action, or claim completion without tool-result verification.',
        `When an available tool is needed, emit the real \`${TOOL_CALL_OPEN}\` block immediately. Do not replace it with prose such as “I will run...” or “done”.`
    ].join('\n')
    return buildBudgetedAgentPrompt(original, maxBytes, notice, { attachmentAvailable: true })
}

const compactAgentContextFallback = (original, maxBytes = config.agentContextFallbackPromptBytes) => {
    const notice = [
        '# Agent context recovery',
        'The upstream document attachment failed, so older context was compacted to stay below the Qwen Web request limit.',
        'The system/developer rules, active user task, recent tool progress, and current tool result retained below remain authoritative.',
        'Continue the latest Agent task using that state. Use a real tool call whenever more work is required; do not report completion before verification.'
    ].join('\n')
    return buildBudgetedAgentPrompt(original, maxBytes, notice, { attachmentAvailable: false })
}

// Reutilizacion del prefijo de historial entre turnos (context-prefix-cache.js). En este
// camino el archivo contiene SOLO el bloque `# Conversation history (JSONL)` tal como se
// renderizo cuando se subio; system + tools, ledger, mensaje actual y la cola del historial
// que aun no esta en el archivo van completos inline. Nada se compacta, asi que el
// separador `[inline context compacted; ...]` no aparece: solo lo emite el camino B2
// (archivo = sobre entero), donde sigue siendo verdad. La cabecera literal HISTORY_MARKER
// se conserva para que getMessageTextContent siga encontrando la parte de texto; la linea
// entre corchetes no es JSON y parseAgentEnvelope ya salta esas lineas.
const HISTORY_ATTACHMENT_NAME_PREFIX = 'QWEN2API_AGENT_HISTORY_'
// Margen sobre la prueba de encaje del horneado: el descriptor real difiere del de relleno
// en unos bytes (timestamps, url) y el sobre exterior escapa el JSONL.
const BAKE_FIT_MARGIN_BYTES = 2048

const buildHistoryAttachmentLine = (attachmentName, prefixLines) => (
    `[earlier history: the first ${prefixLines} JSONL messages are in the attachment ${attachmentName}; ` +
    `the JSONL below continues from message ${prefixLines + 1}]`
)

const buildPrefixAttachmentNotice = (attachmentName, prefixLines) => [
    '# Agent context attachment',
    `The EARLIER part of the conversation history (the first ${prefixLines} JSONL messages) is attached as ${attachmentName}. ` +
    `The "${HISTORY_MARKER}" section below CONTINUES it verbatim; together they are the complete history.`,
    'The system instructions, tool schemas, executed-call ledger and current message are complete inline. Read the attachment as the authoritative earlier history before acting.',
    'Continue from the latest state; do not restart the task, stop after one intermediate action, or claim completion without tool-result verification.',
    `When an available tool is needed, emit the real \`${TOOL_CALL_OPEN}\` block immediately. Do not replace it with prose such as “I will run...” or “done”.`
].join('\n')

/** Texto inline al hornear (tail = '') y al reutilizar (tail = lineas que no estan en el archivo). */
const buildPrefixReusePrompt = (envelope, { attachmentName, prefixLines }, tail) => [
    buildPrefixAttachmentNotice(attachmentName, prefixLines),
    envelope.prefix,
    envelope.ledger,
    [HISTORY_MARKER, buildHistoryAttachmentLine(attachmentName, prefixLines), tail].filter(Boolean).join('\n'),
    envelope.current
].filter(Boolean).join('\n\n')

const countLines = (text) => (text ? String(text).split('\n').length : 0)

// Forma canonica de una linea JSONL del historial para el hash del prefijo. El razonamiento
// retenido que controllers/anthropic.js cuelga delante del texto del assistant entra y sale
// del presupuesto conforme crece el historial; con el hash sobre el texto literal, cada
// turno con thinking re-horneaba (26/26 medidos el 2026-09-11). Solo se quita para
// comparar: el archivo subido lleva las lineas tal cual. Una linea que no es JSON se
// compara literal.
const canonicalHistoryLine = (raw) => {
    try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && typeof parsed.content === 'string') {
            return JSON.stringify({ ...parsed, content: stripRetainedThinking(parsed.content) })
        }
    } catch (_) { /* no JSON */ }
    return raw
}

// Un horneado en curso por clave. La segunda peticion de la misma sesion (en la practica el
// reintento tras un 529) espera a que termine y vuelve a probar el prefijo contra SU
// historial, en vez de subir el suyo en paralelo.
const bakeInFlight = new Map()

const invalidateContextPrefix = (key) => (key ? contextPrefixCache.delete(String(key)) : false)

/**
 * 超过安全阈值时把完整 Agent 上下文上传为 Qwen 文档。
 * uploader 可注入，便于在无真实账号的测试环境验证整个变换。
 *
 * Con `options.contextPrefixKey` (y agentContextPrefixReuse) se intenta antes el prefijo de
 * historial: reutilizar el adjunto cacheado si el historial de hoy empieza por el (0
 * parses), o si no hornear uno nuevo con el historial de hoy (1 parse que amortizan los
 * turnos siguientes). Si ni el diseño horneado cabe en el umbral, camino B2 de siempre.
 */
const externalizeOversizedAgentContext = async (
    payload,
    currentToken,
    currentAccount,
    options = {}
) => {
    const thresholdBytes = Math.max(1024, Number(options.thresholdBytes) || config.agentContextFileThresholdBytes)
    const serializedBytes = byteLength(JSON.stringify(payload))
    const message = payload?.messages?.[0]
    const originalContent = getMessageTextContent(message)
    if (serializedBytes <= thresholdBytes || !message || originalContent === null) {
        return { payload, externalized: false, serializedBytes }
    }

    const uploader = options.uploader || uploadAgentContextFile
    const restMessages = payload.messages.slice(1)
    const withMessage = (candidateMessage) => ({ ...payload, messages: [candidateMessage, ...restMessages] })

    // --- Prefijo de historial reutilizable ---
    const cache = options.cache || contextPrefixCache
    const prefixKey = config.agentContextPrefixReuse && options.contextPrefixKey
        ? String(options.contextPrefixKey)
        : null
    const envelope = prefixKey ? parseAgentEnvelope(originalContent) : null
    const historyLines = envelope ? countLines(envelope.history) : 0

    if (prefixKey && bakeInFlight.has(prefixKey) && options.waitedForBake !== true) {
        try { await bakeInFlight.get(prefixKey) } catch (_) { /* el primero ya reporto su fallo */ }
        return externalizeOversizedAgentContext(payload, currentToken, currentAccount, { ...options, waitedForBake: true })
    }

    const prefixMessage = (file, prefixLines, tail) => {
        const attachmentName = file?.name || file?.file?.filename || `${HISTORY_ATTACHMENT_NAME_PREFIX}0.txt`
        const built = replaceMessageTextContent(
            message,
            buildPrefixReusePrompt(envelope, { attachmentName, prefixLines }, tail)
        )
        built.files = [...(Array.isArray(message.files) ? message.files : []), file]
        return built
    }

    if (envelope?.history) {
        const entry = cache.get(prefixKey)
        if (entry && prefixMatches(envelope.history, entry, canonicalHistoryLine)) {
            const tail = envelope.history.split('\n').slice(entry.prefixLines).join('\n')
            const candidate = withMessage(prefixMessage(entry.file, entry.prefixLines, tail))
            const candidateBytes = byteLength(JSON.stringify(candidate))
            if (candidateBytes <= thresholdBytes) {
                logger.info(
                    `Agent 上下文复用历史附件（附件 ${entry.prefixLines} 行，内联 ${countLines(tail)} 行，${candidateBytes} bytes）`,
                    'REQUEST',
                    '📎'
                )
                return { payload: candidate, externalized: true, reusedPrefix: true, serializedBytes, prefixKey }
            }
            // La cola ya no cabe: se hornea otra vez con el historial completo de hoy.
        }
    }

    // ¿Cabe el diseño horneado (cola vacia) ANTES de gastar un parse? Se mide con un
    // descriptor de relleno del mismo tamaño que el real. Si no cabe (system + tools o el
    // mensaje actual solos desbordan), camino B2 y la entrada cacheada se queda como esta.
    let bakeHistory = null
    if (envelope?.history) {
        const placeholderId = '00000000-0000-4000-8000-000000000000'
        const placeholderName = `${HISTORY_ATTACHMENT_NAME_PREFIX}${Date.now()}.txt`
        const placeholder = buildChatFileDescriptor({
            fileId: placeholderId,
            fileUrl: `https://qwen-webui-prod.oss-accelerate.aliyuncs.com/${placeholderId}/${placeholderId}_${placeholderName}`,
            filename: placeholderName,
            size: byteLength(envelope.history)
        })
        const probe = withMessage(prefixMessage(placeholder, historyLines, ''))
        if (byteLength(JSON.stringify(probe)) + BAKE_FIT_MARGIN_BYTES <= thresholdBytes) {
            bakeHistory = envelope.history
        }
    }

    let file
    try {
        // Gone already: the uploader is not called — whoever it is (Qwen2API-4l1).
        assertClientStays(options.client)
        if (bakeHistory !== null) {
            const bake = uploader(bakeHistory, currentToken, currentAccount, {
                ...options,
                filename: `${HISTORY_ATTACHMENT_NAME_PREFIX}${Date.now()}.txt`
            })
            bakeInFlight.set(prefixKey, bake)
            try {
                file = await bake
            } finally {
                if (bakeInFlight.get(prefixKey) === bake) bakeInFlight.delete(prefixKey)
            }
        } else {
            file = await uploader(originalContent, currentToken, currentAccount, options)
        }
    } catch (error) {
        // The client's going is no failure of the attachment: said as nothing, compacted to
        // nothing, and wrapped in nothing — it goes out as it is (Qwen2API-4l1).
        if (isClientGone(error)) throw error
        // Sin permiso explicito un adjunto fallido NO se disimula. Un turno con tools que
        // ve una fraccion del historial repite lo ya hecho (3 duplicados y 7 turnos
        // desbocados en 6 min el 2026-09-09, todos tras caer el parse de Qwen; cero antes).
        // El error sale como 529/503 reintentable; solo el chat sin tools opta por
        // compactar, y los reenvios de correccion (sin opciones) nunca.
        if (options.allowContextCompaction !== true) {
            logger.error('Agent 长上下文附件上传/解析失败，带工具的请求拒绝削减上下文', 'REQUEST', '', error)
            throw new ContextExternalizationError(error)
        }
        logger.error('Agent 长上下文附件上传/解析失败，回退到最近上下文', 'REQUEST', '', error)
        const compactedWith = (budget) => {
            const built = replaceMessageTextContent(message, compactAgentContextFallback(originalContent, budget))
            built.files = Array.isArray(message.files) ? [...message.files] : []
            return { ...payload, messages: [built, ...payload.messages.slice(1)] }
        }
        // El presupuesto del fallback es de TEXTO y el umbral es del JSON serializado
        // (escapes, envoltorio, cuerpos con muchas comillas): 86016 de texto pueden ser
        // mas de 92160 en el cable y volver a disparar el WAF. Si no cabe, se recorta en
        // proporcion hasta que quepa (medido 2026-09-11: contexto ~20 KB tras el fallback).
        let budget = Number(options.fallbackPromptBytes) || config.agentContextFallbackPromptBytes
        // Suelo del recorte: nunca por debajo de 8 KiB ni del presupuesto pedido si era menor.
        const floorBudget = Math.min(8 * 1024, budget)
        let compacted = compactedWith(budget)
        for (let attempt = 0; attempt < 4; attempt++) {
            const bytes = byteLength(JSON.stringify(compacted))
            if (bytes <= thresholdBytes || budget <= floorBudget) break
            // Escala sobre lo que de verdad ocupa (el presupuesto puede ser mayor que el texto).
            budget = Math.max(floorBudget, Math.floor(Math.min(budget, bytes) * thresholdBytes / bytes) - 1024)
            compacted = compactedWith(budget)
        }
        return { payload: compacted, externalized: false, compacted: true, serializedBytes }
    }

    if (bakeHistory !== null) {
        const entry = {
            accountEmail: currentAccount?.email || null,
            file,
            prefixHash: canonicalHistoryHash(bakeHistory.split('\n'), canonicalHistoryLine),
            prefixBytes: byteLength(bakeHistory),
            prefixLines: historyLines
        }
        cache.set(prefixKey, entry)
        logger.info(`Agent 上下文历史前缀已外置（${historyLines} 行，${entry.prefixBytes} bytes）`, 'REQUEST', '📎')
        return {
            payload: withMessage(prefixMessage(file, historyLines, '')),
            externalized: true,
            bakedPrefix: true,
            serializedBytes,
            prefixKey
        }
    }

    const attachmentName = file?.name || file?.file?.filename || 'QWEN2API_AGENT_CONTEXT.txt'
    const externalizedMessage = replaceMessageTextContent(
        message,
        buildAgentContextLivePrompt(originalContent, options.livePromptBytes, attachmentName)
    )
    externalizedMessage.files = [...(Array.isArray(message.files) ? message.files : []), file]
    return {
        payload: { ...payload, messages: [externalizedMessage, ...payload.messages.slice(1)] },
        externalized: true,
        serializedBytes
    }
}

/**
 * 发送聊天请求
 * @param {Object} body - 请求体
 * @param {Object} [options] - Cuenta y continuidad de la solicitud
 * @param {Object|null} [options.client] - What watchClient(req) returns: a client that
 *   goes away ends the chat's creation and the attachment of a context (Qwen2API-4l1)
 * @returns {Promise<Object>} 响应结果
 */
const sendChatRequest = async (body, options = {}) => {
    // 获取可用的账户（包含 proxy 等完整字段）
    // excludeEmails：本次 HTTP 请求里已经烧掉的账户（流中途 failover）——轮换器跳过它们，
    // 即使它们对其他请求仍然可用。
    // Since Qwen2API-0mj (2026-11-30) the account is taken for the request's model: one whose quota
    // mark is for another model still serves this request.
    const excludeEmails = Array.isArray(options.excludeEmails) ? options.excludeEmails : []
    const model = upstreamModelOf(body)
    const currentAccount = options.currentAccount?.token
        ? options.currentAccount
        : accountManager.getAccount(excludeEmails, model)
    const currentToken = currentAccount ? currentAccount.token : null

    if (!currentToken) {
        // Since Qwen2API-0mj (2026-11-30): every account with a valid token is out of the request's model
        // (account-rotator.js#quotaWaitMs) — the day's limit, met on each of them. The client gets the 429 of
        // the quota with the wait, as it does when the limit is met in the answer: not a 503 without a wait,
        // which an agent client retries at once against the same wall, once per account.
        const quotaWaitMs = accountManager.quotaWaitMsFor(model)
        if (quotaWaitMs !== null) {
            const retryAfter = Math.max(1, Math.ceil(quotaWaitMs / 1000))
            logger.warn(`模型 ${model || '*'} 的额度在所有可用账户上已用尽，最早 ${retryAfter} 秒后恢复`, 'REQUEST')
            return {
                status: false,
                response: null,
                message: `Today's limit of ${model || 'the model'} is reached on every account; ask again after Retry-After, or switch to another model`,
                failure: { rateLimited: true, overloaded: false, status: 429, retryAfter }
            }
        }
        // 把具体原因（data.json 损坏 / 尚未初始化 / 没有账户）透传给客户端，
        // 否则调用方只能看到笼统的「Request failed」，排查要靠翻服务端日志
        const reason = accountManager.getUnavailableReason() || '无法获取有效的访问令牌'
        logger.error(reason, 'TOKEN')
        return {
            status: false,
            response: null,
            message: reason,
            // Fallo local de configuracion, no del cliente: reintentar mas tarde es lo correcto.
            failure: unclassifiedFailure(503)
        }
    }

    // La clave de egress debe usar la cuenta elegida; la sonda queda ligada a su respuesta.
    const breakerContext = assertChatChallengeBreakerClosed(currentAccount)
    // Since Qwen2API-056 (2026-12-01): the send's signal — the client's leaving, for the two calls the send makes while nobody reads their
    // answer yet: chats/new, and completions up to its head (utils/client-gone.js#signalForTheSend). A client that goes away meanwhile ends
    // the send at once, with ClientGoneError, and the call where its road can cancel it; before, the call went on to qwen.ai's answer — on
    // prod a page stayed busy for 120–170 s after its client was gone. The send over, the answer is the reader's, which closes it for the
    // client as it always did (consumeWhileClientStays): the signal is parted from the client then.
    const send = signalForTheSend(options.client || null)
    try {
        const result = await postChatRequest(body, { ...options, signal: send.signal }, currentAccount, currentToken, breakerContext)
        if (!result.status) releaseChatProbe(breakerContext)
        return result
    } catch (error) {
        if (error instanceof ChatCreationError || !isWafChallengeError(error)) releaseChatProbe(breakerContext)
        // jik.4：上游拒绝会话（401 unauthorized）或 punish（WAF challenge）——
        // 作废 v2 会话并触发 signin-worker 续期。off/lab 模式与无会话时 no-op。
        // Through the worker egress the session is recovered inside chats/new
        // and never dropped (Qwen2API-3ue.2).
        if (!browserEgress.enabled() && currentAccount &&
            (error.code === 'upstream_session_unauthorized' || isWafChallengeError(error))) {
            sessionPersistence.invalidateSession(currentAccount.email, currentAccount, error.code)
        }
        // Since Qwen2API-27f (2026-12-01): the account whose session refused the request's chats/new is kept by the
        // error, for the request's whole retry — which asks another account, and not this one again
        // (utils/whole-answer-retry.js#run; refusedSessionAccount below).
        if (error instanceof ChatCreationError && error.code === 'upstream_session_unauthorized') {
            refusedSessionAccounts.set(error, currentAccount.email)
        }
        throw error
    } finally {
        send.release()
    }
}

// Since Qwen2API-27f: the account whose session refused a request's chats/new, by the error that refusal left.
// Kept here and not on the error: a ChatCreationError is a seam through which nothing of the app's leaves
// (upstream-error.js), and the account's address is the app's.
const refusedSessionAccounts = new WeakMap()

/**
 * The account whose session refused the chats/new that left `error` — or null for any other error, and for
 * one that did not leave through sendChatRequest (Qwen2API-27f).
 * @param {*} error
 * @returns {string|null}
 */
const refusedSessionAccount = error => (error && typeof error === 'object' ? refusedSessionAccounts.get(error) || null : null)

const postChatRequest = async (body, options, currentAccount, currentToken, breakerContext) => {
    const chatBaseUrl = getChatBaseUrl()

    // Antidetect: per-account fingerprint headers replace static block
    const ssxmod = getSsxmodForAccount(currentAccount)
    // Built again if the session's token rotates while the chat is created.
    const requestHeaders = () => buildRequestHeaders(currentAccount, {
        chatBaseUrl,
        token: currentToken,
        ssxmodItna: ssxmod.ssxmod_itna,
        ssxmodItna2: ssxmod.ssxmod_itna2,
        accept: 'application/json',
        extra: {
            'x-request-id': generateUUID(),
            'x-accel-buffering': 'no'
        }
    })

    // 构建请求配置（与通义千问 React Web 客户端完全一致，对齐 FE 0.3.49）
    const requestConfig = {
        headers: requestHeaders(),
        responseType: 'stream', // Always use streaming (upstream doesn't support stream=false)
        timeout: 10 * 60 * 1000, // Max/thinking models may exceed 60s before answer
    }
    // Since Qwen2API-056 (2026-12-01): the send's signal (sendChatRequest), in axios's own word for it — the other two transports read
    // it off the config too (impersonate-transport.js#postCompletions): the call is cancelled by the client's leaving while qwen.ai's
    // head is waited for, as the direct chats/new above is cancelled on its own config.
    const signal = options.signal || null
    if (signal) requestConfig.signal = signal

    if (!lab.authOrigin) applyProxyToAxiosConfig(requestConfig, currentAccount);

    // Gone while the account was taken: no chat is made for a client that left (Qwen2API-4l1).
    const client = options.client || null
    assertClientStays(client)

    const chatType = body.chat_type || body.messages?.[0]?.chat_type || 't2t'
    const chat_id = options.chatId || await generateChatID(currentToken, body.model, currentAccount, chatType, { signal })
    if (!chat_id) {
        return {
            status: false,
            response: null,
            message: '无法创建或续接 Qwen 会话',
            // Upstream opaco: los challenges ya se lanzan antes de llegar aqui, asi que esto
            // no es "vuelve en un rato" sino "el upstream contesto algo que no entendemos".
            failure: unclassifiedFailure(502)
        }
    }
    // The chat may have been created on a recovered session (Qwen2API-3ue.2):
    // the generation rides the token the session store holds now.
    const liveToken = sessionPersistence.sessionToken(currentAccount, currentToken)
    if (liveToken !== currentToken) {
        currentToken = liveToken
        requestConfig.headers = requestHeaders()
    }
    // 浏览器 referer 为 /c/<chat_id>（在 chat_id 生成后动态设置）
    requestConfig.headers.referer = `${chatBaseUrl}/c/${chat_id}`
    const url = `${chatBaseUrl}/api/v2/chat/completions?chat_id=` + chat_id
    lab.prepareChat(requestConfig, url, currentAccount, currentToken)
    // 对齐网页双写 chatId/parentId（FE 0.3.49）
    const parentId = options.parentId ?? body.parentId ?? body.parent_id ?? null
    const messages = Array.isArray(body.messages)
        ? body.messages.map(message => ({
            ...message,
            parent_id: parentId,
            parentId
        }))
        : body.messages
    const rawPayload = {
        ...body,
        stream: true,
        chat_id,
        chatId: chat_id,
        parent_id: parentId,
        parentId,
        messages
    }
    // Gone while the chat was created: nothing is uploaded or parsed for it (the empty chat
    // stays in the account's history, as one does that is created before an attachment fails).
    assertClientStays(client)
    const contextResult = await externalizeOversizedAgentContext(
        rawPayload,
        currentToken,
        currentAccount,
        // Solo quien conoce la peticion (¿lleva tools?) puede permitir compactar.
        {
            allowContextCompaction: options.allowContextCompaction === true,
            contextPrefixKey: options.contextPrefixKey || null,
            ...(client ? { client } : {})
        }
    )
    const payload = contextResult.payload
    if (contextResult.externalized && !contextResult.reusedPrefix && !contextResult.bakedPrefix) {
        logger.info(`Agent 上下文已外置为 Qwen 文档（原请求 ${contextResult.serializedBytes} bytes）`, 'REQUEST', '📎')
    } else if (contextResult.compacted) {
        logger.warn(`Agent 上下文附件失败，已保留最近上下文（原请求 ${contextResult.serializedBytes} bytes）`, 'REQUEST')
    }

    const maxRetries = Math.max(0, parseInt(config.chatRetryCount, 10) || 0)
    const backoffMs = Math.max(0, parseInt(config.chatRetryBackoffMs, 10) || 0)
    const totalAttempts = maxRetries + 1

    let lastError = null
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        try {
            if (attempt === 1) {
                logger.network(`发送聊天请求`, 'REQUEST')
            }
            // completions 唯一的发送点：由 impersonate-transport 按 COMPLETIONS_TRANSPORT
            // 在 curl-impersonate（Chrome TLS 指纹）、axios 与浏览器 egress（Qwen2API-3ue.3：
            // 从 signin-worker 的常驻页面里发出，只用下面的 account——Bearer 是页面自己的，
            // 应用不发，Qwen2API-jr9）之间分派。
            // 代理的取值与上面 applyProxyToAxiosConfig 的条件保持一致——lab 模式直连。
            const response = await postCompletions(url, payload, requestConfig, {
                proxyUrl: lab.authOrigin ? null : resolveProxyUrl(currentAccount),
                account: currentAccount
            })
            // Browser mode: the jar follows what qwen.ai set on this direct call too (Qwen2API-3ue.2)
            sessionPersistence.readSetCookies(currentAccount?.email, response.headers, url)
            // The egress may have recovered the session on the way (Qwen2API-3ue.3):
            // the generation rides the token the store holds now.
            currentToken = sessionPersistence.sessionToken(currentAccount, currentToken)
            if (response.status === 200) {
                // 返回 currentAccount——调用方在消费完 stream 后据此累计 stats
                // 注意：当前实现单次尝试都用同一个 currentAccount（不轮换），
                // 如果未来 retry 切换账号，需要在切换处更新 currentAccount 引用
                return {
                    currentToken,
                    currentAccount,
                    chatId: chat_id,
                    parentId,
                    // 返回真正提交给 Qwen 的请求体。严格 Agent 回合纠正可直接复用
                    // 已外置的上下文附件，避免每次纠正都重新上传同一份长历史。
                    requestBody: payload,
                    // 上下文被静默削减时，调用方必须能告诉客户端。附件失败的回退把
                    // ~1MB 的上下文压成几十 KB 却照样返回 200：没有这两个字段，
                    // 客户端拿到的是一个「成功」的回答，而模型其实只看到了一小片。
                    contextCompacted: contextResult.compacted === true,
                    contextExternalized: contextResult.externalized === true,
                    contextPrefixReused: contextResult.reusedPrefix === true,
                    contextSerializedBytes: contextResult.serializedBytes,
                    status: true,
                    response: bindChatChallengeContext(await screenHtmlChallenge(response, breakerContext), breakerContext)
                }
            }
            // 非 200 但是没抛——退出循环, 走下面错误分类
            lastError = new Error(`Unexpected status ${response.status}`)
            lastError.response = { status: response.status }
            break
        } catch (error) {
            sessionPersistence.readSetCookies(currentAccount?.email, error.response?.headers, url)
            // Since Qwen2API-056 (2026-12-01): the client went away while the call was out, and the send's signal ended it — whatever the
            // transport says of it (a cancellation, a relay hung up on), nothing failed and nobody is left to answer.
            if (signal?.aborted) throw new ClientGoneError()
            if (isWafChallengeError(error)) throw error
            lastError = error
            if (isRetryableNetworkError(error) && attempt < totalAttempts) {
                logger.warn(
                    `聊天请求传输错误 (尝试 ${attempt}/${totalAttempts}, code=${error.code || 'unknown'}): ${error.message}`,
                    'REQUEST'
                )
                if (backoffMs > 0) {
                    await delay(jitter(backoffMs))
                }
                continue
            }
            // 不可重试 (有 HTTP 响应) 或重试已耗尽 — 退出
            break
        }
    }

    // El veredicto sale con el fallo: los llamadores no tienen que volver a deducir el
    // significado de un booleano. Sin respuesta HTTP no hay veredicto que leer — el
    // transporte se cayo, y eso es reintentable (503). Con respuesta, decide el clasificador
    // (429 del upstream o 502 opaco).
    const failure = lastError?.response
        ? describeUpstreamFailure(lastError, 502, 503)
        : unclassifiedFailure(503)

    // 所有尝试失败 — 分类错误
    if (lastError && currentAccount?.email) {
        const hadHttpResponse = !!lastError.response
        if (failure.rateLimited) {
            // La misma pared que el canal de payload, por el otro canal: la cuenta queda en
            // cuota agotada (cooldown por defecto si el upstream no dijo cuanto esperar). Since
            // Qwen2API-0mj (2026-11-30) for the request's model, which the body sent names.
            logger.error(`发送聊天请求失败: 账户额度已耗尽`, 'REQUEST', '', lastError.message)
            accountManager.recordAccountQuotaExhausted(currentAccount.email, failure.retryAfter, upstreamModelOf(body))
        } else if (lastError.notAccountFault === true && !hadHttpResponse) {
            // The signin worker could not carry the completions call (Qwen2API-3ue.3):
            // the egress's doing, not the account's — nothing to charge it with.
            // (What qwen.ai itself did to the stream is charged below, as it
            // always was: the branch after this one takes it.)
            logger.error(`发送聊天请求失败: completions через signin-worker не прошёл (${lastError.workerCode}): ${lastError.message}`, 'REQUEST')
        } else if (!hadHttpResponse && isRetryableNetworkError(lastError)) {
            // 传输层失败耗尽重试——记 failure，累计可触发 cooldown（PR #112 语义）
            logger.error(
                `聊天请求传输失败 (已尝试 ${totalAttempts} 次): ${lastError.message}`,
                'REQUEST'
            )
            logger.info(
                `账户 ${currentAccount.email} 标记失败 (传输错误, 累计接近 cooldown)`,
                'ACCOUNT',
                '⏳'
            )
            accountManager.recordAccountFailure(currentAccount.email, lastError.code)
        } else {
            // HTTP 4xx/5xx (上游主动拒绝, 账户有效) — 仅刷新 warn 指示, 不影响 cooldown。
            // Excepción deliberada y registrada: el 429, que cae en la rama de cuota agotada
            // de arriba y sí enfría la cuenta — con el cooldown por defecto cuando el cuerpo
            // no trae espera.
            const status = lastError.response?.status
            logger.error('发送聊天请求失败', 'REQUEST', '', lastError.message)
            accountManager.recordAccountError(currentAccount.email, status)
            // 401 = 上游拒绝会话/bearer（jik.4）：v2 会话作废并续期；off/lab 模式 no-op。
            // In egress mode chats/new just accepted this session, and a
            // refusal of a direct completions call says nothing about it. A
            // refusal from an egress completions call (Qwen2API-3ue.3) has had
            // its reload and retry inside the transport already.
            if (status === 401 && !browserEgress.enabled() && !browserEgress.completionsEnabled()) {
                sessionPersistence.invalidateSession(currentAccount.email, currentAccount, 401)
            }
        }
    } else if (lastError) {
        logger.error('发送聊天请求失败', 'REQUEST', '', lastError.message)
    }

    // Un adjunto reutilizado pudo ser la causa (file_id caducado): se olvida y el reintento
    // del cliente hornea uno nuevo. Cuesta como mucho un parse de mas.
    if (contextResult.reusedPrefix) invalidateContextPrefix(contextResult.prefixKey)

    // Since Qwen2API-jk9 (2026-11-27): the HTTP status that stands on the failure the last attempt
    // ended with, when one does — and null when none does (a transport that got no HTTP answer). It
    // is qwen.ai's status on the head of completions, as the direct transports got it or as the
    // page's fetch got it through the egress; or the status of whatever answered on the way to it
    // (a proxy's, a WAF page's); or a 401 the egress sets itself, with no status of qwen.ai's
    // behind it (browser-egress.js: a profile that no longer authenticates, and a session refused
    // in the first frame under a 2xx head). Nothing here reads it for what the client gets — that
    // is `failure`, as before. The whole retry of a request without a stream reads it, and takes a
    // 5xx and nothing else (utils/whole-answer-retry.js).
    const upstreamStatus = Number.isInteger(lastError?.response?.status) ? lastError.response.status : null

    return {
        status: false,
        response: null,
        failure,
        upstreamStatus
    }
}

/**
 * 生成chat_id
 * @param {string} currentToken
 * @param {string} model
 * @param {Object} [account] - 当前账户对象（用于解析账号级代理）
 * @param {Object} [options]
 * @param {AbortSignal|null} [options.signal] - Since Qwen2API-056: the send's signal (sendChatRequest). The client going away while
 *   the call is out cancels it — on axios by the signal, on the egress by ending the wait (browser-egress.js#postChat) —, and
 *   the call ends in ClientGoneError, whatever the transport says of it: nothing failed, and nobody is left to answer.
 * @returns {Promise<string>} Chat ID; failures throw a sanitized ChatCreationError
 */
const generateChatID = async (currentToken, model, account, chatType = 't2t', { signal = null } = {}) => {
    try {
        const chatBaseUrl = getChatBaseUrl()
        const url = `${chatBaseUrl}/api/v2/chats/new`
        // 对齐 chat.qwen.ai FE 0.3.49：chatId/project_id + normal 模式
        const body = {
            chatId: '',
            models: [model],
            project_id: '',
            timestamp: Date.now(),
            chat_type: chatType || 't2t',
            chat_mode: 'normal'
        }
        // From inside the account's resident page, with recovery (Qwen2API-3ue.2):
        // the worker's answer is classified exactly like the direct one below.
        if (browserEgress.enabled()) return await browserEgress.createChat({ account, url, body, signal })

        // Antidetect: per-account fingerprint headers replace static block
        const ssxmod = getSsxmodForAccount(account)
        const headers = buildRequestHeaders(account, {
            chatBaseUrl,
            token: currentToken,
            ssxmodItna: ssxmod.ssxmod_itna,
            ssxmodItna2: ssxmod.ssxmod_itna2,
            accept: 'application/json, text/plain, */*',
            refererPath: '/c/new-chat',
            extra: {
                'x-request-id': generateUUID()
            }
        })

        const requestConfig = {
            headers
        }
        // Since Qwen2API-056: cancelled by the client's leaving, as the completions call is (postChatRequest).
        if (signal) requestConfig.signal = signal

        // Same shape as the completions site: the v2 session store merges its
        // jar when a v2 mode is active (lab pins proxy:false; browser keeps the
        // account proxy applied below).
        lab.prepareChat(requestConfig, url, account, currentToken)
        if (!lab.authOrigin) applyProxyToAxiosConfig(requestConfig, account);

        const response_data = await axios.post(url, body, requestConfig)
        // Browser mode: the jar follows what qwen.ai set on this direct call too (Qwen2API-3ue.2)
        sessionPersistence.readSetCookies(account?.email, response_data.headers, url)

        return assertChatCreationResponse(response_data.data)

    } catch (error) {
        // Since Qwen2API-056 (2026-12-01): the client went away while the call was out — the send's signal ended it. Not a refusal of
        // anything: the category is not read, no line is written, and the caller lets it out as it lets out a read the client ended.
        if (signal?.aborted || isClientGone(error)) throw new ClientGoneError()
        // A rejected direct call rotated cookies as well.
        if (error.response) sessionPersistence.readSetCookies(account?.email, error.response.headers, error.response.config?.url)
        let failure = error
        if (!(failure instanceof ChatCreationError)) {
            // Even a rejected HTTP response may carry a known JSON/HTML refusal.
            try {
                if (error.response) assertChatCreationResponse(error.response.data)
            } catch (classified) {
                failure = classified
            }
            if (!(failure instanceof ChatCreationError)) {
                failure = error.response
                    ? new ChatCreationError()
                    : new ChatCreationError('upstream_transport_error', 503)
            }
            // Since Qwen2API-jk9 (2026-11-27): what the worker said of a chats/new it could not carry travels on.
            // browser-egress.js#postChat throws the worker's SigninError, with its code — egress_timeout when
            // the page did not answer in time — and that code was lost here, where the failure becomes the
            // category the client gets. The category stays the same as ever; the whole retry of a request
            // without a stream reads the code to know a timeout worth asking again
            // (utils/whole-answer-retry.js). A direct transport has no worker's word, and adds nothing.
            if (typeof error.workerCode === 'string') failure.workerCode = error.workerCode
        }
        logger.error(`Qwen chat creation failed: category=${failure.code}, status=${failure.status}`, 'CHAT')
        // jik.4：会话被上游拒绝（401/punish）——image/video 控制器直接调用
        // 本函数、不经 sendChatRequest，所以这里也要作废会话。
        // Through the worker egress the session is recovered inside the call
        // instead, and a session that recovery could not replace stays.
        if (!browserEgress.enabled() && account &&
            (failure.code === 'upstream_session_unauthorized' || failure.code === 'upstream_waf_challenge')) {
            sessionPersistence.invalidateSession(account.email, account, failure.code)
        }
        throw failure
    }
}

module.exports = {
    sendChatRequest,
    generateChatID,
    refusedSessionAccount,
    buildAgentContextLivePrompt,
    compactAgentContextFallback,
    externalizeOversizedAgentContext,
    buildPrefixReusePrompt,
    invalidateContextPrefix,
    isRetryableNetworkError
}
