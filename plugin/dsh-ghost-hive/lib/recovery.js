// Manual recovery of interrupted managed dispatches (T23 / #27; Q91-Q93, Q106,
// M0-08/M0-10). Host restart and closing the web page never call into this
// module: it runs only on an explicit user recovery request. Every decision is
// rebuilt from REAL native inputs at call time — the persisted execution ledger,
// the durable session log and live queue, the native session list/state and the
// worktree Git facts — and anything that cannot be proven stays 待核实
// (needs-verification); nothing is ever re-sent on assumption.
//
// Evidence discipline (hardened after review):
//  - Finite native reads (paged logs, live queue) can produce POSITIVE evidence
//    (a registered rpcId found -> receipt restored) but never PROVE absence.
//    A delivery missing from both is NOT proven lost: paging limits, compaction
//    and lost receipts all hide landings. Only persisted native adjudications
//    count as never-landed: status 'rejected' (refusal or verified withdrawal)
//    and interrupted-preparation (the ledger proves no delivery was ever pushed
//    or prompted). Everything else stays held and 待核实, never closed, never
//    re-keyed.
//  - Reopening a session after a proven loss must first pass the worktree
//    preservation threshold: the canonical registered path, the same Git common
//    directory as the registration, the recorded branch and an execution base
//    that is still an ancestor of HEAD, plus a READABLE native session list with
//    no provably-alive occupant. Contradictions keep the original registration.
//  - Releasing a seat for a completed round whose agent went dormant after a
//    crash additionally requires: no active background jobs and no running
//    session in the native subtree. Absence of evidence never releases.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { listedDirectory, syncExecution, readSessionEvents, summarizeDelivery, summarizeTurns, activeJobsFor } from './execution.js'
import { dispatchIssueExecution, sameDirectory } from './execution.js'
import { nativeWorkQueue } from './reuse/executor-reuse.js'
import { createMessageChannel } from './messages/channel.js'
import { errorFingerprint } from './diagnostics.js'
import { assertStandaloneScene } from './standalone/scene.js'
import { assertTargetMatches, isNoWorktreeExecution, normalizeVerificationTarget, resolveNoWorktreeWorkspace } from './no-worktree.js'
import { verifyCandidateStateForRecovery } from './candidate-artifact.js'
import { checkSharedWriterHeld } from './worktree.js'

export const RECOVERY_STATES = new Set([
  'stopped',
  'waiting-decision',
  'round-open',
  'receipt-restored',
  'settled',
  'provably-lost',
  'interrupted-preparation',
  'session-unrecoverable',
  'needs-verification',
])

function slice(value, max = 300) {
  return String(value ?? '').slice(0, max)
}

function isNotFoundError(error) {
  return error?.name === 'ApiSessionNotFound'
    || error?.code === 'session/not-found'
    || /session\/not-found|session not found|SessionNotFound/i.test(String(error?.message ?? error))
}

function gitOutput(args, cwd) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch { return null }
}

function worktreeBacklinkStatus(worktreePath) {
  const dotGit = path.join(worktreePath, '.git')
  try {
    const pointer = fs.lstatSync(dotGit)
    if (pointer.isDirectory()) return null
    if (!pointer.isFile()) return 'unverified'
    const admin = gitOutput(['rev-parse', '--absolute-git-dir'], worktreePath)
    if (admin === null) return 'unverified'
    const backlink = path.join(admin, 'gitdir')
    if (!fs.lstatSync(backlink).isFile()) return 'unverified'
    const target = fs.readFileSync(backlink, 'utf8').trim()
    if (target === '') return 'unverified'
    return path.resolve(admin, target) === dotGit ? 'current' : 'stale'
  } catch {
    return 'unverified'
  }
}

export function gitFacts(worktreePath) {
  const base = { exists: false, readable: false, toplevel: null, commonDir: null, branch: null, head: null, dirtyPaths: null, backlinkStatus: null }
  if (typeof worktreePath !== 'string' || worktreePath === '') return base
  if (!fs.existsSync(worktreePath)) return base
  base.exists = true
  const inside = gitOutput(['rev-parse', '--is-inside-work-tree'], worktreePath)
  if (inside !== 'true') return base
  base.toplevel = gitOutput(['rev-parse', '--show-toplevel'], worktreePath)
  const common = gitOutput(['rev-parse', '--git-common-dir'], worktreePath)
  base.commonDir = common === null ? null : (path.isAbsolute(common) ? path.normalize(common) : path.normalize(path.join(base.toplevel ?? worktreePath, common)))
  base.branch = gitOutput(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)
  base.head = gitOutput(['rev-parse', 'HEAD'], worktreePath)
  const status = gitOutput(['--no-optional-locks', 'status', '--porcelain'], worktreePath)
  if (status !== null) base.dirtyPaths = status === '' ? 0 : status.split('\n').length
  base.readable = base.toplevel !== null && base.head !== null && base.branch !== null && base.commonDir !== null
  if (base.readable) base.backlinkStatus = worktreeBacklinkStatus(base.toplevel)
  return base
}

function isAncestor(ancestor, descendant, cwd) {
  if (typeof ancestor !== 'string' || ancestor === '' || typeof descendant !== 'string' || descendant === '') return null
  try {
    execFileSync('git', ['-C', cwd, 'merge-base', '--is-ancestor', ancestor, descendant], { timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] })
    return true
  } catch (error) {
    return error?.status === 1 ? false : null
  }
}

function registrationOf(record, worktreeStore) {
  if (!worktreeStore || typeof worktreeStore !== 'object') return null
  try {
    if (record.worktreeId && typeof worktreeStore.getById === 'function') {
      const byId = worktreeStore.getById(record.worktreeId)
      if (byId) return byId
    }
    if (typeof worktreeStore.getByIssue === 'function') return worktreeStore.getByIssue(record.repoKey, record.number) ?? null
  } catch { /* unreadable registration is treated as unknown */ }
  return null
}

// #75/Q97 preservation threshold: the directory at the registered path must still
// be THE registered worktree — same Git common directory, same branch, execution
// base still an ancestor of HEAD, uncommitted work readable (and left untouched).
// A different healthy repository at the same path is a contradiction, not a pass.
export function preservationFacts(record, worktreeStore) {
  const registered = registrationOf(record, worktreeStore)
  const facts = { registered: registered ? { id: registered.id, path: registered.path, repoIdentity: registered.repoIdentity, branch: registered.branch, baseCommit: registered.baseCommit } : null, git: null, reasons: [] }
  if (!registered) {
    facts.reasons.push('工作树登记缺失或不可读，无法核对现场')
    return facts
  }
  const canonical = (() => { try { return fs.realpathSync(record.worktreePath) } catch { return null } })()
  if (canonical === null) { facts.reasons.push('工作树路径不可解析：' + slice(record.worktreePath)); return facts }
  if (path.normalize(registered.path) !== path.normalize(canonical)) {
    facts.reasons.push('工作树路径与登记不一致（登记 ' + slice(registered.path, 120) + '，实际 ' + slice(canonical, 120) + '）')
    return facts
  }
  const git = gitFacts(canonical)
  facts.git = git
  if (!git.exists) { facts.reasons.push('工作树目录缺失（' + slice(canonical, 120) + '）；不恢复、不删除，保留原登记'); return facts }
  if (!git.readable) { facts.reasons.push('工作树 Git 现场不可读；无法排除成果遗失，拒绝另开'); return facts }
  if (path.normalize(git.commonDir) !== path.normalize(registered.repoIdentity)) {
    facts.reasons.push('同路径下是另一个 Git 仓（公共目录 ' + slice(git.commonDir, 120) + ' ≠ 登记 ' + slice(registered.repoIdentity, 120) + '），按矛盾处理')
    return facts
  }
  if (git.branch !== registered.branch) { facts.reasons.push('分支与登记不一致（登记 ' + registered.branch + '，实际 ' + slice(git.branch) + '）'); return facts }
  const ancestor = isAncestor(registered.baseCommit, git.head, canonical)
  if (ancestor !== true) { facts.reasons.push(ancestor === false ? '执行基线已不在当前 HEAD 历史中（登记基线 ' + slice(registered.baseCommit, 12) + '，HEAD ' + slice(git.head, 12) + '）' : '无法核对执行基线祖先关系'); return facts }
  return facts
}

