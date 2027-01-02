// Execution-ticket <-> summary-ticket conversion policy and Git worktree evidence (#213).
// Pure policy plus read-only git inspection: never writes GitHub issues, never grants authority from issue text.
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseIssueReference } from '../github-issue.js'
import { extractAcceptanceChecklist } from '../acceptance-list.js'
import { evaluatePlanSyncReadiness } from '../work-record/delivery-readiness.js'
import { hasActiveResourceWait, hasParticipantResourceHold, hasUnknownResourceWakeReceipt } from '../exclusive-resources.js'

const SPLIT_MARKER_RE = /<!--\s*ghost-hive-executor-split\s+v1\s+parent=([^\s>]+)\s+step=([^\s>]+)\s+key=([^\s>]+)(?:\s+depth=(\d+))?\s*-->/i

/** Parse the hidden marker written into executor-split child issues (#254). */
export function parseSplitMarker(body) {
  const match = SPLIT_MARKER_RE.exec(String(body ?? ''))
  if (!match) return null
  return {
    parentKey: match[1].toLowerCase(),
    stepId: match[2],
    dedupeKey: match[3],
    depth: match[4] ? Number(match[4]) : 1,
  }
}

const defaultExec = promisify(execFile)

/** Canonical check for whether an intake record is summary-only (never executable or auto-woken). */
export function isSummaryIntake(intake) {
  return intake?.role === 'summary'
    || intake?.kindConversion?.state === 'summary'
    || intake?.executableScope === 'summary'
    || intake?.summary === true
}

export class OwnerConvertError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'OwnerConvertError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

const QUESTION = /[？?]|(?:吗|呢)\s*$/
const NEGATIVE_OR_DISCUSSION = /(?:不要|别\s*(?:转|改|恢复|拆)|先别|暂不|暂缓|不得|不可|不能|禁止|未获|未经授权|取消转换|是否|能否|可否|如果|假如|假设|讨论|他说|她说|听说|据说|建议|不必|无需)/
const SUMMARY_PATTERNS = [
  /转为?汇总(?:单|工单|模式)?/,
  /改成汇总(?:单|工单)?/,
  /变(?:为|成)汇总(?:单|工单)?/,
  /\bconvert\b[^.]{0,24}\bsummary\b/i,
  /\bswitch\s+to\s+(?:a\s+)?summary\b/i,
]
const EXECUTION_PATTERNS = [
  /转回执行(?:单|工单)?/,
  /转(?:为|成)执行(?:单|工单)?/,
  /恢复(?:为|成)?执行(?:单|工单)?/,
  /改回执行(?:单|工单)?/,
  /变回执行(?:单|工单)?/,
  /\bconvert\b[^.]{0,24}\bexecution\b/i,
  /\bswitch\s+back\s+to\s+(?:an?\s+)?execution\b/i,
]

/** Parse a direct real-user convert command for the exact target ticket. Model/tool text must never be passed here. */
export function parseOwnerConvertCommand(text, ref) {
  const raw = typeof text === 'string' ? text.trim() : ''
  const base = { kind: 'none', targetKind: null, claimed: false, reason: null }
  if (!raw || !ref?.key) return { ...base, reason: '缺少真实用户消息或目标工单' }
  const targetShort = `${String(ref.owner).toLowerCase()}/${String(ref.repo).toLowerCase()}#${ref.number}`
  const refs = []
  const regex = /(?:https?:\/\/)?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,3})[#/](issues\/)?(\d+)(?![\dA-Za-z])/g
  for (const match of raw.matchAll(regex)) {
    const segments = match[1].split('/')
    const last = segments[segments.length - 1]
    let host = 'github.com'
    let owner = null
    let repo = null
    if (segments.length === 2 && last !== 'issues') {
      ;[owner, repo] = segments
    } else if (segments.length === 3 && last !== 'issues') {
      host = segments[0].toLowerCase()
      owner = segments[1]
      repo = segments[2]
    } else if (segments.length === 4 && last.toLowerCase() === 'issues') {
      host = segments[0].toLowerCase()
      owner = segments[1]
      repo = segments[2]
    }
    if (!owner || !repo || host !== 'github.com') refs.push('invalid-ref:' + match[0].toLowerCase())
    else refs.push(owner.toLowerCase() + '/' + repo.toLowerCase() + '#' + match[3])
  }
  const uniqueRefs = [...new Set(refs)]
  const hasConvertWord = /汇总|执行单|转回|转为|转汇总|convert|summary/i.test(raw)
  const claimed = hasConvertWord && uniqueRefs.length > 0
  if (uniqueRefs.length === 0 || uniqueRefs.some(key => key !== targetShort)) {
    return { kind: 'invalid', targetKind: null, claimed, reason: `转换指令必须点名且只点名目标工单 ${targetShort}` }
  }
  if (QUESTION.test(raw)) return { kind: 'invalid', targetKind: null, claimed: true, reason: '提问或征询不构成转换指令' }
  if (NEGATIVE_OR_DISCUSSION.test(raw)) return { kind: 'invalid', targetKind: null, claimed: true, reason: '否定、条件、讨论或转述语句不构成转换指令' }
  const toSummary = SUMMARY_PATTERNS.some(pattern => pattern.test(raw))
  const toExecution = EXECUTION_PATTERNS.some(pattern => pattern.test(raw))
  if (toSummary === toExecution) {
    return { kind: 'invalid', targetKind: null, claimed: true, reason: toSummary ? '指令同时指向两种转换方向，无法确认' : '用户消息不是明确的执行单/汇总单转换指令' }
  }
  return { kind: 'convert', targetKind: toSummary ? 'summary' : 'execution', claimed: true, reason: null }
}

function canonicalPath(dir) {
  try { return fs.realpathSync(dir) } catch { return null }
}

function parsePorcelain(text) {
  const files = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    let p = line.slice(3).trim()
    if (p.includes(' -> ')) p = p.split(' -> ').at(-1)
    if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1)
    if (p) files.push({ status: line.slice(0, 2).trim() || 'M', path: p })
  }
  return files
}

