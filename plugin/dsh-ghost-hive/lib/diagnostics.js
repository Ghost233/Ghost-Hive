// Read-only diagnostics aggregation and redaction for the Ghost Hive settings
// page (T58a / #80, Q99/Q101). It only READS the existing records produced by
// the execution store, worktree store, space store, supervision store and the
// native session service: no new daemon, no model call, no Git operation, no
// write. Every capability is judged on its own so one broken source never turns
// the others into a false failure (Q101), and anything unreadable stays
// explicitly unknown instead of being reported as zero.
//
// The Remote projection is a WHITELIST. Raw messages, raw error codes, paths,
// session text and arbitrary provider text are never serialized: only stable
// classifications, registered safe identifiers (issue keys or anonymous
// numbers), enum statuses and fixed impact/advice sentences cross the wire.
import crypto from 'node:crypto'
import { allSpaceRepos } from './multi-repo.js'

const IMPACT_TEXT = {
  scheduler: '影响新的派单、名额补位与续做；已在跑的原生回合、人工停止和待决事项不受影响。',
  'native-sessions': '影响派单、恢复核对与工作树检查；已持久化的工单、席位和工作树登记仍保留。',
  remote: '只影响需要 GitHub 认证的工单读取、派单和交付；本地队列、已有工作树和会话不受影响。',
  supervision: '只影响可选监督；派单、续做与恢复在监督关闭或不可用时照常进行。',
  worktrees: '只影响对应工单的派单与恢复；其他工单与已登记的工作树不受影响。',
  recovery: '这些工单不会被自动推进，等待用户明确恢复指令；其他工单独立推进。',
}

const ERROR_LABELS = new Map([
  ['AUTH', '认证失败'],
  ['INVALID_CREDENTIAL', '凭据无效'],
  ['MISSING_CREDENTIAL', '缺少凭据'],
  ['RATE_LIMIT', '限流'],
  ['NETWORK', '网络错误'],
  ['TIMEOUT', '超时'],
  ['CONTEXT_WINDOW_EXCEEDED', '超出上下文窗口'],
  ['INITIALIZATION_FAILED', '初始化失败'],
  ['NO_ADAPTER', '模型路由不可用'],
  ['invalid-response', '模型响应无效'],
  ['model-unavailable', '模型服务不可用'],
  ['PREPARATION_FAILED', '准备失败'],
  ['SESSION_UNRECOVERABLE', '会话不可找回'],
  ['WORKTREE_FAILED', '工作树失败'],
  ['MERGE_WRITE_UNVERIFIED', '合入回执待补记'],
  ['PR_STATE_UNKNOWN', 'PR 状态待核实'],
  ['MERGE_PROOF_UNAVAILABLE', '合入证明待核实'],
  ['MERGE_UNCONFIRMED', '合入结果待核实'],
  ['CANDIDATE_MOVED_SINCE_APPROVAL', '批准后候选已变化'],
  ['CANDIDATE_NOT_USABLE', '候选当前不可用'],
  ['CLOSE_RECEIPT_UNVERIFIED', '关单成功回执未确认'],
  ['CLOSE_ATTRIBUTION_PENDING', '关单回执待归因落账'],
  ['ISSUE_CLOSED_SOURCE_UNVERIFIED', '主单已关来源待核实'],
  ['CLOSE_UNCONFIRMED', '关单结果待核实'],
])
const DELIVERY_STATUS = new Set(['requested', 'accepted', 'observed', 'rejected', 'unknown'])
const SEAT_STATUS = new Set(['held', 'released'])
const INIT_STATUS = new Set(['pending', 'running', 'done', 'failed', 'skipped'])
const SUPERVISION_STATUS = new Set(['idle', 'online', 'unavailable', 'disabled'])
// T58b / #81: error kinds that map to exactly one taken-over issue and can be
// rechecked (and, for the dispatch kinds, safely retried) from the settings page.
const ISSUE_ERROR_KINDS = new Set(['execution', 'delivery', 'compaction', 'worktree', 'supervision', 'recovery', 'main-settle'])

/**
 * T58b review hardening: the failure identity the page saw. The fingerprint is
 * a stable hash over exactly the record facts that define THIS failure; any
 * real change to the underlying failure (receipt backfilled, error re-raised,
 * seat settled, worktree/supervision state moved) changes it, so a guessed key,
 * a stale page button or a tampered request can never be retried. The server
 * recomputes it from fresh stores on every recheck/retryPlan and requires an
 * exact match (零新增投递 for anything mismatched).
 */
const MAIN_SETTLE_REPO_KEY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

/**
 * Single source of truth for WHICH main-settle store rows are currently a
 * projectable pending-verification diagnostic row and their exact public code.
 * Used by collectDiagnostics, errorFingerprint and lock/recheck verification so
 * arbitrary codes, wrong issueKeys or resolved/non-projectable ids never match.
 */