/**
 * Pure classification on facts already gathered from native/store inputs.
 * `receipts` maps deliveryId -> { landed, endSeq, endKind, probeError? } for every
 * delivery whose native receipt is incomplete in the persisted record.
 */
function noWorktreeFacts(record, { intake = null, resolveSpace = null, workspaceRegistry = null } = {}) {
  const base = { exists: false, readable: false, mode: 'no-worktree', workspacePath: null, toplevel: null, commonDir: null, branch: null, head: null, dirtyPaths: null, backlinkStatus: null }
  if (!intake || typeof resolveSpace !== 'function') return base
  try {
    const space = resolveSpace(record)
    const resolved = resolveNoWorktreeWorkspace({ space, intake, workspaceRegistry })
    return { ...base, exists: true, readable: true, workspacePath: resolved.workspacePath }
  } catch (error) {
    return { ...base, error: slice(error?.message ?? String(error)) }
  }
}

export function classifyRecovery({ record, session, pendingInput, receipts, expectedCwd = undefined }) {
  const expectedPath = expectedCwd !== undefined ? expectedCwd : (record?.worktreePath ?? null)
  const matchesExpectedCwd = cwd => {
    if (!expectedPath) return true
    if (sameDirectory(cwd, expectedPath)) return true
    return path.normalize(String(cwd)) === path.normalize(String(expectedPath))
  }
  if (!record) throw new Error('缺少执行登记，无法分类恢复状态。')
  // 待决先于门闩：恢复报告以「用户仍欠答复」为优先事实；门闩只阻止自动续做，
  // 两者并存时动作同样被拒（redispatch/reopen 都会被状态校验拦截）。
  if (Array.isArray(pendingInput) && pendingInput.length > 0) {
    return { state: 'waiting-decision', reason: '原生待答保持：' + pendingInput.join(','), pendingInput: [...pendingInput], gate: record.manualGate ?? null }
  }
  const gate = record.manualGate ?? null
  if (gate?.active === true) {
    return { state: 'stopped', reason: gate.reason ?? 'manual-gate', gate }
  }
  const seat = record.seats.at(-1) ?? null
  if (session.status === 'unreadable') {
    return { state: 'needs-verification', reason: '原生会话状态不可读：' + slice(session.error) }
  }
  if (session.status === 'not-found') {
    if (seat?.status === 'held') return { state: 'session-unrecoverable', reason: '原执行会话不可找回，席位仍占用' }
    return { state: 'settled', reason: '席位已释放，原会话已不存在，无可恢复现场' }
  }
  if (seat?.status !== 'held') return { state: 'settled', reason: '席位已释放（' + slice(seat?.releaseReason) + '）' }
  // 席位仍占用：逐项核对未完成的投递回执。一轮「证毕」= 非 rejected 且已落地并
  // 有 turn/end；rejected 是已关闭的键（原生拒绝/已核实撤回），永不重新计入可恢复项。
  const incomplete = (record.deliveries ?? []).filter(delivery =>
    delivery.status !== 'rejected'
    && (delivery.status === 'requested' || delivery.status === 'unknown' || delivery.userSeq === null || delivery.endSeq === null))
  const landedOpen = []
  for (const delivery of incomplete) {
    const receipt = receipts?.get(delivery.id)
    if (receipt?.landed) {
      if (receipt.endSeq === null || receipt.endSeq === undefined) landedOpen.push(delivery.id)
    }
  }
  if (landedOpen.length > 0 || (session.running === true && incomplete.some(d => receipts?.get(d.id)?.landed))) {
    return { state: 'round-open', deliveries: landedOpen, reason: '投递已落地且回合仍开放，执行独立推进中' }
  }
  if (session.running === true) {
    return { state: 'needs-verification', reason: '执行会话仍在运行，恢复不抢占；待停稳后再核对' }
  }
  const eligible = []
  const conflicts = []
  for (const delivery of incomplete) {
    const receipt = receipts?.get(delivery.id)
    if (receipt?.landed) continue
    if (!receipt) { conflicts.push({ id: delivery.id, reason: '回执核对缺失' }); continue }
    if (receipt.probeError) { conflicts.push({ id: delivery.id, reason: '回执只读核对受阻：' + slice(receipt.probeError) }); continue }
    if (session.cwd === undefined || session.cwd === null) { conflicts.push({ id: delivery.id, reason: '会话工作目录未知，无法核对工作树绑定' }); continue }
    if (expectedPath && !matchesExpectedCwd(session.cwd)) {
      conflicts.push({ id: delivery.id, reason: '会话工作目录与登记工作区/工作树不一致（' + slice(session.cwd) + '）' })
      continue
    }
    // 有限日志/队列的缺席不是未落地的证明：分页上限、压缩、丢失的回执都会造成
    // 假阴性。只有持久化的原生判定才算数（见下方 rejected 扫描）。
    conflicts.push({ id: delivery.id, reason: '缺席证明不成立：' + delivery.status + ' 投递在有限日志/队列中未见，不能证明从未落地（分页/压缩/丢失回执均可造成假阴性）' })
  }
  // 当前席位轮次里持久化的原生拒绝/撤回：负判定本身可信（拒绝/已核实撤回都意味着
  // 原生从未受理该投递），可经显式授权重投；其它轮次的旧键不在本轮范围。
  for (const delivery of record.deliveries ?? []) {
    if (delivery.status !== 'rejected') continue
    if (seat?.deliveryId && delivery.id !== seat.deliveryId) continue
    if (session.cwd === undefined || session.cwd === null) { conflicts.push({ id: delivery.id, reason: '会话工作目录未知，无法核对工作树绑定' }); continue }
    if (expectedPath && !matchesExpectedCwd(session.cwd)) {
      conflicts.push({ id: delivery.id, reason: '会话工作目录与登记工作区/工作树不一致（' + slice(session.cwd) + '）' })
      continue
    }
    eligible.push({ id: delivery.id, basis: 'native-rejected' })
  }
  if (conflicts.length > 0) return { state: 'needs-verification', deliveries: conflicts, reason: '回执证据不足或存在矛盾' }
  if (eligible.length > 0) {
    return { state: 'provably-lost', deliveries: eligible, reason: eligible.length + ' 条投递持有持久化的原生拒绝/撤回判定（从未受理），可经显式授权重投' }
  }
  const landedFinished = incomplete.filter(d => receipts?.get(d.id)?.landed).map(d => d.id)
  if (landedFinished.length > 0) {
    return { state: 'needs-verification', deliveries: landedFinished.map(id => ({ id, reason: '投递已落地且回合已结束，但席位仍未释放（原生屏障外可能有未登记活动）' })) }
  }
  if (incomplete.length === 0) {
    if (record.sessionId === null || record.deliveries.length === 0) {
      return { state: 'interrupted-preparation', reason: '席位占用但尚无投递记录（准备阶段中断），登记证明无任何指令发出过' }
    }
    return { state: 'receipt-restored', reason: '丢失回执已核回且回合已结束；席位释放交给原生停稳屏障，绝不自动重投' }
  }
  return { state: 'needs-verification', reason: '席位占用但无法定位未完成的投递' }
}

