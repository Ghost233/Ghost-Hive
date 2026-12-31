// On-demand safe reuse of native execution sessions (Hive #184 M5 / #224).
//
// Reuse is opportunistic, never assumed: a native session may move between
// tickets only when both tickets are settled, the session is idle, the old
// worktree is clean on its registered branch (and current candidate when a
// review exists), and the native working directory + workspace membership
// really moved. Otherwise a suitable new session is opened while the old
// ticket's results, ownership and directory stay intact.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { workspaceDirectory, ownsDirectory, repositoryWorkspace, createInWorkspace } from '../workspace.js'

const execFileAsync = promisify(execFile)
const defaultExec = (cwd, args) => execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
const sessionLocks = new Map()

/** Serialize every claim/switch decision for one native session inside this process. */
export function withSessionReuseLock(sessionId, task) {
  const key = String(sessionId)
  const previous = sessionLocks.get(key) ?? Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const tail = previous.then(() => gate)
  sessionLocks.set(key, tail)
  return previous.then(task, task).finally(() => {
    release()
    if (sessionLocks.get(key) === tail) sessionLocks.delete(key)
  })
}

function canonical(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try { return fs.realpathSync(value) } catch { return null }
}

function sameDir(left, right) {
  const a = canonical(left)
  return a !== null && a === canonical(right)
}

function effectiveCwd({ workingDirectory, agent }) {
  try { return workingDirectory.get(agent.session ?? agent) } catch { return null }
}

async function gitText(exec, cwd, args) {
  try {
    const out = await exec(cwd, args)
    return String(out?.stdout ?? out ?? '').trim()
  } catch { return null }
}

/** Read-only inspection of one worktree: clean, exact branch and optional exact candidate. */
export async function inspectWorktree({ worktreePath, branch, candidate = null, exec = defaultExec }) {
  const dir = canonical(worktreePath)
  if (dir === null) return { ok: false, reason: 'worktree-missing', worktreePath: worktreePath ?? null }
  const top = await gitText(exec, dir, ['rev-parse', '--show-toplevel'])
  if (top === null || canonical(top) !== dir) return { ok: false, reason: 'worktree-root-mismatch', worktreePath: dir }
  const status = await gitText(exec, dir, ['status', '--porcelain'])
  if (status === null) return { ok: false, reason: 'worktree-unreadable', worktreePath: dir }
  if (status !== '') return { ok: false, reason: 'worktree-dirty', worktreePath: dir, dirty: status.split('\n').filter(Boolean) }
  const head = await gitText(exec, dir, ['rev-parse', 'HEAD'])
  const actualBranch = await gitText(exec, dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (head === null || actualBranch === null) return { ok: false, reason: 'worktree-unreadable', worktreePath: dir }
  if (typeof branch !== 'string' || actualBranch !== branch) return { ok: false, reason: 'branch-mismatch', worktreePath: dir, head, actualBranch, expectedBranch: branch ?? null }
  if (candidate !== null && head !== candidate) return { ok: false, reason: 'candidate-mismatch', worktreePath: dir, head, expectedCandidate: candidate, actualBranch }
  return { ok: true, worktreePath: dir, head, branch: actualBranch, clean: true }
}

async function gitRaw(exec, cwd, args) {
  try {
    const out = await exec(cwd, args)
    return String(out?.stdout ?? out ?? '')
  } catch { return null }
}

async function uncommittedSnapshot(dir, exec = defaultExec) {
  const rawStatus = await gitRaw(exec, dir, ['status', '--porcelain=v1', '-z', '-uall'])
  if (rawStatus === null) return { ok: false, reason: 'worktree-unreadable' }
  const tokens = rawStatus.split('\0').filter(Boolean)
  if (tokens.length === 0) return { ok: true, clean: true, files: [], digest: null }
  const diff = await gitRaw(exec, dir, ['diff', 'HEAD', '--no-ext-diff', '--binary'])
  if (diff === null) return { ok: false, reason: 'worktree-unreadable' }
  const hash = crypto.createHash('sha256')
  hash.update('status\n')
  const files = []
  const chunk = Buffer.allocUnsafe(64 * 1024)
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    hash.update(entry)
    hash.update('\0')
    files.push(entry)
    const code = entry.slice(0, 2)
    if (code === '??') {
      const abs = path.join(dir, entry.slice(3))
      let stat
      try { stat = fs.lstatSync(abs) } catch { return { ok: false, reason: 'worktree-unreadable' } }
      if (stat.isSymbolicLink()) {
        hash.update('symlink:')
        hash.update(fs.readlinkSync(abs))
        hash.update('\0')
      } else if (stat.isFile()) {
        hash.update('file:')
        const fd = fs.openSync(abs, 'r')
        try {
          let read
          while ((read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, read))
        } finally {
          fs.closeSync(fd)
        }
        hash.update('\0')
      } else {
        hash.update('other:' + stat.mode)
        hash.update('\0')
      }
    } else if (code[0] === 'R' || code[0] === 'C') {
      if (i + 1 < tokens.length) {
        i += 1
        hash.update(tokens[i])
        hash.update('\0')
        files[files.length - 1] = entry + ' <- ' + tokens[i]
      }
    }
  }
  hash.update('diff\n')
  hash.update(diff)
  return { ok: true, clean: false, files: files.sort(), digest: hash.digest('hex') }
}

