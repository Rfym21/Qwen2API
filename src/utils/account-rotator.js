const { logger } = require('./logger')

/**
 * 账户轮询管理器
 * 负责账户的轮询选择和负载均衡
 */
// The key of a quota mark that covers the whole account: what a mark without a model is (Qwen2API-0mj).
const ALL_MODELS = '*'
// The reason of an account's mark for a session that sign-ins do not mend (Qwen2API-27f).
const SESSION_REFUSED = 'session_refused'
// How often, at the least, a marked account is taken again while its mark lasts (Qwen2API-27f): the mark's probe.
const SESSION_PROBE_EVERY_MS = 5 * 60 * 1000
// The clock of that mark, like parseClock in upload.js and setRecoveryClockForTests in v2-session-persistence.js:
// tests move it instead of sleeping through minutes. The rest of the rotator reads Date.now() as it always did.
let sessionClock = () => Date.now()

// A model name as the second-level key of a quota mark: trimmed and lower case, so that the mark a
// controller writes and the one a selection reads are the same entry whatever case the client used.
const quotaModelKey = (model) => {
  const name = typeof model === 'string' ? model.trim().toLowerCase() : ''
  return name || ALL_MODELS
}

class AccountRotator {
  constructor(isTokenValid = token => Boolean(token)) {
    this.isTokenValid = isTokenValid
    this.accounts = []
    this.currentIndex = 0
    this.lastUsedTimes = new Map() // 记录每个账户的最后使用时间
    this.failureCounts = new Map() // 记录每个账户的失败次数（仅传输层失败累积，触发 cooldown）
    this.lastErrorAt = new Map() // 最近一次错误的时间戳（用于 UI warn 指示，含 HTTP 4xx/5xx）
    this.lastErrorCode = new Map() // 最近一次错误码（HTTP status 或 transport err.code）
    this.cooldownStartedAt = new Map() // 进入 cooldown 的起始时间戳（failureCounts 达阈值时刻）
    // 日额度耗尽的账户 -> 解禁时间戳（见 recordQuotaExhausted）。Since Qwen2API-0mj (2026-11-30) the
    // second level is per MODEL: email -> (model -> timestamp), with the key ALL_MODELS for the whole
    // account. The limit is counted by qwen per model, so an account out of one still serves the others.
    this.quotaCooldownUntil = new Map()
    this.maxFailures = 3 // 最大失败次数
    this.cooldownPeriod = 5 * 60 * 1000 // 5分钟冷却期
    // 额度耗尽的默认静默期。上游给了 `data.num`（小时）时用那个，这是没给时的回退。
    // 1 小时是刻意保守：额度按天重置，所以更久也“正确”，但分类若误判（文本回退可能
    // 命中别的东西），一天的流放会白白扔掉一个好账户；1 小时足以掐断热循环，
    // 又能自己愈合。
    this.quotaCooldownPeriod = 60 * 60 * 1000
    // A session qwen.ai refuses whatever a password sign-in gets it -> when the account is taken in rotation
    // again (see recordSessionRefused). Since Qwen2API-27f (2026-12-01): one mark for the whole account, and
    // a probe of it: -> when the account is taken once more while the mark lasts.
    this.sessionCooldownUntil = new Map()
    this.sessionProbeAt = new Map()
    // How long an account stays out for a session its sign-ins do not mend. Long enough that a request does
    // not find it at once — on prod one account was a failed chats/new and a sign-in for every request of its
    // turn for thirteen hours —, short enough that what was mended by hand (a proxy, a verification qwen
    // asked for) is found by the request after it, within the half-hour.
    this.sessionCooldownPeriod = 30 * 60 * 1000
    // How often a marked account is tried again meanwhile. A refusal qwen.ai withdraws in a while — a
    // platform's, an address's: with every account refused, all of them would be out for the half-hour with
    // nothing to find qwen.ai well again (a reading review of 01.12.2026) — is found by the next probe and
    // not half an hour later; a dead account costs one request every five minutes, which the request's whole
    // retry answers from another account, and no password: a probe's recovery reloads the page and signs
    // in by no password (v2-session-persistence.js#renew).
    this.sessionProbeEveryMs = SESSION_PROBE_EVERY_MS
  }