function summarizeReceipts(events, deliveries) {
  const receipts = new Map()
  for (const delivery of deliveries) {
    // 与 classifyRecovery 的 incomplete 口径一致：已关闭（rejected）或回合已证毕的不需要核对。
    if (delivery.status === 'rejected') continue
    if (delivery.status !== 'requested' && delivery.status !== 'unknown' && delivery.userSeq !== null && delivery.endSeq !== null && delivery.endSeq !== undefined) continue
    const observed = summarizeDelivery(events, delivery.id)
    if (observed) {
      receipts.set(delivery.id, { landed: true, userSeq: observed.userSeq, endSeq: observed.endSeq, endKind: observed.endKind })
    } else {
      receipts.set(delivery.id, { landed: false, inLog: false, userSeq: null, endSeq: null, endKind: null })
    }
  }
  return receipts
}

async function readSessionFacts(sessionController, sessionId, signal) {
  let events = null
  let eventsError = null
  try { events = await readSessionEvents(sessionController, sessionId, signal) } catch (error) { eventsError = error }
  let state = null
  let stateError = null
  try { state = await sessionController.state({ sessionId }, signal) } catch (error) { stateError = error }
  const notFound = isNotFoundError(eventsError) && isNotFoundError(stateError)
  const unreadable = !notFound && (events === null || state === null)
  const listed = await sessionController.list({}, signal).catch(() => null)
  const rows = Array.isArray(listed?.items) ? listed.items : []
  const row = rows.find(item => item.sessionId === sessionId) ?? null
  const childRows = rows.filter(item => item.parentSessionId === sessionId)
  const queue = nativeWorkQueue(state?.queue)
  return {
    events, eventsError, state, stateError, notFound, unreadable, row, childRows, allRows: rows, listError: !Array.isArray(listed?.items), queue,
    running: state?.running ?? null,
    pendingInput: Array.isArray(state?.pendingInput) ? state.pendingInput : [],
  }
}

function sessionView(facts, record) {
  if (record.sessionId === null) {
    return { status: 'readable', running: false, pendingInput: [], cwd: null, row: null, queue: [], events: [], eventsError: null, stateError: null, childRows: [], allRows: [], agentAvailable: null, agentPresent: null, listReadable: true }
  }
  if (facts.notFound) {
    return { status: 'not-found', running: null, pendingInput: [], cwd: null, row: facts.row, queue: [], events: facts.events ?? [], eventsError: facts.eventsError, stateError: facts.stateError, childRows: [], allRows: facts.allRows ?? [], agentAvailable: null, agentPresent: null, listReadable: facts.listError === false }
  }
  if (facts.unreadable) {
    return { status: 'unreadable', running: null, pendingInput: [], cwd: null, row: facts.row, queue: [], events: facts.events ?? [], eventsError: facts.eventsError, stateError: facts.stateError, error: slice(facts.eventsError?.message ?? facts.stateError?.message ?? '原生读取失败'), childRows: [], allRows: facts.allRows ?? [], agentAvailable: null, agentPresent: null, listReadable: facts.listError === false }
  }
  return {
    status: 'readable', running: facts.running, pendingInput: facts.pendingInput,
    cwd: facts.events?.findLast(event => event.type === 'workspace-root/change')?.data?.cwd ?? facts.row?.cwd ?? facts.state?.cwd ?? null,
    row: facts.row, queue: facts.queue, events: facts.events, eventsError: null, stateError: null,
    childRows: facts.childRows, allRows: facts.allRows,
    agentAvailable: facts.row?.agentAvailable ?? null, agentPresent: null, listReadable: facts.listError === false,
  }
}

const RECOVERY_ACTIONS = new Set(['inspect', 'redispatch', 'reopen'])
const recoveryChains = new Map()

/**
 * Read-only reconcile of ONE managed issue from REAL native inputs (T58b / #81
 * reuses this as the per-error 重查 core). It backfills persisted receipts,
 * folds the manual gate, retires zombie turns and releases a seat ONLY with
 * explicit settle evidence; the classification follows the same evidence
 * discipline as recovery. Mutations are limited to this one issue's ledger
 * record; nothing is ever re-sent here.
 */
