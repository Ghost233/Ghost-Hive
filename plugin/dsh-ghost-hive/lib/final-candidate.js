import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveIssueRepo, assertBoundReadUrl } from './integration-merge.js'
import { verifyPrReadback, assertEffectivePushUrl } from './execution-pr.js'
import { reviewEvidenceGate, testCommandDigest } from './review.js'
import { reworkDeliveryGate } from './downstream-rework.js'
import { repositoryKey } from './multi-repo.js'
import { mainIssueIdentity } from './worktree.js'
import { evaluateJointCoverage, jointRepoView, resolvePinnedCommit } from './joint/evaluate.js'
import { runIsolatedReviewTest } from './review/isolated-rerun.js'

export { resolvePinnedCommit }

const execFileAsync = promisify(execFile)
const candidateChains = new Map()
const COMMIT_RE = /^[0-9a-f]{40,64}$/
const TEST_COMMAND_DIGEST_REF_RE = /^sha256:([0-9a-f]{64})$/
const TEST_COMMAND_DIGEST_PREFIX_RE = /^sha256:/i

function parseTestCommandDigestRef(command) {
  const match = TEST_COMMAND_DIGEST_REF_RE.exec(command)
  return match ? match[1] : null
}

function hasValidNativeTestRef(test, expectedHead) {
  const native = test?.native
  return Boolean(
    native && typeof native === 'object'
    && typeof native.sessionId === 'string' && native.sessionId.trim() !== ''
    && Number.isSafeInteger(native.seq) && native.seq > 0
    && typeof native.head === 'string' && native.head.trim() !== ''
    && (expectedHead == null || native.head === expectedHead)
    && typeof native.cwd === 'string' && native.cwd.trim() !== '',
  )
}

function sameNativeTestRef(a, b) {
  return a.native.sessionId === b.native.sessionId
    && a.native.seq === b.native.seq
    && a.native.head === b.native.head
    && a.native.cwd === b.native.cwd
}

/**
 * Resolve a persisted sha256:<64 hex> command identifier only when impact
 * re-verification actually needs to run it. Locates the original test entry
 * from the verified current source review's last round, verifies the resolved
 * command matches the digest, and never leaks raw scripts or stderr.
 */
async function resolveRerunCommand({ command, source, reviewSource, resolveTestCommand }) {
  if (!TEST_COMMAND_DIGEST_PREFIX_RE.test(command)) return { digest: null, executable: command }
  const digest = parseTestCommandDigestRef(command)
  if (!digest) {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', '复验命令标识格式无效，无法按摘要解析；拒绝执行标识。')
  }
  if (typeof resolveTestCommand !== 'function') {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', "复验命令标识 '" + command + "' 缺少 resolveTestCommand 解析入口；拒绝执行标识。")
  }
  const review = reviewSource?.review ?? null
  const roundTests = Array.isArray(reviewSource?.roundTests) ? reviewSource.roundTests : null
  if (!review || !roundTests) {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', "复验命令标识 '" + command + "' 缺少已核实的当前来源审查记录；拒绝执行标识。")
  }
  const validMatches = roundTests.filter(entry => {
    if (!entry || typeof entry !== 'object') return false
    if (typeof entry.command !== 'string' || entry.command.trim() !== command) return false
    if (entry.commandDigest !== undefined && entry.commandDigest !== digest) return false
    return hasValidNativeTestRef(entry, source.candidateCommit)
  })
  if (validMatches.length === 0) {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', "复验命令标识 '" + command + "' 在已核实的当前来源 round.tests 中没有可信原生对应；拒绝执行标识。")
  }
  const matchedTest = validMatches[0]
  if (validMatches.some(entry => !sameNativeTestRef(entry, matchedTest))) {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', "复验命令标识 '" + command + "' 在当前来源 round.tests 中存在多个不同的原生对应；拒绝执行标识。")
  }
  let resolved
  try {
    resolved = await resolveTestCommand({ record: review, test: matchedTest })
  } catch {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', "复验命令标识 '" + command + "' 解析失败；拒绝执行标识。")
  }
  if (typeof resolved !== 'string' || resolved.trim() === '') {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', "复验命令标识 '" + command + "' 未解析出有效命令；拒绝执行标识。")
  }
  if (testCommandDigest(resolved) !== digest) {
    throw new FinalCandidateError('TEST_COMMAND_UNRESOLVED', "复验命令标识 '" + command + "' 与解析结果摘要不匹配；拒绝执行标识。")
  }
  return { digest, executable: resolved }
}

/** Complete evidence ids a final candidate actually cites for one source. */
function reworkEvidenceIdsOf(source = {}) {
  return [
    source.candidateCommit,
    source.mergeCommit,
    source.reviewId ? 'review:' + source.reviewId : null,
    source.integrationMergeId ? 'merge:' + source.integrationMergeId : null,
    source.settleId ? 'settle:' + source.settleId : null,
    source.executionPrId,
  ].filter(value => typeof value === 'string' && value.trim() !== '')
}

function reworkGateFor({ reworkStore, space, main, issueKey, evidenceIds }) {
  if (!reworkStore) return { allowed: true, reasons: [] }
  const mainKey = main?.number ? (String(main.key ?? '').includes('#') ? main.key : main.key + '#' + main.number) : null
  return reworkDeliveryGate({
    store: reworkStore,
    spaceId: space?.id ?? null,
    iterationKey: mainKey,
    issueKey,
    finalEvidenceIds: evidenceIds,
  })
}

export class FinalCandidateError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FinalCandidateError'
    this.code = code
  }
}

