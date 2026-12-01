const { isJson, generateUUID } = require('../utils/tools.js');
const { createUsageObject, mergeUpstreamUsage, reportUsage } = require('../utils/precise-tokenizer.js');
const { sendChatRequest, invalidateContextPrefix } = require('../utils/request.js');
const { buildContextPrefixKey } = require('../utils/context-prefix-cache.js');
const {
  gate,
  REASONS,
  PROTOCOL_RECOVERY_REASONS,
  resolveAttemptBudget,
  retryHintFor,
  appendRetryHint
} = require('../utils/agent-turn-gate.js');
const accountManager = require('../utils/account.js');
const {
  isChatType, isThinkingEnabled, parserModel, parserMessages, isThinkPhase, extractMediaToFiles,
  createUpstreamDeltaNormalizer, createClientToolNamePredicate, willBeFolded,
  // Fuente unica del tope por turno. Antes esto era un literal `= 4` propio dentro de
  // buildInternalRequest: dos numeros que nada relacionaba, y bajar ESTE a 2 no rompia
  // ninguna de las 889 pruebas. Ver chat-helpers.js#HARVEST_MEDIA_CAP.
  HARVEST_MEDIA_CAP,
  // La unica cuenta de una peticion (Qwen2API-fjk): las imagenes se suben desde su pagina
  // y el chat se crea en ella tambien.
  oneAccountForRequest
} = require('../utils/chat-helpers.js');
const {
  buildToolSystemPrompt,
  foldToolMessages,
  parseToolCallsFromText,
  createToolCallStreamParser,
  createNativeToolCallAccumulator,
  containsOrphanProtocolResidue,
  stripToolCallResidue,
  ANSWER_PHASES
} = require('../utils/tool-prompt.js');
const {
  createAgentTagStripper,
  stripAgentTags,
  buildAgentTurnDirective,
  buildToolHistoryLedger,
  extractHistoryToolCalls,
  // Gemelo de chat-helpers.js#harvestCurrentTurnMedia. La igualdad de la nota ya no es una
  // promesa de comentario: los dos caminos llaman a ESTE escritor, que compone la linea y
  // la apunta fuera del contenido. Lo que si difiere es la forma que cada uno puede
  // escribir —— la cosecha OpenAI solo visita el turno en curso, asi que nunca necesita la
  // variante «not included»; este camino desvia el medio en el aplanado, ve tambien los
  // turnos anteriores y por eso tiene que elegir.
  writeToolResultMediaNote,
  // Guarda de fuga del canal de texto: una sola implementacion para ambos caminos
  // (spec agent-turn-cutoff-openai-parity). El `tag` de logging es parametro.
  createToolCallLedger,
  resolveTextToolCallCap,
  createTextChannelRunawayGuard,
  // Misma regla de neutralizacion que usan el fold y el ledger para un cuerpo de
  // resultado: el texto de un bloque `thinking` es contenido que vuelve al prompt y
  // puede citar marcadores, incluido el delimitador que lo envuelve.
  neutraliseUntrustedBody,
  defuseThinkingMarkers,
  trimLoneSurrogates
} = require('../utils/agent-turn.js');
const { ensureAgentCurrentEnvelope } = require('../middlewares/chat-middleware.js');
const { mapIncomingModel } = require('../utils/model-map.js');
const { createUpstreamResponseFilter } = require('../utils/sse.js');
const { watchClient, isClientGone, consumeWhileClientStays } = require('../utils/client-gone.js');
const { createWholeAnswerRetry } = require('../utils/whole-answer-retry.js');
const { logger } = require('../utils/logger');
const {
  assertNoUpstreamFailure,
  describeUpstreamFailure,
  isRateLimitError,
  isTransportInterruption,
  isWafChallengeError,
  noteRateLimitedAccount,
  unclassifiedFailure,
  upstreamModelOf,
  assertAnswerIsNotDailyLimitNotice,
  createDailyLimitNoticeWatch,
  noteDailyLimitNotice,
  DailyLimitNoticeError,
  withQuotaWait,
  DAILY_LIMIT_RETRY_LOG,
  RATE_LIMIT_ANTHROPIC_TYPE,
  UpstreamResponseError
} = require('../utils/upstream-error.js');
const { describeEgress } = require('../utils/proxy-helper.js');
const { recordFailedAccount } = require('../utils/agent-account-failover.js');
const {
  analyzeAnthropicCompatibility,
  buildAnthropicCompatibilityHeaders
} = require('./anthropic.compatibility.js');

const mapAnthropicStopReason = (upstreamReason, hasToolCalls, upstreamCompleted) => {
  // El truncamiento manda SOBRE tool_use. Un turno que el upstream corto a mitad de
  // emision puede llevar una llamada con los argumentos incompletos; `tool_use` le dice
  // al cliente "ya termine de pedirla, ejecutala" y la ejecuta igual. La API nativa
  // reporta `max_tokens` ahi: el turno no termino. Los bloques `tool_use` ya emitidos
  // siguen viajando —— esto es precedencia de stop_reason, no supresion de la llamada.
  if (upstreamReason === 'length' || upstreamReason === 'max_tokens') return 'max_tokens';
  if (hasToolCalls) return 'tool_use';
  if (upstreamReason === 'stop_sequence') return 'stop_sequence';
  if (upstreamReason === 'content_filter' || upstreamReason === 'refusal') return 'refusal';
  if (upstreamReason === 'stop' || upstreamReason === 'end_turn') return 'end_turn';
  if (!upstreamReason && upstreamCompleted) return 'end_turn';
  return null;
};

/**
 * Acuna un id de `tool_use` en el espacio de nombres nativo de Anthropic.
 * @returns {string} `toolu_` + 24 hex minusculas
 */
const newAnthropicToolUseId = () => `toolu_${generateUUID().replace(/-/g, '').slice(0, 24)}`;

const ANTHROPIC_TOOL_USE_ID = /^toolu_[0-9a-f]{24}$/;
// La forma que acuna el constructor compartido (tool-prompt.js createToolCallObject /
// buildEmitted): `call_` + los mismos 24 hex.
const SHARED_TOOL_CALL_ID = /^call_([0-9a-f]{24})$/;

/**
 * Reetiqueta al namespace nativo el id de una llamada en el BORDE DE EMISION de esta
 * ruta. La reescritura no puede vivir en el constructor compartido: /v1/chat/completions
 * emite `call_` y esa forma es parte de su contrato. Los dos sitios de emision de
 * /v1/messages (stream `emitToolUse` y el bucle no-stream que arma `content[]`) son
 * gemelos y llaman aqui los dos.
 *
 * El reetiquetado conserva los 24 hex, asi que dos llamadas distintas del mismo turno
 * (ids frescos por UUID) siguen siendo distintas. Un id de otra forma no se puede
 * reetiquetar sin arriesgar colisiones: se acuna uno nuevo.
 *
 * Ojo con la direccion de ENTRADA: `flattenAnthropicMessages` NO pasa por aqui. Ahi el
 * id lo pone el cliente (`toolu_01LhEfp5...`, base62, no 24 hex) y es la clave que
 * enlaza el `tool_use` con su `tool_result`; reescribirlo romperia la correlacion.
 *
 * @param {string} id - id de la llamada tal como lo acuno el constructor compartido
 * @returns {string} id en el namespace `toolu_`
 */
const toAnthropicToolUseId = (id) => {
  if (typeof id === 'string') {
    if (ANTHROPIC_TOOL_USE_ID.test(id)) return id;
    const shared = SHARED_TOOL_CALL_ID.exec(id);
    if (shared) return `toolu_${shared[1]}`;
  }
  return newAnthropicToolUseId();
};

/**
 * Un veredicto de upstream en la forma de error de cable Anthropic, mientras la respuesta
 * sigue libre. Es la unica traduccion: la usan la via de excepcion y la via de retorno del
 * modulo de request, que antes contestaba un 500 `api_error` para todo.
 * @param {object} res - Respuesta HTTP
 * @param {{rateLimited: boolean, overloaded: boolean, status: number, retryAfter: number|null}} failure
 * @param {string} message - Mensaje para el cliente
 */
const anthropicErrorType = (failure) => failure.rateLimited
  ? RATE_LIMIT_ANTHROPIC_TYPE
  : (failure.overloaded ? 'overloaded_error' : 'api_error');

const writeAnthropicHttpFailure = (res, failure, message) => {
  const errorType = anthropicErrorType(failure);
  // Retry-After solo con una espera que mando el upstream de verdad.
  if (failure.retryAfter !== null) res.set({ 'Retry-After': String(failure.retryAfter) });
  return res.status(failure.status).json({
    type: 'error',
    error: { type: errorType, message, ...(failure.code ? { code: failure.code } : {}) }
  });
};

const writeAnthropicError = (res, message, errorType = 'api_error', retryAfterSeconds = null) => {
  const error = { type: errorType, message };
  // A media transmision la cabecera Retry-After ya no se puede poner: el evento es el
  // unico canal que le queda al cliente, asi que la espera tiene que viajar dentro.
  // Solo si el upstream la dio de verdad (utils/upstream-error#rateLimitRetryAfterSeconds).
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    error.retry_after = retryAfterSeconds;
  }
  writeAnthropicEvent(res, 'error', { type: 'error', error });
  res.end();
};

/**
 * 安全累计 chat stats（与 chat.js attributeChatUsage 共享语义）
 * 静默吞掉异常——stats 累计失败不应中断响应
 * 同 epic notes: tool-retry 全归属主账户（精度损失可接受）
 * @param {Object} account - 主请求账户对象
 * @param {number} promptTokens - 输入 tokens
 * @param {number} completionTokens - 输出 tokens
 */
const attributeChatUsage = (account, promptTokens, completionTokens) => {
  if (!account || !account.email) return;
  try {
    accountManager.accumulateStats(account.email, 'chat', {
      input: Number(promptTokens) || 0,
      output: Number(completionTokens) || 0
    });
  } catch (e) {
    // 静默
  }
};

/**
 * Anthropic stop_reason 枚举
 * @typedef {('end_turn'|'tool_use'|'max_tokens'|'stop_sequence')} AnthropicStopReason
 */

/**
 * 将 Anthropic system 字段规范为字符串
 * @param {string|Array<Object>} system - Anthropic system
 * @returns {string} 合并后的 system 文本
 */
const normalizeAnthropicSystem = (system) => {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .filter(b => b && b.type === 'text')
      .map(b => b.text || '')
      .join('\n');
  }
  return '';
};

/**
 * 将 Anthropic tools 列表转为 OpenAI 风格供 buildToolSystemPrompt 使用
 * @param {Array<Object>} tools - Anthropic 工具定义
 * @returns {Array<Object>} OpenAI 风格工具定义
 */
const normalizeAnthropicTools = (tools) => {
  if (!Array.isArray(tools)) return [];
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema || { type: 'object', properties: {} }
    }
  }));
};

/**
 * 将 Anthropic tool_choice 转为内部统一形式
 * @param {Object} toolChoice - Anthropic tool_choice
 * @returns {string|Object|undefined} OpenAI 风格 tool_choice
 */
const normalizeAnthropicToolChoice = (toolChoice) => {
  if (!toolChoice || typeof toolChoice !== 'object') return undefined;
  if (toolChoice.type === 'auto') return 'auto';
  if (toolChoice.type === 'any') return 'required';
  if (toolChoice.type === 'tool' && toolChoice.name) {
    return { type: 'function', function: { name: toolChoice.name } };
  }
  if (toolChoice.type === 'none') return 'none';
  return undefined;
};

/**
 * 把一个 Anthropic `image` 块转成 parserMessages 认识的 OpenAI `image_url` 项。
 * base64 source 转 data URI（由 normalizeMediaContentItem 负责上传），url source 直接透传。
 * 单一实现：普通 image 块和 tool_result 里的 image 块共用它。
 * @param {Object} block - Anthropic image 块
 * @returns {{type: 'image_url', image_url: {url: string}}|null} 无法取到 url 时返回 null
 */
const anthropicImageBlockToItem = (block) => {
  const src = block?.source || {};
  const url = src.type === 'base64' && src.data
    ? `data:${src.media_type || 'image/png'};base64,${src.data}`
    : (src.url || '');
  return url ? { type: 'image_url', image_url: { url } } : null;
};

// Los bloques `thinking` / `redacted_thinking` que llegan de vuelta.
//
// Antes se tiraban: la rama `assistant` ni siquiera tenia clausula (el bloque se caia
// del if/else sin dejar rastro) y la rama `user` lo descartaba a proposito. Con extended
// thinking + tools, Claude Code reenvia el `thinking` JUNTO al `tool_use` que produjo,
// asi que tirarlo borra el registro que el propio modelo dejo de POR QUE hizo esa
// llamada — justo lo que alimenta el duplicado que este plan ataca.
//
// El delimitador es de la misma familia que los marcadores que el modelo ya ve en la
// historia (`[TOOL CALL #1]`, `[TOOL RESULT #1: Read]`), y por construccion no dispara
// TOOL_CALL_TRIGGER_RE (tool-prompt.js:82), que exige `tool call` tras el corchete.
const THINKING_OPEN = '[THINKING]';
const THINKING_CLOSE = '[END THINKING]';
// `redacted_thinking` trae bytes opacos cifrados: no le dicen nada a Qwen y pueden ser
// enormes. Se marca que hubo razonamiento y se tira el payload.
const REDACTED_THINKING_NOTE = '(redacted thinking omitted)';
// Tope de razonamiento retenido POR MENSAJE. Medido sobre 6.249 bloques `thinking`
// reales de 1.544 sesiones de Claude Code: p50 = 235, p90 = 755, p99 = 3.076, max =
// 19.502 caracteres. Con 1.200 se recorta el 4,8% de los bloques y se conserva entero
// el resto. Es un tope de forma, no de presupuesto: el coste agregado lo acota
// THINKING_BUDGET_* de abajo, porque 1.200 por mensaje x 120 turnos son 144 KB.
const THINKING_CHARS_PER_MESSAGE = 1200;
// Presupuesto de razonamiento POR PETICION. El tope por mensaje NO acota el agregado, y
// el cuerpo entero tiene que caber en AGENT_CONTEXT_FILE_THRESHOLD_BYTES (92160 por
// defecto) o `externalizeOversizedAgentContext` (utils/request.js) sube la historia como
// documento y deja inline un digest recortado — y si la subida falla, trunca la
// conversacion de verdad. Medido sobre la peor sesion del plan: reteniendo sin acotar,
// el prefijo de 76 mensajes pasaba de 78.025 a 94.443 bytes y CRUZABA el umbral. Un
// cambio hecho para reducir llamadas duplicadas provocaba el truncado que las produce.
//
// Por eso el presupuesto no es una fraccion fija del umbral sino el HUECO que de verdad
// queda: si la conversacion ya lo llena, no se retiene nada y el comportamiento vuelve
// exactamente al de antes de esta tarea.
//
// Reserva para lo que no esta en la lista aplanada y si acaba en el cuerpo: prompt de
// herramientas, ledger, cabeceras del sobre y escapado JSON. Medido con 8 herramientas
// declaradas sobre esa misma sesion: 6,8 KB a 10 mensajes, 16,2 KB a 76. 24 KiB cubre
// con margen.
const THINKING_BUDGET_RESERVE_BYTES = 24 * 1024;
// Techo absoluto aunque sobre hueco: con p90 = 755, 12 KiB son ~16 turnos recientes con
// razonamiento. De sobra para el «por que» de la ultima llamada, sin triplicar una
// peticion corta por retener razonamiento antiguo que ya no explica nada.
const THINKING_BUDGET_MAX_BYTES = 12 * 1024;

/**
 * Todos los bloques de razonamiento de UNA consulta, como un fragmento delimitado.
 * Se llama una vez por mensaje, asi que el tope de abajo es por mensaje por construccion.
 * @param {string[]} parts - textos ya extraidos, en orden de aparicion
 * @returns {string} fragmento delimitado, o '' si no hay nada que poner
 */
const renderThinkingParts = (parts) => {
  if (!Array.isArray(parts) || parts.length === 0) return '';
  const joined = parts.join('\n');
  // Se recorta por la CABECERA, no por la cola: la decision que produjo la llamada
  // esta al final del razonamiento. Quedarse con el principio conserva el planteo
  // y tira exactamente el porque, que es lo unico que veniamos a rescatar.
  // `trimLoneSurrogates` porque `slice` corta por unidades UTF-16 y parte emojis por
  // la mitad: la mitad suelta sobrevive al JSON y revienta arriba, no aqui.
  const capped = joined.length <= THINKING_CHARS_PER_MESSAGE
    ? joined
    : `…${trimLoneSurrogates(joined.slice(joined.length - (THINKING_CHARS_PER_MESSAGE - 1)))}`;
  // Recortar primero y neutralizar despues: asi la neutralizacion tiene la ultima
  // palabra (un corte a mitad de marcador deja un fragmento inerte, no un marcador).
  // `neutraliseUntrustedBody` y no la regla general: el cuerpo del razonamiento tambien
  // puede escribir el cierre del delimitador que lo envuelve, y un delimitador que el
  // cuerpo puede escribir no delimita nada. Ninguna sustitucion ALARGA (un caracter por
  // otro, o mas corta), asi que el tope de arriba se sigue respetando exacto.
  const safe = neutraliseUntrustedBody(capped);
  return `${THINKING_OPEN}\n${safe}\n${THINKING_CLOSE}`;
};

/**
 * El texto util de un bloque de razonamiento. La `signature` es un opaco del wire de
 * Anthropic: no aporta nada al modelo y ocupa, asi que no viaja.
 * @param {Object} block - bloque thinking o redacted_thinking
 * @returns {string} texto a retener, o '' si el bloque no aporta nada
 */
const thinkingBlockText = (block) => {
  if (block?.type === 'redacted_thinking') return REDACTED_THINKING_NOTE;
  const text = typeof block?.thinking === 'string' ? block.thinking : '';
  return text.trim() ? text : '';
};

/**
 * Bytes de texto que esta lista aplanada va a aportar al cuerpo, aproximados.
 *
 * Se cuenta solo TEXTO: las imagenes viajan como fichero subido (extractMediaToFiles),
 * no dentro del prompt, y contar su data URI en base64 mataria la retencion de
 * razonamiento en cuanto hubiera una captura en la conversacion. Los 24 bytes fijos por
 * mensaje son el envoltorio JSONL (`{"role":"assistant","content":""}` mas el salto).
 * @param {Array<Object>} messages - mensajes ya aplanados, aun sin razonamiento
 * @returns {number} bytes estimados
 */
const historyBytesEstimate = (messages) => {
  let total = 0;
  for (const msg of messages) {
    total += 24 + Buffer.byteLength(String(msg?.role || ''));
    const content = msg?.content;
    if (typeof content === 'string') {
      total += Buffer.byteLength(content);
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (item?.type === 'text' && typeof item.text === 'string') total += Buffer.byteLength(item.text);
      }
    }
    if (Array.isArray(msg?.tool_calls)) total += Buffer.byteLength(JSON.stringify(msg.tool_calls));
  }
  return total;
};

/**
 * Cuelga el razonamiento retenido en los mensajes que lo produjeron, de lo NUEVO a lo
 * VIEJO y hasta agotar el hueco que queda bajo el umbral de externalizacion.
 *
 * Newest-first no es un detalle de implementacion: el razonamiento que explica la
 * llamada que el modelo esta a punto de repetir es el reciente, y es el unico que esta
 * tarea existe para rescatar. Cuando el presupuesto se agota simplemente no se cuelga —
 * y no se cuelga NOTA de que falta, porque la ausencia de razonamiento es exactamente lo
 * que el cliente veia antes de esta tarea: omitirlo no miente, a diferencia de un ledger
 * recortado, donde «no esta» si significaria «nunca se llamo».
 * @param {Array<Object>} out - mensajes aplanados, mutados en sitio
 * @param {Array<{index: number, text: string}>} pending - razonamiento por mensaje, en orden
 * @returns {void}
 */