export async function reconcileIssueExecution({
  cancelOpenTurn = true,
  userEvents = null,
  repoKey,
  number,
  executionStore,
  sessionController,
  agents = null,
  subagents = null,
  jobs = null,
  workspaceRegistry = null,
  intakeStore = null,
  resolveSpace = null,
  signal = null,
} = {}) {
  if (!executionStore) throw new Error('核对需要执行登记存储。')
  if (!sessionController) throw new Error('核对需要原生会话服务。')
  const abort = signal ?? AbortSignal.timeout(60_000)
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const initial = executionStore.getByIssue(repoKey, number)
  if (!initial) {
    throw new Error('工单 ' + repoKey + '#' + number + ' 没有执行登记；未派单过的工单没有可核对现场（可用进度查询核对）。')
  }

  // 1) 停稳同步（纯核对）：回填持久回执、折叠人工门、证据充分时释放席位。
  //    这一步零投递；任何读取受阻都以异常/标记呈现，绝不用旧快照猜测。
  //    重启后原生屏障（Agent 就绪）可能滞后，证据完整时多核对至多三轮。
  let syncError = null
  const runSyncOnce = async () => {
    try {
      await syncExecution({ executionStore, executionId: initial.id, sessionController, agents, subagents, jobs, userEvents, signal: abort })
      syncError = null
    } catch (error) {
      syncError = error
    }
    return executionStore.getByIssue(repoKey, number)
  }
  let record = await runSyncOnce()

  // 2) 真实原生输入：持久日志 + 队列 + 会话行/状态 + 工作树 Git 现场。
  let facts = null
  if (record.sessionId !== null) {
    facts = await readSessionFacts(sessionController, record.sessionId, abort)
  }
  const session = facts === null ? sessionView(null, record) : sessionView(facts, record)

  // 3) 回执核对：能读日志时逐键对照；正向命中即核回。缺席不证明任何负事实。
  let receipts = new Map()
  if (session.status === 'readable' && Array.isArray(session.events)) {
    receipts = summarizeReceipts(session.events, record.deliveries ?? [])
    for (const [id, receipt] of receipts) {
      if (receipt.landed) continue
      receipt.inQueue = session.queue.some(item => item?.rpcId === id)
      if (!receipt.inLog) receipt.inLog = false
      if (receipt.inQueue) receipt.landed = true
    }
  } else if (session.status !== 'readable') {
    for (const delivery of record.deliveries ?? []) {
      if (delivery.userSeq === null || delivery.status === 'requested' || delivery.status === 'unknown') {
        receipts.set(delivery.id, { landed: false, inLog: false, inQueue: false, probeError: slice(session.error ?? '原生会话不可读') })
      }
    }
  }
  // 意外中断（Host 崩溃/重启）可能留下「日志里回合仍开放、但会话已无人驱动」的
  // 僵尸回合：running=false、队列为空、无待答、日志 turn/start 无对应 turn/end。
  // 核对先用原生 cancel 收尾（与用户在原会话的停止同一原生操作，零投递），再同步
  // 台账；保守落人工门（#26 语义：回合非正常结束不自动续做）。
  let zombieTurnRecovered = false
  if (cancelOpenTurn && session.status === 'readable' && Array.isArray(session.events) && session.running === false
    && session.queue.length === 0 && session.pendingInput.length === 0
    && typeof sessionController.cancel === 'function') {
    const turns = summarizeTurns(session.events)
    if (turns.open === true) {
      try {
        await sessionController.cancel({ sessionId: record.sessionId }, abort)
        zombieTurnRecovered = true
      } catch { /* cancel 受阻则保持待核实方向 */ }
      if (zombieTurnRecovered) record = await runSyncOnce()
    }
  }
  // 僵尸回合已收尾但席位仍占用、且回执显示回合已结束时，原生屏障可能刚就绪：补一轮同步。
  if (zombieTurnRecovered && record.seats.at(-1)?.status === 'held') {
    await sleep(400)
    record = await runSyncOnce()
  }
  // 崩溃/重启后，会话的 Agent 可能整体休眠（原生行 agentAvailable=false 且
  // agents.get 拿不到对象）：没有运行时，任何工作都不可能还在推进。仅当回合已从
  // 持久日志确切结束（turn/end 在投递 userSeq 之后）、后台任务服务可查且无在跑
  // 任务、原生子树无在跑会话、队列/待答为空时，停稳屏障的缺失才由核对以显式证据
  // 补齐（recovery-completed-round-agent-dormant）；查不到屏障也查不到确切结束时
  // 席位保持占用，绝不凭沉默释放。
  let dormantAgentRelease = false
  try { session.agentPresent = typeof agents?.get === 'function' ? Boolean(agents.get(record.sessionId)) : null } catch { session.agentPresent = null }
  if (!zombieTurnRecovered && record.seats.at(-1)?.status === 'held' && session.status === 'readable'
    && Array.isArray(session.events) && session.agentPresent === false && session.agentAvailable === false
    && session.running === false && session.queue.length === 0 && session.pendingInput.length === 0) {
    const turns = summarizeTurns(session.events)
    const seat = record.seats.at(-1)
    const seatDelivery = seat?.deliveryId ? record.deliveries.find(d => d.id === seat.deliveryId) ?? null : null
    const landed = seatDelivery && seatDelivery.userSeq !== null && seatDelivery.userSeq !== undefined
    const subtreeRunning = session.allRows.some(row => {
      let parent = row.parentSessionId ?? null
      let guard = 0
      while (parent !== null && guard < 64) {
        if (parent === record.sessionId) return row.running === true
        const next = session.allRows.find(item => item.sessionId === parent)
        if (!next) break
        parent = next.parentSessionId ?? null
        guard += 1
      }
      return false
    })
    let activeJobs = null
    if (jobs && typeof jobs.list === 'function') {
      activeJobs = activeJobsFor(jobs, record.sessionId)
    }
    const jobsReadable = activeJobs !== null && !activeJobs.some(job => job.error)
    if (turns.open === false && turns.lastEnd !== null && landed && turns.lastEnd.seq > seatDelivery.userSeq
      && jobsReadable && activeJobs.length === 0 && subtreeRunning === false) {
      executionStore.releaseSeat(record.id, {
        reason: 'recovery-completed-round-agent-dormant',
        evidence: {
          turns: { lastEndSeq: turns.lastEnd.seq, endKind: turns.lastEnd.reason ?? null },
          deliveryId: seatDelivery.id, userSeq: seatDelivery.userSeq,
          session: { agentAvailable: false, agentPresent: false, running: false, queue: 0, jobs: 0, subtreeRunning: false },
        },
      })
      dormantAgentRelease = true
      record = executionStore.getByIssue(repoKey, number)
    }
  }
  record = executionStore.getByIssue(repoKey, number)
  const isNoWt = isNoWorktreeExecution(record)
  const intake = isNoWt ? (intakeStore?.listTakeovers?.().find(item => item.repoKey === repoKey && item.number === number) ?? null) : null
  const worktree = isNoWt ? noWorktreeFacts(record, { intake, resolveSpace, workspaceRegistry }) : gitFacts(record.worktreePath)
  const expectedCwd = isNoWt ? (worktree.workspacePath ?? null) : record.worktreePath
  const classification = classifyRecovery({ record, session, pendingInput: session.pendingInput, receipts, expectedCwd })
  // classification 可能在同步/收尾之后变化（如收据核回、席位释放），调用方用最新值。
  return {
    record, classification, session, receipts, worktree, syncError,
    zombieTurnRecovered, dormantAgentRelease,
  }
}

/**
 * Strictly READ-ONLY field inspection of ONE managed issue (T58b / #81 重查).
 * It reads the durable log/queue/state and the worktree Git facts and applies
 * the same classification as recovery, but never syncs the ledger, never
 * cancels a zombie turn, never releases a seat and never delivers anything.
 * Receipts observed in the native log are reported as evidence without
 * backfilling; the formal recovery entry performs any backfill in an
 * authorized turn.
 */
export async function inspectIssueReadonly({
  repoKey,
  number,
  executionStore,
  sessionController,
  signal = null,
} = {}) {
  if (!executionStore) throw new Error('核对需要执行登记存储。')
  if (!sessionController) throw new Error('核对需要原生会话服务。')
  const abort = signal ?? AbortSignal.timeout(30_000)
  const record = executionStore.getByIssue(repoKey, number)
  if (!record) {
    throw new Error('工单 ' + repoKey + '#' + number + ' 没有执行登记；未派单过的工单没有可核对现场（可用进度查询核对）。')
  }
  let facts = null
  if (record.sessionId !== null) {
    facts = await readSessionFacts(sessionController, record.sessionId, abort)
  }
  const session = facts === null ? sessionView(null, record) : sessionView(facts, record)
  let receipts = new Map()
  if (session.status === 'readable' && Array.isArray(session.events)) {
    receipts = summarizeReceipts(session.events, record.deliveries ?? [])
    for (const [id, receipt] of receipts) {
      if (receipt.landed) continue
      receipt.inQueue = session.queue.some(item => item?.rpcId === id)
      if (!receipt.inLog) receipt.inLog = false
      if (receipt.inQueue) receipt.landed = true
    }
  } else if (session.status !== 'readable') {
    for (const delivery of record.deliveries ?? []) {
      if (delivery.userSeq === null || delivery.status === 'requested' || delivery.status === 'unknown') {
        receipts.set(delivery.id, { landed: false, inLog: false, inQueue: false, probeError: slice(session.error ?? '原生会话不可读') })
      }
    }
  }
  const worktree = gitFacts(record.worktreePath)
  const classification = classifyRecovery({ record, session, pendingInput: session.pendingInput, receipts })
  return { record, session, receipts, worktree, classification }
}

