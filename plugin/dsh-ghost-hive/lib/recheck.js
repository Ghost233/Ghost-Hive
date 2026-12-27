// Per-error recheck & retry planning for the Ghost Hive diagnostics settings
// entry (T58b / #81, Q99; hardened after review). A single diagnostic error
// entry maps to at most ONE taken-over issue, and both entries below are
// strictly READ-ONLY:
//
//  重查 re-runs the SAME field classification as the formal recovery (#27)
//  against real native inputs at call time — no ledger sync, no zombie cancel,
//  no seat release, no delivery. Already-succeeded is never re-sent; unclear
//  results stay waiting; receipt evidence observed in the native log is
//  reported without backfilling (the formal recovery entry backfills in an
//  authorized turn).
//
//  重试 NEVER dispatches from the settings page. The page can only hand off:
//  after the error identity + version fingerprint the user actually saw is
//  verified EXACTLY against the fresh trusted projection, and the read-only
//  classification proves the formal recovery redispatch window, the engine
//  resolves the space's verified manager session (#55 claim discipline) and
//  returns a pre-filled RECOVERY INSTRUCTION that the Web client appends to
//  the manager session's UNSENT draft. The real user reviews and sends it in
//  their own turn, where hive_recover_issue_execution (#27) re-verifies
//  everything under the per-issue lock and performs (or refuses) the retry.
//  No parallel authorization pipeline is created; guessed keys, stale page
//  buttons, tampered requests and cross-space targets all fail closed with
//  zero deliveries.
//
// Failures keep their recorded reason; a stopped or unauthorized issue can
// never be bypassed through this entry. Only the linked issue is ever read.
import { inspectIssueReadonly, gitFacts } from './recovery.js'
import { summarizeTurns } from './execution.js'
import { createRedactor, classifyErrorCode, errorFingerprint } from './diagnostics.js'
import { assessMainSettleRow, buildMainReceiptPrompt } from './main-settle.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'

export const RECHECK_ERROR_KINDS = new Set(['execution', 'delivery', 'compaction', 'worktree', 'supervision', 'recovery', 'main-settle'])

const KEY_PATTERN = /^([a-z-]+)\|([A-Z_]+)\|(.+)$/

/** Parse the stable error key projected by collectDiagnostics. Never throws. */
export function parseErrorKey(key) {
  if (typeof key !== 'string' || key.length > 240) return null
  const match = KEY_PATTERN.exec(key)
  if (!match) return null
  const [, kind, code, rawIssue] = match
  if (!RECHECK_ERROR_KINDS.has(kind)) return null
  // 出现次数后缀（同 kind|code|issue 的第 2+ 条）只用于页面寻址，不属于身份。
  const issueKey = rawIssue.replace(/\|\d+$/, '')
  return { kind, code, issueKey }
}

/** Split a full issue key (host/owner/repo#N) into repoKey + number. Never throws. */
export function parseIssueKey(issueKey) {
  if (typeof issueKey !== 'string') return null
  const hash = issueKey.lastIndexOf('#')
  if (hash <= 0) return null
  const repoKey = issueKey.slice(0, hash)
  const numberText = issueKey.slice(hash + 1)
  // 严格数字：parseInt 会吞掉 "22|2" 这类后缀，必须整串都是编号。
  if (!/^\d+$/.test(numberText)) return null
  const number = Number.parseInt(numberText, 10)
  if (!/^\S+\/\S+\/\S+$/.test(repoKey) || !Number.isSafeInteger(number) || number <= 0) return null
  return { repoKey, number }
}

/**
 * Pure decision on the read-only classification (shared by the 重查 outcome
 * and the retry window). The retryable window is exactly the formal recovery
 * redispatch window; anything unclear stays waiting and is never re-sent.
 */