const attachRetainedThinking = (out, pending) => {
  if (pending.length === 0) return;
  const config = require('../config/index.js');
  const budget = Math.max(0, Math.min(
    THINKING_BUDGET_MAX_BYTES,
    config.agentContextFileThresholdBytes - THINKING_BUDGET_RESERVE_BYTES - historyBytesEstimate(out)
  ));
  let spent = 0;
  let dropped = 0;
  for (let i = pending.length - 1; i >= 0; i--) {
    const { index, text } = pending[i];
    const cost = Buffer.byteLength(text) + 1;   // + el salto que lo separa del texto
    if (spent + cost > budget) { dropped += 1; continue; }
    spent += cost;
    const msg = out[index];
    const body = typeof msg.content === 'string' ? msg.content : '';
    // El texto HERMANO del mismo mensaje puede escribir `[END THINKING]` igual que el
    // cuerpo del razonamiento — el modelo cita ficheros en sus respuestas — y ahi
    // cerraria el bloque que acabamos de abrir, dejando fuera de el todo lo que viniera
    // detras. Solo el brazo THINKING: los otros marcadores de este texto ya los defusa
    // foldToolMessages (tool-prompt.js, rama assistant y neutraliseMessageMarkers).
    // Se defusa solo cuando de verdad hay delimitador que proteger: sin razonamiento
    // colgado el texto sigue byte a byte igual que antes de esta tarea.
    msg.content = [text, defuseThinkingMarkers(body)].filter(Boolean).join('\n');
  }
  if (dropped > 0) {
    logger.debug(
      `Anthropic thinking retention: ${pending.length - dropped}/${pending.length} bloques dentro del presupuesto (${spent}/${budget} B)`,
      'ANTHROPIC'
    );
  }
};

/**
 * 把 Anthropic 风格的消息（含 content blocks 与 tool_use/tool_result）展开为
 * OpenAI 风格消息列表。tool_use 转为 assistant.tool_calls；tool_result 转为
 * role=tool 消息（保留 tool_call_id），后续由 foldToolMessages 折叠。
 * @param {Array<Object>} messages - Anthropic messages
 * @returns {Array<Object>} OpenAI 风格 messages
 */
const UNSUPPORTED_BLOCK_NOTE = (type) => `[unsupported content block: ${type} — not forwarded]`;

/**
 * Indice del primer mensaje del turno EN CURSO.
 *
 * Misma regla que el barrido de medios de buildInternalRequest (y que su gemelo
 * chat-helpers.js#harvestCurrentTurnMedia), expresada sobre la forma de ENTRADA: la
 * frontera del turno es la ultima respuesta FINAL del asistente —— la que no lleva
 * `tool_use`. Un assistant al final es prefill, pertenece al turno y no lo cierra.
 *
 * Se recalcula aqui en vez de leerse del barrido porque el aplanado corre antes; el
 * barrido queda intacto, que es lo que exige el invariante de entrega de imagenes. Si las
 * dos reglas se desincronizaran, lo unico que cambia es el TEXTO de la nota: `.media` se
 * sigue poniendo siempre, asi que ninguna imagen puede perderse por este calculo. La
 * concordancia esta clavada extremo a extremo (nota positiva <=> imagen en files[]) en
 * tests/toolresult-image-note.test.js.
 *
 * Unico desacuerdo conocido: HARVEST_MEDIA_CAP corta el RECORRIDO del barrido a los 4
 * primeros medios, asi que un turno con mas de 4 puede tener un resultado dentro de la
 * ventana cuyo medio no llega a visitarse. Cuenta como conocido y no como silencioso: ya
 * no vive solo en este comentario, esta clavado en tests/harvest-media-cap.test.js —— un
 * turno de 6 resultados con imagen produce 6 notas positivas y 4 imagenes en files[]. Si
 * alguien lo arregla, esa prueba falla y hay que reescribirla; es lo que se busca.
 *
 * @param {Array<Object>} messages - mensajes en forma Anthropic
 * @returns {number} indice del primer mensaje del turno en curso (0 si no hay frontera)
 */
const currentTurnStartIndex = (messages) => {
  let scanFrom = messages.length - 1;
  if (messages[scanFrom]?.role === 'assistant') scanFrom -= 1;
  for (let i = scanFrom; i >= 0; i--) {
    const candidate = messages[i];
    if (candidate?.role !== 'assistant') continue;
    // Paso intermedio del bucle de herramientas, no frontera. Cortar en «cualquier
    // assistant» dejaria fuera de la ventana la imagen de un Read seguido de un Bash.
    if (Array.isArray(candidate.content) && candidate.content.some(b => b?.type === 'tool_use')) continue;
    return i + 1;
  }
  return 0;
};

const flattenAnthropicMessages = (messages) => {
  // 本次调用里被丢弃的块类型，用于收尾时一条 WARN（不是每块一条）。
  const droppedBlockTypes = new Set();
  if (!Array.isArray(messages)) return [];
  const out = [];
  // Razonamiento pendiente de colgar: {index en `out`, fragmento ya delimitado}.
  const pendingThinking = [];
  // Todo lo que este en o despues de este indice pertenece al turno en curso: su medio SI
  // se sube. Lo anterior no, y la nota tiene que decirlo.
  const turnStart = currentTurnStartIndex(messages);

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const msg = messages[msgIndex];
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role;

    if (typeof msg.content === 'string') {
      out.push({ role, content: msg.content });
      continue;
    }

    if (!Array.isArray(msg.content)) continue;

    if (role === 'assistant') {
      const textParts = [];
      const thinkingParts = [];
      const toolCalls = [];
      for (const block of msg.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
          const text = thinkingBlockText(block);
          if (text) thinkingParts.push(text);
        } else if (block?.type === 'tool_use') {
          toolCalls.push({
            id: block.id || newAnthropicToolUseId(),
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {})
            }
          });
        }
      }
      // El razonamiento NO se cuelga aqui: se apunta y se resuelve al final, cuando ya
      // se sabe cuanto ocupa el resto de la conversacion y cuanto hueco queda bajo el
      // umbral de externalizacion (attachRetainedThinking). Colgado va DELANTE del texto
      // y, tras foldToolMessages, delante de los bloques de llamada: se lee en orden
      // cronologico penso -> dijo -> llamo. Sin bloques thinking `content` queda byte a
      // byte como antes.
      const out_msg = { role: 'assistant', content: textParts.join('') };
      if (toolCalls.length > 0) out_msg.tool_calls = toolCalls;
      out.push(out_msg);
      const renderedThinking = renderThinkingParts(thinkingParts);
      if (renderedThinking) pendingThinking.push({ index: out.length - 1, text: renderedThinking });
      continue;
    }

    // user 角色：tool_result 拆为独立 role=tool 消息，普通文本/图片合并保留
    const outLenBeforeUserMsg = out.length;
    const collectedTextParts = [];
    const flushCollectedText = () => {
      if (collectedTextParts.length === 0) return;
      out.push({ role: 'user', content: collectedTextParts.join('') });
      collectedTextParts.length = 0;
    };
    for (const block of msg.content) {
      if (block?.type === 'tool_result') {
        flushCollectedText();
        // Claude Code 的 Read 把图片放在 tool_result.content 里。图片走 media 旁路：
        // role=tool 的 content 必须是字符串，foldToolMessages 会把非字符串 JSON.stringify
        // 掉，图片项塞进去就废了。
        //
        // El resto del array NO es una lista blanca de dos tipos. Antes lo era —— se
        // conservaba `text`, se desviaba `image` y TODO lo demas desaparecia sin nota, sin
        // droppedBlockTypes y sin cabecera de compatibilidad, asi que un resultado con un
        // solo bloque no-texto se plegaba a `(empty)`. Medido sobre 1.564 sesiones reales
        // del usuario: 37 resultados eran solo-imagen y 326 eran solo `tool_reference`, o
        // sea que la forma NO cubierta era 8,8x mas frecuente que la cubierta, y `(empty)`
        // bajo una leyenda que pide reusar el resultado es el empujon mas fuerte hacia el
        // duplicado. Ahora la rama es simetrica con la de `image` de nivel superior 20
        // lineas mas abajo: lo que no sabemos representar se ANUNCIA.
        const toolResultMedia = [];
        let resultContent;
        if (typeof block.content === 'string') {
          resultContent = block.content;
        } else if (Array.isArray(block.content)) {
          const parts = [];
          for (const b of block.content) {
            // Mismo criterio literal que antes (`type === 'text'`, valor `b.text || ''`):
            // un resultado de solo texto se rinde byte a byte igual que siempre.
            if (b?.type === 'text') { parts.push(b.text || ''); continue; }
            if (b?.type === 'image') {
              const item = anthropicImageBlockToItem(b);
              if (item) { toolResultMedia.push(item); continue; }
              // source:{type:'file'} o un base64 sin datos. Caia en el `.filter(Boolean)` y
              // desaparecia en silencio, justo lo que la rama gemela de abajo ya arregla.
              droppedBlockTypes.add(`image(${b?.source?.type || 'unknown'})`);
              parts.push(UNSUPPORTED_BLOCK_NOTE('image'));
              continue;
            }
            droppedBlockTypes.add(b?.type || 'unknown');
            parts.push(UNSUPPORTED_BLOCK_NOTE(b?.type || 'unknown'));
          }
          resultContent = parts.join('\n');
        } else {
          resultContent = JSON.stringify(block.content ?? '');
        }
        const toolMessage = {
          role: 'tool',
          tool_call_id: block.tool_use_id || '',
          content: resultContent
        };
        if (toolResultMedia.length > 0) {
          // `.media` se pone SIEMPRE, este el resultado en el turno en curso o no: el
          // barrido de medios de buildInternalRequest es quien decide subirlo, y no se
          // toca. Lo unico que depende de la posicion es lo que dice el CUERPO.
          toolMessage.media = toolResultMedia;
          // Y el cuerpo tiene que DECIRLO. Sin nota resultContent queda '' y
          // foldToolMessages escribe `(empty)`: «el Read no devolvio nada», con la imagen
          // viajando sin explicacion en files[]. Con la nota positiva en un resultado de
          // turno ANTERIOR pasa lo contrario y es peor: el modelo se inventa el contenido
          // de una imagen que no viaja. Ver toolResultMediaNote (agent-turn.js) para las
          // dos mediciones contra Qwen real.
          writeToolResultMediaNote(
            toolMessage, resultContent, toolResultMedia.length, 'image', msgIndex >= turnStart
          );
        }
        out.push(toolMessage);
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        collectedTextParts.push(block.text);
      } else if (block?.type === 'image') {
        // 透传 image 块给现有 parserMessages 处理（OpenAI image_url 形态）
        const imageItem = anthropicImageBlockToItem(block);
        if (!imageItem) {
          // source:{type:'file', file_id} 是 Anthropic 有文档的形态，我们不支持。
          // 以前它在这里无声消失，模型对着「一张它从没收到的图」作答。
          droppedBlockTypes.add(`image(${block?.source?.type || 'unknown'})`);
          collectedTextParts.push(UNSUPPORTED_BLOCK_NOTE('image'));
        } else {
          if (collectedTextParts.length > 0) {
            out.push({
              role: 'user',
              content: [
                { type: 'text', text: collectedTextParts.join('') },
                imageItem
              ]
            });
            collectedTextParts.length = 0;
          } else {
            out.push({ role: 'user', content: [imageItem] });
          }
        }
      } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
        // Se tira A PROPOSITO, y la asimetria con la rama assistant es deliberada:
        // segun la spec el razonamiento vuelve en turnos de assistant, y ahi si lo
        // retenemos (es el porque de la llamada). En rol user no hay intencion de
        // usuario que preservar. Fijado por image-passthrough.test.js:387.
      } else {
        // 兜底分支。以前这里什么都没有：document（PDF）、search_result、server_tool_use…
        // 全部无声消失，模型只收到包围它们的那句话就去回答。
        droppedBlockTypes.add(block?.type || 'unknown');
        collectedTextParts.push(UNSUPPORTED_BLOCK_NOTE(block?.type || 'unknown'));
      }
    }
    flushCollectedText();
    // 整条用户消息一个块都没产出（例如 spec 合法的 content: []）时，绝不能让它凭空消失：
    // 消息一旦少一条，parserMessages 会把**上一条 assistant** 当成 "# Current message"，
    // 模型于是对着自己上一轮的回答作答；只有这一条时它直接抛错，被吞掉后上游收到的是
    // 字面量 '聊天历史处理有误…'。保留一个空位，语义不变而结构完整。
    if (out.length === outLenBeforeUserMsg) {
      out.push({ role: 'user', content: '' });
    }
  }

  attachRetainedThinking(out, pendingThinking);

  if (droppedBlockTypes.size > 0) {
    logger.warn(
      `Anthropic content blocks not forwarded: ${Array.from(droppedBlockTypes).join(', ')}`,
      'ANTHROPIC'
    );
  }

  return out;
};

/**
 * 构造内部 Qwen 上游请求体
 * @param {Object} anthropicReq - Anthropic 风格请求体
 * @returns {Promise<{body: Object, hasTools: boolean, toolChoice: any, allowedToolNames: string[], enable_thinking: boolean, model: string}>} 转换结果
 */