// T58b / #81: a diagnostics retry draft pins the exact failure identity it was
// generated for. The pinned basis is re-verified INSIDE the per-issue lock,
// against the same trusted fingerprint projection the diagnostics page uses.
// A mismatch (the underlying failure moved or was swapped for another still
// retryable one) refuses with zero delivery — the constrained instruction is
// never downgraded into an unconstrained auto-redispatch.
const RETRY_BASIS_KINDS = new Set(['execution', 'delivery', 'compaction', 'recovery'])
function verifyErrorBasis({ errorBasis, record, worktreeStore }) {
  if (!errorBasis || typeof errorBasis !== 'object') return { ok: false, reason: '诊断错误限定缺失。' }
  if (!RETRY_BASIS_KINDS.has(errorBasis.kind)) return { ok: false, reason: '诊断错误限定类型不支持重试：' + String(errorBasis.kind) }
  if (typeof errorBasis.fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(errorBasis.fingerprint)) return { ok: false, reason: '诊断错误限定指纹无效。' }
  let worktrees = []
  try { worktrees = worktreeStore && typeof worktreeStore.list === 'function' ? worktreeStore.list() : [] } catch { worktrees = [] }
  const expected = errorFingerprint({
    errorKind: errorBasis.kind, code: errorBasis.code, issueKey: record.issueKey,
    deliveryId: typeof errorBasis.deliveryId === 'string' && errorBasis.deliveryId !== '' ? errorBasis.deliveryId : null,
    executions: [record], worktrees, supervision: [],
  })
  if (expected === null || expected !== errorBasis.fingerprint) {
    return { ok: false, reason: '诊断错误身份与当前登记不符（版本已变化或已解决）；拒绝重投，请刷新诊断后重新生成指令。' }
  }
  return { ok: true }
}

export async function recoverIssueExecution(options = {}) {
  // T57a: a closed Hive gate refuses BEFORE any read/mutation of the ledger,
  // native queue or session, so inspect cannot cancel or release either.
  const gate = options.gate ?? null
  if (gate !== null && typeof gate.canAct === 'function' && !gate.canAct()) {
    try { gate.recordBlocked?.('recover-' + (options.action ?? 'inspect')) } catch { /* evidence trail only */ }
    throw new Error('Hive 已停用或待人工继续：恢复核对、重投与另开在门闩关闭时不执行；请先在总管主会话核对（hive_lifecycle action=reconcile）并下达「继续 Hive」指令。')
  }
  const issueKey = `${options.repoKey}#${options.number}`
  const previous = recoveryChains.get(issueKey) ?? Promise.resolve()
  const run = previous.then(() => {
    options.signal?.throwIfAborted()
    return recoverIssueLocked({ ...options, gate })
  })
  const tail = run.catch(() => {})
  recoveryChains.set(issueKey, tail)
  try { return await run } finally {
    if (recoveryChains.get(issueKey) === tail) recoveryChains.delete(issueKey)
  }
}

/**
 * Reconcile and optionally recover ONE managed issue after a restart/interrupt.
 * See the header for the evidence discipline. Every mutation is persisted with
 * explicit evidence; refusal paths never touch the ledger.
 */