  /**
   * 设置账户列表
   * @param {Array} accounts - 账户列表
   */
  setAccounts(accounts) {
    if (!Array.isArray(accounts)) {
      logger.error('账户列表必须是数组', 'ACCOUNT')
      throw new Error('账户列表必须是数组')
    }
    
    this.accounts = [...accounts]
    this.currentIndex = 0
    
    // 清理不存在账户的记录
    this._cleanupRecords()
  }

  /**
   * 获取下一个可用的账户对象
   * @param {string[]} excludedEmails - Accounts already attempted in this request
   * @param {string|null} [model] - The upstream model the request is for, as the request body names
   *   it (after model-map and parserModel): an account whose quota mark is for ANOTHER model still
   *   serves this one. Without a model, an account with a whole-account mark in force is passed over,
   *   as before; a per-model mark does not keep it from a caller that names no model (Qwen2API-0mj,
   *   _isAccountAvailable).
   * @returns {Object|null} 账户对象或 null
   */
  getNextAccount(excludedEmails = [], model = null) {
    if (this.accounts.length === 0) {
      logger.error('没有可用的账户', 'ACCOUNT')
      return null
    }

    const excluded = new Set(excludedEmails)
    const availableAccounts = this._getAvailableAccounts(model).filter(account => !excluded.has(account.email))
    if (availableAccounts.length === 0) {
      logger.warn('没有未排除且可用的账户，停止重试', 'ACCOUNT')
      return null
    }

    // 从可用账户中选择最少使用的
    const selectedAccount = this._selectLeastUsedAccount(availableAccounts)
    this._recordUsage(selectedAccount.email)
    // A marked account taken again is a probe of it (Qwen2API-27f): the next one is a probe interval on, whatever
    // this one finds — one request a time asks, not every request of the interval's start.
    if (this.sessionCooldownUntil.has(selectedAccount.email)) this.sessionProbeAt.set(selectedAccount.email, sessionClock() + this.sessionProbeEveryMs)

    return selectedAccount
  }

  /**
   * 获取下一个可用的账户令牌（向后兼容的便捷方法）
   * @returns {string|null} 账户令牌或null
   */
  getNextToken() {
    const account = this.getNextAccount()
    return account ? account.token : null
  }

  /**
   * 根据邮箱获取账户对象
   * @param {string} email - 邮箱地址
   * @returns {Object|null} 账户对象或 null
   */
  getAccountByEmail(email) {
    const account = this.accounts.find(acc => acc.email === email)
    if (!account) {
      logger.error(`未找到邮箱为 ${email} 的账户`, 'ACCOUNT')
      return null
    }

    if (!this._isAccountAvailable(account)) {
      logger.warn(`账户 ${email} 当前不可用`, 'ACCOUNT')
      return null
    }

    this._recordUsage(email)
    return account
  }

  /**
   * 获取指定邮箱的账户令牌（向后兼容的便捷方法）
   * @param {string} email - 邮箱地址
   * @returns {string|null} 账户令牌或null
   */
  getTokenByEmail(email) {
    const account = this.getAccountByEmail(email)
    return account ? account.token : null
  }

  /**
   * 记录账户传输层失败（影响 cooldown）
   * 仅在传输层错误（timeout/ECONNRESET 等）调用——HTTP 4xx/5xx 走 recordError
   * @param {string} email - 邮箱地址
   * @param {string|number} [code] - 错误码（err.code 或 HTTP status），用于 UI warn
   */
  recordFailure(email, code) {
    const currentFailures = this.failureCounts.get(email) || 0
    const nextFailures = currentFailures + 1
    this.failureCounts.set(email, nextFailures)

    // 同时填充 warn 指示状态（recordFailure 是 recordError 的超集）
    this.lastErrorAt.set(email, Date.now())
    if (code !== undefined && code !== null) {
      this.lastErrorCode.set(email, code)
    }

    // 达到阈值的瞬间标记 cooldown 起点（独立于 lastUsedTimes，CLI-only 失败也正确）
    if (nextFailures >= this.maxFailures && !this.cooldownStartedAt.has(email)) {
      this.cooldownStartedAt.set(email, Date.now())
      logger.warn(`账户 ${email} 失败次数达到上限，将进入冷却期`, 'ACCOUNT')
    }
  }