const buildInternalRequest = async (anthropicReq, client = null) => {
  const { messages, system, tools, tool_choice, stream, thinking } = anthropicReq;
  // 先做 MODEL_MAP 映射，再判定 thinking / chat_type：目标 id 的 -thinking 后缀要照常生效
  const model = await mapIncomingModel(anthropicReq.model);

  const normalizedTools = normalizeAnthropicTools(tools);
  const internalToolChoice = normalizeAnthropicToolChoice(tool_choice);

  // 0. Detect afterToolResult from original messages before flattening
  const originalLast = Array.isArray(messages) ? messages[messages.length - 1] : null;
  const afterToolResult = originalLast?.role === 'user' && Array.isArray(originalLast?.content) && originalLast.content.some(b => b?.type === 'tool_result');

  // 1. 展开 Anthropic 消息（tool_use/tool_result 折叠由 foldToolMessages 完成）
  let flat = flattenAnthropicMessages(messages);
  // ponytail: gate on tool_choice !== 'none' to match OpenAI path (chat-middleware.js:7-12)
  const hasTools = normalizedTools.length > 0 && internalToolChoice !== 'none';
  // El ledger se arma AQUI, antes del barrido de medios y del `delete message.media` que
  // hay al final: la imagen de un tool_result viaja por el bypass `media` y unas lineas
  // mas abajo desaparece de `flat`. Construido despues, el ledger no ve nada y renderiza
  // `-> (empty)` — le dice al modelo que el Read no devolvio nada, justo bajo la leyenda
  // que le pide reusar el resultado en vez de repetir la llamada; Read es la herramienta
  // mas repetida de la medicion (802 de 1.451). Gemelo de chat-middleware.js, que por la
  // misma razon lo arma antes de harvestCurrentTurnMedia (alli la imagen no esta en
  // `media` sino como item del array de `content`, y la cosecha lo deja en `[]`).
  //
  // Sigue siendo PRE-FOLD, que es el otro requisito: despues de foldToolMessages la
  // llamada ya es texto dentro de un string (`[TOOL CALL #1]`), sin tool_calls ni
  // tool_call_id que recorrer, y el ledger saldria vacio sin ruido.
  const toolLedger = hasTools ? buildToolHistoryLedger(flat) : '';
  // tool_result 里的图片走 media 旁路（见 flattenAnthropicMessages）。只收当前回合的：
  // 从尾部往回扫到上一条 assistant 为止，正好是「最后一次助手发言之后」的这一轮。
  // 更早的历史图片不重新附加——那是本 PR 明确排除的范围。
  const currentTurnMedia = [];
  let scanFrom = flat.length - 1;
  // assistant prefill（最后一条就是 assistant）属于当前回合，不是回合边界：
  // 跳过它再开始找边界，否则同一回合 tool_result 里的图片永远收不到。
  if (flat[scanFrom]?.role === 'assistant') scanFrom -= 1;
  const lastFlatIndex = flat.length - 1;
  // 同一张图会从两条路进来：用户消息的 content[]，以及 tool_result 的 media 旁路
  // （Claude Code 贴图后又让 Read 读了同一个文件）。按 URL 去重，否则 files[] 里
  // 会出现两条一模一样的记录 = 两次上传 + 提示词里两张一样的图。
  //
  // 种子**只**取最后一条 flat 消息的 content[]，绝不取它的 .media：正常的 Read 回合里
  // 最后一条就是携带图片的 tool 消息，拿它的 .media 播种会把唯一那份也毙掉，图片直接消失。
  const seenMediaUrls = new Set();
  const isFreshMedia = (item) => {
    const url = item?.image_url?.url;   // anthropicImageBlockToItem 产出的形状
    if (typeof url !== 'string' || url.length === 0) return true;
    if (seenMediaUrls.has(url)) return false;
    seenMediaUrls.add(url);
    return true;
  };
  if (Array.isArray(flat[lastFlatIndex]?.content)) {
    flat[lastFlatIndex].content.filter(item => item?.type === 'image_url').forEach(isFreshMedia);
  }
  for (let i = scanFrom; i >= 0; i--) {
    const candidate = flat[i];
    if (candidate?.role === 'assistant') {
      // 回合边界是**最终答复**，不是任意一条 assistant。工具循环里同一个用户回合会有
      // 好几条 assistant，每条都带 tool_calls，都是中间步骤。按「任意 assistant」断
      // （本函数的初版写法）意味着：用户贴的图在**第一次**工具调用就没了，tool_result
      // 里的图片从第二个 assistant 回合起就没了。
      //
      // 2026-09-08 对着真实上游实测（/v1/messages，qwen3.8-max，446 字节品红 PNG）：
      //   图片在最后一条、无工具        → uploads_delta=1，答 "magenta"
      //   图片 + 一次 tool round-trip   → uploads_delta=0，答 "no image was provided"
      //   图片 + 两次 tool round-trip   → uploads_delta=0，同上
      // 与 chat-helpers.js#harvestCurrentTurnMedia 是孪生体，两边必须一起改。
      // function_call 在本路径上是死分支（flattenAnthropicMessages 只产出 tool_calls），
      // 保留它纯粹是为了和孪生体逐字对齐。
      const midTurnCall = (Array.isArray(candidate.tool_calls) && candidate.tool_calls.length > 0) ||
        !!candidate.function_call?.name;
      if (midTurnCall) continue;
      break;
    }
    const fromCandidate = [];
    // media 旁路故意不加 lastFlatIndex 守卫：最后一条 tool 消息的 content 是字符串，
    // parserMessages 从它身上一个媒体项也拿不到，单步 Read 回合能通正是靠这个不对称。
    if (Array.isArray(candidate?.media)) fromCandidate.push(...candidate.media.filter(isFreshMedia));
    // content[] 里的图片同样只有挂在最后一条消息上才会被上传：parserMessages 的多条分支
    // 只对 lastMessage 调 normalizeMediaContentItem，更早那些被 extractTextFromContent
    // 整个抹掉，一行日志都没有。粘贴图片的 Claude Code 正好命中这里——它先发
    // [text, image]，再补一条只有文本的 meta 消息（`[Image: source: …png]`），
    // 于是图片永远不是最后一条。最后一条不碰：那条 parserMessages 自己会处理。
    if (i !== lastFlatIndex && Array.isArray(candidate?.content)) {
      const carried = candidate.content.filter(item => item?.type === 'image_url');
      if (carried.length > 0) {
        // 去重只影响**要不要重新挂上去**；摘除是无条件的。被去重毙掉的那份留在历史正文里
        // 既进不了上游（历史只保留 text），又白占体积。
        fromCandidate.push(...carried.filter(isFreshMedia));
        // 必须从原消息里摘掉：留着的话它既进不了上游（历史正文只保留 text），
        // 又会和重新挂到最后一条的那份重复。只剩一个文本项时收敛回字符串，
        // 正是 formatSingleMessage 期待的形状。
        const rest = candidate.content.filter(item => item?.type !== 'image_url');
        candidate.content = rest.length === 1 && rest[0]?.type === 'text' && typeof rest[0].text === 'string'
          ? rest[0].text
          : rest;
      }
    }
    if (fromCandidate.length > 0) currentTurnMedia.unshift(...fromCandidate);
    // 与孪生体同一个上限，按项算不按消息算（chat-helpers.js#HARVEST_MEDIA_CAP）。
    if (currentTurnMedia.length >= HARVEST_MEDIA_CAP) break;
  }
  // media 是内部旁路，绝不能进上游请求体。历史消息里的 media 携带完整 base64 data URI，
  // 目前只是碰巧被 foldToolMessages 丢掉，而它只在带工具时才跑——所以在这里全量清掉。
  for (const message of flat) {
    if (message && 'media' in message) delete message.media;
  }
  const systemText = normalizeAnthropicSystem(system);

  // 2. system 文本拼到首条用户消息内容前缀（不要作为独立 system 消息，
  //    否则会被 parserMessages 折叠为 "system:..." 文字前缀污染模型理解）
  const toolPrompt = hasTools ? buildToolSystemPrompt(normalizedTools, { tool_choice: internalToolChoice }) : '';
  // Semilla del ledger de deduplicacion, del MISMO recorrido pre-fold y con los mismos
  // ordinales que ve el modelo. No suprime nada: marca la llamada como ya ejecutada para
  // poder registrarla (los tres createToolCallLedger eran por-intento y jamas miraron la
  // historia). Gemelo de chat-middleware.js#processRequestBody -> req.tool_history_calls.
  const historyToolCalls = hasTools ? extractHistoryToolCalls(flat) : [];

  // La historia se pliega segun lo que CONTIENE, no segun lo que esta peticion declara.
  // Con el fold detras de `hasTools`, una peticion sin `tools` (o con
  // `tool_choice: 'none'`) dejaba intacto al assistant que solo lleva `tool_use`: su
  // `content` es '' y formatSingleMessage (chat-helpers.js) descarta todo mensaje cuyo
  // texto queda vacio, asi que EL TURNO ENTERO desaparecia de la historia mientras su
  // `tool_result` sobrevivia como una linea JSONL con el rol inexistente "tool" — el
  // modelo veia un resultado sin la llamada que lo pidio. La compactacion y el resumen
  // de Claude Code tienen justo esa forma, y llegan sin `tools`.
  //
  // Esto es RENDERIZADO, no protocolo: el prompt de herramientas, el ledger y la
  // directiva de turno siguen atados a `hasTools` (arriba y en el paso 5). Una peticion
  // sin herramientas recupera su historia legible sin aprender a llamarlas.
  //
  // El criterio se importa de chat-helpers.js#willBeFolded en vez de reescribirlo: esa
  // funcion ya existe para el barrido de medios y su contrato es "¿foldToolMessages
  // reescribe este mensaje?", alineado literal con las dos ramas del fold.
  if (hasTools || flat.some(willBeFolded)) {
    flat = foldToolMessages(flat);
  }

  // 折叠之后再挂图片：parserMessages 只处理最后一条消息里的媒体，挂在这里的图片
  // 才会被上传，而工具结果正文仍然留在 "# Current message" 里（agent 回合语义不变）。
  if (currentTurnMedia.length > 0 && flat.length > 0) {
    const lastFlat = flat[flat.length - 1];
    if (typeof lastFlat.content === 'string') {
      lastFlat.content = [{ type: 'text', text: lastFlat.content }, ...currentTurnMedia];
    } else if (Array.isArray(lastFlat.content)) {
      lastFlat.content = [...lastFlat.content, ...currentTurnMedia];
    }
  }

  // 3. 走现有 parserMessages 复用图片上传与 thinking 配置
  const enable_thinking = !!(thinking && thinking.type === 'enabled');
  const thinkingCfg = await isThinkingEnabled(model, enable_thinking, thinking?.budget_tokens);
  const chatType = isChatType(model);
   // The account this request is made on, taken once for all of it (Qwen2API-fjk): a picture
   // is uploaded from its page, and the chat is made on it too. Nothing is taken for a
   // request that uploads nothing.
   // `client`: a client that goes away takes the upload of its pictures with it (Qwen2API-4l1).
  const parsedModel = await parserModel(model);
  // Since Qwen2API-0mj (2026-11-30): taken for the request's model — an account out of another model's limit uploads as well.
  const uploadAccount = oneAccountForRequest(parsedModel);
  const parsedMessages = await parserMessages(flat, thinkingCfg, chatType, uploadAccount.get, client);

  // 4. 合并 system 文本与工具提示词到最终用户消息开头
  // Orden fijo en ambos caminos: toolPrompt -> ledger -> envelope -> directive. El ledger
  // va pegado al protocolo porque es parte del contrato de herramientas (sin el protocolo
  // delante seria una lista de ordinales sueltos), y delante de la historia que documenta.
  // Vive en el prefijo, fuera del bloque de historia: ahi dentro el contrapeso se
  // recortaria justo en las conversaciones largas, que son las que repiten llamadas.
  //
  // Estar en el prefijo NO lo pone a salvo, y creer que si costo una version entera de
  // esto. En una peticion externalizada (>90 KiB) el prefijo se retiene inline RECORTADO
  // por cabeza y cola, y el bloque —que va del mas nuevo al mas viejo— perdia sus entradas
  // NUEVAS en el hueco compactado. Por eso buildBudgetedAgentPrompt (utils/request.js) lo
  // separa del prefijo y lo recorta aparte, por renglones. Ese corte se hace reconociendo
  // las dos primeras lineas del bloque mas un renglon de entrada: si esta linea deja de
  // poner el ledger AL FINAL del prefijo, alli hay que mirar.
  //
  // El sobre de turno se aplica ANTES del prefijo, igual que en el gemelo OpenAI
  // (chat-middleware.js#processRequestBody). Al reves —que era como estaba— una peticion
  // cuya historia entra en un solo mensaje no lleva el marcador `# Conversation history
  // (JSONL)`, asi que ensureAgentCurrentEnvelope no cortocircuita y JSON-escapa el
  // prefijo ENTERO (protocolo de herramientas + ledger) dentro de `# Current message`:
  // el modelo recibe su contrato como `\n` literales dentro de un string, y el orden
  // documentado (toolPrompt -> ledger -> envelope -> directive) queda invertido. Se
  // alcanza con una peticion de UN mensaje; no hace falta ningun cambio futuro. Con
  // historia el resultado es identico byte a byte: el marcador ya esta ahi y wrap()
  // devuelve el texto tal cual.
  if (hasTools && Array.isArray(parsedMessages) && parsedMessages.length > 0) {
    const lastForEnvelope = parsedMessages[parsedMessages.length - 1];
    lastForEnvelope.content = ensureAgentCurrentEnvelope(
      lastForEnvelope.content,
      lastForEnvelope.role || 'user'
    );
  }
  const prefixParts = [systemText, toolPrompt, toolLedger].filter(Boolean);
  if (prefixParts.length > 0 && Array.isArray(parsedMessages) && parsedMessages.length > 0) {
    const prefix = prefixParts.join('\n\n');
    const last = parsedMessages[parsedMessages.length - 1];
    if (typeof last.content === 'string') {
      last.content = `${prefix}\n\n${last.content}`;
    } else if (Array.isArray(last.content)) {
      const textIdx = last.content.findIndex(c => c && c.type === 'text');
      if (textIdx >= 0) {
        last.content[textIdx].text = `${prefix}\n\n${last.content[textIdx].text || ''}`;
      } else {
        last.content.unshift({
          type: 'text',
          text: prefix,
          chat_type: 't2t',
          feature_config: { output_schema: 'phase', thinking_enabled: false }
        });
      }
    }
  }

  // 5. Agent-loop injections (match OpenAI path ordering: envelope → prefix → directive)
  if (hasTools && Array.isArray(parsedMessages) && parsedMessages.length > 0) {
    const last = parsedMessages[parsedMessages.length - 1];
    // El sobre `# Current message` ya se aplico arriba, antes del prefijo (ver alli).
    // Append agent-turn directive after full content assembly
    const directive = buildAgentTurnDirective({ afterToolResult });
    if (typeof last.content === 'string') {
      last.content = `${last.content}\n\n${directive}`;
    } else if (Array.isArray(last.content)) {
      const textIdx = last.content.findIndex(c => c && c.type === 'text');
      if (textIdx >= 0) {
        last.content[textIdx].text = `${last.content[textIdx].text || ''}\n\n${directive}`;
      } else {
        last.content.push({ type: 'text', text: directive });
      }
    }
  }

  // Align with React UI envelope format (chat-middleware.js lines 63-100)
  // to avoid WAF/captcha rejection (FAIL_SYS_USER_VALIDATE).
  const now = Math.floor(Date.now() / 1000);
  const fid = generateUUID();
  const lastParsed = Array.isArray(parsedMessages) && parsedMessages.length > 0
    ? parsedMessages[parsedMessages.length - 1]
    : { role: 'user', content: '' };
  // 媒体从 content[] 换到 files[]：content[] 带图 + files[] 带外置上下文文档的组合
  // 会让上游 500（详见 extractMediaToFiles）。无媒体时原样返回，请求体逐字节不变。
  const { content: envelopeContent, files: envelopeFiles } = extractMediaToFiles(lastParsed.content || '');

  const envelopeMessage = {
    id: null,
    fid: fid,
    parentId: null,
    parent_id: null,
    childrenIds: [generateUUID()],
    role: lastParsed.role || 'user',
    content: envelopeContent,
    user_action: 'chat',
    files: envelopeFiles,
    timestamp: now,
    models: [parsedModel],
    model: '',
    chat_type: chatType,
    feature_config: {
      output_schema: 'phase',
      thinking_enabled: thinkingCfg.thinking_enabled,
      research_mode: 'normal',
      auto_thinking: true,
      thinking_mode: 'Auto',
      thinking_format: 'summary',
      auto_search: true
    },
    extra: { meta: { subChatType: chatType } },
    sub_chat_type: chatType
  };

  const body = {
    stream: !!stream,
    version: '2.1',
    incremental_output: true,
    chat_id: null,
    chatId: null,
    chat_mode: 'normal',
    model: parsedModel,
    parent_id: null,
    parentId: null,
    messages: [envelopeMessage],
    timestamp: now,
    chat_type: chatType,
    sub_chat_type: chatType,
    session_id: generateUUID(),
    id: generateUUID()
  };

  // Pass max_tokens to upstream if provided (guard against NaN/Infinity)
  if (anthropicReq.max_tokens != null) {
    const mt = Number(anthropicReq.max_tokens);
    if (Number.isFinite(mt) && mt > 0) {
      body.max_tokens = mt;
    }
  }

  // 抢救的 schema 闸门数据源：工具名 → input_schema（normalizeAnthropicTools 已把它
  // 放进 function.parameters）。Object.create(null)：工具名来自请求方，绝不能让
  // __proto__ 之类的名字碰原型链。重名 fail closed（review loop 1，条目 12）：
  // 同名声明两次的工具没有唯一 schema —— 有歧义就没有抢救，last-wins 会让先声明
  // 的 schema 静默失效。
  const toolSchemas = Object.create(null);
  const duplicatedToolNames = new Set();
  for (const tool of normalizedTools) {
    const name = tool.function?.name;
    if (!name) continue;
    if (duplicatedToolNames.has(name) || Object.prototype.hasOwnProperty.call(toolSchemas, name)) {
      duplicatedToolNames.add(name);
      delete toolSchemas[name];
      continue;
    }
    toolSchemas[name] = tool.function.parameters;
  }

  // Clave de sesion para reutilizar el prefijo de historial ya subido a Qwen
  // (utils/context-prefix-cache.js). Claude Code mete su session id en metadata.user_id;
  // su auto-compact reescribe messages[0] y con ello la clave, y la entrada vieja muere
  // por TTL. Sin user_id no hay clave y todo sigue como antes.
  const contextPrefixKey = buildContextPrefixKey({
    userId: anthropicReq.metadata?.user_id,
    model,
    system,
    tools,
    firstMessage: Array.isArray(messages) ? messages[0] : null
  });

  return {
    body,
    hasTools,
    historyToolCalls,
    toolChoice: internalToolChoice,
    allowedToolNames: normalizedTools.map(tool => tool.function.name).filter(Boolean),
    toolSchemas,
    enable_thinking: thinkingCfg.thinking_enabled,
    model: parsedModel,
    contextPrefixKey,
    // The account the pictures were uploaded on, null where none was (Qwen2API-fjk).
    uploadAccount: uploadAccount.chosen()
  };
};

/** 这一层请求的重试提示词前面带的标题（两处调用点共用同一个字节）。 */
const ANTHROPIC_RETRY_HINT_HEADER = '# Tool-call retry';

/**
 * La política de esta superficie para la puerta (campos con nombre; el loop pone los hechos,
 * la puerta la regla). Los cuatro valores son los de hoy, byte a byte:
 *   proseWithTools — la prosa junto a llamadas se acepta: los bloques tool_use ya salieron
 *     discretos y el cliente puede actuar con lo que llegó.
 *   acceptBareFinal — la prosa sin envoltorio de cierre es una respuesta final: acá los tags
 *     se pelan sin interpretarse, no hay vocabulario de control que exigir.
 *   toolErrorsBeforeRequired — `required` manda: si el tool_choice exigía una llamada, el
 *     rechazo es required_tool (su hint nombra el tool_choice), no tool_error.
 *   toolErrorsVetoWithCalls — un error de herramienta no veta una llamada que ya se emitió.
 * Desde el ticket 06 los dos loops Anthropic leen esta misma constante: no comparten sólo el
 * comportamiento, comparten la política.
 */
const ANTHROPIC_GATE_POLICY = Object.freeze({
  proseWithTools: true,
  acceptBareFinal: true,
  toolErrorsBeforeRequired: false,
  toolErrorsVetoWithCalls: false
});

/**
 * 判断 tool_choice 是否需要强制调用。
 * No se borra con el `decideRetryReason` del loop no-stream (ticket 06): le quedan llamadores
 * fuera de la decisión de turno — el snapshot del loop streaming, y la capa de entrega de las
 * dos superficies (`hasToolProtocolError` / el 502 de protocolo).
 * @param {string|Object} toolChoice - 内部 tool_choice
 * @returns {boolean} 是否要求至少一次工具调用
 */
const requiresToolCall = (toolChoice) => {
  if (toolChoice === 'required') return true;
  if (toolChoice && typeof toolChoice === 'object' && toolChoice.function?.name) return true;
  return false;
};

// Los constructores de hint y el append viven sólo en utils/agent-turn-gate.js: el corpus
// grabó esos textos byte a byte y dos copias derivan. Los dos loops de esta superficie piden
// su hint con `retryHintFor(reason, snapshot, context)` — ya no hay copia local que mantener.

/**
 * 把解析器的错误列表压成一行可读的诊断串。
 * @param {Array<Object>} errors - parser/native accumulator 的 getErrors()
 * @returns {string} 形如 `unknown_tool: Bash, Read; invalid_json ×2`
 */
const describeToolErrors = (errors) => {
  const unknown = [...new Set(
    errors.filter(e => e?.type === 'unknown_tool').map(e => e.name).filter(Boolean)
  )];
  const parts = [];
  if (unknown.length) parts.push(`unknown_tool: ${unknown.join(', ')}`);
  // salvage_rejected 单列：抢救闸门的拒绝正是 salvage-3 瞄准的类，诊断时
  // 不能和真正的坏 JSON 混在一堆（review loop 1，条目 11）。后四种来自原生累积器
  // （createNativeToolCallAccumulator）——以前它们没被计入，日志只打 unspecified。
  for (const type of [
    'invalid_json', 'truncated_tool_call', 'salvage_rejected',
    'invalid_arguments', 'missing_tool_name', 'truncated_native_call', 'schema_mismatch'
  ]) {
    const count = errors.filter(e => e?.type === type).length;
    if (count) parts.push(`${type} ×${count}`);
  }
  return parts.join('; ') || 'unspecified';
};

/**
 * 异步迭代上游 axios 流，按 SSE 段切分回调内部 delta JSON
 * @param {object} upstream - axios stream 响应
 * @param {(json: Object) => Promise<void>|void} onDelta - 单个 delta 回调
 * @param {{ shouldStop?: () => boolean, client?: object }} [options] - 透传给 consumeSSEStream（提前终止谓词）；
 *   `client`（utils/client-gone.js#watchClient）在时，客户端离开即关闭上游并以 ClientGoneError 结束
 * @returns {Promise<void>} 完成 Promise
 */
const consumeUpstream = async (upstream, onDelta, options) => consumeWhileClientStays(upstream, async (frame) => {
  const payload = frame.data;
  if (!payload || payload.trim() === '[DONE]') return;
  if (!isJson(payload)) return;
  const parsed = JSON.parse(payload);
  assertNoUpstreamFailure(parsed, upstream);
  await onDelta(parsed);
}, { client: options?.client, shouldStop: options?.shouldStop });

/**
 * 原生 function_call 帧的喂入与关闭判定（流式 / 非流式共用）。完成证据读的是**原始**
 * delta：归一化器对 role:function 返回 null（Defect A，tests/agent-protocol.test.js:85-106
 * 钉住），不能从它那里拿。
 *
 * - 有 function_call：think phase 且无 function_id → 只记排放证据（onThinkEvidence），
 *   不喂累积器 —— 交给 thought_tool_call 重试，绝不晋升；其余 pushNativeSnapshot
 *   （分类在累积器里：无 function_id 且 answer phase 才是客户端候选）。
 * - role:function 且名字是客户端工具（与归一化器同一条谓词）→ closeByName：该调用的
 *   结果帧。无名帧与平台结果帧（code_interpreter 之类）惰性。
 * - answer 帧 status finished / 非空 finish_reason → 回合结束，打开中的按 round_end 关闭。
 * 每次可能关闭之后都排空一次 takeCompleted()（幂等），关闭即发射。
 * @param {Object} accumulator - createNativeToolCallAccumulator 实例
 * @param {Object} delta - 原始上游 delta
 * @param {*} reportedFinishReason - choice 上报的 finish_reason
 * @param {{ isClientToolName: (name: unknown) => boolean, onThinkEvidence: () => void, drain: () => void, phases: Map<string, string> }} hooks
 */
const feedNativeFrame = (accumulator, delta, reportedFinishReason, { isClientToolName, onThinkEvidence, drain, phases }) => {
  const rawPhase = delta.phase;
  if (Array.isArray(delta.tool_calls)) {
    accumulator.push(delta.tool_calls);
  } else if (delta.function_call) {
    if (!delta.function_id && isThinkPhase(rawPhase)) {
      onThinkEvidence();
    } else {
      if (typeof delta.function_call.name === 'string' && delta.function_call.name) {
        phases.set(delta.function_call.name, rawPhase);
      }
      accumulator.pushNativeSnapshot({
        name: delta.function_call.name,
        arguments: delta.function_call.arguments,
        phase: rawPhase,
        functionId: delta.function_id
      });
      drain();
    }
  } else if (delta.role === 'function' && isClientToolName(delta.name)) {
    if (accumulator.closeByName(delta.name)) drain();
  }
  const answerFinished = delta.role !== 'function' && ANSWER_PHASES.has(rawPhase) && delta.status === 'finished';
  if ((reportedFinishReason !== undefined && reportedFinishReason !== null) || answerFinished) {
    if (accumulator.closeOpen('round_end')) drain();
  }
};