/** Read-only inspection of a real Git worktree: branch, HEAD, commits since base, and uncommitted/untracked files. */
export async function inspectWorktreeEvidence({ worktreePath, baseCommit = null, baseRef = null, exec = defaultExec, now = new Date() } = {}) {
  const fail = detail => new OwnerConvertError('OWNER_CONVERT_WORKTREE_UNVERIFIED', `无法核实真实 Git 工作树（${worktreePath ?? '未记录路径'}）${detail ? '：' + detail : ''}，不能假定无成果或干净现场。`)
  if (typeof worktreePath !== 'string' || !worktreePath.trim()) throw fail('未找到工作树路径记录')
  const canonical = canonicalPath(worktreePath)
  if (!canonical || !fs.existsSync(canonical)) throw fail('路径不存在')
  const run = async args => {
    try {
      const res = await exec('git', ['-C', canonical, ...args], { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })
      if (res && typeof res === 'object' && typeof res.code === 'number' && res.code !== 0) throw new Error(String(res.stderr || res.code))
      return String(typeof res === 'string' ? res : (res?.stdout ?? ''))
    } catch (error) {
      throw fail(String(error?.stderr || error?.message || error).trim().slice(0, 200))
    }
  }
  const inside = await run(['rev-parse', '--is-inside-work-tree'])
  if (inside.trim() !== 'true') throw fail('该路径不是 Git 工作树')
  const head = (await run(['rev-parse', 'HEAD'])).trim()
  const branchRaw = (await run(['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  let resolvedBase = baseCommit ?? null
  if (resolvedBase) {
    try {
      await run(['rev-parse', '--verify', `${resolvedBase}^{commit}`])
    } catch {
      resolvedBase = null
    }
  }
  const logArgs = resolvedBase ? ['log', '--reverse', '--format=%H%x09%s', `${resolvedBase}..HEAD`] : ['log', '-n', '30', '--format=%H%x09%s']
  const logText = (await run(logArgs)).trim()
  const commits = logText ? logText.split('\n').filter(Boolean).map(line => {
    const tab = line.indexOf('\t')
    return tab > 0 ? { sha: line.slice(0, tab), subject: line.slice(tab + 1) } : { sha: line, subject: '' }
  }) : []
  let committedFiles = []
  if (resolvedBase && commits.length > 0) {
    const diffText = (await run(['diff', '--name-only', `${resolvedBase}..HEAD`])).trim()
    committedFiles = diffText ? [...new Set(diffText.split('\n').map(item => item.trim()).filter(Boolean))].sort() : []
  }
  const statusText = await run(['status', '--porcelain=v1', '-uall'])
  const uncommitted = parsePorcelain(statusText)
  return {
    worktreePath: canonical,
    branch: branchRaw === 'HEAD' ? null : branchRaw,
    head,
    baseCommit: resolvedBase,
    baseRef: baseRef ?? null,
    commits,
    committedCount: commits.length,
    committedFiles,
    uncommitted,
    uncommittedCount: uncommitted.length,
    dirty: uncommitted.length > 0,
    inspectedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  }
}

/** Check that the original execution has settled and will not overlap child execution or redispatch. */
export function evaluateExecutionQuiescence({ execution, nativeState = null, allowHeldSeat = false } = {}) {
  if (!execution) return { settled: true, code: null, reason: null }
  const latestSeat = Array.isArray(execution.seats) && execution.seats.length ? execution.seats.at(-1) : null
  if (!allowHeldSeat && latestSeat?.status === 'held') {
    return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: `原执行席位 ${latestSeat.id ?? ''} 仍为 held 占用状态，尚未停稳释放；拒绝转换以免重叠执行。` }
  }
  const latestDelivery = Array.isArray(execution.deliveries) && execution.deliveries.length ? execution.deliveries.at(-1) : null
  if (latestDelivery && ['unknown', 'requested', 'pending'].includes(latestDelivery.status)) {
    return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: `原执行最近一次投递状态为 ${latestDelivery.status}，结果未核实停稳，拒绝转换。` }
  }
  if (nativeState) {
    if (nativeState.error) return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: `无法读取原执行原生会话状态：${nativeState.error}` }
    if (nativeState.running === true || (nativeState.queue?.length ?? 0) > 0 || (nativeState.pendingInput?.length ?? 0) > 0) {
      return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: '原执行原生会话仍在运行或存在排队消息/待答输入，尚未停稳。' }
    }
  }
  return { settled: true, code: null, reason: null }
}

/** Collect direct children of targetKey from plan items and intake hierarchy links, classifying cancelled vs active. */
export function collectSummaryChildren({ intakeRecords = [], targetKey, githubSubIssues = [] } = {}) {
  const records = Array.isArray(intakeRecords) ? intakeRecords : []
  const byKeyRecord = new Map(records.map(r => [`${r.repoKey}#${r.number}`, r]))
  const planMap = new Map()
  for (const root of records) {
    for (const item of root?.plan?.items ?? []) {
      if (!item?.key || item.key === targetKey) continue
      const directParent = byKeyRecord.get(item.key)?.directParentKey ?? item.directParentKey ?? item.parentKey
      const isChild = directParent === targetKey
      if (!isChild) continue
      const existing = planMap.get(item.key)
      if (!existing || (item.included === true && item.cancelled !== true && !(existing.included === true && existing.cancelled !== true))) {
        planMap.set(item.key, item)
      }
    }
  }
  const keys = new Set(planMap.keys())
  for (const r of records) {
    const key = `${r.repoKey}#${r.number}`
    if (key === targetKey) continue
    if (r.directParentKey === targetKey || (!r.directParentKey && r.parentKey === targetKey && r.role !== 'root')) keys.add(key)
  }
  const all = []
  const cancelledChildKeys = []
  const closedDeliveredKeys = []
  const activeChildKeys = []
  for (const key of [...keys].sort()) {
    const item = planMap.get(key) ?? null
    const cr = byKeyRecord.get(key) ?? null
    const itemNotCompletedClose = item ? (CANCELLED_CLOSE_REASONS.has(String(item.closeReason ?? '').toUpperCase()) || item.countedAsCompleted === false) : false
    const recordNotCompletedClose = CANCELLED_CLOSE_REASONS.has(String(cr?.scope?.closeReason ?? '').toUpperCase()) || cr?.scope?.countedAsCompleted === false
    const itemCancelled = item ? (item.included === false || item.cancelled === true || itemNotCompletedClose) : false
    const recordCancelled = cr?.scope?.state === 'cancelled' || recordNotCompletedClose
    const stillActiveInOtherRoot = records.some(other => {
      if (!other?.plan || (other.repoKey + '#' + other.number) === targetKey) return false
      return (other.plan.items ?? []).some(i => i.key === key && i.included === true && i.cancelled !== true)
    })
    const cancelled = !stillActiveInOtherRoot && (recordCancelled || itemCancelled || (cr === null && item === null))
    const closed = item?.state === 'CLOSED' || cr?.issueState === 'CLOSED'
    const delivered = Boolean(cr?.closeReceipt)
    const entry = { key, title: item?.title ?? cr?.title ?? null, cancelled, closed, delivered, parentKey: cr?.directParentKey ?? item?.directParentKey ?? item?.parentKey ?? cr?.parentKey ?? null }
    all.push(entry)
    if (cancelled) cancelledChildKeys.push(key)
    else if (closed || delivered) closedDeliveredKeys.push(key)
    else activeChildKeys.push(key)
  }
  const canonicalSubKey = value => {
    if (!value) return null
    const s = String(value)
    return s.startsWith('github.com/') ? s : 'github.com/' + s
  }
  for (const sub of Array.isArray(githubSubIssues) ? githubSubIssues : []) {
    const rawKey = sub?.key ?? (sub?.repoKey && sub?.number ? `${sub.repoKey}#${sub.number}` : null)
    const subKey = canonicalSubKey(rawKey)
    if (!subKey || sub?.state === 'CLOSED') continue
    const local = all.find(entry => entry.key === subKey)
    if (!local || (!local.cancelled && !local.closed)) {
      if (!activeChildKeys.includes(subKey)) activeChildKeys.push(subKey)
    }
  }
  return { all, cancelledChildKeys, closedDeliveredKeys, activeChildKeys }
}