  /**
   * 记录账户错误（仅用于 UI warn 指示，不影响 cooldown）
   * HTTP 4xx/5xx 走这里——上游主动拒绝，账户本身有效，不应进入 cooldown
   * @param {string} email - 邮箱地址
   * @param {string|number} [code] - HTTP status 或错误码
   */
  recordError(email, code) {
    this.lastErrorAt.set(email, Date.now())
    if (code !== undefined && code !== null) {
      this.lastErrorCode.set(email, code)
    }
  }

  /**
   * 记录“日额度已耗尽”（RateLimited），把账户暂时移出轮询。
   *
   * 这是 recordError / recordFailure 之外的第三类，因为两者都不对：
   * - recordError（HTTP 4xx/5xx 走的那条）刻意不冷却——上游主动拒绝、账户本身有效。
   *   额度耗尽的账户**不是**有效的：在 Qwen 那边重置之前，它对每个请求都会再拒一次。
   * - recordFailure 是传输层故障的计数器，要攒够 maxFailures 才冷却；额度耗尽不需要
   *   证据积累，一次就是确定的。
   *
   * 不做这件事时的代价正是这次改动的理由：客户端看到 429 不再重试了，可服务端还在
   * 把同一个死账户发回轮询，每一轮再烧一次。
   * @param {string} email - 邮箱地址
   * @param {number|null} [retryAfterSeconds] - 上游给的真实等待（秒），没有则用默认静默期
   * @param {string|null} [model] - The upstream model the limit was hit for, as the request body names
   *   it. Since Qwen2API-0mj (2026-11-30) the mark is for the pair "account + model": the account's
   *   other models stay in rotation. Without a model the whole account is marked, as before.
   */
  recordQuotaExhausted(email, retryAfterSeconds = null, model = null) {
    if (!email) return
    const seconds = Number(retryAfterSeconds)
    const waitMs = Number.isFinite(seconds) && seconds > 0
      ? seconds * 1000
      : this.quotaCooldownPeriod
    const key = quotaModelKey(model)
    if (!this.quotaCooldownUntil.has(email)) this.quotaCooldownUntil.set(email, new Map())
    this.quotaCooldownUntil.get(email).set(key, Date.now() + waitMs)
    this.lastErrorAt.set(email, Date.now())
    this.lastErrorCode.set(email, 'RateLimited')
    logger.warn(
      key === ALL_MODELS
        ? `账户 ${email} 额度已耗尽，暂停轮询 ${Math.round(waitMs / 60000)} 分钟`
        : `账户 ${email} 模型 ${key} 额度已耗尽，该模型暂停轮询 ${Math.round(waitMs / 60000)} 分钟`,
      'ACCOUNT'
    )
  }

  /**
   * Put an account out of rotation because qwen.ai refuses its session whatever a sign-in gets it
   * (Qwen2API-27f, 2026-12-01): its chats/new was refused again right after a password sign-in, and
   * not for the first time in a row. Until the mark ends the account is taken by no request but the
   * mark's probe — once every sessionProbeEveryMs (getNextAccount, _isAccountAvailable) —, and no
   * recovery of its session spends a password meanwhile (v2-session-persistence.js#renew): on prod
   * such an account was, for every request of its turn, a refused chats/new, a sign-in, a second
   * refused chats/new and a 502. The mark ends by its time, and before it when qwen.ai accepts a
   * session of the account (clearSessionRefused); the count of refusals that set it is the session
   * recovery's, not the rotator's.
   * @param {string} email - 邮箱地址
   * @param {number} refusals - How many sign-ins in a row were refused their session: said on the line
   * @returns {number|null} when the mark ends, in ms; null without an account
   */
  recordSessionRefused(email, refusals) {
    if (!email) return null
    const ms = this.sessionCooldownPeriod
    const now = sessionClock()
    const until = now + ms
    this.sessionCooldownUntil.set(email, until)
    this.sessionProbeAt.set(email, now + this.sessionProbeEveryMs)
    this.lastErrorAt.set(email, now)
    this.lastErrorCode.set(email, SESSION_REFUSED)
    logger.warn(
      `账户 ${email} 会话连续 ${refusals} 次在完整登录后被拒 (${SESSION_REFUSED})，暂停轮询 ${Math.round(ms / 60000)} 分钟，` +
      `至 ${new Date(until).toISOString().slice(11, 16)} UTC`,
      'ACCOUNT'
    )
    return until
  }