/**
 * 正文恢复帧：归一化后是 answer、内容非空、原始 role ≠ function、原始 phase ∈ ANSWER_PHASES。
 * 它关闭打开中的调用，也是早停的触发帧（批次已齐时）。
 */
const isProseResume = (delta, normalized, rawPhase) =>
  !!normalized && normalized.phase === 'answer' && !!normalized.content &&
  delta.role !== 'function' && ANSWER_PHASES.has(rawPhase);

/**
 * 早停条件（D3）：本轮打开过的客户端调用全部被各自的具名结果帧关闭，且至少一个过闸。
 * 平台调用两侧都不计（batchState 只数客户端调用）。达不到就永不早停 —— 严格无回归，
 * 保护迟到的第三个并行调用。
 */
const nativeBatchComplete = (accumulator) => {
  const state = accumulator.batchState();
  return state.opened > 0 && state.opened === state.closedByResult && state.gated >= 1;
};

/**
 * 把工具调用的 arguments JSON 字符串切成 input_json_delta 切片
 * @param {string} argsJson - 完整 JSON 字符串
 * @param {number} chunkSize - 单片大小
 * @returns {Array<string>} 切片列表
 */
const sliceArgsJson = (argsJson, chunkSize = 32) => {
  const out = [];
  for (let i = 0; i < argsJson.length; i += chunkSize) {
    out.push(argsJson.slice(i, i + chunkSize));
  }
  return out;
};

/**
 * 写入一个 Anthropic SSE 事件
 * @param {object} res - Express 响应
 * @param {string} event - 事件名
 * @param {Object} data - 事件 payload
 */
const writeAnthropicEvent = (res, event, data) => {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

// SSE 保活间隔。上游长时间静默的两个来源：首轮 thinking，以及门禁拒绝后的补偿重试
// —— 后者要整段重新生成，客户端在此期间看不到任何内容。
// 延迟读取：本文件没有在模块作用域引入 config，顶层读取会在加载时抛错。
const pingIntervalMs = () => require('../config/index.js').anthropicPingIntervalMs;

/**
 * 在 work 执行期间按间隔发送 Anthropic `ping` 事件，避免客户端把流判为卡死。
 *
 * 必须用协议内的 `ping` 事件，不能用 SSE 注释（`: keepalive`）：注释的字节能重置
 * 反向代理的空闲计时器，但 SDK 会在读取行时直接丢弃以 `:` 开头的行，客户端因此
 * 什么都收不到。ccproxy 网桥当初正是靠改发真正的 ping 事件才消除同样的假死。
 *
 * ping 是流内事件，必须跟在 message_start 之后：handleAnthropicStream 延迟提交响应，
 * 通过 beforePing 在第一个 ping 之前补发 message_start（也就是延迟提交的上限）。
 * @param {object} res - Express 响应
 * @param {Function} work - 被包裹的异步任务
 * @param {number} [intervalMs] - 发送间隔，缺省取 config.anthropicPingIntervalMs
 * @param {Function} [beforePing] - 每次 ping 之前调用
 * @returns {Promise<*>} work 的返回值
 */
const runWithAnthropicPing = async (res, work, intervalMs, beforePing) => {
  const everyMs = Math.max(1, Number(intervalMs) || pingIntervalMs());
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      if (typeof beforePing === 'function') beforePing();
      writeAnthropicEvent(res, 'ping', { type: 'ping' });
      if (typeof res.flush === 'function') res.flush();
    } catch (_) {
      // 客户端断开由后续流消费/写入路径统一收敛。
    }
  }, everyMs);
  timer.unref?.();
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
};

// Reintento por cuenta cuando el upstream se cae ANTES de que el cliente haya visto un solo
// bloque de contenido. Dos causas, una regla:
//   - transporte: el socket se cerro a mitad del SSE (`UND_ERR_SOCKET: other side closed`,
//     3 de 70 peticiones en 8 h el 2026-09-16 en qwen-next; sing-box sin un solo error, asi
//     que no se sabe si corto WARP o Qwen);
//   - cuota: el primer frame util es `RateLimited` — la cuenta se pausa (recordFailedAccount)
//     y otra sirve el turno en vez de devolverle al cliente un 429 a medio stream.
// El guard es "cero content_block emitidos": con uno ya en el cable, reenviar duplicaria
// texto en la pantalla del cliente, asi que ahi el error sigue saliendo como hasta ahora y
// el cliente (Claude Code) reintenta el. Una sola vuelta por peticion: la segunda caida
// consecutiva es senal, no ruido.
const MID_STREAM_FAILOVER_MAX_RETRIES = 1;

const classifyMidStreamFailure = (error) => {
  if (isRateLimitError(error)) return 'quota';
  if (isTransportInterruption(error)) return 'transport';
  return null;
};

/**
 * Una linea por interrupcion, se reintente o no. Es la medida que faltaba: sin tasa de
 * cierres por egress no hay forma de saber si WARP los empeora respecto a salir directo.
 * `bytes`/`frames` los anota consumeSSEStream en el error; `proxy` nunca lleva credenciales
 * (describeEgress).
 */
const logEgressInterruption = (kind, error, account, { emittedBlocks, action }) => {
  logger.warn(
    `mid_stream_${kind} code=${error?.code || 'unknown'}` +
    ` bytes=${Number(error?.upstreamBytesRead) || 0}` +
    ` frames=${Number(error?.upstreamEventCount) || 0}` +
    ` emitted_blocks=${emittedBlocks}` +
    ` account=${account?.email || 'none'}` +
    ` proxy=${describeEgress(account)}` +
    ` action=${action}`,
    'EGRESS'
  );
};

/**
 * 处理流式 Anthropic 响应
 * @param {object} res - Express 响应
 * @param {Object} ctx - 处理上下文
 * @param {object} upstream - 上游 axios 响应
 * @param {string} ctx.message_id - 消息 ID
 * @param {string} ctx.model - 模型名
 * @param {boolean} ctx.hasTools - 是否启用工具
 * @param {string|Object} ctx.toolChoice - 内部 tool_choice
 * @param {Object} ctx.requestBody - 内部请求体（用于重试）
 * @param {object} [ctx.client] - 该请求客户端的离开信号（utils/client-gone.js#watchClient）
 * @param {boolean} [ctx.accountPinned] - The request can be served by the account it began on and no other — its
 *   pictures were uploaded from that account's page (Qwen2API-fjk). Neither of the stream's two switches is made
 *   for it: the error goes out as it is (Qwen2API-0mj for the notice, Qwen2API-m2o for the failover of a break).
 * @param {object} [ctx.wholeAnswerRetry] - The request's retry (utils/whole-answer-retry.js): asked whether the
 *   notice has a switch left, and for the accounts whose session refused this request so far
 * @returns {Promise<boolean>} 答案的流交付到结尾时为 true；处理器自己回答了失败时非 true
 *   （utils/whole-answer-retry.js 以此区分「交付」与「答了失败」）
 */
