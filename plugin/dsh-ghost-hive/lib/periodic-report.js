// Ghost Hive optional periodic space reports (T52b / Q80).
//
// Nothing here runs by default: the user explicitly opts in per space through
// the native main session. An enabled space is checked on tick against its
// interval, and only when the deadline is due AND the space has NEW derived
// events since the last report cursor does ONE report run happen. The
// statistics and the optional model summary are produced by the exact same
// functions as the on-demand report (T52a) — same real-record evidence, same
// single-space isolation, same explicit local supervision model selection and
// the same degradation notice; a failure never switches models. Zero activity
// means zero report: the run is recorded as skipped-no-activity, no model is
// called and nothing is delivered. Disabling stops every proactive trigger
// immediately. Delivery reuses the #55/#59 manager-session rule and the
// host-native non-waking inject channel with the sealed-send pattern: the run
// is persisted as 'sending' BEFORE inject; after a restart the native session
// log is checked and an unverified run is never re-sent. The cursor advances
// as soon as a report is generated, so a failed delivery is never silently
// re-digested (no duplicate disturbance beats a missed digest, the same
// priority the proactive reminders already follow).
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { deriveIssueEvents } from './events.js'
import { authorizeReportCaller, buildSpaceReport, summarizeReport } from './report.js'
import { resolveManagerSession, nativeNoticeExists, attemptNoticeDelivery } from './reminders.js'

export const PERIODIC_LEDGER_VERSION = 1
export const PERIODIC_PREFIX = '[HIVE-PERIODIC-REPORT] '
export const PERIODIC_SOURCE_KIND = 'hive-periodic-report'
const DEFAULT_INTERVAL_MINUTES = 24 * 60
const MIN_INTERVAL_MINUTES = 1
const MAX_ATTEMPTS = 8
const MAX_RUNS = 50

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateLedger(document) {
  if (!document || document.version !== PERIODIC_LEDGER_VERSION
    || typeof document.spaces !== 'object' || document.spaces === null || Array.isArray(document.spaces)
    || !Array.isArray(document.runs)) {
    throw new Error('dsh-ghost-hive: unsupported periodic-reports ledger format')
  }
  return document
}

/** Default 每日；最少 1 分钟；非数字回默认。显式传入才生效，默认绝不启用。 */
export function normalizeIntervalMinutes(value) {
  if (value === null || value === undefined) return DEFAULT_INTERVAL_MINUTES
  const minutes = Math.floor(Number(value))
  if (!Number.isFinite(minutes)) return DEFAULT_INTERVAL_MINUTES
  return Math.max(MIN_INTERVAL_MINUTES, minutes)
}

/**
 * Open the optional periodic report service over the already-open stores. The
 * ledger lives in periodic-reports.json next to the other Hive stores and only
 * ever holds configuration, run cursors and notification outcomes — never a
 * second copy of task data. `nativeServices` resolves the host-native agents/
 * sessionController used for the non-waking inject channel; `llm` may be a
 * service object or a resolver function evaluated per run.
 */