/** Serialize final-candidate assemblies of one repository's one iteration inside this host process; other repositories stay parallel. */
async function withCandidateLock(key, fn) {
  const previous = candidateChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  candidateChains.set(key, tail)
  tail.finally(() => {
    if (candidateChains.get(key) === tail) candidateChains.delete(key)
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

async function gitOrThrow(exec, cwd, args, code, message, runEnv = null) {
  const result = runEnv ? await exec('git', ['-C', cwd, ...args], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: runEnv }).then(
    value => ({ ok: true, code: 0, stdout: String(value?.stdout ?? ''), stderr: String(value?.stderr ?? '') }),
    error => ({ ok: false, code: typeof error?.code === 'number' ? error.code : null, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? error?.message ?? '') }),
  ) : await git(exec, cwd, args)
  if (!result.ok) {
    const exit = result.code === null ? '' : '（git 退出码 ' + result.code + '）'
    throw new FinalCandidateError(code, message + exit + (result.stderr.trim() ? '：' + result.stderr.trim().slice(0, 300) : ''))
  }
  return result.stdout.trim()
}

function canonical(dir) {
  try { return fs.realpathSync(dir) } catch { return null }
}

function clip(text, limit = 1200) {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(0, limit) + '…'
}

function short(sha) { return String(sha ?? '').slice(0, 12) }

function overlapFiles(a, b) {
  const set = new Set(a)
  return b.filter(file => set.has(file))
}

function markAttempt(candidateStore, id, error) {
  const rawCode = error?.code
  const code = typeof rawCode === 'string' && rawCode.trim() !== '' ? rawCode : 'UNKNOWN'
  candidateStore.update(id, next => {
    next.attempts += 1
    next.lastError = { code, message: clip(error?.message ?? error, 500), at: new Date().toISOString() }
  })
}

function pushHistory(candidateStore, id, event, detail) {
  return candidateStore.update(id, next => {
    next.history.push({ at: new Date().toISOString(), event, detail: clip(detail, 500) })
  })
}

/** Parse a NUL-separated git path listing (diff --name-only -z): exact paths, no quoting surprises. */
function parseNulPaths(output) {
  return String(output ?? '').split('\0').filter(Boolean)
}

/** Parse git status --porcelain=v1 -z into { xy, path } entries (rename targets stay with their orig path). */
function parseNulStatus(output) {
  const entries = []
  const records = String(output ?? '').split('\0').filter(Boolean)
  for (const record of records) {
    entries.push({ xy: record.slice(0, 2), path: record.slice(3) })
  }
  return entries
}

/** The dedicated delivery branch is bound to this iteration and repository: it pins the exact delivered SHA. */
function deliveryBranchOf(iterationBranch) {
  return iterationBranch + '-final'
}

/** Read-only remote tip of one branch through a verified address; never writes. */
async function readRemoteTip({ exec, worktreePath, remote, branch }) {
  const result = await git(exec, worktreePath, ['ls-remote', remote, 'refs/heads/' + branch])
  if (!result.ok) {
    throw new FinalCandidateError('TIP_INSPECT_FAILED', '只读核对远端分支 ' + branch + ' 失败；待核实不递交。')
  }
  const stdout = result.stdout.trim()
  if (stdout === '') return { exists: false, sha: null }
  return { exists: true, sha: stdout.split(/\s+/)[0] }
}

/** Fingerprint of the trusted plan's membership/cancellation state: any change re-checks. */
function planFingerprintOf(trusted) {
  const items = (Array.isArray(trusted?.plan?.items) ? trusted.plan.items : [])
    .filter(item => item && typeof item.key === 'string')
    .map(item => item.key + '|' + String(item.included === true) + '|' + String(item.cancelled === true))
    .sort()
  return items.join('\n')
}

// Joint coverage evaluation lives in ./joint/evaluate.js (#182): per-repository, version-bound,
// phase-aware (pre-merge / post-delivery / unknown) and shared with main-settle settlement.

function jointCoverageSnapshot(joint) {
  return JSON.stringify({
    complete: joint.complete, preMergeComplete: joint.preMergeComplete, postDeliveryComplete: joint.postDeliveryComplete,
    allVerified: joint.allVerified, unknown: joint.unknown === true,
    expectations: joint.expectations.map(({ id, summary, repos, phase, verified, boundCommit }) => ({ id, summary, repos, phase, verified, boundCommit })),
  })
}

/**
 * The formal target comes from the bound repository's configured development branch (Q44);
 * a caller-provided name may only confirm it, never override it — an arbitrary target would
 * silently redirect the final delivery.
 */
function resolveFormalTarget(repoBinding, targetBranch) {
  const dev = String(repoBinding?.devBranch?.name ?? '').trim()
  const resolved = dev ? dev.replace(/^refs\/remotes\/[^/]+\//, '').replace(/^origin\//, '') : null
  if (typeof targetBranch === 'string' && targetBranch.trim() !== '') {
    const wanted = targetBranch.trim()
    if (resolved === null || wanted !== resolved) {
      throw new FinalCandidateError('TARGET_BRANCH_REFUSED', '调用方目标 ' + wanted + ' 与绑定仓库正式目标 ' + (resolved ?? '未配置') + ' 不一致；拒绝任意覆盖正式目标。')
    }
  }
  return resolved
}

/**
 * Render the final delivery PR body (Q60-Q61): one PR per repository aggregating
 * every integrated execution (actual commits, verification evidence, drift
 * handling, joint scenarios, gaps and risks). It always states that the PR is a
 * delivery candidate only: merging into the formal branch needs the user's
 * explicit authorization on this exact pinned version (#46), and this path
 * performs no merge action.
 */
export function buildFinalCandidateBody({ mainRef, repoBinding, iteration, targetBranch, headBranch, headCommit, sources, drift, verification, joint, gaps, risks, complete }) {
  const lines = [
    '## 摘要',
    '',
    '- 主单：' + mainRef,
    '- 仓库：' + repositoryKey(repoBinding),
    '- 迭代集成分支：' + iteration.branch + '（登记 ' + iteration.id + '）',
    '- 固定候选提交：' + headCommit + '（专用递交分支 ' + headBranch + ' → 目标 ' + targetBranch + '）',
    '- 本轮集成执行单：' + sources.length + ' 张执行 PR 集成为这一张最终 PR',
    '',
    '## 集成来源（实际提交）',
    '',
  ]
  for (const source of sources) {
    lines.push('- ' + source.issueKey)
    lines.push('  - 执行候选 ' + source.candidateCommit + '；集成合并提交 ' + source.mergeCommit + '；子单关单：' + (source.settled ? '已按集成回执关闭' : '未关单'))
    lines.push('  - 影响文件：' + (source.changedFiles.length ? source.changedFiles.join(', ') : '（无）'))
  }
  lines.push('', '## 验证证据（有效证据复用，不重跑）', '')
  for (const source of sources) {
    lines.push('- ' + source.issueKey)
    lines.push('  - 独立审查 ' + source.review.id + ' 第 ' + source.review.round + ' 轮通过；mergeAuthorized=false。')
    for (const test of source.review.tests) {
      lines.push("    - 审查测试 '" + test.command + "' → 退出码 " + test.exitCode)
    }
    for (const entry of source.checks.reused) {
      lines.push("    - 集成复用 '" + entry.command + "'（" + (entry.reason ?? '无文件重叠，原样复用') + '）')
    }
    for (const entry of source.checks.rerun) {
      lines.push("    - 集成时按影响复验 '" + entry.command + "' → 退出码 " + entry.exitCode)
    }
  }
  lines.push('', '## 目标分支核对', '')
  if (!drift.changed) {
    lines.push('- 目标 ' + targetBranch + ' 仍位于登记起点 ' + short(drift.baseCommit) + '；全部验证证据原样复用，未重跑。')
  } else {
    lines.push('- 目标 ' + targetBranch + ' 已前进到 ' + short(drift.targetTip) + '（登记起点 ' + short(drift.baseCommit) + '）；目标前进文件：' + (drift.advancedFiles.join(', ') || '（无）'))
    if (drift.conflicted) {
      lines.push('- 目标前进与候选冲突，已在隔离克隆中处理：' + drift.resolutions.map(item => item.path + '→' + item.mode).join('; ') + '；解决后候选 ' + drift.resolvedCommit)
    }
    if (verification.rerun.length > 0) {
      lines.push('- 按影响复验（仅受影响组合重跑）：')
      for (const entry of verification.rerun) lines.push("  - '" + entry.command + "' → 退出码 " + entry.exitCode)
    } else {
      lines.push('- 目标前进未触及候选影响范围；验证证据全部原样复用。')
    }
  }
  lines.push('', '## 联调与缺口', '')
  if (joint.expectations.length === 0 && !joint.unknown) lines.push('- 本范围已登记约定中无联调场景。')
  if (joint.unknown) lines.push('- ' + (joint.reason ? '联调状态待核实：' + joint.reason + '。' : '联调约定登记入口缺失：无法证明无约定，全部联调状态待核实。'))
  for (const expectation of joint.expectations) {
    const phaseLabel = expectation.phase === 'post-delivery' ? '交付后联验' : expectation.phase === 'unknown' ? '适用性待核实（先核实前置或后置）' : '合入前联验'
    const state = expectation.verified
      ? '已覆盖（' + (expectation.boundCommit ? '本仓证据绑定固定候选 ' + short(expectation.boundCommit) : '各仓证据均绑定对应固定候选') + '）'
      : '待核实（' + expectation.reason + '）'
    lines.push('- ' + phaseLabel + ' ' + expectation.id + '：' + expectation.summary + ' → ' + state)
  }
  const postExpectations = joint.expectations.filter(item => item.phase === 'post-delivery')
  if (postExpectations.length > 0) {
    lines.push('- 后置联验：' + (joint.postDeliveryComplete === true ? '全部已核实。' : '尚未全部核实；不阻止本仓先交付，但主单在后置联验完成前保持开启。'))
  }
  for (const gap of gaps) lines.push('- 缺口：' + gap)
  if (gaps.length === 0) lines.push('- 计划内执行单全部集成，无缺口。')
  lines.push('', '## 风险', '')
  for (const risk of risks) lines.push('- ' + risk)
  lines.push(
    '',
    '**交付状态：** ' + (complete ? '本仓候选齐全，可进入分仓审批（#47）。' : '本仓候选存在缺口/未覆盖联调，不宣告完成；各仓候选可单独核对。'),
    '',
    '> 本 PR 只是最终交付候选：按固定候选版本的合入正式分支需用户明确授权（#46），本路径不产生任何合入或关单动作。',
  )
  return lines.join('\n')
}

/**
 * A prepared final candidate is a delivery only. Stale candidates, pending body
 * sync and pending push confirmation have immediately lost usability; none of
 * these states ever authorizes merging into the formal target branch — that is
 * the user's explicit per-version authorization (#46), and closing the main
 * issue is #47's job.
 */
export function finalCandidateGate(record) {
  if (!record) return { prepared: false, allowed: false, reason: '没有最终交付候选登记。' }
  if (record.status !== 'prepared') return { prepared: false, allowed: false, reason: '候选登记状态为 ' + record.status + '，未递交。' }
  if (record.stale === true) {
    return { prepared: true, usable: false, allowed: false, formalMergeAuthorized: false, reason: '候选已因现场变化失去可使用性（待复验留痕见 history）；不得据旧版本审批或合入。' }
  }
  if (record.bodySync === 'pending-verification') {
    return { prepared: true, usable: false, allowed: false, formalMergeAuthorized: false, reason: '同一 PR 正文同步待核实（重入只读观察原号）；不得据可能陈旧的正文审批。' }
  }
  if (record.pendingPush !== null && typeof record.pendingPush === 'object') {
    return { prepared: true, usable: false, allowed: false, formalMergeAuthorized: false, reason: '同号递交推送待核实（只读核对 planned 新旧 SHA）；不得据未确认版本审批。' }
  }
  return {
    prepared: true,
    usable: true,
    allowed: false,
    formalMergeAuthorized: false,
    reason: '最终 PR 只递交固定候选版本；按批准版本合入正式分支（#46）与整体关单（#47）均不在本路径授权内。',
  }
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0

function makeTreeWritableForRemoval(targetPath) {
  let stat
  try {
    stat = fs.lstatSync(targetPath)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) return
  if (!stat.isDirectory()) return
  if ((stat.mode & 0o700) !== 0o700) {
    try { fs.chmodSync(targetPath, 0o700) } catch {}
  }
  let names
  try {
    names = fs.readdirSync(targetPath)
  } catch {
    return
  }
  for (const name of names) {
    makeTreeWritableForRemoval(path.join(targetPath, name))
  }
}

function safeRemoveDir(dir) {
  if (typeof dir !== 'string' || dir === '') return
  try {
    makeTreeWritableForRemoval(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup; never mask the primary error.
  }
}

function copyRegularFileNoFollow(srcPath, dstPath, expectedStat) {
  let srcFd = null
  let dstFd = null
  try {
    srcFd = fs.openSync(srcPath, fs.constants.O_RDONLY | O_NOFOLLOW)
    const fdStat = fs.fstatSync(srcFd)
    if (!fdStat.isFile() || fdStat.dev !== expectedStat.dev || fdStat.ino !== expectedStat.ino) {
      throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '复跑源文件在复制期间发生变化；拒绝复跑。')
    }
    dstFd = fs.openSync(dstPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600)
    const buf = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const read = fs.readSync(srcFd, buf, 0, buf.length, null)
      if (read === 0) break
      let written = 0
      while (written < read) {
        written += fs.writeSync(dstFd, buf, written, read - written, null)
      }
    }
    fs.fchmodSync(dstFd, expectedStat.mode & 0o777)
  } finally {
    if (srcFd !== null) try { fs.closeSync(srcFd) } catch {}
    if (dstFd !== null) try { fs.closeSync(dstFd) } catch {}
  }
}

function copyTreeWithoutGit(srcDir, dstDir, dirMode) {
  fs.mkdirSync(dstDir, { mode: 0o700 })
  for (const name of fs.readdirSync(srcDir)) {
    if (name === '.git') continue
    const srcPath = path.join(srcDir, name)
    const dstPath = path.join(dstDir, name)
    const stat = fs.lstatSync(srcPath)
    if (stat.isSymbolicLink()) {
      throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '复跑工作树包含符号链接，拒绝跟随或复制；拒绝复跑。')
    }
    if (stat.isDirectory()) {
      copyTreeWithoutGit(srcPath, dstPath, stat.mode & 0o777)
    } else if (stat.isFile()) {
      copyRegularFileNoFollow(srcPath, dstPath, stat)
    } else {
      throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '复跑工作树包含非常规文件，拒绝复制；拒绝复跑。')
    }
  }
  fs.chmodSync(dstDir, dirMode & 0o777)
}

/**
 * Copy a controlled scene working tree into a fresh disposable physical temp
 * directory for one rerun command: preserves contents and permissions, excludes
 * .git metadata at every depth, never follows symlinks, never shares hardlinks,
 * never writes back, and removes the copy on success, error, or cancellation.
 */
async function withIsolatedRerunCopy(sourceDir, fn) {
  let root = null
  let workDir = null
  try {
    const srcStat = fs.lstatSync(sourceDir)
    if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
      throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '复跑源现场不是受控物理目录；拒绝复跑。')
    }
    const realSource = fs.realpathSync(sourceDir)
    if (realSource !== sourceDir) {
      throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '复跑源现场不是规范物理目录；拒绝复跑。')
    }
    const tmpRoot = fs.realpathSync(os.tmpdir())
    root = fs.mkdtempSync(path.join(tmpRoot, 'ghost-hive-final-rerun-'))
    fs.chmodSync(root, 0o700)
    const realRoot = fs.realpathSync(root)
    const rootStat = fs.lstatSync(realRoot)
    if (realRoot !== root || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '无法建立隔离的复跑物理临时副本；拒绝复跑。')
    }
    const dstDir = path.join(realRoot, 'work')
    copyTreeWithoutGit(realSource, dstDir, srcStat.mode & 0o777)
    const realWork = fs.realpathSync(dstDir)
    const workStat = fs.lstatSync(realWork)
    if (realWork !== dstDir || workStat.isSymbolicLink() || !workStat.isDirectory()) {
      throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '无法建立隔离的复跑物理临时副本；拒绝复跑。')
    }
    workDir = realWork
  } catch (error) {
    if (root) safeRemoveDir(root)
    if (error instanceof FinalCandidateError) throw error
    throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', '无法建立隔离的复跑物理临时副本；拒绝复跑。')
  }
  try {
    return await fn(workDir)
  } finally {
    safeRemoveDir(root)
  }
}

/**
 * A controlled, throwaway preparation scene: a clone of the verified read
 * address. The bound workspace is never touched. After use the scene is deleted;
 * everything needed to rebuild the exact same commits is the recorded scene
 * spec (content-addressed Git evidence), never a temp path.
 */
async function withControlledScene({ exec, env, readUrl, fn }) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ghost-hive-final-scene-'))
  const dir = root + '-repo'
  try {
    await gitOrThrow(exec, root, ['clone', '--quiet', '--no-hardlinks', readUrl, dir], 'CLONE_FAILED', '隔离克隆目标仓失败')
    return await fn(dir)
  } finally {
    safeRemoveDir(root)
    safeRemoveDir(dir)
  }
}

/** Verified push of one exact SHA to one branch through the identity-verified effective push URL; never force. */
async function pushExactSha({ exec, env, sceneDir, pushUrl, branch, sha }) {
  const result = await git(exec, sceneDir, ['push', pushUrl, sha + ':refs/heads/' + branch])
  if (!result.ok) {
    const error = new FinalCandidateError('DELIVERY_PUSH_UNVERIFIED', '递交分支推送结果不确定（' + clip(result.stderr, 300) + '）；只读核对远端，不无证据重写。')
    error.phase = 'push'
    throw error
  }
}

/** True when sha is an ancestor of (or equal to) descendant, proved inside the scene. */
async function isAncestor(exec, sceneDir, sha, descendant) {
  const result = await git(exec, sceneDir, ['merge-base', '--is-ancestor', sha, descendant])
  if (result.ok) return true
  if (result.code === 1) return false
  throw new FinalCandidateError('LINEAGE_UNREADABLE', '无法核对递交链祖先关系；待核实。')
}

/**
 * Rebuild the recorded delivery commit inside a scene from its spec (identical
 * Git evidence yields the identical content-addressed SHA). Returns the rebuilt
 * SHA; the caller compares it against the recorded headCommit.
 */