export function projectMainSettleRows(mainSettlesInput) {
  if (!mainSettlesInput || typeof mainSettlesInput !== 'object') return []
  const rows = []
  for (const delivery of asArray(mainSettlesInput.deliveries)) {
    if (!delivery || (delivery.status !== 'approved' && delivery.status !== 'delivered')) continue
    if (!delivery.pendingWrite && !delivery.holdReason) continue
    const issueKey = String(delivery.mainKey ?? '') + '#' + String(delivery.mainNumber ?? '')
    const repoKey = String(delivery.repoKey ?? '')
    const prNumber = Number.isSafeInteger(delivery.pr?.number) && delivery.pr.number > 0 ? delivery.pr.number : null
    if (!ISSUE_KEY_PATTERN.test(issueKey) || !MAIN_SETTLE_REPO_KEY_PATTERN.test(repoKey) || prNumber === null) continue
    const rawCode = delivery.pendingWrite?.phase === 'merge' ? (delivery.holdReason?.code ?? 'MERGE_WRITE_UNVERIFIED') : (delivery.holdReason?.code ?? 'PR_STATE_UNKNOWN')
    const code = classifyErrorCode(rawCode).code
    const isSeal = delivery.pendingWrite?.phase === 'merge'
    rows.push({
      id: typeof delivery.id === 'string' && delivery.id !== '' ? delivery.id : null,
      recordType: 'delivery',
      issueKey, repoKey, prNumber,
      kind: isSeal ? 'merge-pending-write' : 'merge-hold',
      code, status: String(delivery.status),
      atInput: delivery.updatedAt,
    })
  }
  for (const summary of asArray(mainSettlesInput.summaries)) {
    if (!summary || !summary.closeSealAt || summary.status === 'settled') continue
    const issueKey = String(summary.mainKey ?? '') + '#' + String(summary.mainNumber ?? '')
    if (!ISSUE_KEY_PATTERN.test(issueKey)) continue
    const hasAttempt = Boolean(summary.mainCloseAttempt)
    const code = hasAttempt ? 'CLOSE_ATTRIBUTION_PENDING' : 'CLOSE_RECEIPT_UNVERIFIED'
    rows.push({
      id: typeof summary.id === 'string' && summary.id !== '' ? summary.id : null,
      recordType: 'summary',
      issueKey, repoKey: String(summary.mainKey ?? ''), prNumber: null,
      kind: hasAttempt ? 'close-attribution-pending' : 'close-receipt-unverified',
      code, status: String(summary.status),
      atInput: summary.generatedAt,
    })
  }
  return rows
}