  /**
   * The mark of a refused session while it is in force: when it ends, in ms — null when the account has
   * none. A mark whose time is up is dropped here, as a quota mark is in _quotaMarksInForce.
   * @param {string} email - 邮箱地址
   * @returns {number|null}
   */
  sessionRefusedUntil(email) {
    const until = this.sessionCooldownUntil.get(email)
    if (until === undefined) return null
    if (sessionClock() >= until) {
      this.sessionCooldownUntil.delete(email)
      this.sessionProbeAt.delete(email)
      return null
    }
    return until
  }

  /**
   * Whether the mark's probe is open: a marked account is taken again, and its session recovered — by a
   * reload, never by a sign-in —, once every sessionProbeEveryMs of the mark. The probe is armed as the
   * account is taken (getNextAccount) and as its session is recovered (noteSessionProbe). Of an account
   * without a mark: false.
   * @param {string} email - 邮箱地址
   * @returns {boolean}
   */
  sessionProbeOpen(email) {
    if (!this.sessionCooldownUntil.has(email)) return false
    const at = this.sessionProbeAt.get(email)
    return at === undefined || sessionClock() >= at
  }

  /** The mark's probe was made: the next one is a probe interval on (Qwen2API-27f). */
  noteSessionProbe(email) {
    if (!this.sessionCooldownUntil.has(email)) return
    this.sessionProbeAt.set(email, sessionClock() + this.sessionProbeEveryMs)
  }

  /**
   * qwen.ai accepted a session of the account: its mark of a refused session ends, before its time
   * (Qwen2API-27f) — and with it what the mark said of the account's last error, lest /accountStats
   * show the account `warn` for a refusal that is over.
   */
  clearSessionRefused(email) {
    this.sessionCooldownUntil.delete(email)
    this.sessionProbeAt.delete(email)
    if (this.lastErrorCode.get(email) === SESSION_REFUSED) {
      this.lastErrorAt.delete(email)
      this.lastErrorCode.delete(email)
    }
  }

  /**
   * The quota marks of an account that are in force now, as a Map model -> timestamp; null when it
   * has none. A mark whose time is up is dropped here — the only place a mark ends (see resetFailures).
   * @param {string} email - 邮箱地址
   * @returns {Map<string, number>|null}
   * @private
   */
  _quotaMarksInForce(email) {
    const marks = this.quotaCooldownUntil.get(email)
    if (!marks) return null
    const now = Date.now()
    for (const [key, until] of marks) {
      if (now >= until) marks.delete(key)
    }
    if (marks.size === 0) {
      this.quotaCooldownUntil.delete(email)
      return null
    }
    return marks
  }

  /**
   * 重置账户失败计数（清除 cooldown）
   * 注意：不清理 lastErrorAt/lastErrorCode——它们由 endpoint 的 15 分钟窗口管理
   *
   * 也**不**清理 quotaCooldownUntil：account.js:516 在每次令牌刷新成功后对所有账户
   * 调用本方法，而刷新是定时器驱动的。若在这里解禁，额度流放只能活到下一个 tick，
   * 烧账户的循环会自己回来。额度只由时间解除（_isAccountAvailable）。The mark of a session sign-ins do not
   * mend (sessionCooldownUntil) is not cleared here either, for the same reason: it ends by its time, or by
   * qwen.ai accepting a session of the account (clearSessionRefused, Qwen2API-27f).
   * @param {string} email - 邮箱地址
   */
  resetFailures(email) {
    this.failureCounts.delete(email)
    this.cooldownStartedAt.delete(email)
  }

