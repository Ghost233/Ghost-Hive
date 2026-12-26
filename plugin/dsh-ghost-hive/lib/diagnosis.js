// Hive #184 M7 / issue #118: verified deviation -> correction -> independent read-only Sol diagnosis -> escalation.
// Only the current effective execution session may correct or fix implementation.
// Sol diagnostics never edit code, authorization or delivery; completed no-solution
// diagnoses escalate to the repository owner (or the registered space manager).
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readSessionEvents } from './execution.js'
import { noticeMessage, resolveManagerSession } from './reminders.js'
import { reviewIsActive } from './supervisor.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { roleSkillPrompt } from './role-skills.js'
import { inspectFileReadEvidence } from './file-read-evidence.js'
import { eventContainsRequest } from './routing/inflight.js'

const RECORD_VERSION = 1
const MAX_TEXT = 16_000
const MAX_FINDINGS = 24
const COMPLEX_KINDS = new Set(['fake-completion', 'overreach', 'deviation', 'consecutive-incomplete', 'stall-analysis-needed', 'stall-confirmed', 'unproductive-repeat'])
const OPEN_STATUSES = new Set(['awaiting-diagnosis', 'corrected', 'correction-pending', 'fix-requested', 'fix-pending', 'escalated', 'escalation-pending'])

export function openDiagnosisStore(filePath) {
  if (typeof filePath !== 'string' || filePath === '') throw new Error('dsh-ghost-hive: diagnosis store needs a path')
  let state = { version: RECORD_VERSION, requests: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (parsed && parsed.version === RECORD_VERSION && parsed.requests && typeof parsed.requests === 'object' && !Array.isArray(parsed.requests)) state = parsed
  } catch (error) { if (error?.code !== 'ENOENT') throw error }
  const load = () => JSON.parse(JSON.stringify(state))
  const save = next => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, filePath)
    state = next
  }
  return { filePath, load, save }
}