export function errorFingerprint({ errorKind, code, issueKey, deliveryId = null, executions = [], worktrees = [], supervision = [], mainSettles = null }) {
  const hash = parts => crypto.createHash('sha256').update(parts.map(part => String(part ?? '')).join('\u0000')).digest('hex').slice(0, 16)
  const numberOf = value => {
    const hashIndex = String(value ?? '').lastIndexOf('#')
    if (hashIndex <= 0) return null
    const numberText = String(value).slice(hashIndex + 1)
    if (!/^\d+$/.test(numberText)) return null
    const number = Number.parseInt(numberText, 10)
    return Number.isSafeInteger(number) && number > 0 ? number : null
  }
  const record = executions.find(item => (item.issueKey ?? '') === issueKey) ?? null
  if (errorKind === 'execution') {
    if (!record?.lastError) return null
    return hash([issueKey, errorKind, code, record.lastError.code ?? '', record.lastError.at ?? ''])
  }
  if (errorKind === 'compaction') {
    if (!record?.compaction?.lastError) return null
    return hash([issueKey, errorKind, code, record.compaction.lastError.code ?? '', record.compaction.lastAt ?? ''])
  }
  if (errorKind === 'delivery') {
    const delivery = record?.deliveries?.find(item => item.id === deliveryId) ?? null
    if (!delivery) return null
    return hash([issueKey, errorKind, code, delivery.id, delivery.status, delivery.error?.code ?? delivery.error ?? '', delivery.userSeq ?? '', delivery.endSeq ?? ''])
  }
  if (errorKind === 'recovery') {
    if (!record) return null
    const seat = record.seats?.at(-1) ?? null
    return hash([issueKey, errorKind, code, record.updatedAt ?? '', record.status ?? '', seat?.status ?? '', seat?.releaseReason ?? '', (record.deliveries ?? []).map(item => item.id + ':' + item.status).join(',')])
  }
  if (errorKind === 'main-settle') {
    // Bind strictly to ONE actually projectable pending-verification row: its exact
    // row kind, projected code, issueKey and record id must all match. Arbitrary codes,
    // wrong issueKeys or non-projectable/replaced ids return null (never a valid hash).
    const rows = projectMainSettleRows(mainSettles)
    const matches = rows.filter(row => row.id === deliveryId && row.issueKey === issueKey && row.code === code)
    if (matches.length !== 1) return null
    const row = matches[0]
    const deliveries = asArray(mainSettles?.deliveries)
    const summaries = asArray(mainSettles?.summaries)
    if (row.recordType === 'delivery') {
      const delivery = deliveries.find(item => item?.id === deliveryId) ?? null
      if (!delivery) return null
      return hash([issueKey, errorKind, row.kind, code, delivery.id, delivery.spaceId ?? '', delivery.mainKey ?? '', delivery.mainNumber ?? '', delivery.repoKey ?? '', delivery.status ?? '', delivery.candidateId ?? '', delivery.approval?.candidateCommit ?? '', delivery.pr?.number ?? '', delivery.target?.branch ?? '', delivery.target?.head ?? '', delivery.pendingWrite?.phase ?? '', delivery.pendingWrite?.base ?? '', delivery.holdReason?.code ?? '', delivery.holdReason?.at ?? '', delivery.updatedAt ?? '', asArray(delivery.receipts).length])
    }
    const summary = summaries.find(item => item?.id === deliveryId) ?? null
    if (!summary) return null
    const watermarkPart = (typeof summary.closeWatermark === 'string' || typeof summary.closeWatermark === 'number') ? String(summary.closeWatermark) : (summary.closeWatermark === null ? 'null' : '')
    return hash([issueKey, errorKind, row.kind, code, summary.id, summary.spaceId ?? '', summary.mainKey ?? '', summary.mainNumber ?? '', summary.status ?? '', summary.closeSealAt ?? '', watermarkPart, summary.mainCloseAttempt?.closedAt ?? '', summary.mainClose?.eventId ?? '', summary.planFingerprint ?? '', asArray(summary.receipts).length])
  }
  const number = numberOf(issueKey)
  const repoKey = number === null ? null : String(issueKey).slice(0, String(issueKey).lastIndexOf('#'))
  if (errorKind === 'worktree') {
    const item = worktrees.find(entry => entry.repoKey === repoKey && entry.number === number) ?? null
    if (!item) return null
    return hash([issueKey, errorKind, code, item.id ?? '', item.status ?? '', item.initialization?.status ?? '', item.updatedAt ?? ''])
  }
  if (errorKind === 'supervision') {
    const entry = supervision.find(item => item.issueKey === issueKey) ?? null
    if (!entry) return null
    return hash([issueKey, errorKind, code, entry.status ?? '', entry.lastError?.code ?? '', entry.updatedAt ?? entry.lastCheckedAt ?? ''])
  }
  return null
}
const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const ISSUE_KEY_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){2}#\d+$/

function asArray(value) { return Array.isArray(value) ? value : [] }
function nonEmpty(value) { return typeof value === 'string' && value.trim() !== '' }
function clip(value, max = 240) { const text = String(value ?? '').trim(); return text.length > max ? text.slice(0, max) + '…' : text }
function safeTime(value, fallback) { return typeof value === 'string' && TIME_PATTERN.test(value) ? value : fallback }
function safeIssueKey(value, number) {
  if (typeof value === 'string' && ISSUE_KEY_PATTERN.test(value)) return value
  return Number.isSafeInteger(number) && number > 0 ? '工单#' + number : '工单#未知'
}
function safeEnum(value, allowed, fallback) { return allowed.has(value) ? value : fallback }

/** Stable classification of an error code; unknown codes are never echoed. */
export function classifyErrorCode(code) {
  const text = typeof code === 'string' ? code.trim() : ''
  return ERROR_LABELS.has(text) ? { code: text, label: ERROR_LABELS.get(text) } : { code: 'UNCLASSIFIED', label: '未分类错误' }
}

/**
 * Build a redactor over the exact paths and session ids observed in this
 * snapshot, then fall back to generic credential/path/URL patterns. It is a
 * defence in depth behind the whitelist projection, not the guarantee.
 */
