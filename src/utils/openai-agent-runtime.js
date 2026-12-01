const { isJson } = require('./tools.js')
const {
  parseToolCallsFromText,
  createToolCallStreamParser,
  createNativeToolCallAccumulator,
  containsOrphanProtocolResidue,
  ANSWER_PHASES
} = require('./tool-prompt.js')
const { createUpstreamResponseFilter } = require('./sse.js')
const { consumeWhileClientStays } = require('./client-gone.js')
const { mergeUpstreamUsage } = require('./precise-tokenizer.js')
const { createUpstreamDeltaNormalizer, createClientToolNamePredicate } = require('./chat-helpers.js')
const {
  assertNoUpstreamFailure, UpstreamResponseError, isRateLimitError, isWafChallengeError,
  openAIErrorShape, unclassifiedFailure, upstreamModelOf, assertAnswerIsNotDailyLimitNotice,
  DailyLimitNoticeError, DAILY_LIMIT_RETRY_LOG, withQuotaWait
} = require('./upstream-error.js')
const { recordFailedAccount, createAccountReplayBody } = require('./agent-account-failover.js')
const {
  parseAgentControlText,
  createAgentControlStreamParser,
  createAgentTagStripper,
  buildAgentRetryHint,
  // Guarda de fuga del canal de texto: una sola implementacion, compartida con
  // anthropic.js (spec agent-turn-cutoff-openai-parity). El `tag` de log es parametro.
  createToolCallLedger,
  resolveTextToolCallCap,
  createTextChannelRunawayGuard
} = require('./agent-turn.js')
const config = require('../config/index.js')
const {
  gate,
  REASONS,
  TERMINAL_FINISH_REASONS,
  PROTOCOL_RECOVERY_REASONS,
  EXHAUSTED_TURN_MESSAGES,
  retryHintFor,
  appendRetryHint,
  resolveAttemptBudget
} = require('./agent-turn-gate.js')
const { logger } = require('./logger.js')

/**
 * Rebasa los spans de residuo de coordenadas de `cleanedText` a las de `visibleText`.
 *
 * `stripToolCallResidue` pela por POSICIÓN, nunca por búsqueda: `at` es el punto que el
 * parser anotó sobre `cleanedText`, y `parseAgentControlText` recorta y — en una ronda
 * final/blocked — desenvuelve el `<agent_final>`, así que entre ambos hay un desplazamiento.
 * Rebasar no es un detalle: envuelto es la ÚNICA forma en la que un residuo llega a
 * entregarse en este camino (el gate rechaza la prosa desnuda con agentTurnAcceptBareFinal
 * en false), o sea que sin esto el pelado no encontraría un solo span y no pelaría nada.
 *
 * DOS MODOS, y el segundo existe por una fuga reproducida:
 *
 * 1. Con `segments` (los que devuelve el desenvoltorio tolerante de agent-turn.js): el texto
 *    entregable NO es un tramo contiguo del original —los tags se quitan de EN MEDIO—, así
 *    que se rebasa segmento a segmento, aritmética pura. Cuando esto no existía, el `indexOf`
 *    del modo 2 devolvía -1 para toda ronda tolerada y se descartaban TODOS los spans: un
 *    `[END TOOL CALL]` huérfano volvía a salir como texto del asistente (la fuga medida en
 *    20 de 29.352 turnos que cerró la spec T7). Verificado por tres revisores adversarios
 *    de forma independiente y pinchado en tests/openai-agent-gate-429.test.js.
 * 2. Sin `segments` (envoltorio exacto, `bare`, `invalid_control`): el texto sí es contiguo;
 *    se exige además que sea NO ambiguo (un `indexOf` a secas elegiría el primero de dos
 *    tramos idénticos y borraría en el sitio equivocado).
 *
 * Fail closed en los dos modos: cada span se revalida contra el destino con la misma regla
 * que aplicará stripToolCallResidue — coincidencia exacta, o cola recortada que sea prefijo
 * del span. Lo que no cuadra se descarta: mejor entregar un residuo que morder la respuesta.
 */
const rebaseResidueSpans = (cleanedText, visibleText, spans, segments = null) => {
  if (!Array.isArray(spans) || spans.length === 0) return []
  const source = String(cleanedText || '')
  const target = String(visibleText || '')
  if (!target) return []
  const usable = spans.filter(span =>
    span && typeof span.text === 'string' && span.text && Number.isInteger(span.at))

  let moved
  if (Array.isArray(segments)) {
    moved = usable
      .map(span => {
        const segment = segments.find(item => span.at >= item.from && span.at < item.to)
        return segment ? { ...span, at: span.at - segment.from + segment.at } : null
      })
      .filter(Boolean)
  } else {
    const offset = source.indexOf(target)
    if (offset === -1 || source.indexOf(target, offset + 1) !== -1) return []
    moved = usable.map(span => ({ ...span, at: span.at - offset }))
  }

  return moved.filter(span => {
    if (span.at < 0 || span.at >= target.length) return false
    const slice = target.slice(span.at, span.at + span.text.length)
    if (slice === span.text) return true
    return slice.length < span.text.length && span.text.startsWith(slice)
  })
}

const normalizeCreatedMetadata = (payload) => {
  const created = payload?.['response.created'] || payload?.response?.created
  if (!created || typeof created !== 'object') return null
  return {
    chatId: created.chat_id || created.chatId || null,
    parentId: created.parent_id || created.parentId || null,
    responseId: created.response_id || created.responseId || null,
    responseIndex: created.response_index ?? created.responseIndex ?? null
  }
}

const imageMarkdownFromDelta = (delta) => {
  const result = []
  for (const item of delta?.extra?.image_list || []) {
    if (item?.image) result.push(`![image](${item.image})`)
  }
  return result
}

/**
 * 原生 function_call 帧的喂入与关闭判定（OpenAI Agent 运行时 / chat.js 旧路径共用；
 * anthropic.js 有同形的私有副本）。完成证据读的是**原始** delta：归一化器对
 * role:function 返回 null（Defect A），不能从它那里拿。
 *
 * - 有 function_call → pushNativeSnapshot（分类在累积器里：无 function_id 且 answer phase
 *   才是客户端候选；think phase / 平台调用关闭时记 unknown_tool，走今天的 invalid_tool_call 重试）。
 * - role:function 且名字是客户端工具（与归一化器同一条谓词）→ closeByName：该调用的
 *   结果帧。无名帧与平台结果帧惰性。
 * - answer 帧 status finished / 非空 finish_reason → 回合结束，打开中的按 round_end 关闭。
 * 每次可能关闭之后都调一次 drain（幂等），关闭即发射。
 * @param {Object} accumulator - createNativeToolCallAccumulator 实例
 * @param {Object} delta - 原始上游 delta
 * @param {*} reportedFinishReason - choice 上报的 finish_reason
 * @param {{ isClientToolName: (name: unknown) => boolean, drain: () => void }} hooks
 */