/** Build the remaining-only redispatch instruction: delivered commits never redone, cancelled children never revived. */
export function planRemainingWork({ record, worktreeBaseline = null, currentGit = null, children = { cancelledChildKeys: [], closedDeliveredKeys: [] } } = {}) {
  const baselineCommits = Array.isArray(worktreeBaseline?.commits) ? worktreeBaseline.commits : []
  const currentCommits = Array.isArray(currentGit?.commits) ? currentGit.commits : null
  const completedCommitDetails = currentCommits ?? baselineCommits
  const completedCommits = [...new Set(completedCommitDetails.map(c => c.sha))]
  const baselineUncommittedFiles = [...new Set((worktreeBaseline?.uncommitted ?? []).map(u => u.path))]
  const preservedUncommittedFiles = [...new Set((currentGit ? currentGit.uncommitted : (worktreeBaseline?.uncommitted ?? [])).map(u => u.path))]
  const cancelledChildKeys = [...(children.cancelledChildKeys ?? [])]
  const excludedDeliveredChildKeys = [...(children.closedDeliveredKeys ?? [])]
  const originalStartRequested = record?.kindConversion?.originalStartRequested ?? (record?.startIntent?.requested === true)
  const commitText = completedCommits.length
    ? `以下已提交成果（${completedCommits.join(', ')}）已完成，禁止重做：`
    : '原单此前已交付或已提交的成果（如有）禁止重做；'
  const dirtyText = preservedUncommittedFiles.length
    ? `工作树中已保留的未提交改动（${preservedUncommittedFiles.join(', ')}）属于既有现场，请先核实复用，不要丢弃或推倒重来。`
    : '保留原工作树现场与分支，不丢弃既有改动。'
  const childText = cancelledChildKeys.length
    ? `已取消子单 ${cancelledChildKeys.join('、')} 全部作废，禁止复活、重新派发或重复实现其已交付部分。`
    : '子单范围已全部取消，不得复活已取消子单。'
  const instruction = '本单由汇总单转回执行单，所有子单均已取消，仅执行原需求与验收标准中尚未交付的剩余工作。' + commitText + dirtyText + childText
  return {
    completedCommits,
    completedCommitDetails,
    baselineUncommittedFiles,
    preservedUncommittedFiles,
    cancelledChildKeys,
    neverReviveChildKeys: [...cancelledChildKeys],
    excludedDeliveredChildKeys,
    preservedWorktreePath: currentGit?.worktreePath ?? worktreeBaseline?.worktreePath ?? null,
    originalStartRequested,
    instruction,
  }
}

/** Verify that no other active execution ticket claims the same preserved worktree. */
export function findWorktreeOverlaps({ intakeRecords = [], executionStore = null, targetKey, worktreePath = null } = {}) {
  if (!worktreePath) return { overlappingOwners: [], checkedWorktreePath: null }
  const canonical = canonicalPath(worktreePath)
  if (!canonical) return { overlappingOwners: [], checkedWorktreePath: worktreePath }
  const overlappingOwners = []
  for (const r of intakeRecords) {
    const key = `${r?.repoKey}#${r?.number}`
    if (!r || key === targetKey) continue
    if (r.role === 'summary' || r.scope?.state === 'cancelled') continue
    const otherExec = executionStore?.getByIssue?.(r.repoKey, r.number) ?? null
    const otherPath = otherExec?.worktreePath ?? r.worktreePath ?? null
    if (!otherPath || canonicalPath(otherPath) !== canonical) continue
    const held = otherExec?.seats?.at(-1)?.status === 'held'
    if (held || r.startIntent?.requested === true) overlappingOwners.push(key)
  }
  return { overlappingOwners: [...new Set(overlappingOwners)].sort(), checkedWorktreePath: canonical }
}

const CANCELLED_CLOSE_REASONS = new Set(['NOT_PLANNED', 'DUPLICATE'])
const normalizeText = value => String(value ?? '').trim().replace(/\s+/g, ' ')
const safeParseRef = value => {
  if (typeof value !== 'string' || !value.trim()) return null
  try { return parseIssueReference(value.trim()) } catch { return null }
}

export function findUnresolvedPendingSplits({ ref, record, rootRecord }) {
  const committed = new Set()
  for (const source of [rootRecord, record]) {
    for (const entry of Array.isArray(source?.plan?.ownerSplits) ? source.plan.ownerSplits : []) {
      if (entry?.parentKey !== ref.key) continue
      const stepId = entry?.splitMeta?.originPlanStepId
      const dedupeKey = entry?.splitMeta?.dedupeKey
      if (stepId && dedupeKey) committed.add(`${stepId}\0${dedupeKey}`)
    }
  }
  const latestSplits = new Map()
  const latestReplaces = new Map()
  const activities = [
    ...(Array.isArray(rootRecord?.activity) ? rootRecord.activity : []),
    ...(record && record.id !== rootRecord?.id && Array.isArray(record?.activity) ? record.activity : []),
  ]
  for (const entry of activities) {
    const d = entry?.detail
    if (!d || d.parentKey !== ref.key) continue
    if (entry.type === 'executor-split-pending') {
      if (!d.stepId || !d.dedupeKey) continue
      latestSplits.set(`${d.stepId}\0${d.dedupeKey}`, d)
    } else if (entry.type === 'split-replace-pending') {
      if (!d.oldKey || !d.stepId || !d.dedupeKey) continue
      latestReplaces.set(`${d.parentKey}\0${d.oldKey}\0${d.stepId}\0${d.dedupeKey}`, d)
    }
  }
  const unresolved = []
  for (const [key, detail] of latestSplits.entries()) {
    if (detail.stage === 'create-not-sent') continue
    if (committed.has(key)) continue
    unresolved.push({ kind: 'executor-split', stepId: detail.stepId, dedupeKey: detail.dedupeKey, stage: detail.stage ?? 'unknown', childKey: detail.childKey ?? null })
  }
  for (const detail of latestReplaces.values()) {
    if (detail.stage === 'create-not-sent' || detail.stage === 'completed') continue
    unresolved.push({ kind: 'split-replace', stepId: detail.stepId, oldKey: detail.oldKey, dedupeKey: detail.dedupeKey, stage: detail.stage ?? 'unknown', childKey: detail.childKey ?? null })
  }
  return unresolved
}

