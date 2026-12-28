// On-demand space work report (Ghost-Hive T52a / Q80, Q83).
//
// The statistics are a PURE projection of the same durable evidence the board
// and inbox read: saved intake records plus the shared event derivation, and
// execution seat/delivery receipts. One report covers exactly ONE space and an
// explicit time range; records of any other space are counted as excluded and
// never enter the numbers or the model prompt. The optional model summary goes
// through the Host's own LLM service with the explicit local supervision model
// selection. A failure keeps the statistics, reports the exact notice and can
// be retried; this module never falls back to another model.
import fs from 'node:fs'
import { workspaceDirectory } from './workspace.js'
import path from 'node:path'
import { deriveIssueEvents, laneOfType, majorFactsOf } from './events.js'
import { allSpaceRepos } from './multi-repo.js'
import { classifyLlmError } from './supervisor.js'

export const REPORT_NOTICE = '报告模型不可用，当前仅显示基础统计'
const MAX_PROMPT_CHARS = 4000
const MAX_HIGHLIGHTS = 12
const MAX_SUMMARY_CHARS = 4000
const DEFAULT_TIMEOUT_MS = 60_000
const SYSTEM_PROMPT = '你是 Hive 的报告模型。只根据给定的单一空间统计生成中文阶段报告，说明变化与风险；不得引入其他空间、仓库或未给出的数据，不得决定开工、权限或放行，也不得写入 Git。'

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function canonicalPath(dir) {
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

function instant(value, label) {
  if (value === null || value === undefined || value === '') return null
  const ms = typeof value === 'number' ? value : Date.parse(value)
  if (!Number.isFinite(ms)) throw new Error(`报告时间范围无效：${label}=${String(value)}`)
  return ms
}

/** Normalize an explicit report range; both bounds are optional and the end is exclusive. */
export function normalizeReportRange({ from = null, to = null } = {}) {
  const fromMs = instant(from, 'from')
  const toMs = instant(to, 'to')
  if (fromMs !== null && toMs !== null && fromMs > toMs) throw new Error('报告时间范围无效：起始时间晚于结束时间。')
  const iso = ms => (ms === null ? null : new Date(ms).toISOString())
  return { from: iso(fromMs), to: iso(toMs), fromMs, toMs, label: `${iso(fromMs) ?? '不限'} → ${iso(toMs) ?? '不限'}` }
}


export class ReportAccessError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReportAccessError'
    this.code = code
  }
}

/**
 * Resolve ONE space the calling native session may report on. The requested
 * spaceId only narrows the target; it never grants access. Following #19/#27,
 * access needs caller identity plus one of: the space main session recorded on
 * its intake records, membership of a native workspace bound to the space
 * (restricted to the session cwd), or a session registered in the space's
 * execution lineage. Subagent/side sessions are refused. Guessed parameters
 * and missing membership evidence are denied before any statistics are read.
 */
export function authorizeReportCaller({ spaceId, agent, spaces = [], workspaceRegistry = null, intakes = [], executions = [] } = {}) {
  const requested = isNonEmptyString(spaceId) ? spaceId.trim() : ''
  if (requested === '') throw new ReportAccessError('SPACE_REQUIRED', '请明确要生成报告的空间 id。')
  const space = spaces.find(item => item?.id === requested)
  if (!space) throw new ReportAccessError('SPACE_NOT_FOUND', `空间不存在：${requested}`)
  const header = agent?.session?.header
  const sessionId = agent?.session?.id
  if (!isNonEmptyString(sessionId)) throw new ReportAccessError('SESSION_REQUIRED', '缺少原生调用会话身份，无法确认空间归属。')
  if (!header || header.parentSession || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) {
    throw new ReportAccessError('MAIN_SESSION_REQUIRED', '请在原生主会话中生成报告，子代理或侧会话不能读取空间统计。')
  }
  const cwd = isNonEmptyString(header.cwd) ? canonicalPath(header.cwd) : null
  if (intakes.some(record => record?.spaceId === space.id && record.mainSessionId === sessionId)) {
    return { space, via: 'main-session', sessionId, workspaceId: null, issueKey: null }
  }
  for (const repo of allSpaceRepos(space)) {
    const workspace = workspaceRegistry?.get?.(repo.workspaceId)
    const directory = workspaceDirectory(workspaceRegistry, workspace)
    if (!directory || cwd === null || canonicalPath(directory) !== cwd) continue
    if (repo.workspacePath && canonicalPath(repo.workspacePath) !== cwd) continue
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
    return { space, via: 'workspace', sessionId, workspaceId: workspace.id, issueKey: null }
  }
  const execution = executions.find(record => record?.spaceId === space.id
    && (record.sessionId === sessionId || (record.sessions ?? []).some(entry => entry?.sessionId === sessionId)))
  if (execution) return { space, via: 'execution', sessionId, workspaceId: null, issueKey: execution.issueKey ?? null }
  throw new ReportAccessError('SPACE_ACCESS_DENIED', `当前会话不属于空间「${space.name}」，拒绝读取该空间统计或调用模型。`)
}