export function createPeriodicReportService({
  stateDir, store, intakeStore, executionStore, workspaceRegistry = null,
  llm = null, selection = () => null, timeoutMs, logger = null,
  now = () => Date.now(), nativeServices = () => ({ agents: null, sessionController: null }),
} = {}) {
  if (!store || typeof store.listSpaces !== 'function') throw new Error('dsh-ghost-hive: periodic reports need the space store')
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new Error('dsh-ghost-hive: periodic reports need the intake store')
  if (!executionStore || typeof executionStore.list !== 'function') throw new Error('dsh-ghost-hive: periodic reports need the execution store')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, 'periodic-reports.json')
  let document
  if (fs.existsSync(filePath)) {
    document = validateLedger(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: PERIODIC_LEDGER_VERSION, spaces: {}, runs: [] }
    persist()
  }

  function persist() {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function resolveLlm() {
    return typeof llm === 'function' ? llm() : llm
  }

  // In-flight summary generations, abortable by configure() so a disable (or a
  // re-enable that replaces the config object) takes effect before the old run
  // registers or delivers anything.
  const generationControllers = new Map()

  /** The captured config entry must still BE the live entry and enabled: any await lets configure() replace it. */
  function stillCurrent(spaceId, config) {
    return document.spaces[spaceId] === config && config.enabled === true
  }

  /**
   * Explicitly enable or disable periodic reports for ONE space. The caller
   * authorization is the exact #69 report rule (space main session, bound
   * workspace member with matching cwd, or registered execution session;
   * subagents refused) — a guessed spaceId or an unauthorized session is
   * denied before anything is persisted. Enabling resets the cursor to the
   * enable instant, so pre-existing history is never re-digested; disabling
   * stops every proactive trigger from the next tick on.
   */
  function configure({ spaceId, agent, enabled, intervalMinutes } = {}) {
    if (typeof enabled !== 'boolean') throw new Error('请明确 enabled: true（启用）或 false（关闭）周期报告。')
    const access = authorizeReportCaller({
      spaceId, agent,
      spaces: store.listSpaces(), workspaceRegistry,
      intakes: intakeStore.listTakeovers(), executions: executionStore.list(),
    })
    const at = new Date(now()).toISOString()
    const id = access.space.id
    const existing = document.spaces[id] ?? null
    if (!enabled) {
      if (!existing) throw new Error(`空间「${access.space.name}」尚未配置过周期报告，无需关闭。`)
      generationControllers.get(id)?.abort()
      document.spaces[id] = { ...existing, enabled: false, disabledAt: at }
      persist()
      return structuredClone(document.spaces[id])
    }
    generationControllers.get(id)?.abort()
    document.spaces[id] = {
      ...(existing ?? {}),
      enabled: true,
      intervalMinutes: normalizeIntervalMinutes(intervalMinutes ?? existing?.intervalMinutes),
      enabledAt: at,
      configuredBy: access.via + ':' + access.sessionId,
      cursor: at,
      lastRunAt: null,
      lastOutcome: null,
      attempts: 0,
    }
    persist()
    return structuredClone(document.spaces[id])
  }

  /** Space-main-session resolution with the #55 uniqueness rule, over the live intake records. */
  function resolveTarget(spaceId, intakes) {
    const sameSpace = intakes.filter(record => record?.spaceId === spaceId)
    const registered = new Set(sameSpace.map(record => record.mainSessionId).filter(isNonEmptyString))
    if (registered.size !== 1) return { ok: false, reason: 'main session registration is not unique for this space' }
    return resolveManagerSession({ spaceId, mainSessionId: [...registered][0] }, intakes, { store, workspaceRegistry })
  }

  /** NEW-activity detection with the same [cursor, at) bounds the report itself uses. */
  function newEventsOf(spaceId, intakes, executions, cursorMs, atMs) {
    const executionByKey = new Map(executions.map(record => [String(record?.issueKey), record]))
    const events = []
    for (const record of intakes) {
      if (record?.spaceId !== spaceId) continue
      const execution = executionByKey.get(record.repoKey + '#' + record.number) ?? null
      for (const event of deriveIssueEvents(record, execution)) {
        if (event.spaceId !== null && event.spaceId !== spaceId) continue
        const ms = typeof event.at === 'string' ? Date.parse(event.at) : NaN
        if (!Number.isFinite(ms)) continue
        if (ms >= cursorMs && ms < atMs) events.push(event)
      }
    }
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)))
    return events
  }

  function renderRunText({ spaceName, stats, summary, newCount }) {
    const lines = [
      `周期工作报告 · ${spaceName}（${stats.space.id}）· ${stats.range.label}`,
      `本周期新事件 ${newCount}：普通进展 ${stats.totals.lanes.activity} · 待处理 ${stats.totals.lanes.action} · 重要变化 ${stats.totals.lanes.major} · 交付 ${stats.totals.lanes.delivery} · 系统 ${stats.totals.lanes.system}`,
      `周期内活跃工单 ${stats.totals.issuesInRange}（空间总接管 ${stats.totals.issues}）· 回执 受理 ${stats.totals.deliveries.accepted} / 送达 ${stats.totals.deliveries.observed} / 拒绝 ${stats.totals.deliveries.rejected} / 未知 ${stats.totals.deliveries.unknown}`,
    ]
    if (summary.status === 'online') lines.push(`模型总结（${summary.model.provider}/${summary.model.model}）：${summary.summary}`)
    else lines.push(summary.notice + '（可等待下周期或按需重试）')
    return lines.join('\n')
  }

  async function deliverRun(run, targetSessionId, config) {
    const { agents, sessionController } = nativeServices()
    return attemptNoticeDelivery({
      sessionId: targetSessionId, envelope: run.envelope, summary: run.summaryText,
      agents, sessionController, sourceKind: PERIODIC_SOURCE_KIND,
      canInject: () => stillCurrent(run.spaceId, config),
    })
  }

  async function runSpace(spaceId, config, atMs, atIso, intakes, executions) {
    const { sessionController } = nativeServices()
    // 重启核对：上次进程在封条落盘与 inject 之间退出时，只读原生日志求证，
    // 找不到记 unverified 且绝不重发（未核实发送不重复）。
    for (const run of document.runs) {
      if (run.spaceId !== spaceId || run.status !== 'sending') continue
      const found = await nativeNoticeExists(run.sessionId, run.runId, {
        prefix: PERIODIC_PREFIX, sourceKind: PERIODIC_SOURCE_KIND, idField: 'runId', sessionController,
      })
      run.status = found === true ? 'delivered' : 'unverified'
      run.error = found === true ? null : 'sealed before send; native log could not prove the outcome, not re-sent'
      run.updatedAt = atIso
      persist()
    }
    // configure() may have disabled or replaced this entry while the sealed
    // verification awaited: never trigger new activity for a stale config.
    if (!stillCurrent(spaceId, config)) return { spaceId, outcome: 'cancelled-disabled' }
    // 可再试的投递失败（pending/unavailable）先于新周期处理：同一 runId 安静重试。
    const retryable = [...document.runs].reverse().find(run => run.spaceId === spaceId && Date.parse(run.startedAt) >= Date.parse(config.enabledAt)
      && (run.status === 'pending' || run.status === 'unavailable') && (run.attempts ?? 0) < MAX_ATTEMPTS)
    if (retryable) {
      retryable.status = 'sending'
      persist()
      const outcome = await deliverRun(retryable, retryable.sessionId, config)
      retryable.status = outcome.status
      retryable.error = outcome.error ?? null
      retryable.attempts = (retryable.attempts ?? 0) + 1
      retryable.updatedAt = atIso
      if (outcome.status === 'delivered') retryable.deliveredAt = atIso
      persist()
      return { spaceId, outcome: 'retry-' + outcome.status, runId: retryable.runId }
    }
    const intervalMs = normalizeIntervalMinutes(config.intervalMinutes) * 60_000
    const baseMs = Date.parse(config.lastRunAt ?? config.enabledAt)
    if (!Number.isFinite(baseMs) || atMs < baseMs + intervalMs) return { spaceId, outcome: 'not-due' }
    config.lastRunAt = atIso
    const cursorMs = Date.parse(config.cursor)
    const space = store.getSpace(spaceId)
    if (!space) {
      config.lastOutcome = 'error'
      persist()
      return { spaceId, outcome: 'error', error: 'space no longer exists' }
    }
    const fresh = newEventsOf(spaceId, intakes, executions, cursorMs, atMs)
    if (fresh.length === 0) {
      config.lastOutcome = 'skipped-no-activity'
      document.runs.push({
        runId: 'periodic-' + spaceId + '-' + randomUUID(), spaceId, sessionId: null,
        startedAt: atIso, range: { from: config.cursor, to: atIso }, events: 0,
        status: 'skipped-no-activity', summaryStatus: null, attempts: 0, error: null, updatedAt: atIso,
      })
      trimRuns()
      persist()
      return { spaceId, outcome: 'skipped-no-activity' }
    }
    // 有活动：统计与总结完全走 #69 按需报告的同一实现与同一显式模型选择。
    const stats = buildSpaceReport({ spaces: store.listSpaces(), intakes, executions, spaceId, from: config.cursor, to: atIso })
    const controller = new AbortController()
    generationControllers.set(spaceId, controller)
    let summary
    try {
      summary = await summarizeReport({ stats, llm: resolveLlm(), selection: selection(), timeoutMs, signal: controller.signal })
    } finally {
      generationControllers.delete(spaceId)
    }
    // The model call awaited: configure() may have disabled or replaced this
    // config entry meanwhile. The old run must NOT register, deliver or fall
    // under a re-enabled config: cancel without recording anything as sent.
    if (!stillCurrent(spaceId, config)) return { spaceId, outcome: 'cancelled-disabled' }
    const target = resolveTarget(spaceId, intakes)
    const runId = 'periodic-' + spaceId + '-' + randomUUID()
    const run = {
      runId, spaceId, sessionId: target.ok ? target.sessionId : null,
      startedAt: atIso, range: { from: config.cursor, to: atIso },
      events: fresh.length, status: 'sending', summaryStatus: summary.status,
      statsTotals: {
        issues: stats.totals.issues, issuesInRange: stats.totals.issuesInRange, events: stats.totals.events,
        lanes: stats.totals.lanes, deliveries: stats.totals.deliveries,
      },
      model: summary.model ?? null,
      attempts: 1, error: null, updatedAt: atIso,
    }
    run.summaryText = 'Hive 周期报告：' + space.name + ' · 新事件 ' + fresh.length + ' · ' + (summary.status === 'online' ? '模型总结已生成（' + summary.model.provider + '/' + summary.model.model + '）' : '报告模型不可用，仅基础统计')
    run.envelope = PERIODIC_PREFIX + JSON.stringify({
      runId, spaceId, spaceName: space.name, range: stats.range.label,
      from: config.cursor, to: atIso, newEvents: fresh.length,
      totals: run.statsTotals,
      summary: summary.status === 'online'
        ? { status: 'online', model: summary.model, text: summary.summary }
        : { status: 'unavailable', notice: summary.notice, retryable: summary.retryable },
      text: renderRunText({ spaceName: space.name, stats, summary, newCount: fresh.length }),
    })
    document.runs.push(run)
    trimRuns()
    // 封条先落盘，再投递。游标同时前移：报告已生成，绝不因投递结果重复生成。
    config.cursor = atIso
    if (!target.ok) {
      run.status = 'unavailable'
      run.error = target.reason
      config.lastOutcome = 'unavailable'
      config.attempts = 1
      persist()
      return { spaceId, outcome: 'unavailable', runId, error: target.reason }
    }
    persist()
    const outcome = await deliverRun(run, target.sessionId, config)
    run.status = outcome.status
    run.error = outcome.error ?? null
    run.updatedAt = new Date(now()).toISOString()
    if (outcome.status === 'delivered') {
      run.deliveredAt = run.updatedAt
      config.attempts = 0
    } else {
      config.attempts = (config.attempts ?? 0) + 1
    }
    config.lastOutcome = outcome.status
    persist()
    return { spaceId, outcome: outcome.status, runId }
  }

  function trimRuns() {
    if (document.runs.length > MAX_RUNS) document.runs.splice(0, document.runs.length - MAX_RUNS)
  }

  async function runTick(at) {
    const atMs = typeof at === 'number' ? at : Date.parse(at)
    if (!Number.isFinite(atMs)) throw new Error('周期报告 tick 需要有效时间：' + String(at))
    const atIso = new Date(atMs).toISOString()
    const intakes = intakeStore.listTakeovers()
    const executions = executionStore.list()
    const results = []
    for (const [spaceId, config] of Object.entries(document.spaces)) {
      if (config.enabled !== true) continue
      try {
        results.push(await runSpace(spaceId, config, atMs, atIso, intakes, executions))
      } catch (error) {
        try { logger?.warn?.('dsh-ghost-hive periodic report: ' + (error?.stack ?? error)) } catch { /* logger optional */ }
        results.push({ spaceId, outcome: 'error', error: String(error?.message ?? error) })
      }
    }
    return results
  }

  // 顺序化：宿主写入钩子与定时器可能并发触发，链式执行保证台账一次只写一遍。
  let chain = Promise.resolve()
  function tick(at) {
    chain = chain.then(() => runTick(at ?? now())).catch(error => {
      try { logger?.warn?.('dsh-ghost-hive periodic report tick: ' + (error?.stack ?? error)) } catch { /* logger optional */ }
      return []
    })
    return chain
  }

  return {
    tick,
    configure,
    status(spaceId) {
      const spaces = spaceId === undefined || spaceId === null
        ? structuredClone(document.spaces)
        : { [spaceId]: document.spaces[spaceId] ? structuredClone(document.spaces[spaceId]) : null }
      return { version: document.version, spaces, runs: structuredClone(document.runs) }
    },
    ledger() { return structuredClone(document) },
  }
}