/** Collect split links and remaining un-handed-off steps from a parsed unique plan. */
export function collectPlanHandoverState(plan, ref) {
  const completedSteps = []
  const cancelledSteps = []
  const handedOverSteps = []
  const remainingSteps = []
  const splitLinks = new Map()
  const recordSplitLink = (node, originIds = []) => {
    const linkRef = safeParseRef(node?.link)
    if (!linkRef || linkRef.repoKey !== ref.repoKey || linkRef.key === ref.key) {
      remainingSteps.push({ id: node.id, title: node.title, status: node.status, reason: 'split-link-invalid', link: node.link ?? null })
      return false
    }
    const existing = splitLinks.get(linkRef.key) ?? { key: linkRef.key, ref: linkRef, stepIds: [], originStepIds: [], scopes: [] }
    existing.scopes.push([node.id, ...originIds])
    if (!existing.stepIds.includes(node.id)) existing.stepIds.push(node.id)
    for (const originId of originIds) {
      if (originId && !existing.originStepIds.includes(originId)) existing.originStepIds.push(originId)
    }
    splitLinks.set(linkRef.key, existing)
    handedOverSteps.push({ id: node.id, title: node.title, link: linkRef.key })
    return true
  }
  const walk = (nodes, originIds = []) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const children = Array.isArray(node?.children) ? node.children : []
      if (node.requirement === 'required' && (node.status === 'cancelled' || (node.status === 'split' && node.responsibility === 'parent'))) {
        remainingSteps.push({ id: node.id, title: node.title, status: node.status, reason: 'required-acceptance-not-handed-over' })
        continue
      }
      if (node.status === 'split') {
        recordSplitLink(node, originIds)
        if (children.length > 0) walk(children, [...originIds, node.id])
        continue
      }
      if (children.length > 0) {
        if (node.status === 'cancelled') {
          if (!String(node.reason ?? '').trim()) remainingSteps.push({ id: node.id, title: node.title, status: 'cancelled', reason: 'cancelled-without-reason' })
          else cancelledSteps.push({ id: node.id, title: node.title, reason: String(node.reason).trim() })
          continue
        }
        if (node.status === 'blocked' || node.status === 'failed') {
          remainingSteps.push({ id: node.id, title: node.title, status: node.status, reason: node.blocker ?? node.reason ?? node.status })
        }
        walk(children, originIds)
        continue
      }
      if (node.status === 'completed') {
        completedSteps.push({ id: node.id, title: node.title })
      } else if (node.status === 'cancelled') {
        if (!String(node.reason ?? '').trim()) remainingSteps.push({ id: node.id, title: node.title, status: 'cancelled', reason: 'cancelled-without-reason' })
        else cancelledSteps.push({ id: node.id, title: node.title, reason: String(node.reason).trim() })
      } else {
        remainingSteps.push({ id: node.id, title: node.title, status: node.status ?? 'unknown', reason: node.blocker ?? node.reason ?? 'not-handed-over' })
      }
    }
  }
  walk(plan?.steps, [])
  return { completedSteps, cancelledSteps, handedOverSteps, remainingSteps, splitLinks }
}

const UNSETTLED_WORK_RECORD_STATUSES = new Set(['deferred', 'writing', 'unverified'])

function collectWorkRecordBlockers({ workStore = null, ref, spaceId = null, planSync = null }) {
  const pending = []
  const seenKeys = new Set()
  const addPending = entry => {
    const key = [entry.kind, entry.recordKey ?? '', entry.status].join('\0')
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    pending.push(entry)
  }
  const syncResult = planSync ?? (workStore ? evaluatePlanSyncReadiness({ workStore, references: [ref.key], spaceId }) : null)
  if (syncResult && Array.isArray(syncResult.pending)) {
    for (const item of syncResult.pending) addPending(item)
  }
  if (workStore && typeof workStore.list === 'function') {
    const rows = workStore.list({ issueKey: ref.key })
    const scoped = (Array.isArray(rows) ? rows : []).filter(rec => !spaceId || rec?.spaceId === spaceId)
    for (const rec of scoped) {
      if (Array.isArray(rec?.pendingParticipantReports) && rec.pendingParticipantReports.length > 0) {
        addPending({
          kind: 'participant-report-pending',
          reference: ref.key,
          node: rec.node ?? 'plan',
          status: 'deferred',
          recordKey: rec.workKey ?? null,
          gap: '存在尚未同步合并的离线参与结果上报（' + rec.pendingParticipantReports.length + ' 条）。',
        })
      }
      if (UNSETTLED_WORK_RECORD_STATUSES.has(rec?.status)) {
        addPending({
          kind: rec?.kind === 'plan' || rec?.node === 'plan' ? 'issue-plan' : 'work-record',
          reference: ref.key,
          node: rec.node ?? 'execution',
          status: rec.status,
          recordKey: rec.workKey ?? null,
          gap: rec.gap?.message ?? ('工作记录尚未同步或回执未核实（' + rec.status + '）。'),
        })
      } else if ((rec?.kind === 'plan' || rec?.node === 'plan') && (rec.pendingPlan?.plan || rec.pendingWrite === true)) {
        addPending({
          kind: 'issue-plan', reference: ref.key, node: 'plan', status: 'unverified',
          recordKey: rec.workKey ?? null, gap: '执行计划仍有待写内容或未核实回执。',
        })
      }
    }
  }
  return { ready: pending.length === 0, pending }
}

function indexPlanNodesById(steps) {
  const byId = new Map()
  const walk = nodes => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (node?.id) byId.set(node.id, node)
      if (Array.isArray(node?.children) && node.children.length > 0) walk(node.children)
    }
  }
  walk(steps)
  return byId
}