export function planErrorAction({ kind, classification }) {
  if (kind === 'worktree' || kind === 'supervision') return { action: 'recheck-only' }
  const state = classification?.state
  if (state === 'receipt-restored' || state === 'round-open' || state === 'settled') {
    const reasonText = { 'receipt-restored': '丢失回执已核回且回合已结束，无需恢复。', 'round-open': '投递已落地且回合仍开放，执行独立推进中。', settled: '席位已释放、无可恢复现场，无需重发。' }[state]
    return { action: 'succeeded', reason: reasonText ?? state }
  }
  if (state === 'stopped') return { action: 'blocked', reason: classification?.reason ?? 'manual-gate' }
  if (state === 'waiting-decision') return { action: 'blocked', reason: classification?.reason ?? 'pending-input' }
  if (state === 'provably-lost' || state === 'interrupted-preparation') return { action: 'retryable' }
  return { action: 'unclear', reason: classification?.reason ?? 'needs-verification' }
}

/**
 * 版本绑定：重新计算该错误当前的可信投影指纹，必须与页面实际看到的
 * 失败身份完全一致。伪造键、旧页面按钮（底层失败已变化）与篡改请求在
 * 这里失败关闭，且不产生任何原生调用或写入。
 */
export function verifyErrorIdentity({ kind, code, issueKey, deliveryId = null, fingerprint }, inputs) {
  const presented = typeof fingerprint === 'string' ? fingerprint : null
  if (presented === null || presented.length !== 16) {
    return { ok: false, reason: '缺少可信的失败身份版本；请刷新诊断后重试。' }
  }
  const expected = errorFingerprint({ errorKind: kind, code, issueKey, deliveryId, executions: inputs.executions, worktrees: inputs.worktrees, supervision: inputs.supervision })
  if (expected === null || expected !== presented) {
    return { ok: false, reason: '该错误已不是当前显示的版本或不存在；请刷新诊断后重试。' }
  }
  return { ok: true }
}

function deepRedact(value, redact) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(item => deepRedact(item, redact))
  if (value && typeof value === 'object') {
    const output = {}
    for (const [field, item] of Object.entries(value)) output[field] = deepRedact(item, redact)
    return output
  }
  return value
}

/** Whitelist projection of one classification for the settings page. */
function projectClassification(classification, redact) {
  if (!classification) return null
  const projected = {
    state: classification.state ?? null,
    reason: typeof classification.reason === 'string' ? classification.reason.slice(0, 300) : null,
    gate: classification.gate ? { active: classification.gate.active === true, reason: classification.gate.reason ?? null } : null,
    pendingInput: Array.isArray(classification.pendingInput) ? classification.pendingInput.length : 0,
  }
  if (Array.isArray(classification.deliveries)) {
    projected.deliveries = classification.deliveries
      .filter(item => item && typeof item.id === 'string')
      .slice(0, 8)
      .map(item => ({
        id: item.id.slice(0, 80),
        basis: typeof item.basis === 'string' ? item.basis.slice(0, 60) : (typeof item.reason === 'string' ? item.reason.slice(0, 160) : null),
      }))
  }
  return deepRedact(projected, redact)
}

/** Whitelist projection of a ledger record summary: ids/statuses only, never paths, session ids or raw errors. */
function projectRecord(record, redact) {
  if (!record) return null
  const deliveries = Array.isArray(record.deliveries) ? record.deliveries : []
  const projected = {
    issueKey: typeof record.issueKey === 'string' ? record.issueKey : null,
    status: record.status ?? null,
    seat: record.seat ?? null,
    releaseReason: record.releaseReason ?? null,
    manualGate: record.manualGate ? { active: record.manualGate.active === true, reason: record.manualGate.reason ?? null } : null,
    deliveries: deliveries
      .filter(item => item && typeof item.id === 'string')
      .slice(0, 12)
      .map(item => ({
        id: item.id.slice(0, 80),
        status: item.status ?? null,
        endKind: item.endKind ?? null,
        error: item.error ? classifyErrorCode(item.error?.code ?? item.error?.message).label : null,
      })),
  }
  return deepRedact(projected, redact)
}

