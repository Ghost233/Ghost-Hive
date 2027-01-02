import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseRemoteUrl, sanitizeRemoteUrl } from './inspect.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { mainIssueIdentity } from './worktree.js'
import { assessBranchProtection, BranchProtectionError } from './branch-protection.js'
import { recordMergeConflict, resubmissionGate } from './merge-conflict.js'
import { reworkDeliveryGate } from './downstream-rework.js'
import { testCommandDigest } from './review.js'
import { runIsolatedReviewTest } from './review/isolated-rerun.js'
import { checkTicketDiffOverlap, findRelatedMergedTickets } from './owner/arrangement.js'
import { verifyHandoffBaseline } from './owner/arrangement-service.js'
import { findSameRepoActiveIssues, resolveMatchSets } from './owner/repo-issues.js'
import { planSyncWorkKey } from './work-record/plan.js'

const execFileAsync = promisify(execFile)
const mergeChains = new Map()
const COMMAND_DIGEST_REF_RE = /^sha256:([0-9a-f]{64})$/
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]+$/

function createPhysicalTempDir(prefix, code = 'TRIAL_FAILED') {
  let root = null
  try {
    const tmpRoot = fs.realpathSync(os.tmpdir())
    root = fs.mkdtempSync(path.join(tmpRoot, prefix))
    const realRoot = fs.realpathSync(root)
    const stat = fs.lstatSync(realRoot)
    if (realRoot !== root || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new IntegrationMergeError(code, '无法建立隔离的物理临时目录；拒绝复跑。')
    }
    return realRoot
  } catch (error) {
    if (root) {
      try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
    }
    if (error instanceof IntegrationMergeError) throw error
    throw new IntegrationMergeError(code, '无法建立隔离的物理临时目录；拒绝复跑。')
  }
}

function formatRerunFailure(error) {
  const code = error?.code
  if (typeof code === 'number' && Number.isInteger(code)) return `退出码 ${code}`
  if (typeof code === 'string' && SAFE_ERROR_CODE_RE.test(code)) return `错误码 ${code}`
  return '异常'
}

/** Resolve a digest-referenced test command only through the injected controlled resolver; never store or leak raw scripts. */
async function resolveVerificationCommand({ resolveTestCommand, review, test }) {
  const rawCommand = typeof test?.command === 'string' ? test.command : String(test?.command ?? '')
  const command = rawCommand.trim()
  if (command === '') throw new IntegrationMergeError('EVIDENCE_GAP', '审查测试证据缺少可复验的命令；证据不全不合。')
  if (!/^sha256:/i.test(command)) return { command, execCommand: rawCommand, isDigestRef: false }
  const match = COMMAND_DIGEST_REF_RE.exec(command)
  if (!match) {
    throw new IntegrationMergeError('EVIDENCE_GAP', '审查测试命令摘要标识格式无效（必须为 sha256:<64位小写十六进制>）；复验前拒绝合入。')
  }
  if (typeof resolveTestCommand !== 'function') {
    throw new IntegrationMergeError('EVIDENCE_GAP', `审查测试命令仅登记摘要标识 ${command}，缺少受控命令解析器（resolveTestCommand）；复验前拒绝合入。`)
  }
  let resolved
  try {
    resolved = await resolveTestCommand({ record: review, test })
  } catch {
    throw new IntegrationMergeError('EVIDENCE_GAP', `审查测试命令摘要标识 ${command} 解析失败；复验前拒绝合入。`)
  }
  if (typeof resolved !== 'string' || resolved.trim() === '') {
    throw new IntegrationMergeError('EVIDENCE_GAP', `审查测试命令摘要标识 ${command} 未返回有效命令；复验前拒绝合入。`)
  }
  if (testCommandDigest(resolved) !== match[1]) {
    throw new IntegrationMergeError('EVIDENCE_GAP', `审查测试命令摘要标识 ${command} 与解析返回命令摘要不一致；复验前拒绝合入。`)
  }
  return { command, execCommand: resolved, isDigestRef: true }
}

export class IntegrationMergeError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'IntegrationMergeError'
    this.code = code
    if (details && typeof details === 'object') this.details = details
  }
}

/** Serialize merges into one repository's one integration branch inside this host process; other repositories and other rounds stay parallel. */
async function withMergeLock(key, fn) {
  const previous = mergeChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  mergeChains.set(key, tail)
  tail.finally(() => {
    if (mergeChains.get(key) === tail) mergeChains.delete(key)
  })
  return run
}

async function git(exec, cwd, args) {
  try {
    const result = await exec('git', ['-C', cwd, ...args], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    return { ok: true, code: 0, stdout: String(result?.stdout ?? ''), stderr: String(result?.stderr ?? '') }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    }
  }
}

async function gitOrThrow(exec, cwd, args, code, message) {
  const result = await git(exec, cwd, args)
  if (!result.ok) {
    const exit = result.code === null ? '' : `（git 退出码 ${result.code}）`
    const detail = sanitizeRemoteUrl(result.stderr).trim().slice(0, 500)
    throw new IntegrationMergeError(code, `${message}${exit}${detail ? `：${detail}` : ''}`)
  }
  return result.stdout.trim()
}

function canonical(dir) {
  try { return fs.realpathSync(dir) } catch { return null }
}

function clip(text, limit = 1200) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/** Resolve the bound repository that owns an intake's repo identity inside one space (same rule as worktree preparation and PR delivery). */
export function resolveIssueRepo(space, intake) {
  const wanted = String(intake?.repoKey ?? '').toLowerCase()
  const match = allSpaceRepos(space).find(repo => repositoryKey(repo).toLowerCase() === wanted)
  if (!match) {
    throw new IntegrationMergeError('REPO_NOT_BOUND', `空间「${space?.name ?? space?.id}」未绑定工单仓库 ${intake?.repoKey}；不能执行受保护合并。`)
  }
  return match
}

function identityOf(binding) {
  const remote = binding?.remote
  if (!remote?.host || !remote?.owner || !remote?.repo) return null
  return {
    host: remote.host.toLowerCase(),
    owner: remote.owner.toLowerCase(),
    repo: remote.repo.toLowerCase(),
  }
}

function sameRepo(ref, identity) {
  return Boolean(ref && identity
    && String(ref.owner ?? '').toLowerCase() === identity.owner
    && String(ref.repo ?? '').toLowerCase() === identity.repo)
}

function urlMatchesIdentity(url, identity) {
  const actual = parseRemoteUrl(url)
  return Boolean(actual && identity
    && actual.host?.toLowerCase() === identity.host
    && actual.owner?.toLowerCase() === identity.owner
    && actual.repo?.toLowerCase() === identity.repo)
}

/** Parse url.<base>.insteadOf rewrites from the repository config (read side). */
async function readUrlRewrites({ exec, worktreePath }) {
  const result = await git(exec, worktreePath, ['config', '--get-regexp', '^url\\..*\\.insteadof$'])
  if (!result.ok) return []
  const rewrites = []
  for (const line of result.stdout.split('\n')) {
    const index = line.indexOf(' ')
    if (index <= 0) continue
    const key = line.slice(0, index).toLowerCase()
    const prefix = line.slice(index + 1).trim()
    if (!prefix) continue
    if (key.endsWith('.insteadof')) rewrites.push({ base: key.slice('url.'.length, -'.insteadof'.length), prefix })
  }
  return rewrites
}