const feedNativeFrame = (accumulator, delta, reportedFinishReason, { isClientToolName, drain }) => {
  const rawPhase = delta.phase
  if (Array.isArray(delta.tool_calls)) {
    accumulator.push(delta.tool_calls)
  } else if (delta.function_call) {
    accumulator.pushNativeSnapshot({
      name: delta.function_call.name,
      arguments: delta.function_call.arguments,
      phase: rawPhase,
      functionId: delta.function_id
    })
    drain()
  } else if (delta.role === 'function' && isClientToolName(delta.name)) {
    if (accumulator.closeByName(delta.name)) drain()
  }
  const answerFinished = delta.role !== 'function' && ANSWER_PHASES.has(rawPhase) && delta.status === 'finished'
  if ((reportedFinishReason !== undefined && reportedFinishReason !== null) || answerFinished) {
    if (accumulator.closeOpen('round_end')) drain()
  }
}

/**
 * 正文恢复帧：归一化后是 answer、内容非空、原始 role ≠ function、原始 phase ∈ ANSWER_PHASES。
 * 它关闭打开中的调用，也是早停的触发帧（批次已齐时）。
 */
const isProseResume = (delta, normalized, rawPhase) =>
  !!normalized && normalized.phase === 'answer' && !!normalized.content &&
  delta.role !== 'function' && ANSWER_PHASES.has(rawPhase)

/**
 * 早停条件：本轮打开过的客户端调用全部被各自的具名结果帧关闭，且至少一个过闸。
 * 平台调用两侧都不计。达不到就永不早停 —— 保护迟到的第三个并行调用。
 */
const nativeBatchComplete = (accumulator) => {
  const state = accumulator.batchState()
  return state.opened > 0 && state.opened === state.closedByResult && state.gated >= 1
}

/**
 * 完整消费一次 Qwen 上游 attempt。裸正文与工具调用始终留在门禁内；调用方可
 * 实时接收安全思考，以及已经进入 final/blocked 包装体的正式正文增量。
 * 每次调用都新建 parser/filter/accumulator，失败 attempt 不会污染下一次。
 */