/**
 * Narrow current-user instruction parser for the periodic report switch (T52b
 * hardening, same discipline as #27 takeover): only a direct directive in the
 * CURRENT real user message can authorize a configuration change. Questions,
 * reported speech, discussion, negation, stacked/conflicting clauses and
 * model-fabricated calls never produce a command. The parsed token names the
 * space (exact id or unambiguous exact name) and may carry one explicit
 * interval phrase; everything else is a conflict.
 */
const SPACE_TOKEN = '([A-Za-z0-9][A-Za-z0-9_-]*|「[^「」]+」|"[^"]+")'
const ENABLE_PATTERNS = [
  new RegExp('^(?:请|帮我|帮忙)?\\s*为(?:空间)?\\s*' + SPACE_TOKEN + '\\s*(?:开启|启用|打开)(?:可选)?周期(?:工作)?报告$'),
  new RegExp('^(?:请|帮我|帮忙)?\\s*(?:开启|启用|打开)(?:可选)?周期(?:工作)?报告\\s*(?:for|给|为)(?:空间)?\\s*' + SPACE_TOKEN + '$'),
  new RegExp('^(?:请|帮我|帮忙)?\\s*(?:开启|启用|打开)(?:空间)?\\s*' + SPACE_TOKEN + '\\s*的(?:可选)?周期(?:工作)?报告$'),
  new RegExp('^(?:enable|turn on)\\s+(?:the\\s+)?(?:optional\\s+)?periodic\\s+(?:work\\s+)?reports?\\s+for\\s+(?:space\\s+)?' + SPACE_TOKEN + '$', 'i'),
]
const DISABLE_PATTERNS = [
  new RegExp('^(?:请|帮我|帮忙)?\\s*为(?:空间)?\\s*' + SPACE_TOKEN + '\\s*(?:关闭|停用|禁用|关掉)(?:可选)?周期(?:工作)?报告$'),
  new RegExp('^(?:请|帮我|帮忙)?\\s*(?:关闭|停用|禁用|关掉)(?:可选)?周期(?:工作)?报告\\s*(?:for|的|给|为)?(?:空间)?\\s*' + SPACE_TOKEN + '$'),
  new RegExp('^(?:请|帮我|帮忙)?\\s*(?:关闭|停用|禁用|关掉)(?:空间)?\\s*' + SPACE_TOKEN + '\\s*的(?:可选)?周期(?:工作)?报告$'),
  new RegExp('^(?:disable|turn off)\\s+(?:the\\s+)?(?:optional\\s+)?periodic\\s+(?:work\\s+)?reports?\\s+for\\s+(?:space\\s+)?' + SPACE_TOKEN + '$', 'i'),
]
const INTERVAL_PATTERNS = [
  { re: /每\s*(\d+)\s*分钟/, minutes: match => Number(match[1]) },
  { re: /每隔\s*(\d+)\s*分钟/, minutes: match => Number(match[1]) },
  { re: /间隔\s*(\d+)\s*分钟/, minutes: match => Number(match[1]) },
  { re: /(\d+)\s*分钟一次/, minutes: match => Number(match[1]) },
  { re: /^(?:每日|每天|一天一次)$/, minutes: () => 1440 },
  { re: /^(?:每小时|每小时一次)$/, minutes: () => 60 },
]
const SWITCH_VERB_RE = /(?:开启|启用|打开|关闭|停用|禁用|关掉)(?:可选)?周期/
const ANY_SWITCH_RE = /(?:开启|启用|打开|关闭|停用|禁用|关掉|周期(?:工作)?报告)/
const NEGATION_RE = /(?:不要|别|不用|勿|暂不|先不)/
const DISCUSSION_RE = /(?:讨论|商量|要不要|是否应该|建议|认为|听说|他说|她说|转告|考虑)/