const handleAnthropicStream = async (res, ctx, upstream) => {
  const {
    message_id, model, hasTools, toolChoice, requestBody, allowedToolNames = [],
    toolSchemas = null, sendRequest = sendChatRequest, historyToolCalls = [],
    upstreamOptions = {}, client = null
  } = ctx;

  const createdAt = new Date().toISOString();

  // Compromiso perezoso: las cabeceras SSE y message_start esperan al primer frame de Qwen que
  // pasa assertNoUpstreamFailure (o al primer ping, o al final de una ronda). Si ese primer
  // frame es un chat challenge o la cuota agotada, la respuesta sigue libre y el catch de
  // handleAnthropicMessages contesta un 529/429 real con Retry-After: la cabecera es lo unico
  // que los SDK respetan; un evento de error dentro del stream lo reintentan a los 5 s.
  let messageStarted = false;
  const ensureMessageStart = () => {
    if (messageStarted) return;
    messageStarted = true;
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    writeAnthropicEvent(res, 'message_start', {
      type: 'message_start',
      message: {
        id: message_id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        created_at: createdAt,
        metadata: {},
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    });
  };
  const withPing = (work) => runWithAnthropicPing(res, work, undefined, ensureMessageStart);

  let blockIndex = -1;
  let textBlockOpen = false;
  let thinkingBlockOpen = false;
  let thinkingSignature = null;
  let upstreamUsage = null; // 上游逐帧累计的 usage（DashScope 命名已归一化；null = 还没报）
  let upstreamFinishReason = null;
  let upstreamCompleted;
  let upstreamEventCount;
  let visibleText = '';
  // 本轮 attempt 写到线上的正文。visibleText 是跨轮累计（它如实映照线上已发出的
  // 一切，供"已见正文只许一次补偿"守卫使用）；但 malformed_protocol / missing_tool
  // 检查的是**这一轮**说了什么 —— 上一轮泄漏的残渣已经重试过了，拿累计文本判会把
  // 成功的重试轮再判一次死。`empty` 自 ticket 05 起 también es de intento: la puerta
  // recibe este texto, no el acumulado (medido invisible contra el corpus, ticket 03).
  let attemptVisibleText = '';
  // 本轮 attempt 的**原始**思考文本（不含注入的 searchTable）。think 内容照旧
  // verbatim 流给客户端（遏制是另案，见 deferred-work），但回合定案时要拿它过一遍
  // 共享解析器：实测 2026-08-31 ~14:08 模型把整个 [TOOL_CALL] 负载写进 think phase，
  // 然后在正文里叙述"已完成" —— 调用没执行、没进重试信号、没人看见。OpenAI 路径（A）
  // 早有这道防御（openai-agent-runtime.js:232-246）；这里把 B 拉到同一水位。
  let attemptThinkText = '';
  // 思维阶段的排放证据：think 文本过共享解析器后出现调用或解析错误，却没资格
  // 晋升（守卫见回合定案处）。la puerta la lee como `thinkEvidence` y enciende el
  // thought_tool_call de un solo uso.
  let attemptThinkEvidence = false;

  // 每个 attempt 都必须拿到全新的解析器。旧代码只建一次，于是补偿重试会继承上一轮的
  // 错误列表（hasParseError 永远为真，即使重试本身成功），而一个被截断的 <tool_call>
  // 还会让 inToolCall 保持打开，把下一轮的正文灌进上一轮的缓冲区。
  // OpenAI 路径正是为此每轮新建（openai-agent-runtime.js 顶部注释）。
  let parser = null;
  let nativeToolAccumulator = null;
  // 本轮抢救回来的原文。按轮清空，且在回合定案之前绝不写到线上：
  // 提前写会让每一次重试都再吐一份同样的垃圾，而末尾的 error 事件又会把
  // 已经发出去的内容块全部作废。
  let recoveredBuffer = '';
  // salvage-3：tool_error-after-prose 的文本抑制重试。置位后 emitTextDelta /
  // emitThinkingDelta 只做检测记账（attemptVisibleText 照常累计 —— 它是
  // malformed_protocol 与 think 晋升守卫的输入），不写任何字节到线上；tool_use
  // 照常放行。由构造只可能在最后一轮为真：名额一次性，任何再拒绝都直接 break。
  let suppressAttemptOutput = false;
  // tool_use 之后的输出抑制：其后的文本/思考增量只做记账、不上线。两处置位 ——
  // 原生晋升（D2，drainPromotedNativeCalls：结果帧不到、早停 D3 点不起来时的保险带），
  // 以及文本通道的失控截断（cutTextChannelTurn：spec agent-turn-cutoff-text-channel 推翻了
  // "文本通道调用之后的正文照常交付"的老决定 —— 生产里那段正文就是失控的开头）。
  // 按轮复位（startAttempt），与 suppressAttemptOutput 互不干扰：那个由抑制重试跨轮持有
  // 到最后一轮。
  let suppressPostToolUseOutput = false;
  // 本轮跨通道去重登记簿；"已发射 tool_use"由 emitToolUse 自己置位，回合收尾不再重算。
  let admitToolCall = null;
  let hasEmittedToolCalls = false;
  // think phase 里的原生帧只是排放证据（thought_tool_call），永不晋升；早停谓词的状态；
  // 原生帧的 phase 按名字留档给晋升日志。三者按轮复位。
  let nativeThinkEvidence = false;
  let stopRequested = false;
  const nativePhases = new Map();
  const isClientToolName = createClientToolNamePredicate(allowedToolNames);
  // 文本通道失控守卫（规则与产生背景见 createTextChannelRunawayGuard）。按轮复位。
  let textRunaway = null;
  const maxToolCalls = resolveTextToolCallCap();
  // 抑制重试开跑前，attempt 侧的抢救缓冲先按登记位置剥掉残渣、存进银行：抑制
  // 只对**重试轮**的文本生效，attempt 侧原本要交付的 recovered 文本仍要交付
  // （无闭标记 span 的尾巴可能是真实回答，不能整桶倒掉 —— review loop 1，条目 10）。
  let bankedRecoveredText = '';
  // 剥离是否真的发生过（交付时的日志留痕用）。
  let recoveredResidueStripped = false;
  // 跨轮累计的被定罪原文（每轮 flush 后从解析器收取；条目为 {text, at, channel}）。
  // 空判据（hasToolProtocolError）跨轮消费 debris 类条目；recovered 通道的位置
  // 剥离只用**当轮**解析器的登记（坐标系跟着 recoveredBuffer 走）。
  const residueSpans = [];
  // 只剥 recovered 通道、并登记剥离是否发生。
  const stripRecoveredResidue = (buffer, spans) => {
    const out = stripToolCallResidue(buffer, spans, { channel: 'recovered' });
    if (out !== buffer) recoveredResidueStripped = true;
    return out;
  };
  let agentTagStripper = null;
  let normalizeDelta = null;
  let acceptUpstreamFrame = null;
  // Since Qwen2API-0mj (2026-11-30): the round's text, held back while it may still be the daily-limit notice.
  let noticeWatch = null;
  // Whether a round of this stream was switched to another account for the notice — as many times, since
  // Qwen2API-jy9 (2026-11-30), as the request had a switch for it; before it, once at most.
  let noticeFailover = false;

  const startAttempt = () => {
    parser = hasTools ? createToolCallStreamParser({ allowedToolNames, toolSchemas }) : null;
    nativeToolAccumulator = hasTools
      ? createNativeToolCallAccumulator({ allowedToolNames, toolSchemas })
      : null;
    // buildToolSystemPrompt 让模型把最终答复包进 <agent_final>...</agent_final>，
    // 但本控制器没有 Agent 回合门禁去解包，标签会原样发给客户端。剥掉它们。
    agentTagStripper = createAgentTagStripper();
    recoveredBuffer = '';
    // usage 也按轮全新：报的是最后一轮上游给的，没给就估算，绝不继承上一轮的。
    upstreamUsage = null;
    attemptVisibleText = '';
    attemptThinkText = '';
    attemptThinkEvidence = false;
    suppressPostToolUseOutput = false;
    // Sembrado con la historia: una llamada ya ejecutada se emite igual (releer tras un
    // edit es correcto) y solo deja un warn. La supresion sigue siendo por-attempt.
    admitToolCall = createToolCallLedger({ seed: historyToolCalls });
    hasEmittedToolCalls = false;
    nativeThinkEvidence = false;
    stopRequested = false;
    nativePhases.clear();
    textRunaway = parser
      ? createTextChannelRunawayGuard({ parser, maxToolCalls, label: 'Anthropic Agent', tag: 'ANTHROPIC' })
      : null;
    // clientToolNames：只有客户端声明过的工具名才算拦截证据（见 chat-helpers.js）——
    // 平台内部工具的丢弃帧不再触发假 intercepted 重试、不再烧协议恢复名额。
    normalizeDelta = createUpstreamDeltaNormalizer({ clientToolNames: allowedToolNames });
    acceptUpstreamFrame = createUpstreamResponseFilter();
    upstreamFinishReason = null;
    // Since Qwen2API-0mj (2026-11-30): fresh for the round — what the round's text may still turn out to be.
    noticeWatch = createDailyLimitNoticeWatch();
  };

  /**
   * Since Qwen2API-0mj (2026-11-30): the round is over — what the watch held back is decided.
   * Not the notice: the text is written now, whole and unchanged, and the round goes on as before (null).
   * The notice: the pair "account + model" is put out of rotation and the error of the recognition is
   * given back — before a byte of the notice reached the client.
   * @returns {Error|null}
   */
  const settleDailyLimitNotice = () => {
    const { notice, held } = noticeWatch.end();
    // With tools the text-channel parser may still hold what followed the text — the start of a call it has
    // not made up its mind about: the answer goes on past what the watch saw, and is not the notice.
    const goesOn = notice && !!parser && typeof parser.hasPendingText === 'function' && parser.hasPendingText();
    if (held && (!notice || goesOn)) emitTextDelta(held);
    if (!notice || goesOn) return null;
    return noteDailyLimitNotice(ctx.currentAccount, upstreamModelOf(requestBody));
  };

  /**
   * 关闭当前打开的文本块
   */
  const closeTextBlockIfOpen = () => {
    if (textBlockOpen) {
      writeAnthropicEvent(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
      textBlockOpen = false;
    }
  };

  /**
   * 关闭当前打开的思维块
   */
  const closeThinkingBlockIfOpen = () => {
    if (thinkingBlockOpen) {
      writeAnthropicEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'signature_delta', signature: thinkingSignature }
      });
      writeAnthropicEvent(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
      thinkingBlockOpen = false;
      thinkingSignature = null;
    }
  };

  /**
   * 输出一段思维增量；按需打开新思维块
   * @param {string} thinking - 思维增量
   */
  const emitThinkingDelta = (thinking) => {
    if (!thinking) return;
    // 文本抑制重试：思考增量一个字节都不上线（attemptThinkText 在 onUpstreamDelta
    // 已经记账，think 晋升与 thought_tool_call 证据不受影响）。tool_use 上线之后同理。
    if (suppressAttemptOutput || suppressPostToolUseOutput) return;
    commitNoticeWatch();
    if (!thinkingBlockOpen) {
      closeTextBlockIfOpen();
      blockIndex += 1;
      thinkingSignature = `qwen2api_${generateUUID().replace(/-/g, '')}`;
      writeAnthropicEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'thinking', thinking: '' }
      });
      thinkingBlockOpen = true;
    }
    writeAnthropicEvent(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'thinking_delta', thinking }
    });
  };

  /**
   * 输出一段文本增量；按需打开新文本块
   * @param {string} text - 文本增量
   */
  const emitTextDelta = (text, { countsAsVisible = true } = {}) => {
    if (!text) return;
    // Since Qwen2API-0mj (2026-11-30): null while the text is held back as a possible start of qwen's
    // daily-limit notice (utils/upstream-error.js#createDailyLimitNoticeWatch) — decided by
    // settleDailyLimitNotice when the round is over; otherwise everything to write now, in order.
    const out = pastNoticeWatch ? text : noticeWatch.push(text);
    if (out === null) return;
    text = out;
    // attemptVisibleText 是**检测输入**（malformed_protocol / missing_tool / think
    // 晋升守卫），被抑制的重试轮也要如实累计；visibleText 只映照真正写上线的字节。
    if (countsAsVisible) attemptVisibleText += text;
    if (suppressAttemptOutput || suppressPostToolUseOutput) return;
    if (countsAsVisible) visibleText += text;
    if (!textBlockOpen) {
      closeThinkingBlockIfOpen();
      blockIndex += 1;
      writeAnthropicEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'text', text: '' }
      });
      textBlockOpen = true;
    }
    writeAnthropicEvent(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'text_delta', text }
    });
  };

  /**
   * Since Qwen2API-0mj (2026-11-30): a block of another kind — a tool call, a thinking block — is about to
   * open while the watch may still be holding the start of the text: what was held is written first, in
   * order, so the block does not get ahead of it; the watch stays on for the words that follow.
   */
  // While the text the watch just gave back is written: the watch stays on for the words that follow, and
  // pushed back through it the given-back text would only be held again.
  let pastNoticeWatch = false;
  const commitNoticeWatch = () => {
    const out = noticeWatch.commit();
    if (!out) return;
    pastNoticeWatch = true;
    try {
      emitTextDelta(out);
    } finally {
      pastNoticeWatch = false;
    }
  };

  /**
   * 输出一个完整的 tool_use 块（按 input_json_delta 切片）。跨通道副本在这里丢弃 ——
   * 这不是失控信号（失控的判定在文本通道循环里，见 createTextChannelRunawayGuard）；
   * 发射即置位 hasEmittedToolCalls。tool_use 之后的输出抑制不在这里：原生晋升
   * （drainPromotedNativeCalls）与文本通道截断（cutTextChannelTurn）各自置位。
   * @param {Object} call - 工具调用
   * @returns {boolean} 登记簿裁决：true = 已上线，false = 副本被丢弃
   */
  const emitToolUse = (call) => {
    if (!admitToolCall(call)) {
      logger.warn(
        `Anthropic Agent 本轮重复的工具调用（${call.function.name}，跨通道同名同参数），丢弃后到的副本`,
        'ANTHROPIC'
      );
      return false;
    }
    hasEmittedToolCalls = true;
    commitNoticeWatch();
    closeThinkingBlockIfOpen();
    closeTextBlockIfOpen();
    blockIndex += 1;
    writeAnthropicEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: {
        type: 'tool_use',
        id: toAnthropicToolUseId(call.id),
        name: call.function.name,
        input: {}
      }
    });
    const args = call.function.arguments || '{}';
    for (const piece of sliceArgsJson(args)) {
      writeAnthropicEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: piece }
      });
    }
    writeAnthropicEvent(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    return true;
  };

  let completionContent = '';
  let webSearchInfo = null;
  let thinkingStarted = false;

  /**
   * 关闭即发射：排出累积器里已关闭、过闸、尚未发射的原生调用。幂等，每次可能关闭之后
   * 都调一次。每个晋升留一行来源日志（名字、phase、无 function_id —— 绝不打参数）。
   * 原生晋升之后本轮的文本/思考只记账不上线（平台"工具不存在"注入的回声）—— 在这里
   * 置位而不是 emitToolUse：文本通道的调用之后的正文照常交付。副本被登记簿丢弃时也
   * 置位：那份调用已经在线上（与非流式 promotedNativeCalls 的守卫一致）。
   */
  const drainPromotedNativeCalls = () => {
    for (const call of nativeToolAccumulator.takeCompleted()) {
      logger.warn(
        `Anthropic Agent 原生工具调用晋升为 tool_use：${call.function.name}（phase ${nativePhases.get(call.function.name) || 'answer'}，无 function_id）`,
        'ANTHROPIC'
      );
      // 早停的回合收不到上游尾部的 usage 帧，本地估算要吃到参数 JSON 才不至于 ~0。
      completionContent += call.function.arguments;
      suppressPostToolUseOutput = true;
      emitToolUse(call);
    }
  };

  /**
   * 文本通道的失控截断（原生早停的镜像）：终止上游、其后一切文本/思考只记账不上线，
   * 已放行的调用照常以 stop_reason=tool_use 收尾。告警由守卫留下（每次截断恰好一行）。
   * @param {string} rule - duplicate / rejected / prose / think / cap
   */
  const cutTextChannelTurn = (rule) => {
    stopRequested = true;
    suppressPostToolUseOutput = true;
    textRunaway.cut(rule);
  };

  /**
   * 处理一个上游 delta JSON
   * @param {Object} json - 上游 SSE delta
   */
  const onUpstreamDelta = async (json) => {
    // 丢弃其余候选回答的帧：上游多路并发会让内容重复
    if (!acceptUpstreamFrame(json)) return;
    // Qwen 的 usage 用 DashScope 命名（input_tokens/output_tokens），每个 typing 帧带累计值
    upstreamUsage = mergeUpstreamUsage(upstreamUsage, json.usage);
    if (!json.choices || json.choices.length === 0) return;
    const choice = json.choices[0];
    const reportedFinishReason = choice.finish_reason ?? choice.delta?.finish_reason;
    if (reportedFinishReason !== undefined && reportedFinishReason !== null) {
      upstreamFinishReason = reportedFinishReason;
    }
    const delta = choice.delta || {};
    const rawPhase = delta.phase;
    if (nativeToolAccumulator) {
      feedNativeFrame(nativeToolAccumulator, delta, reportedFinishReason, {
        isClientToolName,
        onThinkEvidence: () => { nativeThinkEvidence = true; },
        drain: drainPromotedNativeCalls,
        phases: nativePhases
      });
    }
    if (delta && delta.name === 'web_search') {
      webSearchInfo = delta.extra?.web_search_info;
    }
    const normalized = normalizeDelta(delta);
    if (!normalized) return;
    if (nativeToolAccumulator && isProseResume(delta, normalized, rawPhase)) {
      // 正文恢复关闭打开中的调用（过闸的随即发射）。
      if (nativeToolAccumulator.closeOpen('boundary')) drainPromotedNativeCalls();
    }
    // 批次已齐 —— 每个客户端调用都被自己的结果帧关闭且至少一个过闸 —— 之后模型产出的
    // 第一帧内容（思考**或**正文）就是"工具不存在"叙述的开头：提前终止上游，内容丢弃。
    // 不能只等正文：生产里（2026-09-01 18:05）模型被拦截后先又思考了 54s 才开口，
    // tool_use 早已在线上，等正文等于让客户端白等这 54s。批次不齐则永不早停，照旧
    // 消费到底（保护迟到的并行调用 —— 它以 function_call 帧到达，没有内容，不会触发这里）。
    if (nativeToolAccumulator && delta.role !== 'function' && normalized.content &&
        nativeBatchComplete(nativeToolAccumulator)) {
      stopRequested = true;
      logger.warn('Anthropic Agent 原生工具批次已晋升，提前终止上游（用量按本地估算）', 'ANTHROPIC');
      return;
    }
    delta.phase = normalized.phase;
    let content = normalized.content;
    completionContent += content;

    if (delta.phase === 'think') {
      // 文本通道调用之后的思考是失控的开头（规则 c）：截断，这一帧一个字节都不上线。
      const thinkRule = textRunaway?.inspectThink(content);
      if (thinkRule) {
        cutTextChannelTurn(thinkRule);
        return;
      }
      // 武装之后纯空白的思考也不上线（inspectThink 对空白不触发）：放行会在 tool_use
      // 块之后另开一个空的 thinking 块。
      if (textRunaway?.armed()) return;
      if (!thinkingStarted) {
        thinkingStarted = true;
        if (webSearchInfo) {
          const config = require('../config/index.js');
          try {
            const searchTable = await accountManager.generateMarkdownTable(webSearchInfo, config.searchInfoMode);
            emitThinkingDelta(searchTable + '\n\n');
          } catch (_) {}
        }
      }
      // 只累计模型自己的思考文本 —— 注入的 searchTable 不是模型输出，不能污染
      // 回合定案时的 think 解析。
      attemptThinkText += content;
      emitThinkingDelta(content);
    } else if (delta.phase === 'answer') {
      if (parser) {
        const parsed = parser.push(content);
        const text = agentTagStripper.push(parsed.textDelta);
        // 规则 (b)/(c)：被拒绝的调用 / 非空白正文。触发时这一 push 的正文与抢救文本都不
        // 上线；同一 push 里已登记完成的调用仍照常发射（下面的循环）。
        const pushRule = textRunaway.inspectPush(parsed, text);
        if (pushRule) {
          cutTextChannelTurn(pushRule);
        } else {
          if (text) emitTextDelta(text);
          recoveredBuffer += parsed.recoveredText;
        }
        // 规则 (a)/(d)：文本通道的重复调用 / 第 N 个调用。到 cap 的那个照常交付，之后立刻停手。
        for (const call of parsed.completedCalls) {
          const callRule = textRunaway.inspectCall(call, emitToolUse);
          if (!callRule) continue;
          cutTextChannelTurn(callRule);
          if (callRule === 'cap') break;
        }
        textRunaway.endPush();
      } else {
        emitTextDelta(agentTagStripper.push(content));
      }
    }
  };

  const terminalFinish = () =>
    ['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason);

  const currentToolErrors = () => [
    ...(parser?.getErrors() || []),
    ...(nativeToolAccumulator?.getErrors() || [])
  ];

  // El juicio del turno y el armado del hint ya no viven acá: la decisión es
  // `gate(snapshot, ANTHROPIC_GATE_POLICY)` y el texto es `retryHintFor(reason, snapshot,
  // ...)`, ambos en utils/agent-turn-gate.js (tickets 05 y 06). El loop conserva lo suyo: el
  // presupuesto de intentos, la bandera mutable del cupo de recuperación de protocolo y la
  // maquinaria de entrega. El snapshot se arma en el punto de liquidación, después del flush
  // — flush 会结算挂起的工具调用，此后 hasPendingCall() 恒为假.

  const config = require('../config/index.js');
  const maxAttempts = resolveAttemptBudget(null, config.agentTurnMaxAttempts);

  let currentUpstream = upstream;
  // Vueltas en las que el modelo llego a responder. Un failover no cuenta: el modelo aun no
  // hablo, y el cupo de correccion de protocolo (maxAttempts) es para lo que SI dijo.
  let attemptsMade = 0;
  let retriedAfterVisibleText = false;
  let protocolRecoveryRetried = false;
  let failoverRetries = 0;
  // Since Qwen2API-jy9 (2026-11-30): the switches of the daily-limit notice are under the request's budget —
  // the ceiling and the age of utils/whole-answer-retry.js — as on the other two roads. The controller's retry
  // holds the count for the request, its clock started with the request; a caller that brings none — the
  // handler asked on its own — gets one here, counted from the handler's start.
  const takeNoticeSwitch = ctx.wholeAnswerRetry?.takeNoticeSwitch || createWholeAnswerRetry({ client }).takeNoticeSwitch;
  // Since Qwen2API-m2o / Qwen2API-jjw (2026-12-01): the accounts whose session refused this request so far — the
  // request's retry knows them (utils/whole-answer-retry.js#refusedSessions), a handler asked on its own none. Both
  // switches below take an account themselves, and the rotator's choice is the least recently used: the one that
  // refused a moment ago, once the whole retry switched away from it. Asked again, it refused again — the 502 the
  // retry had just spared the client. So they are passed over, as the retry's own send passes them over.
  const refusedSessions = () => ctx.wholeAnswerRetry?.refusedSessions?.() || [];
  // The accounts a switch is not to take: the one it switches away from, and those.
  const passOver = failedEmail => [...new Set([failedEmail, ...refusedSessions()].filter(Boolean))];

  for (;;) {
    startAttempt();

    try {
      const result = await withPing(
        () => consumeUpstream(currentUpstream, (json) => {
          ensureMessageStart();
          return onUpstreamDelta(json);
        }, { shouldStop: () => stopRequested, client })
      );
      upstreamCompleted = result.completed;
      upstreamEventCount = result.eventCount;
    } catch (e) {
      // The client went away and the upstream was closed for it: nothing failed,
      // and there is nobody to fail over for.
      if (isClientGone(e)) throw e;
      const kind = classifyMidStreamFailure(e);
      const emittedBlocks = blockIndex + 1;
      // Since Qwen2API-m2o (2026-12-01): not for a request bound to the account of its upload. The resend below
      // names no account — the rotator takes one —, and no other account can serve a request whose pictures went up
      // from another's page (Qwen2API-fjk): the client would get an answer that saw none of them. The failure is
      // the handler's to answer, as it was, as the switch for the notice answers its own (Qwen2API-0mj).
      const canFailover = kind !== null
        && emittedBlocks === 0
        && failoverRetries < MID_STREAM_FAILOVER_MAX_RETRIES
        && !res.writableEnded && !res.destroyed
        && !client?.gone()
        && !ctx.accountPinned;
      if (kind) {
        logEgressInterruption(kind, e, ctx.currentAccount, {
          emittedBlocks,
          action: canFailover ? 'failover' : 'deliver_error'
        });
      }
      if (!canFailover) {
        // Quien servia cuando se cayo, para que el catch del handler marque ESA cuenta si el
        // error es de cuota (tras un failover ya no es la del sorteo inicial). Solo el email:
        // el error se loguea y no debe arrastrar el token. Mismo campo que recordFailedAccount.
        if (e && typeof e === 'object' && !e.failedAccountEmail) {
          e.failedAccountEmail = ctx.currentAccount?.email || null;
        }
        logger.error('Anthropic 流式心跳包装失败', 'ANTHROPIC', '', e);
        if (!isWafChallengeError(e) && !isRateLimitError(e)) ensureMessageStart();
        throw e;
      }

      failoverRetries += 1;
      const failedEmail = ctx.currentAccount?.email || null;
      // Cuota: pausa la cuenta antes de sortear otra. Transporte: solo anota el email; un
      // cierre a mitad de stream no es culpa de la cuenta y no debe acercarla al cooldown.
      // Since Qwen2API-0mj (2026-11-30): a quota failure marks "account + model" — the model the sent body names.
      recordFailedAccount(e, ctx.currentAccount, upstreamModelOf(requestBody));
      let retryResp = null;
      try {
        await withPing(async () => {
          retryResp = await sendRequest(requestBody, {
            ...upstreamOptions,
            excludeEmails: passOver(failedEmail)
          });
        });
      } catch (retryError) {
        // The client went away and its request was ended for it: nothing failed (Qwen2API-4l1).
        if (isClientGone(retryError)) throw retryError;
        logger.error('Anthropic 流式 failover 重试失败', 'ANTHROPIC', '', retryError);
        const failure = retryError.publicMessage ? retryError : e;
        if (!isWafChallengeError(failure) && !isRateLimitError(failure)) ensureMessageStart();
        throw failure;
      }
      if (!retryResp?.status || !retryResp.response) {
        if (!isWafChallengeError(e) && !isRateLimitError(e)) ensureMessageStart();
        throw e;
      }
      currentUpstream = retryResp.response;
      // Stats y un eventual 429 posterior se atribuyen a quien sirvio de verdad.
      if (retryResp.currentAccount) ctx.currentAccount = retryResp.currentAccount;
      continue;
    }

    // Since Qwen2API-0mj (2026-11-30): the round's text was held back while it could still be the daily-limit
    // notice. Not the notice: the held text is written and the round goes on as before. The notice: the pair
    // "account + model" is put out of rotation, and — while the client has not been shown a single content
    // block, so the notice never reached it — the round is made again on another account for this model.
    // Otherwise the error goes out to the catch of the handler, which ends the stream with the quota's event.
    // The stream stays the client's one: message_start went out once, and pings kept it alive.
    // A round that was the notice is no attempt of the model's, so it is not counted as one: the round that
    // replaces it gets the whole budget of the turn gate.
    // Since Qwen2API-jy9 (2026-11-30): not once a stream but as long as the request has a switch for the notice
    // — one per account that gives it, under the ceiling and the budget of the request. The failover of a
    // mid-stream break keeps its one round for breaks (MID_STREAM_FAILOVER_MAX_RETRIES): a notice is no break,
    // and the two are no longer counted together.
    const noticeError = settleDailyLimitNotice();
    ensureMessageStart();
    if (noticeError) {
      const canSwitch = blockIndex + 1 === 0 &&
        !res.writableEnded && !res.destroyed && !client?.gone() && !ctx.accountPinned &&
        takeNoticeSwitch();
      if (!canSwitch) throw noticeError;
      noticeFailover = true;
      const failedEmail = ctx.currentAccount?.email || null;
      logger.warn(`Anthropic 流式日限额静默重试 (${DAILY_LIMIT_RETRY_LOG})：换一个该模型可用的账户重发本轮`, 'ANTHROPIC');
      let retryResp = null;
      try {
        await withPing(async () => {
          retryResp = await sendRequest(requestBody, {
            ...upstreamOptions,
            excludeEmails: passOver(failedEmail)
          });
        });
      } catch (retryError) {
        // The client went away and its request was ended for it: nothing failed (Qwen2API-4l1).
        if (isClientGone(retryError)) throw retryError;
        logger.error('Anthropic 流式日限额重试失败', 'ANTHROPIC', '', retryError);
        throw noticeError;
      }
      if (!retryResp?.status || !retryResp.response) {
        // Since Qwen2API-jy9 (2026-11-30): no account left for the model is what the request module's refusal
        // says, with the wait of the soonest mark — the 429 says the same (utils/upstream-error.js#withQuotaWait).
        throw withQuotaWait(noticeError, retryResp?.failure);
      }
      currentUpstream = retryResp.response;
      // Stats y un 429 posterior se atribuyen a quien sirvio de verdad.
      if (retryResp.currentAccount) ctx.currentAccount = retryResp.currentAccount;
      continue;
    }
    attemptsMade += 1;

    // 本轮收尾。解析器的尾巴属于这一轮，必须在判定之前放出来。文本通道截断之后例外：
    // 根本不 flush —— 解析器里压着的只是失控那一 push 的残余（半个触发器 / 半截负载），
    // flush 会把它定罪成 truncated_tool_call，那是截断自己造成的假错误，不该进日志与
    // finalToolErrors；抢救文本与迟到的调用同样不交付。
    if (parser) {
      if (!textRunaway.cutRule()) {
        const tail = parser.flush();
        if (tail.textDelta) emitTextDelta(agentTagStripper.push(tail.textDelta));
        recoveredBuffer += tail.recoveredText;
        for (const call of tail.completedCalls) emitToolUse(call);
      }
      // 收取本轮被定罪的原文（flush 之后登记簿已完整），跨轮累计给交付层剥残渣。
      residueSpans.push(...parser.getResidueSpans());
    }
    // 缓冲区里可能压着一个最终没能凑成标签的前缀，它是正文，必须放出来。
    emitTextDelta(agentTagStripper.flush());

    // Since Qwen2API-0mj (2026-11-30): an answer that is qwen's daily-limit notice is the limit, not an
    // answer — read with the round over and its text whole. The pair "account + model" is put out of
    // rotation; the error goes out to the catch of the handler, which closes the stream with the quota's event.
    assertAnswerIsNotDailyLimitNotice(
      attemptVisibleText, attemptThinkText, ctx.currentAccount, upstreamModelOf(requestBody)
    );

    if (nativeToolAccumulator) {
      // 回合结束（EOF / [DONE] / 早停）：打开中的原生调用按 round_end 关闭并排出（截断的
      // 记 truncated_native_call，不发射）；然后 finalize() 单发结算 OpenAI 形状的
      // tool_calls —— 原生的已经排空，不会再出来第二次。
      nativeToolAccumulator.closeOpen('round_end');
      drainPromotedNativeCalls();
      for (const call of nativeToolAccumulator.finalize()) emitToolUse(call);
    }

    // think phase 的回合定案：正文侧一无所获时，把本轮思考文本过一遍共享解析器。
    // 晋升守卫 = A 的守卫（openai-agent-runtime.js:232-243：正文零调用且正文文本为空
    // 才解析 think；think 有调用、think cleanedText 为空、think 零解析错误才晋升）
    // **外加两条这里更严的本地守卫** —— A 没有它们，B/C 刻意收紧：
    //   1) 必须有非空白名单（无白名单时共享解析器的名字闸门放行一切 —— fail closed，
    //      不晋升）；
    //   2) 正文侧零工具错误（A 靠 evaluate 先按 toolErrors 拒绝整轮达到同一效果，
    //      B 的晋升发生在 la puerta decide 之前，必须自己带上这条）。
    // 终止性 finish（length/content_filter/refusal）既不晋升也不重试 —— 与
    // intercepted/missing_tool/empty 同一纪律。这不是新的安全边界：A 自兼容工作以来
    // 一直在做同一个晋升。守卫不满足但 think 里确实出现了调用（或其解析残骸）时，
    // 那是排放证据 —— 交给 thought_tool_call 重试。
    if (hasTools && !hasEmittedToolCalls) {
      // 刻意不传 toolSchemas：think 通道里抢救永远不点火（晋升守卫逐字节保持
      // 今天的行为；泄漏进 think 的坏调用照旧走 thought_tool_call 重试）。
      const thinkParsed = parseToolCallsFromText(attemptThinkText, { allowedToolNames });
      const promotable = allowedToolNames.length > 0 &&
        thinkParsed.toolCalls.length > 0 &&
        thinkParsed.errors.length === 0 &&
        !thinkParsed.cleanedText.trim() &&
        !attemptVisibleText.trim() &&
        currentToolErrors().length === 0 &&
        !terminalFinish();
      if (promotable) {
        for (const call of thinkParsed.toolCalls) emitToolUse(call);
      } else {
        // think phase 里的原生 function_call 帧（无 function_id）同样是排放证据。
        attemptThinkEvidence = nativeThinkEvidence || thinkParsed.toolCalls.length > 0 || thinkParsed.errors.length > 0;
      }
    }

    // Punto de liquidación del turno: un snapshot por intento, una llamada a la puerta.
    // `visibleText` es el de **este** intento (el scope de `empty` es attempt-scoped desde
    // el ticket 05; medido invisible contra el corpus, ver el ticket 03). `toolCalls` va
    // vacío: en esta superficie las llamadas se emiten en el acto y el caso "ya salió un
    // bloque tool_use" es `callsDelivered` — un snapshot no puede retractar lo entregado.
    const gateSnapshot = {
      finishReason: upstreamFinishReason,
      visibleText: attemptVisibleText,
      controlKind: null,
      toolCalls: [],
      toolErrors: currentToolErrors(),
      textToolErrors: parser ? parser.getErrors() : [],
      nativeToolCalls: [],
      interceptedToolNames: normalizeDelta.interceptedToolNames,
      thinkEvidence: attemptThinkEvidence,
      callsDelivered: hasEmittedToolCalls,
      textChannelCut: !!textRunaway?.cutRule(),
      orphanResidue: containsOrphanProtocolResidue(attemptVisibleText),
      hasTools,
      requiresToolCall: requiresToolCall(toolChoice)
    };
    const decision = gate(gateSnapshot, ANTHROPIC_GATE_POLICY);
    if (decision.verdict === 'accept') break;
    const retryReason = decision.reason;
    if (attemptsMade >= maxAttempts) {
      // 以前这里静默 break：生产环境分不清"回合被接受"和"次数用尽"。措辞保持中立：
      // 接下来可能按原样交付，也可能收敛成 invalid_tool_call_error / api_error（
      // required 未兑现、纯工具错误无正文），这里不预判结局。
      logger.warn(
        `Anthropic Agent 尝试次数用尽（${attemptsMade}/${maxAttempts}），最后一轮仍被拒绝 (${retryReason})`,
        'ANTHROPIC'
      );
      break;
    }

    // 协议恢复重试（intercepted / malformed_protocol / thought_tool_call 共享同一个
    // 名额）整个请求只允许一次：第二次说明提示没被采纳，继续循环只会把更多叙述
    // 散文拼进客户端的流。原样交付比死循环好。三个理由绝不能叠成多次额外重试。
    // 注意这个上限独立于下面的已见正文守卫 —— 无叙述的拦截（零可见正文）也必须
    // 停在一次。放弃时必须留日志：生产环境要能区分"提示被采纳、回合恢复"和
    // "第二次、原样交付"。
    const isProtocolRecovery = PROTOCOL_RECOVERY_REASONS.has(retryReason);
    if (isProtocolRecovery && protocolRecoveryRetried) {
      const giveUpDrops = normalizeDelta.interceptedToolNames.length > 0
        ? ` (dropped: ${normalizeDelta.interceptedToolNames.join(', ')})`
        : '';
      logger.warn(
        `Anthropic Agent 协议恢复重试已用完，第二次 ${retryReason} 按原样交付${giveUpDrops}`,
        'ANTHROPIC'
      );
      break;
    }

    // 本控制器是边收边发的：正文一产生就写进客户端的流（OpenAI 路径把裸正文扣在门禁
    // 内，所以它可以随便重试）。因此一旦写过正文，再重试就会把两段输出拼在一起。
    //
    // 已经写过正文时只允许一次补偿 —— 这正是改动之前的行为，required 和 missing_tool
    // 都依赖它。还没写过正文时才放开到 maxAttempts，而上报的故障恰好是这种形状：
    // 一轮纯 <tool_call> 且工具名无效不产生任何可见正文，所以 6 次尝试都够得着。
    if (visibleText.trim()) {
      // intercepted / malformed_protocol 消费的正是这一次"已见正文后的补偿"名额：
      // 叙述（或泄漏的协议残渣）已经流出去了，但迟到的 tool_use 仍然胜过一个
      // 死掉的会话。required / missing_tool 不受影响。
      //
      // 已知局限（有测试钉住）：如果这个名额先被别的理由（如 missing_tool）用掉，
      // 之后一轮带叙述的拦截就无法重试 —— 按原样交付收场。
      // thought_tool_call 消费的同样是这一次"已见正文后的补偿"名额：叙述已经流出
      // 去了，但迟到的 tool_use 仍然胜过一个死掉的会话（与 intercepted 同一条道理）。
      if (retriedAfterVisibleText) {
        if (retryReason === REASONS.TOOL_ERROR) {
          // 以前这里静默 break：生产环境看不见"本轮是垃圾、按原样交付"的定案。
          logger.warn(
            `Anthropic Agent 已见正文后再次 tool_error，补偿名额已用，按原样交付 (${describeToolErrors(currentToolErrors())})`,
            'ANTHROPIC'
          );
        }
        break;
      }
      retriedAfterVisibleText = true;
      // salvage-3：tool_error-after-prose 不再硬断 —— 消费同一个补偿名额做**文本
      // 抑制**重试：重试轮只放行 tool_use 块（文本/思考被 suppressAttemptOutput
      // 拦在 emit 层，检测记账照旧），失败就按今天交付。绝不新增名额；模型复述
      // 协议的老毛病（回显字面标签必然解析失败）因此不会把第二轮垃圾拼上线 ——
      // 垃圾轮的文本根本不上线。
      if (retryReason === REASONS.TOOL_ERROR) {
        suppressAttemptOutput = true;
        // attempt 侧的 recovered 文本进银行（剥掉登记残渣后），交付段仍会交付它。
        bankedRecoveredText += stripRecoveredResidue(recoveredBuffer, parser ? parser.getResidueSpans() : []);
        logger.warn(
          `Anthropic Agent 已见正文后本轮 tool_error，消耗补偿名额做文本抑制重试 (${describeToolErrors(currentToolErrors())})`,
          'ANTHROPIC'
        );
      }
    }
    if (isProtocolRecovery) protocolRecoveryRetried = true;

    // 有丢弃帧时任何拒绝理由都带上名字：required/tool_error 优先级更高时拦截会被
    // 盖住，但生产环境里这行紧跟着一串 UPSTREAM_NORMALIZER 丢弃日志出现，是验证
    // 拦截确实发生的唯一抓手。
    const rejectionDetail = normalizeDelta.interceptedToolNames.length > 0
      ? `${retryReason}; dropped: ${normalizeDelta.interceptedToolNames.join(', ')}`
      : retryReason;
    logger.warn(
      `Anthropic Agent attempt ${attemptsMade}/${maxAttempts} 被拒绝 (${rejectionDetail})`,
      'ANTHROPIC'
    );

    let retryResp = null;
    try {
      await withPing(async () => {
        // El hint sale del snapshot ya armado: los errores y la evidencia son los del
        // intento que la puerta acaba de rechazar, no los de un instante posterior.
        const hint = retryHintFor(retryReason, gateSnapshot, { toolChoice, allowedToolNames });
        retryResp = await sendRequest(
          appendRetryHint(requestBody, hint, { header: ANTHROPIC_RETRY_HINT_HEADER }),
          upstreamOptions
        );
      });
    } catch (e) {
      // The client went away and its request was ended for it: nothing failed (Qwen2API-4l1).
      if (isClientGone(e)) throw e;
      logger.error('Anthropic 流式重试失败', 'ANTHROPIC', '', e);
      if (e.publicMessage) throw e;
      break;
    }
    if (!retryResp?.status || !retryResp.response) break;
    currentUpstream = retryResp.response;
  }

  // 循环已定案：抑制旗标只约束重试轮的流内发射；交付段（银行里的 attempt 侧
  // 文本）不受它约束。
  const suppressedFinalAttempt = suppressAttemptOutput;
  suppressAttemptOutput = false;
  suppressPostToolUseOutput = false;

  // 空判据（hasToolProtocolError）用：visibleText 减去 **debris 类**残渣。debris
  // 走 textDelta 通道且跨轮累计，位置在 agent-tag 剥离与跨轮拼接后不再可用 ——
  // 但空判据是布尔题，按登记原文整段减去一次即可（同字节的副本删错不改变判空）。
  // 两侧同一规范化：span 原文先过 stripAgentTags 再比对（visibleText 本身已剥过
  // tag —— review loop 1，条目 6）。被闸门拒绝的合成负载从不进登记簿（它可能
  // 就是回答本身），因此永远不会被这里判空成 502（条目 8）。
  const subtractDebrisResidue = (text, spans) => {
    let out = text;
    for (const span of spans) {
      if (!span || span.channel !== 'text' || typeof span.text !== 'string' || !span.text) continue;
      const needle = stripAgentTags(span.text);
      if (!needle) continue;
      const at = out.indexOf(needle);
      if (at !== -1) out = out.slice(0, at) + out.slice(at + needle.length);
    }
    return out;
  };

  const finalToolErrors = currentToolErrors();
  // 有真正的正文时，工具错误不再升级成 502：客户端已经收到了一段回答，再补一个
  // error 事件只会让整条消息作废。判据是**正文**，不含抢救回来的原文 —— 一轮里除了
  // 一个残缺的 <tool_call> 什么都没有时，把裸 XML 当成回答交出去比明说失败更糟。
  //
  // salvage-3 的两处收紧：
  // - 空判据看**剥掉 debris 后的**正文 —— 纯残渣回合不算"已有回答"，照旧 502；
  //   绝不交付一条内容只有协议残渣的消息。
  // - required 未兑现但真实正文已经流出去时，按 end_turn 收尾 + warn，而不是 502：
  //   半条已交付的消息 + error 事件比一个没兑现的 required 更糟。
  const strippedVisibleText = subtractDebrisResidue(visibleText, residueSpans);
  const hasToolProtocolError = !!(
    !hasEmittedToolCalls &&
    !strippedVisibleText.trim() &&
    (requiresToolCall(toolChoice) || finalToolErrors.length > 0)
  );

  if (!hasToolProtocolError && !hasEmittedToolCalls && requiresToolCall(toolChoice)) {
    logger.warn(
      'Anthropic Agent tool_choice=required 未兑现，但正文已流出线上 — 按 end_turn 收尾而非 502',
      'ANTHROPIC'
    );
  }

  // 交付层剥残渣（layer 3）：recovered 文本剥掉**当轮登记**的 span（位置坐标系
  // 跟着 recoveredBuffer 走）后，剩什么交付什么 —— 无闭标记 span 的尾巴可能是
  // 真实回答。银行里躺着抑制重试之前 attempt 侧已剥好的文本；抑制的重试轮自己
  // 的 recovered 文本不交付（只有它的 tool_use 已经上线）。先剥残渣再剥 agent
  // tag（与 C 同序 —— 登记的是解析器原始字节）。剥离只发生在这里 —— 检测输入
  // （attemptVisibleText / cleanedText）从未被碰过。
  const finalRecoveredText = suppressedFinalAttempt
    ? bankedRecoveredText
    : bankedRecoveredText + stripRecoveredResidue(recoveredBuffer, parser ? parser.getResidueSpans() : []);
  if (!hasToolProtocolError && finalRecoveredText) {
    const residueFree = stripAgentTags(finalRecoveredText);
    if (residueFree.trim()) emitTextDelta(residueFree, { countsAsVisible: false });
  }
  if (!hasToolProtocolError && recoveredResidueStripped) {
    // Ask-first 决议：静默剥离，只在日志留痕，不注入任何替代文本。
    logger.warn('Anthropic Agent 交付前按登记位置剥离协议残渣（recoveredBuffer），零协议字节上线', 'ANTHROPIC');
  }
  if (!hasToolProtocolError && finalToolErrors.length > 0) {
    // logger 上只有 warn，没有 warning —— 旧的 logger.warning?.() 是静默空操作。
    logger.warn(
      `Anthropic Agent 工具协议出错但已产出内容，按正常回答返回 (${describeToolErrors(finalToolErrors)})`,
      'ANTHROPIC'
    );
  }

  if (hasToolProtocolError) {
    // 这个细节以前存在于 getErrors() 里却被丢掉，于是三种截然不同的原因
    // （非法 JSON / 未知工具名 / 被截断）挤进同一句不透明的报错，而 unknown_tool
    // 连一行日志都不留。诊断只能靠读源码。
    const detail = finalToolErrors.length
      ? describeToolErrors(finalToolErrors)
      : 'tool_choice=required 未触发任何工具调用';
    logger.warn(
      `Anthropic Agent 工具协议失败，${attemptsMade}/${maxAttempts} 次尝试后放弃 (${detail})`,
      'ANTHROPIC'
    );
    closeThinkingBlockIfOpen();
    closeTextBlockIfOpen();
    writeAnthropicError(
      res,
      attemptsMade > 1
        ? `上游连续 ${attemptsMade} 次返回了残缺、非法或不存在的工具调用 (${detail})`
        : `上游返回了残缺、非法或不存在的工具调用 (${detail})`,
      'invalid_tool_call_error'
    );
    return;
  }

  if (!visibleText.trim() && !hasEmittedToolCalls &&
      !['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason)) {
    closeThinkingBlockIfOpen();
    closeTextBlockIfOpen();
    writeAnthropicError(res, '上游重试后仍未返回正文或工具调用', 'api_error');
    return;
  }

  closeThinkingBlockIfOpen();
  closeTextBlockIfOpen();

  const stopReason = mapAnthropicStopReason(
    upstreamFinishReason,
    hasEmittedToolCalls,
    upstreamCompleted
  );
  if (!stopReason) {
    const detail = upstreamEventCount === 0 ? '上游未返回任何 SSE 事件' : '上游流在结束标记前断开';
    writeAnthropicError(res, detail, 'api_error');
    return;
  }

  // 只对上游没报的字段补本地估算（早停的回合收不到尾部 usage 帧）
  const usage = reportUsage(upstreamUsage, () => createUsageObject(requestBody?.messages || '', completionContent), 'ANTHROPIC');
  const promptTokens = usage.prompt_tokens;
  const completionTokens = usage.completion_tokens;

  // Daily stats 累计——一次性归属主账户（见模块顶部 attributeChatUsage 注释）
  attributeChatUsage(ctx.currentAccount, promptTokens, completionTokens);

  writeAnthropicEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: {
      input_tokens: promptTokens,
      output_tokens: completionTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0
    }
  });
  writeAnthropicEvent(res, 'message_stop', { type: 'message_stop' });
  res.end();
  if (noticeFailover) {
    logger.info(`Anthropic 流式日限额静默重试成功 (${DAILY_LIMIT_RETRY_LOG}_ok)：另一账户答复了本轮，客户端未见限额通知`, 'ANTHROPIC');
  }
  // The stream was delivered to its end. It is what the whole retry goes by to tell its second
  // request's answer from a failure this answered on the way (utils/whole-answer-retry.js).
  return true;
};