export function createRedactor({ paths = [], sessionIds = [] } = {}) {
  const pathList = [...new Set(paths.filter(nonEmpty))].sort((a, b) => b.length - a.length)
  const sessionAliases = [...new Set(sessionIds.filter(nonEmpty))].map((id, index) => [id, '会话#' + (index + 1)])
  return function redact(value) {
    let output = String(value ?? '')
    for (const [id, alias] of sessionAliases) output = output.split(id).join(alias)
    for (const path of pathList) output = output.split(path).join('<路径>')
    output = output.replace(/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/g, '<凭据>')
    output = output.replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}\b/g, '<凭据>')
    output = output.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '<凭据>')
    output = output.replace(/\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer <凭据>')
    output = output.replace(/([?&](?:token|access_token|api_key|apikey|key|password)=)[^&\s]+/g, '$1<凭据>')
    output = output.replace(/(https?:\/\/)[^/@\s]+@/g, '$1')
    // URLs keep only their origin: path, query and fragment can carry private locations.
    output = output.replace(/(https?:\/\/[^\s/?#]+)[^\s]*/g, '$1/<路径>')
    output = output.replace(/(^|[\s("'`：:=（])(?:\/Users|\/Volumes|\/private|\/tmp|\/var|\/opt|\/home|\/root)\/[^\s)"'`，。；：]+/g, (_match, prefix) => prefix + '<路径>')
    output = output.replace(/\b[A-Za-z]:\\[^\s"']+/g, '<路径>')
    // Unknown high-entropy tokens (letters plus digits, 24+ chars) are treated as
    // credentials: diagnostics never needs them.
    output = output.replace(/\b(?=[A-Za-z0-9_-]{24,}\b)(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]+\b/g, '<凭据>')
    return output
  }
}

function capability(id, label, status, value, unit, summary, suggestion = null, source = { status: 'ok' }) {
  return { id, label, status, value, unit, summary, impact: IMPACT_TEXT[id], suggestion, source }
}

export function collectDiagnostics(input = {}) {
  const now = safeTime(input.now, new Date().toISOString())
  const spaces = asArray(input.spaces)
  const executions = asArray(input.executions)
  const worktrees = asArray(input.worktrees)
  const supervision = asArray(input.supervision)
  const native = input.native ?? { available: false, rows: [], error: null }
  const capacity = input.capacity ?? { available: false, limit: null, error: null }
  const sourceErrors = asArray(input.sourceErrors)
  const sourceCapabilities = new Map([['spaces', ['remote']], ['executions', ['scheduler', 'recovery']], ['worktrees', ['worktrees']], ['supervision', ['supervision']], ['main-settles', []]])
  const failedSources = new Set(sourceErrors.map(error => {
    const name = String(error?.source ?? '').replace(/\.json$/, '')
    return sourceCapabilities.has(name) ? name : 'unknown'
  }))
  const repos = spaces.flatMap(allSpaceRepos)
  const sessionIds = [...executions.flatMap(record => asArray(record.sessions).map(entry => entry.sessionId)), ...asArray(native.rows).map(row => row.sessionId)]
  const redact = createRedactor({
    paths: [...repos.map(repo => repo.workspacePath), ...worktrees.flatMap(item => [item.path, item.repoIdentity]), ...executions.map(record => record.worktreePath)],
    sessionIds,
  })
  const nativeRows = asArray(native.rows)
  const nativeById = new Map(nativeRows.filter(row => nonEmpty(row.sessionId)).map(row => [row.sessionId, row]))
  const nativeKnown = native.available && !native.error && Array.isArray(native.rows)
  const runningKnown = nativeKnown && nativeRows.every(row => typeof row.running === 'boolean')
  const heldSeats = executions.filter(record => record.seats?.at(-1)?.status === 'held').length
  const runningSessions = nativeRows.filter(row => row.running === true).length
  const errors = []
  const sources = []
  const capabilities = []

  // ---- Scheduler / capacity ----
  const schedulerStatus = !capacity.available ? 'degraded' : (Number.isSafeInteger(capacity.limit) ? 'ok' : 'unknown')
  capabilities.push(capability('scheduler', '调度', schedulerStatus, heldSeats, Number.isSafeInteger(capacity.limit) ? '/ ' + capacity.limit + ' 席' : '席',
    `${heldSeats} 个执行占席${Number.isSafeInteger(capacity.limit) ? '，上限 ' + capacity.limit : '（上限未知）'}；已登记执行 ${executions.length} 个。` + (capacity.available ? '' : ' 补位服务未接入，只显示登记状态。'),
    capacity.available ? null : '已登记记录仍可查看；实时补位需要原生会话服务在插件加载时可用。',
    { status: capacity.available ? 'ok' : 'unknown', message: capacity.available ? null : '补位服务未接入' }))
  if (!capacity.available) sources.push({ id: 'capacity', status: 'unknown', message: '补位服务未接入' })

  // ---- Native session service ----
  const nativeStatus = !nativeKnown ? 'unavailable' : runningKnown ? 'ok' : 'unknown'
  capabilities.push(capability('native-sessions', '原生会话', nativeStatus, nativeKnown ? nativeRows.length : null, '个',
    nativeKnown ? `原生会话 ${nativeRows.length} 个，${runningKnown ? '其中运行中 ' + runningSessions + ' 个' : '运行中数量未知'}。` : '原生会话服务不可读，数量未知。',
    native.available ? null : '确认 DSH Host 的 sessionController 服务已启动。',
    { status: native.available && !native.error ? 'ok' : 'error', message: native.error ? '原生会话列表读取失败' : (native.available ? null : '原生会话服务不可用') }))
  if (!nativeKnown) {
    sources.push({ id: 'native-sessions', status: 'error', message: '原生会话列表不可读' })
    errors.push({ at: now, source: '原生会话', code: 'UNCLASSIFIED', message: '原生会话列表读取失败；数量显示为未知，其他能力不受影响。' })
  }

  // -- Remote / GitHub --
  const verified = repos.filter(repo => repo.account?.status === 'verified').length
  const unknownAccounts = repos.filter(repo => repo.account?.status !== 'verified').length
  const withoutRemote = repos.filter(repo => !repo.remote?.url).length
  const remoteStatus = repos.length === 0 ? 'unknown' : unknownAccounts === 0 && withoutRemote === 0 ? 'ok' : 'unknown'
  capabilities.push(capability('remote', '远端', remoteStatus, repos.length, '个仓库',
    repos.length === 0 ? '尚未绑定仓库。' : `${repos.length} 个已绑定仓库：账号已核实 ${verified}，未核实/未知 ${unknownAccounts}，未配置远端 ${withoutRemote}。`,
    remoteStatus === 'ok' ? null : '在仓库设置中核对远端与 GitHub 账号；未核实只限制需要认证的操作。',
    { status: remoteStatus === 'unknown' ? 'unknown' : 'ok', message: unknownAccounts > 0 ? '存在未实时核实的 GitHub 账号' : null }))
  if (repos.length > 0 && unknownAccounts > 0) sources.push({ id: 'remote-account', status: 'unknown', message: `${unknownAccounts} 个仓库账号未核实` })

  // ---- Supervision ----
  const supervisionRecords = supervision.map(entry => ({ issueKey: safeIssueKey(entry?.issueKey, null), status: safeEnum(entry?.status, SUPERVISION_STATUS, 'unknown'), at: safeTime(entry?.updatedAt ?? entry?.lastCheckedAt, now), code: classifyErrorCode(entry?.lastError?.code).code, hasError: Boolean(entry?.lastError) }))
  const supervisionUnavailable = supervisionRecords.filter(entry => entry.status === 'unavailable').length
  const supervisionOnline = supervisionRecords.filter(entry => entry.status === 'online').length
  const supervisionStatus = supervisionRecords.length === 0 ? 'unknown' : supervisionUnavailable > 0 ? 'degraded' : 'ok'
  capabilities.push(capability('supervision', '监督', supervisionStatus, supervisionRecords.length, '个工单',
    supervisionRecords.length === 0 ? '尚无监督记录（未启用或从未检查）。' : `监督记录 ${supervisionRecords.length} 个：正常 ${supervisionOnline}，不可用 ${supervisionUnavailable}。`,
    supervisionUnavailable > 0 ? '检查监督模型选择与 Host 模型服务；关闭或不可用时派单照常。' : null,
    { status: supervisionRecords.length === 0 ? 'unknown' : supervisionUnavailable > 0 ? 'unknown' : 'ok', message: supervisionRecords.length === 0 ? '没有监督记录，全局开关状态未知' : null }))
  for (const entry of supervisionRecords) {
    if (entry.hasError) errors.push({ at: entry.at, source: '监督 ' + entry.issueKey, code: entry.code, message: '监督检查失败（' + classifyErrorCode(entry.code).label + '）；派单与续做不受影响。', errorKind: 'supervision', issueKey: entry.issueKey })
  }

  // ---- Worktrees ----
  const worktreeRecords = worktrees.map(item => ({ issueKey: safeIssueKey(item?.repoKey === undefined ? null : `${item.repoKey}#${item.number}`, item?.number), status: safeEnum(item?.status, new Set(['preparing', 'ready', 'failed']), 'unknown'), init: safeEnum(item?.initialization?.status, INIT_STATUS, 'unknown'), at: safeTime(item?.updatedAt, now), failed: item?.status === 'failed' || item?.initialization?.status === 'failed' }))
  const failedWorktrees = worktreeRecords.filter(item => item.failed).length
  const readyWorktrees = worktreeRecords.filter(item => item.status === 'ready').length
  capabilities.push(capability('worktrees', '工作树', worktrees.length > 0 && failedWorktrees > 0 ? 'degraded' : 'ok', worktreeRecords.length, '个',
    worktreeRecords.length === 0 ? '尚无工作树登记。' : `工作树登记 ${worktreeRecords.length} 个：就绪 ${readyWorktrees}，失败 ${failedWorktrees}。`,
    failedWorktrees > 0 ? '用恢复入口核对失败工单的工作树；不自动删除或重建。' : null,
    { status: 'ok', message: null }))
  for (const item of worktreeRecords) {
    if (item.failed) errors.push({ at: item.at, source: '工作树 ' + item.issueKey, code: 'WORKTREE_FAILED', message: '工作树准备失败；用恢复入口核对，不自动重建。', errorKind: 'worktree', issueKey: item.issueKey })
  }

  // ---- Pending recovery ----
  const pending = []
  if (!runningKnown || nativeRows.some(row => !nonEmpty(row.sessionId))) {
    capabilities.push(capability('recovery', '待恢复', 'unknown', null, '个', '原生会话列表不可读，待恢复数量未知（不按零处理）。', null, { status: 'error', message: '原生会话列表不可读' }))
  } else {
    for (const record of executions) {
      const seat = record.seats?.at(-1) ?? null
      const lastDelivery = asArray(record.deliveries).at(-1) ?? null
      const row = nonEmpty(record.sessionId) ? nativeById.get(record.sessionId) : null
      let reason = null
      if (record.status === 'failed') reason = '执行失败，等待核对或恢复'
      else if (lastDelivery && (lastDelivery.status === 'unknown' || lastDelivery.status === 'requested')) reason = '投递回执未确认'
      else if (seat?.status === 'held' && !row) reason = '席位仍占用但原生会话不在列表'
      else if (seat?.status === 'held' && row.running !== true) reason = '席位仍占用且会话未在运行'
      else if (!record.sessionId && asArray(record.sessions).length === 0) reason = '尚未建立执行会话'
      if (reason) pending.push({ issueKey: safeIssueKey(record.issueKey, record.number), reason })
    }
    capabilities.push(capability('recovery', '待恢复', pending.length > 0 ? 'degraded' : 'ok', pending.length, '个',
      pending.length === 0 ? '没有需要人工恢复的执行登记。' : `${pending.length} 个执行登记需要核对或恢复：${pending.map(item => item.issueKey).join('、')}。`,
      pending.length > 0 ? '用 hive_recover_issue_execution 核对现场后再决定重投或另开。' : null,
      { status: 'ok', message: null }))
    for (const item of pending) errors.push({ at: now, source: '待恢复 ' + item.issueKey, code: 'NEEDS_REVIEW', message: item.reason + '；不会被自动推进。', errorKind: 'recovery', issueKey: item.issueKey })
  }

  // ---- Execution-record errors (classified, never raw) ----
  for (const record of executions) {
    const issueKey = safeIssueKey(record.issueKey, record.number)
    const at = safeTime(record.updatedAt, now)
    if (record.lastError) { const code = classifyErrorCode(record.lastError?.code).code; errors.push({ at, source: '执行 ' + issueKey, code, message: '执行失败（' + classifyErrorCode(code).label + '）；用恢复入口核对现场。', errorKind: 'execution', issueKey }) }
    if (record.compaction?.lastError) { const code = classifyErrorCode(record.compaction.lastError?.code).code; errors.push({ at: safeTime(record.compaction.lastAt, at), source: '压缩 ' + issueKey, code, message: '上下文压缩失败（' + classifyErrorCode(code).label + '）；长会话能力可能受限。', errorKind: 'compaction', issueKey }) }
    for (const delivery of asArray(record.deliveries)) {
      if (delivery?.error || delivery?.status === 'rejected' || delivery?.status === 'unknown') {
        const status = safeEnum(delivery.status, DELIVERY_STATUS, 'unknown')
        const code = classifyErrorCode(delivery?.error?.code).code
        errors.push({ at, source: '投递 ' + issueKey, code, message: '投递状态 ' + status + '（' + classifyErrorCode(code).label + '）；回执需核对，不自动重发。', errorKind: 'delivery', issueKey, deliveryId: typeof delivery?.id === 'string' ? delivery.id : null })
      }
    }
  }

  // ---- Main-settle receipts, pending merge seals and close seals (whitelist only) ----
  // Only public repo/issue/PR identifiers, enum codes and seal booleans cross the
  // wire. Raw holdReason.detail, approval text, paths, full SHAs and session ids
  // never enter. Record ids (delivery.id / summary.id) only bind the fingerprint.
  const mainSettlesInput = input.mainSettles && typeof input.mainSettles === 'object' ? input.mainSettles : null
  const mainSettlements = []
  if (mainSettlesInput) {
    for (const row of projectMainSettleRows(mainSettlesInput)) {
      const shortRepo = row.repoKey.split('/').slice(1).join('/')
      const message = row.kind === 'merge-pending-write'
        ? '分仓 PR #' + row.prNumber + '（' + shortRepo + '）合入写封条在盘、本地回执未落盘；先只读重查远端事实，不自动重发。'
        : row.recordType === 'delivery'
          ? '分仓 PR #' + row.prNumber + '（' + shortRepo + '）交付待核实（' + row.code + '）；现场未明前不提供重试。'
          : row.kind === 'close-attribution-pending'
            ? '主单关单成功响应已落盘但 settled 摘要未完成；可只读重查后由正式关单工具归因补本地回执。'
            : '主单关单封条在盘但成功响应回执缺失；保持待核实，零重发，不提供重关草稿。'
      const at = safeTime(row.atInput, now)
      errors.push({ at, source: '主单交付 ' + row.issueKey, code: row.code, message, errorKind: 'main-settle', issueKey: row.issueKey, deliveryId: row.id })
      mainSettlements.push({ issueKey: row.issueKey, repoKey: row.repoKey, prNumber: row.prNumber, kind: row.kind, code: row.code, status: row.status })
    }
  }
  const unknownCapabilities = new Set([...failedSources].flatMap(source => sourceCapabilities.get(source) ?? []))
  for (const item of capabilities) {
    if (!unknownCapabilities.has(item.id)) continue
    item.status = 'unknown'
    item.value = null
    item.summary = '来源不可读，数量与状态待核对。'
    item.source = { status: 'error', message: '登记读取失败' }
  }
  for (const source of failedSources) {
    sources.push({ id: source, status: 'error', message: '来源不可读' })
    errors.push({ at: now, source: '来源 ' + source, code: 'UNCLASSIFIED', message: '来源不可读；该项显示为未知，其他能力不受影响。' })
  }

  // ---- Bounded log: enum status changes and known classifications only ----
  const log = []
  for (const record of executions) {
    log.push({ at: safeTime(record.updatedAt, now), level: record.status === 'failed' ? 'error' : 'info', source: '执行', message: `${safeIssueKey(record.issueKey, record.number)} 状态 ${safeEnum(record.status, new Set(['preparing', 'prepared', 'dispatched', 'active', 'waiting-input', 'waiting-verification', 'settled', 'failed']), 'unknown')}，投递 ${asArray(record.deliveries).length}，席位 ${safeEnum(record.seats?.at(-1)?.status, SEAT_STATUS, '无')}` })
  }
  for (const item of worktreeRecords) log.push({ at: item.at, level: item.failed ? 'error' : 'info', source: '工作树', message: `${item.issueKey} ${item.status}，初始化 ${item.init}` })
  for (const entry of supervisionRecords) log.push({ at: entry.at, level: entry.status === 'unavailable' ? 'error' : 'info', source: '监督', message: `${entry.issueKey} ${entry.status}` })
  if (!native.available || native.error) log.push({ at: now, level: 'error', source: '原生会话', message: '列表不可读，数量显示为未知' })
  const orderedLog = log.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 50)

  // T58b / #81: every issue-linked error gets a stable key + structured target so
  // the settings page can offer a per-error 重查/重试. The key only contains the
  // classified code and the already-safe issue key; occurrence indexing keeps
  // duplicate (kind|code|issue) rows addressable without leaking anything.
  const occurrence = new Map()
  const recentErrors = errors
    .map(entry => {
      const code = classifyErrorCode(entry.code).code
      const issueKind = ISSUE_ERROR_KINDS.has(entry.errorKind) && typeof entry.issueKey === 'string' ? entry.errorKind : null
      const issueKey = issueKind ? safeIssueKey(entry.issueKey, null) : null
      let key = null
      if (issueKind && issueKey && issueKey !== '工单#未知') {
        const base = issueKind + '|' + code + '|' + issueKey
        const seen = occurrence.get(base) ?? 0
        occurrence.set(base, seen + 1)
        key = seen === 0 ? base : base + '|' + (seen + 1)
      }
      const fingerprint = issueKind && issueKey ? errorFingerprint({ errorKind: issueKind, code, issueKey, deliveryId: entry.deliveryId ?? null, executions, worktrees, supervision, mainSettles: mainSettlesInput }) : null
      return {
        at: safeTime(entry.at, now), source: clip(entry.source, 80), code, message: clip(entry.message), impact: impactOf(entry.source),
        key,
        fingerprint,
        target: issueKind && issueKey ? { kind: 'issue', errorKind: issueKind, issueKey, deliveryId: (entry.errorKind === 'delivery' || entry.errorKind === 'main-settle') && typeof entry.deliveryId === 'string' ? entry.deliveryId : null } : null,
        action: issueKind && issueKey && fingerprint ? { recheck: true, retry: false } : null,
      }
    })
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 20)

  const summary = summarize(capabilities)
  const snapshot = {
    generatedAt: now,
    summary,
    counts: {
      executions: failedSources.has('executions') ? null : executions.length, heldSeats: failedSources.has('executions') ? null : heldSeats,
      capacityLimit: Number.isSafeInteger(capacity.limit) ? capacity.limit : null,
      nativeSessions: nativeKnown ? nativeRows.length : null, runningSessions: runningKnown ? runningSessions : null,
      repositories: failedSources.has('spaces') ? null : repos.length, verifiedAccounts: failedSources.has('spaces') ? null : verified, unknownAccounts: failedSources.has('spaces') ? null : unknownAccounts,
      supervision: failedSources.has('supervision') ? null : supervisionRecords.length, supervisionUnavailable: failedSources.has('supervision') ? null : supervisionUnavailable,
      worktrees: failedSources.has('worktrees') ? null : worktreeRecords.length, failedWorktrees: failedSources.has('worktrees') ? null : failedWorktrees,
      pendingRecovery: capabilities.find(item => item.id === 'recovery').value,
    },
    capabilities,
    ...(mainSettlesInput ? { mainSettlements } : {}),
    recentErrors,
    log: orderedLog.map(entry => ({ at: entry.at, level: entry.level === 'error' ? 'error' : 'info', source: clip(entry.source, 40), message: clip(entry.message) })),
    sources,
  }
  snapshot.copyText = renderDiagnosticText(snapshot)
  return snapshot
}

function impactOf(source) {
  const text = String(source ?? '')
  if (text.includes('监督')) return IMPACT_TEXT.supervision
  if (text.includes('工作树')) return IMPACT_TEXT.worktrees
  if (text.includes('原生会话')) return IMPACT_TEXT['native-sessions']
  if (text.includes('待恢复')) return IMPACT_TEXT.recovery
  if (text.includes('来源')) return '该项显示为未知，其他能力不受影响。'
  return '只影响该工单或该来源，其他工单独立推进。'
}

function summarize(capabilities) {
  const count = status => capabilities.filter(item => item.status === status).length
  const counts = { ok: count('ok'), degraded: count('degraded'), unavailable: count('unavailable'), unknown: count('unknown') }
  const status = counts.unavailable > 0 ? 'unavailable' : counts.unknown > 0 ? 'unknown' : counts.degraded > 0 ? 'degraded' : 'ok'
  return { status, ...counts }
}

/** Plain-text copy of a snapshot. It is already redacted; the length is bounded. */
export function renderDiagnosticText(snapshot) {
  const lines = []
  const summary = snapshot.summary ?? {}
  lines.push('Ghost Hive 诊断 · ' + (snapshot.generatedAt ?? '未知时间'))
  lines.push(`总体：${summary.status ?? 'unknown'}（正常 ${summary.ok ?? 0} / 降级 ${summary.degraded ?? 0} / 不可用 ${summary.unavailable ?? 0} / 未知 ${summary.unknown ?? 0}）`)
  for (const item of asArray(snapshot.capabilities)) {
    const value = item.value === null || item.value === undefined ? '未知' : `${item.value}${item.unit ? ' ' + item.unit : ''}`
    lines.push(`[${item.label}] ${item.status} · ${value} · ${item.summary}`)
    if (item.impact) lines.push('  影响：' + item.impact)
    if (item.suggestion) lines.push('  建议：' + item.suggestion)
    if (item.source?.message) lines.push('  来源：' + item.source.message)
  }
  lines.push('')
  if (snapshot.recentErrors.length === 0) lines.push('最近错误：无记录。')
  else {
    lines.push(`最近错误（${snapshot.recentErrors.length}）：`)
    for (const entry of snapshot.recentErrors) lines.push(`  · ${entry.at} · ${entry.source}${entry.code ? ' · ' + entry.code : ''}：${entry.message}`)
  }
  const mainSettleItems = asArray(snapshot.mainSettlements)
  if (mainSettleItems.length > 0) {
    lines.push('主单交付与关单待核实（' + mainSettleItems.length + '）：')
    for (const item of mainSettleItems.slice(0, 20)) {
      lines.push('  · ' + item.issueKey + ' · ' + (item.repoKey ?? '') + (item.prNumber ? ' PR #' + item.prNumber : '') + ' · ' + item.kind + ' · ' + item.code)
    }
  }
  if (asArray(snapshot.sources).length > 0) {
    lines.push('来源：')
    for (const source of snapshot.sources) lines.push(`  · ${source.id}：${source.status}${source.message ? ' · ' + source.message : ''}`)
  }
  lines.push('说明：只读汇总现有记录；复制内容已脱敏，不含凭据、路径、会话文本或环境变量。')
  return lines.join('\n').slice(0, 8192)
}