const collectOpenAIAgentAttempt = async (upstreamResponse, options = {}) => {
  const hasTools = options.has_tools !== false
  const allowedToolNames = options.allowed_tool_names || []
  // clientToolNames：只有客户端声明过的工具名才算拦截证据（见 chat-helpers.js）。
  const normalizeDelta = createUpstreamDeltaNormalizer({ clientToolNames: allowedToolNames })
  const acceptUpstreamFrame = createUpstreamResponseFilter()
  // Schemas de las herramientas declaradas (nombre -> JSON Schema), via
  // chat-middleware.js#processRequestBody. Sin ellos las puertas de schema del parser
  // (reparacion de comillas internas, aceptacion de un payload tras prosa) y la del
  // acumulador nativo fallan cerradas — el estado de este camino antes de esta spec.
  const toolSchemas = options.tool_schemas || null
  // La puerta de argumentos de las llamadas NATIVAS tambien vive de los schemas
  // (anthropic.js se los pasa en sus tres sitios): sin ellos un function_call al que le
  // falta una clave required se promovia al cliente sin un solo error.
  const nativeTools = hasTools
    ? createNativeToolCallAccumulator({ allowedToolNames, toolSchemas })
    : null
  const isClientToolName = createClientToolNamePredicate(allowedToolNames)
  // 本轮关闭即晋升的原生调用（takeCompleted 排出）。有了第一个之后，后续正文/思考是平台
  // "工具不存在"注入的回声，只丢不记；批次齐了就提前终止上游。
  const promotedNativeCalls = []
  let stopRequested = false
  const drainPromotedNativeCalls = () => {
    for (const call of nativeTools.takeCompleted()) {
      logger.warn(
        `OpenAI Agent 原生工具调用晋升为 tool_call：${call.function.name}（answer phase，无 function_id）`,
        'AGENT'
      )
      promotedNativeCalls.push(call)
    }
  }
  // El canal de PENSAMIENTO no recibe schemas — paridad exacta con anthropic.js (:1201 y
  // :1721 pasan solo allowedToolNames). Con ellos, un [TOOL CALL] reparable por comillas o
  // aceptable tras prosa que solo aparece en think phase se rescataria y se promoveria a
  // llamada ejecutable aqui pero no en Anthropic. El salvage se queda en answer phase.
  const reasoningStreamParser = typeof options.on_reasoning_delta === 'function'
    ? createToolCallStreamParser({ allowedToolNames })
    : null
  const controlStreamParser = typeof options.on_content_delta === 'function'
    ? createAgentControlStreamParser()
    : null
  const controlToolStreamParser = controlStreamParser
    ? createToolCallStreamParser({ allowedToolNames, toolSchemas })
    : null
  // Guarda de fuga del canal de texto — gemela de la rama NO-stream de anthropic.js.
  // Este runtime bufferiza el turno entero hasta EOF, asi que no hay nada "ya emitido" que
  // recoger: se parsea en vivo SOLO para detectar, y la ronda cortada se liquida con lo que
  // el parser de deteccion habia admitido antes del corte. Se crean sin depender de los
  // callbacks (a diferencia de los parsers de arriba), asi que no-stream y
  // LEGACY_REASONING_IN_CONTENT=true quedan cubiertos igual.
  const detectionParser = hasTools
    ? createToolCallStreamParser({ allowedToolNames, toolSchemas })
    : null
  const detectionTagStripper = createAgentTagStripper()
  const maxTextToolCalls = resolveTextToolCallCap()
  const textRunaway = detectionParser
    ? createTextChannelRunawayGuard({
      parser: detectionParser,
      maxToolCalls: maxTextToolCalls,
      label: 'OpenAI Agent',
      tag: 'AGENT'
    })
    : null
  // textDelta crudo admitido (SIN quitar tags de agente): es el cleanedText de la ronda
  // cortada y parseAgentControlText necesita los tags intactos para clasificarla. El
  // stripper de arriba solo alimenta el test de prosa de la regla (c).
  let streamedRawText = ''
  const streamedCalls = []
  const collectTextCall = (call) => {
    streamedCalls.push(call)
    return true
  }
  const cutTextChannelTurn = (rule) => {
    stopRequested = true
    textRunaway.cut(rule)
  }
  /**
   * Liquidacion de la ronda cortada, con la forma que devuelve parseToolCallsFromText.
   * No se re-parsea `answer` entero: una llamada partida entre pushes saldria como
   * truncated_tool_call, el trigger se filtraria como prosa y la llamada que toco el cap
   * se perderia — nada de eso coincide con lo que la ronda realmente admitio.
   * Hueco asumido: el markdown de imagenes entra en `answer` sin pasar por este parser, asi
   * que una ronda cortada no lo incluye (imagenes y herramientas no coexisten en t2t).
   */
  const settledTextRound = () => ({
    cleanedText: streamedRawText,
    toolCalls: streamedCalls,
    // Una ronda cortada NO superficializa errores del parser — ni los del push disparador ni
    // los de pushes anteriores. La puerta mira `toolErrors` ANTES que `toolCalls`: cualquier
    // error superviviente reintentaria la ronda y
    // volveria a lanzar la fuga que el corte acaba de detener, hasta agotar intentos y morir
    // en 502. Es la paridad con anthropic.js, donde decideRetryReason corta en seco con
    // `if (emittedCalls) return null` (:1080) / `if (toolCalls.length > 0) return null`
    // (:1749) antes de mirar los errores: una ronda cortada con llamadas admitidas SIEMPRE
    // se entrega.
    errors: [],
    residueSpans: detectionParser.getResidueSpans().filter(span => span.channel === 'text')
  })
  let streamedVisibleText = ''
  // Texto rescatado de un <tool_call> que no parseó. No se emite aquí: el turn gate
  // todavía puede rechazar esta ronda, y emitirlo ahora lo duplicaría en cada intento
  // además de contar como "ya salió texto" en la guarda de :409.
  let recoveredContent = ''
  let recoveredReasoning = ''
  let streamedControlKind = null
  let controlToolParserFlushed = false

  const emitReasoningDelta = async (text) => {
    if (typeof options.on_reasoning_delta !== 'function') return
    await options.on_reasoning_delta(text || '', {
      attemptNumber: Math.max(1, Number(options.attempt_number) || 1)
    })
  }

  const emitContentDelta = async (text, kind) => {
    if (!text || typeof options.on_content_delta !== 'function') return
    streamedVisibleText += text
    streamedControlKind = kind || streamedControlKind
    await options.on_content_delta(text, {
      attemptNumber: Math.max(1, Number(options.attempt_number) || 1),
      kind: streamedControlKind
    })
  }

  const consumeControlStreamResult = async (result) => {
    if (!result || !controlToolStreamParser) return
    if (result.textDelta) {
      const parsed = controlToolStreamParser.push(result.textDelta)
      await emitContentDelta(parsed.textDelta, result.kind)
      recoveredContent += parsed.recoveredText
    }
    if (result.closed && !controlToolParserFlushed) {
      controlToolParserFlushed = true
      const parsed = controlToolStreamParser.flush()
      await emitContentDelta(parsed.textDelta, result.kind)
      recoveredContent += parsed.recoveredText
    }
  }

  const appendAnswer = async (text) => {
    if (!text) return
    answer += text
    if (controlStreamParser) {
      await consumeControlStreamResult(controlStreamParser.push(text))
    }
  }

  let reasoning = ''
  let answer = ''
  let answerStarted = false
  let webSearchInfo = null
  let upstreamFinishReason = null
  let acceptedResponseId = null
  const createdByResponseId = new Map()
  let primaryCreated = null
  let lastCreated = null
  const emittedImages = new Set()
  const pendingImages = []
  let upstreamUsage = null // 上游逐帧累计的 usage（DashScope 命名已归一化；null = 还没报）

  const streamResult = await consumeWhileClientStays(upstreamResponse, async (frame) => {
    if (!frame.data || frame.data.trim() === '[DONE]') return
    const decoded = isJson(frame.data) ? JSON.parse(frame.data) : null
    if (decoded === null) return
    assertNoUpstreamFailure(decoded, upstreamResponse)
    // The frame passed: the controller may now commit its stream (see chat.js#commitStream).
    if (typeof options.on_upstream_frame === 'function') options.on_upstream_frame()

    const created = normalizeCreatedMetadata(decoded)
    if (created) {
      lastCreated = created
      if (created.responseId) createdByResponseId.set(created.responseId, created)
      const responseIndex = created.responseIndex === null || created.responseIndex === ''
        ? Number.NaN
        : Number(created.responseIndex)
      if (created.responseId && Number.isFinite(responseIndex) && responseIndex === 0) {
        primaryCreated = created
        acceptedResponseId = created.responseId
      }
    }

    if (!acceptUpstreamFrame(decoded)) return
    if (decoded.response_id) acceptedResponseId = decoded.response_id

    // Qwen 的 usage 用 DashScope 命名（input_tokens/output_tokens），每个 typing 帧带累计值
    upstreamUsage = mergeUpstreamUsage(upstreamUsage, decoded.usage)
    if (!Array.isArray(decoded.choices) || decoded.choices.length === 0) return

    const choice = decoded.choices[0]
    const reportedFinishReason = choice.finish_reason ?? choice.delta?.finish_reason
    if (reportedFinishReason !== undefined && reportedFinishReason !== null) {
      upstreamFinishReason = reportedFinishReason
    }

    const delta = choice.delta || {}
    const rawPhase = delta.phase
    if (nativeTools) {
      feedNativeFrame(nativeTools, delta, reportedFinishReason, {
        isClientToolName,
        drain: drainPromotedNativeCalls
      })
    }

    if (delta.name === 'web_search') {
      webSearchInfo = delta.extra?.web_search_info || webSearchInfo
    }

    const normalized = normalizeDelta(delta)
    const phase = normalized?.phase || null
    const images = imageMarkdownFromDelta(delta)
      .filter(item => !emittedImages.has(item) && !pendingImages.includes(item))
    if (images.length > 0) {
      if (phase === 'think' && !answerStarted) {
        pendingImages.push(...images)
      } else {
        const markdown = `${images.join('\n\n')}\n\n`
        await appendAnswer(markdown)
        images.forEach(item => emittedImages.add(item))
      }
    }

    if (!normalized) return
    if (nativeTools && isProseResume(delta, normalized, rawPhase)) {
      // 正文恢复关闭打开中的调用（过闸的随即晋升）。
      if (nativeTools.closeOpen('boundary')) drainPromotedNativeCalls()
    }
    // 批次已齐 —— 每个客户端调用都被自己的结果帧关闭且至少一个过闸 —— 之后模型产出的
    // 第一帧内容（思考**或**正文）就是"工具不存在"叙述的开头：提前终止上游，内容丢弃。
    // 与 anthropic.js 同一条：不能只等正文 —— 生产里（2026-09-01 18:05）模型被拦截后先又
    // 思考了 54s 才开口。批次不齐则永不早停，照旧消费到底（迟到的并行调用以 function_call
    // 帧到达，没有内容，不会触发这里）。
    if (nativeTools && delta.role !== 'function' && normalized.content &&
        nativeBatchComplete(nativeTools)) {
      stopRequested = true
      logger.warn('OpenAI Agent 原生工具批次已晋升，提前终止上游（用量按本地估算）', 'AGENT')
      return
    }
    // 晋升之后的叙述（"工具不可用"）不进 answer/reasoning —— 调用前的正文已经在 answer 里了。
    if (promotedNativeCalls.length > 0) return
    if (normalized.phase === 'think') {
      // Regla (c) en forma "think": pensar despues de una llamada del canal de texto es el
      // arranque de la fuga. Se corta y este frame no entra ni en reasoning ni al cliente.
      const thinkRule = textRunaway?.inspectThink(normalized.content)
      if (thinkRule) {
        cutTextChannelTurn(thinkRule)
        return
      }
      // Ya armado: el think en blanco tampoco entra (inspectThink no dispara con blancos).
      if (textRunaway?.armed()) return
      reasoning += normalized.content
      if (reasoningStreamParser) {
        const streamed = reasoningStreamParser.push(normalized.content)
        await emitReasoningDelta(streamed.textDelta)
        recoveredReasoning += streamed.recoveredText
      }
      return
    }

    answerStarted = true
    if (pendingImages.length > 0) {
      await appendAnswer(`${pendingImages.join('\n\n')}\n\n`)
      pendingImages.forEach(item => emittedImages.add(item))
      pendingImages.length = 0
    }
    if (textRunaway) {
      const parsed = detectionParser.push(normalized.content)
      const stripped = detectionTagStripper.push(parsed.textDelta)
      // Reglas (b)/(c): al disparar, el texto de ESTE push no se admite; las llamadas ya
      // completadas en el mismo push si se recogen (bucle de abajo).
      const pushRule = textRunaway.inspectPush(parsed, stripped)
      if (pushRule) cutTextChannelTurn(pushRule)
      else streamedRawText += parsed.textDelta
      // Reglas (a)/(d): la llamada que toca el cap se entrega igual, y ahi se para.
      for (const call of parsed.completedCalls) {
        // El tope durante el drenaje del push que disparo el corte lo aplica la guarda
        // compartida (agent-turn.js#inspectCall), una sola vez para los tres llamadores.
        const callRule = textRunaway.inspectCall(call, collectTextCall)
        if (!callRule) continue
        cutTextChannelTurn(callRule)
        if (callRule === 'cap') break
      }
      textRunaway.endPush()
      // Cortado: el push disparador no llega a `answer`, ni al controlStreamParser, ni al
      // cliente. `stopRequested` destruye el upstream en el siguiente frame (sse.js).
      if (textRunaway.cutRule()) return
    }
    await appendAnswer(normalized.content)
  }, {
    shouldStop: () => stopRequested,
    // Read for as long as the client stays: it going away closes this attempt's
    // upstream and ends the read as ClientGoneError (utils/client-gone.js).
    client: options.client || null
  })

  const textChannelCut = !!textRunaway?.cutRule()
  // Tras un corte no se hace flush de ningun parser de texto: lo que queda en el buffer es
  // el resto del push descontrolado (medio trigger / medio payload) y el flush lo condenaria
  // como truncated_tool_call -> toolErrors>0 -> reintento (la puerta veta antes de la rama de
  // llamadas), anulando el corte.
  if (reasoningStreamParser && !textChannelCut) {
    const streamed = reasoningStreamParser.flush()
    await emitReasoningDelta(streamed.textDelta)
    recoveredReasoning += streamed.recoveredText
  }
  // El mismo guarda para la cadena control -> controlTool -> cliente. Hoy es defensa en
  // profundidad, no un camino vivo: el controlStreamParser solo emite dentro de un cuerpo
  // <agent_final>, y una ronda cortada que arrastre ese envoltorio la rechaza la puerta
  // (invalid_control) antes de entregar nada. Se queda porque la regla es "tras un corte no
  // se hace flush de NINGUN parser de texto" y el dia que la puerta se relaje esto ya esta bien.
  if (controlStreamParser && !textChannelCut) {
    await consumeControlStreamResult(controlStreamParser.flush())
  }

  // La ronda cortada se liquida con el parser de deteccion; las demas siguen re-parseando
  // `answer` entero como hasta ahora.
  const textTools = textChannelCut
    ? settledTextRound()
    : (hasTools
      ? parseToolCallsFromText(answer, { allowedToolNames, toolSchemas })
      : { cleanedText: answer, toolCalls: [], errors: [] })
  // Sin schemas, igual que el parser de streaming del canal de pensamiento (paridad con
  // anthropic.js:1721): el rescate por schema no promueve llamadas desde el think phase.
  const reasoningTools = hasTools && textTools.toolCalls.length === 0 && !textTools.cleanedText.trim()
    ? parseToolCallsFromText(reasoning, { allowedToolNames })
    : { cleanedText: reasoning, toolCalls: [], errors: [] }
  // 回合结束：打开中的原生调用按 round_end 关闭并排出，再 finalize() 单发结算 OpenAI
  // 形状的 tool_calls（原生的已排空，不会出来第二次）。
  let nativeToolCalls = []
  if (nativeTools) {
    nativeTools.closeOpen('round_end')
    drainPromotedNativeCalls()
    nativeToolCalls = [...promotedNativeCalls, ...nativeTools.finalize()]
  }
  // 部分 thinking 模型会把“整个可执行工具块”放进 think phase 后直接 EOF。
  // 仅当 thinking 除独立工具块外没有任何文字时才接纳，避免把推理中的示例或
  // 尚未决定执行的调用当成真实动作。
  const standaloneReasoningCalls = reasoningTools.toolCalls.length > 0 &&
    !reasoningTools.cleanedText.trim() &&
    reasoningTools.errors.length === 0
    ? reasoningTools.toolCalls
    : []
  // 原生优先（本运行时改动前的语义：`nativeToolCalls.length > 0 ? nativeToolCalls : 文本`）：
  // 有一个过闸的原生调用，本轮文本通道的调用整体丢弃 —— 两个通道合并会让一条写坏/顺手写的
  // 文本 [TOOL CALL] 与结构化的原生调用一起执行。这里整轮都在缓冲，丢得掉（anthropic.js
  // 的文本调用是内联发射的，收不回来）。登记簿仍管其余的同名同参数副本，再统一编号。
  const textChannelCalls = textTools.toolCalls.length > 0 ? textTools.toolCalls : standaloneReasoningCalls
  if (nativeToolCalls.length > 0 && textChannelCalls.length > 0) {
    logger.warn(
      `OpenAI Agent 本轮原生工具调用优先，丢弃文本通道的 ${textChannelCalls.length} 个调用（${textChannelCalls.map(call => call.function.name).join(', ')}）`,
      'AGENT'
    )
  }
  // Sembrado con las llamadas ya ejecutadas (chat-middleware.js#processRequestBody).
  // Una entrada sembrada NO suprime — solo deja un warn con nombre y ordinal.
  const admitToolCall = createToolCallLedger({ seed: options.tool_history_calls })
  const toolCalls = [
    ...nativeToolCalls,
    ...(nativeToolCalls.length > 0 ? [] : textChannelCalls)
  ]
    .filter(call => {
      if (admitToolCall(call)) return true
      logger.warn(`OpenAI Agent 本轮重复的工具调用（${call.function.name}，跨通道同名同参数），丢弃后到的副本`, 'AGENT')
      return false
    })
    .map((call, index) => ({ ...call, index }))
  // 文本来源与原生来源分开记：原生接纳时，文本来源的错误意味着 visibleText 里混着写坏的
  // [TOOL CALL]（evaluate 据此把正文置空）；原生来源的（平台调用的 unknown_tool 之类）不算。
  const textToolErrors = [
    ...(textTools.errors || []),
    ...(textTools.toolCalls.length === 0 && !textTools.cleanedText.trim()
      ? (reasoningTools.errors || [])
      : [])
  ]
  const toolErrors = [
    ...textToolErrors,
    ...(nativeTools?.getErrors?.() || [])
  ]
  const control = parseAgentControlText(textTools.cleanedText)
  // Registro del residuo condenado, ya rebasado a coordenadas de `visibleText`: la capa de
  // entrega (chat.js#prepareAgentOutput) lo pela por posición, gemela de anthropic.js:1501.
  // La DETECCIÓN no se toca — `visibleText` sigue byte a byte como salió del parser, porque
  // containsOrphanProtocolResidue decide malformed_protocol sobre él y pelarlo aquí apagaría
  // el reintento que hoy recupera la ronda.
  const residueSpans = hasTools
    ? rebaseResidueSpans(textTools.cleanedText, control.text, textTools.residueSpans, control.segments)
    : []
  const metadata = (acceptedResponseId && createdByResponseId.get(acceptedResponseId)) || primaryCreated || lastCreated || {
    chatId: null,
    parentId: null,
    responseId: acceptedResponseId
  }

  return {
    reasoning: standaloneReasoningCalls.length > 0 ? reasoningTools.cleanedText : reasoning,
    rawAnswer: answer,
    visibleText: control.text,
    controlKind: control.kind,
    // Residuo de protocolo condenado por el parser, en coordenadas de `visibleText`.
    // Hasta esta spec se calculaba y se tiraba al suelo: stripToolCallResidue tenía cuatro
    // llamadores en anthropic.js y CERO aquí, y por eso un `[END TOOL CALL]` huérfano salía
    // como texto del asistente (20 casos medidos sobre 192 sesiones reales).
    residueSpans,
    streamedVisibleText,
    recoveredContent,
    recoveredReasoning,
    streamedControlKind,
    streamedControlState: controlStreamParser?.getState?.() || null,
    toolCalls,
    toolErrors,
    textToolErrors,
    // 本轮过闸晋升的 Qwen 原生 function_call（已并入 toolCalls）。门禁凭它在 toolErrors
    // 否决与"正文不得与工具并存"之前接纳本轮。
    nativeToolCalls: promotedNativeCalls,
    // 平台拦截的现场证据：Defect A 丢弃的 role:function 帧的名字（去重、有上限）。
    // 门禁靠它识别"原生调用被平台吃掉、只剩叙述"的死亡回合。
    interceptedToolNames: normalizeDelta.interceptedToolNames,
    webSearchInfo,
    // 上游逐帧累计的 usage（null = 没报）；chat.js 的 normalizeAgentUsage 只补没报的字段
    upstreamUsage,
    upstreamFinishReason,
    upstreamCompleted: streamResult.completed,
    upstreamEventCount: streamResult.eventCount,
    sawDone: streamResult.sawDone,
    // La guarda de fuga destruyó el upstream a medias. La puerta lo usa para entregar la
    // ronda sin pasar por las reglas de reintento, y el reintento (si alguna vez lo hubiera)
    // para no volver a un chat_id cuya generación abortada sigue viva en Qwen.
    textChannelCut,
    upstreamStopped: streamResult.stopped === true,
    metadata: {
      ...metadata,
      responseId: metadata?.responseId || acceptedResponseId || null
    }
  }
}