function collectIssueResourceBlockers({ exclusiveResourceStore = null, ref, spaceId = null }) {
  if (!exclusiveResourceStore || typeof exclusiveResourceStore.listActive !== 'function') return []
  let active
  try {
    active = exclusiveResourceStore.listActive()
  } catch {
    return [{
      kind: 'exclusive-resource-unreadable',
      reference: ref.key,
      status: 'unknown',
      gap: '独占资源台账不可读，无法确认已释放全部资源或等待，禁止转为纯汇总。',
    }]
  }
  if (!Array.isArray(active)) {
    return [{
      kind: 'exclusive-resource-unreadable',
      reference: ref.key,
      status: 'unknown',
      gap: '独占资源台账返回异常，无法确认已释放全部资源或等待，禁止转为纯汇总。',
    }]
  }
  const pending = []
  for (const entry of active) {
    if (!entry || entry.issueKey !== ref.key) continue
    if (spaceId && entry.spaceId && entry.spaceId !== spaceId) continue
    if (entry.status !== 'held' && entry.status !== 'waiting') continue
    pending.push({
      kind: 'exclusive-resource-active',
      reference: ref.key,
      requestId: entry.requestId ?? null,
      sessionId: entry.sessionId ?? null,
      ownerKind: entry.ownerKind ?? null,
      status: entry.status,
      gap: entry.status === 'held'
        ? ('工单仍持有独占资源（' + (entry.requestId ?? 'unknown') + '），禁止转为纯汇总。')
        : ('工单仍有独占资源排队请求（' + (entry.requestId ?? 'unknown') + '），禁止转为纯汇总。'),
    })
  }
  return pending
}

function collectParticipationBlockers({ participation = null, parentPlan = null, ref, spaceId = null, exclusiveResourceStore = null }) {
  if (!participation || typeof participation !== 'object') return { ready: true, pending: [] }
  const pending = []
  if (Array.isArray(participation.pendingReports) && participation.pendingReports.length > 0) {
    pending.push({
      kind: 'participation-pending-reports',
      reference: ref.key,
      status: 'deferred',
      count: participation.pendingReports.length,
      gap: '参与台账存在尚未同步合并的结果上报（' + participation.pendingReports.length + ' 条）。',
    })
  }
  const planIndex = indexPlanNodesById(parentPlan?.steps)
  for (const assignment of Array.isArray(participation.assignments) ? participation.assignments : []) {
    if (!assignment) continue
    const id = assignment.assignmentId ?? assignment.sessionId ?? assignment.label ?? 'unknown'
    const stepIds = Array.isArray(assignment.stepIds) ? assignment.stepIds : []
    if (hasUnknownResourceWakeReceipt(assignment)) {
      pending.push({
        kind: 'participation-resource-receipt-unknown',
        reference: ref.key,
        assignmentId: id,
        status: 'unknown',
        stepIds,
        gap: '参与者仍有未确认的独占资源唤醒回执（' + id + '），禁止转为纯汇总。',
      })
    }
    if (hasActiveResourceWait(assignment)) {
      pending.push({
        kind: 'participation-resource-wait-active',
        reference: ref.key,
        assignmentId: id,
        status: 'waiting',
        stepIds,
        gap: '参与者仍有未消费的独占资源等待（' + id + '），禁止转为纯汇总。',
      })
    }
    if (hasParticipantResourceHold(assignment, { exclusiveResourceStore, issueKey: ref.key, spaceId, includeWaiting: true })) {
      if (!hasUnknownResourceWakeReceipt(assignment)) {
        pending.push({
          kind: 'participation-resource-active',
          reference: ref.key,
          assignmentId: id,
          status: 'held',
          stepIds,
          gap: '参与者仍持有或排队独占资源（' + id + '），禁止转为纯汇总。',
        })
      }
    }
    if (assignment.status === 'cancelled' || assignment.status === 'dispatch-failed') continue
    if (assignment.status === 'assigned' || assignment.status === 'dispatch-unknown') {
      pending.push({
        kind: 'participation-in-flight',
        reference: ref.key,
        assignmentId: id,
        status: assignment.status,
        stepIds,
        gap: assignment.status === 'dispatch-unknown'
          ? ('参与派单回执未核实（' + id + '），不能转纯汇总。')
          : ('参与职责尚未交还（' + id + '，步骤：' + (stepIds.join('、') || '未知') + '）。'),
      })
      continue
    }
    if (assignment.status === 'reported') {
      const reportedByStep = new Map(
        (Array.isArray(assignment.lastReport?.steps) ? assignment.lastReport.steps : [])
          .filter(s => s?.id)
          .map(s => [s.id, s.status]),
      )
      if (stepIds.length === 0) {
        pending.push({
          kind: 'participation-unreconciled',
          reference: ref.key,
          assignmentId: id,
          status: assignment.status,
          stepIds,
          gap: '参与分配缺少步骤范围，无法核实完整回报（' + id + '）。',
        })
        continue
      }
      for (const stepId of stepIds) {
        const live = planIndex.get(stepId) ?? null
        const liveSettled = live && (live.status === 'completed' || live.status === 'split' || (live.status === 'cancelled' && Boolean(String(live.reason ?? '').trim())))
        const hasReported = reportedByStep.has(stepId)
        const reportedStatus = hasReported ? (reportedByStep.get(stepId) ?? null) : null
        const reportComplete = Boolean(hasReported && reportedStatus)
        const reportMatchesLive = Boolean(reportComplete && live && (live.status === reportedStatus || (live.status === 'split' && reportedStatus === 'completed')))
        if (!reportComplete || !liveSettled || !reportMatchesLive) {
          pending.push({
            kind: 'participation-unreconciled',
            reference: ref.key,
            assignmentId: id,
            status: assignment.status,
            stepIds: [stepId],
            gap: !reportComplete
              ? ('参与上报缺少步骤 ' + stepId + ' 的完整回报，不能仅凭线上计划勾选代替。')
              : ('参与上报步骤 ' + stepId + ' 尚未与线上计划核对收口（计划：' + (live?.status ?? '缺失') + '，上报：' + reportedStatus + '）。'),
          })
        }
      }
    } else {
      pending.push({
        kind: 'participation-active',
        reference: ref.key,
        assignmentId: id,
        status: String(assignment.status ?? 'unknown'),
        stepIds,
        gap: '存在未结清的参与职责（' + id + ':' + String(assignment.status ?? 'unknown') + '）。',
      })
    }
  }
  return { ready: pending.length === 0, pending }
}

/**
 * Strictly verify whether all actual execution work of a ticket has been handed
 * off to verified same-repo child recipients (#256). Partial handovers stay
 * executable; issues are never auto-closed.
 */