  /**
   * 获取账户统计信息
   * Told without a model, so the careful ones (Qwen2API-0mj): an account with ANY quota mark in force is
   * `available: false` here, and counted so, while it still serves the requests of its other models.
   * `quotaCooldownEndsAt` is the latest end among the marks in force — null without one — and
   * `quotaCooldowns` lists those marks, each with the model it is for (ALL_MODELS for the account).
   * @returns {Object} 统计信息
   */
  getStats() {
    const total = this.accounts.length
    const available = this.accounts.filter(account => this._isAccountAvailable(account, null, true)).length
    const inCooldown = total - available
    
    const usageStats = {}
    this.accounts.forEach(account => {
      const email = account.email
      const cooldownStart = this.cooldownStartedAt.get(email)
      const quotaMarks = this._quotaMarksInForce(email)
      const quotaEnds = quotaMarks ? [...quotaMarks.values()] : []
      usageStats[email] = {
        failures: this.failureCounts.get(email) || 0,
        lastUsed: this.lastUsedTimes.get(email) || null,
        available: this._isAccountAvailable(account, null, true),
        lastErrorAt: this.lastErrorAt.get(email) || null,
        lastErrorCode: this.lastErrorCode.get(email) || null,
        cooldownEndsAt: cooldownStart ? cooldownStart + this.cooldownPeriod : null,
        quotaCooldownEndsAt: quotaEnds.length > 0 ? Math.max(...quotaEnds) : null,
        quotaCooldowns: quotaMarks
          ? [...quotaMarks].map(([model, until]) => ({ model, cooldownEndsAt: until }))
          : [],
        // Since Qwen2API-27f: when the mark of a refused session ends, null without one (sessionRefusedUntil).
        sessionCooldownEndsAt: this.sessionRefusedUntil(email)
      }
    })

    return {
      total,
      available,
      inCooldown,
      currentIndex: this.currentIndex,
      usageStats
    }
  }

  /**
   * 获取可用账户列表
   * @param {string|null} [model] - As getNextAccount takes it
   * @private
   */
  _getAvailableAccounts(model = null) {
    return this.accounts.filter(account => this._isAccountAvailable(account, model))
  }

  /**
   * 检查账户是否可用
   * @param {Object} account - 账户对象
   * @param {string|null} [model] - The upstream model the account is wanted for (Qwen2API-0mj): a mark
   *   for the whole account, or one for that model, keeps it out. Asked without a model, only the mark for
   *   the whole account does: a caller that names no model — the catalog of models, the image and video
   *   road — is served by an account that is out of a chat model's limit, as it was before the limit was
   *   counted per model. (Otherwise, once every account met the notice for the model most asked for, those
   *   callers would have had no account at all.) The five-minute cooldown for transport failures stays on
   *   the whole account.
   * @param {boolean} [anyMark] - The careful view of getStats: any mark in force keeps the account out
   * @returns {boolean} 是否可用
   * @private
   */
  _isAccountAvailable(account, model = null, anyMark = false) {
    if (!this.isTokenValid(account.token)) {
      return false
    }

    // A session qwen.ai refuses whatever a sign-in did keeps the whole account out (Qwen2API-27f): a request on
    // it was a refused chats/new and a password sign-in, every time. But for the mark's probe — the account is
    // taken again once every sessionProbeEveryMs, to find qwen.ai well again (sessionProbeOpen). The careful
    // view counts it out for the whole mark.
    if (this.sessionRefusedUntil(account.email) !== null && (anyMark || !this.sessionProbeOpen(account.email))) {
      return false
    }

    // 额度流放优先于一切：这个账户对上游来说今天已经没有配额，再选它就是白烧一轮。
    const quotaMarks = this._quotaMarksInForce(account.email)
    const wanted = quotaModelKey(model)
    if (quotaMarks && (anyMark || quotaMarks.has(ALL_MODELS) ||
        (wanted !== ALL_MODELS && quotaMarks.has(wanted)))) {
      return false
    }

    // 基于 cooldownStartedAt（显式标记）而非 lastUsedTimes——
    // 后者对 CLI-only 失败不更新，导致 cooldown 计算不准
    const cooldownStart = this.cooldownStartedAt.get(account.email)
    if (cooldownStart) {
      if (Date.now() - cooldownStart < this.cooldownPeriod) {
        return false // 仍在冷却期
      }
      // 冷却期结束，清理 cooldown 标记与失败计数（lastError* 不动，由 endpoint 管理 warn 窗口）
      this.cooldownStartedAt.delete(account.email)
      this.failureCounts.delete(account.email)
    }

    return true
  }