const requiresToolCall = (toolChoice) => {
  if (toolChoice === 'required') return true
  return !!(toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name)
}

/**
 * La política de esta superficie, en los cuatro campos nombrados que la puerta entiende.
 * Hasta el ticket 07 estas cuatro reglas vivían como ramas propias dentro de una evaluación
 * local; los valores son los de siempre — este cableado no cambia ninguno.
 */
const openAIAgentGatePolicy = () => ({
  // 正文不得与工具并存: con agentTurnAllowProseWithTools=false la prosa junto a llamadas se
  // rechaza (asimetría deliberada con las superficies Anthropic, que sí la aceptan).
  proseWithTools: config.agentTurnAllowProseWithTools === true,
  // 裸正文不是完成: con agentTurnAcceptBareFinal=false la prosa sin envoltorio se reintenta.
  acceptBareFinal: config.agentTurnAcceptBareFinal === true,
  // El veto por error de herramienta manda sobre `required_tool`: el veto miraba ANTES de
  // `requiresToolCall` (una llamada inventada no satisface el tool_choice).
  toolErrorsBeforeRequired: true,
  // Y veta aunque haya una llamada parseada: una llamada parcial es una acción
  // silenciosamente equivocada (paridad con anthropic.js, donde decideRetryReason entrega
  // la llamada buena — allá el cliente recibe bloques discretos y puede actuar con lo que llegó).
  toolErrorsVetoWithCalls: true
})