function applyInsteadOf(url, rewrites) {
  let best = null
  for (const rewrite of rewrites) {
    if (!url.startsWith(rewrite.prefix)) continue
    if (best === null || rewrite.prefix.length > best.prefix.length) best = rewrite
  }
  return best ? best.base + url.slice(best.prefix.length) : url
}

/**
 * Read-side identity: the effective fetch addresses (remote.<name>.url with the longest
 * matching insteadOf rewrite applied) must all resolve to the bound repository. ls-remote,
 * clone and fetch all apply these rewrites, so checking the raw origin URL is not enough;
 * never guess from a mutable origin.
 */
export async function assertBoundReadUrl({ exec, worktreePath, repoBinding }) {
  const remoteName = repoBinding.remote?.name ?? 'origin'
  const raw = await gitOrThrow(exec, worktreePath, ['remote', 'get-url', '--all', remoteName], 'REMOTE_UNREADABLE', `无法读取远端 ${remoteName} 的读取地址`)
  const candidates = raw.split('\n').filter(Boolean)
  const rewrites = await readUrlRewrites({ exec, worktreePath })
  const effective = candidates.map(url => sanitizeRemoteUrl(applyInsteadOf(url, rewrites)))
  const identity = identityOf(repoBinding)
  const mismatch = effective.find(url => !urlMatchesIdentity(url, identity))
  if (effective.length === 0 || mismatch !== undefined) {
    throw new IntegrationMergeError('REMOTE_MISMATCH', `实际读取地址（含 insteadOf 改写后）${mismatch ?? '为空'} 与空间绑定的目标仓 ${identity?.host ?? '?'}/${identity?.owner ?? '?'}/${identity?.repo ?? '?'} 不一致；拒绝误连，不合并。`)
  }
  return effective[0]
}

// 分支保护评估复用共享单一实现 lib/branch-protection.js（#41 原私有副本已删除）。
// 错误码保持 #41 对外契约：PROTECTION_UNREADABLE / PROTECTION_REQUIRES_APPROVAL /
// PROTECTION_RULE_UNSUPPORTED（由 BranchProtectionError 映射回 IntegrationMergeError）。
function assessProtection(protection, { branch }) {
  try {
    return assessBranchProtection(protection, { branch })
  } catch (error) {
    if (error instanceof BranchProtectionError) throw new IntegrationMergeError(error.code, error.message)
    throw error
  }
}