  /**
   * Since Qwen2API-0mj (2026-11-30): every account with a valid token is kept out for `model` by a quota
   * mark — for how long, at the least: the ms until the soonest of those marks ends. Null when some account
   * with a valid token is not kept out by a quota mark (whatever else may keep it out), and when there is no
   * such account at all: then a request that got no account did not get it for the quota's sake. An account out
   * for a session its sign-ins do not mend (Qwen2API-27f) is not the quota's doing, and is not asked of here:
   * with every other account out of the model, the request module still says so with the quota's wait.
   * @param {string|null} [model] - As getNextAccount takes it
   * @returns {number|null}
   */
  quotaWaitMs(model = null) {
    const wanted = quotaModelKey(model)
    let soonest = null
    for (const account of this.accounts) {
      if (!this.isTokenValid(account.token)) continue
      if (this.sessionRefusedUntil(account.email) !== null) continue
      const marks = this._quotaMarksInForce(account.email)
      if (!marks) return null
      const until = marks.has(ALL_MODELS) ? marks.get(ALL_MODELS) : (wanted !== ALL_MODELS ? marks.get(wanted) : undefined)
      if (until === undefined) return null
      soonest = soonest === null ? until : Math.min(soonest, until)
    }
    return soonest === null ? null : Math.max(0, soonest - Date.now())
  }

  /**
   * 选择最少使用的账户
   * @param {Array} accounts - 可用账户列表
   * @returns {Object} 选中的账户
   * @private
   */
  _selectLeastUsedAccount(accounts) {
    if (accounts.length === 1) {
      return accounts[0]
    }

    // 按最后使用时间排序，选择最久未使用的
    return accounts.reduce((least, current) => {
      const leastLastUsed = this.lastUsedTimes.get(least.email) || 0
      const currentLastUsed = this.lastUsedTimes.get(current.email) || 0
      
      return currentLastUsed < leastLastUsed ? current : least
    })
  }

  /**
   * 记录账户使用
   * @param {string} email - 邮箱地址
   * @private
   */
  _recordUsage(email) {
    this.lastUsedTimes.set(email, Date.now())
  }

  /**
   * 清理不存在账户的记录
   * @private
   */
  _cleanupRecords() {
    const currentEmails = new Set(this.accounts.map(acc => acc.email))

    const maps = [
      this.failureCounts,
      this.lastUsedTimes,
      this.lastErrorAt,
      this.lastErrorCode,
      this.cooldownStartedAt,
      this.quotaCooldownUntil,
      this.sessionCooldownUntil,
      this.sessionProbeAt
    ]
    for (const map of maps) {
      for (const email of map.keys()) {
        if (!currentEmails.has(email)) {
          map.delete(email)
        }
      }
    }
  }

  /**
   * 重置所有统计数据
   */
  reset() {
    this.currentIndex = 0
    this.lastUsedTimes.clear()
    this.failureCounts.clear()
    this.lastErrorAt.clear()
    this.lastErrorCode.clear()
    this.cooldownStartedAt.clear()
    this.quotaCooldownUntil.clear()
    this.sessionCooldownUntil.clear()
    this.sessionProbeAt.clear()
  }
}

// The key of a whole-account quota mark, for whoever reads `quotaCooldowns` (Qwen2API-0mj).
AccountRotator.ALL_MODELS = ALL_MODELS
// What the mark of a session sign-ins do not mend is called — on the line, in lastErrorCode, and in what
// /accountStats says of an account that is `cooldown` (Qwen2API-27f).
AccountRotator.SESSION_REFUSED = SESSION_REFUSED
// The clock of that mark for tests: moved instead of slept through (Qwen2API-27f); null puts the wall clock back.
AccountRotator.setSessionClockForTests = fn => { sessionClock = typeof fn === 'function' ? fn : () => Date.now() }

module.exports = AccountRotator