async function rebuildDeliveryCommit({ exec, env, sceneDir, iteration, spec }) {
  if (spec.kind === 'head') {
    const present = await git(exec, sceneDir, ['rev-parse', '--verify', '--quiet', spec.integrationHead + '^{commit}'])
    if (!present.ok) throw new FinalCandidateError('SCENE_REBUILD_FAILED', '固定候选提交 ' + spec.integrationHead + ' 在隔离现场中不可用；只读待核实。')
    return spec.integrationHead
  }
  await gitOrThrow(exec, sceneDir, ['checkout', '--quiet', '-b', 'delivery-rebuild', spec.targetTip], 'SCENE_REBUILD_FAILED', '无法检出登记的目标 tip')
  const trial = await git(exec, sceneDir, ['-c', 'user.name=Ghost Hive Delivery', '-c', 'user.email=hive-delivery@localhost', 'merge', '--no-ff', '--no-edit', spec.integrationHead])
  if (!trial.ok) throw new FinalCandidateError('SCENE_REBUILD_FAILED', '按登记的相同证据重建试合并失败：' + clip(trial.stderr, 200))
  for (const resolution of spec.resolutions) {
    if (resolution.mode === 'theirs') await gitOrThrow(exec, sceneDir, ['checkout', '--theirs', '--', resolution.path], 'SCENE_REBUILD_FAILED', '重建解决失败：' + resolution.path)
    else if (resolution.mode === 'ours') await gitOrThrow(exec, sceneDir, ['checkout', '--ours', '--', resolution.path], 'SCENE_REBUILD_FAILED', '重建解决失败：' + resolution.path)
    else if (resolution.mode === 'manual') fs.writeFileSync(path.join(sceneDir, resolution.path), resolution.content)
    await gitOrThrow(exec, sceneDir, ['add', '--', resolution.path], 'SCENE_REBUILD_FAILED', '重建登记解决失败：' + resolution.path)
  }
  const rebuildEnv = spec.committedAt ? { ...env, GIT_COMMITTER_DATE: spec.committedAt, GIT_AUTHOR_DATE: spec.committedAt } : env
  await gitOrThrow(exec, sceneDir, ['-c', 'user.name=Ghost Hive Delivery', '-c', 'user.email=hive-delivery@localhost', 'commit', '--no-edit'], 'SCENE_REBUILD_FAILED', '重建提交失败', rebuildEnv)
  return gitOrThrow(exec, sceneDir, ['rev-parse', 'HEAD'], 'SCENE_REBUILD_FAILED', '无法读取重建提交')
}

/**
 * Assemble or refresh ONE final delivery candidate for one repository of a
 * multi-issue single-repo or cross-repo iteration (T36; Q59-Q61, Q63, Q111,
 * Q114's integration-branch path).
 *
 * Fixed head first: every merge registration of this iteration must be 'merged'
 * and the remote integration branch must sit exactly at the pinned
 * iteration.integrationCommit — a pending merge or a moved head refuses with
 * zero writes. The delivered version is pinned by exact SHA on a dedicated
 * delivery branch bound to this iteration and repository (the moving
 * integration branch is never the PR head); the same PR number is kept across
 * re-checks: updates fast-forward, or build an honest merge bridge, never force.
 *
 * Evidence comes only from the trusted recorded chain (#19 plan/ledger, #40 PR
 * registrations, #41 protected merges, #42 settlements, #76 reviewEvidenceGate
 * at the exact SHA): out-of-plan or cancelled integration results block
 * explicitly instead of counting silently. Valid evidence is reused; a
 * target-branch advance is measured with real Git diffs (NUL-separated paths)
 * and only the affected combinations re-run; conflicts are handled only through
 * caller-explicit resolutions ('theirs' or exact content always; 'ours' only
 * with recorded authorization), never by overwriting the other side silently.
 *
 * Re-entry: when nothing changed the call stays idempotent. When the target
 * moved, the integration head advanced, review evidence became stale (#76), or
 * joint coverage shifted, the old candidate IMMEDIATELY loses usability
 * (stale + history trace) and the same unique record is re-checked by actual
 * impact and updated in place. A lost create stays pending-verification;
 * recovery is read-only, or rebuilds the identical commit from the recorded
 * scene spec — never a second create, never a guess.
 *
 * The single write path is the identity-verified effective push URL (#40
 * discipline) plus the injected adapter's create/read/find/inspectRemoteHead;
 * the formal target is always the bound repository's configured dev branch and
 * can never be overridden by the caller. Per-repo candidates stay individually
 * checkable; missing or unprovable joint evidence keeps complete=false.
 */