/**
 * El snapshot de un intento tal como lo ve la puerta: solo hechos de ESTE intento.
 *
 * `protocolRecoverySpent` no es un hecho del intento sino del loop (la puerta no tiene cupo):
 * cuando el cupo compartido ya se gastó, el snapshot se presenta SIN la evidencia que ese
 * cupo existe para gastar —intercepted / malformed_protocol— y el intento se juzga por las
 * reglas normales. Es la semántica de siempre: 第二次拦截/残缺按原样交付, 原样交付胜过死循环.
 *
 * `hasTools` va explícito: la puerta asume `true` cuando falta (correcto para las superficies
 * Anthropic, una herencia silenciosa aquí). Los dos hechos de petición son los únicos que no
 * salen del intento.
 */
const buildOpenAIAgentGateSnapshot = (attempt, options = {}, protocolRecoverySpent = false) => ({
  finishReason: attempt.upstreamFinishReason,
  visibleText: attempt.visibleText,
  controlKind: attempt.controlKind,
  toolCalls: attempt.toolCalls,
  toolErrors: attempt.toolErrors,
  textToolErrors: attempt.textToolErrors,
  nativeToolCalls: attempt.nativeToolCalls,
  interceptedToolNames: protocolRecoverySpent ? [] : attempt.interceptedToolNames,
  // Esta superficie no detecta el think leak ni la narración sin ejecución: son vocabulario
  // de las superficies sin envoltorio de control (parseAgentControlText nunca devuelve null).
  thinkEvidence: false,
  // Las llamadas de esta superficie solo viajan al aceptar el intento: nunca hay un bloque
  // ya entregado al cliente cuando la puerta juzga.
  callsDelivered: false,
  textChannelCut: attempt.textChannelCut === true,
  // El residuo se mide SIEMPRE y en crudo: la supresión de la entrega no depende del cupo de
  // recuperación — el código viejo llamaba containsOrphanProtocolResidue sin condición para
  // decidir si el texto viajaba. Lo que el cupo gatea es el REINTENTO por malformed_protocol,
  // y eso viaja como campo aparte para que la puerta no tenga que adivinar cuál de los dos
  // usos está mirando.
  orphanResidue: containsOrphanProtocolResidue(attempt.visibleText),
  protocolRecoverySpent,
  hasTools: options.has_tools !== false,
  requiresToolCall: requiresToolCall(options.tool_choice)
})

/**
 * Las redacciones propias de esta superficie, para los tokens donde el texto del mapa de la
 * puerta dice otra cosa: su envoltorio de control tiene su propio hint (`empty`,
 * `required_tool`) y `prose_with_tools` conserva el cuerpo `invalid_tool_call` de
 * agent-turn.js, que es el texto que la puerta da a ese token. El resto (bare, invalid_control,
 * intercepted, malformed_protocol) sale del mapa compartido, byte a byte como siempre.
 */
// Sólo las dos razones cuyo TEXTO difiere del que sirve la puerta: `empty` y `required_tool`
// tienen redacción propia en esta superficie. `prose_with_tools` no está acá porque el
// constructor de la puerta ya devuelve exactamente este texto — tenerlo en los dos lados era
// un segundo hogar que podía derivar sin que nada lo notara.
const OPENAI_LOCAL_HINTS = Object.freeze({
  [REASONS.EMPTY]: () => buildAgentRetryHint('empty'),
  [REASONS.REQUIRED_TOOL]: () => buildAgentRetryHint('required_tool')
})

