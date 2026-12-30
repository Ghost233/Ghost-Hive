import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { parseRemoteUrl, readDeclaredLogin, sanitizeRemoteUrl } from './inspect.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { verifyStartAuthorization } from './batch-authorization.js'

const execFileAsync = promisify(execFile)
const MAX_HOOK_OUTPUT = 4000
const COMMIT_RE = /^[0-9a-f]{40,64}$/
const ZERO_COMMIT_RE = /^0+$/
const RECOVERY_IN_PROGRESS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'index.lock', 'rebase-merge', 'rebase-apply', 'sequencer']
const preparationChains = new Map()
const repoWriteChains = new Map()
const repoWritePending = new Map()
const fetchChains = new Map()
const iterationChains = new Map()
const sharedChains = new Map()

function repoWriteKey(dir) {
  try { return canonical(dir) } catch { return path.resolve(String(dir ?? '')) }
}

/**
 * Shared non-reentrant write mutex keyed by canonical repository root.
 * Serializes .gitignore / account / worktree-ignore mutations across pages,
 * background maintenance, and dispatch preparation while allowing unrelated
 * repositories to run in parallel and reads to return immediately.
 */
export async function withRepoWriteLock(repoRoot, fn) {
  const key = repoWriteKey(repoRoot)
  repoWritePending.set(key, (repoWritePending.get(key) ?? 0) + 1)
  const previous = repoWriteChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  repoWriteChains.set(key, tail)
  const done = () => {
    const next = (repoWritePending.get(key) ?? 1) - 1
    if (next <= 0) repoWritePending.delete(key)
    else repoWritePending.set(key, next)
    if (repoWriteChains.get(key) === tail) repoWriteChains.delete(key)
  }
  tail.finally(done)
  return run
}

/** Read-only non-blocking inspection of the shared repository write mutex. */
export function pendingRepoWrite(repoRoot) {
  return repoWriteChains.get(repoWriteKey(repoRoot))
}

export function repoWriteLockStatus(repoRoot) {
  const key = repoWriteKey(repoRoot)
  const depth = repoWritePending.get(key) ?? 0
  return { key, locked: depth > 0, depth }
}