function parseIntervalClause(clause) {
  let found = null
  for (const { re, minutes } of INTERVAL_PATTERNS) {
    const match = re.exec(clause)
    if (!match) continue
    const value = minutes(match)
    if (!Number.isSafeInteger(value) || value < MIN_INTERVAL_MINUTES) return 'invalid'
    if (found !== null && found !== value) return 'conflict'
    found = value
  }
  return found
}

function unwrapSpaceToken(token) {
  const raw = String(token ?? '').trim()
  if (raw.startsWith('「') && raw.endsWith('」')) return raw.slice(1, -1).trim()
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).trim()
  return raw
}

export function analyzePeriodicInstruction(text) {
  const raw = typeof text === 'string' ? text : ''
  // A question mark makes the message an inquiry, never an authorization.
  if (/[？?]/.test(raw)) return { kind: 'discussion' }
  const sentences = raw.split(/[。！!?\n]+/).map(sentence => sentence.trim()).filter(Boolean)
  const clauses = (sentences[0] ?? '').split(/[，,；;]+/).map(clause => clause.trim()).filter(Boolean)
  const head = clauses[0] ?? ''
  if (DISCUSSION_RE.test(head)) return { kind: 'discussion' }
  if (NEGATION_RE.test(head) && ANY_SWITCH_RE.test(head)) return { kind: 'negated' }
  let command = null
  for (const pattern of ENABLE_PATTERNS) {
    const match = pattern.exec(head)
    if (match) { command = { enabled: true, token: unwrapSpaceToken(match[1]) }; break }
  }
  if (!command) {
    for (const pattern of DISABLE_PATTERNS) {
      const match = pattern.exec(head)
      if (match) { command = { enabled: false, token: unwrapSpaceToken(match[1]) }; break }
    }
  }
  if (!command) return { kind: 'not-direct' }
  // Only interval phrases may follow inside the SAME sentence; anything else is a conflict.
  let intervalMinutes = null
  for (const clause of clauses.slice(1)) {
    const parsed = parseIntervalClause(clause)
    if (parsed === 'invalid' || parsed === 'conflict') return { kind: 'conflict' }
    if (parsed === null) return { kind: 'conflict' }
    if (intervalMinutes !== null && intervalMinutes !== parsed) return { kind: 'conflict' }
    intervalMinutes = parsed
  }
  // A later sentence carrying another switch directive is a conflict (no stacked directives).
  for (const sentence of sentences.slice(1)) {
    if (ANY_SWITCH_RE.test(sentence) && !/PERIODIC-(?:CONFIGURE|STATUS)-ARGS/.test(sentence)) return { kind: 'conflict' }
  }
  return { kind: 'command', enabled: command.enabled, token: command.token, intervalMinutes }
}