const inRange = (ms, range) => (range.fromMs === null || ms >= range.fromMs) && (range.toMs === null || ms < range.toMs)
const emptyLanes = () => ({ activity: 0, action: 0, major: 0, delivery: 0, system: 0 })
const emptyDeliveries = () => ({ accepted: 0, observed: 0, rejected: 0, unknown: 0 })

/**
 * Compute one space's report statistics from real intake/execution records and
 * their derived events, bounded by the requested time range. Never mixes in
 * another space's records and never calls a model.
 */
export function buildSpaceReport({ spaces = [], intakes = [], executions = [], spaceId, from = null, to = null, nowMs = Date.now() } = {}) {
  const id = isNonEmptyString(spaceId) ? spaceId.trim() : ''
  if (id === '') throw new Error('生成工作报告需要明确的空间 id。')
  const space = spaces.find(item => item?.id === id)
  if (!space) throw new Error(`空间不存在：${id}`)
  const range = normalizeReportRange({ from, to })
  const executionByKey = new Map()
  let excludedExecutions = 0
  for (const execution of executions) {
    const key = isNonEmptyString(execution?.issueKey)
      ? execution.issueKey
      : (isNonEmptyString(execution?.repoKey) && Number.isSafeInteger(execution?.number) ? `${execution.repoKey}#${execution.number}` : null)
    if (key === null) continue
    if (execution.spaceId !== id) { excludedExecutions += 1; continue }
    executionByKey.set(key, execution)
  }
  const owned = intakes.filter(record => record?.spaceId === id)
  const source = {
    intakes: owned.length,
    executions: executionByKey.size,
    excluded: { intakes: intakes.length - owned.length, executions: excludedExecutions },
    undatedEvents: 0,
    foreignEvents: 0,
  }
  const lanes = emptyLanes()
  const deliveries = emptyDeliveries()
  const seats = { held: 0, released: 0, duplicateReleases: 0 }
  const typeCounts = new Map()
  const highlights = { major: [], action: [] }
  const issues = []
  let closedIssues = 0
  let startRequested = 0
  for (const record of owned) {
    const issueKey = `${record.repoKey}#${record.number}`
    const execution = executionByKey.get(issueKey) ?? null
    const row = {
      issueKey, repoKey: record.repoKey, number: record.number, title: record.title ?? null,
      state: record.issueState ?? null, url: record.url ?? null,
      events: 0, lanes: emptyLanes(), deliveries: emptyDeliveries(), seats: { held: 0, released: 0, duplicateReleases: 0 },
      firstEventAt: null, lastEventAt: null, sessionId: execution?.sessionId ?? null, status: execution?.status ?? null,
      sessions: execution?.sessions?.length ?? 0, compactions: execution?.compaction?.count ?? 0,
    }
    if (record.issueState === 'CLOSED') closedIssues += 1
    for (const event of deriveIssueEvents(record, execution)) {
      if (event.spaceId !== null && event.spaceId !== id) { source.foreignEvents += 1; continue }
      const at = typeof event.at === 'string' ? Date.parse(event.at) : NaN
      if (!Number.isFinite(at)) { source.undatedEvents += 1; continue }
      if (!inRange(at, range)) continue
      row.events += 1
      lanes[event.lane] = (lanes[event.lane] ?? 0) + 1
      row.lanes[event.lane] = (row.lanes[event.lane] ?? 0) + 1
      typeCounts.set(event.type, (typeCounts.get(event.type) ?? 0) + 1)
      if (row.firstEventAt === null || at < Date.parse(row.firstEventAt)) row.firstEventAt = event.at
      if (row.lastEventAt === null || at > Date.parse(row.lastEventAt)) row.lastEventAt = event.at
      switch (event.type) {
        case 'seat-held': seats.held += 1; row.seats.held += 1; break
        case 'seat-released': seats.released += 1; row.seats.released += 1; break
        case 'release-duplicate': seats.duplicateReleases += 1; row.seats.duplicateReleases += 1; break
        case 'delivery-accepted': deliveries.accepted += 1; row.deliveries.accepted += 1; break
        case 'delivery-observed': deliveries.observed += 1; row.deliveries.observed += 1; break
        case 'delivery-rejected': deliveries.rejected += 1; row.deliveries.rejected += 1; break
        case 'delivery-unknown': deliveries.unknown += 1; row.deliveries.unknown += 1; break
        case 'start-requested': startRequested += 1; break
        default: break
      }
      if ((event.lane === 'major' || event.lane === 'action') && highlights[event.lane].length < MAX_HIGHLIGHTS) {
        highlights[event.lane].push({ id: event.id, type: event.type, at: event.at, issueKey, title: event.title, facts: majorFactsOf(event) })
      }
    }
    if (row.events > 0) issues.push(row)
  }
  issues.sort((a, b) => String(b.lastEventAt).localeCompare(String(a.lastEventAt)) || a.issueKey.localeCompare(b.issueKey))
  const eventTotal = issues.reduce((sum, row) => sum + row.events, 0)
  return {
    space: { id: space.id, name: space.name, multiRepoMode: space.multiRepoMode === true },
    range: { from: range.from, to: range.to, label: range.label, endExclusive: true },
    generatedAt: new Date(nowMs).toISOString(),
    source,
    totals: {
      issues: owned.length,
      issuesInRange: issues.length,
      issuesWithoutActivity: owned.length - issues.length,
      closedIssues,
      startRequested,
      events: eventTotal,
      lanes, deliveries, seats,
    },
    byType: [...typeCounts.entries()]
      .map(([type, count]) => ({ type, lane: laneOfType(type), count }))
      .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
    issues,
    highlights,
  }
}