/** Whitelist projection of the per-delivery receipt evidence (no session text). */
function projectReceipts(receipts, record, redact) {
  const deliveries = Array.isArray(record?.deliveries) ? record.deliveries : []
  const rows = []
  for (const delivery of deliveries) {
    const receipt = receipts?.get(delivery.id)
    if (!receipt) continue
    rows.push({
      id: String(delivery.id).slice(0, 80),
      status: delivery.status ?? null,
      landed: receipt.landed === true,
      inLog: receipt.inLog === true,
      inQueue: receipt.inQueue === true,
    })
  }
  return deepRedact(rows.slice(0, 12), redact)
}

function redactorFor({ record, worktreeStore }) {
  const paths = []
  const sessionIds = []
  if (record) {
    if (typeof record.worktreePath === 'string') paths.push(record.worktreePath)
    if (typeof record.sessionId === 'string') sessionIds.push(record.sessionId)
    if (typeof record.originalSessionId === 'string') sessionIds.push(record.originalSessionId)
    try {
      if (worktreeStore && typeof worktreeStore.getByIssue === 'function') {
        const registered = worktreeStore.getByIssue(record.repoKey, record.number)
        if (registered?.path) paths.push(registered.path)
        if (registered?.repoIdentity) paths.push(registered.repoIdentity)
      }
    } catch { /* unreadable registration: generic patterns still apply */ }
  }
  return createRedactor({ paths, sessionIds })
}

function assertCoreDeps({ executionStore, sessionController }) {
  if (!executionStore) throw new Error('重查需要执行登记存储。')
  if (!sessionController) throw new Error('重查需要原生会话服务。')
}

function freshIdentityInputs({ executionStore, worktreeStore, readSupervision, repoKey, number }) {
  const record = executionStore.getByIssue(repoKey, number)
  let worktrees = []
  try { worktrees = worktreeStore && typeof worktreeStore.list === 'function' ? worktreeStore.list() : [] } catch { worktrees = [] }
  let supervision = []
  try { supervision = typeof readSupervision === 'function' ? (readSupervision() ?? []) : [] } catch { supervision = [] }
  return { record, executions: record ? [record] : [], worktrees, supervision }
}

function staleOutcome(key, issueKey, reason) {
  return { key, issueKey: issueKey ?? null, outcome: 'stale-version', reason, classification: null, record: null, receipts: [], retried: null }
}

/**
 * 重查 ONE diagnostic error. Strictly read-only: the version binding is
 * verified first (zero native calls on mismatch), then the SAME field
 * classification as the formal recovery runs over fresh real inputs. Nothing
 * is backfilled, cancelled, released or re-sent.
 */
/**
 * Resolve the space's unique manager session under the #55 claim discipline
 * (shared by dispatch retry handoff and main-settle receipt handoff).
 */
function resolveSpaceManagerSession({ store, spaceId, intakeStore, workspaceRegistry }) {
  const space = store && typeof store.getSpace === 'function' ? store.getSpace(spaceId) : null
  if (!space) return { error: '记录所属空间不存在或不可读；拒绝交底。' }
  const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
  if (!primary) return { error: '空间缺少已绑定的主仓；拒绝交底。' }
  const intakes = intakeStore && typeof intakeStore.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
  const claims = [...new Set(intakes.filter(item => item.spaceId === space.id).map(item => item.mainSessionId).filter(id => typeof id === 'string' && id.trim() !== ''))]
  if (claims.length === 0) return { error: '空间「' + space.name + '」尚无已接管记录，无法确认总管会话。' }
  if (claims.length > 1) return { error: '空间「' + space.name + '」无法确认唯一的总管会话。' }
  const workspace = primary.workspaceId && workspaceRegistry && typeof workspaceRegistry.list === 'function'
    ? workspaceRegistry.list().find(item => item.id === primary.workspaceId)
    : null
  const managerSessionId = Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(claims[0]) ? claims[0] : null
  if (!managerSessionId) return { error: '空间「' + space.name + '」已登记的总管会话已不在绑定工作区成员中。' }
  return { space, managerSessionId }
}