export async function assembleFinalCandidate({
  space,
  intake,
  repoKey,
  intakeStore,
  iterationStore,
  mergeStore,
  reviewStore,
  executionStore,
  prStore,
  settleStore,
  candidateStore,
  prAdapter,
  exec = execFileAsync,
  env = process.env,
  targetBranch = null,
  jointSource = null,
  conflictResolutions = null,
  reworkStore = null,
  repairStore = null,
  mainSettleStore = null,
  resolveTestCommand = null,
  runIsolatedTest = runIsolatedReviewTest,
  signal = null,
}) {
  if (!candidateStore || typeof candidateStore.register !== 'function') throw new FinalCandidateError('CANDIDATE_STORE_REQUIRED', '缺少最终交付候选登记存储。')
  if (!iterationStore || typeof iterationStore.find !== 'function') throw new FinalCandidateError('ITERATION_STORE_REQUIRED', '缺少迭代集成分支登记存储。')
  if (!mergeStore || typeof mergeStore.listByIteration !== 'function') throw new FinalCandidateError('MERGE_STORE_REQUIRED', '缺少受保护合并登记存储。')
  if (!intakeStore || typeof intakeStore.getTakeover !== 'function') throw new FinalCandidateError('INTAKE_STORE_REQUIRED', '缺少可信父子台账（intake store）。')
  if (!reviewStore || typeof reviewStore.getByExecution !== 'function') throw new FinalCandidateError('REVIEW_STORE_REQUIRED', '缺少独立审查登记存储。')
  if (!executionStore || typeof executionStore.getById !== 'function') throw new FinalCandidateError('EXECUTION_STORE_REQUIRED', '缺少执行登记存储。')
  if (!prStore || typeof prStore.findByExecutionCandidate !== 'function') throw new FinalCandidateError('PR_STORE_REQUIRED', '缺少执行 PR 登记存储。')
  if (!settleStore || typeof settleStore.findByMerge !== 'function') throw new FinalCandidateError('SETTLE_STORE_REQUIRED', '缺少关单登记存储。')
  if (!prAdapter || typeof prAdapter.create !== 'function' || typeof prAdapter.read !== 'function' || typeof prAdapter.find !== 'function'
    || typeof prAdapter.inspectRemoteHead !== 'function' || typeof prAdapter.update !== 'function') {
    throw new FinalCandidateError('PR_ADAPTER_REQUIRED', '缺少注入的最终 PR 适配器（create/read/find/inspectRemoteHead/update；真实宿主复用 #40 的 gh 执行 PR 适配器，夹具用合成 CLI）。')
  }
  if (typeof repoKey !== 'string' || repoKey.trim() === '') throw new FinalCandidateError('REPO_KEY_REQUIRED', '必须显式指定要生成候选的仓库 repoKey。')

  const main = mainIssueIdentity(intake)
  const issueRepo = resolveIssueRepo(space, { repoKey })
  const identity = { host: String(issueRepo.remote?.host ?? '').toLowerCase(), owner: String(issueRepo.remote?.owner ?? '').toLowerCase(), repo: String(issueRepo.remote?.repo ?? '').toLowerCase() }
  if (!identity.host || !identity.owner || !identity.repo) throw new FinalCandidateError('REPO_NOT_BOUND', '空间「' + (space?.name ?? space?.id) + '」的仓库绑定缺少远端身份；不能生成最终交付候选。')

  const repoWorkspace = canonical(issueRepo.workspacePath)
  if (!repoWorkspace) throw new FinalCandidateError('WORKTREE_MISSING', '空间绑定工作区不存在：' + issueRepo.workspacePath)
  const common = await gitOrThrow(exec, repoWorkspace, ['rev-parse', '--git-common-dir'], 'REPO_UNVERIFIED', '无法读取绑定工作区的公共 Git 目录')
  const repoIdentity = canonical(path.resolve(repoWorkspace, common))

  const iteration = iterationStore.find({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoIdentity })
  if (!iteration) throw new FinalCandidateError('ITERATION_NOT_FOUND', '主单 ' + main.key + '#' + main.number + ' 在 ' + (repoIdentity ?? repoWorkspace) + ' 没有已登记的迭代；没有集成分支，不递交。')
  if (iteration.status !== 'active') throw new FinalCandidateError('ITERATION_NOT_ACTIVE', '迭代登记 ' + iteration.id + ' 状态为 ' + iteration.status + '；不递交。')

  const formalTarget = resolveFormalTarget(issueRepo, targetBranch)
  if (!formalTarget) throw new FinalCandidateError('TARGET_BRANCH_REQUIRED', '仓库 ' + repoKey + ' 未配置正式目标分支（devBranch）。')
  if (formalTarget === iteration.branch) throw new FinalCandidateError('FORMAL_TARGET_REFUSED', '目标分支 ' + formalTarget + ' 就是本轮集成分支；最终 PR 必须指向正式目标分支。')

  // Read-side identity (#41 gate) before any ls-remote/clone, and write-side effective
  // push URL (#40 discipline) before any push can happen: every resolved address must
  // name the bound repository, otherwise ZERO writes.
  const readUrl = await assertBoundReadUrl({ exec, worktreePath: repoWorkspace, repoBinding: issueRepo })
  const remoteName = issueRepo.remote?.name ?? 'origin'
  const pushUrls = await assertEffectivePushUrl({ exec, worktreePath: repoWorkspace, remoteName, repoBinding: issueRepo })
  const pushUrl = pushUrls[0]
  const deliveryBranch = deliveryBranchOf(iteration.branch)

  return withCandidateLock(String(repoKey).toLowerCase() + ' ' + String(main.key).toLowerCase() + ' ' + String(main.number), async () => {
    // Trusted root from the ledger — never from the caller's parameter object alone.
    const trusted = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
    if (!trusted) throw new FinalCandidateError('SCOPE_NOT_TRUSTED', '主单 ' + intake.repoKey + '#' + intake.number + ' 没有可信父子台账记录；不据参数生成交付候选，零远端调用。')
    if (trusted.takeover?.state !== 'taken-over') throw new FinalCandidateError('SCOPE_CANCELLED', '主单 ' + intake.repoKey + '#' + intake.number + ' 的接管范围为 ' + (trusted.takeover?.state ?? '未知') + '；零写。')
    if (trusted.spaceId !== space.id) throw new FinalCandidateError('SCOPE_DRIFT', '台账主单属于空间 ' + trusted.spaceId + '，与本次 ' + space.id + ' 不一致；拒绝误递交。')
    if (trusted.scope && typeof trusted.scope === 'object' && trusted.scope.state === 'cancelled') throw new FinalCandidateError('SCOPE_CANCELLED', '主单 ' + intake.repoKey + '#' + intake.number + ' 的 scope.state=cancelled；零写。')

    // The unique formal integration head must be fixed: remote integration branch exactly at
    // the pinned registration commit, and every merge of this iteration settled as 'merged'.
    const head = await readRemoteTip({ exec, worktreePath: repoWorkspace, remote: readUrl, branch: iteration.branch })
    if (!head.exists || head.sha !== iteration.integrationCommit) {
      throw new FinalCandidateError('INTEGRATION_HEAD_NOT_FIXED', '唯一正式集成头未固定：远端 ' + iteration.branch + ' 当前为 ' + (head.sha ?? '不存在') + '，登记固定头为 ' + iteration.integrationCommit + '；不递交。')
    }
    const allRepoMerges = mergeStore.listByIteration(iteration.id).filter(item => item.repoKey === repoKey)
    const pendingMerge = allRepoMerges.find(item => item.status !== 'merged')
    if (pendingMerge) throw new FinalCandidateError('INTEGRATION_HEAD_NOT_FIXED', '迭代 ' + iteration.id + ' 的合并登记 ' + pendingMerge.id + ' 状态为 ' + pendingMerge.status + '；唯一正式集成头固定前不生成最终 PR。')
    // #215: a post-delivery incremental repair produces a NEW merge for the same issue on the same
    // iteration. Only the latest merged candidate per issue is the effective delivery chain; earlier
    // merge records stay append-only audit/history and must not be compared against the new review.
    const latestByIssue = new Map()
    for (const item of allRepoMerges) latestByIssue.set(item.issueKey ?? item.executionId, item)
    const merges = [...latestByIssue.values()]
    if (merges.length === 0) throw new FinalCandidateError('NOTHING_TO_DELIVER', '迭代 ' + iteration.id + ' 在 ' + repoKey + ' 没有已集成的执行候选；没有可递交内容。')

    const existing = candidateStore.findByIterationRepo(iteration.id, repoKey)
    // #215: after a post-delivery joint failure the responsible repo may have ONE active incremental
    // repair whose independently reviewed candidate is newer than the delivered final candidate. That
    // old final PR is already merged and must stay untouched, so the repair publishes a NEW final PR
    // on a NEW delivery branch. This is strictly limited to: active repair + passed re-review matching
    // the latest merged source + changed candidate + an already-delivered old final candidate.
    let repairPlan = null
    if (repairStore && typeof repairStore.list === 'function' && mainSettleStore && typeof mainSettleStore.getActiveByRepo === 'function'
      && existing?.status === 'prepared' && existing.pr) {
      const oldDelivery = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
      if (oldDelivery?.status === 'delivered' && oldDelivery.candidateId === existing.id) {
        for (const repair of repairStore.list()) {
          if (repair.spaceId !== space.id || repair.mainKey !== main.key || repair.mainNumber !== main.number || repair.repoKey !== repoKey) continue
          if (repair.status !== 'review-passed') continue
          const reviewedCommit = repair.candidate?.commit ?? null
          if (!reviewedCommit || reviewedCommit === repair.original?.candidateCommit) continue
          const reviewed = reviewStore.getById?.(repair.review?.reviewId) ?? null
          if (!reviewed || reviewed.status !== 'passed' || reviewed.currentCandidate?.commit !== reviewedCommit || reviewed.id !== repair.review?.reviewId) continue
          const repairIssueKey = reviewed.issueKey ?? null
          const latestMerge = merges.find(item => item.issueKey === repairIssueKey)
          if (!latestMerge || latestMerge.candidateCommit !== reviewedCommit || latestMerge.executionId !== reviewed.executionId) continue
          const oldSource = (existing.sources ?? []).find(item => item.issueKey === repairIssueKey)
          if (!oldSource || oldSource.candidateCommit === reviewedCommit) continue
          repairPlan = {
            repairId: repair.id, repair, issueKey: repairIssueKey, reviewedCommit,
            oldDeliveryId: oldDelivery.id, oldCandidateId: existing.id, oldPr: { number: existing.pr.number, url: existing.pr.url },
            newHeadBranch: existing.headBranch + '-repair-' + String(repair.id).replace(/^pd-repair-/, '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12),
          }
          break
        }
      }
    }
    const mainRef = main.key + '#' + main.number
    const title = '[最终交付候选] ' + mainRef + ' -> ' + formalTarget + '（' + identity.owner + '/' + identity.repo + '）'

    /**
     * Finish a same-number update for the ACTUAL pinned SHA: read back the exact head, sync the
     * body through the minimal PATCH when it provably does not match (persisting the planned
     * body first), and only then mark the record synced. Never creates, never pushes.
     */
    const finalizeSameNumberUpdate = async (record, pushedSha, finalBody, extra) => {
      const read = async () => prAdapter.read({ ...requestOf(record), number: record.pr.number })
      let readback = await read()
      let verified = verifyPrReadback(readback, {
        number: record.pr.number, host: identity.host, owner: identity.owner, repo: identity.repo,
        baseBranch: formalTarget, headBranch: deliveryBranch, candidateCommit: pushedSha,
      })
      const remoteBody = typeof readback.body === 'string' ? readback.body : null
      // Persist the ACTUAL new SHA, the target and the body to be written BEFORE any further
      // remote write: if the PATCH response is lost, the record already names the remote truth
      // (new head) and the planned body, and re-entry reconciles read-only instead of
      // misjudging a landed push as divergence.
      const persistCore = extraMutate => candidateStore.update(record.id, next => {
        next.headCommit = pushedSha
        next.body = finalBody
        next.title = title
        next.prReadback = verified
        next.stale = false
        next.pendingPush = null
        next.planFingerprint = planFingerprintOf(trusted)
        next.lastError = null
        if (extra) extra(next)
        if (extraMutate) extraMutate(next)
      })
      if (remoteBody === finalBody) {
        const updated = persistCore(next => {
          next.bodySync = 'synced'
          next.pendingBody = null
          next.lastWritePhase = null
        })
        const withHistory = pushHistory(candidateStore, updated.id, 'rechecked', '现场变化已按实际影响核对并更新固定候选 ' + short(pushedSha) + '；同一 PR #' + record.pr.number + ' 保持，正文已一致。')
        return { record: withHistory, created: false, rechecked: true }
      }
      const planned = persistCore(next => {
        next.bodySync = 'pending-verification'
        next.pendingBody = finalBody
        next.lastWritePhase = 'metadata'
      })
      pushHistory(candidateStore, planned.id, 'body-update-planned', '同一 PR #' + record.pr.number + '（目标 ' + formalTarget + '）正文待更新 → 实际固定 ' + short(pushedSha) + '。')
      try {
        await prAdapter.update({ ...requestOf(record), number: record.pr.number, title, body: finalBody })
      } catch (error) {
        markAttempt(candidateStore, record.id, error)
        if (error?.phase === 'auth') {
          candidateStore.update(record.id, next => { next.lastWritePhase = record.lastWritePhase })
          throw new FinalCandidateError(error.code ?? 'PR_BODY_UPDATE_FAILED', '正文更新前置校验失败：' + clip(error?.message ?? error, 300))
        }
        throw new FinalCandidateError('PR_BODY_UPDATE_UNKNOWN', '同一 PR 正文更新结果未知；新候选/目标/应写正文已持久并失去可使用性，重入先只读观察原号，不重复写。')
      }
      readback = await read()
      verified = verifyPrReadback(readback, {
        number: record.pr.number, host: identity.host, owner: identity.owner, repo: identity.repo,
        baseBranch: formalTarget, headBranch: deliveryBranch, candidateCommit: pushedSha,
      })
      if (typeof readback.body !== 'string' || readback.body !== finalBody) {
        candidateStore.update(record.id, next => { next.lastWritePhase = record.lastWritePhase })
        throw new FinalCandidateError('PR_BODY_UPDATE_UNVERIFIED', '正文更新读回不匹配；保持待核实，旧正文不得视为新验证。')
      }
      const updated = candidateStore.update(record.id, next => {
        next.bodySync = 'synced'
        next.pendingBody = null
        next.prReadback = verified
        next.lastWritePhase = null
      })
      pushHistory(candidateStore, updated.id, 'body-updated', '同一 PR #' + record.pr.number + ' 正文已更新并读回核验，指向实际固定候选 ' + short(pushedSha) + '。')
      const withHistory = pushHistory(candidateStore, updated.id, 'rechecked', '现场变化已按实际影响核对并更新固定候选 ' + short(pushedSha) + '；同一 PR #' + record.pr.number + ' 保持。')
      return { record: withHistory, created: false, rechecked: true }
    }

    const requestOf = (record) => ({
      // The controlled clone owns the candidate objects, not the account route.
      repoPath: repoWorkspace,
      worktreePath: repoWorkspace,
      host: identity.host,
      owner: identity.owner,
      repo: identity.repo,
      head: record.headBranch,
      base: formalTarget,
      candidateCommit: record.headCommit,
      title: record.title,
      body: record.body,
      remoteName,
      originUrl: issueRepo.remote?.url ?? null,
      pushUrl,
    })

    // Once the active delivery for THIS exact final candidate is verified delivered, assembling again
    // is a read-only idempotent check: never rebuild onto a target tip that already contains the
    // candidate's own merge and never touch the merged PR. New repairs are handled by repairPlan above.
    if (!repairPlan && !existing?.pendingRepair && existing?.status === 'prepared' && existing.pr && mainSettleStore && typeof mainSettleStore.getActiveByRepo === 'function') {
      const delivered = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
      if (delivered?.status === 'delivered' && delivered.candidateId === existing.id && delivered.approval?.candidateCommit === existing.headCommit) {
        const observed = await prAdapter.read({ ...requestOf(existing), number: existing.pr.number })
        const verified = verifyPrReadback(observed, {
          number: existing.pr.number, host: identity.host, owner: identity.owner, repo: identity.repo,
          baseBranch: formalTarget, headBranch: existing.headBranch, candidateCommit: existing.headCommit,
        })
        const record = candidateStore.update(existing.id, next => { next.prReadback = verified; next.lastError = null })
        return { record, created: false, rechecked: false, alreadyDelivered: true }
      }
    }
    const settle = async (record, receipt) => {
      const readExpected = {
        number: receipt.number,
        host: identity.host,
        owner: identity.owner,
        repo: identity.repo,
        baseBranch: formalTarget,
        headBranch: record.headBranch,
        candidateCommit: record.headCommit,
      }
      let readback = null
      try {
        readback = await prAdapter.read({ ...requestOf(record), number: receipt.number })
      } catch (error) {
        markAttempt(candidateStore, record.id, error)
        throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', '已收到创建回执但读回失败（' + clip(error?.message ?? error, 200) + '）；该版本保持待核实，重试只会只读远端，不会重复创建。')
      }
      let verified
      try {
        verified = verifyPrReadback(readback, readExpected)
      } catch (error) {
        markAttempt(candidateStore, record.id, error)
        throw error
      }
      const settledRecord = candidateStore.update(record.id, next => {
        next.status = 'prepared'
        next.pr = { number: receipt.number, url: receipt.url.trim() }
        next.prReadback = verified
        next.lastError = null
      })
      return { record: settledRecord, created: true }
    }

    if (existing?.status === 'prepared' && existing.pendingPush) {
      const plan = existing.pendingPush
      const liveTarget = await readRemoteTip({ exec, worktreePath: repoWorkspace, remote: readUrl, branch: formalTarget })
      const snapshot = plan.snapshot
      if (!snapshot || plan.number !== existing.pr.number || plan.targetBranch !== formalTarget
        || liveTarget.sha !== plan.targetTip || planFingerprintOf(trusted) !== plan.planFingerprint
        || iteration.integrationCommit !== plan.integrationHead) {
        throw new FinalCandidateError('FINAL_PUSH_SCENE_CHANGED', '待核实的推送与当前目标、计划或集成登记不符。保留原号与写入记录，待核实。')
      }
      const remoteDelivery = await readRemoteTip({ exec, worktreePath: repoWorkspace, remote: readUrl, branch: deliveryBranch })
      if (remoteDelivery.sha === plan.newHeadCommit) {
        const liveJoint = await evaluateJointCoverage({ jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey, headCommit: plan.newHeadCommit, planRepoKeys: planScopeOf(trusted).repoKeys })
        const reviewsStillUsable = snapshot.sources.every(source => reviewEvidenceGate(reviewStore.getByExecution(source.executionId), { candidate: source.candidateCommit }).usable)
        const reworkStillUsable = snapshot.sources.every(source => reworkGateFor({ reworkStore, space, main, issueKey: source.issueKey, evidenceIds: reworkEvidenceIdsOf(source) }).allowed)
        if (!reviewsStillUsable || !reworkStillUsable || JSON.stringify(liveJoint) !== JSON.stringify(snapshot.joint)) {
          throw new FinalCandidateError('FINAL_PUSH_SCENE_CHANGED', '已观察到推送落地，但审查或联调证据已变化；保持待核实。')
        }
        pushHistory(candidateStore, existing.id, 'push-confirmed', '只读核对原 PR 的递交分支已指向计划的新候选。')
        return await finalizeSameNumberUpdate(existing, plan.newHeadCommit, plan.body, next => Object.assign(next, snapshot))
      }
      if (!remoteDelivery.exists || remoteDelivery.sha === plan.oldHeadCommit) {
        throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', '尚未读回计划中的新候选。保留同一 PR 与待核实记录，只读观察。')
      }
      throw new FinalCandidateError('FINAL_PR_DIVERGED', '远端递交分支与预期候选不一致；保持待人工核对。')
    }

    // A pending body sync may only be confirmed while THIS ROUND's scene is unchanged: a
    // shifted target/plan/integration head must re-check by impact, never return a stale-usable
    // version on the strength of a matching body alone.
    let bodySceneShifted = existing?.status === 'prepared' && (() => {
      return planFingerprintOf(trusted) !== existing.planFingerprint
        || iteration.integrationCommit !== existing.integrationHead
    })()
    if (!bodySceneShifted && existing?.status === 'prepared' && existing.bodySync === 'pending-verification') {
      const liveTip = await readRemoteTip({ exec, worktreePath: repoWorkspace, remote: readUrl, branch: formalTarget })
     if (!liveTip.exists || liveTip.sha !== existing.targetTip) bodySceneShifted = true
      if (!bodySceneShifted) {
        const currentJoint = await evaluateJointCoverage({ jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey, headCommit: existing.headCommit, planRepoKeys: planScopeOf(trusted).repoKeys })
        bodySceneShifted = JSON.stringify(currentJoint) !== JSON.stringify(existing.joint)
          || existing.sources.some(source => !reviewEvidenceGate(reviewStore.getByExecution(source.executionId), { candidate: source.candidateCommit }).usable)
          || existing.sources.some(source => !reworkGateFor({ reworkStore, space, main, issueKey: source.issueKey, evidenceIds: reworkEvidenceIdsOf(source) }).allowed)
      }
    }
    if (existing?.status === 'prepared' && existing.bodySync === 'pending-verification' && !bodySceneShifted) {
      // A same-number metadata update was attempted and its outcome is unknown. Observe the
      // ORIGINAL PR number read-only first: if the remote body already matches what was
      // planned, confirm without rewriting; if it provably does not match, retry the PATCH
      // once (never create/push); if it cannot be proven either way, stay pending.
      const observed = await prAdapter.read({ ...requestOf(existing), number: existing.pr.number })
      const observedVerified = verifyPrReadback(observed, {
        number: existing.pr.number, host: identity.host, owner: identity.owner, repo: identity.repo,
        baseBranch: formalTarget, headBranch: existing.headBranch, candidateCommit: existing.headCommit,
      })
      const remoteBody = typeof observed.body === 'string' ? observed.body : null
      const plannedBody = existing.pendingBody ?? existing.body
      if (remoteBody !== null && remoteBody === plannedBody) {
        const confirmed = candidateStore.update(existing.id, next => {
          next.bodySync = 'synced'
          next.pendingBody = null
          next.prReadback = observedVerified
          next.lastWritePhase = null
          next.lastError = null
        })
        const withEvent = pushHistory(candidateStore, confirmed.id, 'body-sync-confirmed', '失联更新回执经只读观察同一 PR #' + existing.pr.number + ' 确认：远端正文与固定候选一致；未发生第二次写。')
        return { record: withEvent, created: false, rechecked: false }
      }
      if (remoteBody !== null) {
        candidateStore.update(existing.id, next => { next.lastWritePhase = 'metadata' })
        try {
          await prAdapter.update({ ...requestOf(existing), number: existing.pr.number, title: existing.title, body: plannedBody })
        } catch (error) {
          markAttempt(candidateStore, existing.id, error)
          candidateStore.update(existing.id, next => { next.lastWritePhase = 'metadata' })
          if (error?.phase === 'auth') throw new FinalCandidateError(error.code ?? 'PR_BODY_UPDATE_FAILED', '正文更新前置校验失败：' + clip(error?.message ?? error, 300))
          throw new FinalCandidateError('PR_BODY_UPDATE_UNKNOWN', '正文更新结果仍未知；保持待核实，继续只读观察原号。')
        }
        const after = await prAdapter.read({ ...requestOf(existing), number: existing.pr.number })
        const afterVerified = verifyPrReadback(after, {
          number: existing.pr.number, host: identity.host, owner: identity.owner, repo: identity.repo,
          baseBranch: formalTarget, headBranch: existing.headBranch, candidateCommit: existing.headCommit,
        })
        if (typeof after.body !== 'string' || after.body !== plannedBody) {
          throw new FinalCandidateError('PR_BODY_UPDATE_UNVERIFIED', '正文更新读回不匹配；保持待核实，旧正文不得视为新验证。')
        }
        const synced = candidateStore.update(existing.id, next => {
          next.bodySync = 'synced'
          next.pendingBody = null
          next.prReadback = afterVerified
          next.lastWritePhase = null
          next.lastError = null
        })
        pushHistory(candidateStore, synced.id, 'body-updated', '同一 PR #' + existing.pr.number + ' 正文经重试更新并读回核验。')
        return { record: synced, created: false, rechecked: false }
      }
      // Body unreadable: cannot prove anything — stay conservative.
      markAttempt(candidateStore, existing.id, { code: 'PR_BODY_UNPROVABLE' })
      throw new FinalCandidateError('PR_BODY_UNPROVABLE', '远端正文不可读，无法证明是否已更新；保持待核实，只读观察原号。')
    }

    if (existing?.status === 'prepared' && !existing.pendingRepair) {
      // Re-entry: detect every change that could invalidate the pinned version — integration
      // head, target tip, review evidence (#76), joint coverage, and trusted-plan membership
      // or cancellations. No change stays idempotent; any change immediately makes the old
      // candidate unusable (stale + history) and falls through to a by-impact re-check that
      // keeps the same PR identity.
      const changes = []
      if (iteration.integrationCommit !== existing.integrationHead) {
        changes.push('集成头推进：登记 ' + short(existing.integrationHead) + ' → 当前 ' + short(iteration.integrationCommit))
      }
      const liveTarget = await readRemoteTip({ exec, worktreePath: repoWorkspace, remote: readUrl, branch: formalTarget })
      if (!liveTarget.exists) changes.push('目标分支 ' + formalTarget + ' 已不存在')
      else if (liveTarget.sha !== existing.targetTip) changes.push('目标分支前进：' + short(existing.targetTip) + ' → ' + short(liveTarget.sha))
      for (const source of existing.sources) {
        const review = reviewStore.getByExecution(source.executionId)
        const gate = reviewEvidenceGate(review, { candidate: source.candidateCommit })
        if (!gate.usable) changes.push(source.issueKey + ' 审查证据不可用（' + clip(gate.reason, 120) + '）')
        const rework = reworkGateFor({ reworkStore, space, main, issueKey: source.issueKey, evidenceIds: reworkEvidenceIdsOf(source) })
        if (!rework.allowed) changes.push(source.issueKey + ' 返工证据不可用（' + clip(rework.reasons.join('；'), 120) + '）')
      }
      if (planFingerprintOf(trusted) !== existing.planFingerprint) {
        changes.push('可信根计划成员或取消状态变化')
      }
      let jointShift = false
      try {
        const reeval = await evaluateJointCoverage({ jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey, headCommit: existing.headCommit, planRepoKeys: planScopeOf(trusted).repoKeys })
        jointShift = jointCoverageSnapshot(reeval) !== jointCoverageSnapshot(existing.joint)
      } catch {
        jointShift = true
      }
      if (jointShift) changes.push('联调覆盖或已登记约定变化')
      if (changes.length === 0) {
        // Idempotent: the remote PR must still carry exactly the pinned version.
        const readback = await prAdapter.read({ ...requestOf(existing), number: existing.pr.number })
        const verified = verifyPrReadback(readback, {
          number: existing.pr.number, host: identity.host, owner: identity.owner, repo: identity.repo,
          baseBranch: formalTarget, headBranch: existing.headBranch, candidateCommit: existing.headCommit,
        })
        const confirmed = candidateStore.update(existing.id, next => { next.prReadback = verified })
        return { record: confirmed, created: false, rechecked: false }
      }
      candidateStore.update(existing.id, next => { next.stale = true })
      pushHistory(candidateStore, existing.id, 'superseded', changes.join('；'))
    }

    if (existing?.status === 'pending-verification') {
      // The single create may already have landed: read-only recovery first, never re-create.
      if (existing.pr) return { record: (await settle(existing, existing.pr)).record, created: false }
      const matches = await prAdapter.find(requestOf(existing))
      const exact = matches.filter(item => item.headRefName === existing.headBranch && item.baseRefName === formalTarget)
      if (exact.length === 1) return { record: (await settle(existing, { number: exact[0].number, url: exact[0].url })).record, created: false }
      if (exact.length > 1) {
        markAttempt(candidateStore, existing.id, { code: 'FINAL_PR_REMOTE_AMBIGUOUS' })
        throw new FinalCandidateError('FINAL_PR_REMOTE_AMBIGUOUS', '远端按递交分支检索到多个最终 PR；保持待核实，不猜测、不重复创建。')
      }
      if (existing.lastWritePhase !== 'push') {
        markAttempt(candidateStore, existing.id, { code: 'FINAL_PR_UNVERIFIED_PENDING' })
        throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', '该候选有待核实记录（上次停止于 ' + (existing.lastWritePhase ?? '未知') + ' 阶段，创建可能已落地但尚未可见）；只读恢复中，不重复创建。')
      }
      // Known push-phase stop: the previous push may or may not have landed. Recovery builds a
      // fresh controlled scene (the recorded temp path is long gone), re-pushes the exact
      // recorded SHA through the adapter, and performs the FIRST create — the remote has no PR
      // for this branch (find() above was empty), so this never creates a second PR. If the
      // recorded commit cannot be reproduced from identical Git evidence, stay read-only.
      try {
        return await withControlledScene({ exec, env, readUrl, fn: async (sceneDir) => {
          const sha = await rebuildDeliveryCommit({ exec, env, sceneDir, iteration, spec: existing.scene })
          if (sha !== existing.headCommit) throw new FinalCandidateError('SCENE_REBUILD_MISMATCH', '按相同 Git 证据重建得到 ' + sha + '，与登记候选 ' + existing.headCommit + ' 不一致；保持只读待核实。')
          const remoteHead = await readRemoteTip({ exec, worktreePath: sceneDir, remote: readUrl, branch: existing.headBranch })
          if (remoteHead.exists && remoteHead.sha !== existing.headCommit) {
            throw new FinalCandidateError('FINAL_PR_REMOTE_HEAD_DIVERGED', '远端递交分支当前为 ' + remoteHead.sha + '，与固定候选 ' + existing.headCommit + ' 不一致；保持待核实，不无证据重写。')
          }
          candidateStore.update(existing.id, next => { next.lastWritePhase = 'create' })
          let receipt
          try {
            receipt = await prAdapter.create({ ...requestOf(existing), worktreePath: sceneDir })
          } catch (error) {
            markAttempt(candidateStore, existing.id, error)
            if (error?.phase === 'auth') {
              candidateStore.update(existing.id, next => { next.lastWritePhase = existing.lastWritePhase })
              throw new FinalCandidateError(error.code ?? 'FINAL_PR_CREATION_FAILED', '递交前置校验失败：' + clip(error?.message ?? error, 500))
            }
            throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', '递交结果未知（' + clip(error?.message ?? error, 200) + '）；保持待核实，先只读核对远端。')
          }
          return { record: (await settle(existing, receipt)).record, created: false }
        } })
      } catch (error) {
        if (error instanceof FinalCandidateError) throw error
        throw error
      }
    } else if (existing && existing.status !== 'prepared') {
      throw new FinalCandidateError('CANDIDATE_STATE_UNKNOWN', '候选登记 ' + existing.id + ' 状态异常：' + existing.status + '。')
    }

    // ---- Evidence aggregation from the trusted recorded chain, filtered by the trusted plan. ----
    const scope = planScopeOf(trusted)
    const outOfPlan = merges.filter(merge => !scope.items.has(merge.issueKey))
    if (outOfPlan.length > 0) {
      throw new FinalCandidateError('OUT_OF_PLAN_INTEGRATION', '集成成果 ' + outOfPlan.map(merge => merge.issueKey).join(', ') + ' 不在 #19 可信计划的已纳入范围（或已被取消/移出）；不得悄然作为已核实交付，明确阻塞，零写。')
    }
    const sources = []
    const verifiedReviewSources = new Map()
    for (const merge of merges) {
      const item = scope.items.get(merge.issueKey)
      if (merge.spaceId !== space.id || merge.repoKey !== repoKey || merge.issueKey !== item.key || merge.number !== item.number) {
        throw new FinalCandidateError('IDENTITY_CHAIN_MISMATCH', '合并登记 ' + merge.id + ' 与空间/仓库/工单链不一致；拒绝误递交。')
      }
      const execution = executionStore.getById(merge.executionId)
      if (!execution || execution.spaceId !== space.id || execution.issueKey !== merge.issueKey) {
        throw new FinalCandidateError('IDENTITY_CHAIN_MISMATCH', '合并登记 ' + merge.id + ' 的执行登记链不一致；拒绝误递交。')
      }
      const review = reviewStore.getByExecution(merge.executionId)
      if (!review || review.executionId !== merge.executionId || review.spaceId !== space.id || review.issueKey !== merge.issueKey || review.status !== 'passed') {
        throw new FinalCandidateError('EVIDENCE_GAP', '合并登记 ' + merge.id + ' 缺少通过的独立审查登记；证据不全不递交。')
      }
      if (review.mergeAuthorized !== false) throw new FinalCandidateError('MERGE_AUTHORITY_UNEXPECTED', '审查登记异常：本路径要求 mergeAuthorized 恒为 false。')
      const round = review.rounds.at(-1)
      if (!round || round.verdict !== 'pass') throw new FinalCandidateError('EVIDENCE_GAP', '审查登记 ' + review.id + ' 最后一轮未通过；证据不全不递交。')
      if (merge.candidateCommit !== review.currentCandidate?.commit) throw new FinalCandidateError('IDENTITY_CHAIN_MISMATCH', '合并登记 ' + merge.id + ' 的候选与审查登记当前候选不一致；拒绝误递交。')
      // #76 gate at the exact SHA: paused, reverification-marked or candidate-mismatched
      // evidence must not deliver, even if a previous round passed.
      const gate = reviewEvidenceGate(review, { candidate: merge.candidateCommit })
      if (!gate || gate.usable !== true) {
        throw new FinalCandidateError('REVIEW_EVIDENCE_STALE', '审查证据门禁拒绝递交：' + clip(gate?.reason ?? '原因未知', 300))
      }
      const prRecord = prStore.findByExecutionCandidate(execution.id, merge.candidateCommit)
      if (!prRecord || prRecord.status !== 'created' || prRecord.spaceId !== space.id || prRecord.issueKey !== merge.issueKey
        || prRecord.executionId !== execution.id || prRecord.reviewId !== review.id || prRecord.iterationId !== iteration.id) {
        throw new FinalCandidateError('EVIDENCE_GAP', '候选 ' + merge.candidateCommit + ' 没有已核验的执行 PR 登记；证据不全不递交。')
      }
      if (prRecord.verification?.headSha !== merge.candidateCommit) throw new FinalCandidateError('IDENTITY_CHAIN_MISMATCH', '执行 PR 登记的核验 head 与候选不一致；拒绝误递交。')
      const settleRecord = settleStore.findByMerge(merge.id)
      const rework = reworkGateFor({
        reworkStore, space, main, issueKey: merge.issueKey,
        evidenceIds: reworkEvidenceIdsOf({ candidateCommit: merge.candidateCommit, mergeCommit: merge.merge.commit, reviewId: review.id, integrationMergeId: merge.id, executionPrId: merge.executionPrId, settleId: settleRecord?.id ?? null }),
      })
      if (!rework.allowed) throw new FinalCandidateError('DOWNSTREAM_REWORK_STALE', '下游返工证据门禁拒绝递交：' + clip(rework.reasons.join('；'), 300))
      const changedFiles = Array.isArray(merge.checks?.affectedFiles) ? merge.checks.affectedFiles : []
      const rerun = Array.isArray(merge.checks?.rerun) ? merge.checks.rerun : []
      const reused = Array.isArray(merge.checks?.reused) ? merge.checks.reused : []
      const tests = round.tests.map(test => ({ command: test.command, exitCode: test.exitCode }))
      sources.push({
        issueKey: merge.issueKey,
        number: merge.number,
        executionId: merge.executionId,
        reviewId: merge.reviewId,
        executionPrId: merge.executionPrId,
        integrationMergeId: merge.id,
        candidateCommit: merge.candidateCommit,
        mergeCommit: merge.merge.commit,
        changedFiles,
        checks: { rerun, reused },
        review: { id: review.id, round: round.round, verdict: round.verdict, tests },
        settled: settleRecord?.status === 'closed',
      })
      verifiedReviewSources.set(merge.id, { review, roundTests: round.tests })
    }
    sources.sort((a, b) => a.number - b.number)

    // ---- Real Git target-drift check, joint evaluation and delivery all happen inside ONE
    // controlled scene: a freshly resolved commit only exists here, so the verified push and
    // the adapter create run in the same place it was built. The bound workspace stays untouched.
    return await withControlledScene({ exec, env, readUrl, fn: async (sceneDir) => {
      const drift = { changed: false, baseCommit: iteration.baseCommit, targetTip: iteration.baseCommit, advancedFiles: [], conflicted: false, resolvedCommit: null, resolutions: [] }
      const verification = { reused: [], rerun: [] }
      const risks = []
      const targetTip = (await gitOrThrow(exec, sceneDir, ['rev-parse', 'refs/remotes/origin/' + formalTarget], 'TARGET_BRANCH_MISSING', '远端目标分支 ' + formalTarget + ' 不存在')).trim()
      drift.targetTip = targetTip
      drift.changed = targetTip !== iteration.baseCommit

      const rerunCommandsOf = (source) => {
        const commands = []
        const seen = new Set()
        for (const entry of [...source.checks.rerun, ...source.checks.reused, ...source.review.tests]) {
          const command = String(entry.command ?? '').trim()
          if (command === '' || seen.has(command)) continue
          seen.add(command)
          commands.push(command)
        }
        return commands
      }
      const reuseAllOf = (source, reasonPrefix) => {
        for (const entry of source.checks.rerun) verification.reused.push({ command: entry.command, source: source.issueKey + '@' + short(source.mergeCommit), reason: reasonPrefix + '集成时的按影响复验证据原样复用，不重跑。' })
        for (const entry of source.checks.reused) verification.reused.push({ command: entry.command, source: source.issueKey + '@' + short(source.mergeCommit), reason: entry.reason ?? '无文件重叠，原样复用。' })
        for (const test of source.review.tests) verification.reused.push({ command: test.command, source: 'review-' + source.review.id + '-round-' + source.review.round, reason: '独立审查测试证据复用。' })
      }

      let headCommit = iteration.integrationCommit
      let sceneSpec = { kind: 'head', integrationHead: iteration.integrationCommit }
      if (!drift.changed) {
        for (const source of sources) reuseAllOf(source, '目标分支未前进；')
        risks.push('目标分支未前进；全部验证证据复用，未重跑。')
      } else {
        const advancedFiles = parseNulPaths(await gitOrThrow(exec, sceneDir, ['diff', '--name-only', '-z', iteration.baseCommit + '..' + targetTip], 'DIFF_UNREADABLE', '无法读取目标前进的真实差异'))
        drift.advancedFiles = advancedFiles
        await gitOrThrow(exec, sceneDir, ['checkout', '--quiet', '-b', 'delivery-trial', targetTip], 'TRIAL_MERGE_FAILED', '隔离试合并检出失败')
        const trial = await git(exec, sceneDir, ['-c', 'user.name=Ghost Hive Delivery', '-c', 'user.email=hive-delivery@localhost', 'merge', '--no-ff', '--no-edit', iteration.integrationCommit])
        if (!trial.ok) {
          const text = trial.stdout + ' ' + trial.stderr
          if (!/CONFLICT|conflict/i.test(text)) throw new FinalCandidateError('TRIAL_MERGE_FAILED', '隔离试合并失败：' + clip(text, 300))
          drift.conflicted = true
          const conflictEntries = parseNulStatus(await gitOrThrow(exec, sceneDir, ['status', '--porcelain=v1', '-z'], 'CONFLICT_STATE_UNREADABLE', '无法读取冲突现场'))
          const conflicted = conflictEntries.filter(entry => /^(UU|AA|DU|UD|UA|AU|DD)/.test(entry.xy)).map(entry => entry.path)
          if (conflicted.length === 0) throw new FinalCandidateError('CONFLICT_STATE_UNREADABLE', '试合并报告冲突但读不到冲突路径；待核实不递交。')
          const resolutions = conflictResolutions && typeof conflictResolutions === 'object' ? conflictResolutions : {}
          const applied = []
          for (const file of conflicted) {
            const resolution = resolutions[file]
            if (resolution === 'theirs') {
              await gitOrThrow(exec, sceneDir, ['checkout', '--theirs', '--', file], 'CONFLICT_RESOLUTION_FAILED', '无法按候选解决冲突：' + file)
              applied.push({ path: file, mode: 'theirs' })
            } else if (resolution === 'ours') {
              throw new FinalCandidateError('UNAUTHORIZED_OURS_RESOLUTION', '冲突路径 ' + file + ' 请求 ours（以目标侧覆盖候选成果）：无显式授权与理由不得作为完成；请提供带授权记录的理由或改用 theirs/具体内容。')
            } else if (resolution && typeof resolution === 'object' && resolution.mode === 'ours') {
              if (resolution.authorized !== true || typeof resolution.reason !== 'string' || resolution.reason.trim() === '') {
                throw new FinalCandidateError('UNAUTHORIZED_OURS_RESOLUTION', '冲突路径 ' + file + ' 的 ours 解决缺少授权记录与理由；拒绝静默覆盖对方成果。')
              }
              await gitOrThrow(exec, sceneDir, ['checkout', '--ours', '--', file], 'CONFLICT_RESOLUTION_FAILED', '无法按目标侧解决冲突：' + file)
              applied.push({ path: file, mode: 'ours', reason: resolution.reason.trim() })
            } else if (resolution && typeof resolution === 'object' && typeof resolution.content === 'string') {
              const target = path.resolve(sceneDir, file)
              if (!target.startsWith(sceneDir + path.sep)) throw new FinalCandidateError('RESOLUTION_PATH_REFUSED', '冲突解决路径越出隔离现场：' + file)
              fs.writeFileSync(target, resolution.content)
              applied.push({ path: file, mode: 'manual', content: resolution.content })
            } else {
              throw new FinalCandidateError('CONFLICT_RESOLUTION_REQUIRED', '目标前进与候选冲突（' + conflicted.join(', ') + '）；请为每个冲突路径提供显式解决（theirs/授权 ours/具体内容），拒绝猜测。')
            }
            await gitOrThrow(exec, sceneDir, ['add', '--', file], 'CONFLICT_RESOLUTION_FAILED', '无法登记冲突解决：' + file)
          }
          const remaining = parseNulStatus(await gitOrThrow(exec, sceneDir, ['status', '--porcelain=v1', '-z'], 'CONFLICT_STATE_UNREADABLE', '无法复核冲突现场'))
          if (remaining.some(entry => /^(UU|AA|DU|UD|UA|AU|DD)/.test(entry.xy))) {
            throw new FinalCandidateError('CONFLICT_RESOLUTION_INCOMPLETE', '冲突解决后仍有未合并路径；待核实不递交。')
          }
          // Deterministic delivery identity: while the recorded evidence (target tip + head) is
          // unchanged, the rebuilt resolution commit must carry the recorded timestamps so the
          // pinned SHA stays identical and prior bindings remain valid; changed evidence gets a
          // new identity (and old bindings correctly become 待核实).
          const committedAt = existing?.scene?.kind === 'resolved' && existing.scene.targetTip === targetTip && existing.scene.integrationHead === iteration.integrationCommit && typeof existing.scene.committedAt === 'string'
            ? existing.scene.committedAt
            : new Date().toISOString()
          await gitOrThrow(exec, sceneDir, ['-c', 'user.name=Ghost Hive Delivery', '-c', 'user.email=hive-delivery@localhost', 'commit', '--no-edit'], 'CONFLICT_RESOLUTION_FAILED', '无法提交冲突解决', { ...env, GIT_COMMITTER_DATE: committedAt, GIT_AUTHOR_DATE: committedAt })
          const resolved = (await gitOrThrow(exec, sceneDir, ['rev-parse', 'HEAD'], 'CONFLICT_RESOLUTION_FAILED', '无法读取解决后提交')).trim()
          const parents = (await gitOrThrow(exec, sceneDir, ['rev-parse', 'HEAD^1', 'HEAD^2'], 'CONFLICT_RESOLUTION_FAILED', '无法核对解决后父节点')).trim().split('\n').map(line => line.trim())
          if (parents[0] !== targetTip || parents[1] !== iteration.integrationCommit) {
            throw new FinalCandidateError('CONFLICT_RESOLUTION_FAILED', '解决后提交父节点为 ' + parents.join(', ') + '，与目标 ' + targetTip + ' + 集成头 ' + iteration.integrationCommit + ' 不一致。')
          }
          drift.resolvedCommit = resolved
          drift.resolutions = applied.map(item => (item.reason !== undefined ? { path: item.path, mode: item.mode, reason: item.reason } : { path: item.path, mode: item.mode }))
          headCommit = resolved
          sceneSpec = { kind: 'resolved', targetTip, integrationHead: iteration.integrationCommit, resolutions: applied, committedAt }
          risks.push('目标前进与候选冲突（' + conflicted.join(', ') + '），已按显式解决策略处理并记录；解决引入的裁定内容需随审批重点核对。')
        } else {
          // Even a conflict-free advance must prove the merged result is the real usable tree:
          // the trial merge commit's parents are exactly the live target tip and the pinned head.
          const parents = (await gitOrThrow(exec, sceneDir, ['rev-parse', 'HEAD^1', 'HEAD^2'], 'TRIAL_MERGE_FAILED', '无法核对试合并父节点')).trim().split('\n').map(line => line.trim())
          if (parents[0] !== targetTip || parents[1] !== iteration.integrationCommit) {
            throw new FinalCandidateError('TRIAL_MERGE_FAILED', '试合并提交父节点为 ' + parents.join(', ') + '，与目标 ' + targetTip + ' + 集成头 ' + iteration.integrationCommit + ' 不一致；最终实际可用性未证明。')
          }
        }
        const affectedScope = new Set(advancedFiles)
        if (drift.conflicted) for (const file of drift.resolutions.map(item => item.path)) affectedScope.add(file)
        const affected = sources.filter(source => overlapFiles(source.changedFiles, [...affectedScope]).length > 0)
        if (affected.length === 0) {
          risks.push('目标分支已前进（' + advancedFiles.length + ' 个文件），但未触及候选影响范围；验证证据全部原样复用。')
        }
        for (const source of sources) {
          if (!affected.includes(source)) {
            reuseAllOf(source, '目标前进未触及该候选影响范围；')
            continue
          }
          const reviewSource = verifiedReviewSources.get(source.integrationMergeId)
          for (const command of rerunCommandsOf(source)) {
            const { digest, executable } = await resolveRerunCommand({
              command,
              source,
              reviewSource,
              resolveTestCommand,
            })
            const commandLabel = digest !== null ? command : 'sha256:' + testCommandDigest(command)
            if (typeof runIsolatedTest !== 'function') {
              throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', "目标前进后按影响复验缺少隔离沙箱执行器：'" + commandLabel + "' 无法降级到宿主执行；拒绝递交。")
            }
            if (signal?.aborted) {
              throw new FinalCandidateError('TEST_RERUN_ABORTED', "目标前进后按影响复验已取消：'" + commandLabel + "'；拒绝递交。")
            }
            try {
              const run = await withIsolatedRerunCopy(sceneDir, async rerunDir => {
                const rerunOptions = signal != null ? { cwd: rerunDir, signal } : { cwd: rerunDir }
                return runIsolatedTest(executable, rerunOptions)
              })
              if (!run || run.code !== 0) {
                const exitError = new Error('Isolated review test exited non-zero')
                exitError.code = typeof run?.code === 'number' ? run.code : null
                throw exitError
              }
              verification.rerun.push({ command, exitCode: 0, ranAt: new Date().toISOString(), scene: 'delivery-trial' })
            } catch (error) {
              if (error instanceof FinalCandidateError) throw error
              if (error?.code === 'TEST_RERUN_SANDBOX_REQUIRED') {
                throw new FinalCandidateError('TEST_RERUN_SANDBOX_REQUIRED', "目标前进后按影响复验需要隔离沙箱：'" + commandLabel + "' 无法降级到宿主执行；拒绝递交。")
              }
              if (error?.code === 'TEST_RERUN_ABORTED') {
                throw new FinalCandidateError('TEST_RERUN_ABORTED', "目标前进后按影响复验已取消：'" + commandLabel + "'；拒绝递交。")
              }
              if (error?.code === 'TEST_RERUN_TIMEOUT') {
                throw new FinalCandidateError('TEST_RERUN_TIMEOUT', "目标前进后按影响复验超时：'" + commandLabel + "'；拒绝递交。")
              }
              if (error?.code === 'TEST_RERUN_SIGNALED') {
                throw new FinalCandidateError('TEST_RERUN_SIGNALED', "目标前进后按影响复验异常终止：'" + commandLabel + "'；拒绝递交。")
              }
              const code = typeof error?.code === 'number' ? error.code : null
              throw new FinalCandidateError('CHECK_RERUN_FAILED', "目标前进后按影响复验失败：'" + commandLabel + "' 退出码 " + (code ?? '异常') + '；拒绝递交。')
            }
          }
        }
        risks.push('目标分支已前进：' + (advancedFiles.join(', ') || '（无文件）') + '；已按影响范围复验 ' + verification.rerun.length + ' 条命令，其余证据复用。')
      }

      const jointFor = headCommit => evaluateJointCoverage({
        jointSource,
        candidateStore,
        spaceId: space.id,
        mainKey: main.key,
        mainNumber: main.number,
        repoKey,
        headCommit,
        planRepoKeys: scope.repoKeys,
      })

      const gaps = []
      for (const item of scope.items.values()) {
        if (!item.key.startsWith(repoKey + '#')) continue
        if (!sources.some(source => source.issueKey === item.key)) {
          gaps.push('计划内工单 ' + item.key + ' 尚未集成到本轮集成分支；本仓候选不宣告完成。')
        }
      }
      const snapshotFor = joint => ({
        integrationHead: iteration.integrationCommit, targetTip: drift.targetTip, targetBaseCommit: iteration.baseCommit,
        sources, drift, verification, joint, risks, scene: sceneSpec, planFingerprint: planFingerprintOf(trusted),
        gaps: [...gaps, ...joint.expectations.filter(item => item.phase !== 'post-delivery' && !item.verified && item.blocksDelivery !== false).map(item => item.phase === 'unknown'
          ? `联验场景 ${item.id}（${item.summary}）适用性未知：${item.reason}；先核实，不宣告完成。`
          : `约定的联调场景 ${item.id}（${item.summary}）待核实：${item.reason}；不宣告完成。`)],
        complete: gaps.length === 0 && joint.complete,
      })
      for (const source of sources.filter(item => !item.settled)) {
        risks.push(source.issueKey + ' 的集成合并已登记但子单尚未按回执关闭；最终合入后需补核对。')
      }
      risks.push('最终合入正式分支需用户针对固定候选版本的明确授权（#46）；本候选不携带合入动作。')
      risks.push('联调证据按仓库和候选版本逐仓登记：合入前联验不足必须等待；交付后联验未完成不阻止本仓先交付，但主单保持开启；适用性未知先核实。')
      const buildBodyFor = (commit, snapshot) => buildFinalCandidateBody({ mainRef, repoBinding: issueRepo, iteration, targetBranch: formalTarget, headBranch: repairPlan?.newHeadBranch ?? existing?.pendingRepair?.newHeadBranch ?? deliveryBranch, headCommit: commit, ...snapshot })

      if ((repairPlan || existing?.pendingRepair) && existing?.status === 'prepared') {
        // #215 repair-aware NEW final PR: never move or update the already-merged old PR.
        // Unknown create outcomes are recovered READ-ONLY via persisted pendingRepair: once a create
        // attempt has been planned/attempted, re-entry NEVER calls create again; it only resumes after
        // finding and verifying the exact landed PR for the same branch and fixed candidate commit.
        const priorPending = existing.pendingRepair ?? null
        if (priorPending && repairPlan && repairPlan.repairId !== priorPending.repairId) {
          throw new FinalCandidateError('REPAIR_PENDING_CONFLICT', '已有另一项增量修复的待核实最终 PR 计划；拒绝混写或新建。')
        }
        const oldPrInfo = priorPending?.oldPr ?? repairPlan?.oldPr
        const newBranch = priorPending?.newHeadBranch ?? repairPlan.newHeadBranch
        const finalCommit = priorPending?.newHeadCommit ?? headCommit
        if (priorPending && finalCommit !== priorPending.newHeadCommit) {
          throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', 'FINAL_PR_UNVERIFIED_PENDING：当前候选与待核实修复 PR 的固定候选不一致；保持只读待核对。')
        }
        const pendingShape = { ...existing, headBranch: newBranch, headCommit: finalCommit }
        const findLandedRepairPr = async () => {
          let remoteNew = null
          try { remoteNew = await readRemoteTip({ exec, worktreePath: sceneDir, remote: readUrl, branch: newBranch }) } catch (error) {
            if (error instanceof FinalCandidateError) throw error
            throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', 'FINAL_PR_UNVERIFIED_PENDING：只读查询修复分支远端引用失败（' + clip(error?.message ?? error, 200) + '）；不重发创建。')
          }
          if (remoteNew.exists && remoteNew.sha !== finalCommit) throw new FinalCandidateError('FINAL_PR_REMOTE_HEAD_DIVERGED', '修复交付分支 ' + newBranch + ' 已存在且指向 ' + remoteNew.sha + '，与固定候选 ' + finalCommit + ' 不一致；不覆盖旧 PR/分支。')
          let matches = null
          try { matches = await prAdapter.find({ ...requestOf(pendingShape), head: newBranch, base: formalTarget }) } catch (error) {
            throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', 'FINAL_PR_UNVERIFIED_PENDING：远端 PR 列表暂不可读（' + clip(error?.message ?? error, 200) + '）；保持 pendingRepair 只读待核对，不重复创建。')
          }
          const exact = (Array.isArray(matches) ? matches : []).filter(item => item.headRefName === newBranch && item.baseRefName === formalTarget)
          if (exact.length > 1) throw new FinalCandidateError('FINAL_PR_REMOTE_AMBIGUOUS', '修复交付分支检索到多个最终 PR；保持待核实，不重复创建。')
          return exact.length === 1 ? { number: exact[0].number, url: exact[0].url } : null
        }
        if (!priorPending) {
          const freshRepair = repairStore.getById?.(repairPlan.repairId) ?? repairStore.list().find(item => item.id === repairPlan.repairId)
          if (!freshRepair || freshRepair.status !== 'review-passed' || freshRepair.candidate?.commit !== repairPlan.reviewedCommit) {
            throw new FinalCandidateError('REPAIR_NOT_ELIGIBLE', '增量修复已不再处于已复审待交付的同一候选，不能创建新最终 PR。')
          }
          const freshOld = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
          if (!freshOld || freshOld.status !== 'delivered' || freshOld.id !== repairPlan.oldDeliveryId || freshOld.candidateId !== repairPlan.oldCandidateId) {
            throw new FinalCandidateError('REPAIR_OLD_DELIVERY_CHANGED', '已有更新的交付登记或旧回执不再匹配；保留旧 PR，拒绝重复创建修复 PR。')
          }
        }
        const snapshot = snapshotFor(await jointFor(finalCommit))
        const finalBody = buildBodyFor(finalCommit, snapshot)
        let receipt = await findLandedRepairPr()
        if (!receipt) {
          if (priorPending) {
            // Zero local and zero remote writes on repeated unverified retries: only throw to remain pending.
            throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', 'FINAL_PR_UNVERIFIED_PENDING：增量修复最终 PR 已持久登记创建计划但远端暂未检索到（分支 ' + newBranch + '，固定候选 ' + short(finalCommit) + '）；未知结果不重发，保持 pendingRepair 只读待核对。')
          }
          candidateStore.update(existing.id, next => {
            next.pendingRepair = {
              repairId: repairPlan.repairId, oldPr: repairPlan.oldPr, newHeadBranch: newBranch, newHeadCommit: finalCommit,
              reviewedCommit: repairPlan.reviewedCommit, plannedBody: finalBody, integrationHead: iteration.integrationCommit,
              targetTip: drift.targetTip, at: new Date().toISOString(),
            }
            next.lastWritePhase = 'create'
          })
          pushHistory(candidateStore, existing.id, 'repair-pr-planned', '增量修复新最终 PR 待创建：保留旧 PR #' + repairPlan.oldPr.number + ' 只读留存；新分支 ' + newBranch + '，固定候选 ' + short(finalCommit) + '（复审源提交 ' + short(repairPlan.reviewedCommit) + '）。')
          try {
            receipt = await prAdapter.create({ ...requestOf(pendingShape), title, body: finalBody, worktreePath: sceneDir })
          } catch (error) {
            markAttempt(candidateStore, existing.id, error)
            if (error?.phase === 'auth') {
              candidateStore.update(existing.id, next => { next.lastWritePhase = null; next.pendingRepair = null })
              throw new FinalCandidateError(error.code ?? 'FINAL_PR_CREATION_FAILED', '修复最终 PR 递交前置校验失败：' + clip(error?.message ?? error, 500))
            }
            throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', 'FINAL_PR_UNVERIFIED_PENDING：修复最终 PR 创建结果未知（' + clip(error?.message ?? error, 200) + '）；保留旧 PR 与 pendingRepair，不重复创建。')
          }
        }
        if (!receipt || !Number.isSafeInteger(receipt.number) || receipt.number <= 0 || typeof receipt.url !== 'string' || receipt.url.trim() === '') {
          throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', 'FINAL_PR_UNVERIFIED_PENDING：修复最终 PR 创建回执缺少有效 number/url；保留 pendingRepair 只读核对。')
        }
        if (receipt.number === oldPrInfo?.number) throw new FinalCandidateError('REPAIR_PR_REUSED_OLD', '修复交付不得复用旧已合并 PR 编号；零状态改写。')
        let readback = null
        try { readback = await prAdapter.read({ ...requestOf(pendingShape), number: receipt.number }) } catch (error) {
          throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', 'FINAL_PR_UNVERIFIED_PENDING：修复最终 PR #' + receipt.number + ' 读回暂失败（' + clip(error?.message ?? error, 200) + '）；不重复创建。')
        }
        const verified = verifyPrReadback(readback, {
          number: receipt.number, host: identity.host, owner: identity.owner, repo: identity.repo,
          baseBranch: formalTarget, headBranch: newBranch, candidateCommit: finalCommit,
        })
        const previous = {
          pr: oldPrInfo, headBranch: existing.headBranch, headCommit: existing.headCommit,
          integrationHead: existing.integrationHead, sources: existing.sources, retainedAt: new Date().toISOString(),
          retainedReason: '交付后联验失败增量修复：旧最终 PR 已合入，保持只读不更新、不移动其分支。',
        }
        const updated = candidateStore.update(existing.id, next => {
          Object.assign(next, snapshot)
          next.previousFinalPrs = [...(existing.previousFinalPrs ?? []), previous]
          next.pr = { number: receipt.number, url: receipt.url.trim() }
          next.headBranch = newBranch
          next.headCommit = finalCommit
          next.title = title
          next.body = finalBody
          next.status = 'prepared'
          next.prReadback = verified
          next.stale = false
          next.integrationHead = iteration.integrationCommit
          next.targetTip = drift.targetTip
          next.targetBaseCommit = iteration.baseCommit
          next.bodySync = 'synced'
          next.pendingBody = null
          next.pendingPush = null
          next.pendingRepair = null
          next.lastWritePhase = null
          next.lastError = null
          next.repairId = repairPlan?.repairId ?? priorPending?.repairId
          next.repairSourceCandidateCommit = repairPlan?.reviewedCommit ?? priorPending?.reviewedCommit
          next.repairPreviousFinalPr = previous
        })
        const withHistory = pushHistory(candidateStore, updated.id, 'repair-pr-created', '增量修复新最终 PR #' + receipt.number + ' 已读回核验并指向固定候选 ' + short(finalCommit) + '（复审源提交 ' + short(repairPlan?.reviewedCommit ?? priorPending?.reviewedCommit) + '）；旧 PR #' + (oldPrInfo?.number ?? '') + ' 与其回执原样留存。')
        return { record: withHistory, created: !priorPending, repairRedelivery: true, previousPr: oldPrInfo }
      }

      if (existing?.status === 'prepared') {
        // Re-check update: same unique record, same PR number. The new pinned SHA fast-forwards
        // the delivery branch, or an honest merge bridge keeps the chain force-free. The planned
        // push (old/new SHA, PR number, target, fingerprint and the exact body) is persisted
        // BEFORE any write: a push that landed with a lost response is reconciled read-only on
        // re-entry — observing the OLD ref or any other commit never counts as confirmation.
        const remoteDelivery = await readRemoteTip({ exec, worktreePath: sceneDir, remote: readUrl, branch: deliveryBranch })
        if (!remoteDelivery.exists || remoteDelivery.sha !== existing.headCommit) {
          throw new FinalCandidateError('FINAL_PR_DIVERGED', '远端递交分支 ' + deliveryBranch + ' 当前为 ' + (remoteDelivery.sha ?? '不存在') + '，与登记候选 ' + existing.headCommit + ' 不一致；候选保持失效，只读待人工核对。')
        }
        let pushedSha = existing.headCommit
        let snapshot = null
        if (headCommit !== existing.headCommit) {
          let mergedSha = headCommit
          if (!(await isAncestor(exec, sceneDir, existing.headCommit, headCommit))) {
            await gitOrThrow(exec, sceneDir, ['checkout', '--quiet', '-b', 'delivery-bridge', headCommit], 'UPDATE_BRIDGE_FAILED', '无法检出候选更新现场')
            const bridge = await git(exec, sceneDir, ['-c', 'user.name=Ghost Hive Delivery', '-c', 'user.email=hive-delivery@localhost', 'merge', '--no-ff', '--no-edit', existing.headCommit])
            if (!bridge.ok) {
              throw new FinalCandidateError('UPDATE_BRIDGE_CONFLICT', '复验后的候选与既有递交链无法无损合并（禁止 force）：' + clip(bridge.stderr, 200) + '；候选保持失效，待人工裁决。')
            }
            const treeDiff = await git(exec, sceneDir, ['diff', '--exit-code', headCommit, 'HEAD'])
            if (!treeDiff.ok) {
              throw new FinalCandidateError('UPDATE_BRIDGE_DIVERGED', '桥接合并改变了候选内容（与固定候选不一致）；候选保持失效，待人工裁决。')
            }
            mergedSha = (await gitOrThrow(exec, sceneDir, ['rev-parse', 'HEAD'], 'UPDATE_BRIDGE_FAILED', '无法读取桥接提交')).trim()
          }
          snapshot = snapshotFor(await jointFor(mergedSha))
          const plannedBody = buildBodyFor(mergedSha, snapshot)
          candidateStore.update(existing.id, next => {
            next.pendingPush = {
              oldHeadCommit: existing.headCommit,
              newHeadCommit: mergedSha,
              number: existing.pr.number,
              targetBranch: formalTarget,
              targetTip: drift.targetTip,
              planFingerprint: planFingerprintOf(trusted),
              integrationHead: iteration.integrationCommit,
              snapshot,
              body: plannedBody,
              at: new Date().toISOString(),
            }
            next.bodySync = 'pending-verification'
            next.lastWritePhase = 'push'
          })
          pushHistory(candidateStore, existing.id, 'push-planned', '同号递交待推送：旧候选 ' + short(existing.headCommit) + ' → 实际固定 ' + short(mergedSha) + '；PR #' + existing.pr.number + '，目标 ' + formalTarget + '。')
          try {
            await pushExactSha({ exec, env, sceneDir, pushUrl, branch: deliveryBranch, sha: mergedSha })
          } catch (error) {
            markAttempt(candidateStore, existing.id, error)
            throw new FinalCandidateError('DELIVERY_PUSH_UNKNOWN', '同号递交推送结果未知；planned 新旧 SHA/目标/正文已持久并失去可使用性，重入只读核对，不盲重发。')
          }
          pushedSha = mergedSha
        }
        snapshot ??= snapshotFor(await jointFor(pushedSha))
        const finalBody = buildBodyFor(pushedSha, snapshot)
        return await finalizeSameNumberUpdate(existing, pushedSha, finalBody, next => Object.assign(next, snapshot))
      }

      // ---- Create: record the pending candidate before any remote write can land. ----
      const snapshot = snapshotFor(await jointFor(headCommit))
      const { joint, complete, gaps: recordedGaps } = snapshot
      const { record: pending } = candidateStore.register({
        spaceId: space.id,
        mainKey: main.key,
        mainNumber: main.number,
        repoKey,
        host: identity.host,
        owner: identity.owner,
        repo: identity.repo,
        iterationId: iteration.id,
        integrationBranch: iteration.branch,
        headBranch: deliveryBranch,
        headCommit,
        integrationHead: iteration.integrationCommit,
        targetBranch: formalTarget,
        targetBaseCommit: iteration.baseCommit,
        targetTip: drift.targetTip,
        sources,
        drift: { changed: drift.changed, baseCommit: drift.baseCommit, targetTip: drift.targetTip, advancedFiles: drift.advancedFiles, conflicted: drift.conflicted, resolvedCommit: drift.resolvedCommit, resolutions: drift.resolutions },
        verification,
        joint,
        gaps: recordedGaps,
        risks,
        complete,
        title,
        body: buildBodyFor(headCommit, snapshot),
        scene: sceneSpec,
        planFingerprint: planFingerprintOf(trusted),
        worktreePath: repoWorkspace,
      })
      pushHistory(candidateStore, pending.id, 'created', '固定候选 ' + short(headCommit) + '，递交分支 ' + deliveryBranch + '。')
      candidateStore.update(pending.id, next => { next.lastWritePhase = 'create' })
      let receipt
      try {
        receipt = await prAdapter.create({ ...requestOf(pending), worktreePath: sceneDir })
      } catch (error) {
        if (error?.phase === 'auth') {
          if (pending.attempts === 0) candidateStore.remove(pending.id)
          else markAttempt(candidateStore, pending.id, error)
          throw new FinalCandidateError(error.code ?? 'FINAL_PR_CREATION_FAILED', '递交前置校验失败：' + clip(error?.message ?? error, 500))
        }
        markAttempt(candidateStore, pending.id, error)
        throw new FinalCandidateError('FINAL_PR_UNVERIFIED_PENDING', '递交结果未知（' + clip(error?.message ?? error, 200) + '）；该版本保持待核实，先只读核对远端，不重复创建。')
      }
      if (!receipt || !Number.isSafeInteger(receipt.number) || receipt.number <= 0 || typeof receipt.url !== 'string' || receipt.url.trim() === '') {
        markAttempt(candidateStore, pending.id, { code: 'FINAL_PR_RECEIPT_INVALID' })
        throw new FinalCandidateError('FINAL_PR_RECEIPT_INVALID', '创建入口没有返回可核对的回执（number/url）；该版本保持待核实。')
      }
      const withReceipt = candidateStore.update(pending.id, next => { next.pr = { number: receipt.number, url: receipt.url.trim() } })
      const settledResult = await settle(withReceipt, withReceipt.pr)
      const withHistory = pushHistory(candidateStore, settledResult.record.id, 'settled', '最终 PR #' + receipt.number + ' 已读回核验（base=' + formalTarget + '，head=' + deliveryBranch + '@' + short(withReceipt.headCommit) + '）。')
      return { record: withHistory, created: true }
    } })
  })
}

/** The agreed scope from the trusted #19 ledger: included, non-cancelled child plan items. */
function planScopeOf(trusted) {
  const items = new Map()
  const repoKeys = new Set()
  for (const item of Array.isArray(trusted?.plan?.items) ? trusted.plan.items : []) {
    if (item?.role !== 'child' || item.included !== true || item.cancelled === true) continue
    if (typeof item.key !== 'string' || typeof item.repoKey !== 'string') continue
    if (trusted.coordinationOnly && item.repoKey === trusted.repoKey) continue
    items.set(item.key, item)
    repoKeys.add(item.repoKey)
  }
  return { items, repoKeys }
}