/**
 * Project the statistics to the minimum the summary needs. Other-space counts
 * (excluded/foreign), native session ids, URLs and raw evidence are dropped so
 * the selected space's report is all the model receives.
 */
function promptEvidence(stats) {
  const issues = stats.issues.map(row => ({
    issueKey: row.issueKey, title: row.title, state: row.state, events: row.events,
    lanes: row.lanes, deliveries: row.deliveries, seats: row.seats,
    firstEventAt: row.firstEventAt, lastEventAt: row.lastEventAt,
    sessions: row.sessions, compactions: row.compactions, status: row.status,
  }))
  const projectHighlights = items => items.map(item => ({
    type: item.type, at: item.at, issueKey: item.issueKey, title: item.title,
    change: item.facts?.change ?? null, action: item.facts?.action ?? null,
  }))
  return {
    space: stats.space,
    range: stats.range,
    source: { intakes: stats.source.intakes, executions: stats.source.executions, undatedEvents: stats.source.undatedEvents },
    totals: stats.totals,
    byType: stats.byType,
    issues,
    highlights: { major: projectHighlights(stats.highlights.major), action: projectHighlights(stats.highlights.action) },
  }
}

/** Bounded, single-space evidence prompt. Other spaces never reach it because the statistics already exclude them. */
export function buildReportPrompt(stats, maxChars = MAX_PROMPT_CHARS) {
  const header = `[HIVE-REPORT space=${stats.space.id} range=${stats.range.label}]\n以下是一个空间在指定时间范围内的真实统计（JSON；已按空间与时间过滤，其他空间资料不在其中）。请用中文总结这段时间的变化与风险，并给出可执行的下一步；没有变化时明确说明。\n`
  const evidence = promptEvidence(stats)
  let prompt = header + JSON.stringify(evidence)
  if (prompt.length <= maxChars) return prompt
  const reduced = {
    ...evidence,
    byType: evidence.byType.slice(0, 10),
    issues: evidence.issues.slice(0, 6),
    highlights: { major: evidence.highlights.major.slice(0, 4), action: evidence.highlights.action.slice(0, 4) },
    truncated: true,
  }
  prompt = header + JSON.stringify(reduced)
  return prompt.length <= maxChars ? prompt : prompt.slice(0, maxChars - 16) + '\n…（已截断）'
}