function mainSettleAdapterContext(repoBinding) {
  return {
    worktreePath: repoBinding.workspacePath,
    remoteName: repoBinding.remote?.name ?? 'origin',
    host: repoBinding.remote?.host ?? 'github.com',
    owner: repoBinding.remote?.owner,
    repo: repoBinding.remote?.repo,
    originUrl: repoBinding.remote?.url ?? null,
    readUrl: repoBinding.remote?.url ?? null,
  }
}

/**
 * Shared conservative gate for main-settle recheck AND retry handoff.
 * Order: version fingerprint (zero remote/native calls on mismatch) -> fresh
 * record identity -> space/takeover/manual-gate/candidate/plan gates -> strictly
 * read-only remote GET fact. Never writes local stores or dispatches anything.
 */
/** Delegate to the shared conservative main-settle row assessment (lock-safe, read-only). */
async function assessMainSettle({ code, issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, mergeAdapter, issueAdapter }) {
  return assessMainSettleRow({ code, issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, mergeAdapter, issueAdapter })
}

async function recheckMainSettleDiagnostic({ key, code, issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, mergeAdapter, issueAdapter }) {
  const verdict = await assessMainSettle({ code, issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, mergeAdapter, issueAdapter })
  return {
    key,
    issueKey,
    outcome: verdict.outcome,
    summary: verdict.outcome === 'retryable' ? '只读重查通过（仅远端 GET 与本地只读核对，零写入）；可生成总管未发送草稿。' : verdict.reason,
    reason: verdict.reason,
    classification: null,
    record: null,
    receipts: [],
    retried: null,
  }
}