/**
 * 处理非流式 Anthropic 响应
 * @param {object} res - Express 响应
 * @param {Object} ctx - 处理上下文
 * @param {object} upstream - 上游 axios 响应
 * @returns {Promise<boolean>} 答案已交付给客户端时为 true；处理器自己回答了失败时非 true
 *   （utils/whole-answer-retry.js 以此区分「交付」与「答了失败」）
 */
const handleAnthropicNonStream = async (res, ctx, upstream) => {
  const {
    message_id, model, hasTools, toolChoice, requestBody, allowedToolNames = [],
    toolSchemas = null, sendRequest = sendChatRequest, historyToolCalls = [],
    upstreamOptions = {}, client = null
  } = ctx;

  let thinkingContent = '';
  // 本轮 attempt 的原始思考文本。thinkingContent 跨轮累计、原样进响应的 thinking
  // 块（既有语义不动）；回合**判定**（晋升 / thought_tool_call 证据）只看这一轮 ——
  // 与流式分支同一条纪律，上一轮的泄漏已经重试过了。
  let attemptThinkingContent = '';
  let answerContent = '';
  let upstreamUsage = null; // 上游逐帧累计的 usage（DashScope 命名已归一化；null = 还没报）
  let webSearchInfo = null;
  let upstreamFinishReason = null;
  let upstreamCompleted;
  let upstreamEventCount;
  let nativeToolAccumulator = hasTools
    ? createNativeToolCallAccumulator({ allowedToolNames, toolSchemas })
    : null;
  // clientToolNames：与流式分支同一条规则 —— 平台内部工具的丢弃帧不算拦截证据。
  const normalizeDelta = createUpstreamDeltaNormalizer({ clientToolNames: allowedToolNames });
  const acceptUpstreamFrame = createUpstreamResponseFilter();
  const isClientToolName = createClientToolNamePredicate(allowedToolNames);
  // 本轮关闭即晋升的原生调用：非流式没有线可写，先攒着，回合定案时与文本解析器的调用
  // 过同一本登记簿去重。think phase 的原生帧只留排放证据；早停谓词；phase 留档。按轮复位。
  let promotedNativeCalls = [];
  let nativeThinkEvidence = false;
  let stopRequested = false;
  const nativePhases = new Map();
  const drainPromotedNativeCalls = () => {
    for (const call of nativeToolAccumulator.takeCompleted()) {
      logger.warn(
        `Anthropic 非流式 Agent 原生工具调用晋升为 tool_use：${call.function.name}（phase ${nativePhases.get(call.function.name) || 'answer'}，无 function_id）`,
        'ANTHROPIC'
      );
      promotedNativeCalls.push(call);
    }
  };
  // 文本通道失控守卫 —— 流式分支的孪生（规则见 createTextChannelRunawayGuard）。非流式
  // 没有线可写，回合定案前用一个边收边解析的解析器只做**检测**；截断的轮子以它已放行
  // 的正文与调用为本轮结果（answerContent 在截断点结束：触发的那一 push 不累计），不再对
  // 截断的原文整段重解析 —— 跨 push 的半截调用会被判成 truncated_tool_call、触发器按
  // 正文泄漏、到 cap 的那个调用丢失，与流式分支交付的内容对不上。按轮复位。
  // 沿袭的不对称（刻意不动）：原生晋升之后 `promotedNativeCalls.length > 0` 在守卫之前
  // 就 return，此后的 delta 守卫看不见；流式分支则继续喂解析器。
  const maxToolCalls = resolveTextToolCallCap();
  let textParser = null;
  let textTagStripper = null;
  let textRunaway = null;
  // 已放行的**原始** textDelta（未剥 agent 标签）：解析器 text 通道的登记落点就是它的
  // 累计长度，交付层按位置剥残渣要同一坐标系；标签在交付点才剥（与未截断轮同序）。
  let streamedRawText = '';
  let streamedCalls = [];
  // 搜索表前缀（回合定案时才知道）：拼在原文之前，登记落点整体后移。
  let streamedPrefix = '';
  const startTextRound = () => {
    textParser = hasTools ? createToolCallStreamParser({ allowedToolNames, toolSchemas }) : null;
    textTagStripper = createAgentTagStripper();
    textRunaway = textParser
      ? createTextChannelRunawayGuard({ parser: textParser, maxToolCalls, label: 'Anthropic 非流式 Agent', tag: 'ANTHROPIC' })
      : null;
    streamedRawText = '';
    streamedCalls = [];
    streamedPrefix = '';
  };
  startTextRound();
  const collectTextCall = (call) => {
    streamedCalls.push(call);
    return true;
  };
  const cutTextChannelTurn = (rule) => {
    stopRequested = true;
    textRunaway.cut(rule);
  };
  /**
   * 截断轮的结算：流式解析器已放行的原文与调用（形状同 parseToolCallsFromText）。只有
   * text 通道的登记落在 streamedRawText 的坐标系里（recovered 通道非流式从不交付），
   * 交付层照旧按位置剥残渣、再剥 agent 标签 —— 截断轮与未截断轮走同一条交付路径。
   */
  const settledStreamedRound = () => ({
    cleanedText: streamedPrefix + streamedRawText,
    toolCalls: streamedCalls,
    errors: textParser.getErrors(),
    residueSpans: textParser.getResidueSpans()
      .filter(span => span.channel === 'text')
      .map(span => ({ ...span, at: span.at + streamedPrefix.length }))
  });

  /**
   * 处理一个上游 delta JSON
   * @param {Object} json - 上游 SSE delta
   */
  const onUpstreamDelta = async (json) => {
    // 丢弃其余候选回答的帧：上游多路并发会让内容重复
    if (!acceptUpstreamFrame(json)) return;
    // Qwen 的 usage 用 DashScope 命名（input_tokens/output_tokens），每个 typing 帧带累计值
    upstreamUsage = mergeUpstreamUsage(upstreamUsage, json.usage);
    if (!json.choices || json.choices.length === 0) return;
    const choice = json.choices[0];
    const reportedFinishReason = choice.finish_reason ?? choice.delta?.finish_reason;
    if (reportedFinishReason !== undefined && reportedFinishReason !== null) {
      upstreamFinishReason = reportedFinishReason;
    }
    const delta = choice.delta || {};
    const rawPhase = delta.phase;
    if (nativeToolAccumulator) {
      feedNativeFrame(nativeToolAccumulator, delta, reportedFinishReason, {
        isClientToolName,
        onThinkEvidence: () => { nativeThinkEvidence = true; },
        drain: drainPromotedNativeCalls,
        phases: nativePhases
      });
    }
    if (delta && delta.name === 'web_search') {
      webSearchInfo = delta.extra?.web_search_info;
    }
    const normalized = normalizeDelta(delta);
    if (!normalized) return;
    if (nativeToolAccumulator && isProseResume(delta, normalized, rawPhase)) {
      // 与流式分支同一条：正文恢复关闭打开中的调用。
      if (nativeToolAccumulator.closeOpen('boundary')) drainPromotedNativeCalls();
    }
    // 与流式分支同一条：批次已齐后第一帧内容（思考或正文）即叙述开头，提前终止上游。
    if (nativeToolAccumulator && delta.role !== 'function' && normalized.content &&
        nativeBatchComplete(nativeToolAccumulator)) {
      stopRequested = true;
      logger.warn('Anthropic 非流式 Agent 原生工具批次已晋升，提前终止上游（用量按本地估算）', 'ANTHROPIC');
      return;
    }
    // 晋升之后的叙述（"工具不可用"）不进交付文本 —— 流式分支 tool_use 后抑制的孪生。
    if (promotedNativeCalls.length > 0) return;
    delta.phase = normalized.phase;
    const content = normalized.content;
    if (delta.phase === 'think') {
      // 与流式分支同一条：文本通道调用之后的思考是失控的开头，截断，这一帧不累计。
      const thinkRule = textRunaway?.inspectThink(content);
      if (thinkRule) {
        cutTextChannelTurn(thinkRule);
        return;
      }
      // 与流式分支同一条：武装之后纯空白的思考不累计。
      if (textRunaway?.armed()) return;
      thinkingContent += content;
      attemptThinkingContent += content;
    } else if (delta.phase === 'answer') {
      if (textParser) {
        const parsed = textParser.push(content);
        const text = textTagStripper.push(parsed.textDelta);
        // 规则 (b)/(c)：触发时这一 push 的正文不进结果；同一 push 里已登记完成的调用仍收下。
        const pushRule = textRunaway.inspectPush(parsed, text);
        if (pushRule) cutTextChannelTurn(pushRule);
        else streamedRawText += parsed.textDelta;
        // 规则 (a)/(d)：到 cap 的那个照常收下，之后立刻停手。
        for (const call of parsed.completedCalls) {
          const callRule = textRunaway.inspectCall(call, collectTextCall);
          if (!callRule) continue;
          cutTextChannelTurn(callRule);
          if (callRule === 'cap') break;
        }
        textRunaway.endPush();
        // 截断：触发的那一 push 不累计 —— answerContent 在截断点结束。
        if (textRunaway.cutRule()) return;
      }
      answerContent += content;
    }
  };

  const initialStreamResult = await consumeUpstream(upstream, onUpstreamDelta, {
    shouldStop: () => stopRequested, client
  });
  upstreamCompleted = initialStreamResult.completed;
  upstreamEventCount = initialStreamResult.eventCount;

  if (!upstreamCompleted && !upstreamFinishReason) {
    const detail = upstreamEventCount === 0 ? '上游未返回任何 SSE 事件' : '上游流在结束标记前断开';
    return res.status(502).json({
      type: 'error',
      error: { type: 'api_error', message: detail }
    });
  }

  // Since Qwen2API-0mj (2026-11-30): an answer that is qwen's daily-limit notice is the limit, not an
  // answer — the pair "account + model" is put out of rotation, and the catch of the handler answers 429.
  assertAnswerIsNotDailyLimitNotice(
    answerContent, attemptThinkingContent, ctx.currentAccount, upstreamModelOf(requestBody)
  );

  if (webSearchInfo) {
    const config = require('../config/index.js');
    try {
      const searchTable = await accountManager.generateMarkdownTable(webSearchInfo, config.searchInfoMode);
      if (thinkingContent) {
        thinkingContent = searchTable + '\n\n' + thinkingContent;
      } else {
        answerContent = searchTable + '\n\n' + answerContent;
        streamedPrefix = searchTable + '\n\n';
      }
    } catch (_) {}
  }

  // 文本通道截断的轮子以流式解析器的结果定案；其余照今天整段重解析。
  let parsedTools = textRunaway?.cutRule()
    ? settledStreamedRound()
    : (hasTools
      ? parseToolCallsFromText(answerContent, { allowedToolNames, toolSchemas })
      : { cleanedText: answerContent, toolCalls: [], errors: [], residueSpans: [] });
  let cleanedText = stripAgentTags(parsedTools.cleanedText);
  // 回合结束：打开中的原生调用按 round_end 关闭并排出，再 finalize() 单发结算 OpenAI
  // 形状的 tool_calls（原生的已排空，不会出来第二次）。
  const settleNativeCalls = () => {
    if (!nativeToolAccumulator) return [];
    nativeToolAccumulator.closeOpen('round_end');
    drainPromotedNativeCalls();
    return [...promotedNativeCalls, ...nativeToolAccumulator.finalize()];
  };
  // 跨通道去重登记簿替代原来的 concat：同名同参数只留先到的（原生在前 —— 它先关闭）。
  const mergeToolCalls = (native, parsed) => {
    // Misma semilla que la rama de streaming: informa, no suprime.
    const admit = createToolCallLedger({ seed: historyToolCalls });
    return [...native, ...parsed]
      .filter(call => {
        if (admit(call)) return true;
        logger.warn(
          `Anthropic 非流式 Agent 本轮重复的工具调用（${call.function.name}，跨通道同名同参数），丢弃后到的副本`,
          'ANTHROPIC'
        );
        return false;
      })
      .map((call, index) => ({ ...call, index }));
  };
  let nativeToolCalls = settleNativeCalls();
  let toolCalls = mergeToolCalls(nativeToolCalls, parsedTools.toolCalls);
  // 文本来源与原生来源分开记：终止性 finish 下只有文本来源的错误还点火 tool_error。
  let textToolErrors = parsedTools.errors;
  let toolErrors = [
    ...textToolErrors,
    ...(nativeToolAccumulator?.getErrors() || [])
  ];
  // 本轮 parser 的**原始** cleanedText 与登记 span（位置坐标系 = 原始文本）。
  // 检测（la puerta, vía el snapshot / settleThinkPhase）继续吃 tag-stripped 的
  // cleanedText，逐字节不变；剥残渣只在交付点、在原始文本上按位置进行，然后
  // 才剥 agent tag（与 B 同序 —— review loop 1，条目 6）。
  let roundRawCleanedText = parsedTools.cleanedText;
  let roundResidueSpans = parsedTools.residueSpans || [];

  // 非流式没有"已经写到线上"的问题：什么都还没发出去，所以每一轮都可以重试。
  const terminalFinish = () =>
    ['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason);

  // think phase 的回合定案（与流式分支同一套守卫，注释见彼处：A 的守卫
  // —— openai-agent-runtime.js:232-243 —— 外加两条这里更严的本地守卫：非空白名单
  // fail closed、正文侧零工具错误；终止性 finish 既不晋升也不重试）。守卫不满足
  // 但确有调用/残骸时留下 thought_tool_call 的排放证据。每次正文重新结算后都要
  // 重新定案。
  let attemptThinkEvidence = false;
  const settleThinkPhase = () => {
    attemptThinkEvidence = false;
    if (!hasTools || toolCalls.length > 0) return;
    // 刻意不传 toolSchemas：think 通道里抢救永远不点火（与 B 同一条纪律）。
    const thinkParsed = parseToolCallsFromText(attemptThinkingContent, { allowedToolNames });
    const promotable = allowedToolNames.length > 0 &&
      thinkParsed.toolCalls.length > 0 &&
      thinkParsed.errors.length === 0 &&
      !thinkParsed.cleanedText.trim() &&
      !cleanedText.trim() &&
      toolErrors.length === 0 &&
      !terminalFinish();
    if (promotable) {
      // 晋升时，交付的 thinking 不再携带原始协议负载 —— 与 A 剥离 reasoning 同义
      // （openai-agent-runtime.js:262 晋升后返回 cleanedText）。与流式分支不同，
      // 这里什么都还没发给客户端，遏制是免费的：把本轮 think 段（thinkingContent
      // 的尾巴）换成解析后的 cleanedText；searchTable 前缀与既往轮次的思考不动。
      // 非晋升路径（含重试后的恢复轮）保持原样交付。
      if (attemptThinkingContent && thinkingContent.endsWith(attemptThinkingContent)) {
        thinkingContent = thinkingContent.slice(0, thinkingContent.length - attemptThinkingContent.length) +
          thinkParsed.cleanedText;
      }
      toolCalls = thinkParsed.toolCalls.map((call, index) => ({ ...call, index }));
      return;
    }
    // think phase 里的原生 function_call 帧（无 function_id）同样是排放证据。
    attemptThinkEvidence = nativeThinkEvidence || thinkParsed.toolCalls.length > 0 || thinkParsed.errors.length > 0;
  };
  settleThinkPhase();

  // Punto de liquidación del turno: un snapshot por intento, una llamada a la puerta — la
  // misma decisión que toma el loop streaming (ticket 06). Acá ya no vive ninguna regla: el
  // vocabulario de razones, la precedencia y el texto del hint son de
  // utils/agent-turn-gate.js, y ANTHROPIC_GATE_POLICY es la política de las dos superficies.
  //
  // `callsDelivered` es false: nada salió al cliente todavía y todo intento es retractable —
  // ese campo es exactamente lo que hace que este loop y el streaming sean la misma decisión.
  // `visibleText` es el de **este** intento (cleanedText se resuelve por ronda, tag-stripped);
  // de ahí salen también las dos detecciones que el loop hacía a mano — residuo huérfano de
  // protocolo y prosa que narra una acción sin ejecutarla.
  //
  // Los dos canales de error viajan separados: `textToolErrors` es el subconjunto del parser
  // de texto (con finish terminal la puerta decide sólo con él, como decidía este loop — el
  // snapshot truncado del acumulador nativo no veta) y `toolErrors` es la unión con los del
  // acumulador nativo. Un error de herramienta sigue siendo corregible en vez de 502: el hint
  // `tool_error` pone los nombres permitidos delante del modelo.
  let gateSnapshot = null;
  let decision = null;
  const settleTurn = () => {
    gateSnapshot = {
      finishReason: upstreamFinishReason,
      visibleText: cleanedText,
      controlKind: null,
      toolCalls,
      toolErrors,
      textToolErrors,
      nativeToolCalls,
      interceptedToolNames: normalizeDelta.interceptedToolNames,
      thinkEvidence: attemptThinkEvidence,
      callsDelivered: false,
      textChannelCut: !!textRunaway?.cutRule(),
      orphanResidue: containsOrphanProtocolResidue(cleanedText),
      hasTools,
      requiresToolCall: requiresToolCall(toolChoice)
    };
    decision = gate(gateSnapshot, ANTHROPIC_GATE_POLICY);
  };
  settleTurn();

  const config = require('../config/index.js');
  const maxAttempts = resolveAttemptBudget(null, config.agentTurnMaxAttempts);
  let attemptsMade = 1;
  let streamBrokeOnRetry = false;
  let protocolRecoveryRetried = false;
  // finding 2：拦截重试会用重试轮的解析结果整体替换 cleanedText。若重试轮空手
  // 而归，绝不能拿 502 换掉已经拿到的叙述 —— 留底，收尾时兜底交付（同流式分支
  // "迟到的叙述胜过死掉的会话"的精神）。留底形态：{ stripped, raw, spans }。
  let narrationFallback = null;

  while (attemptsMade < maxAttempts && decision.verdict === 'retry') {
    const retryReason = decision.reason;

    // 与流式分支同一条纪律：协议恢复重试（intercepted / malformed_protocol /
    // thought_tool_call 共享同一个名额）整个请求只允许一次。第二次说明提示没被
    // 采纳，把叙述散文按正常回答交付，别再烧尝试次数。放弃时留日志：生产环境
    // 要能区分"提示被采纳、回合恢复"和"第二次、原样交付"。La regla vive en la
    // puerta y es la misma constante en los dos loops (ticket 06).
    const isProtocolRecovery = PROTOCOL_RECOVERY_REASONS.has(retryReason);
    if (isProtocolRecovery) {
      if (protocolRecoveryRetried) {
        const giveUpDrops = normalizeDelta.interceptedToolNames.length > 0
          ? ` (dropped: ${normalizeDelta.interceptedToolNames.join(', ')})`
          : '';
        logger.warn(
          `Anthropic 非流式 Agent 协议恢复重试已用完，第二次 ${retryReason} 按原样交付${giveUpDrops}`,
          'ANTHROPIC'
        );
        break;
      }
      protocolRecoveryRetried = true;
    }

    // 有丢弃帧时任何拒绝理由都带上名字：required/tool_error 优先级更高时拦截会
    // 被盖住，这行日志是生产环境验证拦截确实发生的抓手。
    const rejectionDetail = normalizeDelta.interceptedToolNames.length > 0
      ? `${retryReason}; dropped: ${normalizeDelta.interceptedToolNames.join(', ')}`
      : retryReason;
    logger.warn(
      `Anthropic 非流式 Agent attempt ${attemptsMade}/${maxAttempts} 被拒绝 (${rejectionDetail})`,
      'ANTHROPIC'
    );

    // El hint sale del snapshot ya armado — el mismo que la puerta acaba de juzgar, no un
    // estado posterior. `retryHintFor` es también quien agrega los dos apéndices que antes se
    // pegaban a mano acá: required/missing_tool no esconden la interceptación (el hint lleva
    // el hecho "la llamada no llegó"), y required/tool_error no esconden la evidencia de think
    // (el hint lleva el hecho "quedó escrita en la razón oculta").
    const hint = retryHintFor(retryReason, gateSnapshot, { toolChoice, allowedToolNames });

    // finding 2 的教义对 thought_tool_call 同样成立：14:08 形态（think 泄漏 + 成功
    // 叙述）的重试若空手而归，绝不能拿 502 换掉已经拿到的叙述。malformed_protocol
    // 刻意不在此列：它的 cleanedText 就是泄漏的协议残渣本身（负载 + 孤儿闭标记），
    // 兜底交付它等于把这套防御要挡的裸协议原样递给客户端。
    if ((retryReason === 'intercepted' || retryReason === 'thought_tool_call') && cleanedText.trim()) {
      // 叙述连同它那一轮的原始文本与登记 span 一起留底：兜底交付时残渣剥离要用
      // 同一坐标系（review loop 1，条目 9 —— 兜底轮零错误也可能携带残渣）。
      narrationFallback = { stripped: cleanedText, raw: roundRawCleanedText, spans: roundResidueSpans };
    }

    let retryResp;
    try {
      retryResp = await sendRequest(
        appendRetryHint(requestBody, hint, { header: ANTHROPIC_RETRY_HINT_HEADER }),
        upstreamOptions
      );
    } catch (e) {
      // The client went away and its request was ended for it: nothing failed (Qwen2API-4l1).
      if (isClientGone(e)) throw e;
      logger.error('Anthropic 非流式重试失败', 'ANTHROPIC', '', e);
      if (e.publicMessage) throw e;
      break;
    }
    if (!retryResp?.status || !retryResp.response) break;

    attemptsMade += 1;
    const before = answerContent;
    // 每轮全新的累加器，否则上一轮的错误会一直跟着走。原生晋升的按轮状态一并复位。
    nativeToolAccumulator = createNativeToolCallAccumulator({ allowedToolNames, toolSchemas });
    promotedNativeCalls = [];
    nativeThinkEvidence = false;
    stopRequested = false;
    nativePhases.clear();
    // 文本通道守卫、检测解析器与已放行的正文/调用同样按轮全新。
    startTextRound();
    // normalizeDelta 在本分支是跨 attempt 共享的 —— 这本身是个已知缺陷（流式分支
    // 每轮新建；统一两个循环的计划在 lohari 仓库
    // _bmad-output/implementation-artifacts/spec-qwen2api-unify-agent-loop.md）。
    // 在那之前：拦截计数必须按轮**就地**归零（length = 0，不能重新赋值 ——
    // el normalizador empuja sobre ESE array y el snapshot lo lee de la misma
    // propiedad; reasignarla los desincroniza），否则上一轮的丢弃会把
    // 成功的重试再判成拦截，协议恢复名额被烧光后以 502 收场。
    normalizeDelta.interceptedToolNames.length = 0;
    // 判定输入按轮清零（thinkingContent 本身继续累计 —— 响应交付语义不动）。
    attemptThinkingContent = '';
    upstreamFinishReason = null;
    // usage 也按轮全新：报的是最后一轮上游给的，没给就估算，绝不继承上一轮的。
    upstreamUsage = null;
    const retryResult = await consumeUpstream(retryResp.response, onUpstreamDelta, {
      shouldStop: () => stopRequested, client
    });
    upstreamCompleted = retryResult.completed;
    if (!upstreamCompleted && !upstreamFinishReason) {
      streamBrokeOnRetry = true;
      break;
    }
    const retried = answerContent.slice(before.length);
    // Since Qwen2API-0mj (2026-11-30): a correcting round that ran into the daily-limit notice is the
    // limit, not a round — as the first one is, above.
    assertAnswerIsNotDailyLimitNotice(
      retried, attemptThinkingContent, retryResp.currentAccount || ctx.currentAccount, upstreamModelOf(requestBody)
    );
    const parsedRetry = textRunaway?.cutRule()
      ? settledStreamedRound()
      : parseToolCallsFromText(retried, { allowedToolNames, toolSchemas });
    nativeToolCalls = settleNativeCalls();
    toolCalls = mergeToolCalls(nativeToolCalls, parsedRetry.toolCalls);
    cleanedText = stripAgentTags(parsedRetry.cleanedText);
    textToolErrors = parsedRetry.errors;
    toolErrors = [...textToolErrors, ...nativeToolAccumulator.getErrors()];
    // 交付轮换人：原始文本与登记 span 一起换（丢了这行，上一轮的 span 配不上
    // 本轮文本，残渣原样上线 —— 有测试钉住）。
    roundRawCleanedText = parsedRetry.cleanedText;
    roundResidueSpans = parsedRetry.residueSpans || [];
    // 重试轮的 think phase 同样要定案：晋升或留证据，下一轮定案才看得见。
    settleThinkPhase();
    // La ronda del reintento también es un intento: se arma su snapshot y la puerta vuelve
    // a decidir (el `decision` que lee la condición del loop es este).
    settleTurn();
  }

  // 与流式分支对称的收尾观测：次数用尽而最后一轮仍被拒绝时留痕（协议恢复的
  // give-up 在循环内已有自己的日志，且只在 attemptsMade < maxAttempts 时触发，
  // 不会与这行重复）。措辞中立：接下来可能按原样交付、502 或兜底叙述，不预判。
  // La razón es la de la última liquidación — el mismo veredicto que dejó al loop sin
  // presupuesto, no uno recalculado sobre un estado que ya no cambió.
  if (!streamBrokeOnRetry && attemptsMade >= maxAttempts && decision.verdict === 'retry') {
    logger.warn(
      `Anthropic 非流式 Agent 尝试次数用尽（${attemptsMade}/${maxAttempts}），最后一轮仍被拒绝 (${decision.reason})`,
      'ANTHROPIC'
    );
  }

  if (streamBrokeOnRetry) {
    return res.status(502).json({
      type: 'error',
      error: { type: 'api_error', message: '工具调用重试流在结束标记前断开' }
    });
  }

  // finding 2：拦截重试之后的轮次两手空空时，交还拦截那一轮的叙述，而不是 502。
  // 客户端拿到"工具好像坏了"的叙述还能继续对话；拿到 502 这回合就死了。
  // 原始文本与登记 span 跟着叙述一起换 —— 交付剥离用同一坐标系。
  if (toolCalls.length === 0 && !cleanedText.trim() && narrationFallback) {
    cleanedText = narrationFallback.stripped;
    roundRawCleanedText = narrationFallback.raw;
    roundResidueSpans = narrationFallback.spans;
  }

  // salvage-3 layer 3：交付轮登记过残渣才动交付文本（review loop 1，条目 9：
  // 门挂在 residueSpans 上，不挂 toolErrors —— narrationFallback 轮零错误也可能
  // 携带残渣）。位置驱动：在**原始**文本上按登记落点剥，再剥 agent tag（与 B
  // 同序）。检测与重试判定（la puerta / containsOrphanProtocolResidue）
  // 早已在未剥离文本上跑完 —— 剥离只发生在交付点。剥离必须在下面的空判据
  // **之前**（review loop 2）：一整轮只有 debris 残渣（无信封负载配不平 ——
  // 有登记、零 toolErrors）时，剥后为空要走「无正文」的 502，绝不能交付
  // content: [] 的空消息（frozen matrix：never an empty-content message；
  // 复现脚本 repro-item9-corner.js 钉死过 200 + 空数组的老结局）。
  // Ask-first 决议：静默剥离、日志留痕，不注入任何替代文本。零残渣轮逐字节
  // 保持今天的交付。
  if (hasTools && roundResidueSpans.length > 0) {
    const residueFree = stripAgentTags(stripToolCallResidue(roundRawCleanedText, roundResidueSpans));
    if (residueFree !== cleanedText) {
      cleanedText = residueFree;
      logger.warn('Anthropic 非流式交付前按登记位置剥离协议残渣，零协议字节交付', 'ANTHROPIC');
    }
  }

  // 残渣纯度判据（review loop 2）：剥离已经跑完（上面的 layer-3 块），此处的
  // cleanedText 就是将要进 content blocks 的交付文本。整轮登记过残渣、剥后什么
  // 都不剩（bare 负载 debris、孤儿闭标记）→ 这轮和 tool_error 轮是同一类失败：
  // 502 invalid_tool_call_error，绝不交付 content: [] 的空消息，也绝不把裸协议
  // 当回答发出去（frozen matrix：never an empty-content message / raw protocol
  // never reaches a client）。剥后还有真实正文的轮子照常交付 —— 一句散文 + 一个
  // 迷路的闭标记绝不能升级成 502。
  const residueOnlyTurn = hasTools && roundResidueSpans.length > 0 && !cleanedText.trim();
  if (hasTools && toolCalls.length === 0 &&
      (toolErrors.length > 0 || requiresToolCall(toolChoice) || residueOnlyTurn)) {
    // 这个细节以前存在于 errors 里却被丢掉，于是三种截然不同的原因挤进同一句
    // 不透明的报错，而 unknown_tool 连一行日志都不留。
    const detail = toolErrors.length
      ? describeToolErrors(toolErrors)
      : (requiresToolCall(toolChoice)
        ? 'tool_choice=required 未触发任何工具调用'
        : '整轮内容只有协议残渣，剥离后为空');
    // logger 上只有 warn，没有 warning —— 旧的 logger.warning?.() 是静默空操作。
    logger.warn(
      `Anthropic 非流式工具协议失败，${attemptsMade}/${maxAttempts} 次尝试后放弃 (${detail})`,
      'ANTHROPIC'
    );
    return res.status(502).json({
      type: 'error',
      error: {
        type: 'invalid_tool_call_error',
        message: attemptsMade > 1
          ? `上游连续 ${attemptsMade} 次返回了残缺、非法或不存在的工具调用 (${detail})`
          : `上游返回了残缺、非法或不存在的工具调用 (${detail})`
      }
    });
  }

  if (toolCalls.length === 0 && !cleanedText.trim() &&
      !['length', 'max_tokens', 'content_filter', 'refusal'].includes(upstreamFinishReason)) {
    return res.status(502).json({
      type: 'error',
      error: { type: 'api_error', message: '上游重试后仍未返回正文或工具调用' }
    });
  }

  const stopReason = mapAnthropicStopReason(
    upstreamFinishReason,
    toolCalls.length > 0,
    upstreamCompleted
  );
  if (!stopReason) {
    return res.status(502).json({
      type: 'error',
      error: { type: 'api_error', message: '上游流在结束标记前断开' }
    });
  }

  // 只对上游没报的字段补本地估算。早停的回合收不到上游尾部的 usage 帧：
  // 原生调用的参数 JSON 也进本地估算，免得 ~0。
  const usage = reportUsage(upstreamUsage, () => {
    const nativeArgsText = nativeToolCalls.map(call => call.function.arguments || '').join('');
    return createUsageObject(requestBody?.messages || '', thinkingContent + answerContent + nativeArgsText);
  }, 'ANTHROPIC');
  const promptTokens = usage.prompt_tokens;
  const completionTokens = usage.completion_tokens;

  const contentBlocks = [];
  if (thinkingContent && thinkingContent.trim()) {
    contentBlocks.push({
      type: 'thinking',
      thinking: thinkingContent,
      signature: `qwen2api_${generateUUID().replace(/-/g, '')}`
    });
  }
  if (cleanedText && cleanedText.trim()) {
    contentBlocks.push({ type: 'text', text: cleanedText });
  }
  for (const call of toolCalls) {
    let input;
    try { input = JSON.parse(call.function.arguments || '{}'); } catch (_) { input = {}; }
    contentBlocks.push({
      type: 'tool_use',
      id: toAnthropicToolUseId(call.id),
      name: call.function.name,
      input
    });
  }

  // Daily stats 累计——一次性归属主账户（同 stream 分支注释）
  attributeChatUsage(ctx.currentAccount, promptTokens, completionTokens);

  const createdAt = new Date().toISOString();
  res.set({ 'Content-Type': 'application/json' });
  res.json({
    id: message_id,
    type: 'message',
    role: 'assistant',
    model,
    content: contentBlocks,
    stop_reason: stopReason,
    stop_sequence: null,
    created_at: createdAt,
    metadata: {},
    usage: {
      input_tokens: promptTokens,
      output_tokens: completionTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0
    }
  });
  // Since Qwen2API-jk9 (2026-11-27): the answer was delivered. It is what the whole retry goes by to tell
  // its second request's answer from a failure this answered on the way (utils/whole-answer-retry.js).
  return true;
};

/**
 * Anthropic /v1/messages 主入口
 * @param {object} req - Express 请求
 * @param {object} res - Express 响应
 */
const handleAnthropicMessages = async (req, res) => {
  // Fuera del try a proposito: el catch necesita saber QUE cuenta sirvio la peticion para
  // poder sacarla de la rotacion cuando el fallo es "sin cuota". Dentro del bloque no la ve.
  let currentAccount = null;
    // Since Qwen2API-0mj (2026-11-30): the upstream model of the request, for the quota mark the catch
    // below writes — "account + model". Known once the body is built; null before and for a request that names none.
    let quotaModel = null;
  // Tambien fuera: el catch decide si olvidar un prefijo de historial reutilizado.
  let upstreamResp = null;
  let contextPrefixKey = null;
  // Since Qwen2API-0mj (2026-11-30): the account the request is bound to, if any — the one its pictures were
  // uploaded from (Qwen2API-fjk); no other account can serve it, so the daily-limit notice is not asked again.
  let pinnedAccount = null;
  // Vigilado hasta el final de la respuesta: un cliente que se va se lleva su
  // upstream, por la senal de req y de su socket (utils/client-gone.js).
  const client = watchClient(req);
  // Since Qwen2API-jk9 (2026-11-27): a request without a stream whose first attempt dies before a byte of
  // its answer reached the client is made once more, whole (utils/whole-answer-retry.js). Since Qwen2API-6qx
  // (2026-11-29) a request with a stream gets the same retry while none of it has reached the client —
  // `spoken` says whether anything has. Its budget is counted from here — the handler's start, ahead of its
  // first chats/new — so it is made now.
  const wholeAnswer = createWholeAnswerRetry({
    client,
    streamed: !!req.body?.stream,
    spoken: req.body?.stream ? () => res.headersSent === true : null,
    pinned: () => pinnedAccount !== null
  });
  // Whether the attempt being answered warned the client of a context it had to cut
  // (utils/request.js#contextCompacted): the warning is set as the attempt is answered, and taken back
  // when a second request is made for the client — the attempt before it died with nothing answered.
  let compactedWarning = false;
  try {
    const compatibility = analyzeAnthropicCompatibility(req.body || {});
    const compatibilityHeaders = buildAnthropicCompatibilityHeaders(compatibility);
    if (Object.keys(compatibilityHeaders).length > 0) {
      res.set(compatibilityHeaders);
      logger.warn(
        `Anthropic compatibility notice: ${compatibility.summary}`,
        'ANTHROPIC'
      );
    }

    const built = await buildInternalRequest(req.body || {}, client);
    const { body, hasTools, historyToolCalls, toolChoice, allowedToolNames, toolSchemas, model } = built;
    quotaModel = upstreamModelOf(body);
    pinnedAccount = built.uploadAccount || null;
    contextPrefixKey = built.contextPrefixKey || null;

    // Sin tools el contexto puede compactarse si el adjunto falla; con tools NO: un agente
    // que ve una fraccion del historial repite lo hecho, asi que sale 529 reintentable.
    // Las MISMAS opciones viajan en los reenvios de correccion (ctx.upstreamOptions): con
    // la clave de sesion el reintento reutiliza el prefijo de historial ya subido en vez
    // de subir y parsear el historial entero otra vez (hasta 3 parses por turno HTTP).
    // `client`: a client that goes away ends the chat's creation and the attachment of a
    // context too, before the completions call — on every send of the request: the turns
    // of its agent and its retries take these same options (Qwen2API-4l1).
    const upstreamOptions = { allowContextCompaction: !hasTools, contextPrefixKey, client };
    // One request as the client made it: the first, and the whole retry after it — the same body and the
    // same options again (Qwen2API-jk9).
    // The request's pictures were uploaded from this account's page: its chat is made on
    // it too (Qwen2API-fjk). A request that uploaded nothing names no account here.
    // Since Qwen2API-27f the send takes the accounts whose session refused this request's chats/new so far, when
    // the whole retry switches from one of them: the request module passes them over (excludeEmails).
    let second = false;
    const send = (refusedSessions = []) => {
      // The second request is the whole retry. The attempt before it died with nothing answered, and
      // the warning it set for a context it had to cut is not the warning of whatever is answered next,
      // delivered or not. Taken back before the request is made, while the answer is still free: every
      // way the retry can end — a read, a refusal, a call that throws — then finds it gone.
      if (second && compactedWarning) {
        res.removeHeader('X-Qwen2API-Context-Compacted');
        compactedWarning = false;
      }
      second = true;
      return sendChatRequest(body, {
        ...upstreamOptions,
        ...(refusedSessions.length ? { excludeEmails: [...refusedSessions] } : {}),
        ...(built.uploadAccount ? { currentAccount: built.uploadAccount } : {})
      });
    };
    // What the catch outside needs to know of the request's answer — which account served it, and what it
    // reused —, kept for every attempt: of a refusal too, which returns before the handlers see it.
    const received = (answer) => {
      upstreamResp = answer;
      currentAccount = answer.currentAccount || null;
      return answer;
    };
    // The request refused outright — no chat, no answer —, for the client to be told of it.
    // El fallo dice por que fallo: cuota 429 `rate_limit_error`, sobrecarga 529
    // `overloaded_error`, transporte 503, sin clasificar 502 `api_error`. Nunca un
    // `api_error` 500 para todo: eso es indistinguible de "servidor roto".
    const refuse = (answer) => writeAnthropicHttpFailure(
      res,
      received(answer).failure || unclassifiedFailure(502),
      answer.message || 'Upstream did not produce a usable response'
    );
    // An answer the request got, streamed or read whole from its first byte.
    const deliver = (answer) => {
      received(answer);

      // Aviso al cliente cuando el contexto se recortó en silencio. El fallback por fallo
      // del adjunto deja pasar un 200 con una fracción del contexto original: sin esta
      // cabecera el cliente cree que el modelo lo vio todo. Convención existente:
      // anthropic.compatibility.js#X-Qwen2API-Anthropic-Warnings.
      if (answer.contextCompacted) {
        res.set('X-Qwen2API-Context-Compacted', String(answer.contextSerializedBytes || 0));
        compactedWarning = true;
      }

      const message_id = `msg_${generateUUID().replace(/-/g, '').slice(0, 24)}`;
      const ctx = {
        message_id,
        model,
        hasTools,
        historyToolCalls,
        toolChoice,
        allowedToolNames,
        toolSchemas,
        requestBody: body,
        currentAccount,
        // Since Qwen2API-0mj (2026-11-30): no other account can serve this request — the stream's switch for the
        // daily-limit notice is not made.
        accountPinned: pinnedAccount !== null,
        // Since Qwen2API-jy9 (2026-11-30): the request's retry, asked of every switch the stream makes for the
        // daily-limit notice — whether it has one left, under the ceiling and by the age of the request.
        wholeAnswerRetry: wholeAnswer,
        upstreamOptions,
        client
      };

      // Read whole, or streamed to its end (Qwen2API-6qx): true once the answer was delivered. Anything else
      // this resolves with is a failure the handler answered itself, which is no delivery.
      return (req.body?.stream
        ? handleAnthropicStream(res, ctx, answer.response)
        : handleAnthropicNonStream(res, ctx, answer.response)
      ).then(delivered => delivered === true);
    };

    // Since Qwen2API-jk9 (2026-11-27): the first attempt, and — when it dies in a way the whole retry is
    // for — the request made once more, answered by the same handler on the new answer. The request is over
    // when this returns: delivered, or answered with the failure of its second attempt, or gone with its
    // client. With a stream (Qwen2API-6qx) the retry takes only a first attempt that died before a byte of it
    // reached the client.
    await wholeAnswer.run({ send, refused: refuse, answer: deliver });
  } catch (error) {
    // The client went away and the upstream was closed for it: nothing failed,
    // and there is nobody to answer with an error.
    if (isClientGone(error)) return;
    logger.error('Anthropic Messages 处理错误', 'ANTHROPIC', '', error);
    // La cuota diaria agotada es 429 `rate_limit_error`, como la API nativa — no un 500
    // `api_error`. Gemelo: chat.js#writeOpenAIHttpError. La deteccion es unica
    // (utils/upstream-error.js#describeUpstreamFailure); aqui solo se traduce al cable.
    // 500 por defecto: lo que llega aqui son excepciones nuestras o challenges ya
    // clasificados, no un no-200 opaco del upstream (ese sale por la via de retorno).
    const failure = describeUpstreamFailure(error, 500);
    const errorType = anthropicErrorType(failure);
    // La otra mitad: sin esto el cliente deja de reintentar pero el servidor sigue
    // devolviendo la misma cuenta agotada al sorteo, y la quema en cada vuelta.
    // Si el failover a mitad de stream ya paso la cuenta a cooldown (recordFailedAccount)
    // y luego no hubo otra cuenta a la que saltar, el error que llega aqui es el mismo:
    // no se marca dos veces. Tras un failover la cuenta que fallo no es la del sorteo
    // inicial: el stream la deja en error.failedAccountEmail. Gemelo: chat.js.
    if (!error?.accountFailureRecorded) {
      noteRateLimitedAccount(
        error,
        error?.failedAccountEmail ? { email: error.failedAccountEmail } : currentAccount,
        quotaModel
      );
    }
    // Un prefijo de historial reutilizado pudo ser la causa (file_id que Qwen ya no
    // reconoce): se olvida y el reintento del cliente hornea uno nuevo. Un 529 por
    // ContextExternalizationError nunca llega aqui con contextPrefixReused. Un chat
    // challenge tampoco culpa al prefijo: Qwen rechazo antes de leerlo, y olvidarlo haria
    // que cada reintento del cliente volviera a subir y parsear el historial entero.
    // Since Qwen2API-0mj (2026-11-30): the daily-limit notice neither — qwen answered it without
    // reading the history (14 prompt tokens against 1306 of an answer, measured live).
    if (upstreamResp?.contextPrefixReused && error instanceof UpstreamResponseError &&
        !isWafChallengeError(error) && !(error instanceof DailyLimitNoticeError)) {
      invalidateContextPrefix(contextPrefixKey);
    }
    if (!res.headersSent) {
      // Mismo escritor que la via de retorno: una sola traduccion al cable Anthropic.
      writeAnthropicHttpFailure(res, failure, error.publicMessage || 'Service error');
    } else {
      // A media transmision el status ya no se puede cambiar: el `type` del evento es el
      // unico canal que le queda al cliente para distinguir cuota de averia.
      if (!res.writableEnded) {
        try {
          writeAnthropicError(res, error.publicMessage || '上游响应处理失败', errorType, failure.retryAfter);
        } catch (_) { /* ignore */ }
      }
    }
  } finally {
    // El socket sobrevive a la peticion en keep-alive: que se cierre despues no es
    // este cliente yendose.
    client.dispose();
  }
};

module.exports = {
  handleAnthropicMessages,
  analyzeAnthropicCompatibility,
  buildAnthropicCompatibilityHeaders,
  // 暴露内部辅助以便测试
  flattenAnthropicMessages,
  buildInternalRequest,
  normalizeAnthropicTools,
  normalizeAnthropicToolChoice,
  normalizeAnthropicSystem,
  mapAnthropicStopReason,
  consumeUpstream,
  runWithAnthropicPing,
  handleAnthropicStream,
  handleAnthropicNonStream,
  describeToolErrors
};