function nextWithSignal(iterator, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('aborted'))
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    iterator.next().then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) },
    )
  })
}

/**
 * Request the model summary for already-computed statistics through the Host's
 * own LLM service and the explicit local supervision selection. A failure is
 * returned with the notice and a retryable flag, never thrown and never routed
 * to another model.
 */
export async function summarizeReport({ stats, llm, selection, timeoutMs = DEFAULT_TIMEOUT_MS, signal, now = () => new Date().toISOString() } = {}) {
  if (!stats || typeof stats !== 'object' || !stats.space) throw new Error('生成报告摘要需要先有基础统计。')
  const provider = isNonEmptyString(selection?.provider) ? selection.provider : ''
  const model = isNonEmptyString(selection?.model) ? selection.model : ''
  const generatedAt = now()
  const unavailable = error => ({
    status: 'unavailable', summary: null, error, notice: REPORT_NOTICE, retryable: true,
    model: provider && model ? { provider, model } : null, generatedAt,
  })
  if (!llm || typeof llm.stream !== 'function' || provider === '' || model === '') {
    return unavailable({ code: 'model-unavailable', message: '当前没有配置可用的报告模型。' })
  }
  const prompt = buildReportPrompt(stats)
  const timeoutSignal = AbortSignal.timeout(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  let iterator = null
  let summary = ''
  try {
    const stream = llm.stream({
      provider, model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}), system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal: requestSignal,
    })
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') throw Object.assign(new Error('invalid stream'), { code: 'invalid-response' })
    iterator = stream[Symbol.asyncIterator]()
    while (true) {
      const { value, done } = await nextWithSignal(iterator, requestSignal)
      if (done) break
      if (value?.type === 'text-delta' && typeof value.text === 'string') summary += value.text
      else if (value?.type === 'finish' && value.reason?.kind === 'error') throw Object.assign(new Error('model stream failed'), { code: value.reason.failure?.code ?? 'llm-error', status: value.reason.failure?.status })
      else if (value?.type === 'finish' && value.reason?.kind === 'aborted') throw Object.assign(new Error('model stream aborted'), { code: 'aborted' })
    }
  } catch (caught) {
    if (iterator !== null) {
      try { const closing = iterator.return?.(); if (closing && typeof closing.catch === 'function') closing.catch(() => {}) } catch { /* already closed */ }
    }
    return unavailable(classifyLlmError(caught, { timedOut: timeoutSignal.aborted, callerAborted: Boolean(signal?.aborted) }))
  }
  if (!isNonEmptyString(summary)) return unavailable({ code: 'invalid-response', message: '报告模型没有返回可读文本。' })
  return { status: 'online', summary: summary.trim().slice(0, MAX_SUMMARY_CHARS), error: null, notice: null, retryable: false, model: { provider, model }, generatedAt }
}

/**
 * Authorize the caller, then compute the report and request the summary. The
 * authorization runs FIRST: a denied caller gets no statistics and no model
 * request. buildStats/summarize are injectable so a test can prove both stay
 * untouched on denial.
 */
export async function generateSpaceReport({
  spaceId, agent, spaces = [], workspaceRegistry = null, intakes = [], executions = [],
  from = null, to = null, llm = null, selection = null, timeoutMs, signal,
  buildStats = buildSpaceReport, summarize = summarizeReport,
} = {}) {
  const access = authorizeReportCaller({ spaceId, agent, spaces, workspaceRegistry, intakes, executions })
  const stats = buildStats({ spaces: [access.space], intakes, executions, spaceId: access.space.id, from, to })
  signal?.throwIfAborted()
  const summary = await summarize({ stats, llm, selection, timeoutMs, signal })
  return {
    access: { spaceId: access.space.id, via: access.via, workspaceId: access.workspaceId ?? null, issueKey: access.issueKey ?? null },
    stats,
    summary,
  }
}

export default buildSpaceReport