async function planMainSettleRetry({ key, code, issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, workspaceRegistry, mergeAdapter, issueAdapter }) {
  const verdict = await assessMainSettle({ code, issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, mergeAdapter, issueAdapter })
  if (verdict.outcome !== 'retryable') {
    return { key, issueKey, outcome: verdict.outcome, reason: verdict.reason, managerSessionId: null, prompt: null }
  }
  const spaceId = verdict.spaceId ?? null
  const resolved = spaceId ? resolveSpaceManagerSession({ store, spaceId, intakeStore, workspaceRegistry }) : { error: '主单交付空间无法确认。' }
  if (resolved.error) return { key, issueKey, outcome: 'blocked', reason: resolved.error, managerSessionId: null, prompt: null }
  const prompt = buildMainReceiptPrompt({ mode: verdict.mode, mainShort: verdict.mainShort, repoKey: verdict.repoKey, code, recordId: deliveryId, fingerprint })
  return {
    key,
    issueKey,
    outcome: 'handoff',
    reason: verdict.reason,
    managerSessionId: resolved.managerSessionId,
    prompt,
    spaceId: resolved.space.id,
    spaceName: resolved.space.name,
  }
}
export async function recheckDiagnosticError({
  key,
  kind,
  issueKey,
  deliveryId = null,
  fingerprint = null,
  executionStore,
  worktreeStore = null,
  readSupervision = null,
  sessionController,
  signal = null,
  store = null,
  intakeStore = null,
  candidateStore = null,
  readMainSettles = null,
  mergeAdapter = null,
  issueAdapter = null,
} = {}) {
  assertCoreDeps({ executionStore, sessionController })
  const parsed = parseErrorKey(key) ?? { kind, code: '', issueKey }
  const code = parsed.code
  if (kind === 'main-settle') {
    const msParsed = parseErrorKey(key)
    if (!msParsed || msParsed.kind !== 'main-settle') return { key, outcome: 'not-applicable', summary: '错误键不是可核对的 main-settle 行键；零远端调用。' }
    return recheckMainSettleDiagnostic({ key, code: msParsed.code, issueKey: msParsed.issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, mergeAdapter, issueAdapter })
  }
  const target = parseIssueKey(issueKey)
  if (!target) return { key, outcome: 'not-applicable', summary: '该错误没有关联的已登记工单，无法单项核对。' }
  const inputs = freshIdentityInputs({ executionStore, worktreeStore, readSupervision, repoKey: target.repoKey, number: target.number })
  const identity = verifyErrorIdentity({ kind, code, issueKey, deliveryId, fingerprint }, inputs)
  if (!identity.ok) return staleOutcome(key, inputs.record?.issueKey ?? issueKey, identity.reason)
  if (kind === 'worktree' || kind === 'supervision') {
    return recheckAuxiliaryRecord({ key, kind, target, executionStore, worktreeStore, readSupervision, fingerprintVerified: true })
  }
  const inspected = await inspectIssueReadonly({
    repoKey: target.repoKey,
    number: target.number,
    executionStore, sessionController,
    signal,
  })
  const record = inspected.record
  const redact = redactorFor({ record, worktreeStore })
  const sceneIssue = preparationSceneIssue(kind, inspected)
  let plan = sceneIssue ? { action: 'unclear', reason: sceneIssue } : planErrorAction({ kind, classification: inspected.classification })
  // 只读特殊情形：回执已在原生日志核实落地，但台账尚未回填——报告真实
  // 结果，不替恢复入口做写入；登记回填与席位释放由 #27 在其授权回合完成。
  if (!sceneIssue && plan.action === 'unclear' && inspected.classification.state === 'needs-verification' && Array.isArray(inspected.session.events)) {
    const incomplete = (record.deliveries ?? []).filter(delivery =>
      delivery.status !== 'rejected'
      && (delivery.status === 'requested' || delivery.status === 'unknown' || delivery.userSeq === null || delivery.endSeq === null))
    const allLanded = incomplete.length > 0 && incomplete.every(delivery => inspected.receipts.get(delivery.id)?.landed === true)
    const turns = summarizeTurns(inspected.session.events)
    if (allLanded && turns.open === false) {
      plan = { action: 'succeeded', reason: 'receipt-observed-readonly' }
    }
  }
  const reasonText = plan.action === 'succeeded' && plan.reason === 'receipt-observed-readonly'
    ? '回执已在原生日志中核实落地（只读核对，未回填登记）；不重发，登记回填交给恢复入口。'
    : (typeof plan.reason === 'string' ? redact(plan.reason.slice(0, 300)) : null)
  return {
    key,
    issueKey: record.issueKey ?? issueKey,
    outcome: plan.action,
    reason: reasonText,
    classification: projectClassification(inspected.classification, redact),
    record: projectRecord({
      issueKey: record.issueKey, status: record.status,
      seat: record.seats?.at(-1)?.status ?? null,
      releaseReason: record.seats?.at(-1)?.releaseReason ?? null,
      manualGate: record.manualGate ?? null,
      deliveries: record.deliveries ?? [],
    }, redact),
    receipts: projectReceipts(inspected.receipts, record, redact),
    retried: null,
  }
}