/** Serialize work on one registered issue inside this host process; a later caller reuses the finished scene. */
async function withPreparationLock(id, fn) {
  const previous = preparationChains.get(id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  preparationChains.set(id, tail)
  tail.finally(() => {
    if (preparationChains.get(id) === tail) preparationChains.delete(id)
  })
  return run
}

/** Serialize fetch plus FETCH_HEAD reads per Git repository so unrelated issues cannot cross-verify. */
async function withRepoFetchLock(repoIdentity, fn) {
  const previous = fetchChains.get(repoIdentity) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  fetchChains.set(repoIdentity, tail)
  tail.finally(() => {
    if (fetchChains.get(repoIdentity) === tail) fetchChains.delete(repoIdentity)
  })
  return run
}

/** Serialize first creation and explicit sync of one iteration branch per (space, main issue, repository). */
async function withIterationLock(id, fn) {
  const previous = iterationChains.get(id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  iterationChains.set(id, tail)
  tail.finally(() => {
    if (iterationChains.get(id) === tail) iterationChains.delete(id)
  })
  return run
}

/** Serialize shared-delivery worktree joins, writer acquisitions and releases inside this host process. */
async function withSharedLock(id, fn) {
  const previous = sharedChains.get(id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  sharedChains.set(id, tail)
  tail.finally(() => {
    if (sharedChains.get(id) === tail) sharedChains.delete(id)
  })
  return run
}

/** Serialize shared-delivery reclamation with joins, writer acquisitions, and releases. */
export function withSharedWorktreeLock({ spaceId, repoKey, key }, fn) {
  return withSharedLock(`${spaceId}\u0000${repoKey}\u0000${key}`, fn)
}

function issueKeyOf(repoKey, number) {
  return `${repoKey}#${number}`
}

function primaryNumberOf(record) {
  const match = String(record?.sharedDelivery?.primaryIssueKey ?? '').match(/#(\d+)$/)
  return match ? Number(match[1]) : record.number
}

export const SHARED_DELIVERY_ALLOWED_KEYS = new Set(['key', 'fromIssue', 'mode'])
export const SHARED_DELIVERY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/

export function isNoWorktreeMode(input) {
  return input?.noWorktree === true
    || input?.worktreeMode === 'none'
    || input?.worktreeMode === 'no-worktree'
}

function parseSharedDelivery(sharedDelivery) {
  if (sharedDelivery === undefined || sharedDelivery === null) return null
  if (typeof sharedDelivery !== 'object' || Array.isArray(sharedDelivery)) {
    throw new WorktreePreparationError('SHARED_DELIVERY_INVALID', 'sharedDelivery 参数必须是对象。')
  }
  for (const field of Object.keys(sharedDelivery)) {
    if (!SHARED_DELIVERY_ALLOWED_KEYS.has(field)) {
      throw new WorktreePreparationError('SHARED_DELIVERY_FORBIDDEN_FIELD', `sharedDelivery 不允许指定字段 ${field}（禁止模型指定路径、分支或底层标识）。`)
    }
  }
  const mode = sharedDelivery.mode ?? 'serial'
  if (!['serial', 'parallel', 'independent'].includes(mode)) {
    throw new WorktreePreparationError('SHARED_DELIVERY_INVALID', `不支持的共享交付模式：${String(mode)}`)
  }
  let key = null
  if (sharedDelivery.key !== undefined && sharedDelivery.key !== null) {
    if (typeof sharedDelivery.key !== 'string' || !SHARED_DELIVERY_KEY_RE.test(sharedDelivery.key)) {
      throw new WorktreePreparationError('SHARED_DELIVERY_INVALID', 'sharedDelivery.key 必须是安全标识（字母数字开头，仅含字母数字与 ._:-，长度 1–80）。')
    }
    key = sharedDelivery.key
  }
  const fromIssue = sharedDelivery.fromIssue ?? null
  if (fromIssue !== null && (!Number.isSafeInteger(fromIssue) || fromIssue <= 0)) {
    throw new WorktreePreparationError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 必须是正整数工单号。')
  }
  if (mode === 'serial' && !key && fromIssue === null) {
    throw new WorktreePreparationError('SHARED_DELIVERY_INVALID', '串行共享工作树必须指定 key 或 fromIssue。')
  }
  return { key, fromIssue, mode }
}

export async function assertSharedWorktreeClean({ exec, worktreePath, record }) {
  const dotGitFile = path.join(worktreePath, '.git')
  const pointer = readDotGitAdmin(dotGitFile, worktreePath)
  const inProgress = RECOVERY_IN_PROGRESS.filter(name => lstatOrNull(path.join(pointer.resolved, name)) !== null)
  if (inProgress.length > 0) {
    throw new WorktreePreparationError('SHARED_WORKTREE_DIRTY', `共享工作树存在未完成的 Git 操作（${inProgress.join(', ')}），拒绝切换或释放写入权。`, { record })
  }
  const status = await gitOrThrow(exec, worktreePath, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'], 'WORKTREE_UNREADABLE', '无法读取共享工作树状态')
  if (status !== '') {
    throw new WorktreePreparationError('SHARED_WORKTREE_DIRTY', `共享工作树存在未提交或未跟踪改动，拒绝切换或串入其他工单：${redact(status).slice(0, 300)}`, { record })
  }
}

function sharedLockKey(space, intake, shared, targetRecord = null) {
  const key = targetRecord?.sharedDelivery?.key ?? shared?.key ?? `from-${shared?.fromIssue}`
  return `${space.id}\u0000${intake.repoKey}\u0000${key}`
}

function resolveSharedTarget(store, space, intake, repoIdentity, shared) {
  if (shared.fromIssue !== null) {
    const target = store.getByIssue(intake.repoKey, shared.fromIssue)
    if (!target) {
      throw new WorktreePreparationError('SHARED_WORKTREE_TARGET_MISSING', `指定的共享工作树来源工单 ${intake.repoKey}#${shared.fromIssue} 尚未登记。`)
    }
    return target
  }
  if (!shared.key || typeof store.listByDelivery !== 'function') return null
  const matches = store.listByDelivery(space.id, shared.key).filter(item => item.repoIdentity === repoIdentity)
  if (matches.length === 0) return null
  return matches.find(item => item.sharedDelivery?.primaryIssueKey === issueKeyOf(item.repoKey, item.number)) ?? matches[0]
}

function acquireSharedWriterOrThrow(store, record, { issueKey, slotId, baseCommit }) {
  try {
    return store.acquireWriter(record.id, { issueKey, slotId, baseCommit })
  } catch (error) {
    if (error?.code === 'SHARED_WORKTREE_WRITER_CONFLICT') {
      throw new WorktreePreparationError('SHARED_WORKTREE_WRITER_CONFLICT', error.message, { record, cause: error })
    }
    throw error
  }
}

export function checkSharedWriterHeld({ worktreeStore, worktreeId = null, repoKey = null, number = null, issueKey, action = '投递' }) {
  if (!worktreeStore || typeof worktreeStore.getWriter !== 'function') return { ok: true }
  const wt = (worktreeId && typeof worktreeStore.getById === 'function' ? worktreeStore.getById(worktreeId) : null)
    ?? (repoKey && Number.isSafeInteger(number) && typeof worktreeStore.getByIssue === 'function'
      ? worktreeStore.getByIssue(repoKey, number)
      : null)
  if (!wt?.sharedDelivery) return { ok: true }
  const writer = worktreeStore.getWriter(wt.id) ?? null
  if (writer && writer.issueKey === issueKey) return { ok: true, writer, record: wt }
  return {
    ok: false,
    code: writer ? 'SHARED_WORKTREE_WRITER_CONFLICT' : 'SHARED_WORKTREE_WRITER_NOT_HELD',
    message: writer
      ? `共享工作树当前由 ${writer.issueKey} 持有写入锁，拒绝${action} ${issueKey}。`
      : `工单 ${issueKey} 未持有共享工作树写入锁，拒绝${action}。`,
    writer,
    record: wt,
  }
}

export class WorktreePreparationError extends Error {
  constructor(code, message, { record = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'WorktreePreparationError'
    this.code = code
    this.record = record
  }
}

function redact(text) {
  return String(text ?? '').replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://[redacted]@')
}

function redactHookOutput(text) {
  return redact(text)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted-token]')
    .replace(/((?:token|password|passwd|secret|authorization|api[_-]?key)\s*[=:]\s*)[^\s'"]+/gi, '$1[redacted]')
}

const HOOK_ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SHELL', 'DSH_HOME']

function canonical(dir) {
  return fs.realpathSync(dir)
}

async function git(exec, cwd, args, { timeout = 120_000, env } = {}) {
  const options = { timeout, maxBuffer: 8 * 1024 * 1024 }
  if (env) options.env = env
  try {
    const result = await exec('git', ['-C', cwd, ...args], options)
    const stdout = String(result?.stdout ?? '')
    const stderr = String(result?.stderr ?? '')
    if (result?.code) return { ok: false, code: result.code, stdout, stderr }
    return { ok: true, code: 0, stdout, stderr }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    }
  }
}

async function gitOrThrow(exec, cwd, args, code, message, options) {
  const result = await git(exec, cwd, args, options)
  if (!result.ok) {
    const exit = result.code === null ? '' : `（git 退出码 ${result.code}）`
    const detail = redact(result.stderr).trim().slice(0, 500)
    throw new WorktreePreparationError(code, `${message}${exit}${detail ? `：${detail}` : ''}`)
  }
  return result.stdout.trim()
}

function parseWorktreeList(text) {
  return String(text ?? '').split(/\n\s*\n/).map(block => {
    const entry = {}
    for (const line of block.split('\n')) {
      const index = line.indexOf(' ')
      if (index < 0) continue
      entry[line.slice(0, index)] = line.slice(index + 1)
    }
    return entry
  }).filter(entry => entry.worktree)
}

async function inspectBranch(exec, repoPath, branch) {
  const ref = `refs/heads/${branch}`
  const exists = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', ref])
  const worktrees = parseWorktreeList((await git(exec, repoPath, ['worktree', 'list', '--porcelain'])).stdout)
  const checkedOutAt = worktrees.find(item => item.branch === ref)?.worktree ?? null
  return { exists: exists.ok, commit: exists.ok ? exists.stdout.trim() : null, checkedOutAt }
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function readTextIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function recoveryFailure(code, message, record, extra = {}) {
  const error = new WorktreePreparationError(code, message, { record })
  Object.assign(error, extra)
  return error
}

/** Find the Git admin directory whose gitdir link points at this registered worktree. */
function findRegisteredWorktreeAdminDirs(repoIdentity, worktreePath) {
  const root = path.join(repoIdentity, 'worktrees')
  if (!fs.existsSync(root)) return []
  const expected = path.join(path.resolve(worktreePath), '.git')
  const matches = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const adminDir = path.join(root, entry.name)
    const raw = readTextIfExists(path.join(adminDir, 'gitdir'))
    if (raw === null) continue
    if (path.resolve(adminDir, raw.trim()) === expected) matches.push(adminDir)
  }
  return matches
}

function reflogCommits(file) {
  const text = readTextIfExists(file)
  if (!text) return []
  const commits = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const fields = line.split(' ')
    if (fields[0]) commits.push(fields[0])
    if (fields[1]) commits.push(fields[1])
  }
  return commits
}

async function resolveAdminHead({ exec, repoPath, adminDir, branch, record }) {
  const raw = readTextIfExists(path.join(adminDir, 'HEAD'))
  if (raw === null) {
    throw recoveryFailure('RECOVERY_EVIDENCE_UNREADABLE', '损坏工作树的管理目录缺少 HEAD；已保留登记与会话。', record)
  }
  const head = raw.trim()
  if (head.startsWith('ref: ')) {
    const ref = head.slice(5).trim()
    if (ref !== `refs/heads/${branch}`) {
      throw recoveryFailure('RECOVERY_HEAD_UNSAFE', `损坏工作树登记的分支 ${ref} 与工单分支 refs/heads/${branch} 不一致；已保留登记与会话，是否重做请由用户决定。`, record)
    }
    const resolved = await git(exec, repoPath, ['rev-parse', '--verify', `${ref}^{commit}`])
    if (!resolved.ok) {
      throw recoveryFailure('RECOVERY_EVIDENCE_UNREADABLE', `无法解析损坏工作树的分支 ${ref}；已保留登记与会话。`, record, { exitCode: resolved.code })
    }
    return resolved.stdout.trim()
  }
  if (!COMMIT_RE.test(head)) {
    throw recoveryFailure('RECOVERY_EVIDENCE_UNREADABLE', `损坏工作树的 HEAD 不是有效提交：${redact(head).slice(0, 80)}`, record)
  }
  const resolved = await git(exec, repoPath, ['rev-parse', '--verify', `${head}^{commit}`])
  if (!resolved.ok) {
    throw recoveryFailure('RECOVERY_EVIDENCE_UNREADABLE', `损坏工作树的 HEAD 提交已不存在：${head}`, record, { exitCode: resolved.code })
  }
  return resolved.stdout.trim()
}

async function commitsOutsideBranch(exec, repoPath, tip, candidates) {
  const unique = [...new Set(candidates.map(item => String(item ?? '').trim()).filter(sha => COMMIT_RE.test(sha) && !ZERO_COMMIT_RE.test(sha)))]
  const unsafe = []
  for (const sha of unique) {
    const result = await git(exec, repoPath, ['merge-base', '--is-ancestor', sha, tip])
    if (!result.ok) unsafe.push(sha)
  }
  return { checked: unique, unsafe }
}

async function assertRecoveryIndexSafe({ exec, repoPath, adminDir, worktreePath, branchTip, record }) {
  if (!fs.existsSync(path.join(adminDir, 'index'))) return
  const base = [`--git-dir=${adminDir}`, `--work-tree=${worktreePath}`]
  const diff = await git(exec, repoPath, [...base, 'diff-index', '--cached', '--quiet', branchTip, '--'])
  if (diff.ok) return
  if (diff.code === 1) {
    const stat = await git(exec, repoPath, [...base, 'diff-index', '--cached', '--stat', branchTip, '--'])
    const detail = stat.ok && stat.stdout.trim() ? `：${redact(stat.stdout).trim().slice(0, 800)}` : ''
    throw recoveryFailure('RECOVERY_INDEX_UNSAFE', `损坏工作树的索引仍有已暂存改动，复原会覆盖这些成果${detail}；已保留登记与会话，是否重做请由用户决定。`, record, { exitCode: diff.code })
  }
  throw recoveryFailure('RECOVERY_EVIDENCE_UNREADABLE', `无法读取损坏工作树的索引（git 退出码 ${diff.code ?? '未知'}）：${redact(diff.stderr).trim().slice(0, 300)}`, record, { exitCode: diff.code })
}

/** Read only per-worktree refs; shared refs belong to the repository, not this worktree. */
function adminRefCommits(adminDir) {
  const root = path.join(adminDir, 'refs')
  if (!fs.existsSync(root)) return []
  const commits = []
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(target)
      else if (entry.isFile()) {
        const value = (readTextIfExists(target) ?? '').trim()
        if (COMMIT_RE.test(value)) commits.push(value)
      }
    }
  }
  walk(root)
  return commits
}

/**
 * Assess one missing registered worktree before writing anything. A clean
 * index or reflog cannot prove that the deleted directory held no unstaged or
 * untracked work, and this repository has no preservation artifact for those
 * files. Even an explicit user decision therefore only produces a clear
 * refusal: registration, execution Session association and Git admin records
 * stay intact until the user decides to redo the work.
 */
async function recoverRegisteredWorktree({ exec, record, repoPath, repoIdentity, allowRecovery }) {
  const worktreePath = record.path
  const branch = record.branch
  if (record.repoIdentity !== repoIdentity) {
    throw recoveryFailure('RECOVERY_REPO_MISMATCH', `登记的仓库身份 ${record.repoIdentity} 与当前仓库 ${repoIdentity} 不一致；已保留登记与会话。`, record)
  }
  const occupied = lstatOrNull(worktreePath)
  if (occupied !== null) {
    throw recoveryFailure('RECOVERY_PATH_OCCUPIED', `登记的工作树路径已被占用（${occupied.isDirectory() ? '目录' : '文件'}）：${worktreePath}；不覆盖，已保留登记与会话。`, record)
  }
  const branchState = await inspectBranch(exec, repoPath, branch)
  if (!branchState.exists) {
    throw recoveryFailure('RECOVERY_BRANCH_MISSING', `工单分支 ${branch} 已不存在，无法确认提交归属；已保留登记与会话，是否重做请由用户决定。`, record)
  }
  if (branchState.checkedOutAt && path.resolve(branchState.checkedOutAt) !== path.resolve(worktreePath)) {
    throw recoveryFailure('RECOVERY_BRANCH_CHECKED_OUT_ELSEWHERE', `工单分支 ${branch} 已在其他工作树检出：${branchState.checkedOutAt}；未复原。`, record)
  }
  const ancestry = await git(exec, repoPath, ['merge-base', '--is-ancestor', record.baseCommit, branchState.commit])
  if (!ancestry.ok) {
    throw recoveryFailure('RECOVERY_BRANCH_REWRITTEN', `登记的起点 ${record.baseCommit} 已不是工单分支 ${branch}（${branchState.commit}）的祖先，历史可能被重写；未复原。`, record, { exitCode: ancestry.code })
  }
  const admins = findRegisteredWorktreeAdminDirs(repoIdentity, worktreePath)
  if (admins.length === 0) {
    throw recoveryFailure('RECOVERY_EVIDENCE_MISSING', `找不到 ${branch} 工作树的管理元数据，无法确认是否有未提交成果；已保留登记与会话，是否重做请由用户决定。`, record)
  }
  if (admins.length > 1) {
    throw recoveryFailure('RECOVERY_EVIDENCE_AMBIGUOUS', `多个 Git 管理目录同时指向 ${worktreePath}：${admins.map(item => path.basename(item)).join(', ')}；未复原。`, record)
  }
  const adminDir = admins[0]
  if (fs.existsSync(path.join(adminDir, 'locked'))) {
    throw recoveryFailure('RECOVERY_LOCKED', '损坏工作树被 Git 标记为锁定，未复原；请先人工核对锁定原因。', record)
  }
  const inProgress = RECOVERY_IN_PROGRESS.filter(name => fs.existsSync(path.join(adminDir, name)))
  if (inProgress.length > 0) {
    throw recoveryFailure('RECOVERY_OPERATION_IN_PROGRESS', `损坏工作树存在未完成的 Git 操作（${inProgress.join(', ')}），可能有未提交成果；已保留登记与会话。`, record)
  }
  const adminHead = await resolveAdminHead({ exec, repoPath, adminDir, branch, record })
  const headCheck = await commitsOutsideBranch(exec, repoPath, branchState.commit, [adminHead])
  if (headCheck.unsafe.length > 0) {
    throw recoveryFailure('RECOVERY_HEAD_UNSAFE', `损坏工作树的 HEAD ${headCheck.unsafe.join(', ')} 不在工单分支 ${branch} 上，可能有未提交或未合并成果；已保留登记与会话。`, record)
  }
  await assertRecoveryIndexSafe({ exec, repoPath, adminDir, worktreePath, branchTip: branchState.commit, record })
  let refCommits
  try {
    refCommits = adminRefCommits(adminDir)
  } catch (error) {
    throw recoveryFailure('RECOVERY_EVIDENCE_UNREADABLE', `无法读取损坏工作树的私有引用：${redact(error.message).slice(0, 300)}；已保留登记与会话。`, record)
  }
  const origHead = readTextIfExists(path.join(adminDir, 'ORIG_HEAD'))
  const candidates = [...reflogCommits(path.join(adminDir, 'logs', 'HEAD')), ...refCommits]
  if (origHead) candidates.push(origHead.trim())
  const historyCheck = await commitsOutsideBranch(exec, repoPath, branchState.commit, candidates)
  if (historyCheck.unsafe.length > 0) {
    throw recoveryFailure('RECOVERY_REFLOG_UNSAFE', `损坏工作树的 reflog/私有引用记录了不在工单分支上的提交：${historyCheck.unsafe.join(', ')}；已保留登记与会话。`, record)
  }
  const assessment = {
    adminDir: path.relative(repoPath, adminDir),
    adminHead,
    branchTip: branchState.commit,
    indexClean: true,
    checkedCommits: historyCheck.checked.length,
    unverified: ['unstaged-and-untracked-files-in-missing-directory'],
    checkedAt: new Date().toISOString(),
  }
  const decision = allowRecovery
    ? '已记录用户决定，但没有可核实的保全证据证明缺失目录中的未暂存/未跟踪成果安全'
    : '未收到用户决定'
  throw recoveryFailure('RECOVERY_REQUIRES_USER_DECISION', `缺失工作树的 Git 证据一致（分支 ${branch}、HEAD ${adminHead}、索引干净、${historyCheck.checked.length} 个历史提交均在分支内），但目录已缺失，无法核实其中是否曾有未暂存/未跟踪成果；${decision}，未复原。已保留登记、会话与 Git 管理记录。是否重做请由用户决定。`, record, { evidence: assessment })
}

export async function snapshotMainCheckout(exec, repoPath) {
  const head = await gitOrThrow(exec, repoPath, ['rev-parse', 'HEAD'], 'MAIN_CHECKOUT_UNREADABLE', '无法读取主检出 HEAD')
  const branch = await git(exec, repoPath, ['symbolic-ref', '--quiet', 'HEAD'])
  const status = await gitOrThrow(exec, repoPath, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'], 'MAIN_CHECKOUT_UNREADABLE', '无法读取主检出状态')
  return { head, branch: branch.ok ? branch.stdout.trim() : null, status }
}

export function assertMainCheckoutUnchanged(before, after, phase) {
  if (before.head !== after.head || before.branch !== after.branch || before.status !== after.status) {
    throw new WorktreePreparationError('MAIN_CHECKOUT_CHANGED', `主检出的 HEAD、分支或工作区状态在${phase}期间发生变化；已停止，不启动后续步骤。`)
  }
}

async function worktreeIgnored(exec, repoPath, targetPath) {
  const relative = path.relative(repoPath, targetPath)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new WorktreePreparationError('INVALID_WORKTREE_PATH', `工作树路径必须位于目标仓库内：${targetPath}`)
  }
  const result = await git(exec, repoPath, ['check-ignore', '-q', '--', targetPath.endsWith(path.sep) ? relative + '/' : relative])
  if (result.ok || result.code === 1) return result.ok
  throw new WorktreePreparationError('WORKTREE_IGNORE_CHECK_FAILED', `无法核对主检出忽略规则${result.code === null ? '' : `（git 退出码 ${result.code}）`}。`)
}

function assertWorktreeRoot(repoPath, worktreeRoot) {
  const rootStat = lstatOrNull(worktreeRoot)
  if (rootStat) {
    assertLayoutInside(repoPath, worktreeRoot)
    if (!rootStat.isDirectory()) throw new WorktreePreparationError('WORKTREE_DIR_UNAVAILABLE', '.worktree 必须是目录。')
  }
}

// Manual initialization uses the same Git checks and one-file commit as first dispatch.
export async function initializeWorktreeIgnore(repo, { check, assertCurrent = () => {}, exec = execFileAsync, onBeforeWrite = null } = {}) {
  const repoPath = canonical(repo.workspacePath)
  const top = await gitOrThrow(exec, repoPath, ['rev-parse', '--show-toplevel'], 'WORKSPACE_NOT_ROOT', '无法核对仓库根目录')
  if (canonical(top) !== repoPath) throw new WorktreePreparationError('WORKSPACE_NOT_ROOT', '绑定路径不是仓库根目录')
  await assertBoundRemote({ exec, repoPath, devBranch: { remote: repo.remote?.name || 'origin' }, repoBinding: repo })
  const root = path.join(repoPath, '.worktree')
  assertWorktreeRoot(repoPath, root)
  const target = root + path.sep
  if (check) return await worktreeIgnored(exec, repoPath, target) ? '已覆盖' : '缺少规则'
  const commit = await ensureWorktreeIgnored(exec, repoPath, target, assertCurrent, onBeforeWrite)
  return commit ? `已提交 ${commit}` : '已覆盖'
}

async function ensureWorktreeIgnored(exec, repoPath, targetPath, assertCurrent, onBeforeWrite = null) {
  return withRepoWriteLock(repoPath, async () => {
    if (await worktreeIgnored(exec, repoPath, targetPath)) return
    const file = path.join(repoPath, '.gitignore')
    const code = 'WORKTREE_IGNORE_COMMIT_FAILED'
    const checked = args => gitOrThrow(exec, repoPath, args, code, '无法为 Hive 工作树提交 .gitignore')
    const head = await checked(['rev-parse', 'HEAD'])
    const branch = await checked(['symbolic-ref', '--quiet', 'HEAD'])
    const gitDir = await checked(['rev-parse', '--absolute-git-dir'])
    if (RECOVERY_IN_PROGRESS.some(name => lstatOrNull(path.join(gitDir, name)))) {
      throw new WorktreePreparationError(code, 'Git 正在执行其他操作，未修改忽略规则。')
    }
    const index = path.join(gitDir, 'index')
    const lock = index + '.lock'
    const scratch = fs.mkdtempSync(path.join(gitDir, 'hive-ignore-'))
    const run = (args, file = path.join(scratch, 'index')) => gitOrThrow(exec, repoPath, args, code, '无法单独提交工作树规则',
      { env: { ...process.env, GIT_INDEX_FILE: file } })
    let locked = false, written = false, moved = false
    let stat, original, expected
    const unchanged = () => lstatOrNull(file)?.isFile() && fs.readFileSync(file).equals(expected)
    try {
      // Preserve the real staging area. Hooks only see the tree built from HEAD and the expected bytes.
      fs.copyFileSync(index, lock, fs.constants.COPYFILE_EXCL)
      locked = true
      const tracked = await checked(['ls-files', '-v', '--', '.gitignore', '.worktree/'])
      stat = lstatOrNull(file)
      if ((stat && (!stat.isFile() || stat.nlink !== 1)) || tracked !== (stat ? 'H .gitignore' : '')) {
        throw new WorktreePreparationError(code, '.gitignore 存在未提交改动、链接或 .worktree 下已有受版本管理的文件，保留原现场。')
      }
      original = stat ? fs.readFileSync(file) : Buffer.alloc(0)
      if (await checked(['--no-optional-locks', 'status', '--porcelain', '--', '.gitignore'])) {
        throw new WorktreePreparationError(code, '.gitignore 有未提交的修改，已保留。')
      }
      const eol = original.includes('\r\n') ? '\r\n' : '\n'
      const prefix = original.length && original.at(-1) !== 10 ? eol : ''
      const addition = Buffer.from(prefix + '/.worktree/' + eol)
      expected = Buffer.concat([original, addition])
      const blobFile = path.join(scratch, 'rule')
      fs.writeFileSync(blobFile, expected)
      const blob = await checked(['hash-object', '-w', '--path=.gitignore', blobFile])
      const mode = stat ? (await checked(['ls-tree', head, '--', '.gitignore'])).slice(0, 6) : '100644'
      const stage = ['update-index', '--add', '--cacheinfo', `${mode},${blob},.gitignore`]
      await run(['read-tree', head])
      await run(stage)
      const tree = await run(['write-tree'])
      assertCurrent()
      if (stat && (lstatOrNull(file)?.nlink !== 1 || !lstatOrNull(file)?.isFile() || !fs.readFileSync(file).equals(original))) {
        throw new WorktreePreparationError(code, '忽略文件已变化。')
      }
      if (typeof onBeforeWrite === 'function') await onBeforeWrite({ beforeHead: head, branch })
      fs.writeFileSync(file, addition, { flag: stat ? 'a' : 'wx' })
      written = true
      const message = path.join(scratch, 'COMMIT_EDITMSG')
      fs.writeFileSync(message, 'chore: 忽略 Hive 工作树目录\n')
      await run(['hook', 'run', '--ignore-missing', 'pre-commit'])
      await run(['hook', 'run', '--ignore-missing', 'prepare-commit-msg', '--', message, 'message'])
      await run(['hook', 'run', '--ignore-missing', 'commit-msg', '--', message])
      if (await run(['write-tree']) !== tree || !await worktreeIgnored(exec, repoPath, targetPath)) {
        throw new WorktreePreparationError(code, '提交钩子更改了暂存内容或忽略规则未生效。')
      }
      const commit = await run(['commit-tree', tree, '-p', head, '-F', message])
      await run(stage, lock)
      if (await checked(['symbolic-ref', '--quiet', 'HEAD']) !== branch || !unchanged()) throw new WorktreePreparationError(code, '分支或忽略文件已变化。')
      assertCurrent()
      await checked(['update-ref', '-m', 'commit: 忽略 Hive 工作树目录', branch, commit, head])
      moved = true
      fs.renameSync(lock, index)
      locked = false
      if (!await worktreeIgnored(exec, repoPath, targetPath)) throw new WorktreePreparationError(code, '提交后工作树忽略规则未生效。')
      return commit
    } finally {
      if (locked) fs.rmSync(lock, { force: true })
      fs.rmSync(scratch, { recursive: true, force: true })
      if (written && !moved && unchanged()) {
        if (stat) fs.truncateSync(file, original.length)
        else fs.unlinkSync(file)
      }
    }
  })
}

function assertLayoutInside(repoPath, worktreeRoot) {
  const root = canonical(repoPath)
  const real = canonical(worktreeRoot)
  if (real !== path.join(root, '.worktree')) {
    throw new WorktreePreparationError('INVALID_WORKTREE_PATH', `.worktree 目录必须是目标仓库根目录下的普通目录，实际解析为：${real}`)
  }
}

export function issueBranchName(number, title) {
  const slug = String(title ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return `issue/${number}${slug ? `-${slug}` : ''}`
}

export function worktreeLayout(repoPath, number) {
  const root = path.resolve(repoPath)
  const worktreeRoot = path.join(root, '.worktree')
  return { worktreeRoot, worktreePath: path.join(worktreeRoot, `issue-${number}`) }
}

function assertSlot({ slot, intake, space }) {
  if (!slot || typeof slot !== 'object') {
    throw new WorktreePreparationError('SLOT_REQUIRED', '未取得正式任务名额，不创建工作树。')
  }
  if (slot.status !== 'granted' || typeof slot.slotId !== 'string' || !slot.slotId.trim()) {
    throw new WorktreePreparationError('SLOT_REQUIRED', '名额凭据不是已授予状态，不创建工作树。')
  }
  const issueKey = `${intake.repoKey}#${intake.number}`
  if (slot.issueKey !== issueKey || slot.spaceId !== space.id) {
    throw new WorktreePreparationError('SLOT_MISMATCH', `名额凭据 ${slot.slotId} 不属于 ${issueKey}（空间 ${space.id}）。`)
  }
  if (slot.expiresAt) {
    const expires = Date.parse(slot.expiresAt)
    if (!Number.isFinite(expires) || expires <= Date.now()) {
      throw new WorktreePreparationError('SLOT_EXPIRED', `名额凭据 ${slot.slotId} 已过期，不创建工作树。`)
    }
  }
}

function assertStartState({ space, intake, repo, intakeStore = null }) {
  if (!repo || typeof repo.workspacePath !== 'string') {
    throw new WorktreePreparationError('SPACE_NOT_BOUND', '空间尚未绑定工作区，不能准备工作树。')
  }
  assertBusinessDevelopmentRepo(space, repo)
  if (!intake || intake.spaceId !== space.id || intake.takeover?.state !== 'taken-over') {
    throw new WorktreePreparationError('INTAKE_REQUIRED', '工单尚未由该空间接管，不能准备工作树。')
  }
  if (!Number.isSafeInteger(intake.number) || intake.number <= 0) {
    throw new WorktreePreparationError('INTAKE_REQUIRED', '工单编号无效，不能准备工作树。')
  }
  // A persisted start intent remains the normal standalone path. A batch
  // handoff candidate's in-process proof is re-checked at every checkpoint and
  // can never be bypassed by a persisted start intent.
  const authorization = verifyStartAuthorization({ space, intake, intakeStore })
  if (!authorization.ok) {
    throw new WorktreePreparationError('START_NOT_REQUESTED', authorization.message)
  }
  if (intake.scope?.state === 'cancelled') {
    throw new WorktreePreparationError('SCOPE_CANCELLED', '工单在当前迭代范围已取消或被替换，保留原现场但不再据此新建工作树。')
  }
  const remote = repo.remote
  if (!remote?.owner || !remote?.repo) {
    throw new WorktreePreparationError('REMOTE_REQUIRED', '空间缺少可核对的 GitHub 远端。')
  }
  const expected = `${remote.host ?? 'github.com'}/${remote.owner}/${remote.repo}`.toLowerCase()
  if (String(intake.repoKey).toLowerCase() !== expected) {
    throw new WorktreePreparationError('REPO_MISMATCH', `工单仓库 ${intake.repoKey} 与空间远端 ${expected} 不一致。`)
  }
}

export async function assertBoundRemote({ exec, repoPath, devBranch, repoBinding }) {
  const remote = devBranch?.remote
  if (!remote) throw new WorktreePreparationError('DEV_BRANCH_REQUIRED', '远端开发分支缺少远端名称。')
  const bound = repoBinding.remote
  const actualRaw = await gitOrThrow(exec, repoPath, ['remote', 'get-url', '--all', remote], 'REMOTE_UNREADABLE', `无法读取远端 ${remote} 的有效地址`)
  const urls = actualRaw.split('\n').map(sanitizeRemoteUrl).filter(Boolean)
  const matches = url => {
    const actual = parseRemoteUrl(url)
    return Boolean(actual && bound?.host && bound?.owner && bound?.repo
      && actual.host?.toLowerCase() === bound.host.toLowerCase()
      && actual.owner?.toLowerCase() === bound.owner.toLowerCase()
      && actual.repo?.toLowerCase() === bound.repo.toLowerCase())
  }
  const mismatch = urls.find(url => !matches(url))
  if (urls.length === 0 || mismatch !== undefined) {
    throw new WorktreePreparationError('REMOTE_MISMATCH', `当前 Git 远端 ${remote}（${mismatch ?? '无地址'}）与空间绑定的目标仓 ${bound?.host ?? '?'}/${bound?.owner ?? '?'}/${bound?.repo ?? '?'} 不一致；未 fetch、未登记、未创建工作树。`)
  }
  return remote
}

// The repository helper selects the account for both the probe and fetch.
export function repositoryGitEnv(base = process.env) {
  const env = { ...base, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never' }
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_DEBUG', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR']) delete env[key]
  return env
}

/** Fetch one verified remote development branch and read the commit Git actually fetched. */
async function fetchRemoteHead({ exec, repoPath, repoIdentity, devBranch, repoBinding, env = process.env, verifyRef = null }) {
  const remote = await assertBoundRemote({ exec, repoPath, devBranch, repoBinding })
  const branch = devBranch.name.startsWith(`${remote}/`) ? devBranch.name.slice(remote.length + 1) : devBranch.name
  return withRepoFetchLock(repoIdentity, async () => {
    const fetched = await git(exec, repoPath, ['fetch', '--no-tags', remote, branch], {
      timeout: 180_000,
      env: readDeclaredLogin(repoPath) ? repositoryGitEnv(env) : { ...env, GIT_TERMINAL_PROMPT: '0' },
    })
    if (!fetched.ok) {
      throw new WorktreePreparationError('FETCH_FAILED', `无法从 ${remote}/${branch} 获取最新提交${fetched.code === null ? '' : `（git 退出码 ${fetched.code}）`}；未创建工作树或移动分支。`)
    }
    const head = await git(exec, repoPath, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])
    if (!head.ok) throw new WorktreePreparationError('START_POINT_INVALID', `无法解析刚获取的 ${remote}/${branch} 提交。`)
    const commit = head.stdout.trim()
    if (verifyRef) {
      const expected = await git(exec, repoPath, ['rev-parse', '--verify', `${verifyRef}^{commit}`])
      if (!expected.ok) throw new WorktreePreparationError('START_POINT_INVALID', `开发分支起点无法解析：${verifyRef}`)
      if (expected.stdout.trim() !== commit) {
        throw new WorktreePreparationError('START_POINT_MISMATCH', `刚获取的远端提交 ${commit} 与配置分支 ${verifyRef} 指向的 ${expected.stdout.trim()} 不一致；请先核对远端跟踪配置，未创建工作树。`)
      }
    }
    return { remote, branch, commit }
  })
}

async function resolveStartPoint({ exec, repoPath, repoIdentity, devBranch, repoBinding, startPoint, env }) {
  if (startPoint) {
    const commit = await git(exec, repoPath, ['rev-parse', '--verify', `${startPoint}^{commit}`])
    if (!commit.ok) throw new WorktreePreparationError('START_POINT_INVALID', `指定起点不存在或不是提交：${startPoint}`)
    return { source: 'user', remote: null, branch: null, ref: startPoint, commit: commit.stdout.trim() }
  }
  if (!devBranch?.ref) throw new WorktreePreparationError('DEV_BRANCH_REQUIRED', '空间未配置开发分支，不能确定起点。')

  let resolved
  if (devBranch.source === 'remote') {
    resolved = { commit: (await fetchRemoteHead({ exec, repoPath, repoIdentity, devBranch, repoBinding, env, verifyRef: devBranch.ref })).commit }
  } else {
    const commit = await git(exec, repoPath, ['rev-parse', '--verify', `${devBranch.ref}^{commit}`])
    if (!commit.ok) throw new WorktreePreparationError('START_POINT_INVALID', `开发分支起点无法解析：${devBranch.ref}`)
    resolved = { commit: commit.stdout.trim() }
  }
  return {
    source: devBranch.source === 'remote' ? 'remote' : 'local',
    remote: devBranch.remote ?? null,
    branch: devBranch.name,
    ref: devBranch.ref,
    commit: resolved.commit,
  }
}

/** Resolve the bound repository that owns an intake's repo identity inside one space. */
function resolveIssueRepo(space, intake) {
  const wanted = String(intake?.repoKey ?? '').toLowerCase()
  const match = allSpaceRepos(space).find(repo => repositoryKey(repo).toLowerCase() === wanted)
  if (!match) {
    throw new WorktreePreparationError('REPO_NOT_BOUND', `空间「${space?.name ?? space?.id}」未绑定工单仓库 ${intake?.repoKey}；不能准备迭代分支或工作树。`)
  }
  return match
}

export function assertBusinessIssue(space, intake, repo = null) {
  const binding = repo ?? resolveIssueRepo(space, intake)
  assertBusinessDevelopmentRepo(space, binding)
  return binding
}

/** A coordination repo owns the main issue but never a business worktree or iteration branch. */
function assertBusinessDevelopmentRepo(space, repo) {
  if (space?.multiRepoMode && (repo === space.coordinationRepo || repo.workspaceId === space.coordinationRepo?.workspaceId || repo.owner === null)) {
    throw new WorktreePreparationError('COORDINATION_REPO_NOT_BUSINESS', `协调仓 ${repo.displayName ?? repo.repoName ?? repo.workspaceId} 不承担业务开发，不能准备工作树或迭代分支；未写入 Git 或工作树。`)
  }
}

async function repositoryIdentity(exec, repoPath) {
  const commonDir = await gitOrThrow(exec, repoPath, ['rev-parse', '--git-common-dir'], 'WORKSPACE_NOT_ROOT', '无法读取目标仓库公共 Git 目录')
  return canonical(path.resolve(repoPath, commonDir))
}

/** Full main-issue identity of an intake: an explicit plan root, its owning iteration, or itself. */
export function mainIssueIdentity(intake) {
  // Q77: a persisted parent ownership is authoritative even if an adopted single record
  // still carries a legacy root-only plan. Only a record without parentKey is its own main.
  const parent = typeof intake?.parentKey === 'string' ? intake.parentKey.trim() : ''
  const match = parent.match(/^(.+)#(\d+)$/)
  if (match) return { key: match[1], number: Number(match[2]) }
  const planRoot = Array.isArray(intake?.plan?.items)
    ? intake.plan.items.find(item => item?.role === 'root')
    : null
  if (typeof planRoot?.repoKey === 'string' && Number.isSafeInteger(planRoot.number)) {
    return { key: planRoot.repoKey, number: planRoot.number }
  }
  return { key: intake?.repoKey, number: intake?.number }
}

const ITERATION_LABEL_LIMIT = 60

/** Escape punctuation in a GitHub owner or repository segment. */
function slugSegment(text) {
  return String(text).toLowerCase()
    .replaceAll('_', '_u')
    .replaceAll('.', '_d')
    .replaceAll('-', '--')
}

/**
 * Deterministic per-repository integration branch name encoding the full main issue
 * identity. `acme-org/foo-bar#14` and `acme-org-foo/bar#14` produce distinct names;
 * truncated labels carry a hash of the full repository key.
 */
export function iterationBranchName(mainKey, number) {
  const body = String(mainKey ?? '').replace(/^[^/]+\//, '')
  const segments = body.split('/').map(slugSegment).filter(Boolean)
  let label = segments.join('-')
  if (label.length > ITERATION_LABEL_LIMIT) {
    const hash = createHash('sha1').update(String(mainKey)).digest('hex').slice(0, 8)
    label = `${label.slice(0, ITERATION_LABEL_LIMIT - 9).replace(/-+$/, '')}-${hash}`
  }
  return `dev-${label || 'iteration'}-${number}`
}

function assertMainIdentity(main) {
  if (!main.key || !Number.isSafeInteger(main.number) || main.number <= 0) {
    throw new WorktreePreparationError('ITERATION_IDENTITY_INVALID', '无法从工单确定完整主单标识（仓库 + 编号）。')
  }
}

/**
 * Whether trusted intake records place this issue inside an iteration: a planned code
 * child (parentKey), or a main issue whose recorded plan includes further tickets.
 * Independent single issues stay on the existing direct path (Q114).
 */
function iterationContextRequired(intake) {
  const parent = typeof intake?.parentKey === 'string' ? intake.parentKey.trim() : ''
  if (parent) return true
  const children = Array.isArray(intake?.plan?.items)
    ? intake.plan.items.filter(item => item?.included && item?.role === 'child')
    : []
  return children.length > 0
}

async function resumeIteration({ exec, store, record, repoPath }) {
  const branchState = await inspectBranch(exec, repoPath, record.branch)
  if (!branchState.exists) {
    if (record.status !== 'preparing') {
      throw new WorktreePreparationError('ITERATION_BRANCH_MISSING', `登记的迭代分支已不存在：${record.branch}；不自动重建，请人工核对。`)
    }
    const created = await git(exec, repoPath, ['branch', '--no-track', record.branch, record.baseCommit])
    if (!created.ok) {
      throw new WorktreePreparationError('ITERATION_BRANCH_CREATE_FAILED', `无法重建迭代分支 ${record.branch}${created.code === null ? '' : `（git 退出码 ${created.code}）`}。`)
    }
    const active = store.update(record.id, next => {
      next.status = 'active'
      next.integrationCommit = next.baseCommit
    })
    return { record: active, commit: active.baseCommit, branch: active.branch, created: true }
  }
  const ancestry = await git(exec, repoPath, ['merge-base', '--is-ancestor', record.baseCommit, record.branch])
  if (!ancestry.ok) {
    throw new WorktreePreparationError('ITERATION_BRANCH_REWRITTEN', `迭代分支 ${record.branch} 的提交 ${branchState.commit} 已不包含登记起点 ${record.baseCommit}；拒绝复用。`)
  }
  const tip = branchState.commit
  const lineage = await git(exec, repoPath, ['merge-base', '--is-ancestor', record.integrationCommit, record.branch])
  if (!lineage.ok) {
    throw new WorktreePreparationError('ITERATION_TIP_REGRESSED', `迭代分支 ${record.branch} 当前提交 ${tip} 已不包含登记的最新有效集成提交 ${record.integrationCommit}；拒绝重新纳入历史退回或被替换的 tip。`)
  }
  const current = tip === record.integrationCommit && record.status === 'active'
    ? record
    : store.update(record.id, next => {
      next.status = 'active'
      next.integrationCommit = tip
    })
  return { record: current, commit: tip, branch: current.branch, created: false }
}

/**
 * Bind (or resume) this iteration's integration branch in one repository. The first ticket
 * fetches the configured remote development branch and records its actual start commit;
 * later tickets read the branch's latest valid commit without fetching or resetting it.
 */
export async function ensureIterationBranch({
  space, intake, store, exec = execFileAsync, env = process.env, repo = null, startPoint = undefined,
}) {
  if (!store || typeof store.find !== 'function') throw new WorktreePreparationError('ITERATION_STORE_REQUIRED', '缺少迭代登记存储，不能准备集成分支。')
  const targetRepo = assertBusinessIssue(space, intake, repo)
  const repoPath = canonical(targetRepo.workspacePath)
  const top = await gitOrThrow(exec, repoPath, ['rev-parse', '--show-toplevel'], 'WORKSPACE_NOT_ROOT', '工作区不是 Git 仓库根目录')
  if (canonical(top) !== repoPath) throw new WorktreePreparationError('WORKSPACE_NOT_ROOT', `工作区必须是 Git 仓库根目录：${repoPath}`)
  const repoIdentity = await repositoryIdentity(exec, repoPath)
  const main = mainIssueIdentity(intake)
  assertMainIdentity(main)
  return withIterationLock(`${space.id}\u0000${main.key}\u0000${repoIdentity}`, async () => {
    const existing = store.find({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoIdentity })
    if (existing) return resumeIteration({ exec, store, record: existing, repoPath })

    const branch = iterationBranchName(main.key, main.number)
    const branchState = await inspectBranch(exec, repoPath, branch)
    if (branchState.exists || branchState.checkedOutAt) {
      throw new WorktreePreparationError('ITERATION_BRANCH_EXISTS_UNREGISTERED', `迭代分支 ${branch} 已存在但未登记；请人工核对归属，不复用覆盖。`)
    }
    if (targetRepo.devBranch?.source === 'remote') {
      await assertBoundRemote({ exec, repoPath, devBranch: targetRepo.devBranch, repoBinding: targetRepo })
    }
    // A start point only applies to the first binding; an existing iteration is never moved.
    const base = await resolveStartPoint({ exec, repoPath, repoIdentity, devBranch: targetRepo.devBranch, repoBinding: targetRepo, startPoint, env })
    const { record } = store.register({
      spaceId: space.id,
      spaceName: space.name,
      mainKey: main.key,
      mainNumber: main.number,
      repoKey: intake.repoKey,
      repoIdentity,
      path: repoPath,
      branch,
      baseRef: base.ref,
      baseCommit: base.commit,
      baseSource: base.source,
      baseRemote: base.remote,
      baseBranch: base.branch,
      integrationCommit: base.commit,
    })
    const created = await git(exec, repoPath, ['branch', '--no-track', branch, base.commit])
    if (!created.ok) {
      store.update(record.id, next => {
        next.status = 'failed'
        next.lastError = { code: 'ITERATION_BRANCH_CREATE_FAILED', message: `无法创建迭代分支 ${branch}`, at: new Date().toISOString() }
      })
      throw new WorktreePreparationError('ITERATION_BRANCH_CREATE_FAILED', `无法创建迭代分支 ${branch}${created.code === null ? '' : `（git 退出码 ${created.code}）`}。`)
    }
    const active = store.update(record.id, next => {
      next.status = 'active'
      next.integrationCommit = base.commit
    })
    return { record: active, commit: base.commit, branch, created: true }
  })
}

/**
 * Explicitly synchronize the configured development branch into this iteration's integration
 * branch. Fast-forwards when possible, otherwise merges so manual commits are preserved;
 * a conflict or a checked-out branch leaves the integration branch untouched.
 */
export async function syncIterationBranch({ space, intake, store, exec = execFileAsync, env = process.env, repo = null }) {
  if (!store || typeof store.find !== 'function') throw new WorktreePreparationError('ITERATION_STORE_REQUIRED', '缺少迭代登记存储，不能同步集成分支。')
  const targetRepo = assertBusinessIssue(space, intake, repo)
  const repoPath = canonical(targetRepo.workspacePath)
  const repoIdentity = await repositoryIdentity(exec, repoPath)
  const main = mainIssueIdentity(intake)
  assertMainIdentity(main)
  return withIterationLock(`${space.id}\u0000${main.key}\u0000${repoIdentity}`, async () => {
    const record = store.find({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoIdentity })
    if (!record) throw new WorktreePreparationError('ITERATION_NOT_FOUND', `尚未登记主单 ${main.key}#${main.number} 在 ${repoPath} 的集成分支；不能同步。`)
    const devBranch = targetRepo.devBranch
    if (!devBranch?.ref) throw new WorktreePreparationError('DEV_BRANCH_REQUIRED', '空间未配置开发分支，不能同步。')
    let devCommit
    if (devBranch.source === 'remote') {
      devCommit = (await fetchRemoteHead({ exec, repoPath, repoIdentity, devBranch, repoBinding: targetRepo, env })).commit
    } else {
      const commit = await git(exec, repoPath, ['rev-parse', '--verify', `${devBranch.ref}^{commit}`])
      if (!commit.ok) throw new WorktreePreparationError('START_POINT_INVALID', `开发分支起点无法解析：${devBranch.ref}`)
      devCommit = commit.stdout.trim()
    }

    const branchState = await inspectBranch(exec, repoPath, record.branch)
    if (!branchState.exists) throw new WorktreePreparationError('ITERATION_BRANCH_MISSING', `登记的迭代分支已不存在：${record.branch}`)
    const lineage = await git(exec, repoPath, ['merge-base', '--is-ancestor', record.integrationCommit, record.branch])
    if (!lineage.ok) {
      throw new WorktreePreparationError('ITERATION_TIP_REGRESSED', `迭代分支 ${record.branch} 当前提交 ${branchState.commit} 已不包含登记的最新有效集成提交 ${record.integrationCommit}；拒绝同步历史退回或被替换的 tip。`)
    }
    if (branchState.checkedOutAt) {
      return { status: 'checked-out', branch: record.branch, worktree: branchState.checkedOutAt, devCommit, record }
    }
    const tip = branchState.commit
    const now = new Date().toISOString()
    if ((await git(exec, repoPath, ['merge-base', '--is-ancestor', devCommit, tip])).ok) {
      const updated = tip === record.integrationCommit ? record : store.update(record.id, next => {
        next.integrationCommit = tip
        next.lastSyncedAt = now
      })
      return { status: 'up-to-date', branch: record.branch, commit: tip, devCommit, record: updated }
    }
    if ((await git(exec, repoPath, ['merge-base', '--is-ancestor', tip, devCommit])).ok) {
      const moved = await git(exec, repoPath, ['update-ref', `refs/heads/${record.branch}`, devCommit, tip])
      if (!moved.ok) throw new WorktreePreparationError('ITERATION_SYNC_RACE', `迭代分支 ${record.branch} 在同步期间被其他进程移动；请重试。`)
      const updated = store.update(record.id, next => {
        next.integrationCommit = devCommit
        next.lastSyncedAt = now
        next.lastSync = { status: 'fast-forward', previous: tip, devCommit, at: now }
      })
      return { status: 'fast-forward', branch: record.branch, commit: devCommit, previous: tip, devCommit, record: updated }
    }
    const merged = await git(exec, repoPath, ['merge-tree', '--write-tree', tip, devCommit])
    if (!merged.ok && merged.code !== 1) {
      throw new WorktreePreparationError('ITERATION_SYNC_FAILED', `无法计算 ${record.branch} 与开发分支的合并结果${merged.code === null ? '' : `（git 退出码 ${merged.code}）`}；集成分支未改变。`)
    }
    if (!merged.ok) {
      const output = redact(`${merged.stdout}${merged.stderr}`).trim().slice(0, 4000)
      const updated = store.update(record.id, next => {
        next.lastSync = { status: 'conflict', previous: tip, devCommit, at: now, output }
      })
      return { status: 'conflict', branch: record.branch, commit: tip, devCommit, output, record: updated }
    }
    const tree = merged.stdout.trim().split('\n')[0]
    const message = `merge: sync ${devBranch.name} into iteration ${record.branch}`
    const commitResult = await git(exec, repoPath, ['commit-tree', tree, '-p', tip, '-p', devCommit, '-m', message])
    if (!commitResult.ok) throw new WorktreePreparationError('ITERATION_SYNC_COMMIT_FAILED', `无法写入同步合并提交${commitResult.code === null ? '' : `（git 退出码 ${commitResult.code}）`}。`)
    const mergeCommit = commitResult.stdout.trim()
    const moved = await git(exec, repoPath, ['update-ref', `refs/heads/${record.branch}`, mergeCommit, tip])
    if (!moved.ok) throw new WorktreePreparationError('ITERATION_SYNC_RACE', `迭代分支 ${record.branch} 在同步期间被其他进程移动；请重试。`)
    const updated = store.update(record.id, next => {
      next.integrationCommit = mergeCommit
      next.lastSyncedAt = now
      next.lastSync = { status: 'merged', previous: tip, devCommit, at: now }
    })
   return { status: 'merged', branch: record.branch, commit: mergeCommit, previous: tip, devCommit, record: updated }
 })
}

async function verifyWorktree({ exec, repoPath, worktreePath, branch }) {
  const realWorktree = canonical(worktreePath)
  const top = await gitOrThrow(exec, worktreePath, ['rev-parse', '--show-toplevel'], 'WORKTREE_INVALID', '工作树目录不是有效 Git 工作树')
  if (canonical(top) !== realWorktree) {
    throw new WorktreePreparationError('WORKTREE_INVALID', `工作树目录与 Git 根不一致：${realWorktree} != ${canonical(top)}`)
  }
  const common = await gitOrThrow(exec, worktreePath, ['rev-parse', '--git-common-dir'], 'WORKTREE_INVALID', '无法读取工作树公共 Git 目录')
  const repoCommon = await gitOrThrow(exec, repoPath, ['rev-parse', '--git-common-dir'], 'WORKTREE_INVALID', '无法读取目标仓库公共 Git 目录')
  if (canonical(path.resolve(worktreePath, common)) !== canonical(path.resolve(repoPath, repoCommon))) {
    throw new WorktreePreparationError('WORKTREE_OWNERSHIP_MISMATCH', '工作树不属于目标仓库，拒绝覆盖或续接。')
  }
  const current = await gitOrThrow(exec, worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 'WORKTREE_BRANCH_MISMATCH', '工作树不在工单分支上')
  if (current !== branch) {
    throw new WorktreePreparationError('WORKTREE_BRANCH_MISMATCH', `工作树当前分支 ${current} 与登记的 ${branch} 不一致。`)
  }
  return canonical(worktreePath)
}

function readDotGitAdmin(dotGitFile, worktreePath) {
  const stat = lstatOrNull(dotGitFile)
  if (stat === null || !stat.isFile()) {
    throw new WorktreePreparationError('WORKTREE_INVALID', `工作树的 .git 不存在或不是普通文件：${dotGitFile}`)
  }
  const raw = readTextIfExists(dotGitFile)
  const match = raw === null ? null : /^gitdir:[ \t]*(.+?)\r?\n?$/.exec(raw)
  if (!match) throw new WorktreePreparationError('WORKTREE_GIT_POINTER_INVALID', `工作树的 .git 指针格式无效：${worktreePath}`)
  const target = match[1]
  const resolved = path.resolve(worktreePath, target)
  return { raw, resolved }
}

/**
 * Verify and, only when the sole defect is a stale admin->worktree gitdir link,
 * replace it directly. Git worktree repair also visits other worktrees even
 * when passed a specific path.
 */
async function verifyOrRepairGitDirLink({ exec, repoPath, repoIdentity, record, worktreePath, branch }) {
  if (!lstatOrNull(worktreePath)?.isDirectory()) {
    throw recoveryFailure('WORKTREE_INVALID', '登记路径必须仍是原工作树目录，拒绝跟随符号链接。', record)
  }
  const dotGitFile = path.join(worktreePath, '.git')
  const pointer = readDotGitAdmin(dotGitFile, worktreePath)
  let adminDir
  try {
    adminDir = path.join(canonical(path.dirname(pointer.resolved)), path.basename(pointer.resolved))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    throw recoveryFailure('WORKTREE_ADMIN_MISSING', `工作树 .git 指向的管理目录父路径不存在：${pointer.resolved}`, record)
  }
  if (record.repoIdentity !== repoIdentity || path.dirname(adminDir) !== path.join(repoIdentity, 'worktrees')) {
    throw new WorktreePreparationError('WORKTREE_OWNERSHIP_MISMATCH', `工作树 .git 指向的管理目录不在目标仓库内：${adminDir}（预期 ${repoIdentity}/worktrees/...）`)
  }
  const adminStat = lstatOrNull(adminDir)
  if (adminStat === null || !adminStat.isDirectory()) {
    throw new WorktreePreparationError('WORKTREE_ADMIN_MISSING', `工作树指向的 Git 管理目录不存在：${adminDir}`)
  }
  const backlink = path.join(adminDir, 'gitdir')
  const backStat = lstatOrNull(backlink)
  if (backStat === null || !backStat.isFile()) {
    throw new WorktreePreparationError('WORKTREE_GITDIR_INVALID', `Git 管理目录的 gitdir 不是普通文件：${backlink}`)
  }
  const backlinkBefore = readTextIfExists(backlink)
  const rawBack = (backlinkBefore ?? '').trim()
  if (!rawBack) throw new WorktreePreparationError('WORKTREE_GITDIR_INVALID', `Git 管理目录的 gitdir 为空：${backlink}`)
  const oldDotGit = path.resolve(adminDir, rawBack)
  if (oldDotGit === dotGitFile) return

  const headPath = path.join(adminDir, 'HEAD')
  const headRaw = readTextIfExists(headPath)?.trim()
  if (!lstatOrNull(headPath)?.isFile() || headRaw !== `ref: refs/heads/${branch}`) {
    throw new WorktreePreparationError('WORKTREE_BRANCH_MISMATCH', `管理目录 HEAD（${headRaw ?? '缺失'}）不是工单分支 refs/heads/${branch}，拒绝修复链接。`)
  }
  const tip = await gitOrThrow(exec, repoPath, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], 'WORKTREE_BRANCH_MISMATCH', '无法解析工单分支')
  const ancestry = await git(exec, repoPath, ['merge-base', '--is-ancestor', record.baseCommit, tip])
  if (!ancestry.ok) {
    throw new WorktreePreparationError('WORKTREE_BASE_MISMATCH', `登记起点 ${record.baseCommit} 已不是工单分支 ${branch}（${tip}）的祖先，拒绝修复链接。`)
  }
  const oldDir = path.dirname(oldDotGit)
  const dotWorktreeRoot = path.join(repoPath, '.worktree') + path.sep
  if (oldDir === repoPath || oldDotGit === repoIdentity || oldDotGit.startsWith(repoIdentity + path.sep)
    || (lstatOrNull(oldDotGit) !== null && !oldDir.startsWith(dotWorktreeRoot))) {
    throw new WorktreePreparationError('REPAIR_OLD_TARGET_UNSAFE', `旧反向链接指向主检出、Git 内部或不安全的现存目录：${oldDir}；拒绝覆盖。`)
  }
  if (lstatOrNull(oldDotGit) !== null) {
    throw new WorktreePreparationError('REPAIR_OLD_TARGET_EXISTS', `旧反向链接仍指向已存在的 .git：${oldDotGit}；归属或占用未排除，拒绝修复。`)
  }

  if (path.basename(oldDotGit) !== '.git' || /[\r\n\0]/.test(rawBack)) {
    throw recoveryFailure('WORKTREE_GITDIR_INVALID', '旧反向链接不是有效的工作树 .git 路径。', record)
  }
  await verifyWorktree({ exec, repoPath, worktreePath, branch })
  const index = path.join(adminDir, 'index')
  if (!lstatOrNull(index)?.isFile()) throw recoveryFailure('WORKTREE_INDEX_UNREADABLE', '工作树没有可核实的暂存索引。', record)
  const indexCheck = await git(exec, worktreePath, ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--'])
  if (!indexCheck.ok && indexCheck.code !== 1) {
    throw recoveryFailure('WORKTREE_INDEX_UNREADABLE', 'Git 无法读取工作树暂存索引。', record)
  }

  const lockPath = backlink + '.lock'
  let lock
  try {
    lock = fs.openSync(lockPath, 'wx', backStat.mode & 0o777)
  } catch (error) {
    const code = error.code === 'EEXIST' ? 'WORKTREE_METADATA_LOCKED' : 'WORKTREE_REPAIR_FAILED'
    throw new WorktreePreparationError(code, `无法取得反向链接写锁：${lockPath}`, { record, cause: error })
  }
  let committed = false
  try {
    const inProgress = ['locked', ...RECOVERY_IN_PROGRESS].filter(name => lstatOrNull(path.join(adminDir, name)) !== null)
    if (inProgress.length > 0 || lstatOrNull(path.join(repoIdentity, 'index.lock')) !== null) {
      throw recoveryFailure('WORKTREE_METADATA_LOCKED', `Git 存在锁或未完成的操作（${inProgress.join(', ') || 'index.lock'}）。`, record)
    }
    if (!lstatOrNull(backlink)?.isFile() || readTextIfExists(backlink) !== backlinkBefore
      || !lstatOrNull(dotGitFile)?.isFile() || readTextIfExists(dotGitFile) !== pointer.raw
      || readTextIfExists(headPath)?.trim() !== headRaw || lstatOrNull(oldDotGit) !== null) {
      throw recoveryFailure('WORKTREE_METADATA_CHANGED', '核对后工作树链接或分支发生变化，已保留现场。', record)
    }
    const fixed = path.isAbsolute(rawBack) ? dotGitFile : path.relative(adminDir, dotGitFile)
    fs.writeFileSync(lock, fixed + '\n')
    fs.fsyncSync(lock)
    fs.renameSync(lockPath, backlink)
    committed = true
  } finally {
    fs.closeSync(lock)
    if (!committed) fs.rmSync(lockPath, { force: true })
  }
  if (path.resolve(adminDir, (readTextIfExists(backlink) ?? '').trim()) !== dotGitFile) {
    throw recoveryFailure('WORKTREE_REPAIR_FAILED', '写入后管理目录的反向链接与登记路径不一致。', record)
  }
}

async function ensureWorktree({ exec, record, repoPath, repoIdentity, baseCommit, allowRecovery = false }) {
  const worktreePath = record.path
  const branch = record.branch
  const exists = fs.existsSync(worktreePath)
  if (exists) {
    await verifyWorktree({ exec, repoPath, worktreePath, branch })
    return { created: false }
  }
  if (record.creation?.completed) {
    return recoverRegisteredWorktree({ exec, record, repoPath, repoIdentity, allowRecovery })
  }
  const branchState = await inspectBranch(exec, repoPath, branch)
  if (branchState.checkedOutAt && path.resolve(branchState.checkedOutAt) !== path.resolve(worktreePath)) {
    throw new WorktreePreparationError('BRANCH_CHECKED_OUT_ELSEWHERE', `工单分支 ${branch} 已在其他工作树检出：${branchState.checkedOutAt}`)
  }
  if (branchState.exists && branchState.commit !== baseCommit) {
    throw new WorktreePreparationError('BRANCH_TIP_MISMATCH', `既有分支 ${branch} 的提交 ${branchState.commit} 与登记起点 ${baseCommit} 不一致。`)
  }
  if (branchState.exists) {
    const attached = await git(exec, repoPath, ['worktree', 'add', worktreePath, branch])
    if (!attached.ok) throw new WorktreePreparationError('WORKTREE_CREATE_FAILED', `无法为既有分支 ${branch} 建立工作树${attached.code === null ? '' : `（git 退出码 ${attached.code}）`}。`)
  } else {
    const added = await git(exec, repoPath, ['worktree', 'add', '--no-track', '-b', branch, worktreePath, baseCommit])
    if (!added.ok) throw new WorktreePreparationError('WORKTREE_CREATE_FAILED', `无法创建工单工作树${added.code === null ? '' : `（git 退出码 ${added.code}）`}。`)
  }
  await verifyWorktree({ exec, repoPath, worktreePath, branch })
  const head = await gitOrThrow(exec, worktreePath, ['rev-parse', 'HEAD'], 'WORKTREE_INVALID', '无法读取工作树 HEAD')
  if (head !== baseCommit) {
    throw new WorktreePreparationError('WORKTREE_BASE_MISMATCH', `工作树实际起点 ${head} 与登记起点 ${baseCommit} 不一致。`)
  }
  return { created: true }
}

/** Only an explicitly selected initialization command runs; files checked out from the remote are never auto-executed. */
function resolvePostCreate(postCreate) {
  if (postCreate === undefined || postCreate === null) return null
  if (typeof postCreate !== 'string' || !postCreate.trim()) {
    throw new WorktreePreparationError('POST_CREATE_INVALID', 'post-create 命令为空或不是字符串。')
  }
  return postCreate.trim()
}

async function runPostCreate({ exec, command, worktreePath, env, timeoutMs, record }) {
  const hookEnv = {
    ...Object.fromEntries(HOOK_ENV_ALLOWLIST.filter(key => typeof env?.[key] === 'string').map(key => [key, env[key]])),
    HIVE_SPACE_ID: record.spaceId,
    HIVE_ISSUE: `${record.owner}/${record.repo}#${record.number}`,
    HIVE_WORKTREE: worktreePath,
    HIVE_BRANCH: record.branch,
    HIVE_BASE_COMMIT: record.baseCommit,
  }
  try {
    const result = await exec('/bin/sh', ['-c', command], { cwd: worktreePath, env: hookEnv, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })
    const output = redactHookOutput(`${String(result?.stdout ?? '')}${String(result?.stderr ?? '')}`)
    return { exitCode: result?.code ?? 0, output: output.slice(0, MAX_HOOK_OUTPUT), finishedAt: new Date().toISOString() }
  } catch (error) {
    const output = redactHookOutput(`${String(error?.stdout ?? '')}${String(error?.stderr ?? '')}${error?.message ?? ''}`)
    return {
      exitCode: typeof error?.code === 'number' ? error.code : 1,
      output: output.slice(0, MAX_HOOK_OUTPUT),
      finishedAt: new Date().toISOString(),
    }
  }
}

function recordFailure(store, record, phase, error) {
  return store.update(record.id, next => {
    next.status = 'failed'
    next.lastError = {
      phase,
      code: error.code ?? 'ERROR',
      message: redactHookOutput(error.message).slice(0, 1000),
      at: new Date().toISOString(),
    }
    if (phase === 'initialization') {
      next.initialization.status = 'failed'
      next.initialization.lastExitCode = error.exitCode ?? null
      next.initialization.lastOutput = error.output ?? null
      next.initialization.finishedAt = new Date().toISOString()
    }
  })
}

async function prepareRegistered({
  exec, store, record, repoPath, repoIdentity, space, intake, slot, postCreate, initTimeoutMs, env, allowRecovery = false, shared = null,
}) {
  assertSlot({ slot, intake, space })
  if (shared?.mode === 'serial' && record.deliveryIsolation === 'independent') {
    throw new WorktreePreparationError('SHARED_WORKTREE_INDEPENDENT_DELIVERY', `工单 ${record.repoKey}#${record.number} 属于独立交付，不能转为共享工作树。`, { record })
  }
  if (shared && shared.mode !== 'serial' && record.sharedDelivery) {
    throw new WorktreePreparationError('SHARED_WORKTREE_MODE_MISMATCH', `工单 ${record.repoKey}#${record.number} 已登记在串行共享工作树中，不能按 ${shared.mode} 模式续接。`, { record })
  }
  const expectedRoot = path.join(repoPath, '.worktree')
  if (path.resolve(record.path) !== path.join(expectedRoot, `issue-${primaryNumberOf(record)}`)) {
    throw new WorktreePreparationError('REGISTERED_PATH_OUTSIDE', `登记的工单工作树不在目标仓库 .worktree 目录内：${record.path}`, { record })
  }
  if (fs.existsSync(expectedRoot)) assertLayoutInside(repoPath, expectedRoot)
  else if (record.creation?.completed !== true || path.resolve(expectedRoot) !== path.join(path.resolve(repoPath), '.worktree')) {
    throw new WorktreePreparationError('REGISTERED_SCENE_MISSING', `目标仓库的 .worktree 目录已不存在：${expectedRoot}`, { record })
  }
  if (!await worktreeIgnored(exec, repoPath, record.path)) {
    throw new WorktreePreparationError('WORKTREE_NOT_IGNORED', '已登记的工作树不再受忽略规则覆盖，请核对主检出。')
  }
  const before = await snapshotMainCheckout(exec, repoPath)

  if (fs.existsSync(record.path)) {
    await verifyOrRepairGitDirLink({ exec, repoPath, repoIdentity, record, worktreePath: record.path, branch: record.branch })
    await verifyWorktree({ exec, repoPath, worktreePath: record.path, branch: record.branch })
    const ancestry = await git(exec, record.path, ['merge-base', '--is-ancestor', record.baseCommit, 'HEAD'])
    if (!ancestry.ok) {
      throw new WorktreePreparationError('WORKTREE_BASE_MISMATCH', `登记的起点 ${record.baseCommit} 已不是工作树 HEAD 的祖先，拒绝续接。`, { record })
    }
  } else {
    const outcome = await ensureWorktree({ exec, record, repoPath, repoIdentity, baseCommit: record.baseCommit, allowRecovery })
    if (outcome.created) {
      store.update(record.id, next => {
        next.creation = { ...next.creation, completed: true, completedAt: new Date().toISOString() }
      })
    }
  }
  const afterCreate = await snapshotMainCheckout(exec, repoPath)
  assertMainCheckoutUnchanged(before, afterCreate, '工作树准备')

  let current = store.getById(record.id)
  if (current.sharedDelivery) {
    const issueKey = issueKeyOf(intake.repoKey, intake.number)
    const writer = store.getWriter(current.id)
    if (writer && writer.issueKey !== issueKey) {
      throw new WorktreePreparationError('SHARED_WORKTREE_WRITER_CONFLICT', `共享工作树当前由 ${writer.issueKey} 持有写入锁，拒绝 ${issueKey} 并发写入。`, { record: current })
    }
    const currentHead = await gitOrThrow(exec, current.path, ['rev-parse', 'HEAD'], 'WORKTREE_INVALID', '无法读取共享工作树 HEAD')
    if (!writer) {
      await assertSharedWorktreeClean({ exec, worktreePath: current.path, record: current })
    }
    acquireSharedWriterOrThrow(store, current, { issueKey, slotId: slot.slotId, baseCommit: currentHead })
    current = store.getById(current.id)
  }
  const initState = current.initialization?.status
  if (initState === 'done' || initState === 'skipped') {
    return { prepared: true, created: false, shared: Boolean(current.sharedDelivery), initializationRan: false, record: current }
  }

  const command = resolvePostCreate(postCreate)
  if (!command) {
    current = store.update(current.id, next => {
      next.initialization = { ...next.initialization, status: 'skipped', hook: null, finishedAt: new Date().toISOString() }
      next.status = 'ready'
      next.lastError = null
    })
    return { prepared: true, created: false, initializationRan: false, record: current }
  }

  const attempt = (current.initialization?.attempts ?? 0) + 1
  store.update(current.id, next => {
    next.initialization = { ...next.initialization, status: 'running', hook: redactHookOutput(command), attempts: attempt, startedAt: new Date().toISOString() }
  })
  const result = await runPostCreate({ exec, command, worktreePath: current.path, env, timeoutMs: initTimeoutMs, record: current })
  const afterInit = await snapshotMainCheckout(exec, repoPath)
  try {
    assertMainCheckoutUnchanged(before, afterInit, '项目初始化')
  } catch (error) {
    recordFailure(store, current, 'initialization', error)
    throw error
  }
  if (result.exitCode !== 0) {
    const failure = new WorktreePreparationError('INITIALIZATION_FAILED', `项目初始化失败（退出码 ${result.exitCode}）；已保留工作树与登记，未启动执行。`, {})
    failure.exitCode = result.exitCode
    failure.output = result.output
    const updated = recordFailure(store, current, 'initialization', failure)
    failure.record = updated
    throw failure
  }
  current = store.update(current.id, next => {
    next.initialization = {
      ...next.initialization,
      status: 'done',
      lastExitCode: 0,
      lastOutput: result.output,
      finishedAt: result.finishedAt,
    }
    next.status = 'ready'
    next.lastError = null
  })
  return { prepared: true, created: false, initializationRan: true, record: current }
}

/**
 * Prepare exactly one in-repo issue worktree after a real slot lease and a recorded
 * start intent exist. Only the missing ignore rule may be committed. Never switches or
 * cleans the user's main checkout, and preserves a failed scene for an idempotent
 * resume that does not recreate the worktree or repeat a completed initialization.
 */
export async function prepareIssueWorktree(options) {
  const { space, intake, slot, intakeStore = null } = options
  const repo = resolveIssueRepo(space, intake)
  assertStartState({ space, intake, repo, intakeStore })
  assertSlot({ slot, intake, space })
  const shared = parseSharedDelivery(options.sharedDelivery)
  if (shared && (options.noWorktree === true || isNoWorktreeMode(intake))) {
    throw new WorktreePreparationError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', 'noWorktree 模式与共享工作树互斥，不能同时启用。')
  }
  if (iterationContextRequired(intake) && !options.iterationStore) {
    throw new WorktreePreparationError('ITERATION_STORE_REQUIRED', '该工单属于已接管主单的迭代计划，缺少迭代集成分支登记存储；拒绝直接取正式开发分支，未创建工作树。')
  }
  const run = () => withPreparationLock(`${intake.repoKey}#${intake.number}`, () => {
    // Re-check inside the preparation lock before any Git mutation: a revocation
    // that landed while this call waited must not create or resume a worktree.
    assertStartState({ space, intake, repo, intakeStore })
    return prepareIssueWorktreeLocked({ ...options, shared })
  })
  const existing = options.store?.getByIssue?.(intake.repoKey, intake.number) ?? null
  if (existing?.sharedDelivery?.key) {
    return withSharedLock(sharedLockKey(space, intake, existing.sharedDelivery), run)
  }
  if (shared?.mode === 'serial') {
    const targetRecord = shared.fromIssue !== null ? options.store?.getByIssue?.(intake.repoKey, shared.fromIssue) : null
    return withSharedLock(sharedLockKey(space, intake, shared, targetRecord), run)
  }
  return run()
}

async function prepareIssueWorktreeLocked({
  space,
  intake,
  slot,
  store,
  exec = execFileAsync,
  env = process.env,
  postCreate,
  startPoint,
  initTimeoutMs = 600_000,
  allowRecovery = false,
  iterationStore,
  intakeStore = null,
  assertRegistrationCurrent = () => {},
  shared = null,
}) {
  const issueRepo = resolveIssueRepo(space, intake)
  const repoPath = canonical(issueRepo.workspacePath)
  const top = await gitOrThrow(exec, repoPath, ['rev-parse', '--show-toplevel'], 'WORKSPACE_NOT_ROOT', '工作区不是 Git 仓库根目录')
  if (canonical(top) !== repoPath) {
    throw new WorktreePreparationError('WORKSPACE_NOT_ROOT', `工作区必须是 Git 仓库根目录：${repoPath}`)
  }
  const repoIdentity = await repositoryIdentity(exec, repoPath)

  const existing = store.getByIssue(intake.repoKey, intake.number)
  if (existing) {
    assertRegistrationCurrent()
    if (existing.spaceId !== space.id) {
      throw new WorktreePreparationError('REGISTERED_OWNERSHIP_CONFLICT', `工单 ${intake.repoKey}#${intake.number} 已登记给空间 ${existing.spaceId}，拒绝覆盖。`, { record: existing })
    }
    return prepareRegistered({ exec, store, record: existing, repoPath, repoIdentity, space, intake, slot, postCreate, initTimeoutMs, env, allowRecovery, shared })
  }

  if (shared?.mode === 'serial') {
    const target = resolveSharedTarget(store, space, intake, repoIdentity, shared)
    if (target) {
      const currentIssueKey = issueKeyOf(intake.repoKey, intake.number)
      if (target.spaceId !== space.id || target.repoIdentity !== repoIdentity || target.repoKey !== intake.repoKey) {
        throw new WorktreePreparationError('SHARED_WORKTREE_OWNERSHIP_MISMATCH', `共享目标工作树不属于当前空间/仓库：${target.repoKey}#${target.number}`, { record: target })
      }
      if (target.deliveryIsolation === 'independent') {
        throw new WorktreePreparationError('SHARED_WORKTREE_INDEPENDENT_DELIVERY', `工单 ${target.repoKey}#${target.number} 标记为独立交付，须使用隔离工作树。`, { record: target })
      }
      if (target.sharedDelivery && shared.key && target.sharedDelivery.key !== shared.key) {
        throw new WorktreePreparationError('SHARED_WORKTREE_DELIVERY_MISMATCH', `工单 ${target.repoKey}#${target.number} 属于交付 ${target.sharedDelivery.key}，与请求的 ${shared.key} 不一致，拒绝共用。`, { record: target })
      }
      if (target.status !== 'ready' || target.creation?.completed !== true) {
        throw new WorktreePreparationError('SHARED_WORKTREE_NOT_READY', `共享目标工作树尚未就绪（状态 ${target.status}），拒绝共用。`, { record: target })
      }
      const iteration = iterationStore
        ? await ensureIterationBranch({ space, intake, store: iterationStore, exec, env, repo: issueRepo, startPoint })
        : null
      const requestedBaseRef = iteration ? `refs/heads/${iteration.branch}` : null
      if (requestedBaseRef && requestedBaseRef !== target.baseRef) {
        throw new WorktreePreparationError('SHARED_WORKTREE_BASE_MISMATCH', `请求集成分支 ${requestedBaseRef} 与共享工作树基线 ${target.baseRef} 不一致，须隔离。`, { record: target })
      }
      if (startPoint) {
        const resolved = await git(exec, repoPath, ['rev-parse', '--verify', `${startPoint}^{commit}`])
        if (!resolved.ok) throw new WorktreePreparationError('START_POINT_INVALID', `指定起点不存在或不是提交：${startPoint}`)
        if (resolved.stdout.trim() !== target.baseCommit) {
          throw new WorktreePreparationError('SHARED_WORKTREE_BASE_MISMATCH', `请求起点 ${resolved.stdout.trim()} 与共享工作树基线 ${target.baseCommit} 不一致，须隔离。`, { record: target })
        }
      }
      const writer = store.getWriter(target.id)
      if (writer && writer.issueKey !== currentIssueKey) {
        throw new WorktreePreparationError('SHARED_WORKTREE_WRITER_CONFLICT', `共享工作树当前由 ${writer.issueKey} 持有写入锁，拒绝 ${currentIssueKey} 并发写入。`, { record: target })
      }
      if (!fs.existsSync(target.path)) {
        throw new WorktreePreparationError('WORKTREE_SCENE_MISSING', `共享目标工作树目录已不存在：${target.path}`, { record: target })
      }
      await verifyWorktree({ exec, repoPath, worktreePath: target.path, branch: target.branch })
      const ancestry = await git(exec, target.path, ['merge-base', '--is-ancestor', target.baseCommit, 'HEAD'])
      if (!ancestry.ok) {
        throw new WorktreePreparationError('WORKTREE_BASE_MISMATCH', `登记基线 ${target.baseCommit} 已不是共享工作树 HEAD 的祖先，拒绝共用。`, { record: target })
      }
      await assertSharedWorktreeClean({ exec, worktreePath: target.path, record: target })
      const currentHead = await gitOrThrow(exec, target.path, ['rev-parse', 'HEAD'], 'WORKTREE_INVALID', '无法读取共享工作树 HEAD')
      const effectiveKey = target.sharedDelivery?.key ?? shared.key
      const primaryIssueKey = target.sharedDelivery?.primaryIssueKey ?? issueKeyOf(target.repoKey, target.number)
      const sharedMeta = { key: effectiveKey, primaryIssueKey, baseCommit: target.baseCommit, mode: 'serial' }
      assertRegistrationCurrent()
      if (!target.sharedDelivery) {
        store.update(target.id, next => {
          next.sharedDelivery = sharedMeta
          next.issueBaseCommit ??= target.baseCommit
        })
      }
      const now = new Date().toISOString()
      const { record } = store.register({
        spaceId: space.id,
        spaceName: space.name,
        repoKey: intake.repoKey,
        host: intake.host,
        owner: intake.owner,
        repo: intake.repo,
        number: intake.number,
        repoIdentity,
        path: target.path,
        branch: target.branch,
        baseRef: target.baseRef,
        baseCommit: target.baseCommit,
        baseSource: target.baseSource,
        baseRemote: target.baseRemote,
        baseBranch: target.baseBranch,
        issueBaseCommit: currentHead,
        sharedDelivery: sharedMeta,
        creation: { completed: true, sharedFrom: target.id, completedAt: now },
        initialization: { status: 'skipped', attempts: 0, hook: null, lastExitCode: null, lastOutput: null, finishedAt: now },
        status: 'ready',
        slotId: slot.slotId,
      })
      acquireSharedWriterOrThrow(store, record, { issueKey: currentIssueKey, slotId: slot.slotId, baseCommit: currentHead })
      return { prepared: true, created: false, shared: true, initializationRan: false, record: store.getById(record.id) }
    }
    if (!shared.key) {
      throw new WorktreePreparationError('SHARED_DELIVERY_INVALID', '首次创建共享工作树必须指定 sharedDelivery.key。')
    }
  }

  const { worktreeRoot, worktreePath } = worktreeLayout(repoPath, intake.number)
  if (fs.existsSync(worktreePath)) {
    throw new WorktreePreparationError('WORKTREE_PATH_EXISTS', `目标工作树目录已存在但未登记：${worktreePath}；请人工核对归属，不覆盖。`)
  }
  const branch = issueBranchName(intake.number, intake.title)
  const branchState = await inspectBranch(exec, repoPath, branch)
  if (branchState.exists || branchState.checkedOutAt) {
    throw new WorktreePreparationError('BRANCH_EXISTS_UNREGISTERED', `工单分支 ${branch} 已存在但未登记；请人工核对归属，不复用覆盖。`)
  }

  if (issueRepo.devBranch?.source === 'remote') {
    await assertBoundRemote({ exec, repoPath, devBranch: issueRepo.devBranch, repoBinding: issueRepo })
  }
  assertWorktreeRoot(repoPath, worktreeRoot)
  await ensureWorktreeIgnored(exec, repoPath, worktreePath, () => {
    assertRegistrationCurrent()
    assertStartState({ space, intake, repo: issueRepo, intakeStore })
    assertSlot({ slot, intake, space })
  })
  try {
    fs.mkdirSync(worktreeRoot, { recursive: true })
  } catch (error) {
    throw new WorktreePreparationError('WORKTREE_DIR_UNAVAILABLE', `无法创建 .worktree 目录：${error.message}`)
  }
  assertLayoutInside(repoPath, worktreeRoot)

  const iteration = iterationStore
    ? await ensureIterationBranch({ space, intake, store: iterationStore, exec, env, repo: issueRepo, startPoint })
    : null
  const base = iteration
    ? { source: 'iteration', remote: null, branch: iteration.branch, ref: `refs/heads/${iteration.branch}`, commit: iteration.commit }
    : await resolveStartPoint({ exec, repoPath, repoIdentity, devBranch: issueRepo.devBranch, repoBinding: issueRepo, startPoint, env })
  const before = await snapshotMainCheckout(exec, repoPath)

  assertRegistrationCurrent()
  const issueKey = issueKeyOf(intake.repoKey, intake.number)
  const isPrimaryShared = shared?.mode === 'serial'
  const isolatedMode = shared && (shared.mode === 'parallel' || shared.mode === 'independent') ? shared.mode : null
  const { record, created } = store.register({
    spaceId: space.id,
    spaceName: space.name,
    repoKey: intake.repoKey,
    host: intake.host,
    owner: intake.owner,
    repo: intake.repo,
    number: intake.number,
    repoIdentity,
    path: worktreePath,
    branch,
    baseRef: base.ref,
    baseCommit: base.commit,
    baseSource: base.source,
    baseRemote: base.remote,
    baseBranch: base.branch,
    ...(isPrimaryShared ? {
      sharedDelivery: { key: shared.key, primaryIssueKey: issueKey, baseCommit: base.commit, mode: 'serial' },
      issueBaseCommit: base.commit,
    } : {}),
    ...(isolatedMode ? { deliveryIsolation: isolatedMode } : {}),
    slotId: slot.slotId,
  })
  if (!created) {
    return prepareRegistered({ exec, store, record, repoPath, repoIdentity, space, intake, slot, postCreate, initTimeoutMs, env, allowRecovery, shared })
  }

  try {
    await ensureWorktree({ exec, record, repoPath, baseCommit: base.commit })
    store.update(record.id, next => {
      next.creation = { ...next.creation, completed: true, completedAt: new Date().toISOString() }
    })
    const afterCreate = await snapshotMainCheckout(exec, repoPath)
    assertMainCheckoutUnchanged(before, afterCreate, '工作树创建')
  } catch (error) {
    const updated = recordFailure(store, record, 'creation', error)
    error.record = updated
    throw error
  }

  const current = store.getById(record.id)
  const result = await prepareRegistered({ exec, store, record: current, repoPath, repoIdentity, space, intake, slot, postCreate, initTimeoutMs, env, allowRecovery, shared })
  return { ...result, created: true, ...(isolatedMode ? { isolated: true, isolationReason: isolatedMode } : {}) }
}

/**
 * Release the durable single-writer lock held by one issue on a shared delivery
 * worktree. Refuses if uncommitted changes or an in-progress Git operation remain
 * so another issue can never inherit a dirty checkout. Never deletes files or branches.
 */
export async function releaseIssueWorktreeWriter({
  space,
  intake,
  store,
  executionStore = null,
  exec = execFileAsync,
  reason = 'released',
}) {
  if (!space?.id || !intake?.repoKey || !Number.isSafeInteger(intake?.number)) {
    throw new WorktreePreparationError('INVALID_RELEASE_TARGET', '释放共享写入锁需要有效的空间与工单标识。')
  }
  if (!store || typeof store.getByIssue !== 'function') {
    throw new WorktreePreparationError('WORKTREE_STORE_REQUIRED', '缺少工作树登记存储。')
  }
  const record = store.getByIssue(intake.repoKey, intake.number)
  if (!record) return { released: false, reason: 'not-registered' }
  if (record.spaceId !== space.id) {
    throw new WorktreePreparationError('REGISTERED_OWNERSHIP_CONFLICT', `工单 ${intake.repoKey}#${intake.number} 已登记给空间 ${record.spaceId}，拒绝释放。`, { record })
  }
  const run = async () => {
    const issueKey = issueKeyOf(intake.repoKey, intake.number)
    const writer = store.getWriter(record.id)
    if (!writer) return { released: false, reason: 'not-held' }
    if (writer.issueKey !== issueKey) {
      return { released: false, reason: 'not-writer', holder: writer.issueKey }
    }
    if (executionStore && typeof executionStore.getByIssue === 'function') {
      const execution = executionStore.getByIssue(intake.repoKey, intake.number)
      if (execution) {
        const held = execution.seats?.at(-1)?.status === 'held'
        const inFlight = (execution.deliveries ?? []).filter(item =>
          item.status === 'requested'
          || item.status === 'unknown'
          || (item.status === 'accepted' && !item.endKind && (item.endSeq === null || item.endSeq === undefined)))
        if (held || inFlight.length > 0) {
          throw new WorktreePreparationError('SHARED_WORKTREE_DELIVERY_IN_FLIGHT', `工单 ${issueKey} 仍有未结束投递或持有席位，拒绝释放共享写入锁。`, { record })
        }
      }
    }
    if (!fs.existsSync(record.path)) {
      throw new WorktreePreparationError('WORKTREE_SCENE_MISSING', `共享工作树目录已不存在，无法确认干净状态：${record.path}`, { record })
    }
    await assertSharedWorktreeClean({ exec, worktreePath: record.path, record })
    const outcome = store.releaseWriter(record.id, { issueKey, reason })
    return { ...outcome, worktreeId: record.id, path: record.path, branch: record.branch }
  }
  if (record.sharedDelivery?.key) {
    return withSharedLock(sharedLockKey(space, intake, record.sharedDelivery), run)
  }
  return run()
}