async function recoverIssueLocked({
  workingDirectory = null,
  repoKey,
  number,
  action = 'inspect',
  executionStore,
  intakeStore,
  sessionController,
  agents = null,
  subagents = null,
  jobs = null,
  workspaceRegistry = null,
  worktreeStore = null,
  iterationStore = null,
  liveSessions = null,
  setPermission = null,
  permissionPresets = null,
  stateDir = null,
  outputRoot = null,
  artifactRoots = null,
  verifySignature = null,
  verifiedArtifactReceipts = null,
  resolveSpace = null,
  verifyCaller = null,
  checkIssueFresh = null,
  onReconciled = null,
  prepareWorktree = null,
  managed = null,
  messageChannel = createMessageChannel({ executionStore }),
  modelForRole = null,
  gate = null,
  errorBasis = null,
  workRecordStore = null,
  arrangementStore = null,
  issueCoordination = null,
  listSpaces = null,
  env = process.env,
  signal = null,
} = {}) {
  if (!RECOVERY_ACTIONS.has(action)) throw new Error('未知恢复动作：' + action)
  if (!executionStore || !intakeStore) throw new Error('恢复需要执行登记与接管存储。')
  if (!sessionController) throw new Error('恢复需要原生会话服务。')
  const abort = signal ?? AbortSignal.timeout(60_000)
  const initial = executionStore.getByIssue(repoKey, number)
  if (!initial) {
    throw new Error('工单 ' + repoKey + '#' + number + ' 没有执行登记；未派单过的工单没有可恢复现场（可用进度查询核对）。')
  }
  const intake = intakeStore.listTakeovers().find(item => item.repoKey === repoKey && item.number === number) ?? null
  if (!intake) throw new Error('工单 ' + repoKey + '#' + number + ' 的接管记录缺失，拒绝恢复。')
  if (verifyCaller) await verifyCaller(initial)

  // #138: a standalone issue is verified against its OWN business-repo workspace,
  // bound remote and worktree before any recovery step. The coordination coordinationRepo
  // or manager identity can never stand in for it. A failed scene blocks redispatch/
  // reopen before any ledger/native mutation; inspect degrades read-only to
  // needs-verification without sync, cancel or release.
  let standaloneScene = null
  if (intake.standalone) {
    try {
      if (typeof resolveSpace !== 'function') throw new Error('恢复动作需要业务仓空间解析器。')
      standaloneScene = await assertStandaloneScene({
        space: resolveSpace(initial), intake, execution: initial, workspaceRegistry, env,
      })
    } catch (error) {
      if (action !== 'inspect') throw error
      const reason = slice(error?.message ?? String(error))
      return {
        action,
        issueKey: initial.issueKey,
        standalone: { ok: false, code: error?.code ?? 'STANDALONE_SCENE_UNVERIFIED', reason },
        classification: { state: 'needs-verification', reason: '独立单业务仓现场核对未通过：' + reason },
        syncError: null,
        zombieTurnRecovered: false,
        dormantAgentRelease: false,
        worktree: gitFacts(initial.worktreePath),
        record: summarizeRecord(initial),
      }
    }
  }

  // 1-3) 停稳同步、真实原生输入与回执核对复用 reconcileIssueExecution
  //      （T58b 单项错误重查与正式恢复是同一核对核心，证据口径一致）。
  const reconciled = await reconcileIssueExecution({ repoKey, number, executionStore, sessionController, agents, subagents, jobs, workspaceRegistry, intakeStore, resolveSpace, signal: abort, cancelOpenTurn: !managed })
  const { record, classification, session, receipts, worktree } = reconciled
  const result = {
    action,
    issueKey: record.issueKey,
    classification,
    syncError: reconciled.syncError === null ? null : slice(reconciled.syncError.message ?? reconciled.syncError),
    zombieTurnRecovered: reconciled.zombieTurnRecovered,
    dormantAgentRelease: reconciled.dormantAgentRelease,
    worktree,
    record: summarizeRecord(record),
    ...(standaloneScene ? { standalone: standaloneScene } : {}),
  }
  let coordinationRecheck = null
  if (typeof issueCoordination?.recheckBeforeAction === 'function') {
    if (gate?.canAct?.() !== false) issueCoordination.retry?.().catch?.(() => {})
    coordinationRecheck = issueCoordination.recheckBeforeAction({
      spaceId: record.spaceId,
      issueKey: record.issueKey,
      expectedPlanDigest: record.planContinuation?.planDigest ?? null,
    })
    result.coordinationRecheck = coordinationRecheck
  }
  if (action === 'inspect') return result
  if (coordinationRecheck?.stale === true) {
    const error = new Error('恢复动作 ' + action + ' 被拦截：协同重查发现分工或计划已更新，请先按链接只读重读最新计划：' + (coordinationRecheck.latestCommentUrl ?? record.issueKey))
    error.code = 'RECOVERY_PLAN_STALE'
    error.result = result
    throw error
  }

  // 4) 授权动作的共同前置：人工门/待答已被 classification 拦截；再核工单仍授权。
  if (classification.state !== 'provably-lost' && classification.state !== 'interrupted-preparation' && classification.state !== 'session-unrecoverable') {
    const error = new Error('恢复动作 ' + action + ' 被拒绝：当前分类为 ' + classification.state + '（' + slice(classification.reason) + '），不允许重投或另开。')
    error.code = 'RECOVERY_STATE_MISMATCH'
    error.result = result
    throw error
  }
  if (action === 'redispatch' && classification.state === 'session-unrecoverable') {
    const error = new Error('原会话不可找回：不能向丢失的会话重投；如需继续请在明确要求下使用 reopen 另开（保留原关联）。')
    error.code = 'RECOVERY_STATE_MISMATCH'
    error.result = result
    throw error
  }
  if (action === 'reopen' && classification.state !== 'session-unrecoverable') {
    const error = new Error('reopen 仅适用于原会话不可找回的登记；当前分类为 ' + classification.state + '。')
    error.code = 'RECOVERY_STATE_MISMATCH'
    error.result = result
    throw error
  }
  // T58b：带诊断错误限定的重投在锁内复验身份；失配拒绝且绝不退级自动重投。
  if (errorBasis) {
    if (action !== 'redispatch') {
      const error = new Error('恢复动作被拒绝：诊断错误限定只与明确重投一起使用。')
      error.code = 'RECOVERY_IDENTITY_MISMATCH'
      error.result = result
      throw error
    }
    const basisCheck = verifyErrorBasis({ errorBasis, record, worktreeStore })
    if (!basisCheck.ok) {
      const error = new Error('恢复动作被拒绝：' + basisCheck.reason)
      error.code = 'RECOVERY_IDENTITY_MISMATCH'
      error.result = result
      throw error
    }
  }
  if (typeof checkIssueFresh === 'function') {
    const fresh = await checkIssueFresh(record).catch(error => {
      const wrapped = new Error('工单最新状态读取受阻，恢复等待：' + slice(error?.message ?? error))
      wrapped.code = 'RECOVERY_FRESHNESS_UNREADABLE'
      wrapped.result = result
      throw wrapped
    })
    if (fresh?.state === 'CLOSED') {
      const error = new Error('工单已关闭，拒绝恢复投递。')
      error.code = 'RECOVERY_ISSUE_CLOSED'
      error.result = result
      throw error
    }
  }
  if (typeof resolveSpace !== 'function') throw new Error('恢复动作需要空间解析器。')
  const space = resolveSpace(record)
  const seat = record.seats.at(-1)
  const issueKey = record.issueKey
  const dispatch = async options => {
    const { deliveryId } = options
    const outcome = await messageChannel.sendFormalDispatch({
      eventId: `formal-resume:${issueKey}:${deliveryId}`,
      messageId: deliveryId,
      issueKey,
      spaceId: space.id,
      resume: true,
      admit: managed?.allowed ?? (() => gate?.canAct?.() !== false),
    }, () => dispatchIssueExecution({ ...options, workingDirectory, modelForRole }))
    if (outcome.skipped) throw new Error('恢复投递未获准：' + outcome.reason)
    return outcome.record
  }
  // 分类与授权核对的现场以此时登记的会话为准；释放/投递之间任何会话变更都在
  // 锁内被 #25/#26 的原会话约束拒绝，绝不自动另开。
  const verifiedSessionId = record.sessionId
  const recoverySlot = { slotId: seat.slotId, status: 'granted', spaceId: space.id, issueKey, resources: seat.resources ?? [], expiresAt: null }
  const verifyRecoveryCandidate = ({ currentRecord, currentIntake, currentSpace, repoWorkspacePath = null }) => {
    const execTarget = currentRecord?.verificationTarget == null ? null : normalizeVerificationTarget(currentRecord.verificationTarget)
    const intakeTarget = currentIntake?.verificationTarget == null ? null : normalizeVerificationTarget(currentIntake.verificationTarget)
    if (execTarget && intakeTarget) assertTargetMatches(execTarget, intakeTarget)
    let resolvedRepoPath = repoWorkspacePath
    if (!resolvedRepoPath && currentSpace && currentIntake?.repoKey) {
      try { resolvedRepoPath = resolveNoWorktreeWorkspace({ space: currentSpace, intake: currentIntake, workspaceRegistry }).workspacePath } catch { resolvedRepoPath = currentSpace?.repo?.workspacePath ?? null }
    }
    return verifyCandidateStateForRecovery({
      record: currentRecord,
      intake: currentIntake,
      space: currentSpace,
      executionStore,
      stateDir,
      outputRoot,
      repoWorkspacePath: resolvedRepoPath,
      artifactRoots,
      verifySignature,
      verifiedArtifactReceipts,
      execTarget,
      intakeTarget,
    })
  }

  if (action === 'redispatch') {
    // #138: a non-empty native queue means work is still pending; never push a
    // second prompt on top of it even when a persisted receipt looks rejected.
    if (intake.standalone && Array.isArray(session.queue) && session.queue.length > 0) {
      const error = new Error('原执行会话仍有 ' + session.queue.length + ' 条排队请求，拒绝重投（已有执行仍在排队）。')
      error.code = 'RECOVERY_EXECUTION_PENDING'
      error.result = result
      throw error
    }
    // 5a) 仅持久化的原生拒绝/撤回（从未受理）可经授权重投：旧键原样保留（已关闭，
    // 永不重发），席位带证释放后用新稳定键补投；#25/#26 的原会话约束随锁传递，
    // 同步窗口内会话被替换时拒绝投递而不是自动另开。
    const isNoWt = isNoWorktreeExecution(record)
    if (!isNoWt) {
      const writerCheck = checkSharedWriterHeld({ worktreeStore, worktreeId: record.worktreeId, repoKey, number, issueKey, action: '重投' })
      if (!writerCheck.ok) {
        const err = new Error(writerCheck.message)
        err.code = writerCheck.code
        throw err
      }
    }
    const nwWorkspace = isNoWt ? resolveNoWorktreeWorkspace({ space, intake, workspaceRegistry }) : null
    verifyRecoveryCandidate({ currentRecord: record, currentIntake: intake, currentSpace: space, repoWorkspacePath: nwWorkspace?.workspacePath ?? null })
    if (classification.state === 'provably-lost') {
      if (record.sessionId === null) throw new Error('登记无执行会话，不能向空会话重投。')
      if (session.status !== 'readable') throw new Error('原执行会话不可核对，拒绝重投。')
      if (session.running === true) throw new Error('原执行会话仍在运行，拒绝重投（不会抢占）。')
      if (session.cwd === undefined || session.cwd === null) throw new Error('会话工作目录未知，拒绝重投。')
      if (isNoWt) {
        if (!sameDirectory(session.cwd, nwWorkspace.workspacePath)) throw new Error('无工作树会话工作目录与绑定仓库工作区不一致，拒绝重投。')
      } else {
        if (record.worktreePath && session.cwd !== record.worktreePath) throw new Error('会话工作目录与登记工作树不一致，拒绝重投。')
        if (!worktree.readable) throw new Error('工作树 Git 现场不可读，拒绝重投。')
      }
      const eligibleIds = classification.deliveries.map(item => item.id)
      executionStore.releaseSeat(record.id, {
        reason: 'recovery-provably-lost',
        evidence: { deliveries: eligibleIds, basis: 'persisted native rejection/withdrawal (never admitted)', receipts: Object.fromEntries([...receipts].map(([id, r]) => [id, { landed: r.landed, inLog: r.inLog, inQueue: r.inQueue }])) },
      })
    } else if (!isNoWt && !worktree.readable) {
      throw new Error('工作树 Git 现场不可读，拒绝重投。')
    }
    const before = executionStore.getByIssue(repoKey, number)
    const newDeliveryId = 'hive-recovery-' + number + '-' + (before.deliveries.length + 1)
    const dispatched = await dispatch({
      space,
      intake,
      slot: recoverySlot,
      intakeStore,
      worktreeStore,
      iterationStore,
      executionStore,
      sessionController,
      workspaceRegistry,
      agents,
      subagents,
      jobs,
      liveSessions,
      setPermission,
      permissionPresets,
      noWorktree: isNoWt ? true : null,
      worktreeMode: isNoWt ? 'no-worktree' : null,
      workKind: isNoWt ? (record.workKind ?? intake.workKind ?? null) : null,
      verificationTarget: isNoWt ? (record.verificationTarget ?? intake.verificationTarget ?? null) : null,
      stateDir,
      outputRoot,
      artifactRoots,
      verifySignature,
      verifiedArtifactReceipts,
      workRecordStore,
      arrangementStore,
      issueCoordination,
      listSpaces,
      expectedPlanDigest: record.planContinuation?.planDigest ?? null,
      deliveryId: newDeliveryId,
      instruction: '',
      prepareWorktree: prepareWorktree ?? undefined,
      // #25/#26 原会话约束：锁内登记会话与核对现场不一致即拒绝投递，绝不自动另开。
      originalSessionId: verifiedSessionId,
      env,
      signal: abort,
    })
    const after = executionStore.getByIssue(repoKey, number)
    const lostIds = classification.state === 'provably-lost' ? classification.deliveries.map(item => item.id) : []
    if (after.resume && lostIds.includes(after.resume.deliveryId)) {
      executionStore.update(after.id, next => {
        next.resume = { ...next.resume, deliveryId: newDeliveryId, at: new Date().toISOString() }
      })
    }
    if (typeof onReconciled === 'function' && after.sessionId) onReconciled(after.sessionId)
    return { ...result, redispatch: { deliveryId: newDeliveryId, sessionId: dispatched.sessionId }, record: summarizeRecord(after) }
  }

  // 5b) reopen：无工作树验证/调查只核对绑定仓库工作区且保持只读预设，
  // 无需 Git 分支或 worktreeStore 登记；普通工作树仍完整执行 #75/Q97 保全门槛。
  const isNoWt = isNoWorktreeExecution(record)
  async function occupantsOf(rows, target) {
    const occupants = []
    for (const row of rows) {
      if (row.sessionId === record.sessionId) continue
      if (!sameDirectory(row.cwd, target) && !sameDirectory(row.cwd, space.repo?.workspacePath)
        && !agents?.get?.(row.sessionId)?.session) continue
      try {
        if (sameDirectory(await listedDirectory(row, agents, workingDirectory, sessionController, abort), target)) occupants.push(row)
      } catch (error) {
        if (!isNotFoundError(error)) throw new Error('无法核实原会话工作树占用，拒绝另开。')
      }
    }
    return occupants
  }
  let preservation = null
  let evidence
  if (isNoWt) {
    const nwWorkspace = resolveNoWorktreeWorkspace({ space, intake, workspaceRegistry })
    if (session.status !== 'not-found' || (managed && session.row)) throw new Error('原会话仍可核对，不属于不可找回；拒绝另开。')
    if (session.listReadable !== true) throw new Error('原生会话列表不可读，无法核对占用；保持待核实，拒绝另开。')
    verifyRecoveryCandidate({ currentRecord: record, currentIntake: intake, currentSpace: space, repoWorkspacePath: nwWorkspace.workspacePath })
    evidence = {
      originalSessionId: record.originalSessionId ?? record.sessionId,
      mode: 'no-worktree',
      workspacePath: nwWorkspace.workspacePath,
    }
  } else {
    verifyRecoveryCandidate({ currentRecord: record, currentIntake: intake, currentSpace: space })
    preservation = preservationFacts(record, worktreeStore)
    result.preservation = { reasons: preservation.reasons, registered: preservation.registered, git: preservation.git }
    if (preservation.reasons.length > 0) {
      throw new Error('工作树保全门槛未通过：' + preservation.reasons.join('；') + '。保留原登记与会话关联，不另开。')
    }
    if (session.status !== 'not-found' || (managed && session.row)) throw new Error('原会话仍可核对，不属于不可找回；拒绝另开。')
    if (session.listReadable !== true) throw new Error('原生会话列表不可读，无法核对占用；保持待核实，拒绝另开。')
    const canonicalWt = path.normalize(fs.realpathSync(preservation.registered ? preservation.registered.path : record.worktreePath))
    const occupants = await occupantsOf(session.allRows, canonicalWt)
    const alive = []
    const unknown = []
    for (const row of occupants) {
      let probe = null
      try { probe = await sessionController.events({ address: { kind: 'session', sessionId: row.sessionId }, maxMessages: 1 }, abort) } catch (error) { probe = error }
      if (probe === null || isNotFoundError(probe)) continue // 已死的登记行不占用
      if (probe instanceof Error) unknown.push(row.sessionId)
      else alive.push(row.sessionId)
    }
    if (alive.length > 0 || unknown.length > 0) {
      throw new Error('工作树路径占用无法排除（在跑 ' + alive.length + '，不可判定 ' + unknown.length + '）；按保全门槛拒绝另开，避免覆盖其他现场。')
    }
    evidence = { originalSessionId: record.originalSessionId ?? record.sessionId,
      preservation: { registered: preservation.registered, head: preservation.git.head, branch: preservation.git.branch } }
  }
  const canonicalWt = preservation ? path.normalize(fs.realpathSync(preservation.registered ? preservation.registered.path : record.worktreePath)) : null
  // The dispatch lock owns the final proof and seat transfer. No native stop or resend.
  const replaceMissing = managed && (async () => {
    const live = await readSessionFacts(sessionController, record.sessionId, abort)
    const agent = agents?.get?.(record.sessionId)
    const current = executionStore.getById(record.id)
    if (!live.notFound || live.listError || live.row || live.childRows.some(row => row.running)
      || (agent && agent.status !== 'idle') || activeJobsFor(jobs, record.sessionId).length
      || current?.sessionId !== managed.sessionId || record.sessionId !== managed.sessionId || record.id !== managed.id
      || current.seats.at(-1)?.status !== 'held' || current.seats.at(-1).deliveryId !== managed.deliveryId
      || current.deliveries.at(-1)?.id !== managed.deliveryId || current.deliveries.at(-1).endKind) {
      throw new Error('原会话丢失、执行占用或工作树现场无法再次确认，保留原登记。')
    }
    if (isNoWt) {
      const freshIntake = intakeStore.listTakeovers().find(item => item.repoKey === repoKey && item.number === number && item.spaceId === current.spaceId) ?? null
      const liveSpace = typeof resolveSpace === 'function' ? resolveSpace(current) : space
      if (!isNoWorktreeExecution(current) || !freshIntake || !liveSpace || liveSpace.id !== current.spaceId) {
        throw new Error('无工作树现场已漂移，保留原登记。')
      }
      const nwCheck = resolveNoWorktreeWorkspace({ space: liveSpace, intake: freshIntake, workspaceRegistry })
      const recordedWsId = current.sessions?.at(-1)?.workspaceId ?? null
      if (nwCheck.workspacePath !== evidence.workspacePath
        || (recordedWsId && recordedWsId !== nwCheck.workspaceId)
        || current.worktreeId !== null || current.worktreePath !== null
        || JSON.stringify(current.verificationTarget ?? null) !== JSON.stringify(record.verificationTarget ?? null)
        || JSON.stringify(freshIntake.verificationTarget ?? null) !== JSON.stringify(intake.verificationTarget ?? null)
        || JSON.stringify(current.candidateResolution ?? null) !== JSON.stringify(record.candidateResolution ?? null)) {
        throw new Error('无工作树绑定工作区或受验对象已变化，保留原登记。')
      }
      verifyRecoveryCandidate({ currentRecord: current, currentIntake: freshIntake, currentSpace: liveSpace, repoWorkspacePath: nwCheck.workspacePath })
      return evidence
    }
    const freshIntake = intakeStore.listTakeovers().find(item => item.repoKey === repoKey && item.number === number && item.spaceId === current.spaceId) ?? null
    const liveSpace = typeof resolveSpace === 'function' ? resolveSpace(current) : space
    if (current.candidateResolution || record.candidateResolution || current.verificationTarget || record.verificationTarget) {
      if (!freshIntake || !liveSpace || liveSpace.id !== current.spaceId
        || JSON.stringify(current.verificationTarget ?? null) !== JSON.stringify(record.verificationTarget ?? null)
        || JSON.stringify(freshIntake.verificationTarget ?? null) !== JSON.stringify(intake.verificationTarget ?? null)
        || JSON.stringify(current.candidateResolution ?? null) !== JSON.stringify(record.candidateResolution ?? null)) {
        throw new Error('受验对象或产物记录已漂移，保留原登记。')
      }
      verifyRecoveryCandidate({ currentRecord: current, currentIntake: freshIntake, currentSpace: liveSpace })
    }
    const check = preservationFacts(record, worktreeStore)
    if ((await occupantsOf(live.allRows, canonicalWt)).length
      || check.reasons.length || check.git.head !== preservation.git.head
      || current.worktreeId !== check.registered.id || current.branch !== check.registered.branch
      || current.baseCommit !== check.registered.baseCommit || current.worktreePath !== record.worktreePath) {
      throw new Error('原会话丢失、执行占用或工作树现场无法再次确认，保留原登记。')
    }
    return evidence
  })
  if (!isNoWt) {
    const writerCheck = checkSharedWriterHeld({ worktreeStore, worktreeId: record.worktreeId, repoKey, number, issueKey, action: '重开' })
    if (!writerCheck.ok && writerCheck.code === 'SHARED_WORKTREE_WRITER_CONFLICT') {
      const err = new Error(writerCheck.message)
      err.code = writerCheck.code
      throw err
    }
  }
  if (!managed) executionStore.releaseSeat(record.id, { reason: 'recovery-session-unrecoverable', evidence })
  const reopened = executionStore.getByIssue(repoKey, number)
  const newDeliveryId = 'hive-recovery-' + number + '-' + (reopened.deliveries.length + 1)
  const dispatched = await dispatch({
    space,
    intake,
    slot: recoverySlot,
    intakeStore,
    worktreeStore,
    iterationStore,
    executionStore,
    sessionController,
    workspaceRegistry,
    agents,
    subagents,
    jobs,
    liveSessions,
    setPermission,
    permissionPresets,
    noWorktree: isNoWt ? true : null,
    worktreeMode: isNoWt ? 'no-worktree' : null,
    workKind: isNoWt ? (record.workKind ?? intake.workKind ?? null) : null,
    verificationTarget: isNoWt ? (record.verificationTarget ?? intake.verificationTarget ?? null) : null,
    stateDir,
    outputRoot,
    artifactRoots,
    verifySignature,
    verifiedArtifactReceipts,
    workRecordStore,
    arrangementStore,
    issueCoordination,
    listSpaces,
    expectedPlanDigest: record.planContinuation?.planDigest ?? null,
    deliveryId: newDeliveryId,
    instruction: managed?.instruction ?? '',
    openNewSession: managed ? null : 'user-requested',
    verifiedSessionNotFound: true,
    replaceMissing: replaceMissing || null,
    stillAllowed: managed?.allowed,
    beforePrompt: managed ? async current => {
      if (current.sessions.at(-1)?.replaces !== record.sessionId || current.sessionId !== current.sessions.at(-1)?.sessionId
        || current.seats.at(-1)?.deliveryId !== null) throw new Error('接续会话已被接管，拒绝投递。')
      return { proceed: true }
    } : null,
    prepareWorktree: managed && !isNoWt ? async () => ({ record: preservation.registered }) : prepareWorktree ?? undefined,
    env,
    signal: abort,
  })
  const after = executionStore.getByIssue(repoKey, number)
  if (typeof onReconciled === 'function' && after.sessionId) onReconciled(after.sessionId)
  return { ...result, reopen: { deliveryId: newDeliveryId, sessionId: dispatched.sessionId, previousSessionId: record.sessionId }, record: summarizeRecord(after) }
}

function summarizeRecord(record) {
  return {
    id: record.id,
    issueKey: record.issueKey,
    status: record.status,
    sessionId: record.sessionId,
    originalSessionId: record.originalSessionId,
    worktreePath: record.worktreePath,
    seat: record.seats.at(-1)?.status ?? null,
    releaseReason: record.seats.at(-1)?.releaseReason ?? null,
    manualGate: record.manualGate ?? null,
    deliveries: (record.deliveries ?? []).map(delivery => ({
      id: delivery.id, status: delivery.status, userSeq: delivery.userSeq ?? null,
      endSeq: delivery.endSeq ?? null, endKind: delivery.endKind ?? null, error: delivery.error ?? null,
    })),
  }
}