/** Read-only verification of a worktree / supervision record for its error entry. */
async function recheckAuxiliaryRecord({ key, kind, target, executionStore, worktreeStore, readSupervision }) {
  const record = executionStore.getByIssue(target.repoKey, target.number)
  const redact = redactorFor({ record, worktreeStore })
  const base = { key, issueKey: record?.issueKey ?? null, classification: null, retried: null, receipts: [] }
  if (kind === 'worktree') {
    let registered = null
    try { registered = worktreeStore && typeof worktreeStore.getByIssue === 'function' ? worktreeStore.getByIssue(target.repoKey, target.number) : null } catch { registered = null }
    if (!registered) return { ...base, outcome: 'unclear', reason: '工作树登记缺失或不可读，保持等待。', record: projectRecord(record, redact) }
    const git = gitFacts(registered.path)
    const backlinkUnverified = git.backlinkStatus === 'stale' || git.backlinkStatus === 'unverified'
    const ok = git.exists && git.readable && git.dirtyPaths !== null && !backlinkUnverified
    const reason = backlinkUnverified ? '工作树的 Git 反向链接过期或无法核实，已保留现场。'
      : ok ? '工作树 Git 现场可读，登记保留不动。' : '工作树目录、Git 元数据或索引不可核实，已保留现场。'
    return {
      ...base,
      outcome: ok ? 'succeeded' : 'unclear',
      reason,
      record: projectRecord(record, redact),
    }
  }
  // supervision：只读核对监督记录当前状态；开关关闭或仍不可用都保持原状。
  let entries = null
  try { entries = typeof readSupervision === 'function' ? (await readSupervision()) : null } catch { entries = null }
  if (!Array.isArray(entries)) return { ...base, outcome: 'unclear', reason: '监督记录不可读，保持等待。', record: projectRecord(record, redact) }
  const wanted = record?.issueKey ?? (target.repoKey + '#' + target.number)
  const entry = entries.find(item => item?.issueKey === wanted) ?? null
  if (!entry) return { ...base, outcome: 'unclear', reason: '没有该工单的监督记录。', record: projectRecord(record, redact) }
  if (entry.status === 'online') return { ...base, issueKey: entry.issueKey, outcome: 'succeeded', reason: '监督记录已恢复正常。', record: projectRecord(record, redact) }
  if (entry.status === 'disabled') return { ...base, issueKey: entry.issueKey, outcome: 'blocked', reason: '监督开关处于关闭状态；打开开关后由既有补查机制恢复。', record: projectRecord(record, redact) }
  return { ...base, issueKey: entry.issueKey, outcome: 'unclear', reason: '监督仍不可用，保持等待（派单与续做不受影响）。', record: projectRecord(record, redact) }
}

function preparationSceneIssue(kind, { record, worktree }) {
  if (kind !== 'execution' || record.lastError?.phase !== 'preparation' || !record.worktreePath) return null
  if (worktree.backlinkStatus === 'stale' || worktree.backlinkStatus === 'unverified') {
    return '工作树的 Git 反向链接过期或无法核实，已保留现场。'
  }
  if (!worktree.readable || worktree.dirtyPaths === null) return '工作树目录、Git 元数据或索引不可核实，已保留现场。'
  return null
}

/**
 * 重试交底（只读）：完整匹配页面看到的失败身份与当前可信投影后，确认
 * 只读分类处于正式恢复的 redispatch 窗口，再按 #55 的总管认领纪律解析
 * 空间总管会话，返回一段预填的 #27 恢复指令。Web 客户端把它追加到总管
 * 会话的未发送草稿；真人发送后由 hive_recover_issue_execution 在同一
 * 工单锁内复验并执行（或拒绝）。本函数零投递、零写入。
 */