/**
 * El hint de una razón. `tool_error` entra por el constructor compartido y ESO es el cambio
 * declarado del ticket 07: con el vocabulario fusionado el texto gana el apéndice que nombra
 * los nombres inventados y los argumentos inválidos — el único texto que hace recuperable un
 * nombre desconocido. `allowedToolNames` viaja siempre: omitirlo descarta el apéndice en
 * silencio (la trampa anotada por la revisión del ticket 05).
 */
const openAIRetryHint = (reason, snapshot, options = {}) => {
  const local = OPENAI_LOCAL_HINTS[reason]
  if (local) return local()
  return retryHintFor(reason, snapshot, {
    toolChoice: options.tool_choice,
    allowedToolNames: options.allowed_tool_names
  })
}

/** La razón de cierre que viaja al cliente. La puerta acepta con `stop`/`tool_calls`: conoce
 * los tokens de truncamiento (los importa para decidir) pero no los emite, así que una ronda
 * aceptada por finish terminal conserva el suyo (max_tokens se normaliza a length, como
 * siempre). */
const wireFinishReason = (attempt, evaluation) =>
  TERMINAL_FINISH_REASONS.has(attempt.upstreamFinishReason)
    ? (attempt.upstreamFinishReason === 'max_tokens' ? 'length' : attempt.upstreamFinishReason)
    : evaluation.finishReason

/**
 * El error de agotamiento. El texto por razón lo sirve el mapa de la puerta
 * (`EXHAUSTED_TURN_MESSAGES`); el status y el código de cable son vocabulario de ESTA
 * superficie y se quedan aquí. El código de cable no cambió con el renombre del vocabulario:
 * las dos mitades del viejo `invalid_tool_call` (tool_error / prose_with_tools) siguen
 * saliendo como `invalid_tool_call`.
 */
const exhaustedError = (attempt, retryReason) => {
  if (retryReason === REASONS.EMPTY && !String(attempt?.reasoning || '').trim()) {
    return {
      status: 503,
      message: '上游连续返回空 Agent 回合，任务状态未被标记为完成',
      code: 'upstream_unavailable'
    }
  }
  return {
    // 502, no 429. Nada de esto fue un límite de tasa: es un desacuerdo de protocolo con el
    // upstream. Con 429, chat.js#writeOpenAIHttpError lo etiquetaba `rate_limit_error`, y un
    // cliente agéntico lee eso como "te están limitando, échate atrás y reintenta el turno
    // entero" — multiplicando el gasto de cuota de la cuenta contra la que ya se falló.
    // El 429 real (Qwen RateLimited) sigue saliendo por chat.image.video.js.
    status: 502,
    message: EXHAUSTED_TURN_MESSAGES[retryReason] || '上游未能生成有效的 Agent 回合',
    code: retryReason === REASONS.TOOL_ERROR || retryReason === REASONS.PROSE_WITH_TOOLS
      ? 'invalid_tool_call'
      : 'upstream_agent_turn_incomplete'
  }
}

/**
 * 执行严格 Agent 回合：每个 attempt 完全隔离；只有有效工具调用、显式完成/阻塞，
 * 或标准非重试终止原因才能提交给客户端。
 */