/** Formal branches are never a legal merge target; only the registered iteration integration branch is. */
function formalBranchNames(repoBinding) {
  const names = new Set(['main', 'master'])
  const dev = String(repoBinding?.devBranch?.name ?? '').trim()
  if (dev) {
    names.add(dev)
    names.add(dev.replace(/^refs\/remotes\/[^/]+\//, ''))
    names.add(dev.replace(/^origin\//, ''))
  }
  return names
}

export function protectedMergeTargetGate({ iteration, repoBinding }) {
  if (!iteration || typeof iteration.branch !== 'string' || iteration.branch.trim() === '') {
    return { allowed: false, reason: '没有登记迭代集成分支，无法确定受保护合并目标。' }
  }
  if (formalBranchNames(repoBinding).has(iteration.branch)) {
    return { allowed: false, reason: `登记分支 ${iteration.branch} 是正式目标分支；受保护合并只进入本轮迭代集成分支，绝不自动合入正式分支。` }
  }
  if (iteration.status !== 'active') {
    return { allowed: false, reason: `迭代登记状态为 ${iteration.status}，集成分支不可用。` }
  }
  return { allowed: true, reason: '目标是已登记的本轮迭代集成分支。' }
}

// A verified remote write remains successful if local synchronization is unsafe.
// Never touch a checked-out branch, symbolic ref, or a tip moved by another writer.
async function advanceLocalIntegration({ exec, mergeAdapter, iterationStore, iteration, issueRepo, baseRequest, merge }) {
  if (!mergeAdapter.fetchIntegrationCommit) return null
  const ref = `refs/heads/${iteration.branch}`
  const cwd = issueRepo.workspacePath
  const inspect = async () => {
    const current = iterationStore.getById(iteration.id)
    if (!protectedMergeTargetGate({ iteration: current, repoBinding: issueRepo }).allowed || current.branch !== iteration.branch
      || current.integrationCommit !== merge.commit) return false
    const state = await git(exec, cwd, ['for-each-ref', '--format=%(refname):%(objectname):%(symref):%(worktreepath)', ref])
    return state.ok && state.stdout.trim() === `${ref}:${merge.baseTipBefore}::`
  }
  try {
    if (!await inspect()) return false
    const readUrl = await assertBoundReadUrl({ exec, worktreePath: cwd, repoBinding: issueRepo })
    if (readUrl !== baseRequest.readUrl) return false
    await mergeAdapter.fetchIntegrationCommit({ ...baseRequest, worktreePath: cwd, branch: iteration.branch })
    const parent = await git(exec, cwd, ['--no-replace-objects', 'rev-parse', '--verify', `${merge.commit}^1`])
    if (!parent.ok || parent.stdout.trim() !== merge.baseTipBefore || !await inspect()) return false
    return (await git(exec, cwd, ['update-ref', '--no-deref', ref, merge.commit, merge.baseTipBefore])).ok
  } catch { return false }
}

/** The settled merge is integration into the iteration branch only; it never authorizes anything on the formal branch. */
export function integrationMergeGate(record) {
  if (!record) return { integrated: false, allowed: false, reason: '没有受保护合并登记。' }
  if (record.status !== 'merged') return { integrated: false, allowed: false, reason: `合并登记状态为 ${record.status}，未合入。` }
  return {
    integrated: true,
    allowed: false,
    formalMergeAuthorized: false,
    reason: '候选已合入本轮迭代集成分支；合入正式目标分支仍需用户在集成分支整体核验后的明确授权，本路径不提供正式分支合入动作。',
  }
}

async function readCandidateScene({ exec, worktreePath, expectedBranch, candidateCommit }) {
  const real = canonical(worktreePath)
  if (!real) throw new IntegrationMergeError('WORKTREE_MISSING', `执行工作树不存在：${worktreePath}`)
  if (!fs.statSync(real).isDirectory()) throw new IntegrationMergeError('WORKTREE_MISSING', `执行工作树不是目录：${real}`)
  const head = await gitOrThrow(exec, real, ['rev-parse', 'HEAD'], 'CANDIDATE_UNREADABLE', '无法读取执行工作树 HEAD')
  if (head !== candidateCommit) {
    throw new IntegrationMergeError('CANDIDATE_MISMATCH', `工作树当前提交 ${head} 与登记受审候选提交 ${candidateCommit} 不一致；拒绝合入未审或已变的结果。`)
  }
  const branch = await git(exec, real, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!branch.ok || branch.stdout.trim() !== expectedBranch) {
    throw new IntegrationMergeError('BRANCH_MISMATCH', `工作树当前分支 ${branch.ok ? branch.stdout.trim() : 'detached'} 与登记执行分支 ${expectedBranch} 不一致；拒绝误合。`)
  }
  const status = await gitOrThrow(exec, real, ['status', '--porcelain=v1', '--untracked-files=all'], 'CANDIDATE_UNREADABLE', '无法读取执行工作树状态')
  if (status !== '') {
    throw new IntegrationMergeError('WORKTREE_DIRTY', '执行工作树有未提交改动；合并只针对已审查的候选提交，请先提交或还原未提交增量。')
  }
  const common = await gitOrThrow(exec, real, ['rev-parse', '--git-common-dir'], 'WORKTREE_UNVERIFIED', '无法读取执行工作树的公共 Git 目录')
  return { path: real, head, repoIdentity: canonical(path.resolve(real, common)) }
}

async function changedFiles({ exec, worktreePath, baseCommit, head }) {
  const output = await gitOrThrow(exec, worktreePath, ['diff', '--name-only', `${baseCommit}..${head}`], 'CANDIDATE_DIFF_UNREADABLE', '无法读取候选提交的改动文件')
  return output === '' ? [] : output.split('\n').filter(Boolean)
}

function overlapFiles(a, b) {
  const set = new Set(a)
  return b.filter(file => set.has(file))
}

/** Real conflicted-file evidence from a trial merge / merge receipt output ("Merge conflict in <file>"). */
function extractConflictFiles(text) {
  const files = []
  const pattern = /Merge conflict in ([^\n]+)/g
  let match
  while ((match = pattern.exec(String(text ?? ''))) !== null) {
    const file = match[1].trim()
    if (file !== '' && !files.includes(file)) files.push(file)
  }
  return files
}

function markAttempt(mergeStore, id, error) {
  mergeStore.update(id, next => {
    next.attempts += 1
    next.lastError = { code: error?.code ?? 'UNKNOWN', message: clip(error?.message ?? error, 500), at: new Date().toISOString() }
  })
}

/**
 * Serially verify and merge one settled, independently reviewed, PR-delivered
 * execution candidate into this round's registered iteration integration
 * branch. Every gate — account, target branch, reviewed candidate commit,
 * branch protection with its required status checks, conflicts and the
 * complete evidence chain — refuses the merge before any remote write, and a
 * refusal never records a pending state. Merges into one repository's one
 * integration branch serialize inside this host process (the integration tip
 * is pinned and re-read between candidates); unrelated repositories stay
 * parallel. After a previous candidate merged, the next candidate's
 * recorded verification is re-run only where the previously merged changed
 * files overlap this candidate's changed files (a real local trial merge on
 * the actual current tip plus the affected recorded checks); unaffected
 * verification is reused, never re-run. Branch protection must be fully
 * readable and every rule understood and satisfied — a 404 never proves
 * "unprotected", unknown/unsupported rules, an in-progress mergeable (null),
 * or any permission ambiguity stay disposition-pending. After impact
 * re-verification the base/head/protection/checks and the local scene are
 * re-read before the write: the REST merge (PUT pulls/{n}/merge) pins only
 * the head SHA, so a moving base is detected, never assumed. The only remote
 * write is that single REST merge into the PR's own base branch, verified to
 * be the registered iteration branch — never a formal branch. Settling
 * requires the merge commit's parentage to equal the re-verified base tip
 * and the reviewed candidate. A lost or uncertain merge keeps the version
 * pending-verification and recovery is read-only only — a momentarily equal
 * tip does not prove the merge missed, and no second write ever happens.
 * Read-side identity (effective fetch URLs with insteadOf applied) is
 * verified against the bound repository before any ls-remote/clone. The
 * injected adapter performs the gh/git side; a receipt alone never registers
 * as merged. Within one Host the per-branch lock serializes races; merges
 * against external actors racing the same branch are caught by the pinned-tip
 * and post-merge parentage checks, not prevented — that boundary is recorded
 * honestly.
 */
export async function mergeExecutionPr({
  space,
  intake,
  executionStore,
  reviewStore,
  iterationStore,
  prStore,
  mergeStore,
  mergeAdapter,
  exec = execFileAsync,
  signal = undefined,
  // Optional read-only evidence gate (e.g. #76 reviewEvidenceGate) consulted when the joint tree
  // provides it; it never writes state and never grants merge authority.
  evidenceGate = null,
  // T34 (#43): conflict ledger. Refused merges are recorded here with their routing
  // decision (ordinary → the later issue's executor session; repo design → that repo's
  // owner; cross-repo interface → associated bound-repo owners; product/authorization →
  // pending-decision, nothing modified). While an open conflict exists for this PR,
  // re-entry requires the recorded resolution commit to match AND the passing review
  // to cover the same SHA — old failures and missing evidence never queue.
  conflictStore = null,
  conflictProposal = null,
  actorSessionId = null,
  // Optional persistent downstream-rework gate: invalidated #35 evidence must
  // not reach a merge even when the review record itself still looks passed.
  reworkStore = null,
  // Optional entry-proxy resolver for sha256:<64-hex> test command refs, called only when impact re-verification executes.
  resolveTestCommand = null,
  // #333 optional coordination stores for diff overlap pause, commit-verified handoff baseline,
  // and cross-requirement business tests from verified review records after trial merge.
  arrangementStore = null,
  intakeStore = null,
  worktreeStore = null,
  workRecordStore = null,
  listSpaces = null,
  runIsolatedTest = runIsolatedReviewTest,
}) {
  if (!mergeStore || typeof mergeStore.register !== 'function') throw new IntegrationMergeError('MERGE_STORE_REQUIRED', '缺少受保护合并登记存储。')
  if (!iterationStore || typeof iterationStore.getById !== 'function') throw new IntegrationMergeError('ITERATION_STORE_REQUIRED', '缺少迭代集成分支登记存储。')
  if (!prStore || typeof prStore.findByExecutionCandidate !== 'function') throw new IntegrationMergeError('PR_STORE_REQUIRED', '缺少执行 PR 登记存储。')
  if (!mergeAdapter || typeof mergeAdapter.authenticate !== 'function' || typeof mergeAdapter.readPr !== 'function'
    || typeof mergeAdapter.readProtection !== 'function' || typeof mergeAdapter.readCheckConclusions !== 'function'
    || typeof mergeAdapter.inspectIntegrationTip !== 'function' || typeof mergeAdapter.trialMerge !== 'function'
    || typeof mergeAdapter.readMergeParents !== 'function' || typeof mergeAdapter.merge !== 'function') {
    throw new IntegrationMergeError('MERGE_ADAPTER_REQUIRED', '缺少注入的受保护合并适配器（authenticate/readPr/readProtection/readCheckConclusions/inspectIntegrationTip/trialMerge/readMergeParents/merge；真实宿主用 gh 适配器，夹具用合成 CLI）。')
  }
  const issueRepo = resolveIssueRepo(space, intake)
  const issueKey = `${intake.repoKey}#${intake.number}`
  const main = mainIssueIdentity(intake)

  // Synchronous record resolution determines the serialization key; the
  // read-modify-write of the pinned integration tip happens inside the lock.
  const execution = executionStore.getByIssue(intake.repoKey, intake.number)
  if (!execution) throw new IntegrationMergeError('EXECUTION_NOT_FOUND', `工单 ${issueKey} 没有执行登记，不能执行受保护合并。`)
  const review = reviewStore.getByExecution(execution.id)
  if (!review) throw new IntegrationMergeError('REVIEW_NOT_FOUND', `执行 ${execution.id} 没有独立审查登记；未经审查不得合入。`)
  const candidateCommit = review.currentCandidate?.commit
  if (typeof candidateCommit !== 'string' || !/^[0-9a-f]{40,64}$/.test(candidateCommit)) {
    throw new IntegrationMergeError('EVIDENCE_GAP', `审查登记 ${review.id} 缺少已核实的候选提交；证据不全不合。`)
  }
  const prRecord = prStore.findByExecutionCandidate(execution.id, candidateCommit)
  if (!prRecord) throw new IntegrationMergeError('EVIDENCE_GAP', `候选 ${candidateCommit} 没有已核验的执行 PR 登记；证据不全不合。`)
  const lockKey = `${String(intake.repoKey).toLowerCase()}\u0000${prRecord.iterationId}`

  return withMergeLock(lockKey, async () => {
    // One identity chain: space, issue, execution, review, PR and iteration must all name the same thing.
    if (execution.spaceId !== space.id || execution.issueKey !== issueKey) {
      throw new IntegrationMergeError('IDENTITY_CHAIN_MISMATCH', `执行登记 ${execution.id} 属于 ${execution.spaceId}/${execution.issueKey}，与本次 ${space.id}/${issueKey} 不一致；拒绝误合。`)
    }
    if (review.executionId !== execution.id || review.spaceId !== space.id || review.issueKey !== issueKey) {
      throw new IntegrationMergeError('IDENTITY_CHAIN_MISMATCH', `审查登记 ${review.id} 与执行 ${execution.id}/工单 ${issueKey} 不在同一空间与工单链上；拒绝误合。`)
    }
    if (prRecord.spaceId !== space.id || prRecord.issueKey !== issueKey || prRecord.executionId !== execution.id || prRecord.reviewId !== review.id) {
      throw new IntegrationMergeError('IDENTITY_CHAIN_MISMATCH', `执行 PR 登记 ${prRecord.id} 与本工单链不一致；拒绝误合。`)
    }
    if (review.status !== 'passed') throw new IntegrationMergeError('REVIEW_NOT_PASSED', `独立审查状态为 ${review.status}，未通过不得合入。`)
    if (review.mergeAuthorized !== false) throw new IntegrationMergeError('MERGE_AUTHORITY_UNEXPECTED', '审查登记异常：受保护合并路径要求 mergeAuthorized 恒为 false。')
    // A reverification mark (#76 manual-change flow) means the passing verdict no longer covers the
    // current scene; stale review evidence must not merge.
    if (review.reverification) {
      throw new IntegrationMergeError('REVIEW_REVERIFICATION_PENDING', `审查登记 ${review.id} 存在待复验标记（${clip(review.reverification?.reason ?? '人工变更', 200)}）；旧审查证据不可用，不合。`)
    }
    if (typeof evidenceGate === 'function') {
      // candidate 是完整候选提交 SHA（#76 核定的门禁签名）；usable !== true 阻止合入。
      // localReadOnlyAllowed 只是待复验时准许本地只读的提示，不是远端动作授权，合入不受它放行。
      const verdict = evidenceGate(review, { candidate: candidateCommit })
      if (!verdict || verdict.usable !== true) {
        throw new IntegrationMergeError('REVIEW_EVIDENCE_GATE', `审查证据门禁拒绝合入：${clip(verdict?.reason ?? '原因未知', 300)}`)
      }
    }
    if (reworkStore) {
      const verdict = reworkDeliveryGate({
        store: reworkStore,
        issueKey,
        finalEvidenceIds: [candidateCommit, prRecord.candidateCommit, prRecord.verification?.headSha].filter(Boolean),
      })
      if (!verdict.allowed) {
        throw new IntegrationMergeError('DOWNSTREAM_REWORK_GATE', '下游返工证据门禁拒绝合入：' + clip(verdict.reasons.join('；'), 300))
      }
    }
    if (prRecord.status !== 'created' || !prRecord.verification || !prRecord.pr) {
      throw new IntegrationMergeError('EVIDENCE_GAP', `执行 PR 登记 ${prRecord.id} 状态为 ${prRecord.status}：只有已读回核验的 PR 才进入合并；证据不全不合。`)
    }
    if (prRecord.verification.headSha !== candidateCommit || prRecord.candidateCommit !== candidateCommit) {
      throw new IntegrationMergeError('CANDIDATE_MISMATCH', `PR 登记核验的 head SHA 与登记候选 ${candidateCommit} 不一致；拒绝误合。`)
    }
    const iteration = iterationStore.getById(prRecord.iterationId)
    if (!iteration) throw new IntegrationMergeError('ITERATION_NOT_FOUND', `执行 PR 登记 ${prRecord.id} 指向的迭代登记 ${prRecord.iterationId} 不存在；没有目标，不合。`)
    if (iteration.spaceId !== space.id || iteration.mainKey !== main.key || iteration.mainNumber !== main.number
      || iteration.repoKey !== intake.repoKey || prRecord.baseBranch !== iteration.branch) {
      throw new IntegrationMergeError('TARGET_MISMATCH', `迭代登记 ${iteration.id} 与空间/主单/仓库/目标分支链不一致；拒绝误合。`)
    }
    const gate = protectedMergeTargetGate({ iteration, repoBinding: issueRepo })
    if (!gate.allowed) throw new IntegrationMergeError('FORMAL_BRANCH_REFUSED', gate.reason)

    const identity = identityOf(issueRepo)
    if (!identity) throw new IntegrationMergeError('REPO_NOT_BOUND', `空间「${space?.name ?? space?.id}」的仓库绑定缺少远端身份；不能执行受保护合并。`)
    const baseRequest = {
      worktreePath: null, // filled after the local scene is read
      host: identity.host,
      owner: identity.owner,
      repo: identity.repo,
      originUrl: issueRepo.remote?.url ?? null,
    }
    // Read-side identity before any ls-remote/clone: the effective fetch addresses (with
    // insteadOf rewrites) must resolve to the bound repository; never guess from mutable origin.
    baseRequest.readUrl = await assertBoundReadUrl({ exec, worktreePath: issueRepo.workspacePath, repoBinding: issueRepo })

    const existing = mergeStore.findByPrCandidate(prRecord.id, candidateCommit)

    // Bookkeeping must never mask a refusal: a failed record attempt leaves the throw below.
    const recordConflictQuietly = ({ conflictedFiles, source, attemptError, priorMerged }) => {
      if (!conflictStore) return null
      try {
        return recordMergeConflict({
          conflictStore, space, intake, execution, iteration, prRecord, priorMerged,
          conflictedFiles, source, attemptError, proposal: conflictProposal, actorSessionId,
        })
      } catch {
        return null
      }
    }

    // T34 archive: once the resolved candidate really lands, the conflict record closes with
    // the actual merge receipt; later candidates of the chain are no longer gated by it.
    const archiveConflict = settledRecord => {
      if (!conflictStore || typeof conflictStore.findLatestByExecution !== 'function') return
      try {
        const latest = conflictStore.findLatestByExecution(execution.id)
        if (latest && latest.status === 'resolved' && latest.resolution?.commit === candidateCommit) {
          const at = new Date().toISOString()
          conflictStore.update(latest.id, next => {
            next.status = 'closed'
            next.archived = { mergeId: settledRecord.id, mergeCommit: settledRecord.merge.commit, at }
            next.decisions.push({ at, by: actorSessionId ?? 'system', action: 'archive', note: `解决候选已真实合入 ${settledRecord.merge.commit}，冲突归档。` })
          })
        }
      } catch {
        // Archival never masks the settled merge result.
      }
    }

    const settleReadOnly = async (record, mergeSha) => {
      const tip = await mergeAdapter.inspectIntegrationTip({ ...baseRequest, branch: iteration.branch })
      if (!tip.exists || tip.sha !== mergeSha) {
        throw new IntegrationMergeError('MERGE_UNVERIFIED', `合并回执为 ${mergeSha}，但远端集成分支 ${iteration.branch} 当前 tip 为 ${tip.sha ?? '不存在'}；保持待核实，只读核对，不盲重发。`)
      }
      const after = await mergeAdapter.readPr({ ...baseRequest, number: prRecord.pr.number })
      if (!after.merged || after.mergeCommitSha !== mergeSha) {
        throw new IntegrationMergeError('MERGE_UNVERIFIED', `远端 tip 已前进到 ${mergeSha}，但 PR #${prRecord.pr.number} 未读回 merged 状态或 merge_commit_sha 不符；保持待核实。`)
      }
      // Parentage proof: the tip must be a merge commit whose parents are exactly the
      // re-verified base tip and the reviewed candidate. A momentarily equal tip alone
      // never proves what was merged.
      const proof = await mergeAdapter.readMergeParents({ ...baseRequest, branch: iteration.branch })
      if (proof.parents[0] !== record.expectedBaseTip || proof.parents[1] !== record.candidateCommit) {
        throw new IntegrationMergeError('MERGE_UNVERIFIED', `远端合并提交父节点为 ${proof.parents.join(', ')}，与复验基准 ${record.expectedBaseTip} + 受审候选 ${record.candidateCommit} 不一致；无法证明合并内容，保持待核实。`)
      }
      const settled = mergeStore.update(record.id, next => {
        next.status = 'merged'
        next.merge = {
          commit: mergeSha,
          baseTipBefore: record.expectedBaseTip,
          baseTipAfter: tip.sha,
          method: 'merge',
          mergedAt: new Date().toISOString(),
          readBackAt: new Date().toISOString(),
        }
        next.checks = record.expectedChecks
        next.prMerge = null
        next.lastError = null
      })
      // The pinned baseline advances to the verified merge commit; otherwise the
      // next candidate of this iteration would falsely see a diverged tip.
      const current = iterationStore.getById(iteration.id)
      if (current && current.integrationCommit !== tip.sha) {
        iterationStore.update(iteration.id, next => {
          next.integrationCommit = tip.sha
          next.lastSync = new Date().toISOString()
        })
      }
      return settled
    }

    if (existing?.status === 'merged') {
      // Idempotent re-entry: the remote PR truthfully shows this candidate landed as the recorded
      // merge commit. (Later candidates may have advanced the tip past it; ancestry, not tip
      // equality, is the chain's job — new candidates carry the pinned-tip gate.)
      baseRequest.worktreePath = canonical(execution.worktreePath) ?? execution.worktreePath
      const after = await mergeAdapter.readPr({ ...baseRequest, number: existing.pr.number })
      if (!after.merged || after.mergeCommitSha !== existing.merge.commit) {
        throw new IntegrationMergeError('MERGE_STATE_UNKNOWN', `登记合并提交 ${existing.merge.commit} 未在远端 PR #${existing.pr.number} 读回 merged 状态或 merge_commit_sha 不符；远端状态被改变，停止合入等待核对。`)
      }
      return { record: existing, merged: false, settled: true, reverify: null }
    }

    if (existing?.status === 'pending-verification') {
      // The single write already happened (or its outcome is unknown): NEVER write again.
      // Read-only proof only — a momentarily unchanged tip does not prove the merge missed.
      // Only PR merged + merge commit + tip + parentage settles the version.
      baseRequest.worktreePath = canonical(execution.worktreePath) ?? execution.worktreePath
      const after = await mergeAdapter.readPr({ ...baseRequest, number: prRecord.pr.number })
      const landedSha = existing.prMerge?.sha ?? (after.merged ? after.mergeCommitSha : null)
      if (!landedSha) {
        markAttempt(mergeStore, existing.id, { code: 'MERGE_UNVERIFIED' })
        throw new IntegrationMergeError('MERGE_UNVERIFIED', `上次合并已开始、结果未知，且远端 PR 未读回 merged；tip 相同不能证明未合入。保持待核实，只读恢复，不再二次写入。`)
      }
      const settledPending = await settleReadOnly(existing, landedSha)
      archiveConflict(settledPending)
      return { record: settledPending, merged: true, settled: true, reverify: null }
    } else if (existing) {
      throw new IntegrationMergeError('MERGE_STATE_UNKNOWN', `合并登记 ${existing.id} 状态异常：${existing.status}。`)
    }

    // ACCOUNT: the trusted live login must be the bound space account.
    const scene = await readCandidateScene({ exec, worktreePath: execution.worktreePath, expectedBranch: execution.branch, candidateCommit })
    if (scene.repoIdentity !== iteration.repoIdentity) {
      throw new IntegrationMergeError('IDENTITY_CHAIN_MISMATCH', `执行工作树属于仓库 ${scene.repoIdentity ?? scene.path}，与迭代登记仓库 ${iteration.repoIdentity} 不一致；拒绝误合。`)
    }
    baseRequest.worktreePath = scene.path
    const account = issueRepo.account ?? {}
    const auth = await mergeAdapter.authenticate(baseRequest)
    if (account.status !== 'verified' || typeof account.login !== 'string' || account.login.trim() === '') {
      throw new IntegrationMergeError('ACCOUNT_UNVERIFIED', `空间绑定账号状态为 ${account.status ?? 'unknown'}；受保护合并要求已核实的绑定账号，不合。`)
    }
    if (String(auth.login).toLowerCase() !== account.login.toLowerCase()) {
      throw new IntegrationMergeError('ACCOUNT_MISMATCH', `实时认证登录 ${auth.login} 与空间绑定账号 ${account.login} 不一致；拒绝合并。`)
    }

    // TARGET: the remote integration branch must still sit at the pinned baseline.
    const tip = await mergeAdapter.inspectIntegrationTip({ ...baseRequest, branch: iteration.branch })
    if (!tip.exists) throw new IntegrationMergeError('ITERATION_BRANCH_MISSING', `远端集成分支 ${iteration.branch} 不存在；停止合入。`)
    if (tip.sha !== iteration.integrationCommit) {
      throw new IntegrationMergeError('ITERATION_TIP_DIVERGED', `远端集成分支 ${iteration.branch} 当前 tip ${tip.sha} 与登记基准 ${iteration.integrationCommit} 不一致；前序状态被改变，停止合入等待核对。`)
    }

    // T34 re-entry gate, checked against the CURRENT verified remote target tip: a resolved-but-
    // not-yet-merged conflict still blocks this chain; the re-entering candidate must BE the
    // reverified resolution SHA and the target must not have moved since the resolution evidence.
    if (conflictStore) {
      const latest = conflictStore.findLatestByExecution(execution.id)
      if (latest && latest.status !== 'closed') {
        const gate = resubmissionGate({ conflictStore, review, executionPrId: prRecord.id, executionId: execution.id, candidateCommit, currentTip: tip.sha })
        if (!gate.queued) {
          throw new IntegrationMergeError(latest.status === 'pending-decision' ? 'MERGE_PENDING_DECISION' : 'CONFLICT_NOT_QUEUED', gate.reason)
        }
      }
    }

    // CANDIDATE + CONFLICT: fresh PR snapshot, never the stored receipt.
    const snapshot = await mergeAdapter.readPr({ ...baseRequest, number: prRecord.pr.number })
    if (snapshot.number !== prRecord.pr.number) throw new IntegrationMergeError('EVIDENCE_GAP', `远端读回 PR 编号 ${snapshot.number} 与登记回执 ${prRecord.pr.number} 不一致。`)
    if (snapshot.state !== 'open' || snapshot.merged) throw new IntegrationMergeError('PR_NOT_OPEN', `远端 PR #${prRecord.pr.number} 状态为 ${snapshot.merged ? 'merged' : snapshot.state}；未处于可合并的 open 状态，不合。`)
    if (!sameRepo(snapshot.base, identity) || snapshot.baseRefName !== iteration.branch) {
      throw new IntegrationMergeError('TARGET_MISMATCH', `远端 PR base 为 ${snapshot.base?.owner ?? '?'}/${snapshot.base?.repo ?? '?'}:${snapshot.baseRefName ?? '?'}，与登记集成分支 ${identity.host}/${identity.owner}/${identity.repo}:${iteration.branch} 不一致；拒绝误合到非迭代目标。`)
    }
    if (!sameRepo(snapshot.head, identity) || snapshot.headRefName !== execution.branch || snapshot.headSha !== candidateCommit) {
      throw new IntegrationMergeError('CANDIDATE_MISMATCH', `远端 PR head 为 ${snapshot.headRefName ?? '?'}@${snapshot.headSha ?? '?'}，与登记执行分支 ${execution.branch} 的受审候选 ${candidateCommit} 不一致；拒绝误合。`)
    }
    if (snapshot.mergeable === false) {
      // T34: with a conflict ledger wired, probe the refusal for real conflicted files and
      // record the routing decision; the refusal itself is unchanged.
      if (conflictStore) {
        let probeDir = null
        try {
          probeDir = createPhysicalTempDir('ghost-hive-conflict-probe-', 'CONFLICT_PROBE_FAILED')
          const probe = await mergeAdapter.trialMerge({ ...baseRequest, branch: iteration.branch, candidateCommit, dir: probeDir })
          const conflictedFiles = extractConflictFiles(probe.stderr)
          if (conflictedFiles.length > 0) {
            recordConflictQuietly({
              conflictedFiles,
              source: 'trial',
              attemptError: { code: 'CONFLICT_SUSPECTED', message: `远端报告候选 ${candidateCommit} 与集成分支存在冲突。` },
              priorMerged: mergeStore.listByIteration(iteration.id).filter(item => item.status === 'merged'),
            })
          }
        } catch {
          // The probe only feeds bookkeeping; the refusal below must stand on its own.
        } finally {
          if (probeDir) fs.rmSync(probeDir, { recursive: true, force: true })
        }
      }
      throw new IntegrationMergeError('CONFLICT_SUSPECTED', `远端报告候选 ${candidateCommit} 与集成分支存在冲突；拒绝合入。`)
    }
    if (snapshot.mergeable === null) throw new IntegrationMergeError('MERGEABLE_UNKNOWN', `远端仍在计算候选可合并性（mergeable=null）；候选状态待核实，不合并。`)

    // PROTECTION: raw rules must be fully readable and every rule understood + satisfied;
    // a 404 never proves "unprotected" (adapter raises), and unknown/unsupported rules refuse.
    const protection = assessProtection(await mergeAdapter.readProtection({ ...baseRequest, branch: iteration.branch }), { branch: iteration.branch })
    const conclusions = await mergeAdapter.readCheckConclusions({ ...baseRequest, sha: candidateCommit })
    const byName = new Map(conclusions.map(entry => [String(entry.name ?? '').toLowerCase(), entry.conclusion]))
    const failedChecks = protection.requiredChecks.filter(name => byName.get(String(name).toLowerCase()) !== 'success')
    if (failedChecks.length > 0) {
      throw new IntegrationMergeError('PROTECTION_CHECK_UNSATISFIED', `集成分支保护规则要求的检查未通过：${failedChecks.join(', ')}；不合。`)
    }

    // IMPACT + COORDINATION (#333): inspect real candidate diff against base before merging.
    const changed = await changedFiles({ exec, worktreePath: scene.path, baseCommit: execution.baseCommit, head: candidateCommit })
    let repoKeysForMerge = [intake.repoKey]
    let allArrangementsForMerge = []
    if (arrangementStore && typeof arrangementStore.list === 'function') {
      const spaces = typeof listSpaces === 'function' ? (listSpaces({ includeArchived: true }) ?? []) : [space]
      const worktrees = typeof worktreeStore?.list === 'function' ? (worktreeStore.list() ?? []) : []
      const matchSets = resolveMatchSets({ repoKey: intake.repoKey, repoIdentity: iteration.repoIdentity, workspacePath: issueRepo.workspacePath ?? null, spaces, worktrees })
      const repoKeys = [...matchSets.repoKeys]
      const allArrangements = arrangementStore.list() ?? []
      repoKeysForMerge = repoKeys
      allArrangementsForMerge = allArrangements
      const baselineCheck = await verifyHandoffBaseline({
        ticketKey: issueKey,
        allArrangements,
        worktreePath: scene.path,
        targetRef: candidateCommit,
        repoKey: intake.repoKey,
        repoKeys,
        exec,
      })
      if (!baselineCheck.ok) {
        throw new IntegrationMergeError(baselineCheck.code, baselineCheck.reason, {
          issueKey,
          issueUrl: intake.url ?? null,
          candidateCommit,
          missing: baselineCheck.missing,
          preserved: true,
        })
      }
      const syncHolds = typeof arrangementStore.listCoordinationSyncHolds === 'function' ? (arrangementStore.listCoordinationSyncHolds() ?? []) : []
      const planRecord = typeof workRecordStore?.get === 'function' ? workRecordStore.get(issueKey, planSyncWorkKey(space.id, issueKey)) : null
      const activeResult = intakeStore
        ? await findSameRepoActiveIssues({
          repoKey: intake.repoKey,
          repoIdentity: iteration.repoIdentity,
          workspacePath: issueRepo.workspacePath ?? null,
          spaces,
          excludeIssueKeys: [issueKey],
          intakeStore,
          arrangementStore,
          executionStore,
          worktreeStore,
          workRecordStore,
          reviewStore,
          exec,
        })
        : { items: [] }
      const overlapCheck = checkTicketDiffOverlap({
        ticketKey: issueKey,
        changedFiles: changed,
        planRecord,
        activeIssues: activeResult.items,
        allArrangements,
        syncHolds,
        repoKey: intake.repoKey,
        repoKeys,
      })
      if (overlapCheck.blocked) {
        throw new IntegrationMergeError(overlapCheck.code, overlapCheck.reason, {
          ...overlapCheck,
          issueKey,
          issueUrl: intake.url ?? null,
          candidateCommit,
          preserved: true,
        })
      }
    }
    const verifiedRoundForCandidate = (reviewRecord, targetCommit) => {
      if (!reviewRecord || !Array.isArray(reviewRecord.rounds) || reviewRecord.rounds.length === 0) return null
      for (let i = reviewRecord.rounds.length - 1; i >= 0; i -= 1) {
        const item = reviewRecord.rounds[i]
        if (item?.candidateCommit === targetCommit) return item
      }
      const last = reviewRecord.rounds.at(-1)
      if (last && !last.candidateCommit && reviewRecord.currentCandidate?.commit === targetCommit) return last
      return null
    }
    const round = verifiedRoundForCandidate(review, candidateCommit)
    if (!round || round.verdict !== 'pass' || !Array.isArray(round.tests) || round.tests.length === 0 || round.tests.some(test => test?.exitCode !== 0)) {
      throw new IntegrationMergeError('EVIDENCE_GAP', `审查登记 ${review.id} 缺少绑定候选 ${candidateCommit} 的通过测试证据；证据不全不合。`)
    }
    const mergedBefore = mergeStore.listByIteration(iteration.id).filter(item => item.status === 'merged')
    const affectedBy = mergedBefore.map(previous => ({
      merge: previous,
      overlap: overlapFiles(previous.checks?.affectedFiles ?? [], changed),
    })).filter(entry => entry.overlap.length > 0)
    const relatedBy = findRelatedMergedTickets({
      ticketKey: issueKey,
      changedFiles: changed,
      mergedBefore,
      allArrangements: allArrangementsForMerge,
      repoKey: intake.repoKey,
      repoKeys: repoKeysForMerge,
      intake,
      intakeStore,
    })

    // Collect verified tests ONLY from review records bound to actual candidates.
    // Never accept raw comments or tool-arg command injection; fail closed if any related
    // prior merged ticket lacks verified candidate-bound passing test evidence.
    const crossTests = []
    for (const entry of relatedBy) {
      const prevReview = typeof reviewStore?.getById === 'function'
        ? reviewStore.getById(entry.merge.reviewId)
        : (typeof reviewStore?.getByExecution === 'function' ? reviewStore.getByExecution(entry.merge.executionId) : null)
      if (
        !prevReview
        || prevReview.spaceId !== entry.merge.spaceId
        || prevReview.issueKey !== entry.merge.issueKey
        || prevReview.executionId !== entry.merge.executionId
        || prevReview.id !== entry.merge.reviewId
      ) {
        throw new IntegrationMergeError(
          'EVIDENCE_GAP',
          `关联已合入工单 ${entry.issueKey} 缺少匹配的独立审查登记（候选 ${entry.merge.candidateCommit}）；跨需求复验证据不全不合。`,
          { issueKey, candidateCommit, relatedIssueKey: entry.issueKey, relatedCandidateCommit: entry.merge.candidateCommit, reasons: entry.reasons, preserved: true },
        )
      }
      const prevRound = verifiedRoundForCandidate(prevReview, entry.merge.candidateCommit)
      if (!prevRound || prevRound.verdict !== 'pass' || !Array.isArray(prevRound.tests) || prevRound.tests.length === 0 || prevRound.tests.some(test => test?.exitCode !== 0)) {
        throw new IntegrationMergeError(
          'EVIDENCE_GAP',
          `关联已合入工单 ${entry.issueKey} 缺少绑定候选 ${entry.merge.candidateCommit} 的通过测试证据；跨需求复验证据不全不合。`,
          { issueKey, candidateCommit, relatedIssueKey: entry.issueKey, relatedCandidateCommit: entry.merge.candidateCommit, reasons: entry.reasons, preserved: true },
        )
      }
      const prevIntake = typeof intakeStore?.getTakeover === 'function' ? intakeStore.getTakeover({ repoKey: entry.merge.repoKey, number: entry.merge.number }) : null
      for (const prevTest of prevRound.tests) {
        crossTests.push({
          test: prevTest,
          issueKey: entry.merge.issueKey,
          issueUrl: prevIntake?.url ?? null,
          relatedCandidateCommit: entry.merge.candidateCommit,
          reasons: entry.reasons,
          review: prevReview,
          kind: 'cross-requirement',
        })
      }
    }

    let rerun = []
    let reused = []
    if (relatedBy.length > 0) {
      const verificationCommands = []
      const seenByCommand = new Map()
      const addVerification = (resolved, meta) => {
        const key = resolved.isDigestRef ? resolved.command : resolved.execCommand
        const existing = seenByCommand.get(key)
        if (existing) {
          if (!existing.sourceIssueKeys.includes(meta.sourceIssueKey)) existing.sourceIssueKeys.push(meta.sourceIssueKey)
          if (meta.sourceIssueUrl && !existing.sourceIssueUrls.includes(meta.sourceIssueUrl)) existing.sourceIssueUrls.push(meta.sourceIssueUrl)
          if (meta.kind === 'cross-requirement') existing.kind = 'cross-requirement'
          if (meta.relatedCandidateCommit && !existing.relatedCandidateCommits.includes(meta.relatedCandidateCommit)) {
            existing.relatedCandidateCommits.push(meta.relatedCandidateCommit)
          }
          return
        }
        const item = {
          ...resolved,
          kind: meta.kind,
          sourceIssueKey: meta.sourceIssueKey,
          sourceIssueUrl: meta.sourceIssueUrl,
          sourceIssueKeys: [meta.sourceIssueKey],
          sourceIssueUrls: meta.sourceIssueUrl ? [meta.sourceIssueUrl] : [],
          relatedCandidateCommit: meta.relatedCandidateCommit ?? null,
          relatedCandidateCommits: meta.relatedCandidateCommit ? [meta.relatedCandidateCommit] : [],
        }
        seenByCommand.set(key, item)
        verificationCommands.push(item)
      }
      // Validate current ticket's verified tests first before related tickets so current-ticket
      // digest/resolver diagnostics remain explicit and fail before trial/shell.
      for (const test of round.tests) {
        const resolved = await resolveVerificationCommand({ resolveTestCommand, review, test })
        addVerification(resolved, {
          kind: affectedBy.length > 0 ? 'impact-rerun' : 'cross-requirement',
          sourceIssueKey: issueKey,
          sourceIssueUrl: intake.url ?? null,
        })
      }
      for (const cross of crossTests) {
        const resolved = await resolveVerificationCommand({ resolveTestCommand, review: cross.review, test: cross.test })
        addVerification(resolved, {
          kind: cross.kind,
          sourceIssueKey: cross.issueKey,
          sourceIssueUrl: cross.issueUrl,
          relatedCandidateCommit: cross.relatedCandidateCommit,
        })
      }
      const trialDir = createPhysicalTempDir('ghost-hive-merge-trial-', 'TRIAL_FAILED')
      try {
        const trial = await mergeAdapter.trialMerge({ ...baseRequest, branch: iteration.branch, candidateCommit, dir: trialDir })
        if (!trial.ok || trial.conflict) {
          const conflictedFiles = extractConflictFiles(trial.stderr)
          if (conflictedFiles.length > 0) {
            recordConflictQuietly({
              conflictedFiles,
              source: 'trial',
              attemptError: { code: 'CONFLICT_REFUSED', message: `候选 ${candidateCommit} 与实际集成分支 tip 存在冲突。` },
              priorMerged: relatedBy.map(entry => entry.merge),
            })
          }
          const detailLabel = relatedBy.map(entry => `${entry.issueKey}[${entry.overlap.length > 0 ? entry.overlap.join(', ') : entry.reasons.join(', ')}]`).join('; ')
          throw new IntegrationMergeError('CONFLICT_REFUSED', `候选 ${candidateCommit} 与实际集成分支 tip 存在冲突（关联：${detailLabel}）；拒绝合入。`)
        }
        if (trial.tip !== tip.sha) {
          throw new IntegrationMergeError('ITERATION_TIP_DIVERGED', `试合并基准 ${trial.tip} 与远端 tip ${tip.sha} 不一致；停止合入等待核对。`)
        }
        for (const item of verificationCommands) {
          try {
            const run = await runIsolatedTest(item.execCommand, { cwd: trialDir, signal })
            rerun.push({
              command: item.command,
              exitCode: typeof run?.code === 'number' ? run.code : 0,
              ranAt: new Date().toISOString(),
              trialTip: trial.tip,
              candidateCommit,
              kind: item.kind,
              sourceIssueKey: item.sourceIssueKey,
              ...(item.sourceIssueUrl ? { sourceIssueUrl: item.sourceIssueUrl } : {}),
              sourceIssueKeys: item.sourceIssueKeys,
              ...(item.sourceIssueUrls.length > 0 ? { sourceIssueUrls: item.sourceIssueUrls } : {}),
              ...(item.relatedCandidateCommit ? { relatedCandidateCommit: item.relatedCandidateCommit } : {}),
            })
          } catch (error) {
            const label = item.isDigestRef ? `\`${item.command}\`` : (item.kind === 'cross-requirement' ? '跨需求业务测试' : '已登记测试命令')
            throw new IntegrationMergeError('CHECK_RERUN_FAILED', `试合并后${label}失败（${item.sourceIssueKey ?? issueKey}）：在实际集成分支 tip ${trial.tip} 上${formatRerunFailure(error)}；拒绝合入。`, {
              issueKey,
              issueUrl: intake.url ?? null,
              candidateCommit,
              trialTip: trial.tip,
              sourceIssueKey: item.sourceIssueKey,
              sourceIssueUrl: item.sourceIssueUrl,
              sourceIssueKeys: item.sourceIssueKeys,
              relatedCandidateCommit: item.relatedCandidateCommit,
              kind: item.kind,
            })
          }
        }
      } finally {
        fs.rmSync(trialDir, { recursive: true, force: true })
      }
    } else {
      reused = round.tests.map(test => ({
        command: String(test.command ?? ''),
        source: `review-${review.id}-round-${round.round}`,
        reason: '与本轮已合入候选无文件重叠且无已登记协作关联，审查测试证据原样复用，不重跑。',
      }))
    }

    // PRE-MERGE RE-CHECK: impact re-verification took time and the REST merge pins only the
    // head SHA — the base branch can move underneath. Re-read base/head/protection/checks and
    // the local scene; any drift stays disposition-pending with zero writes.
    const recheckTip = await mergeAdapter.inspectIntegrationTip({ ...baseRequest, branch: iteration.branch })
    const recheckSnapshot = await mergeAdapter.readPr({ ...baseRequest, number: prRecord.pr.number })
    const recheckProtection = assessProtection(await mergeAdapter.readProtection({ ...baseRequest, branch: iteration.branch }), { branch: iteration.branch })
    const recheckConclusions = await mergeAdapter.readCheckConclusions({ ...baseRequest, sha: candidateCommit })
    const recheckByName = new Map(recheckConclusions.map(entry => [String(entry.name ?? '').toLowerCase(), entry.conclusion]))
    await readCandidateScene({ exec, worktreePath: execution.worktreePath, expectedBranch: execution.branch, candidateCommit })
    const stateChanged = recheckTip.sha !== tip.sha
      || recheckSnapshot.state !== 'open' || recheckSnapshot.merged !== false || recheckSnapshot.mergeable !== true
      || !sameRepo(recheckSnapshot.base, identity) || recheckSnapshot.baseRefName !== iteration.branch
      || !sameRepo(recheckSnapshot.head, identity) || recheckSnapshot.headRefName !== execution.branch || recheckSnapshot.headSha !== candidateCommit
      || JSON.stringify(recheckProtection.requiredChecks) !== JSON.stringify(protection.requiredChecks)
      || recheckProtection.requiredChecks.some(name => recheckByName.get(String(name).toLowerCase()) !== 'success')
    if (stateChanged) {
      throw new IntegrationMergeError('PRECHECK_STATE_CHANGED', '按影响复验后重新核对：远端 base/head/保护/检查状态或本地现场已发生变化；保持待处置，本次不写入。REST 合并只能 pin head SHA，base 移动不会被原子阻止。')
    }

    const expectedChecks = {
      rerun,
      reused,
      affectedBy: affectedBy.map(entry => ({ mergeId: entry.merge.id, issueKey: entry.merge.issueKey, overlap: entry.overlap })),
      relatedBy: relatedBy.map(entry => ({
        mergeId: entry.merge.id,
        issueKey: entry.issueKey,
        candidateCommit: entry.merge.candidateCommit,
        overlap: entry.overlap,
        reasons: entry.reasons,
      })),
      affectedFiles: changed,
    }

    const { record: pending } = existing?.status === 'pending-verification'
      ? { record: existing }
      : mergeStore.register({
        spaceId: space.id,
        issueKey,
        repoKey: intake.repoKey,
        host: intake.host,
        owner: intake.owner,
        repo: intake.repo,
        number: intake.number,
        executionId: execution.id,
        reviewId: review.id,
        iterationId: iteration.id,
        executionPrId: prRecord.id,
        worktreePath: scene.path,
        branch: execution.branch,
        baseBranch: iteration.branch,
        candidateCommit,
        pr: { number: prRecord.pr.number, url: prRecord.pr.url },
      })
    const withExpectation = mergeStore.update(pending.id, next => {
      next.expectedBaseTip = tip.sha
      next.expectedChecks = expectedChecks
    })

    mergeStore.update(withExpectation.id, next => { next.lastWritePhase = 'merge' })
    let receipt
    try {
      receipt = await mergeAdapter.merge({ ...baseRequest, number: prRecord.pr.number, candidateCommit })
    } catch (error) {
      if (error?.phase === 'auth') {
        if (withExpectation.attempts === 0 && !existing) mergeStore.remove(withExpectation.id)
        else {
          mergeStore.update(withExpectation.id, next => { next.lastWritePhase = withExpectation.lastWritePhase })
          markAttempt(mergeStore, withExpectation.id, error)
        }
        throw new IntegrationMergeError(error.code ?? 'MERGE_FAILED', `合并前置校验失败：${clip(error?.message ?? error, 500)}`)
      }
      markAttempt(mergeStore, withExpectation.id, error)
      if (error?.code === 'MERGE_CONFLICT') {
        const conflictedFiles = extractConflictFiles(error.message)
        if (conflictedFiles.length > 0) {
          recordConflictQuietly({ conflictedFiles, source: 'receipt', attemptError: error, priorMerged: mergedBefore })
        }
        throw new IntegrationMergeError('CONFLICT_REFUSED', error.message)
      }
      throw new IntegrationMergeError('MERGE_UNVERIFIED', `合并结果未知（${clip(error?.message ?? error, 200)}）；该版本保持待核实，先只读核对远端，不盲重发。`)
    }
    if (!receipt || receipt.merged !== true || typeof receipt.sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(receipt.sha)) {
      markAttempt(mergeStore, withExpectation.id, { code: 'MERGE_RECEIPT_INVALID' })
      throw new IntegrationMergeError('MERGE_UNVERIFIED', '合并入口没有返回可核对的回执（merged/sha）；该版本保持待核实。')
    }
    const withReceipt = mergeStore.update(withExpectation.id, next => { next.prMerge = { merged: true, sha: receipt.sha } })
    const settled = await settleReadOnly(withReceipt, receipt.sha)
    archiveConflict(settled)
    iterationStore.update(iteration.id, next => {
      next.integrationCommit = receipt.sha
      next.lastSync = new Date().toISOString()
    })
    const localAdvanced = await advanceLocalIntegration({ exec, mergeAdapter, iterationStore, iteration, issueRepo, baseRequest, merge: settled.merge })
    return {
      record: settled,
      localAdvanced,
      merged: true,
      settled: true,
      reverify: {
        baseTipBefore: tip.sha,
        candidateCommit,
        mergeCommit: receipt.sha,
        issueUrl: intake.url ?? null,
        rerun,
        reused,
        affectedBy: expectedChecks.affectedBy,
        relatedBy: expectedChecks.relatedBy,
      },
    }
  })
}