export async function planRetryHandoff({
  key,
  kind,
  issueKey,
  deliveryId = null,
  fingerprint = null,
  executionStore,
  worktreeStore = null,
  readSupervision = null,
  store = null,
  intakeStore = null,
  sessionController,
  workspaceRegistry = null,
  signal = null,
  candidateStore = null,
  readMainSettles = null,
  mergeAdapter = null,
  issueAdapter = null,
} = {}) {
  assertCoreDeps({ executionStore, sessionController })
  if (kind === 'main-settle') {
    const msParsed = parseErrorKey(key)
    if (!msParsed || msParsed.kind !== 'main-settle') return { key, outcome: 'not-applicable', reason: '错误键不是可重试的 main-settle 行键；零远端调用。', managerSessionId: null, prompt: null }
    return planMainSettleRetry({ key, code: msParsed.code, issueKey: msParsed.issueKey, deliveryId, fingerprint, store, intakeStore, candidateStore, readMainSettles, executionStore, workspaceRegistry, mergeAdapter, issueAdapter })
  }
  if (kind === 'worktree' || kind === 'supervision') {
    return { key, outcome: 'blocked', reason: '该错误只支持只读核对，不能从诊断页重试。', managerSessionId: null, prompt: null }
  }
  const parsed = parseErrorKey(key) ?? { kind, code: '', issueKey }
  const target = parseIssueKey(issueKey)
  if (!target) return { key, outcome: 'not-applicable', summary: '该错误没有关联的已登记工单，无法重试。', managerSessionId: null, prompt: null }
  const inputs = freshIdentityInputs({ executionStore, worktreeStore, readSupervision, repoKey: target.repoKey, number: target.number })
  const identity = verifyErrorIdentity({ kind, code: parsed.code, issueKey, deliveryId, fingerprint }, inputs)
  if (!identity.ok) return { ...staleOutcome(key, inputs.record?.issueKey ?? issueKey, identity.reason), managerSessionId: null, prompt: null }
  const record = inputs.record
  const inspected = await inspectIssueReadonly({ repoKey: target.repoKey, number: target.number, executionStore, sessionController, signal })
  const plan = planErrorAction({ kind, classification: inspected.classification })
  const redact = redactorFor({ record, worktreeStore })
  const refusal = (outcome, reason) => ({ key, issueKey: record?.issueKey ?? issueKey, outcome, reason: redact(String(reason ?? '').slice(0, 300)), classification: projectClassification(inspected.classification, redact), managerSessionId: null, prompt: null })
  const sceneIssue = preparationSceneIssue(kind, inspected)
  if (sceneIssue) return refusal('blocked', sceneIssue)
  if (plan.action !== 'retryable') {
    return refusal(plan.action === 'succeeded' ? 'succeeded' : plan.action, plan.reason ?? '当前状态不允许重试。')
  }
  // 空间/仓库解析：以登记为准，客户端无法改指其他空间。
  const space = store && typeof store.getSpace === 'function' ? store.getSpace(record.spaceId) : null
  const repo = space && allSpaceRepos(space).find(candidate => repositoryKey(candidate) === record.repoKey)
  if (!repo) return refusal('blocked', '执行登记的空间或目标仓绑定已失效；拒绝重试。')
  // #55 总管认领纪律：恰好一条已接管的总管主会话记录，且仍是绑定工作区成员。
  const resolvedManager = resolveSpaceManagerSession({ store, spaceId: space.id, intakeStore, workspaceRegistry })
  if (resolvedManager.error) return refusal('blocked', resolvedManager.error)
  const managerSessionId = resolvedManager.managerSessionId
  // 草稿即指令本身：必须能被 #27 的当回合授权解析（单引用、恢复+明确重投；
  // #27 只认 owner/repo#N 简式完整引用）。尾部携带已核验的失败身份限定
  // （kind|code|deliveryId + 可信指纹，全部沿用既有失败标识，无凭据/路径/会话 id）；
  // #27 在工单锁内复验，失配拒绝且绝不退级为无限定自动重投；无此限定的既有
  // 用户恢复指令保持原行为。
  const verifiedFingerprint = errorFingerprint({
    errorKind: kind, code: parsed.code, issueKey: record.issueKey,
    deliveryId: typeof deliveryId === 'string' && deliveryId !== '' ? deliveryId : null,
    executions: [record], worktrees: inputs.worktrees, supervision: inputs.supervision,
  })
  const basisClause = '（诊断错误依据 ' + kind + '|' + parsed.code + (typeof deliveryId === 'string' && deliveryId !== '' ? '|' + deliveryId : '') + ' 指纹 ' + verifiedFingerprint + '）'
  const prompt = '请恢复 ' + record.owner + '/' + record.repo + '#' + record.number + ' 的派单并明确重投' + basisClause
  return {
    key,
    issueKey: record.issueKey ?? issueKey,
    outcome: 'handoff',
    reason: null,
    classification: projectClassification(inspected.classification, redact),
    managerSessionId,
    prompt,
    spaceId: space.id,
    spaceName: space.name,
  }
}