const runOpenAIAgentTurn = async (initialResponse, options = {}) => {
  const requestSender = options.sendChatRequest
  const maxAttempts = resolveAttemptBudget(options.agent_turn_max_attempts, config.agentTurnMaxAttempts)
  let currentResponse = initialResponse
  let lastAttempt = null
  let lastEvaluation = null
  let upstreamContext = { ...(options.upstream_context || {}) }
  let currentAccount = options.currentAccount || upstreamContext.currentAccount || null
  let retryBaseBody = options.upstream_request_body || options.requestBody
  let currentUpstreamOptions = { ...(options.upstreamOptions || {}) }
  const attemptedAccounts = new Set(currentAccount?.email ? [currentAccount.email] : [])
  let deliveredOutput = false
  let challengeFailovers = 0
  // Since Qwen2API-jy9 (2026-11-30): the switches of the daily-limit notice are under the request's budget —
  // the ceiling and the age of utils/whole-answer-retry.js — as on the other two roads. The controller's retry
  // holds the count for the request, its clock started with the request; a caller that brings none gets one
  // here, counted from the turn's start. The require is lazy, as in upstream-error.js#noteDailyLimitNotice:
  // the retry module loads the request module, and that the account manager, which starts timers as it loads.
  const takeNoticeSwitch = options.wholeAnswerRetry?.takeNoticeSwitch ||
    require('./whole-answer-retry.js').createWholeAnswerRetry({ client: options.client }).takeNoticeSwitch
  const observeDelivery = callback => typeof callback === 'function'
    ? async (text, metadata) => {
        if (text) deliveredOutput = true
        await callback(text, metadata)
      }
    : null
  const deliveryCallbacks = {
    on_reasoning_delta: observeDelivery(options.on_reasoning_delta),
    on_content_delta: observeDelivery(options.on_content_delta)
  }
  const sendBoundRequest = async (body, upstreamOptions) => {
    try {
      return await requestSender(body, { ...upstreamOptions, currentAccount })
    } catch (error) {
      recordFailedAccount(error, currentAccount, upstreamModelOf(retryBaseBody))
      throw error
    }
  }
  // Gone with the client: what its request says (utils/client-gone.js), or what
  // a caller that keeps a watch of its own says. Neither a failover nor a retry
  // is started for it.
  const clientDisconnected = () => options.client?.gone() === true || options.isClientDisconnected?.() === true
  let attemptsMade = 0
  // 协议恢复重试（intercepted / malformed_protocol 共享）整个请求只允许一次。用过之后 el
  // snapshot se presenta sin esa evidencia, y el segundo interceptado/残缺 se juzga por las
  // reglas normales (原样交付胜过死循环).
  let protocolRecoveryRetried = false

  const mergePresent = (base, extra) => {
    const merged = { ...base }
    for (const [key, value] of Object.entries(extra || {})) {
      if (value !== null && value !== undefined && value !== '') merged[key] = value
    }
    return merged
  }

  for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber++) {
    attemptsMade = attemptNumber
    let attempt
    try {
      attempt = await collectOpenAIAgentAttempt(currentResponse, {
        ...options,
        ...deliveryCallbacks,
        attempt_number: attemptNumber
      })
      // Since Qwen2API-0mj (2026-11-30): an attempt whose answer is qwen's daily-limit notice is the
      // limit, not an answer — read here, where the attempt is whole and `deliveredOutput` (below) says
      // whether the client saw any of it. The error is a quota's, so the catch does with it what it
      // does with a quota: marks the pair "account + model", and switches accounts while nothing was delivered.
      assertAnswerIsNotDailyLimitNotice(
        attempt.rawAnswer, attempt.reasoning, currentAccount, upstreamModelOf(retryBaseBody)
      )
    } catch (error) {
      if (!(error instanceof UpstreamResponseError)) throw error
      const notice = error instanceof DailyLimitNoticeError
      // Since Qwen2API-0mj (2026-11-30): a quota failure marks "account + model" — the model the sent body names.
      // The notice's pair was marked where the answer was read (utils/upstream-error.js#noteDailyLimitNotice),
      // and the error says so: it is not marked again here — the mark, its line and the counter of the logs
      // stay one per notice.
      if (!(notice && error.accountFailureRecorded)) {
        recordFailedAccount(error, currentAccount, upstreamModelOf(retryBaseBody))
      }
      const quotaFailure = isRateLimitError(error)
      const challengeFailure = isWafChallengeError(error)
      const replayBody = (quotaFailure || challengeFailure) && !deliveredOutput
        ? createAccountReplayBody(options.requestBody)
        : null
      if (!replayBody || !currentAccount?.email || !(error.accountFailureRecorded || challengeFailure) ||
          (!notice && attemptNumber >= maxAttempts) || typeof requestSender !== 'function' ||
          clientDisconnected() || (challengeFailure && challengeFailovers >= 1)) {
        throw error
      }
      // Since Qwen2API-0mj (2026-11-30): the notice gets the turn a switch to another account. Since Qwen2API-jy9:
      // as many as the request has left for it — under the ceiling and by its age, asked of the controller's
      // retry (utils/whole-answer-retry.js#takeNoticeSwitch) —, while another account is left for the model. With
      // none of that left, the notice on the account it switched to is the limit of that pair too, and goes
      // back as the 429 it is. The frame error's quota keeps its rule of the attempt budget; a round that was
      // the notice is no attempt of the model's, and is not held to it. The switch is taken here, where it is
      // made: refused above for another reason, no switch is spent.
      if (notice && !takeNoticeSwitch()) throw error

      // Since Qwen2API-0mj (2026-11-30): taken for the request's model — an account whose quota mark is
      // for another model is a healthy replacement for this request.
      // Since Qwen2API-jjw (2026-12-01): the accounts whose session refused this request so far are passed over too
      // (utils/whole-answer-retry.js#refusedSessions). The rotator's choice is the least recently used account —
      // the one that refused a moment ago, once the whole retry switched the request away from it: taken back, it
      // would refuse again, and the client would get the 502 the retry had just spared it.
      const refusedSessions = options.wholeAnswerRetry?.refusedSessions?.() || []
      const replacementAccount = require('./account.js').getAccount([...new Set([...attemptedAccounts, ...refusedSessions])], upstreamModelOf(replayBody))
      if (!replacementAccount?.token || attemptedAccounts.has(replacementAccount.email) || refusedSessions.includes(replacementAccount.email)) {
        // Since Qwen2API-jy9 (2026-11-30): nobody left to switch to. Every account out of the model is said with
        // the wait of its soonest mark, as the request module says it when it refuses a request for want of an
        // account (utils/upstream-error.js#withQuotaWait); with an account still unmarked — passed over for
        // another reason —, the notice's error is the 429 it is.
        const waitMs = require('./account.js').quotaWaitMsFor(upstreamModelOf(replayBody))
        throw waitMs === null
          ? error
          : withQuotaWait(error, { rateLimited: true, retryAfter: Math.max(1, Math.ceil(waitMs / 1000)) })
      }
      attemptedAccounts.add(replacementAccount.email)
      if (challengeFailure) challengeFailovers += 1
      logger.warn(`Agent attempt ${attemptNumber}/${maxAttempts}: ${error.code}${error instanceof DailyLimitNoticeError ? ` (${DAILY_LIMIT_RETRY_LOG})` : ''}; retrying with a different healthy account`, 'AGENT')
      currentAccount = replacementAccount
      // Re-externalize the original complete prompt; never reuse another account's
      // conversation IDs or a shortened prompt. A quota switch also re-uploads the history.
      // A chat challenge keeps the history prefix: Qwen refused before reading it, the
      // prefix is not tied to an account (normal rotation reuses it across accounts too),
      // and re-uploading it on every challenge is what exhausts the parse budget.
      // Since Qwen2API-0mj (2026-11-30): the daily-limit notice keeps it for the same reason —
      // qwen answered without reading the history (14 prompt tokens against 1306 of an answer,
      // measured live) —, as the switch of the other two roads keeps it.
      currentUpstreamOptions = {
        ...currentUpstreamOptions,
        contextPrefixKey: challengeFailure || error instanceof DailyLimitNoticeError
          ? currentUpstreamOptions.contextPrefixKey
          : null,
        allowContextCompaction: false
      }
      const retryResponse = await sendBoundRequest(replayBody, {
        ...currentUpstreamOptions,
        chatId: null,
        parentId: null,
        agentRetry: true
      })
      if (!retryResponse?.status || !retryResponse.response) {
        // A switch that could not even start keeps its cause: a challenge is still a
        // retryable 503 and quota a 429, both with Retry-After — not an opaque 502.
        if (challengeFailure || quotaFailure) throw error
        return {
          ok: false,
          error: { status: 502, message: retryResponse?.message || 'Account failover request failed', code: 'upstream_retry_failed' },
          attempt: null,
          attempts: attemptNumber,
          currentAccount
        }
      }
      currentAccount = retryResponse.currentAccount || currentAccount
      attemptedAccounts.add(currentAccount.email)
      currentResponse = retryResponse.response
      retryBaseBody = retryResponse.requestBody || replayBody
      upstreamContext = { chatId: retryResponse.chatId || null, parentId: null, responseId: null }
      // Since Qwen2API-jy9 (2026-11-30): the round that was the notice is no attempt of the model's — it is not
      // counted as one, and the round that replaces it has the number it had. The loop counts one on as it goes on.
      if (notice) attemptNumber -= 1
      continue
    }
    // La decisión es de la puerta: un snapshot de este intento más la política de esta
    // superficie. El cupo de recuperación de protocolo es del loop, y viaja como ausencia de
    // evidencia en el snapshot (ver buildOpenAIAgentGateSnapshot).
    const snapshot = buildOpenAIAgentGateSnapshot(attempt, options, protocolRecoveryRetried)
    const evaluation = gate(snapshot, openAIAgentGatePolicy())
    lastAttempt = attempt
    lastEvaluation = evaluation
    upstreamContext = mergePresent(upstreamContext, attempt.metadata)

    if (evaluation.verdict === 'accept') {
      // 恢复名额已用而本轮仍带拦截/残渣证据 = 第二次事故按原样交付。留一行日志，
      // 生产环境要能区分"提示被采纳、回合恢复"和"第二次、原样交付"。
      if (protocolRecoveryRetried && attempt.toolCalls.length === 0 &&
          ((attempt.interceptedToolNames?.length || 0) > 0 ||
            containsOrphanProtocolResidue(attempt.visibleText))) {
        const giveUpDrops = (attempt.interceptedToolNames?.length || 0) > 0
          ? ` (dropped: ${attempt.interceptedToolNames.join(', ')})`
          : ''
        logger.warn(
          `Agent 协议恢复重试已用完，第二次拦截/残缺协议按原样交付${giveUpDrops}`,
          'AGENT'
        )
      }
      // Solo ahora que la ronda quedó aceptada: si se hubiera emitido al vuelo, cada
      // intento rechazado habría dejado otra copia en el stream del cliente.
      if (attempt.recoveredReasoning && typeof options.on_reasoning_delta === 'function') {
        await options.on_reasoning_delta(attempt.recoveredReasoning, { attemptNumber })
      }
      if (attempt.recoveredContent && typeof options.on_content_delta === 'function') {
        await options.on_content_delta(attempt.recoveredContent, {
          attemptNumber,
          kind: attempt.streamedControlKind
        })
      }
      if (evaluation.suppressVisibleText) {
        logger.warn('OpenAI Agent 原生接纳的回合正文带文本工具错误/协议残渣，content 置空只交付 tool_calls', 'AGENT')
      }
      return {
        ok: true,
        currentAccount,
        attempt,
        finishReason: wireFinishReason(attempt, evaluation),
        attempts: attemptNumber,
        // 原生接纳但正文被文本 [TOOL CALL] 残渣污染：交付层不转发 visibleText。
        suppressVisibleText: evaluation.suppressVisibleText === true
      }
    }

    // 有丢弃帧时任何拒绝理由都带上名字：tool_error/required_tool 优先级更高
    // 时拦截会被盖住，这行日志是生产环境验证拦截确实发生的抓手。
    const dropSuffix = (attempt.interceptedToolNames?.length || 0) > 0
      ? `; dropped: ${attempt.interceptedToolNames.join(', ')}`
      : ''
    // La razón ES el detalle desde el ticket 07: el viejo `invalid_tool_call` se partió en
    // `tool_error` (errores de herramienta) y `prose_with_tools` (prosa junto a llamadas) —
    // los dos distinguibles por logs, como desde el incidente 2026-09-06.
    logger.warn(
      `Agent attempt ${attemptNumber}/${maxAttempts} 被回合门禁拒绝 (${evaluation.reason}${dropSuffix})`,
      'AGENT'
    )
    if (attempt.streamedVisibleText) {
      return {
        ok: false,
        error: {
          status: 422,
          message: '上游在已开始流式输出正式回复后返回了无效的 Agent 结束结构',
          code: 'upstream_agent_stream_invalidated'
        },
        attempt,
        attempts: attemptNumber
      }
    }
    if (attemptNumber >= maxAttempts || typeof requestSender !== 'function' || clientDisconnected()) break

    if (PROTOCOL_RECOVERY_REASONS.has(evaluation.reason)) {
      protocolRecoveryRetried = true
    }
    let retryHint = openAIRetryHint(evaluation.reason, snapshot, options)
    // 别的理由（tool_error/required_tool）盖住拦截时，提示词仍要把关键
    // 事实带上：调用没到客户端。不动优先级、不动名额。No se duplica: el hint local de
    // `required_tool` no trae el hecho (el mapa de la puerta sí lo agrega para ese token, y
    // por eso ese token no entra por el mapa).
    if (evaluation.reason !== REASONS.INTERCEPTED &&
        attempt.toolCalls.length === 0 &&
        (attempt.interceptedToolNames?.length || 0) > 0) {
      retryHint = `${retryHint}\n${buildAgentRetryHint('intercepted')}`
    }
    const retryBody = appendRetryHint(retryBaseBody, retryHint)
    // Tras un corte el upstream de esta ronda se destruyó a medias: en Qwen esa generación
    // sigue "in progress" unos segundos y un POST al mismo chat_id responde CHAT_IN_PROGRESS
    // (visto 2026-09-06 20:29 en qwen-next). Defensa en profundidad — hoy toda ronda cortada
    // con llamadas se acepta arriba y no llega aquí —: el reintento abre chat nuevo.
    const chatBusy = attempt.textChannelCut === true || attempt.upstreamStopped === true
    const retryResponse = await sendBoundRequest(retryBody, {
      // Opciones de contexto de la peticion original (compactar / clave del prefijo de
      // historial): sin ellas el reenvio no puede reutilizar el adjunto y quema un parse.
      ...currentUpstreamOptions,
      chatId: chatBusy ? null : (upstreamContext.chatId || null),
      parentId: chatBusy ? null : (upstreamContext.responseId || null),
      agentRetry: true
    })
    if (!retryResponse?.status || !retryResponse.response) {
      // El reenvio de correccion tampoco arranco: su fallo dice por que (cuota 429, transporte
      // 503, opaco 502) en vez de aplanarse en un 502 mudo. Sin veredicto se conserva el 502
      // y el code de siempre.
      return {
        ok: false,
        error: openAIErrorShape(
          retryResponse?.failure || unclassifiedFailure(502),
          retryResponse?.message || 'Agent 回合纠正请求失败',
          'upstream_retry_failed'
        ),
        attempt,
        attempts: attemptNumber
      }
    }
    currentResponse = retryResponse.response
    currentAccount = retryResponse.currentAccount || currentAccount
    if (currentAccount?.email) attemptedAccounts.add(currentAccount.email)
    upstreamContext = mergePresent(upstreamContext, {
      chatId: retryResponse.chatId,
      currentAccount: retryResponse.currentAccount
    })
  }

  // NO hay cupo de rendición para `invalid_control`, y es deliberado.
  //
  // Se probó darle uno (entregar el texto pelado con finish_reason=stop tras agotar los
  // intentos) y la verificación adversaria lo tumbó por tres motivos, los tres reproducidos:
  //  - Su justificación era "el modelo SÍ declaró el cierre, sólo escribió mal el envoltorio".
  //    Falso para casi todo lo que le llegaba: tras anclar el cierre al final, las formas que
  //    siguen cayendo en invalid_control son exactamente las que NO declaran un cierre legible
  //    —desbalanceadas («<agent_final>respuesta a medio envolver», sin cierre), invertidas,
  //    dobles, y las dos familias a la vez— es decir el mismo caso que `bare` y `empty` tienen
  //    vetado. Entregaba «terminé» y «necesito tu contraseña» como un turno completo.
  //  - No estaba atado al agotamiento real: el `break` de arriba también salta cuando no hay
  //    requestSender, así que la PRIMERA ronda malformada se entregaba como stop con
  //    attempts=1, sin un solo reintento.
  //  - En SSE ni siquiera se alcanzaba para su propio caso de prueba: con on_content_delta
  //    cableado (chat.js), el texto ya emitido dispara antes el 422 de stream invalidado.
  //
  // Regla que manda, config/index.js:58: 耗尽后必须显式失败，绝不能伪装成 finish_reason=stop.
  // El arreglo real de la fuga de 429 es el desenvoltorio tolerante de arriba, que acepta la
  // forma medida en vivo al PRIMER intento; cuando eso no aplica, agotar es agotar.
  return {
    ok: false,
    currentAccount,
    error: exhaustedError(lastAttempt, lastEvaluation?.reason),
    attempt: lastAttempt,
    attempts: attemptsMade
  }
}

module.exports = {
  normalizeCreatedMetadata,
  buildOpenAIAgentGateSnapshot,
  openAIAgentGatePolicy,
  collectOpenAIAgentAttempt,
  runOpenAIAgentTurn,
  // chat.js 旧路径共用的原生帧喂入
  feedNativeFrame
}