async function verifyParkedSource({ record, candidate = null, exec = defaultExec }) {
  const checked = await inspectWorktree({ worktreePath: record.worktreePath, branch: record.branch, candidate, exec })
  if (checked.ok) return { ...checked, uncommitted: { clean: true, files: [], digest: null } }
  if (checked.reason !== 'worktree-dirty' || record.registeredWait?.active !== true) return checked
  const dir = checked.worktreePath
  const head = await gitText(exec, dir, ['rev-parse', 'HEAD'])
  const actualBranch = await gitText(exec, dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (head === null || actualBranch === null) return { ok: false, reason: 'worktree-unreadable', worktreePath: dir }
  if (typeof record.branch !== 'string' || actualBranch !== record.branch) {
    return { ok: false, reason: 'branch-mismatch', worktreePath: dir, head, actualBranch, expectedBranch: record.branch ?? null }
  }
  if (candidate !== null && head !== candidate) {
    return { ok: false, reason: 'candidate-mismatch', worktreePath: dir, head, expectedCandidate: candidate, actualBranch }
  }
  const snap = await uncommittedSnapshot(dir, exec)
  if (!snap.ok) return { ok: false, reason: snap.reason, worktreePath: dir }
  return { ok: true, worktreePath: dir, head, branch: actualBranch, clean: snap.clean, uncommitted: { clean: snap.clean, files: snap.files, digest: snap.digest } }
}

function sameFileList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

async function verifyTargetWorktree({ record, worktreePath, branch, candidate = null, exec = defaultExec }) {
  const checked = await inspectWorktree({ worktreePath, branch, candidate, exec })
  const saved = record?.switchCheckpoint?.active === true ? record.switchCheckpoint : null
  if (checked.ok) {
    if (saved && saved.progress?.head && checked.head !== saved.progress.head) {
      return { ok: false, reason: 'head-mismatch', worktreePath: checked.worktreePath, head: checked.head, expectedHead: saved.progress.head }
    }
    if (saved && saved.uncommitted?.clean === false) {
      return { ok: false, reason: 'uncommitted-drift', worktreePath: checked.worktreePath, head: checked.head, expectedHead: saved.uncommitted.head ?? null }
    }
    return { ...checked, uncommitted: { clean: true, files: [], digest: null } }
  }
  if (checked.reason !== 'worktree-dirty' || !saved || saved.uncommitted?.clean !== false) return checked
  const dir = checked.worktreePath
  if (!sameDir(dir, saved.uncommitted.worktreePath)) return { ok: false, reason: 'worktree-root-mismatch', worktreePath: dir }
  const head = await gitText(exec, dir, ['rev-parse', 'HEAD'])
  const actualBranch = await gitText(exec, dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (head === null || actualBranch === null) return { ok: false, reason: 'worktree-unreadable', worktreePath: dir }
  if (typeof branch !== 'string' || actualBranch !== branch || actualBranch !== saved.uncommitted.branch) {
    return { ok: false, reason: 'branch-mismatch', worktreePath: dir, head, actualBranch, expectedBranch: branch ?? null }
  }
  if (candidate !== null && head !== candidate) {
    return { ok: false, reason: 'candidate-mismatch', worktreePath: dir, head, expectedCandidate: candidate, actualBranch }
  }
  if (saved.uncommitted.head && head !== saved.uncommitted.head) {
    return { ok: false, reason: 'head-mismatch', worktreePath: dir, head, expectedHead: saved.uncommitted.head }
  }
  const snap = await uncommittedSnapshot(dir, exec)
  if (!snap.ok) return { ok: false, reason: snap.reason, worktreePath: dir }
  if (snap.clean || snap.digest !== saved.uncommitted.digest || !sameFileList(snap.files, saved.uncommitted.files)) {
    return { ok: false, reason: 'uncommitted-drift', worktreePath: dir, head, actualBranch }
  }
  return { ok: true, worktreePath: dir, head, branch: actualBranch, clean: false, uncommitted: { clean: false, files: snap.files, digest: snap.digest } }
}

function persistSwitchCheckpoint({ executionStore, source, verification, candidate = null, sessionId, workspaceId = null, toIssueKey, toExecutionId, at }) {
  const wait = source.registeredWait?.active === true
    ? { kind: source.registeredWait.kind, condition: source.registeredWait.condition, registeredAt: source.registeredWait.registeredAt }
    : null
  const previous = source.switchCheckpoint ?? null
  const checkpoint = {
    active: true,
    sessionId,
    workspaceId,
    switchedAt: at,
    resumedAt: null,
    toIssueKey,
    toExecutionId,
    progress: {
      status: source.status ?? null,
      branch: verification.branch,
      baseCommit: source.baseCommit ?? null,
      head: verification.head,
      candidate,
      registeredWait: wait,
      lastDeliveryId: source.deliveries?.at(-1)?.id ?? null,
    },
    uncommitted: {
      clean: verification.uncommitted.clean,
      ownerIssueKey: source.issueKey,
      ownerSessionId: sessionId,
      worktreePath: verification.worktreePath,
      branch: verification.branch,
      head: verification.head,
      files: verification.uncommitted.files,
      digest: verification.uncommitted.digest,
    },
    nextEntry: {
      issueKey: source.issueKey,
      worktreePath: verification.worktreePath,
      branch: verification.branch,
      head: verification.head,
      candidate,
      waitCondition: wait?.condition ?? null,
      reason: wait ? 'waiting-external' : 'paused-switch',
    },
  }
  executionStore.update(source.id, next => { next.switchCheckpoint = checkpoint })
  return {
    checkpoint,
    restore() {
      try { executionStore.update(source.id, next => { next.switchCheckpoint = previous }) } catch { /* keep checkpoint if restore fails */ }
    },
  }
}

async function claimSeatUnderLock(acquireSeat, targetSessionId) {
  if (typeof acquireSeat !== 'function') return { ok: true, granted: null }
  let acquired
  try { acquired = await acquireSeat() } catch (error) {
    return { ok: false, plan: { action: 'wait', reason: 'seat-acquisition-failed', denied: true, retryable: false, detail: String(error?.message ?? error).slice(0, 300), sessionId: targetSessionId } }
  }
  if (!acquired?.granted) {
    return { ok: false, plan: { action: 'wait', reason: acquired?.reason ?? 'seat-denied', denied: true, retryable: acquired?.retryable === true, paused: acquired?.paused === true, sessionId: targetSessionId } }
  }
  return { ok: true, granted: acquired }
}

function checkpointSummary(cp) {
  if (!cp) return null
  return {
    switchedAt: cp.switchedAt ?? null,
    progress: cp.progress ? { ...cp.progress, registeredWait: cp.progress.registeredWait ? { ...cp.progress.registeredWait } : null } : null,
    uncommitted: cp.uncommitted ? { clean: cp.uncommitted.clean, ownerIssueKey: cp.uncommitted.ownerIssueKey ?? null, files: [...(cp.uncommitted.files ?? [])] } : null,
    nextEntry: cp.nextEntry ? { ...cp.nextEntry } : null,
  }
}

function latestCandidateOf(reviewStore, issueKey) {
  if (!reviewStore || typeof reviewStore.list !== 'function') return null
  let best = null
  for (const review of reviewStore.list()) {
    if (review?.issueKey !== issueKey) continue
    const value = review.currentCandidate?.commit
    if (typeof value !== 'string' || value === '') continue
    if (best === null || String(review.updatedAt ?? '') >= String(best.updatedAt ?? '')) best = { commit: value, updatedAt: review.updatedAt, reviewId: review.id }
  }
  return best
}

async function nativeAgent({ agents, sessionController, sessionId, signal }) {
  const callSignal = signal ?? AbortSignal.timeout(20_000)
  let agent = null
  if (agents && typeof agents.get === 'function') agent = agents.get(sessionId) ?? null
  if (!agent && sessionController && typeof sessionController.resolveAgent === 'function') {
    try { agent = (await sessionController.resolveAgent(sessionId, callSignal))?.agent ?? null } catch { agent = null }
  }
  return agent
}

// Host context items carry no runnable work. Unknown, steering and queued items still block.
export function nativeWorkQueue(queue) {
  return Array.isArray(queue) ? queue.filter(item => item?.placement !== 'context') : []
}

/** Native idle evidence: agent status plus the live session queue/pending input. */
async function readNativeIdle({ agents, sessionController, sessionId, signal }) {
  const agent = await nativeAgent({ agents, sessionController, sessionId, signal })
  if (!agent) return { ok: false, reason: 'native-session-missing', agent: null }
  if (agent.status !== undefined && agent.status !== 'idle') return { ok: false, reason: 'native-session-busy', agent }
  if (!sessionController || typeof sessionController.state !== 'function') return { ok: false, reason: 'native-state-unavailable', agent }
  let state
  try { state = await sessionController.state({ sessionId }, signal ?? AbortSignal.timeout(20_000)) } catch { return { ok: false, reason: 'native-state-unreadable', agent } }
  if (!state || typeof state !== 'object') return { ok: false, reason: 'native-state-unreadable', agent }
  if (state.running === true) return { ok: false, reason: 'native-session-running', agent, state }
  const workQueue = nativeWorkQueue(state.queue)
  if (workQueue.length > 0) return { ok: false, reason: 'native-queue-not-empty', agent, state }
  if (Array.isArray(state.pendingInput) && state.pendingInput.length > 0) return { ok: false, reason: 'native-pending-input', agent, state }
  return { ok: true, agent, state }
}

export async function reusedSessionGuard({ workingDirectory, agents, sessionController, workspaceRegistry, sessionId, workspaceId, expected, signal }) {
  const agent = await nativeAgent({ agents, sessionController, sessionId, signal })
  return () => {
    if (!agent || (agent.status !== undefined && agent.status !== 'idle')) return false
    const owners = workspaceOwners(workspaceRegistry, sessionId)
    return owners.length === 1 && owners[0].id === workspaceId && ownsDirectory(owners[0].dir, expected)
      && sameDir(effectiveCwd({ workingDirectory, agent }), expected)
  }
}


async function nativeRow({ sessionController, sessionId, signal }) {
  if (!sessionController || typeof sessionController.list !== 'function') return null
  try {
    const listed = await sessionController.list({}, signal ?? AbortSignal.timeout(20_000))
    return (listed?.items ?? []).find(item => item.sessionId === sessionId) ?? null
  } catch { return null }
}

/** Every execution record that has ever owned this native session. */
function recordsOwningSession(executionStore, sessionId) {
  return executionStore.list().filter(record =>
    record?.sessionId === sessionId || (Array.isArray(record?.sessions) && record.sessions.some(entry => entry?.sessionId === sessionId)))
}

function activeWork(record) {
  if (record.seats?.at(-1)?.status === 'held') return 'seat-held'
  const active = (record.deliveries ?? []).some(delivery => (delivery.status === 'accepted' || delivery.status === 'unknown' || delivery.status === 'requested') && delivery.endSeq === null)
  return active ? 'delivery-active' : null
}

function workspaceOwners(workspaceRegistry, sessionId) {
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') return []
  const rows = workspaceRegistry.list() ?? []
  const owners = []
  for (const workspace of rows) {
    if (!Array.isArray(workspace?.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
    let dir = null
    try { dir = workspaceDirectory(workspaceRegistry, workspace) } catch { dir = workspace?.path ?? null }
    owners.push({ id: workspace.id, dir })
  }
  return owners
}

async function resolveTargetWorkspace({ workspaceRegistry, worktreePath, issueKey }) {
  const dir = canonical(worktreePath)
  if (dir === null) throw new Error('worktree-missing')
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function' || typeof workspaceRegistry.create !== 'function') throw new Error('workspace-registry-unavailable')
  const bound = repositoryWorkspace(workspaceRegistry, dir)
  if (bound) return bound
  const matches = (workspaceRegistry.list() ?? []).filter(item => {
    try { return sameDir(workspaceDirectory(workspaceRegistry, item), dir) } catch { return false }
  })
  if (matches.length > 1) throw new Error('workspace-multiple-matches')
  let workspace = matches[0] ?? null
  if (!workspace) workspace = await workspaceRegistry.create(dir, `Hive · ${issueKey}`)
  const reread = workspaceRegistry.get ? workspaceRegistry.get(workspace?.id) ?? workspace : workspace
  let located = null
  try { located = workspaceDirectory(workspaceRegistry, reread) } catch { located = reread?.path ?? null }
  if (!reread || !sameDir(located, dir)) throw new Error('workspace-mismatch')
  return reread
}

async function restoreOwnership({ workspaceRegistry, sessionId, originalOwners }) {
  const originalIds = new Set(originalOwners.map(owner => owner.id))
  try {
    for (const owner of workspaceOwners(workspaceRegistry, sessionId)) {
      if (originalIds.has(owner.id)) continue
      const workspace = workspaceRegistry.get ? workspaceRegistry.get(owner.id) : null
      if (workspace && typeof workspace.detachSession === 'function') await workspace.detachSession(sessionId)
    }
    for (const owner of originalOwners) {
      const workspace = workspaceRegistry.get ? workspaceRegistry.get(owner.id) : null
      if (!workspace) return { restored: false, reason: 'original-workspace-missing', ownerId: owner.id }
      if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) {
        if (typeof workspace.attachSession !== 'function') return { restored: false, reason: 'attach-unavailable', ownerId: owner.id }
        await workspace.attachSession(sessionId)
      }
    }
    const now = workspaceOwners(workspaceRegistry, sessionId)
    const restored = now.length === originalOwners.length && now.every(owner => originalIds.has(owner.id))
    return { restored, owners: now }
  } catch (error) {
    return { restored: false, error: String(error?.message ?? error) }
  }
}

/**
 * Move one verified, idle session to the target worktree as a rollbackable unit:
 * effective directory first, then the exclusive native workspace membership. If
 * any step or final verification fails, both the original directory and the
 * original workspace ownership are restored before returning failure.
 */
async function moveSessionAtomically({
  workspaceRegistry, workingDirectory, agents, sessionController, sessionId, issueKey, worktreePath, signal,
}) {
  signal ??= AbortSignal.timeout(60_000)
  const agent = await nativeAgent({ agents, sessionController, sessionId, signal })
  if (!agent) return { ok: false, reason: 'native-session-missing', restored: true }
  const dir = canonical(worktreePath)
  if (dir === null) return { ok: false, reason: 'worktree-missing', restored: true }
  const originalCwd = effectiveCwd({ workingDirectory, agent })
  const originalOwners = workspaceOwners(workspaceRegistry, sessionId)
  const rollback = async () => {
    let cwdRestored = originalCwd === null ? false : sameDir(effectiveCwd({ workingDirectory, agent }), originalCwd)
    if (originalCwd !== null && !sameDir(effectiveCwd({ workingDirectory, agent }), originalCwd)) {
      try {
        await workingDirectory.set(agent, originalCwd, signal)
        cwdRestored = sameDir(effectiveCwd({ workingDirectory, agent }), originalCwd)
      } catch { cwdRestored = false }
    }
    const ownership = await restoreOwnership({ workspaceRegistry, sessionId, originalOwners })
    return { restored: cwdRestored && ownership.restored, cwdRestored, ownershipRestored: ownership.restored, ownership, originalCwd, originalOwners }
  }
  let targetWorkspace
  try { targetWorkspace = await resolveTargetWorkspace({ workspaceRegistry, worktreePath: dir, issueKey }) }
  catch (error) { return { ok: false, reason: 'workspace-target-' + String(error?.message ?? error), restored: true } }
  const root = workspaceDirectory(workspaceRegistry, targetWorkspace)
  if (root !== dir && agent.session?.header?.cwd !== root) return { ok: false, reason: 'session-origin-mismatch', restored: true }
  if (!sameDir(effectiveCwd({ workingDirectory, agent }), dir)) {
    try { await workingDirectory.set(agent, dir, signal) }
    catch (error) {
      const restored = await rollback()
      return { ok: false, reason: 'cwd-switch-failed', originalReason: String(error?.message ?? error), ...restored }
    }
    if (!sameDir(effectiveCwd({ workingDirectory, agent }), dir)) {
      const restored = await rollback()
      return { ok: false, reason: 'cwd-switch-unverified', ...restored }
    }
  }
  try {
    for (const owner of workspaceOwners(workspaceRegistry, sessionId)) {
      if (owner.id === targetWorkspace.id) continue
      const workspace = workspaceRegistry.get ? workspaceRegistry.get(owner.id) : null
      if (workspace && typeof workspace.detachSession === 'function') await workspace.detachSession(sessionId)
    }
    const target = workspaceRegistry.get ? workspaceRegistry.get(targetWorkspace.id) ?? targetWorkspace : targetWorkspace
    if (!Array.isArray(target.sessionIds) || !target.sessionIds.includes(sessionId)) {
      if (typeof target.attachSession !== 'function') throw new Error('attach-unavailable')
      await target.attachSession(sessionId)
    }
    const reread = workspaceRegistry.get ? workspaceRegistry.get(targetWorkspace.id) ?? target : target
    const owners = workspaceOwners(workspaceRegistry, sessionId)
    if (!Array.isArray(reread.sessionIds) || !reread.sessionIds.includes(sessionId) || owners.length !== 1 || owners[0].id !== targetWorkspace.id || !ownsDirectory(owners[0].dir, dir)) {
      throw new Error('workspace-membership-unverified')
    }
    if (!sameDir(effectiveCwd({ workingDirectory, agent }), dir)) throw new Error('cwd-switch-unverified')
    return {
      ok: true, workspaceId: reread.id, workspace: reread, agent, rollback,
      fromWorktreePath: originalCwd, fromOwners: originalOwners, toWorktreePath: dir,
    }
  } catch (error) {
    const raw = String(error?.message ?? error)
    const restored = await rollback()
    let reason = 'workspace-transfer-failed'
    if (/attach/i.test(raw)) reason = 'workspace-attach-failed'
    else if (/detach/i.test(raw)) reason = 'workspace-detach-failed'
    else if (/membership-unverified/i.test(raw)) reason = 'workspace-membership-unverified'
    else if (/cwd-switch-unverified/i.test(raw)) reason = 'cwd-switch-unverified'
    return { ok: false, reason, originalReason: raw, ...restored }
  }
}

/**
 * Prepare reuse for a NEW ticket B after B's worktree exists. All candidate
 * checks, native idle/queue checks, workspace ownership checks, the move and
 * the execution-record claim happen under one per-session mutex; a concurrent
 * ticket therefore sees the freshly held seat/session ownership and falls back.
 */
export async function prepareDispatchReuse({
  space, intake, record, executionStore, reviewStore = null, sessionController, workspaceRegistry,
  agents = null, workingDirectory = null, openNewSession = null, signal, exec = defaultExec,
}) {
  if (openNewSession === 'user-requested') return { action: 'none' }
  if (!sessionController || !agents || !workingDirectory) return { action: 'none' }
  if (!record || typeof record.worktreePath !== 'string' || typeof record.branch !== 'string') return { action: 'none' }
  const initial = executionStore.list()
  const candidates = initial
    .filter(item => item.id !== record.id && item.spaceId === space.id && item.repoKey === intake.repoKey)
    .filter(item => typeof item.sessionId === 'string' && item.sessionId !== '' && typeof item.worktreePath === 'string' && !sameDir(item.worktreePath, record.worktreePath))
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  let fallback = null
  for (const initialSource of candidates) {
    const sessionId = initialSource.sessionId
    const decided = await withSessionReuseLock(sessionId, async () => {
      const source = executionStore.getById(initialSource.id)
      if (!source || source.sessionId !== sessionId || source.worktreePath !== initialSource.worktreePath || source.branch !== initialSource.branch) {
        return { action: 'fallback', reason: 'source-execution-changed', sessionId, sourceExecutionId: initialSource.id }
      }
      const freshTarget = executionStore.getById(record.id)
      if (!freshTarget || freshTarget.spaceId !== space.id || freshTarget.repoKey !== intake.repoKey || freshTarget.number !== intake.number
        || !sameDir(freshTarget.worktreePath, record.worktreePath) || freshTarget.branch !== record.branch
        || (freshTarget.sessionId !== null && freshTarget.sessionId !== sessionId)) {
        return { action: 'fallback', reason: 'target-execution-changed', sessionId, sourceExecutionId: source.id }
      }
      const row = await nativeRow({ sessionController, sessionId, signal })
      if (!row) return { action: 'fallback', reason: 'session-missing', sessionId, sourceExecutionId: source.id }
      if (row.parentSessionId) return { action: 'fallback', reason: 'session-not-root', sessionId, sourceExecutionId: source.id }
      const native = await readNativeIdle({ agents, sessionController, sessionId, signal })
      if (!native.ok) return { action: 'fallback', reason: native.reason, sessionId, sourceExecutionId: source.id }
      const owning = recordsOwningSession(executionStore, sessionId)
      const busy = owning.map(item => ({ item, busy: activeWork(item) })).find(entry => entry.busy !== null)
      if (busy) return { action: 'fallback', reason: 'session-busy', sessionId, sourceExecutionId: source.id, detail: busy.busy }
      const cwd = effectiveCwd({ workingDirectory, agent: native.agent })
      if (!sameDir(cwd, source.worktreePath)) return { action: 'fallback', reason: 'effective-cwd-mismatch', sessionId, sourceExecutionId: source.id }
      const owners = workspaceOwners(workspaceRegistry, sessionId)
      if (owners.length !== 1 || !owners[0].id || !ownsDirectory(owners[0].dir, source.worktreePath)) {
        return { action: 'fallback', reason: 'workspace-ownership-mismatch', sessionId, sourceExecutionId: source.id, owners }
      }
      const sourceCandidate = latestCandidateOf(reviewStore, source.issueKey)
      const verification = await verifyParkedSource({ record: source, candidate: sourceCandidate?.commit ?? null, exec })
      if (!verification.ok) return { action: 'fallback', reason: verification.reason, sessionId, sourceExecutionId: source.id }
      const targetVerification = await inspectWorktree({ worktreePath: freshTarget.worktreePath, branch: freshTarget.branch, candidate: null, exec })
      if (!targetVerification.ok) return { action: 'fallback', reason: 'target-' + targetVerification.reason, sessionId, sourceExecutionId: source.id }
      // Final fresh checks immediately before mutating anything under the mutex.
      const before = await readNativeIdle({ agents, sessionController, sessionId, signal })
      if (!before.ok) return { action: 'fallback', reason: before.reason, sessionId, sourceExecutionId: source.id }
      const freshBusy = recordsOwningSession(executionStore, sessionId).map(item => ({ item, busy: activeWork(item) })).find(entry => entry.busy !== null)
      if (freshBusy) return { action: 'fallback', reason: 'session-busy', sessionId, sourceExecutionId: source.id, detail: freshBusy.busy }
      const switchAt = new Date().toISOString()
      const savedSource = persistSwitchCheckpoint({
        executionStore, source, verification, candidate: sourceCandidate?.commit ?? null,
        sessionId, workspaceId: owners[0].id, toIssueKey: freshTarget.issueKey, toExecutionId: freshTarget.id, at: switchAt,
      })
      const sourceCheckpoint = savedSource.checkpoint
      const restoreSourceCheckpoint = savedSource.restore
      const moved = await moveSessionAtomically({
        workspaceRegistry, workingDirectory, agents, sessionController, sessionId, issueKey: freshTarget.issueKey,
        worktreePath: freshTarget.worktreePath, signal,
      })
      if (!moved.ok) {
        if (moved.restored) restoreSourceCheckpoint()
        return { action: 'fallback', reason: moved.reason, sessionId, sourceExecutionId: source.id, restored: moved.restored, originalReason: moved.originalReason ?? null }
      }
      const afterNative = await readNativeIdle({ agents, sessionController, sessionId, signal })
      const afterOwners = workspaceOwners(workspaceRegistry, sessionId)
      const afterCwd = effectiveCwd({ workingDirectory, agent: moved.agent })
      const afterWellFormed = afterNative.ok && sameDir(afterCwd, freshTarget.worktreePath) && afterOwners.length === 1 && afterOwners[0].id === moved.workspaceId && ownsDirectory(afterOwners[0].dir, freshTarget.worktreePath)
      if (!afterWellFormed) {
        const rolled = await moved.rollback()
        if (rolled.restored) restoreSourceCheckpoint()
        return { action: 'fallback', reason: afterNative.ok ? 'post-switch-ownership-unverified' : afterNative.reason, sessionId, sourceExecutionId: source.id, restored: rolled.restored }
      }
      const at = switchAt
      const decision = {
        action: 'reuse', sessionId, sourceExecutionId: source.id, previousIssueKey: source.issueKey,
        fromWorktreePath: source.worktreePath, toWorktreePath: freshTarget.worktreePath, branch: freshTarget.branch,
        head: targetVerification.head, previousHead: verification.head, previousBranch: verification.branch,
        workspaceId: moved.workspaceId, fromWorkspaceIds: moved.fromOwners.map(owner => owner.id), verifiedAt: at,
        sourceCheckpoint: checkpointSummary(sourceCheckpoint),
        evidence: { source: verification, target: targetVerification, ownership: { from: moved.fromOwners, to: { id: moved.workspaceId, dir: workspaceDirectory(workspaceRegistry, moved.workspace) } } },
      }
      if (freshTarget.sessionId === null) {
        let updated
        try {
          updated = executionStore.update(freshTarget.id, next => {
            if (next.sessionId !== null || next.branch !== freshTarget.branch || !sameDir(next.worktreePath, freshTarget.worktreePath)) throw new Error('target-execution-changed')
            next.originalSessionId ??= sessionId
            next.sessionId = sessionId
            next.sessions.push({ sessionId, openedAt: at, reason: 'reused', replaces: null, verifiedAt: at, workspaceId: moved.workspaceId })
            next.lastReuse = {
              at, sessionId, fromExecutionId: source.id, fromIssueKey: source.issueKey,
              fromWorktreePath: source.worktreePath, toWorktreePath: freshTarget.worktreePath, branch: freshTarget.branch,
              workspaceId: moved.workspaceId, fromWorkspaceIds: moved.fromOwners.map(owner => owner.id),
            }
            next.status = 'prepared'; next.lastError = null
          })
        } catch (error) {
          const rolled = await moved.rollback()
          if (rolled.restored) restoreSourceCheckpoint()
          return { action: 'fallback', reason: 'claim-failed', sessionId, sourceExecutionId: source.id, originalReason: String(error?.message ?? error), restored: rolled.restored }
        }
        return { ...decision, execution: updated }
      }
      return decision
    })
    if (decided.action === 'reuse') return decided
    if (decided.action === 'fallback') { fallback ??= decided; continue }
  }
  if (fallback) return fallback
  return { action: 'none' }
}

/** Open a fresh native session in the ticket's own worktree after an unsafe switch. */
export async function openFallbackSession({
  executionStore, executionId, sessionController, workspaceRegistry, worktreePath, issueKey,
  replacesSessionId, reason, signal, reviewStore = null, reviewId = null, agents, workingDirectory,
}) {
  if (!sessionController || typeof sessionController.create !== 'function') throw new Error('session-controller-unavailable')
  const workspace = await resolveTargetWorkspace({ workspaceRegistry, worktreePath, issueKey })
  const created = await createInWorkspace({ sessionController, workspaceRegistry, workspace, worktreePath, agents, workingDirectory, signal })
  const sessionId = created?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session-create-failed')
  await ensureFallbackMembership({ workspaceRegistry, workspaceId: workspace.id, sessionId, worktreePath })
  const at = new Date().toISOString()
  const updated = executionStore.update(executionId, next => {
    const previous = next.sessionId
    next.sessionId = sessionId
    next.sessions ??= []
    next.sessions.push({ sessionId, openedAt: at, reason: 'unsafe-switch-fallback', replaces: previous ?? replacesSessionId ?? null, verifiedAt: at, workspaceId: workspace.id })
    next.lastReuseFallback = { at, reason: reason ?? 'unsafe-switch', fromSessionId: previous ?? replacesSessionId ?? null, toSessionId: sessionId, worktreePath, branch: next.branch ?? null }
    next.updatedAt = at
  })
  return { sessionId, workspaceId: workspace.id, at, execution: updated }
}

async function ensureFallbackMembership({ workspaceRegistry, workspaceId, sessionId, worktreePath }) {
  const dir = canonical(worktreePath)
  let workspace = workspaceRegistry?.get ? workspaceRegistry.get(workspaceId) : null
  if (workspace && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) {
    const owners = workspaceOwners(workspaceRegistry, sessionId)
    if (owners.length === 1 && owners[0].id === workspaceId && ownsDirectory(owners[0].dir, dir)) return { workspaceId, workspace }
  }
  if (workspace && typeof workspace.attachSession === 'function') {
    try { await workspace.attachSession(sessionId) } catch { /* verify below */ }
    workspace = workspaceRegistry.get(workspaceId) ?? workspace
    const owners = workspaceOwners(workspaceRegistry, sessionId)
    if (owners.length === 1 && owners[0].id === workspaceId && ownsDirectory(owners[0].dir, dir)) return { workspaceId, workspace }
  }
  throw new Error('fallback-workspace-membership-unverified')
}

/**
 * Decide how A's ordinary review-fix round reaches its own worktree while the
 * shared native session may still be parked in B. Never steals a busy session:
 * returns {action:'wait'} until B settles; unsafe parked scene falls back to a
 * new session for A without touching B's work. Unsafe/mismatched target A is
 * never delivered anywhere: it waits without opening a session on the bad scene.
 * When acquireSeat is supplied, a winning continue/switch reserves A's seat
 * inside the same per-session lock, so a concurrent new ticket sees it at once.
 */
export async function prepareRepairReuse({
  review, reviewStore, executionId, executionStore, sessionController, workspaceRegistry,
  agents = null, workingDirectory = null, signal, exec = defaultExec, acquireSeat = null,
}) {
  const initial = executionStore.getById(executionId)
  const targetSessionId = initial?.sessionId
  if (!initial || typeof targetSessionId !== 'string' || targetSessionId === '') return { action: 'fallback', reason: 'executor-missing', sessionId: null }
  return withSessionReuseLock(targetSessionId, async () => {
    const freshExecution = executionStore.getById(executionId)
    if (!freshExecution || freshExecution.sessionId !== targetSessionId) return { action: 'wait', reason: 'executor-changed', sessionId: freshExecution?.sessionId ?? null }
    // Legacy/partial hosts without native directory inspection keep the prior
    // same-session delivery path; no switch is attempted without evidence.
    if (!workingDirectory || !agents || !sessionController) return { action: 'continue', sessionId: targetSessionId }
    const reviewRecord = reviewStore.getById(review.id)
    const candidate = reviewRecord?.currentCandidate?.commit ?? null
    const target = { worktreePath: review.worktreePath ?? reviewRecord?.worktreePath, branch: review.branch ?? reviewRecord?.branch, candidate }
    const targetCheck = await inspectWorktree({ ...target, exec })
    if (!targetCheck.ok) {
      return { action: 'wait', reason: 'target-' + targetCheck.reason, sessionId: targetSessionId, targetUnsafe: true, targetCheck }
    }
    const claimUnderLock = () => claimSeatUnderLock(acquireSeat, targetSessionId)
    const openFallback = async (reason, acquired = null) => {
      const opened = await openFallbackSession({
        executionStore, executionId, sessionController, workspaceRegistry, worktreePath: target.worktreePath,
        agents, workingDirectory, issueKey: review.issueKey, replacesSessionId: targetSessionId, reason, signal, reviewStore, reviewId: review.id,
      })
      if (reviewStore && review.id && typeof reviewStore.recordExecutorTransfer === 'function') {
        const lineage = executionStore.getById(executionId).sessions.map(entry => entry.sessionId)
        reviewStore.recordExecutorTransfer(review.id, { toSessionId: opened.sessionId, executionId, lineage, reason: 'unsafe-switch-fallback' })
      }
      return { action: 'fallback', reason, previousSessionId: targetSessionId, sessionId: opened.sessionId, worktreePath: target.worktreePath, branch: target.branch, candidate, ...(acquired ? { acquired } : {}) }
    }
    const native = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
    if (!native.ok) {
      if (native.reason === 'native-session-missing') return openFallback(native.reason)
      return { action: 'wait', reason: native.reason === 'native-session-busy' ? 'session-busy' : native.reason, sessionId: targetSessionId }
    }
    const owning = recordsOwningSession(executionStore, targetSessionId)
    const busy = owning.find(item => item.id !== executionId && activeWork(item) !== null)
    if (busy) return { action: 'wait', reason: 'session-busy', sessionId: targetSessionId, busyExecutionId: busy.id }
    const cwd = effectiveCwd({ workingDirectory, agent: native.agent })
    const makeVerify = (workspaceId) => async () => {
      const current = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
      if (!current.ok) return false
      if (!sameDir(effectiveCwd({ workingDirectory, agent: current.agent }), target.worktreePath)) return false
      const owners = workspaceOwners(workspaceRegistry, targetSessionId)
      if (owners.length !== 1 || owners[0].id !== workspaceId || !ownsDirectory(owners[0].dir, target.worktreePath)) return false
      return (await inspectWorktree({ ...target, exec })).ok
    }
    if (sameDir(cwd, target.worktreePath)) {
      const claimed = await claimUnderLock()
      if (!claimed.ok) return claimed.plan
      const moved = await moveSessionAtomically({ workspaceRegistry, workingDirectory, agents, sessionController, sessionId: targetSessionId, issueKey: review.issueKey, worktreePath: target.worktreePath, signal })
      if (!moved.ok) return openFallback(moved.reason, claimed.granted)
      const after = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
      if (!after.ok) { const rolled = await moved.rollback(); return { action: 'wait', reason: after.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: rolled.restored } }
      if (!moved.fromOwners.some(owner => owner.id === moved.workspaceId) || moved.fromOwners.length !== 1) {
        const at = new Date().toISOString()
        executionStore.update(executionId, next => { next.lastReuse = { at, sessionId: targetSessionId, action: 'repair-ownership-verified', fromOwners: moved.fromOwners, workspaceId: moved.workspaceId, worktreePath: target.worktreePath, branch: target.branch, candidate }; next.updatedAt = at })
      }
      return {
        action: 'continue', sessionId: targetSessionId, worktreePath: target.worktreePath, branch: target.branch, head: targetCheck.head,
        workspaceId: moved.workspaceId, acquired: claimed.granted, verify: makeVerify(moved.workspaceId),
      }
    }
    // Session is parked somewhere else. That place must be a settled, clean,
    // verified ticket worktree with matching native ownership; otherwise fall
    // back to a clean target A without moving anything.
    const parkedRecord = owning.find(item => item.id !== executionId && sameDir(item.worktreePath, cwd))
    if (!parkedRecord) return openFallback('unregistered-session-cwd')
    const ownerCheck = workspaceOwners(workspaceRegistry, targetSessionId)
    if (ownerCheck.length !== 1 || !ownsDirectory(ownerCheck[0].dir, parkedRecord.worktreePath)) return openFallback('parked-workspace-ownership-mismatch')
    const parkedCandidate = latestCandidateOf(reviewStore, parkedRecord.issueKey)
    const parkedCheck = await inspectWorktree({ worktreePath: parkedRecord.worktreePath, branch: parkedRecord.branch, candidate: parkedCandidate?.commit ?? null, exec })
    if (!parkedCheck.ok) return openFallback('parked-' + parkedCheck.reason)
    const claimed = await claimUnderLock()
    if (!claimed.ok) return claimed.plan
    const moved = await moveSessionAtomically({ workspaceRegistry, workingDirectory, agents, sessionController, sessionId: targetSessionId, issueKey: review.issueKey, worktreePath: target.worktreePath, signal })
    if (!moved.ok) return openFallback(moved.reason, claimed.granted)
    const afterNative = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
    if (!afterNative.ok) { const rolled = await moved.rollback(); return { action: 'wait', reason: afterNative.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: rolled.restored } }
    const afterTarget = await inspectWorktree({ ...target, exec })
    if (!afterTarget.ok) { const rolled = await moved.rollback(); return { action: 'wait', reason: 'target-' + afterTarget.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: rolled.restored } }
    const at = new Date().toISOString()
    executionStore.update(executionId, next => {
      next.lastReuse = {
        at, sessionId: targetSessionId, action: 'repair-switch', fromExecutionId: parkedRecord.id, fromIssueKey: parkedRecord.issueKey,
        fromWorktreePath: parkedCheck.worktreePath, fromHead: parkedCheck.head, toWorktreePath: target.worktreePath, toHead: afterTarget.head,
        branch: target.branch, candidate, workspaceId: moved.workspaceId, fromWorkspaceIds: moved.fromOwners.map(owner => owner.id),
      }
      next.updatedAt = at
    })
    return {
      action: 'switched', sessionId: targetSessionId, worktreePath: target.worktreePath, branch: target.branch, head: afterTarget.head,
      workspaceId: moved.workspaceId, acquired: claimed.granted, verify: makeVerify(moved.workspaceId),
    }
  })
}

// A PR comment may arrive after the executor moved to a later ticket.
// Only a verified review can authorize switching back to the original worktree.
export async function preparePrFollowup({ executionStore, reviewStore, executionId, sessionId, seatId, watch, ...native }) {
  const record = executionStore.getById(executionId)
  const ownsSeat = () => {
    const current = executionStore.getById(executionId)
    const seat = current?.seats?.at(-1)
    return current?.sessionId === sessionId && seat?.status === 'held' && seat.id === seatId && seat.deliveryId === null
      && current.branch === record.branch && current.worktreePath === record.worktreePath
  }
  const busy = () => recordsOwningSession(executionStore, sessionId).some(item => item.id !== executionId && activeWork(item))
  if (!record || !ownsSeat()) return { safe: false, reason: 'seat-changed' }
  if (busy()) return { safe: false, reason: 'session-owned-elsewhere' }
  const review = reviewStore?.getLatestByIssue?.(record.repoKey, record.number)
  const candidate = watch.sourceKind === 'final-candidate' ? review?.currentCandidate?.commit : watch.candidateCommit
  if (!candidate || (review && (review.executionId !== executionId || review.currentCandidate?.commit !== candidate))) {
    return { safe: false, reason: 'candidate-mismatch' }
  }
  const expected = record.worktreePath
  const owners = workspaceOwners(native.workspaceRegistry, sessionId)
  if (owners.length !== 1) return { safe: false, reason: 'session-workspace-unverified' }
  const agent = await nativeAgent({ ...native, sessionId })
  if (!ownsDirectory(owners[0].dir, expected) || !sameDir(effectiveCwd({ ...native, agent }), expected)) {
    if (!review || review.branch !== record.branch || !sameDir(review.worktreePath, expected)) return { safe: false, reason: 'session-reuse-unsafe' }
    const plan = await prepareReviewRepair({ ...native, reviewId: review.id, targetSessionId: sessionId, executionId, executionStore, reviewStore })
    if (plan.sessionId !== sessionId || !['reuse', 'continue'].includes(plan.action)) return { safe: false, reason: plan.reason ?? 'executor-changed' }
  }
  const verify = () => withSessionReuseLock(sessionId, async () => {
    if (!ownsSeat() || busy()) return false
    const check = await inspectWorktree({ worktreePath: expected, branch: record.branch, candidate })
    if (!check.ok) return false
    const idle = await readNativeIdle({ ...native, sessionId })
    if (!idle.ok || !sameDir(effectiveCwd({ ...native, agent: idle.agent }), expected)) return false
    const current = workspaceOwners(native.workspaceRegistry, sessionId)
    return current.length === 1 && ownsDirectory(current[0].dir, expected) && ownsSeat() && !busy()
  })
  return await verify() ? { safe: true, verify } : { safe: false, reason: 'session-reuse-unsafe' }
}

/**
 * Compatibility entry for direct repair preflight: takes the original review
 * identity, returns {action:'wait'|'reuse'|'fallback'} and records any formal
 * executor transfer when a fresh session was needed.
 */
export async function prepareReviewRepair({
  reviewId, roundNumber = null, executionId, targetSessionId = null, executionStore, reviewStore,
  sessionController, workspaceRegistry, agents = null, workingDirectory = null, signal, exec = defaultExec, acquireSeat = null,
}) {
  const review = reviewStore?.getById(reviewId)
  if (!review) return { action: 'fallback', reason: 'review-missing', sessionId: null }
  const execution = executionStore.getById(executionId ?? review.executionId)
  if (targetSessionId !== null && execution?.sessionId !== targetSessionId) return { action: 'wait', reason: 'executor-changed', sessionId: execution?.sessionId ?? null }
  const result = await prepareRepairReuse({
    review, reviewStore, executionId: executionId ?? review.executionId, executionStore, sessionController,
    workspaceRegistry, agents, workingDirectory, signal, exec, acquireSeat,
  })
  if (result.action === 'switched') return { ...result, action: 'reuse' }
  if (result.action === 'continue') return { ...result, action: 'continue' }
  return result
}

/**
 * Safely switch a shared native execution session back to an unfinished or
 * waiting ticket A without requiring a formal review (#257 / #224).
 * Reuses #224 directory, branch, candidate, idle, seat and exclusive workspace
 * checks plus A's saved switchCheckpoint uncommitted ownership. Never mutates
 * either worktree or opens a new session when switching is unsafe.
 */
export async function prepareSwitchBack({
  executionId, executionStore, reviewStore = null, sessionController, workspaceRegistry,
  agents = null, workingDirectory = null, signal, exec = defaultExec, acquireSeat = null,
}) {
  const initial = executionStore.getById(executionId)
  const targetSessionId = initial?.sessionId
  if (!initial || typeof targetSessionId !== 'string' || targetSessionId === '') {
    return { action: 'wait', reason: 'executor-missing', sessionId: null }
  }
  return withSessionReuseLock(targetSessionId, async () => {
    const freshExecution = executionStore.getById(executionId)
    if (!freshExecution || freshExecution.sessionId !== targetSessionId) {
      return { action: 'wait', reason: 'executor-changed', sessionId: freshExecution?.sessionId ?? null }
    }
    if (!workingDirectory || !agents || !sessionController) {
      return { action: 'continue', sessionId: targetSessionId }
    }
    const targetCandidate = latestCandidateOf(reviewStore, freshExecution.issueKey)?.commit ?? null
    const target = { worktreePath: freshExecution.worktreePath, branch: freshExecution.branch, candidate: targetCandidate }
    const targetCheck = await verifyTargetWorktree({ record: freshExecution, ...target, exec })
    if (!targetCheck.ok) {
      return { action: 'wait', reason: 'target-' + targetCheck.reason, sessionId: targetSessionId, targetUnsafe: true, targetCheck }
    }
    const claimUnderLock = () => claimSeatUnderLock(acquireSeat, targetSessionId)
    const native = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
    if (!native.ok) {
      return { action: 'wait', reason: native.reason === 'native-session-busy' ? 'session-busy' : native.reason, sessionId: targetSessionId }
    }
    const owning = recordsOwningSession(executionStore, targetSessionId)
    const busy = owning.find(item => item.id !== executionId && activeWork(item) !== null)
    if (busy) return { action: 'wait', reason: 'session-busy', sessionId: targetSessionId, busyExecutionId: busy.id }
    const cwd = effectiveCwd({ workingDirectory, agent: native.agent })
    const makeVerify = workspaceId => async () => {
      const current = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
      if (!current.ok) return false
      if (!sameDir(effectiveCwd({ workingDirectory, agent: current.agent }), target.worktreePath)) return false
      const owners = workspaceOwners(workspaceRegistry, targetSessionId)
      if (owners.length !== 1 || owners[0].id !== workspaceId || !ownsDirectory(owners[0].dir, target.worktreePath)) return false
      return (await verifyTargetWorktree({ record: executionStore.getById(executionId) ?? freshExecution, ...target, exec })).ok
    }
    const saved = freshExecution.switchCheckpoint?.active === true ? freshExecution.switchCheckpoint : null
    if (sameDir(cwd, target.worktreePath)) {
      const claimed = await claimUnderLock()
      if (!claimed.ok) return claimed.plan
      const moved = await moveSessionAtomically({ workspaceRegistry, workingDirectory, agents, sessionController, sessionId: targetSessionId, issueKey: freshExecution.issueKey, worktreePath: target.worktreePath, signal })
      if (!moved.ok) return { action: 'wait', reason: moved.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: moved.restored }
      const after = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
      if (!after.ok) { const rolled = await moved.rollback(); return { action: 'wait', reason: after.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: rolled.restored } }
      const at = new Date().toISOString()
      const restoredCheckpoint = checkpointSummary(saved)
      const updated = saved ? executionStore.update(executionId, next => {
        next.switchCheckpoint = { ...next.switchCheckpoint, active: false, resumedAt: at }
        next.lastReuse = {
          ...(next.lastReuse ?? {}),
          at, sessionId: targetSessionId, action: 'switch-back',
          toWorktreePath: targetCheck.worktreePath, toHead: targetCheck.head,
          branch: target.branch, candidate: targetCandidate, workspaceId: moved.workspaceId,
          restoredCheckpoint,
        }
        next.updatedAt = at
      }) : executionStore.getById(executionId)
      return {
        action: 'continue', sessionId: targetSessionId, worktreePath: targetCheck.worktreePath, branch: target.branch,
        head: targetCheck.head, candidate: targetCandidate, workspaceId: moved.workspaceId,
        acquired: claimed.granted, restoredCheckpoint, execution: updated, verify: makeVerify(moved.workspaceId),
      }
    }
    const parkedRecord = owning.find(item => item.id !== executionId && sameDir(item.worktreePath, cwd))
    if (!parkedRecord) return { action: 'wait', reason: 'unregistered-session-cwd', sessionId: targetSessionId }
    const ownerCheck = workspaceOwners(workspaceRegistry, targetSessionId)
    if (ownerCheck.length !== 1 || !ownsDirectory(ownerCheck[0].dir, parkedRecord.worktreePath)) {
      return { action: 'wait', reason: 'parked-workspace-ownership-mismatch', sessionId: targetSessionId }
    }
    const parkedCandidate = latestCandidateOf(reviewStore, parkedRecord.issueKey)?.commit ?? null
    const parkedCheck = await verifyParkedSource({ record: parkedRecord, candidate: parkedCandidate, exec })
    if (!parkedCheck.ok) return { action: 'wait', reason: 'parked-' + parkedCheck.reason, sessionId: targetSessionId }
    const claimed = await claimUnderLock()
    if (!claimed.ok) return claimed.plan
    const switchAt = new Date().toISOString()
    const savedParked = persistSwitchCheckpoint({
      executionStore, source: parkedRecord, verification: parkedCheck, candidate: parkedCandidate,
      sessionId: targetSessionId, workspaceId: ownerCheck[0].id, toIssueKey: freshExecution.issueKey, toExecutionId: freshExecution.id, at: switchAt,
    })
    const restoreParkedCheckpoint = savedParked.restore
    const moved = await moveSessionAtomically({ workspaceRegistry, workingDirectory, agents, sessionController, sessionId: targetSessionId, issueKey: freshExecution.issueKey, worktreePath: target.worktreePath, signal })
    if (!moved.ok) {
      if (moved.restored) restoreParkedCheckpoint()
      return { action: 'wait', reason: moved.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: moved.restored }
    }
    const afterNative = await readNativeIdle({ agents, sessionController, sessionId: targetSessionId, signal })
    if (!afterNative.ok) {
      const rolled = await moved.rollback()
      if (rolled.restored) restoreParkedCheckpoint()
      return { action: 'wait', reason: afterNative.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: rolled.restored }
    }
    const afterTarget = await verifyTargetWorktree({ record: freshExecution, ...target, exec })
    if (!afterTarget.ok) {
      const rolled = await moved.rollback()
      if (rolled.restored) restoreParkedCheckpoint()
      return { action: 'wait', reason: 'target-' + afterTarget.reason, sessionId: targetSessionId, acquired: claimed.granted, restored: rolled.restored }
    }
    const restoredCheckpoint = checkpointSummary(saved)
    const updated = executionStore.update(executionId, next => {
      if (next.switchCheckpoint?.active === true) {
        next.switchCheckpoint = { ...next.switchCheckpoint, active: false, resumedAt: switchAt }
      }
      next.lastReuse = {
        at: switchAt, sessionId: targetSessionId, action: 'switch-back',
        fromExecutionId: parkedRecord.id, fromIssueKey: parkedRecord.issueKey,
        fromWorktreePath: parkedCheck.worktreePath, fromHead: parkedCheck.head,
        toWorktreePath: afterTarget.worktreePath, toHead: afterTarget.head,
        branch: target.branch, candidate: targetCandidate,
        workspaceId: moved.workspaceId, fromWorkspaceIds: moved.fromOwners.map(owner => owner.id),
        restoredCheckpoint,
      }
      next.updatedAt = switchAt
    })
    return {
      action: 'switched', sessionId: targetSessionId, worktreePath: afterTarget.worktreePath,
      branch: target.branch, head: afterTarget.head, candidate: targetCandidate,
      workspaceId: moved.workspaceId, acquired: claimed.granted, restoredCheckpoint,
      execution: updated, verify: makeVerify(moved.workspaceId),
    }
  })
}
