const DEFAULT_CLI_QUOTA_LIMIT = 2000

/**
 * CLI 对该账户是否可用——与账户健康无关的独立维度
 * @param {Object} account - 账户对象
 * @returns {'disabled'|'unsupported'|'pending'|'available'}
 */
function getCliAvailability(account) {
  const reason = account.cli_unavailable_reason || null
  if (reason === 'unsupported') return 'unsupported'
  if (reason === 'disabled') return 'disabled'
  if (!account.cli_info) return 'pending'
  return 'available'
}

/**
 * 账户状态拆成两个互不遮挡的维度：
 * - status.kind —— 账户健康（面板角标）：cooldown > warn > token_expiring > active
 * - status.cooldownReason —— since Qwen2API-27f: of a `cooldown` account, what keeps it out — failures / quota / session_refused
 * - status.cli  —— CLI 可用性（卡片里的 CLI 行）：disabled / unsupported / pending / available
 *
 * 合成一个字段会互相遮挡：ENABLE_CLI=false 时每个账户都是 cli_disabled，
 * 冷却中或令牌将过期的账户与正常账户看起来完全一样。
 *
 * @param {Object} account - 账户对象
 * @param {Object} rotatorRecord - 轮询器里该账户的记录
 * @param {number} now - 当前时间戳
 */
function getAccountCliState(account, rotatorRecord = {}, now = Date.now()) {
  const WARN_WINDOW_MS = 15 * 60 * 1000
  const TOKEN_EXPIRING_MS = 6 * 60 * 60 * 1000

  // Un solo campo para el frontend, pero tres fuentes: el contador de fallos, el destierro
  // por cuota agotada (account-rotator#recordQuotaExhausted) y, desde Qwen2API-27f, la marca de
  // una sesión que los ingresos por contraseña no componen (account-rotator#recordSessionRefused).
  // Gana el que libere mas tarde —es el que de verdad manda cuando la cuenta vuelve al sorteo—.
  // Sin fundirlos, una cuenta desterrada por cuota se pintaba `active` mientras la rotacion la ignoraba.
  const failuresCooldownEndsAt = Number(rotatorRecord.cooldownEndsAt) || 0
  const quotaCooldownEndsAt = Number(rotatorRecord.quotaCooldownEndsAt) || 0
  const sessionCooldownEndsAt = Number(rotatorRecord.sessionCooldownEndsAt) || 0
  const cooldownEndsAt = Math.max(
    failuresCooldownEndsAt,
    quotaCooldownEndsAt,
    sessionCooldownEndsAt
  ) || null
  const lastErrorAt = rotatorRecord.lastErrorAt || null
  const lastErrorCode = rotatorRecord.lastErrorCode || null
  const cliUnavailableReason = account.cli_unavailable_reason || null
  const cli = getCliAvailability(account)
  // Since Qwen2API-0mj (2026-11-30): the quota marks in force (account-rotator.js#getStats), each with
  // the model it is for — '*' is the whole account. Told without a model, as `kind` is: an account
  // cooled for one model is `cooldown` here while its other models still serve.
  const quotaCooldowns = Array.isArray(rotatorRecord.quotaCooldowns) ? rotatorRecord.quotaCooldowns : []

  let kind = 'active'
  // Since Qwen2API-27f: what keeps the account out — the mark whose end `cooldownEndsAt` is: 'failures' (the
  // five-minute cooldown of transport failures), 'quota', or 'session_refused' (a session that sign-ins do not
  // mend). Of two ending at the same moment the session's is named, then the quota's. null while no mark is in force.
  let cooldownReason = null
  if (cooldownEndsAt && now < cooldownEndsAt) {
    kind = 'cooldown'
    cooldownReason = sessionCooldownEndsAt === cooldownEndsAt
      ? 'session_refused'
      : quotaCooldownEndsAt === cooldownEndsAt ? 'quota' : 'failures'
  } else if (lastErrorAt && (now - lastErrorAt) < WARN_WINDOW_MS) {
    kind = 'warn'
  } else if (account.expires && (account.expires * 1000 - now) < TOKEN_EXPIRING_MS) {
    kind = 'token_expiring'
  }

  return {
    stats: account.stats || { chat: { input: 0, output: 0 }, cli: { calls: 0, input: 0, output: 0 } },
    cliRequestNumber: account.cli_info?.request_number || 0,
    cliQuotaLimit: cli === 'available' ? DEFAULT_CLI_QUOTA_LIMIT : 0,
    status: {
      kind,
      cooldownReason,
      cli,
      cooldownEndsAt,
      lastErrorAt,
      lastErrorCode,
      cliUnavailableReason,
      quotaCooldowns
    }
  }
}

module.exports = {
  DEFAULT_CLI_QUOTA_LIMIT,
  getCliAvailability,
  getAccountCliState
}