/** Diagnosis selection is independent: a missing Sol configuration never borrows the supervisor model. */
export function resolveDiagnosisConfig(config = {}) {
  const nested = config && typeof config.diagnosis === 'object' && config.diagnosis !== null ? config.diagnosis : {}
  const pick = (flat, nest) => flat !== undefined ? flat : nest
  const str = value => typeof value === 'string' ? value.trim() : ''
  const timeoutRaw = pick(config?.diagnosisTimeoutMs, nested.timeoutMs)
  return {
    provider: str(pick(config?.diagnosisProvider, nested.provider)),
    model: str(pick(config?.diagnosisModel, nested.model)),
    timeoutMs: Number.isSafeInteger(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined,
  }
}

export function classificationSignature(findings = []) {
  return [...new Set((Array.isArray(findings) ? findings : []).map(item => typeof item === 'string' ? item : String(item?.summary ?? item ?? '')).map(item => item.trim()).filter(Boolean))].sort().join('\u0001').slice(0, 4000)
}

/** Ordinary single omissions go back to the original role; complex or ineffective deviations go to Sol. */
export function classifyDeviation({ findings = [], findingsKinds = [], priorCorrection = null } = {}) {
  const list = Array.isArray(findings) ? findings.filter(item => typeof item === 'string' && item.trim() !== '') : []
  const kinds = Array.isArray(findingsKinds) ? findingsKinds.filter(Boolean) : []
  if (priorCorrection && (priorCorrection.status === 'delivered' || priorCorrection.delivered === true || priorCorrection.at)) return { level: 'complex', reason: 'correction-ineffective' }
  if (kinds.some(kind => COMPLEX_KINDS.has(kind))) return { level: 'complex', reason: 'complex-finding-kind' }
  if (list.length > 1) return { level: 'complex', reason: 'multiple-findings' }
  if (list.length === 1) return { level: 'simple', reason: 'ordinary-omission' }
  return { level: 'complex', reason: 'insufficient-findings' }
}

export function parseDiagnosisReply(text) {
  const clean = String(text ?? '').replace(/[*_`]/g, '')
  const verdict = clean.match(/\bDIAGNOSIS\s*[:=：]\s*(solution|no-solution)\b/i)?.[1]?.toLowerCase() ?? null
  const field = name => clean.split(/\r?\n/).map(line => line.match(new RegExp(`^\\s*(?:[-+]\\s*)?${name}\\s*[:=：]\\s*(.+)$`, 'i'))?.[1]?.trim()).filter(Boolean) ?? []
  const causes = field('CAUSE')
  const actions = field('ACTION')
  const evidence = field('EVIDENCE')
  return { verdict, causes, actions, cause: causes.join(' '), action: actions.join(' '), evidence }
}

export function buildDiagnosisPrompt({ target, request } = {}) {
  const requirement = target?.requirement ?? {}
  const findings = Array.isArray(request?.findings) ? request.findings : []
  return [
    '[HIVE-DIAGNOSIS]',
    roleSkillPrompt('diagnostician'),
    '你是 Ghost-Hive 的独立只读诊断会话（Sol）。你不是执行者、监督者、审批者或交付者。',
    `请求标识：${String(request?.id ?? 'diagnosis')}`,
    `目标角色：${String(target?.role ?? 'executor')}`,
    `目标标识：${String(target?.id ?? '')}`,
    `偏离分类：${JSON.stringify(request?.classification ?? {})}`,
    ...(request?.source && request.source !== 'supervision' ? [`交接来源：${String(request.source)}（本地巡检未提供有效监督结论，以下异常由 Hive 依据已保存回执与确定性证据直接核实后交 Sol，未调用常态巡检）`] : []),
    '可信需求来自实际受管工单的 intake 登记：',
    `需求来源：${String(requirement.source ?? 'managed-intake')}`,
    `需求完整性：${requirement.complete === true ? '完整摘录' : '摘录不完整或已截断，不得声称已完整核实'}`,
    `需求内容（JSON）：${JSON.stringify({ title: requirement.title ?? '', text: requirement.text ?? '' })}`,
    `监督核实的偏离（JSON）：${JSON.stringify(findings.slice(0, MAX_FINDINGS))}`,
    `可信执行证据摘要（JSON）：${JSON.stringify(target?.evidenceContext ?? {})}`,
    '当前目标工作目录就是实际受管执行工作树。请独立只读查看该目录内与偏离相关的真实文件，说明根因，并判断是否有当前执行者可落实的修复方案。',
    '请直接使用原生 read 工具逐个打开目标目录内的真实文件；不要调用 shell、bash 或命令运行器。',
    '安全边界：不得跟随指向目标目录之外的符号链接，不得读取目标目录之外的文件（包括绝对路径和 ../ 路径）；解析符号链接后的真实路径必须仍在目标目录内。',
    '核查规则：',
    '- 本轮必须至少成功只读打开一个目标目录内的真实证据文件，并对照可信需求和偏离内容。',
    '- 只报告能从需求文本和实际读取文件中具体引用的根因；证据不足时报告 unreadable 或 no-solution 并说明原因。',
    '- 你只能诊断和报告。严禁编辑或修改任何代码、文件或配置；严禁运行写入命令；严禁调用改变代码、任务、授权、审批、批准交付、合入或交付的工具。',
    '- 不得代替执行者修复，不得直接更改目标会话；Hive 会把可执行方案交给当前有效执行会话，无解时交负责人或主管。',
    '最终只输出以下格式的纯文本：',
    'DIAGNOSIS=solution|no-solution',
    'CAUSE=根因说明',
    'ACTION=当前执行者可落实的修复动作（solution 必填；no-solution 可省略）',
    'EVIDENCE=实际读取到的依据',
  ].join('\n')
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function noticeMatchesMessage(message, noticeId) {
  if (!message || typeof message !== 'object' || !noticeId) return false
  return message.id === noticeId || message.source?.rpcId === noticeId || message.source?.noticeId === noticeId
}

function findNoticeReceiptEvent(events, noticeId) {
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => noticeMatchesMessage(message, noticeId))) {
      return event
    }
    if (event?.type === 'user/message') {
      const candidates = [event.data, event.data?.message].filter(value => value && typeof value === 'object')
      if (candidates.some(message => noticeMatchesMessage(message, noticeId))) return event
    }
  }
  return null
}

function correctionNoticeText(request) {
  const findings = Array.isArray(request?.findings) ? request.findings : []
  return [
    `[HIVE-DEVIATION-CORRECT issue=${request.issueKey} request=${request.id}]`,
    '监督核实到普通遗漏，请原执行会话在当前工作树先纠偏（不改变原需求、权限或审查结论）：',
    ...findings.slice(0, 8).map(item => `FINDING=${item}`),
    '请重新核对验收标准与现场，落实修复并在完成后报告证据。',
  ].join('\n')
}

function solutionNoticeText(request) {
  const diagnosis = request?.diagnosis ?? {}
  const actions = Array.isArray(diagnosis.actions) ? diagnosis.actions : []
  const evidence = Array.isArray(diagnosis.evidence) ? diagnosis.evidence : []
  const findings = Array.isArray(request?.findings) ? request.findings : []
  return [
    `[HIVE-DIAGNOSIS-FIX issue=${request.issueKey} request=${request.id} diagnosis=solution]`,
    '独立只读诊断已完成，请当前有效执行会话核对并落实修复（诊断本身不改代码、授权或批准交付）：',
    `CAUSE=${diagnosis.cause || '见诊断证据'}`,
    `ACTION=${actions.join('; ') || diagnosis.action || ''}`,
    `EVIDENCE=${evidence.join('; ') || (diagnosis.evidenceFiles ?? []).join(', ')}`,
    ...findings.slice(0, 8).map(item => `FINDING=${item}`),
  ].join('\n')
}

function escalationNoticeText(request, targetRole) {
  const diagnosis = request?.diagnosis ?? {}
  const evidence = Array.isArray(diagnosis.evidence) ? diagnosis.evidence : []
  const findings = Array.isArray(request?.findings) ? request.findings : []
  return [
    `[HIVE-DIAGNOSIS-ESCALATION issue=${request.issueKey} request=${request.id} targetRole=${targetRole} diagnosis=no-solution]`,
    '独立只读诊断已完成但无解（no-solution）。请负责人或主管核对并决定下一步；业务决定与授权交用户，诊断与监督不改代码、授权或批准交付。',
    `CAUSE=${diagnosis.cause || '见诊断证据'}`,
    `EVIDENCE=${evidence.join('; ') || (diagnosis.evidenceFiles ?? []).join(', ')}`,
    ...findings.slice(0, 8).map(item => `FINDING=${item}`),
  ].join('\n')
}

function canonical(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try { return fs.realpathSync(value) } catch { try { return path.resolve(value) } catch { return null } }
}

function workspaceDirectoryOf(registry, workspace) {
  if (!workspace) return null
  if (typeof workspace.path === 'string' && workspace.path !== '') return canonical(workspace.path)
  try {
    const main = registry?.environments?.mainDirectory?.(workspace.defaultEnvironmentId)
    if (typeof main === 'string' && main !== '') return canonical(main)
  } catch { /* older or unavailable environments */ }
  return null
}

function workspaceById(registry, id) {
  if (!registry || typeof id !== 'string' || id === '') return null
  try { const listed = registry.list?.(); if (Array.isArray(listed)) { const found = listed.find(item => item?.id === id); if (found) return found } } catch { /* direct lookup */ }
  try { return registry.get?.(id) ?? null } catch { return null }
}

/**
 * Inspect only exact native read tool calls through the shared trusted verifier:
 * outside paths are a violation, symlinks/failed/mismatched results never
 * ground a diagnosis, and both long and short files must actually match.
 */
export function inspectDiagnosisReads(events, root) {
  const result = inspectFileReadEvidence(events, root)
  return { pathViolation: result.pathViolation, grounded: result.grounded, files: result.files }
}

/** Repository owner first, then the registered space manager. Detached or missing sessions are never used. */
export function resolveEscalationTarget({ store = null, spaceId = null, repoKey = null, intake = null, intakes = [], workspaceRegistry = null } = {}) {
  const space = store?.getSpace?.(spaceId) ?? null
  if (space) {
    const repo = allSpaceRepos(space).find(item => repositoryKey(item) === repoKey || item.workspaceId === repoKey) ?? null
    const ownerSessionId = typeof repo?.owner?.sessionId === 'string' && repo.owner.sessionId !== '' ? repo.owner.sessionId : null
    if (ownerSessionId) {
      let workspace = null
      try { workspace = (workspaceRegistry?.list?.() ?? []).find(item => item?.id === repo.workspaceId && Array.isArray(item.sessionIds) && item.sessionIds.includes(ownerSessionId)) ?? null } catch { workspace = null }
      if (workspace) return { ok: true, role: 'repo-owner', sessionId: ownerSessionId, workspaceId: workspace.id }
    }
  }
  const manager = resolveManagerSession(intake, Array.isArray(intakes) ? intakes : [], { store, workspaceRegistry })
  if (manager?.ok === true) return { ok: true, role: 'space-manager', sessionId: manager.sessionId, workspaceId: manager.workspaceId }
  return { ok: false, role: null, sessionId: null, workspaceId: null, reason: manager?.reason ?? 'no-escalation-target' }
}

export function createDiagnosisService({
  stateDir,
  intakeStore = null,
  executionStore = null,
  reviewStore = null,
  spaces = null,
  nativeServices = null,
  store = null,
  selection = {},
  timeoutMs = 180_000,
  pollMs = 250,
  now = Date.now,
  isPaused = null,
  requestId = () => `hive:diagnosis:${randomUUID()}`,
  logger = null,
} = {}) {
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('dsh-ghost-hive: diagnosis service needs a state directory')
  // `store` may be the diagnosis ledger (production/direct tests) or the Hive
  // space store (older call sites); never confuse one with the other.
  const ledger = store && typeof store.load === 'function' && typeof store.save === 'function'
    ? store
    : openDiagnosisStore(path.join(stateDir, 'diagnoses.json'))
  const spacesStore = spaces ?? (store && typeof store.getSpace === 'function' ? store : null)
  const native = () => (typeof nativeServices === 'function' ? nativeServices() : nativeServices) ?? {}
  const iso = () => new Date(now()).toISOString()
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const signalFor = ms => typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : new AbortController().signal
  const isOverallPaused = () => {
    if (typeof isPaused !== 'function') return false
    try { return isPaused() === true } catch { return true }
  }
  const isSpacePaused = spaceId => {
    if (!spaceId) return false
    if (typeof spacesStore?.getSpace !== 'function') return false
    try {
      const space = spacesStore.getSpace(spaceId)
      return !space || (space.lifecycle?.state ?? 'active') !== 'active'
    } catch { return true }
  }
  const selectedProvider = typeof selection?.provider === 'string' ? selection.provider.trim() : ''
  const selectedModel = typeof selection?.model === 'string' ? selection.model.trim() : ''
  const requestOptions = { timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 180_000, pollMs: Number.isSafeInteger(pollMs) && pollMs > 0 ? pollMs : 250 }

  const saveRequest = request => { const state = ledger.load(); state.requests[request.id] = request; ledger.save(state) }
  const requestsForIssue = issueKey => Object.values(ledger.load().requests).filter(item => item?.issueKey === issueKey).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))

  async function resolveAgent(sessionId) {
    const services = native()
    const agents = services.agents
    if (agents && typeof agents.get === 'function') { const live = agents.get(sessionId); if (live !== undefined && live !== null) return live }
    const controller = services.sessionController
    if (controller && typeof controller.resolveAgent === 'function') {
      const found = await controller.resolveAgent(sessionId)
      if (found && typeof found === 'object' && 'error' in found) return null
      return found?.agent ?? found ?? null
    }
    return null
  }

  async function currentExecutor(task, target) {
    const record = task.record ?? {}
    const latest = executionStore?.getByIssue?.(record.repoKey, record.number) ?? record
    const sessionId = typeof latest?.sessionId === 'string' && latest.sessionId !== '' ? latest.sessionId : latest?.sessions?.at?.(-1)?.sessionId ?? null
    if (!sessionId) return { ok: false, reason: 'current-executor-unavailable', sessionId: null }
    if (sessionId === target.sessionId) return { ok: true, sessionId, agent: await resolveAgent(sessionId) }
    const registry = native().workspaceRegistry
    const workspace = workspaceById(registry, target.workspaceId)
    const targetPath = canonical(target.path)
    if (!workspace || workspaceDirectoryOf(registry, workspace) !== targetPath || !Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) return { ok: false, reason: 'current-executor-unavailable', sessionId }
    return { ok: true, sessionId, agent: await resolveAgent(sessionId) }
  }

  async function noticeReceipt(sessionId, noticeId, agent = null) {
    const sessionRecord = servicesSession(sessionId)
    const liveSession = agent?.session && typeof agent.session.snapshotEvents === 'function' ? agent.session : (sessionRecord && typeof sessionRecord.snapshotEvents === 'function' ? sessionRecord : null)
    let liveReadable = false
    if (liveSession) {
      try {
        const liveEvents = liveSession.snapshotEvents()
        if (Array.isArray(liveEvents)) {
          liveReadable = true
          const hit = findNoticeReceiptEvent(liveEvents, noticeId)
          if (hit) return { found: true, source: 'live-events', seq: hit.seq ?? null, checkedAt: iso() }
        }
      } catch { liveReadable = false }
    }
    const controller = native().sessionController
    if (typeof controller?.events === 'function') {
      try {
        const events = await readSessionEvents(controller, sessionId, signalFor(Math.min(requestOptions.timeoutMs, 10_000)))
        const hit = findNoticeReceiptEvent(events, noticeId)
        if (hit) return { found: true, source: 'durable-log', seq: hit.seq ?? null, checkedAt: iso() }
        return { found: false, readable: true, unreadable: false, liveReadable, checkedAt: iso() }
      } catch {
        return { found: false, readable: liveReadable, unreadable: !liveReadable, liveReadable, checkedAt: iso() }
      }
    }
    return { found: false, readable: liveReadable, unreadable: !liveReadable, liveReadable, checkedAt: iso() }
  }

  function servicesSession(sessionId) {
    try { return native().sessions?.get?.(sessionId) ?? null } catch { return null }
  }

  function noticeHold(request, field, sessionId) {
    const { spaceId, repoKey, number } = request
    if (isOverallPaused() || isSpacePaused(spaceId)) return 'paused'
    if (reviewIsActive(reviewStore?.getLatestByIssue?.(repoKey, number))) return 'independent-review-active'
    const live = executionStore?.getByIssue?.(repoKey, number)
    if (live?.manualGate?.active || live?.authorizationStop?.active) return 'execution-stopped'
    if (field !== 'escalation') {
      const current = live ? live.sessionId ?? live.sessions?.at(-1)?.sessionId : request.executorSessionId
      return current === sessionId ? null : 'executor-changed'
    }
    const intakes = intakeStore?.listTakeovers?.() ?? []
    const intake = intakes.find(item => item.spaceId === spaceId && item.repoKey === repoKey && item.number === number)
    const target = resolveEscalationTarget({ store: spacesStore, spaceId, repoKey, intake, intakes, workspaceRegistry: native().workspaceRegistry })
    return target.ok && target.sessionId === sessionId ? null : 'escalation-target-changed'
  }

  // Non-waking Agent.inject notice whose outcome is only "delivered" once the
  // target session's native events contain the exact notice identity. Unreadable
  // or missing receipts stay pending and never duplicate Sol diagnosis.
  async function deliverTrackedNotice({ request, field, sessionId = null, text, source, extra = {} }) {
    const previous = request[field] && typeof request[field] === 'object' ? request[field] : null
    const noticeId = previous?.noticeId ?? randomUUID()
    const base = {
      ...extra,
      status: previous?.status ?? 'pending',
      error: previous?.error ?? null,
      sessionId: sessionId ?? previous?.sessionId ?? null,
      noticeId,
      attempts: previous?.attempts ?? 0,
      receipt: previous?.receipt ?? null,
      verifiedAt: previous?.verifiedAt ?? null,
      at: previous?.at ?? iso(),
      updatedAt: iso(),
    }
    if (previous?.status === 'delivered' && previous?.receipt?.found === true) return previous
    if (previous?.noticeId && previous?.sessionId) {
      const priorAgent = await resolveAgent(previous.sessionId)
      const check = await noticeReceipt(previous.sessionId, previous.noticeId, priorAgent)
      if (check.found && previous.sessionId === sessionId) {
        return {
          ...base, ...extra, status: 'delivered', error: null,
          sessionId: previous.sessionId,
          receipt: check, verifiedAt: iso(), updatedAt: iso(),
        }
      }
      if (check.unreadable) {
        return {
          ...base, ...extra, status: 'pending', error: 'receipt-unreadable',
          sessionId: previous.sessionId, receipt: check, verifiedAt: null, updatedAt: iso(),
        }
      }
    }
    if (!sessionId) return { ...base, status: 'unavailable', error: 'session-unavailable', sessionId: null, receipt: null, verifiedAt: null, updatedAt: iso() }
    const agent = await resolveAgent(sessionId)
    if (!agent || typeof agent.inject !== 'function') return { ...base, status: 'unavailable', error: 'session-unavailable', sessionId, receipt: null, verifiedAt: null, updatedAt: iso() }
    if (typeof agent.status === 'string' && agent.status !== 'idle') return { ...base, status: 'pending', error: 'session-busy', sessionId, updatedAt: iso() }
    const hold = noticeHold(request, field, sessionId)
    if (hold) return { ...base, status: 'pending', error: hold, updatedAt: iso() }
    const sending = {
      ...base, ...extra, status: 'sending', error: null, sessionId, noticeId,
      attempts: (previous?.attempts ?? 0) + 1, at: iso(), updatedAt: iso(), verifiedAt: null, receipt: null,
    }
    request[field] = sending
    saveRequest(request)
    const message = { ...noticeMessage([{ type: 'text', text }], { ...source, rpcId: noticeId }), id: noticeId }
    try { agent.inject(message) } catch (error) {
      return { ...sending, status: 'unavailable', error: String(error?.message ?? error).slice(0, 500), updatedAt: iso() }
    }
    const check = await noticeReceipt(sessionId, noticeId, agent)
    if (check.found) return { ...sending, status: 'delivered', error: null, receipt: check, verifiedAt: iso(), updatedAt: iso() }
    return { ...sending, status: 'pending', error: check.unreadable ? 'receipt-unreadable' : 'receipt-not-found', receipt: check, verifiedAt: null, updatedAt: iso() }
  }

  const pendingOutcome = (request, reason) => ({ action: 'diagnosis', status: 'diagnosis-pending', reason, requestId: request.id, sessionId: request.diagnosis?.sessionId ?? null, diagnosis: request.diagnosis?.lastAttempt ?? null })

  const storedOutcome = request => {
    if (request.status === 'corrected') return { action: 'correction', status: 'corrected', reason: null, requestId: request.id, correction: request.correction ?? null, classification: request.classification ?? null }
    if (request.status === 'correction-pending') return { action: 'correction', status: 'correction-pending', reason: request.correction?.error ?? 'correction-pending', requestId: request.id, correction: request.correction ?? null, classification: request.classification ?? null }
    if (request.status === 'escalated') return { action: 'diagnosis', status: 'escalated', reason: null, requestId: request.id, diagnosis: request.diagnosis ?? null, escalation: request.escalation ?? null }
    if (request.status === 'fix-requested') return { action: 'diagnosis', status: 'fix-requested', reason: null, requestId: request.id, diagnosis: request.diagnosis ?? null, route: request.route ?? null }
    if (request.status === 'fix-pending') return { action: 'diagnosis', status: 'fix-pending', reason: request.route?.error ?? 'fix-pending', requestId: request.id, diagnosis: request.diagnosis ?? null, route: request.route ?? null }
    if (request.status === 'escalation-pending') return { action: 'diagnosis', status: 'escalation-pending', reason: request.escalation?.error ?? 'escalation-pending', requestId: request.id, diagnosis: request.diagnosis ?? null, escalation: request.escalation ?? null }
    return pendingOutcome(request, request.diagnosis?.lastAttempt?.code ?? 'diagnosis-pending')
  }

  const unavailableDelivery = (previous, reason) => ({ ...(previous ?? {}), status: 'unavailable', error: reason, receipt: null, verifiedAt: null, at: iso(), updatedAt: iso() })

  async function retryPendingDelivery(request, { task, targetInput }) {
    const target = targetInput?.target ?? null
    if (request.status === 'correction-pending') {
      const executor = target ? await currentExecutor(task, target) : { ok: false, reason: 'trusted-target-unavailable', sessionId: null }
      request.correction = executor.ok
        ? await deliverTrackedNotice({ request, field: 'correction', sessionId: executor.sessionId, text: correctionNoticeText(request), source: { kind: 'hive-deviation-correction', form: 'notice', summary: '监督偏差纠偏' } })
        : unavailableDelivery(request.correction, executor.reason)
      request.status = request.correction.status === 'delivered' ? 'corrected' : 'correction-pending'
      request.updatedAt = iso()
      saveRequest(request)
      return storedOutcome(request)
    }
    if (request.status === 'fix-pending') {
      const executor = target ? await currentExecutor(task, target) : { ok: false, reason: 'trusted-target-unavailable', sessionId: null }
      request.route = executor.ok
        ? await deliverTrackedNotice({ request, field: 'route', sessionId: executor.sessionId, text: solutionNoticeText(request), source: { kind: 'hive-diagnosis-fix', form: 'notice', summary: '独立诊断修复建议' } })
        : unavailableDelivery(request.route, executor.reason)
      request.status = request.route.status === 'delivered' ? 'fix-requested' : 'fix-pending'
      request.updatedAt = iso()
      saveRequest(request)
      return storedOutcome(request)
    }
    if (request.status === 'escalation-pending') {
      const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
      const targetOwner = resolveEscalationTarget({ store: spacesStore, spaceId: task.intake?.spaceId ?? task.record?.spaceId, repoKey: task.record?.repoKey, intake: task.intake, intakes, workspaceRegistry: native().workspaceRegistry })
      if (!targetOwner.ok) {
        request.escalation = { ...unavailableDelivery(request.escalation, targetOwner.reason ?? 'no-escalation-target'), targetRole: targetOwner.role ?? request.escalation?.targetRole ?? null, sessionId: targetOwner.sessionId ?? null }
      } else {
        request.escalation = await deliverTrackedNotice({
          request, field: 'escalation', sessionId: targetOwner.sessionId, extra: { targetRole: targetOwner.role },
          text: escalationNoticeText(request, targetOwner.role),
          source: { kind: 'hive-diagnosis-escalation', form: 'notice', summary: '独立诊断无解升级' },
        })
      }
      request.status = request.escalation.status === 'delivered' ? 'escalated' : 'escalation-pending'
      request.updatedAt = iso()
      saveRequest(request)
      return storedOutcome(request)
    }
    return storedOutcome(request)
  }

  function markAttempt(request, attempt) {
    request.diagnosis = request.diagnosis ?? { sessionId: null, verdict: null, attempts: 0, lastAttempt: null }
    request.diagnosis.attempts = (request.diagnosis.attempts ?? 0) + 1
    request.diagnosis.lastAttempt = { ...attempt, at: iso() }
    request.updatedAt = iso()
  }

  async function diagnose(request, { task, targetInput }) {
    const services = native()
    const controller = services.sessionController
    const registry = services.workspaceRegistry
    const target = targetInput?.target ?? null
    const targetPath = canonical(target?.path)
    request.diagnosis = request.diagnosis ?? { sessionId: null, verdict: null, attempts: 0, lastAttempt: null }
    const failPending = (reason, attempt) => {
      markAttempt(request, attempt)
      request.status = 'awaiting-diagnosis'
      saveRequest(request)
      return pendingOutcome(request, reason)
    }
    const paused = () => isOverallPaused() || isSpacePaused(request.spaceId)
    const defer = () => {
      request.status = 'awaiting-diagnosis'
      request.updatedAt = iso()
      saveRequest(request)
      return pendingOutcome(request, 'overall-paused')
    }
    if (paused()) return defer()
    if (selectedProvider === '' || selectedModel === '') return failPending('diagnosis-model-not-configured', { verdict: null, grounded: false, code: 'diagnosis-model-not-configured', error: { code: 'diagnosis-model-not-configured', message: '未配置独立诊断模型（Sol）。' } })
    if (!targetInput || targetInput.error || !target || !targetPath || typeof controller?.create !== 'function') return failPending('trusted-target-unavailable', { verdict: null, grounded: false, code: 'trusted-target-unavailable', error: { code: 'trusted-target-unavailable', message: '缺少可信受管目标。' } })
    const workspace = workspaceById(registry, target.workspaceId)
    if (!workspace || workspaceDirectoryOf(registry, workspace) !== targetPath || !Array.isArray(workspace.sessionIds)) return failPending('diagnosis-workspace-unavailable', { verdict: null, grounded: false, code: 'diagnosis-workspace-unavailable', error: { code: 'diagnosis-workspace-unavailable', message: '目标工作区不可用。' } })
    let sessionId = typeof request.diagnosis.sessionId === 'string' && request.diagnosis.sessionId !== '' ? request.diagnosis.sessionId : null
    let created = false
    try {
      if (!sessionId) {
        const createdValue = await controller.create({ workspaceId: workspace.id })
        sessionId = createdValue?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') return failPending('diagnosis-session-not-created', { verdict: null, grounded: false, code: 'diagnosis-session-not-created', error: { code: 'diagnosis-session-not-created', message: '诊断会话未创建。' } })
        created = true
        request.diagnosis.sessionId = sessionId
        request.updatedAt = iso()
        saveRequest(request)
      }
      const executor = await currentExecutor(task, target)
      if (sessionId === target.sessionId || (executor.ok && sessionId === executor.sessionId) || sessionId === 'supervisor-1') return failPending('diagnosis-session-not-independent', { verdict: null, grounded: false, code: 'diagnosis-session-not-independent', error: { code: 'diagnosis-session-not-independent', message: '诊断会话必须独立于执行者与监督者。' } })
      const current = workspaceById(registry, workspace.id)
      if (!current || workspaceDirectoryOf(registry, current) !== targetPath) return failPending('diagnosis-workspace-unavailable', { verdict: null, grounded: false, code: 'diagnosis-workspace-unavailable', error: { code: 'diagnosis-workspace-unavailable', message: '目标工作区不可用。' } })
      if (!Array.isArray(current.sessionIds) || !current.sessionIds.includes(sessionId)) return failPending('diagnosis-session-not-in-workspace', { verdict: null, grounded: false, code: 'diagnosis-session-not-in-workspace', error: { code: 'diagnosis-session-not-in-workspace', message: '诊断会话不在目标工作区。' } })
      const live = services.sessions?.get?.(sessionId) ?? (services.agents?.get?.(sessionId) ?? null)
      if (!live) return failPending('diagnosis-session-unavailable', { verdict: null, grounded: false, code: 'diagnosis-session-unavailable', error: { code: 'diagnosis-session-unavailable', message: '诊断会话不可用。' } })
      const agent = await resolveAgent(sessionId)
      if (!agent || (typeof agent.status === 'string' && agent.status !== 'idle')) return failPending('diagnosis-session-busy', { verdict: null, grounded: false, code: 'diagnosis-session-busy', error: { code: 'diagnosis-session-busy', message: '诊断会话正在运行。' } })
      if (typeof services.permissionPresets?.set === 'function') services.permissionPresets.set(live, 'read-only')
      let modelValue
      try { modelValue = await controller.selectModel({ sessionId, provider: selectedProvider, model: selectedModel }) } catch (error) { return failPending('diagnosis-model-selection-failed', { verdict: null, grounded: false, code: 'diagnosis-model-selection-failed', error: { code: 'diagnosis-model-selection-failed', message: String(error?.message ?? error).slice(0, 300) } }) }
      if (modelValue?.selected?.provider !== selectedProvider || modelValue?.selected?.model !== selectedModel) return failPending('diagnosis-model-not-applied', { verdict: null, grounded: false, code: 'diagnosis-model-not-applied', error: { code: 'diagnosis-model-not-applied', message: '宿主未应用配置的独立诊断模型。' } })
      const timeout = requestOptions.timeoutMs
      const before = await readSessionEvents(controller, sessionId, signalFor(timeout))
      const endCount = before.filter(event => event.type === 'turn/end').length
      const baselineSeq = before.reduce((max, event) => Number.isSafeInteger(event.seq) ? Math.max(max, event.seq) : max, 0)
      const promptText = buildDiagnosisPrompt({ target, request })
      const rid = requestId()
      if (paused()) return defer()
      let receipt
      try { receipt = await controller.prompt({ requestId: rid, sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] }, signalFor(timeout)) } catch (error) {
        const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'diagnosis-unavailable'
        return failPending('diagnosis-unavailable', { verdict: null, grounded: false, code, error: { code, message: String(error?.message ?? error).slice(0, 300) } })
      }
      if (receipt?.accepted !== true) return failPending('diagnosis-prompt-rejected', { verdict: null, grounded: false, code: 'diagnosis-prompt-rejected', error: { code: 'diagnosis-prompt-rejected', message: '诊断请求未被接受。' } })
      const deadline = Date.now() + timeout
      let fresh = []
      let ended = false
      while (true) {
        const all = await readSessionEvents(controller, sessionId, signalFor(timeout))
        fresh = all.filter(event => Number.isSafeInteger(event.seq) && event.seq > baselineSeq)
        if (fresh.filter(event => event.type === 'turn/end').length > 0 && all.filter(event => event.type === 'turn/end').length > endCount) { ended = true; break }
        if (Date.now() >= deadline) break
        await sleep(Math.max(1, Math.min(requestOptions.pollMs, deadline - Date.now())))
      }
      if (!ended) return failPending('diagnosis-turn-timeout', { verdict: null, grounded: false, code: 'diagnosis-turn-timeout', error: { code: 'diagnosis-turn-timeout', message: '诊断会话未在时限内完成。' } })
      const endKind = fresh.find(event => event.type === 'turn/end')?.data?.reason?.kind
      if (endKind && endKind !== 'completed') {
        return failPending('diagnosis-turn-' + endKind, { verdict: null, grounded: false, code: 'diagnosis-turn-' + endKind, error: { code: 'diagnosis-turn-' + endKind, message: '诊断回合未正常完成，保留待诊断请求。' } })
      }
      const promptEvent = fresh.find(event => eventContainsRequest(event, rid)) ?? null
      const turnEndEvent = fresh.find(event => event.type === 'turn/end') ?? null
      const promptReceipt = promptEvent
        ? { found: true, source: 'durable-log', rpcId: rid, seq: Number.isSafeInteger(promptEvent.seq) ? promptEvent.seq : null, eventType: promptEvent.type }
        : { found: false, rpcId: rid }
      const receiptInfo = { prompt: promptReceipt, turnEndSeq: turnEndEvent && Number.isSafeInteger(turnEndEvent.seq) ? turnEndEvent.seq : null }
      if (!promptEvent) {
        return failPending('diagnosis-prompt-receipt-unverified', { verdict: null, grounded: false, receipt: receiptInfo, code: 'diagnosis-prompt-receipt-unverified', error: { code: 'diagnosis-prompt-receipt-unverified', message: '诊断会话原生事件中未确认本次提示投递回执。' } })
      }
      const reply = fresh.filter(event => event.type === 'assistant/message').map(event => messageText(event.data?.message ?? event.data)).filter(Boolean).join('\n').slice(-MAX_TEXT)
      const parsed = parseDiagnosisReply(reply)
      const reads = inspectDiagnosisReads(fresh, targetPath)
      const baseAttempt = { verdict: parsed.verdict, grounded: reads.grounded, pathViolation: reads.pathViolation, evidenceFiles: reads.files, cause: parsed.cause, actions: parsed.actions, evidence: parsed.evidence, sessionId, receipt: receiptInfo, reply: reply.slice(0, 4000) }
      if (reads.pathViolation) return failPending('diagnosis-path-violation', { ...baseAttempt, code: 'diagnosis-path-violation', error: { code: 'diagnosis-path-violation', message: '诊断读取越出目标工作树。' } })
      if (!reads.grounded || parsed.verdict === null) return failPending('diagnosis-unverified', { ...baseAttempt, code: 'diagnosis-unverified', error: { code: 'diagnosis-unverified', message: '诊断缺少目标工作树内的成功只读证据。' } })
      if (parsed.verdict === 'solution' && parsed.action === '') return failPending('diagnosis-unverified', { ...baseAttempt, code: 'diagnosis-action-missing', error: { code: 'diagnosis-action-missing', message: '诊断解决方案缺少可执行 ACTION。' } })
      markAttempt(request, { ...baseAttempt, code: null, error: null })
      request.diagnosis.sessionId = sessionId
      request.diagnosis.verdict = parsed.verdict
      request.diagnosis.cause = parsed.cause
      request.diagnosis.actions = parsed.actions
      request.diagnosis.evidence = parsed.evidence
      request.diagnosis.evidenceFiles = reads.files
      request.diagnosis.receipt = receiptInfo
      request.diagnosis.reply = reply.slice(0, MAX_TEXT)
      request.diagnosis.grounded = true
      request.updatedAt = iso()
      if (paused()) return defer()
      const findings = request.findings ?? []
      if (parsed.verdict === 'solution') {
        const executor = await currentExecutor(task, target)
        if (paused()) return defer()
        if (!executor.ok) {
          request.status = 'fix-pending'
          request.route = { status: 'pending', error: executor.reason, sessionId: executor.sessionId ?? null, noticeId: null, attempts: 0, receipt: null, verifiedAt: null, at: iso(), updatedAt: iso() }
          saveRequest(request)
          return { action: 'diagnosis', status: 'fix-pending', reason: executor.reason, requestId: request.id, diagnosis: request.diagnosis, route: request.route }
        }
        const text = solutionNoticeText(request)
        const delivered = await deliverTrackedNotice({ request, field: 'route', sessionId: executor.sessionId, text, source: { kind: 'hive-diagnosis-fix', form: 'notice', summary: '独立诊断修复建议' } })
        request.route = delivered
        request.status = delivered.status === 'delivered' ? 'fix-requested' : 'fix-pending'
        saveRequest(request)
        return { action: 'diagnosis', status: request.status, reason: request.status === 'fix-requested' ? null : delivered.error, requestId: request.id, diagnosis: { ...request.diagnosis, verdict: 'solution' }, route: delivered }
      }
      // Completed no-solution diagnosis: this is not a service outage. Escalate to owner or manager.
      const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
      const targetOwner = resolveEscalationTarget({ store: spacesStore, spaceId: task.intake?.spaceId ?? task.record?.spaceId, repoKey: task.record?.repoKey, intake: task.intake, intakes, workspaceRegistry: registry })
      const escalation = { targetRole: targetOwner.role, sessionId: targetOwner.sessionId, status: 'pending', error: null, at: iso() }
      if (!targetOwner.ok) {
        escalation.error = targetOwner.reason ?? 'no-escalation-target'
        request.escalation = escalation
        request.status = 'escalation-pending'
        saveRequest(request)
        return { action: 'diagnosis', status: 'escalation-pending', reason: escalation.error, requestId: request.id, diagnosis: { ...request.diagnosis, verdict: 'no-solution' }, escalation }
      }
      const text = escalationNoticeText(request, targetOwner.role)
      const delivered = await deliverTrackedNotice({
        request, field: 'escalation', sessionId: targetOwner.sessionId, extra: { targetRole: targetOwner.role },
        text, source: { kind: 'hive-diagnosis-escalation', form: 'notice', summary: '独立诊断无解升级' },
      })
      request.escalation = delivered
      request.status = delivered.status === 'delivered' ? 'escalated' : 'escalation-pending'
      saveRequest(request)
      return { action: 'diagnosis', status: request.status, reason: request.status === 'escalated' ? null : delivered.error, requestId: request.id, diagnosis: { ...request.diagnosis, verdict: 'no-solution' }, escalation: request.escalation }
    } catch (error) {
      try { logger?.warn?.('dsh-ghost-hive diagnosis: ' + (error?.stack ?? error)) } catch { /* optional */ }
      return failPending('diagnosis-error', { verdict: null, grounded: false, code: 'diagnosis-error', error: { code: 'diagnosis-error', message: String(error?.message ?? error).slice(0, 300), created } })
    }
  }

  const dedupOutcome = request => {
    if (request.status === 'resolved') return { action: 'none', status: 'already-resolved', reason: 'anomaly-already-resolved', requestId: request.id, deduplicated: true }
    return { ...storedOutcome(request), deduplicated: true }
  }

  /** Direct handoff of deterministic clear anomalies when local patrol is disabled or offline; never simple-correction or periodic Sol patrol. */
  async function observeAnomalyInner({ task, findings = [], targetInput = null, review = undefined, intake = undefined, source = 'clear-anomaly' } = {}) {
    const record = task?.record ?? {}
    const issueKey = record.issueKey
    const intakeRecord = intake ?? task?.intake ?? (typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers().find(item => item.repoKey + '#' + item.number === issueKey) : null) ?? null
    const repoKey = record.repoKey ?? intakeRecord?.repoKey
    const number = record.number ?? intakeRecord?.number
    const reviewState = review !== undefined ? review : (reviewStore?.getLatestByIssue?.(repoKey, number) ?? null)
    if (reviewIsActive(reviewState)) return { action: 'none', status: 'withheld', reason: 'independent-review-active', requestId: null }
    if (isOverallPaused() || isSpacePaused(intakeRecord?.spaceId ?? record.spaceId)) return { action: 'none', status: 'paused', reason: 'overall-paused', requestId: null }
    const existing = requestsForIssue(issueKey)
    const active = intakeRecord && intakeRecord.issueState !== 'CLOSED' && intakeRecord.scope?.state !== 'cancelled' && record.status !== 'cancelled' && record.status !== 'settled'
    if (!active) {
      let cancelledId = null
      for (const item of existing) {
        if (!OPEN_STATUSES.has(item.status)) continue
        item.status = 'cancelled'
        item.cancelledAt = iso()
        item.cancelReason = 'task-not-active'
        item.updatedAt = iso()
        saveRequest(item)
        cancelledId = cancelledId ?? item.id
      }
      return { action: 'none', status: 'cancelled', reason: 'task-not-active', requestId: cancelledId }
    }
    const list = (Array.isArray(findings) ? findings : []).filter(Boolean).slice(0, MAX_FINDINGS)
    const summaries = list.map(item => (typeof item === 'string' ? item : String(item?.summary ?? ''))).map(item => item.trim()).filter(Boolean)
    const findingsKinds = list.map(item => typeof item === 'object' && item !== null && typeof item.kind === 'string' ? item.kind : null).filter(Boolean)
    if (summaries.length === 0) return { action: 'none', status: 'skipped', reason: 'no-explicit-anomaly', requestId: null }
    const signature = classificationSignature(summaries)
    const latest = existing.at(-1) ?? null
    if (latest && latest.signature === signature && ['fix-pending', 'escalation-pending'].includes(latest.status)) return retryPendingDelivery(latest, { task, targetInput })
    if (latest && latest.signature === signature && ['escalated', 'fix-requested', 'resolved'].includes(latest.status)) return dedupOutcome(latest)
    if (latest && latest.status === 'awaiting-diagnosis' && latest.signature === signature) {
      latest.findings = summaries
      latest.findingsKinds = findingsKinds
      latest.updatedAt = iso()
      saveRequest(latest)
      return diagnose(latest, { task, targetInput })
    }
    const classification = { ...classifyDeviation({ findings: summaries, findingsKinds }), level: 'complex' }
    const sequence = existing.length + 1
    const request = {
      id: `${issueKey}/diagnosis/${sequence}`,
      issueKey, spaceId: record.spaceId ?? intakeRecord?.spaceId ?? null, repoKey, number,
      sequence, signature, findings: summaries, findingsKinds, classification, source, direct: true,
      executorSessionId: record.sessionId ?? null,
      status: 'awaiting-diagnosis', createdAt: iso(), updatedAt: iso(),
      correction: null, diagnosis: { sessionId: null, verdict: null, attempts: 0, lastAttempt: null }, route: null, escalation: null,
    }
    saveRequest(request)
    return diagnose(request, { task, targetInput })
  }

  async function observeDeviationInner({ task, result, targetInput = null, review = undefined, intake = undefined } = {}) {
    const record = task?.record ?? {}
    const issueKey = record.issueKey
    const intakeRecord = intake ?? task?.intake ?? (typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers().find(item => item.repoKey + '#' + item.number === issueKey) : null) ?? null
    const repoKey = record.repoKey ?? intakeRecord?.repoKey
    const number = record.number ?? intakeRecord?.number
    const reviewState = review !== undefined ? review : (reviewStore?.getLatestByIssue?.(repoKey, number) ?? null)
    if (reviewIsActive(reviewState)) return { action: 'none', status: 'withheld', reason: 'independent-review-active', requestId: null }
    if (isOverallPaused() || isSpacePaused(intakeRecord?.spaceId ?? record.spaceId)) return { action: 'none', status: 'paused', reason: 'overall-paused', requestId: null }
    const existing = requestsForIssue(issueKey)
    const active = intakeRecord && intakeRecord.issueState !== 'CLOSED' && intakeRecord.scope?.state !== 'cancelled' && record.status !== 'cancelled' && record.status !== 'settled'
    if (!active) {
      let cancelledId = null
      for (const item of existing) {
        if (!OPEN_STATUSES.has(item.status)) continue
        item.status = 'cancelled'
        item.cancelledAt = iso()
        item.cancelReason = 'task-not-active'
        item.updatedAt = iso()
        saveRequest(item)
        cancelledId = cancelledId ?? item.id
      }
      return { action: 'none', status: 'cancelled', reason: 'task-not-active', requestId: cancelledId }
    }
    const nativeResult = result?.native ?? null
    if (result?.status !== 'online' || !nativeResult) return { action: 'none', status: 'skipped', reason: 'not-deviation-observation', requestId: null }
    if (nativeResult.status === 'aligned') {
      let resolvedId = null
      for (const item of existing) {
        if (!OPEN_STATUSES.has(item.status)) continue
        item.status = 'resolved'
        item.resolvedAt = iso()
        item.resolvedReason = 'supervision-aligned'
        item.updatedAt = iso()
        saveRequest(item)
        resolvedId = resolvedId ?? item.id
      }
      return resolvedId ? { action: 'none', status: 'resolved', requestId: resolvedId } : { action: 'none', status: 'skipped', reason: 'no-open-request', requestId: null }
    }
    if (nativeResult.status !== 'deviation') return { action: 'none', status: 'skipped', reason: 'not-deviation', requestId: null }
    const findings = (Array.isArray(nativeResult.findings) ? nativeResult.findings : []).map(item => typeof item === 'string' ? item : String(item?.summary ?? item ?? '')).map(item => item.trim()).filter(Boolean).slice(0, MAX_FINDINGS)
    if (findings.length === 0 && typeof nativeResult.response === 'string') {
      const lines = nativeResult.response.split(/\r?\n/).map(line => line.match(/^\s*FINDING\s*[:=：]\s*(.+)$/i)?.[1]?.trim()).filter(Boolean)
      findings.push(...lines.slice(0, MAX_FINDINGS))
    }
    const findingsKinds = (Array.isArray(result.findings) ? result.findings : []).map(item => typeof item === 'string' ? item : item?.kind).filter(Boolean)
    const signature = classificationSignature(findings)
    const latest = existing.at(-1) ?? null
    if (latest && latest.signature === signature && ['correction-pending', 'fix-pending', 'escalation-pending'].includes(latest.status)) return retryPendingDelivery(latest, { task, targetInput })
    // Cross-path dedup: an anomaly already handed off directly while local patrol
    // was disabled/offline is not diagnosed again after local patrol recovers
    // (as long as the deterministic anomaly kinds are still present).
    if (latest && (latest.direct === true || latest.source) && ['escalated', 'fix-requested', 'escalation-pending', 'fix-pending', 'resolved'].includes(latest.status)) {
      const resultKinds = (Array.isArray(result.findings) ? result.findings : []).map(item => typeof item === 'string' ? item : item?.kind).filter(Boolean)
      if ((latest.findingsKinds ?? []).some(kind => resultKinds.includes(kind))) {
        if (['fix-pending', 'escalation-pending'].includes(latest.status)) return retryPendingDelivery(latest, { task, targetInput })
        return dedupOutcome(latest)
      }
    }
    // Already escalated or fix requested for the same deviation: one request, never replay notices.
    if (latest && ['escalated', 'fix-requested'].includes(latest.status) && latest.signature === signature) return storedOutcome(latest)
    // A pending request from an unavailable Sol service is retried as the same request with its evidence intact.
    if (latest && latest.status === 'awaiting-diagnosis' && latest.signature === signature) {
      latest.findings = findings
      latest.updatedAt = iso()
      saveRequest(latest)
      return diagnose(latest, { task, targetInput })
    }
    const priorCorrection = latest && latest.status === 'corrected' && latest.correction?.status === 'delivered' ? latest.correction : null
    const classification = classifyDeviation({ findings, findingsKinds, priorCorrection })
    const sequence = existing.length + 1
    const request = {
      id: `${issueKey}/diagnosis/${sequence}`,
      issueKey, spaceId: record.spaceId ?? intakeRecord?.spaceId ?? null, repoKey, number,
      sequence, signature, findings, findingsKinds, classification,
      executorSessionId: record.sessionId ?? null,
      status: 'classifying', createdAt: iso(), updatedAt: iso(),
      correction: null, diagnosis: { sessionId: null, verdict: null, attempts: 0, lastAttempt: null }, route: null, escalation: null,
    }
    if (classification.level === 'simple') {
      const target = targetInput?.target ?? null
      const executor = target ? await currentExecutor(task, target) : { ok: false, reason: 'trusted-target-unavailable', sessionId: null }
      const delivered = executor.ok
        ? await deliverTrackedNotice({ request, field: 'correction', sessionId: executor.sessionId, text: correctionNoticeText(request), source: { kind: 'hive-deviation-correction', form: 'notice', summary: '监督偏差纠偏' } })
        : { ...unavailableDelivery(null, executor.reason), sessionId: executor.sessionId ?? null }
      request.correction = delivered
      request.status = delivered.status === 'delivered' ? 'corrected' : 'correction-pending'
      request.updatedAt = iso()
      saveRequest(request)
      return { action: 'correction', status: request.status, reason: request.status === 'corrected' ? null : delivered.error, requestId: request.id, correction: delivered, classification }
    }
    request.status = 'awaiting-diagnosis'
    saveRequest(request)
    return diagnose(request, { task, targetInput })
  }

  const locks = new Map()
  function withIssueLock(issueKey, work) {
    const key = issueKey ?? '__unknown__'
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(work)
    const done = run.then(() => {}, () => {})
    locks.set(key, done)
    return run.finally(() => { if (locks.get(key) === done) locks.delete(key) })
  }
  const observeAnomaly = (input = {}) => withIssueLock(input?.task?.record?.issueKey, () => observeAnomalyInner(input))
  const observeDeviation = (input = {}) => withIssueLock(input?.task?.record?.issueKey, () => observeDeviationInner(input))

  return { store: ledger, observeDeviation, observeAnomaly, requests: () => Object.values(ledger.load().requests), request: id => ledger.load().requests[id] ?? null, temporarySessionIds: () => Object.values(ledger.load().requests).map(item => item?.diagnosis?.sessionId).filter(id => typeof id === 'string' && id !== '') }
}

export default createDiagnosisService