function resolveInstructionSpace(token, spaces) {
  if (typeof token !== 'string' || token === '') return null
  const byId = spaces.filter(space => space?.id === token)
  if (byId.length === 1) return byId[0]
  const byName = spaces.filter(space => space?.name === token)
  if (byName.length === 1) return byName[0]
  return null
}

function clarifyFormat(target) {
  return '请发送明确指令，例如「为空间 ' + target + ' 启用周期报告，每 60 分钟」或「关闭 ' + target + ' 的周期报告」'
}

/**
 * Prove the tool arguments are exactly what the CURRENT real user message
 * ordered: same space, same switch, and — when the user named an interval —
 * the same interval (or the user named none and the call must not invent one).
 * Discussion, reported speech, negation, scheduled triggers and model-fabricated
 * calls all fail here with zero writes.
 */
export function matchPeriodicInstruction({ userText, spaceId, enabled, intervalMinutes, spaces = [] } = {}) {
  const target = typeof spaceId === 'string' ? spaceId.trim() : ''
  if (target === '') return { ok: false, code: 'SPACE_REQUIRED', reason: '请明确要配置周期报告的空间 id。' + clarifyFormat('<spaceId>') }
  const instruction = analyzePeriodicInstruction(userText)
  if (instruction.kind !== 'command') {
    const why = { discussion: '当前消息是讨论或询问', negated: '当前消息是否定或暂缓指令', conflict: '当前消息含冲突或无法解析的开关子句', 'not-direct': '当前消息没有直接的周期报告开关指令' }[instruction.kind] ?? '当前消息无法解析为开关指令'
    return { ok: false, code: 'EXPLICIT_INTENT_REQUIRED', reason: why + '（讨论、转述、否定、定时触发或模型伪造均不授权，且不做任何写入）；' + clarifyFormat(target) }
  }
  const space = resolveInstructionSpace(instruction.token, spaces)
  if (!space) return { ok: false, code: 'SPACE_UNRESOLVED', reason: '指令中的空间「' + instruction.token + '」无法唯一对应一个已存在的空间；请写明完整空间 id。' }
  if (space.id !== target) return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令针对空间「' + space.id + '」，与调用参数 spaceId=' + target + ' 不一致，拒绝执行（零写入）。' }
  if (instruction.enabled !== enabled) return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令是「' + (instruction.enabled ? '启用' : '关闭') + '」周期报告，与调用参数 enabled=' + String(enabled) + ' 不一致，拒绝执行（零写入）。' }
  const argsInterval = intervalMinutes === undefined || intervalMinutes === null ? null : normalizeIntervalMinutes(intervalMinutes)
  if (instruction.intervalMinutes !== null && instruction.intervalMinutes !== argsInterval) {
    return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令明确间隔 ' + instruction.intervalMinutes + ' 分钟，与调用参数 intervalMinutes=' + (argsInterval ?? '未提供') + ' 不一致，拒绝执行（零写入）。' }
  }
  if (instruction.intervalMinutes === null && argsInterval !== null) {
    return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令未指定间隔（默认每日），调用参数却传入 intervalMinutes=' + argsInterval + '，不一致，拒绝执行（零写入）。' }
  }
  return { ok: true, space }
}

/**
 * Read-scope isolation for the status tool: an explicit spaceId requires the
 * caller to be authorized for exactly that space (denied = error, zero leak);
 * an omitted spaceId lists ONLY the spaces the caller is authorized for, and
 * runs are filtered to those spaces as well.
 */
export function filterStatusForCaller({ status, agent, spaceId = null, spaces = [], workspaceRegistry = null, intakes = [], executions = [] } = {}) {
  if (!status || typeof status !== 'object') throw new Error('周期报告台账不可用。')
  const authorize = id => authorizeReportCaller({ spaceId: id, agent, spaces, workspaceRegistry, intakes, executions })
  let allowed
  if (typeof spaceId === 'string' && spaceId.trim() !== '') {
    const id = spaceId.trim()
    authorize(id)
    allowed = new Set([id])
  } else {
    allowed = new Set(Object.keys(status.spaces ?? {}).filter(id => { try { authorize(id); return true } catch { return false } }))
  }
  return {
    version: status.version,
    spaces: Object.fromEntries(Object.entries(status.spaces ?? {}).filter(([id]) => allowed.has(id))),
    runs: (status.runs ?? []).filter(run => allowed.has(run.spaceId)),
  }
}

export default createPeriodicReportService