export function evaluateCompleteHandover({
  ref, record = null, rootRecord = null, parentIssue = null, parentPlan = null,
  planStatus = 'unique', childIssuesByKey = new Map(), intakeRecords = [], handover = null,
  workStore = null, spaceId = null, planSync = null, participation = null, exclusiveResourceStore = null,
} = {}) {
  if (!parentIssue || parentIssue.bodyTruncated === true || typeof parentIssue.state !== 'string') {
    return { complete: false, partial: false, code: 'OWNER_CONVERT_GITHUB_UNVERIFIED', reason: '原单 GitHub 信息不完整或正文被截断，无法核实全部移交。', missing: ['parent-issue'] }
  }
  if (parentIssue.state === 'CLOSED') {
    return { complete: false, partial: false, code: 'OWNER_CONVERT_ISSUE_CLOSED', reason: ref.key + ' 在 GitHub 已关闭，不能转为汇总单。', missing: ['parent-open'] }
  }
  const parentSubList = Array.isArray(parentIssue.subIssues) ? parentIssue.subIssues : []
  if (parentIssue.subIssuesTruncated === true || (Number.isSafeInteger(parentIssue.subIssuesTotal) && parentIssue.subIssuesTotal > parentSubList.length)) {
    return { complete: false, partial: false, code: 'OWNER_CONVERT_GITHUB_UNVERIFIED', reason: '原单 GitHub 子单列表未完整读取，无法核实全部移交。', missing: ['sub-issues-complete'] }
  }
  const unresolvedSplits = findUnresolvedPendingSplits({ ref, record, rootRecord })
  if (unresolvedSplits.length > 0) {
    const labels = unresolvedSplits.map(u => u.kind === 'split-replace' ? (u.oldKey + ':' + u.stage) : (u.stepId + ':' + u.stage))
    return { complete: false, partial: true, code: 'OWNER_CONVERT_SPLIT_PENDING', reason: '存在尚未核实结果的拆分或替换请求（' + labels.join('、') + '），请先对账后再核实移交。', missing: unresolvedSplits.map(u => u.kind === 'split-replace' ? u.oldKey : u.stepId), remainingSteps: unresolvedSplits }
  }
  const workRecordCheck = collectWorkRecordBlockers({ workStore, ref, spaceId, planSync })
  if (!workRecordCheck.ready) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_WORK_RECORD_PENDING',
      reason: '工作记录或计划同步存在未结清项，禁止转为纯汇总：' + workRecordCheck.pending.map(p => (p.recordKey ?? p.node ?? p.kind) + '(' + p.status + ')').join('、'),
      missing: workRecordCheck.pending.map(p => p.recordKey ?? p.kind),
      pending: workRecordCheck.pending,
    }
  }
  if (planStatus !== 'unique' || !parentPlan || parentPlan.valid !== true || (parentPlan.checkboxMismatches?.length ?? 0) > 0 || !Array.isArray(parentPlan.steps) || parentPlan.steps.length === 0) {
    return { complete: false, partial: false, code: 'OWNER_CONVERT_PLAN_UNVERIFIED', reason: '原单缺少唯一且有效的执行计划评论，无法逐项核实全部移交。', missing: ['unique-plan'] }
  }
  const participationCheck = collectParticipationBlockers({ participation, parentPlan, ref, spaceId, exclusiveResourceStore })
  if (!participationCheck.ready) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_PARTICIPATION_PENDING',
      reason: '存在未交还或未收口的参与职责，禁止转为纯汇总：' + participationCheck.pending.map(p => (p.assignmentId ?? p.kind) + '(' + p.status + ')').join('、'),
      missing: participationCheck.pending.flatMap(p => Array.isArray(p.stepIds) && p.stepIds.length > 0 ? p.stepIds : [p.assignmentId ?? p.kind]),
      pending: participationCheck.pending,
    }
  }
  const issueResourceBlockers = collectIssueResourceBlockers({ exclusiveResourceStore, ref, spaceId })
  if (issueResourceBlockers.length > 0) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_RESOURCE_ACTIVE',
      reason: '存在未释放的独占资源、等待请求或不可读资源台账，禁止转为纯汇总：' + issueResourceBlockers.map(p => (p.requestId ?? p.kind) + '(' + p.status + ')').join('、'),
      missing: issueResourceBlockers.map(p => p.requestId ?? p.kind),
      pending: issueResourceBlockers,
    }
  }
  const planState = collectPlanHandoverState(parentPlan, ref)
  if (planState.remainingSteps.length > 0) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_PARTIAL_HANDOVER',
      reason: '原单仍有未移交或未确认的计划步骤（' + planState.remainingSteps.map(s => s.id + ':' + s.status).join('、') + '），保留开发职责。',
      remainingSteps: planState.remainingSteps,
      missing: planState.remainingSteps.map(s => s.id),
    }
  }
  if (planState.splitLinks.size === 0) {
    return {
      complete: false, partial: false, code: 'OWNER_CONVERT_NO_RECIPIENTS',
      reason: '未核实到任何已移交的接收子单，不能将原单转为汇总单（亦不会自动结单）。',
      remainingSteps: [], missing: ['recipients'],
    }
  }
  const scopeSpaceId = rootRecord?.spaceId ?? record?.spaceId ?? null
  const scopedRecords = (Array.isArray(intakeRecords) ? intakeRecords : []).filter(r => !scopeSpaceId || !r?.spaceId || r.spaceId === scopeSpaceId)
  const recordsByKey = new Map(scopedRecords.map(r => [`${r.repoKey}#${r.number}`, r]))
  const planItemByKey = new Map()
  const orderedPlanLists = [
    ...(Array.isArray(rootRecord?.plan?.items) ? [rootRecord.plan.items] : []),
    ...scopedRecords.filter(r => r?.id !== rootRecord?.id && Array.isArray(r?.plan?.items)).map(r => r.plan.items),
  ]
  for (const items of orderedPlanLists) {
    for (const item of items) {
      if (item?.key && !planItemByKey.has(item.key)) planItemByKey.set(item.key, item)
    }
  }
  const isCancelledChild = (key, issue) => {
    const local = recordsByKey.get(key) ?? null
    if (local?.scope?.state === 'cancelled' || local?.cancelled === true || CANCELLED_CLOSE_REASONS.has(String(local?.scope?.closeReason ?? '').toUpperCase()) || local?.scope?.countedAsCompleted === false) return true
    const item = planItemByKey.get(key) ?? null
    if (item && (item.cancelled === true || item.included === false || CANCELLED_CLOSE_REASONS.has(String(item.closeReason ?? '').toUpperCase()) || item.countedAsCompleted === false)) return true
    if (issue?.state === 'CLOSED' && CANCELLED_CLOSE_REASONS.has(String(issue.stateReason ?? '').toUpperCase())) return true
    return false
  }
  const recordedSplitsByChildKey = new Map()
  for (const source of [rootRecord, record]) {
    for (const entry of Array.isArray(source?.plan?.ownerSplits) ? source.plan.ownerSplits : []) {
      if (entry?.parentKey !== ref.key || !entry?.key) continue
      recordedSplitsByChildKey.set(entry.key, entry)
    }
  }
  const parentSubKeys = new Set((Array.isArray(parentIssue.subIssues) ? parentIssue.subIssues : []).filter(sub => sub?.repoKey === ref.repoKey && sub?.key).map(sub => sub.key))
  const recipients = []
  const badRecipients = []
  const expectedOriginByChild = new Map()
  for (const [childKey, info] of [...planState.splitLinks.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const childIssue = childIssuesByKey.get(childKey) ?? null
    if (!childIssue) { badRecipients.push({ key: childKey, reason: 'child-unreadable' }); continue }
    if (childIssue.repoKey !== ref.repoKey || childKey === ref.key) { badRecipients.push({ key: childKey, reason: 'cross-repo-or-self' }); continue }
    if (!parentSubKeys.has(childKey)) { badRecipients.push({ key: childKey, reason: 'missing-parent-to-child-link' }); continue }
    if (childIssue.parent?.key !== ref.key) { badRecipients.push({ key: childKey, reason: 'missing-child-to-parent-link' }); continue }
    const childRecord = recordsByKey.get(childKey)
    if (childRecord?.directParentKey && childRecord.directParentKey !== ref.key) { badRecipients.push({ key: childKey, reason: 'direct-parent-mismatch' }); continue }
    if (isCancelledChild(childKey, childIssue)) {
      const replacedBy = planItemByKey.get(childKey)?.replacementKey ?? childRecord?.scope?.replacementKey ?? null
      badRecipients.push({ key: childKey, reason: replacedBy ? ('child-replaced:' + replacedBy) : 'child-cancelled' })
      continue
    }
    const splitMarker = parseSplitMarker(childIssue.body)
    if (splitMarker) {
      if (splitMarker.parentKey !== ref.key) { badRecipients.push({ key: childKey, reason: 'split-marker-parent-mismatch' }); continue }
      if (!info.scopes.every(scope => scope.includes(splitMarker.stepId))) { badRecipients.push({ key: childKey, reason: 'split-marker-step-mismatch' }); continue }
    }
    const recordedSplit = recordedSplitsByChildKey.get(childKey) ?? null
    const recordedParent = recordedSplit?.splitMeta?.originTicketKey ?? null
    const recordedOrigin = recordedSplit?.splitMeta?.originPlanStepId ?? null
    if (recordedParent && recordedParent !== ref.key) { badRecipients.push({ key: childKey, reason: 'recorded-split-parent-mismatch' }); continue }
    if (recordedOrigin && !info.scopes.every(scope => scope.includes(recordedOrigin))) { badRecipients.push({ key: childKey, reason: 'recorded-split-step-mismatch' }); continue }
    if (splitMarker && recordedOrigin && splitMarker.stepId !== recordedOrigin) { badRecipients.push({ key: childKey, reason: 'split-origin-conflict' }); continue }
    const expectedOrigin = recordedOrigin ?? splitMarker?.stepId ?? null
    if (expectedOrigin) expectedOriginByChild.set(childKey, expectedOrigin)
    recipients.push({
      key: childKey, url: childIssue.url ?? info.ref.url, title: childIssue.title ?? null,
      state: childIssue.state, stateReason: childIssue.stateReason ?? null,
      stepIds: [...info.stepIds],
      ...(info.originStepIds?.length ? { originStepIds: [...info.originStepIds] } : {}),
      ...(expectedOrigin ? { originPlanStepId: expectedOrigin } : {}),
      parentLinkVerified: true, childParentVerified: true,
    })
  }
  if (badRecipients.length > 0) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED',
      reason: '部分接收子单未通过双向归属、拆分范围或有效状态核实：' + badRecipients.map(r => r.key + '(' + r.reason + ')').join('、'),
      missing: badRecipients.map(r => r.key),
    }
  }
  const unaccounted = []
  const seenUnaccounted = new Set()
  for (const sub of Array.isArray(parentIssue.subIssues) ? parentIssue.subIssues : []) {
    if (!sub?.key || sub.repoKey !== ref.repoKey || planState.splitLinks.has(sub.key)) continue
    const childIssue = childIssuesByKey.get(sub.key) ?? sub
    if (isCancelledChild(sub.key, childIssue)) continue
    if (!seenUnaccounted.has(sub.key)) { seenUnaccounted.add(sub.key); unaccounted.push(sub.key) }
  }
  for (const [childKey] of recordedSplitsByChildKey.entries()) {
    if (planState.splitLinks.has(childKey)) continue
    const childIssue = childIssuesByKey.get(childKey) ?? null
    if (isCancelledChild(childKey, childIssue)) continue
    if (!seenUnaccounted.has(childKey)) { seenUnaccounted.add(childKey); unaccounted.push(childKey) }
  }
  const resolveReplacementTarget = (startKey, originKey = null) => {
    let current = startKey
    const seen = originKey ? new Set([originKey]) : new Set()
    while (current) {
      if (seen.has(current)) return { key: current, cycle: true }
      seen.add(current)
      const item = planItemByKey.get(current) ?? null
      const nextKey = item?.replacementKey ?? recordsByKey.get(current)?.scope?.replacementKey ?? null
      if (!nextKey) return { key: current, cycle: false }
      if (nextKey === current || seen.has(nextKey)) return { key: nextKey, cycle: true }
      current = nextKey
    }
    return { key: current, cycle: false }
  }
  const replacementCycles = []
  for (const item of planItemByKey.values()) {
    const itemParent = recordsByKey.get(item?.key)?.directParentKey ?? item?.directParentKey ?? item?.parentKey
    if (!item?.key || itemParent !== ref.key) continue
    if (item.replacementKey) {
      const resolved = resolveReplacementTarget(item.replacementKey, item.key)
      if (resolved.cycle) {
        if (!replacementCycles.includes(item.key)) replacementCycles.push(item.key)
        continue
      }
      const candidateKey = resolved.key
      if (!candidateKey || planState.splitLinks.has(candidateKey) || unaccounted.includes(candidateKey)) continue
      const candidateIssue = childIssuesByKey.get(candidateKey) ?? null
      if (isCancelledChild(candidateKey, candidateIssue)) continue
      unaccounted.push(candidateKey)
    } else if (item.replacesKey) {
      const candidateKey = item.key
      if (planState.splitLinks.has(candidateKey) || unaccounted.includes(candidateKey)) continue
      const candidateIssue = childIssuesByKey.get(candidateKey) ?? null
      if (isCancelledChild(candidateKey, candidateIssue)) continue
      unaccounted.push(candidateKey)
    }
  }
  if (replacementCycles.length > 0) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED',
      reason: '子单替换链存在循环引用：' + replacementCycles.join('、'),
      missing: replacementCycles,
    }
  }
  if (unaccounted.length > 0) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_UNACCOUNTED_SUBISSUE',
      reason: '存在未纳入本次移交核实的活跃子单：' + unaccounted.join('、'),
      missing: unaccounted,
    }
  }
  if (!handover || typeof handover !== 'object' || Array.isArray(handover) || handover.verified !== true) {
    return { complete: false, partial: true, code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED', reason: '需要仓库负责人显式提交 verified=true 的逐项移交核实结果。', missing: ['handover.verified'] }
  }
  const rem = handover.remainingResponsibility
  if (!rem || typeof rem !== 'object' || Array.isArray(rem) || rem.none !== true || rem.hasRemaining === true || (Array.isArray(rem.items) && rem.items.length > 0)) {
    return { complete: false, partial: true, code: 'OWNER_CONVERT_REMAINING_WORK', reason: '原单仍有剩余开发或验收责任未移交，必须保留执行资格。', missing: ['remainingResponsibility'] }
  }
  const verifiedRecipientKeys = new Set(recipients.map(r => r.key))
  const rawRecipients = Array.isArray(handover.recipients) ? handover.recipients : []
  const confirmedRecipients = new Map()
  for (const item of rawRecipients) {
    const rRef = safeParseRef(item?.reference)
    if (!rRef || rRef.repoKey !== ref.repoKey || !verifiedRecipientKeys.has(rRef.key) || item?.verified !== true || confirmedRecipients.has(rRef.key)) {
      return { complete: false, partial: true, code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED', reason: '移交核实中的接收方无效、重复、未确认或未与原单双向关联：' + String(item?.reference ?? '空'), missing: [String(item?.reference ?? 'recipient')] }
    }
    const splitInfo = planState.splitLinks.get(rRef.key)
    const validStepIds = new Set([...splitInfo.stepIds, ...(splitInfo.originStepIds ?? [])])
    const expectedOrigin = expectedOriginByChild.get(rRef.key) ?? null
    if (Array.isArray(item.stepIds) && item.stepIds.some(sid => !validStepIds.has(sid))) {
      return { complete: false, partial: true, code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED', reason: '接收方 ' + rRef.key + ' 标注的步骤与计划拆分步骤不一致。', missing: [rRef.key] }
    }
    if (expectedOrigin && Array.isArray(item.stepIds) && item.stepIds.length > 0 && item.stepIds.some(sid => sid !== expectedOrigin && !splitInfo.stepIds.includes(sid))) {
      return { complete: false, partial: true, code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED', reason: '接收方 ' + rRef.key + ' 标注的步骤与真实拆单来源步骤 ' + expectedOrigin + ' 不一致。', missing: [rRef.key] }
    }
    confirmedRecipients.set(rRef.key, item)
  }
  const missingRecipients = recipients.filter(r => !confirmedRecipients.has(r.key)).map(r => r.key)
  if (missingRecipients.length > 0) {
    return { complete: false, partial: true, code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED', reason: '以下接收子单尚未由负责人逐项核实：' + missingRecipients.join('、'), missing: missingRecipients }
  }
  const checklist = extractAcceptanceChecklist(parentIssue.body ?? '')
  const rawAcceptance = Array.isArray(handover.acceptance) ? handover.acceptance : []
  const acceptanceByText = new Map()
  for (const entry of rawAcceptance) {
    const norm = normalizeText(entry?.text)
    if (!norm) continue
    if (acceptanceByText.has(norm)) {
      return { complete: false, partial: true, code: 'OWNER_CONVERT_ACCEPTANCE_UNVERIFIED', reason: '验收核实项存在重复条目：' + norm, missing: [norm] }
    }
    if (entry?.recipient !== undefined && entry?.recipient !== null) {
      const recRef = safeParseRef(entry.recipient)
      if (!recRef || recRef.repoKey !== ref.repoKey || !verifiedRecipientKeys.has(recRef.key)) {
        return { complete: false, partial: true, code: 'OWNER_CONVERT_ACCEPTANCE_UNVERIFIED', reason: '验收项「' + norm + '」指向了未核实的接收方：' + String(entry.recipient), missing: [norm] }
      }
    }
    acceptanceByText.set(norm, entry)
  }
  const verifiedAcceptance = []
  const unverifiedAcceptance = []
  for (const item of checklist) {
    const norm = normalizeText(item.text)
    const entry = acceptanceByText.get(norm)
    if (!entry) { unverifiedAcceptance.push({ text: item.text, reason: 'missing' }); continue }
    if (entry.status === 'completed') {
      const hasEvidence = typeof entry.evidence === 'string' && entry.evidence.trim().length > 0
      if (!item.checked && !hasEvidence) { unverifiedAcceptance.push({ text: item.text, reason: 'completed-without-evidence' }); continue }
      verifiedAcceptance.push({ text: item.text, status: 'completed', checked: item.checked, evidence: hasEvidence ? entry.evidence.trim() : null })
    } else if (entry.status === 'handed-over') {
      const recRef = safeParseRef(entry.recipient)
      if (!recRef || !verifiedRecipientKeys.has(recRef.key)) { unverifiedAcceptance.push({ text: item.text, reason: 'recipient-unverified' }); continue }
      verifiedAcceptance.push({ text: item.text, status: 'handed-over', recipient: recRef.key })
    } else {
      unverifiedAcceptance.push({ text: item.text, reason: 'invalid-status' })
    }
  }
  if (unverifiedAcceptance.length > 0) {
    return {
      complete: false, partial: true, code: 'OWNER_CONVERT_ACCEPTANCE_UNVERIFIED',
      reason: '以下必要验收项尚未逐项核实完成或移交归属：' + unverifiedAcceptance.map(a => a.text + '(' + a.reason + ')').join('、'),
      unverifiedAcceptance, missing: unverifiedAcceptance.map(a => a.text),
    }
  }
  return {
    complete: true, partial: false, code: null, reason: null,
    recipients,
    completedSteps: planState.completedSteps,
    cancelledSteps: planState.cancelledSteps,
    handedOverSteps: planState.handedOverSteps,
    acceptance: verifiedAcceptance,
    summary: {
      verified: true,
      recipients,
      completedStepIds: planState.completedSteps.map(s => s.id),
      cancelledStepIds: planState.cancelledSteps.map(s => s.id),
      handedOverStepIds: planState.handedOverSteps.map(s => s.id),
      acceptance: verifiedAcceptance,
      remainingResponsibility: { none: true, note: typeof rem.note === 'string' && rem.note.trim() ? rem.note.trim() : null },
      issueClosed: false,
      autoClosed: false,
    },
  }
}
