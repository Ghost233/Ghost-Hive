// Execution-ticket <-> summary-ticket conversion policy and Git worktree evidence (#213).
// Pure policy plus read-only git inspection: never writes GitHub issues, never grants authority from issue text.
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const defaultExec = promisify(execFile)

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
    uncommitted,
    uncommittedCount: uncommitted.length,
    dirty: uncommitted.length > 0,
    inspectedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  }
}

/** Check that the original execution has settled and will not overlap child execution or redispatch. */
export function evaluateExecutionQuiescence({ execution, nativeState = null } = {}) {
  if (!execution) return { settled: true, code: null, reason: null }
  const latestSeat = Array.isArray(execution.seats) && execution.seats.length ? execution.seats.at(-1) : null
  if (latestSeat?.status === 'held') {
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
      const isChild = item.parentKey === targetKey || item.directParentKey === targetKey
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
    const itemCancelled = item ? (item.included === false || item.cancelled === true) : false
    const recordCancelled = cr?.scope?.state === 'cancelled'
    const stillActiveInOtherRoot = records.some(other => {
      if (!other?.plan || (other.repoKey + '#' + other.number) === targetKey) return false
      return (other.plan.items ?? []).some(i => i.key === key && i.included === true && i.cancelled !== true)
    })
    const cancelled = !stillActiveInOtherRoot && (recordCancelled || itemCancelled || (cr === null && item === null))
    const closed = item?.state === 'CLOSED' || cr?.issueState === 'CLOSED'
    const delivered = Boolean(cr?.closeReceipt)
    const entry = { key, title: item?.title ?? cr?.title ?? null, cancelled, closed, delivered, parentKey: item?.parentKey ?? cr?.directParentKey ?? null }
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
