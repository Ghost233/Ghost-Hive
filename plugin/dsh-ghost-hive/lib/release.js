import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { reviewEvidenceGate } from './review.js'
import { verifyPrReadback, assertBoundRemote, assertEffectivePushUrl } from './execution-pr.js'

const execFileAsync = promisify(execFile)
const releaseChains = new Map()
const ACTIVE_EXECUTION = new Set(['preparing', 'prepared', 'dispatched', 'active', 'waiting-input', 'waiting-verification'])

export class ReleaseError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReleaseError'
    this.code = code
  }
}

/** Serialize final-PR work on one issue inside this host process; unrelated issues stay parallel. */
async function withReleaseLock(key, fn) {
  const previous = releaseChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  releaseChains.set(key, tail)
  tail.finally(() => {
    if (releaseChains.get(key) === tail) releaseChains.delete(key)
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
    const exit = result.code === null ? '' : '（git 退出码 ' + result.code + '）'
    const detail = result.stderr.trim().slice(0, 500)
    throw new ReleaseError(code, message + exit + (detail ? '：' + detail : ''))
  }
  return result.stdout.trim()
}

export function canonical(dir) {
  try { return fs.realpathSync(dir) } catch { return null }
}

export function isCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value)
}

export function clip(text, limit = 1500) {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(0, limit) + '…'
}

/** Read the real candidate scene from the registered worktree: clean tree, registered branch, settled HEAD. */
export async function readCandidate({ exec, worktreePath, branch }) {
  const real = canonical(worktreePath)
  if (!real) throw new ReleaseError('WORKTREE_MISSING', '候选工作树不存在：' + worktreePath)
  if (!fs.statSync(real).isDirectory()) throw new ReleaseError('WORKTREE_MISSING', '候选工作树不是目录：' + real)
  const head = await gitOrThrow(exec, real, ['rev-parse', 'HEAD'], 'CANDIDATE_UNREADABLE', '无法读取候选工作树 HEAD')
  const actualBranch = await git(exec, real, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!actualBranch.ok) throw new ReleaseError('CANDIDATE_BRANCH_UNKNOWN', '候选工作树不在命名分支上（detached HEAD），无法直提。')
  if (actualBranch.stdout.trim() !== branch) throw new ReleaseError('WORKTREE_BRANCH_MISMATCH', '工作树当前分支 ' + actualBranch.stdout.trim() + ' 与登记 ' + branch + ' 不一致。')
  const status = await gitOrThrow(exec, real, ['status', '--porcelain=v1', '--untracked-files=all'], 'CANDIDATE_UNREADABLE', '无法读取候选工作树状态')
  if (status !== '') throw new ReleaseError('WORKTREE_DIRTY', '候选工作树有未提交改动；最终 PR 只递交已提交的候选。')
  return { path: real, head }
}

export async function assertDescendsFromBase({ exec, worktreePath, baseCommit, head }) {
  const result = await git(exec, worktreePath, ['merge-base', '--is-ancestor', baseCommit, head])
  if (result.ok) return
  if (result.code === 1) throw new ReleaseError('CANDIDATE_BASE_MISMATCH', '候选提交 ' + head + ' 不是派发起点 ' + baseCommit + ' 的后代；可能递错工作树。')
  throw new ReleaseError('CANDIDATE_BASE_UNVERIFIED', '无法核对候选与起点 ' + baseCommit + ' 的关系' + (result.code === null ? '' : '（git 退出码 ' + result.code + '）') + '。')
}

export async function changedFilesBetween(exec, worktreePath, baseCommit, head) {
  const output = await gitOrThrow(exec, worktreePath, ['diff', '--name-only', baseCommit + '..' + head], 'CANDIDATE_DIFF_UNREADABLE', '无法读取候选改动文件')
  return output === '' ? [] : output.split('\n').filter(Boolean)
}

export async function diffStatBetween(exec, worktreePath, baseCommit, head) {
  return gitOrThrow(exec, worktreePath, ['diff', '--stat', baseCommit + '..' + head], 'CANDIDATE_DIFF_UNREADABLE', '无法读取候选改动统计')
}

/**
 * Q114 scope gates from the trusted registrations, all BEFORE any fetch or
 * remote write. Only the EFFECTIVE current plan blocks: closed issues and
 * settled/failed executions are delivered history and never block a new
 * independent issue.
 */
export function assertScopeGates({ space, intake, intakeStore, executionStore, releaseStore, iterationStore }) {
  if (!space || space.homeRepoMode !== false) throw new ReleaseError('SPACE_NOT_SINGLE_REPO', '直提只适用于单仓空间；多仓或缺绑定的空间不得进入直提。')
  const repo = space.repo
  if (!repo) throw new ReleaseError('SPACE_NOT_BOUND', '空间尚未绑定工作区，不能直提。')
  if (!repo.remote || typeof repo.remote.url !== 'string' || repo.remote.url.trim() === '') {
    throw new ReleaseError('REMOTE_MISSING', '绑定工作区没有可用的 origin 远端，无法核对目标分支。')
  }
  if (!intake || intake.spaceId !== space.id) throw new ReleaseError('ISSUE_MISMATCH', '工单不属于该空间。')
  if (repoFactsKey(repo.remote) !== intake.repoKey) {
    throw new ReleaseError('ISSUE_REPO_MISMATCH', '工单归属 ' + intake.repoKey + ' 与空间绑定仓不一致；缺明确归属不得错误进入直提。')
  }
  if (!intakeStore || typeof intakeStore.getTakeover !== 'function') throw new ReleaseError('INTAKE_STORE_REQUIRED', '缺少可信接管登记入口，不能核对工单唯一归属。')
  if (!executionStore || typeof executionStore.list !== 'function') throw new ReleaseError('EXECUTION_STORE_REQUIRED', '缺少执行登记入口。')
  if (!releaseStore || typeof releaseStore.getActiveByIssue !== 'function') throw new ReleaseError('RELEASE_STORE_REQUIRED', '缺少最终 PR 登记入口。')
  const trusted = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
  if (!trusted) throw new ReleaseError('TRUSTED_INTAKE_REQUIRED', '接管登记中没有 ' + intake.repoKey + '#' + intake.number + '；缺可信唯一证据，不能进入直提。')
  if (trusted.spaceId !== space.id) throw new ReleaseError('ISSUE_MISMATCH', '可信接管登记属于其他空间。')
  const siblings = intakeStore.listTakeovers().filter(item => item.repoKey === intake.repoKey
    && item.number !== intake.number
    && (item.issueState ?? 'OPEN') !== 'CLOSED')
  if (siblings.length > 0) throw new ReleaseError('MULTI_ISSUE_TAKEOVER', '同一仓库尚有其他未关闭的已接管工单（' + siblings.map(item => item.repoKey + '#' + item.number).join(', ') + '）；Q114 只允许有效当前计划内唯一独立代码工单直提。')
  const lanes = executionStore.list().filter(item => item.repoKey === intake.repoKey
    && item.number !== intake.number
    && ACTIVE_EXECUTION.has(item.status))
  if (lanes.length > 0) throw new ReleaseError('PARALLEL_LANE_PRESENT', '同一仓库存在进行中的其他执行登记；不得绕过协调直接进入直提。')
  const otherLanes = releaseStore.list().filter(item => item.repoKey === intake.repoKey && item.number !== intake.number && (item.status === 'pending' || item.status === 'created'))
  if (otherLanes.length > 0) throw new ReleaseError('RELEASE_LANE_CONFLICT', '同一仓库已有其他工单的活跃最终 PR 登记；多单不得错误进入直提。')
  if (iterationStore && typeof iterationStore.list === 'function') {
    const workspace = canonical(repo.workspacePath)
    const activeIterations = iterationStore.list().filter(item => item.status === 'active' && workspace !== null && canonical(item.repoIdentity) === workspace)
    if (activeIterations.length > 0) {
      throw new ReleaseError('INTEGRATION_BRANCH_PRESENT', '该仓库存在进行中的集成分支登记（' + activeIterations.map(item => item.branch).join(', ') + '）；已有集成分支不得绕过协调直接直提。')
    }
  }
  return repo
}

export function repoFactsKey(remote) {
  const host = remote.host ?? 'github.com'
  const owner = remote.owner ?? null
  const name = remote.repo ?? null
  if (!owner || !name) throw new ReleaseError('REMOTE_INCOMPLETE', '绑定仓缺少已核实的 owner/repo，无法确认工单唯一归属。')
  return host + '/' + owner + '/' + name
}

/**
 * The official target branch is never defaulted (not main, not dev) and never
 * an arbitrary caller string: the caller must state it explicitly and it must
 * equal the branch registered on the space binding (verified configuration).
 * Anything else stays pending for the user to name the target.
 */
export function resolveTargetBinding({ space, targetBranch }) {
  const bound = typeof space.repo.devBranch?.name === 'string' ? space.repo.devBranch.name.trim() : ''
  const requested = typeof targetBranch === 'string' ? targetBranch.trim() : ''
  if (requested === '') throw new ReleaseError('TARGET_BRANCH_AMBIGUOUS', '必须显式给出正式目标分支；不默认 main/dev，也不接受空值。')
  if (bound === '') throw new ReleaseError('TARGET_BRANCH_AMBIGUOUS', '空间绑定未登记可核对的开发分支配置；请用户明确正式目标分支后再直提。')
  if (requested !== bound) throw new ReleaseError('TARGET_BRANCH_AMBIGUOUS', '给出的目标分支 ' + requested + ' 与绑定登记 ' + bound + ' 不一致；有歧义时待用户明确目标，不擅自递交。')
  return requested
}

/** The worktree must belong to the same Git common directory as the bound workspace (no nested impostor repo). */
export async function assertCommonGitDir({ exec, worktreePath, boundWorkspacePath }) {
  const worktreeRaw = await gitOrThrow(exec, worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 'GIT_COMMON_DIR_UNREADABLE', '无法读取候选工作树的 Git 公共目录')
  const boundRaw = await gitOrThrow(exec, boundWorkspacePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 'GIT_COMMON_DIR_UNREADABLE', '无法读取绑定工作区的 Git 公共目录')
  const worktreeCommon = canonical(worktreeRaw)
  const boundCommon = canonical(boundRaw)
  if (!worktreeCommon || !boundCommon || worktreeCommon !== boundCommon) {
    throw new ReleaseError('GIT_COMMON_DIR_MISMATCH', '候选工作树与绑定工作区不属于同一 Git 公共目录（worktree=' + (worktreeCommon ?? worktreeRaw) + ', bound=' + (boundCommon ?? boundRaw) + '）；可能是嵌套仓或套壳工作树，拒绝直提。')
  }
  return worktreeCommon
}

/** Shared identity gates (#40): every configured URL must name the bound repo, and every effective push URL too. */
export async function assertBoundIdentity({ exec, worktreePath, remoteName, repoBinding }) {
  try {
    await assertBoundRemote({ exec, worktreePath, repoBinding })
  } catch (error) {
    throw new ReleaseError(error?.code ?? 'REMOTE_MISMATCH', error?.message ?? '远端身份核对失败。')
  }
  try {
    return await assertEffectivePushUrl({ exec, worktreePath, remoteName, repoBinding })
  } catch (error) {
    throw new ReleaseError(error?.code ?? 'PUSH_URL_MISMATCH', error?.message ?? '有效推送地址核对失败。')
  }
}

/** Verify the target branch head as the bound remote currently shows it. */
export async function verifyTargetHead({ exec, worktreePath, remoteName, targetBranch }) {
  await gitOrThrow(exec, worktreePath, ['fetch', '--no-tags', remoteName, 'refs/heads/' + targetBranch + ':refs/remotes/' + remoteName + '/' + targetBranch], 'TARGET_FETCH_FAILED', '无法核对目标分支 ' + targetBranch + ' 的最新提交')
  return gitOrThrow(exec, worktreePath, ['rev-parse', 'refs/remotes/' + remoteName + '/' + targetBranch], 'TARGET_BRANCH_UNKNOWN', '远端不存在目标分支 ' + targetBranch)
}

/** Check the candidate merges into the verified target head without touching the worktree or any ref. */
export async function checkMergeClean({ exec, worktreePath, targetHead, candidateCommit }) {
  const result = await git(exec, worktreePath, ['merge-tree', '--write-tree', targetHead, candidateCommit])
  if (result.ok) return { clean: true }
  if (result.code === 1) return { clean: false }
  throw new ReleaseError('MERGE_CHECK_UNVERIFIED', '无法只读核对候选与目标 ' + targetHead + ' 的合并关系' + (result.code === null ? '' : '（git 退出码 ' + result.code + '）') + '。')
}

export function assertReviewReleased(review, candidateHead) {
  if (!review) throw new ReleaseError('REVIEW_NOT_FOUND', '该工单还没有独立审查登记。')
  if (review.status !== 'passed') throw new ReleaseError('REVIEW_NOT_PASSED', '独立审查状态为 ' + review.status + '；测试与独立审查通过后才允许直提最终 PR。')
  const last = review.rounds.at(-1)
  if (!last || last.verdict !== 'pass') throw new ReleaseError('REVIEW_NOT_PASSED', '缺少通过的审查轮次。')
  if (last.candidateCommit !== candidateHead) throw new ReleaseError('REVIEW_CANDIDATE_MISMATCH', '工作树候选 ' + candidateHead + ' 与审查放行 ' + last.candidateCommit + ' 不一致；先复审再直提。')
  return last
}

/** Full adapter context on every call (#40 read needs worktree/host/owner/repo). */
export function adapterContext({ repo, intake, candidate, remoteName, targetBranch }) {
  return {
    worktreePath: candidate.path,
    remoteName,
    host: repo.remote.host ?? 'github.com',
    owner: repo.remote.owner ?? intake.owner,
    repo: repo.remote.repo ?? intake.repoName,
    head: candidate.branch,
    base: targetBranch,
  }
}

/**
 * Read one PR back read-only and verify it with #40 verifyPrReadback: the
 * snapshot must come from the target repository and carry the expected
 * base repo+branch, head repo+branch and the exact candidate head SHA.
 */
export async function readBackMatch({ deliveryAdapter, context, number, candidateCommit }) {
  if (!deliveryAdapter || typeof deliveryAdapter.read !== 'function') return null
  const snapshot = await deliveryAdapter.read({ ...context, number }).catch(() => null)
  if (!snapshot) return null
  try {
    verifyPrReadback(snapshot, {
      number,
      host: context.host,
      owner: context.owner,
      repo: context.repo,
      baseBranch: context.base,
      headBranch: context.head,
      candidateCommit,
    })
    return snapshot
  } catch {
    return null
  }
}

/**
 * Read-only recovery for an uncertain delivery (#40 contract): paginated GET
 * first (a lost create receipt is found by head/base), then per-number read.
 * Every candidate row must pass verifyPrReadback; exactly one match confirms.
 */
async function recoverPendingReadOnly({ record, deliveryAdapter, context, releaseStore }) {
  const knownNumber = [...record.receipts].reverse().find(item => item.prNumber !== null)?.prNumber ?? null
  const matches = []
  if (typeof deliveryAdapter.find === 'function') {
    const found = await deliveryAdapter.find({ ...context }).catch(() => null)
    const rows = Array.isArray(found) ? found : []
    for (const row of rows) {
      if (!row || !Number.isSafeInteger(row.number)) continue
      const snapshot = await readBackMatch({ deliveryAdapter, context, number: row.number, candidateCommit: record.candidate.commit })
      if (snapshot) matches.push(snapshot)
    }
  }
  if (matches.length === 0 && knownNumber !== null) {
    const snapshot = await readBackMatch({ deliveryAdapter, context, number: knownNumber, candidateCommit: record.candidate.commit })
    if (snapshot) matches.push(snapshot)
  }
  if (matches.length !== 1) return null
  const snapshot = matches[0]
  return releaseStore.recordReceipt(record.id, {
    state: 'confirmed',
    phase: null,
    prNumber: snapshot.number,
    prUrl: snapshot.url,
    head: record.candidate.commit,
    base: record.target.head,
    detail: '只读恢复：远端检索/读回经 verifyPrReadback 唯一匹配后确认。',
  })
}

/** Build the final-PR body: 目标、工单、变更、证据、风险. */
export function buildFinalPrBody({ intake, review, passRound, changedFiles, diffStat, target, candidateHead }) {
  const lines = [
    '## 目标',
    '',
    review.requirements.title,
    '来源：' + review.requirements.source,
    '范围摘录：' + clip(review.requirements.body, 800),
    '候选提交：' + candidateHead + '（隔离执行分支 ' + review.branch + '）',
    '目标分支：' + target.branch + ' @ ' + target.head,
    '派发起点：' + review.baseCommit,
    '独立审查：' + review.id + '（通过轮次第 ' + passRound.round + ' 轮）',
    '审查者会话：' + review.reviewer.sessionId + '（独立于原执行会话 ' + review.executorSessionId + '）',
    '审查合入授权：无（审查通过只放行递交，合入需用户针对该候选的明确授权）',
    '(' + intake.repoKey.split('/').pop() + '#' + intake.number + ')',
    'Relates ' + intake.url,
    '## 工单',
    '',
    '- 工单：' + intake.title,
    '- 链接：' + intake.url,
    '- 标签：' + (intake.labels?.length ? intake.labels.join(', ') : '无'),
    '- 空间：' + review.spaceId,
    '## 变更',
    '',
  ]
  if (changedFiles.length === 0) lines.push('（无文件变更）')
  for (const file of changedFiles) lines.push('- \`' + file + '\`')
  if (diffStat !== '') lines.push('', '\`\`\`diff', diffStat, '\`\`\`')
  lines.push('## 证据', '')
  if (passRound.tests.length === 0) {
    lines.push('（通过轮次没有原生测试证据；不可复查。）')
  } else {
    lines.push('| 命令 | 退出码 | 原生证据 |', '| --- | --- | --- |')
    for (const entry of passRound.tests) {
      lines.push('| \`' + entry.command + '\` | ' + entry.exitCode + ' | 会话 ' + entry.native.sessionId + ' 事件 ' + entry.native.seq + ' @ ' + entry.native.head + '（' + entry.native.cwd + '） |')
    }
  }
  lines.push('', '审查六轴：' + Object.entries(passRound.axes).map(([key, axis]) => key + '=' + (axis.checked ? '已核对' : '未核对')).join('；'))
  if (passRound.skills?.length) lines.push('外部技能：' + passRound.skills.join(', '))
  lines.push('', '## 风险', '')
  const repairRounds = review.rounds.filter(round => round.round > 1).length
  if (repairRounds > 0) lines.push('- 候选经历过 ' + repairRounds + ' 轮修复复审才通过；复查时关注修复轮次记录的问题类别。')
  if (review.rounds.length > 1) lines.push('- 审查共 ' + review.rounds.length + ' 轮；中间轮次的失败证据见审查登记 ' + review.id + '。')
  const staleBase = review.baseCommit !== target.head
  if (staleBase) lines.push('- 目标分支在派发起点之后已前进到 ' + target.head + '；递交前已只读核对候选与目标的合并关系干净，但差异基数仍是派发起点。')
  lines.push('- 本 PR 仅递交候选；未经用户明确授权不合入、不关单。')
  return lines.join('\n')
}

/**
 * Q114/T32a: deliver ONE final PR for the single-repo, single-code-issue
 * candidate, straight from the isolated execution branch to the user-named
 * official target branch. Every call re-derives its preconditions from the
 * trusted stores, the real worktree/common-dir and the bound remote identity
 * (#40 get-url --all + effective push URL checks) before any fetch or write.
 * The #76 evidence gate is on by default. Recovery is read-only and a durable
 * write-phase seal prevents double creation after a crash; a created PR keeps
 * its number — new candidates update the same PR via a recorded, read-back
 * verified pushHead, and conflicting/unknown states stay held. Never a second
 * PR, never a close or merge.
 */
export async function requestFinalPr({
  space,
  intake,
  intakeStore,
  executionStore,
  reviewStore,
  releaseStore,
  deliveryAdapter,
  targetBranch,
  iterationStore = null,
  evidenceGate = reviewEvidenceGate,
  exec = execFileAsync,
}) {
  if (!reviewStore || typeof reviewStore.getLatestByIssue !== 'function') throw new ReleaseError('REVIEW_STORE_REQUIRED', '缺少独立审查登记入口。')
  if (!deliveryAdapter || typeof deliveryAdapter.create !== 'function') throw new ReleaseError('ADAPTER_REQUIRED', '缺少可信的远端递交适配器（复用执行 PR 适配器契约）；本模块不内置真实远端写。')
  const repo = assertScopeGates({ space, intake, intakeStore, executionStore, releaseStore, iterationStore })
  const boundTarget = resolveTargetBinding({ space, targetBranch })
  const remoteName = typeof repo.remote.name === 'string' && repo.remote.name.trim() !== '' ? repo.remote.name.trim() : 'origin'
  const issueKey = intake.repoKey + '#' + intake.number
  return withReleaseLock(issueKey, async () => {
    const execution = executionStore.getByIssue(intake.repoKey, intake.number)
    if (!execution) throw new ReleaseError('EXECUTION_NOT_FOUND', '工单 ' + issueKey + ' 没有执行登记。')
    if (execution.spaceId !== space.id) throw new ReleaseError('SPACE_MISMATCH', '执行登记不属于该空间。')
    if (execution.status !== 'settled' || execution.seats.at(-1)?.status !== 'released' || !execution.sessionId) {
      throw new ReleaseError('EXECUTION_NOT_SETTLED', '执行尚未停稳；候选可能仍在变化，不能直提。')
    }
    if (!execution.worktreePath || !execution.branch || !isCommit(execution.baseCommit)) {
      throw new ReleaseError('EXECUTION_SCENE_INCOMPLETE', '执行登记缺少工作树、分支或起点。')
    }
    const review = reviewStore.getLatestByIssue(intake.repoKey, intake.number)
    if (!review || review.executionId !== execution.id) throw new ReleaseError('REVIEW_NOT_FOUND', '该执行还没有已登记的独立审查。')

    const candidate = await readCandidate({ exec, worktreePath: execution.worktreePath, branch: execution.branch })
    // #76 证据门禁默认生效：有裁定/复验状态或现场漂移时，旧通过证据不得用于递交。
    if (typeof evidenceGate === 'function') {
      const verdict = await evidenceGate(review, { candidate: candidate.head })
      if (!verdict || verdict.usable !== true) {
        throw new ReleaseError('EVIDENCE_NOT_USABLE', '审查证据门禁未放行：' + (verdict?.reason ?? '未知原因'))
      }
    }
    const passRound = assertReviewReleased(review, candidate.head)
    await assertDescendsFromBase({ exec, worktreePath: candidate.path, baseCommit: execution.baseCommit, head: candidate.head })
    const changedFiles = await changedFilesBetween(exec, candidate.path, execution.baseCommit, candidate.head)

    // 零 fetch/写前置：同一 Git 公共目录 + #40 远端身份（全部 URL + 有效推送地址）。
    await assertCommonGitDir({ exec, worktreePath: candidate.path, boundWorkspacePath: repo.workspacePath })
    await assertBoundIdentity({ exec, worktreePath: candidate.path, remoteName, repoBinding: repo })

    const targetHead = await verifyTargetHead({ exec, worktreePath: candidate.path, remoteName, targetBranch: boundTarget })
    const merge = await checkMergeClean({ exec, worktreePath: candidate.path, targetHead, candidateCommit: candidate.head })
    const context = adapterContext({ repo, intake, candidate: { path: candidate.path, branch: execution.branch }, remoteName, targetBranch: boundTarget })

    let active = releaseStore.getActiveByIssue(intake.repoKey, intake.number)

    // 先只读恢复待核实登记：远端可能已创建而回执丢失（含第一次列表暂空）。
    if (active && active.status === 'pending' && active.receipts.length > 0) {
      const recovered = await recoverPendingReadOnly({ record: active, deliveryAdapter, context, releaseStore })
      if (recovered) active = recovered
    }

    if (active && active.status === 'created') {
      const prMatched = await readBackMatch({ deliveryAdapter, context, number: active.pullRequest.number, candidateCommit: active.candidate.commit })
      if (active.candidate.commit === candidate.head) {
        if (!prMatched) return { record: active, created: false, resent: false, held: true, reason: 'PR_STATE_UNKNOWN', superseded: false }
        if (targetHead === active.target.head) return { record: active, created: false, resent: false, held: false, reused: true }
        if (merge.clean) return { record: active, created: false, resent: false, held: false, reused: true, targetAdvanced: true }
        return { record: active, created: false, resent: false, held: true, reason: 'TARGET_CONFLICT', reused: true }
      }
      // 新候选 + 已有正当 PR：按同 PR 更新，不开第二张。
      if (!merge.clean) return { record: active, created: false, resent: false, held: true, reason: 'TARGET_CONFLICT', superseded: false }
      if (typeof deliveryAdapter.pushHead !== 'function') {
        return { record: active, created: false, resent: false, held: true, reason: 'ADAPTER_UPDATE_UNSUPPORTED', superseded: false }
      }
      let record = active
      const retrySame = record.pendingUpdate?.candidateCommit === candidate.head
      if (record.pendingUpdate && !retrySame) {
        // 登记里 pending 的是另一个候选：不能盲目推，等待人工/只读核对。
        return { record, created: false, resent: false, held: true, reason: 'UPDATE_UNCONFIRMED', superseded: false }
      }
      if (retrySame) {
        // 重试优先只读：新 SHA 已落定则完成更新（此时旧 head 已被覆盖，不能先要求旧候选可读回）。
        const settledSnapshot = await readBackMatch({ deliveryAdapter, context, number: record.pullRequest.number, candidateCommit: candidate.head })
        if (settledSnapshot) {
          const settled = releaseStore.updateCandidateSamePr(record.id, {
            candidateCommit: candidate.head,
            base: targetHead,
            detail: '同 PR 更新只读落定：读回 headSha 已等于待核实新候选（number=' + record.pullRequest.number + '）。',
          })
          return { record: settled, created: false, resent: false, held: false, updated: true, superseded: false }
        }
        const oldSnapshot = await readBackMatch({ deliveryAdapter, context, number: record.pullRequest.number, candidateCommit: record.candidate.commit })
        if (!oldSnapshot) return { record, created: false, resent: false, held: true, reason: 'UPDATE_UNCONFIRMED', superseded: false }
        // 旧 SHA 仍在：推送可信丢失（可证 push 阶段），允许重推同一候选。
      } else {
        // 首次更新：先确认原 PR 仍是旧候选，再记录待核实候选并推送。
        if (!prMatched) return { record: active, created: false, resent: false, held: true, reason: 'PR_STATE_UNKNOWN', superseded: false }
        record = releaseStore.markPendingUpdate(record.id, candidate.head)
      }
      const pushed = await deliveryAdapter.pushHead({ ...context, candidateCommit: candidate.head }).then(() => true, () => false)
      if (!pushed) return { record, created: false, resent: false, held: true, reason: 'PUSH_UNCONFIRMED', superseded: false }
      const updatedSnapshot = await readBackMatch({ deliveryAdapter, context, number: record.pullRequest.number, candidateCommit: candidate.head })
      if (!updatedSnapshot) return { record, created: false, resent: false, held: true, reason: 'UPDATE_UNCONFIRMED', superseded: false }
      const updated = releaseStore.updateCandidateSamePr(record.id, {
        candidateCommit: candidate.head,
        base: targetHead,
        detail: '同 PR 更新：新候选精确 SHA 已推送到同一 head 分支并经 verifyPrReadback 读回核对（number=' + record.pullRequest.number + '）。',
      })
      return { record: updated, created: false, resent: true, held: false, updated: true, superseded: false }
    }

    let record = active
    let superseded = false
    if (record && record.candidate.commit !== candidate.head) {
      // 创建未知的登记绝不取代重建（避免第二张 PR）；先保持待处理等待只读落定。
      if (record.receipts.length > 0 || record.lastWritePhase === 'create') {
        return { record, created: false, resent: false, held: true, reason: 'DELIVERY_UNCERTAIN', superseded: false }
      }
      // 无写尝试的纯待处理登记（如目标冲突保持）被新已核对候选原子取代。
      record = releaseStore.begin({
        spaceId: space.id, intake, executionId: execution.id, reviewId: review.id,
        worktreePath: candidate.path, branch: execution.branch, baseCommit: execution.baseCommit,
        candidate: { commit: candidate.head, submittedAt: new Date().toISOString() },
        target: { branch: boundTarget, head: targetHead, verifiedAt: new Date().toISOString() },
        riskNotes: [],
        supersedes: active.id,
      })
      superseded = true
    } else if (!record) {
      record = releaseStore.begin({
        spaceId: space.id, intake, executionId: execution.id, reviewId: review.id,
        worktreePath: candidate.path, branch: execution.branch, baseCommit: execution.baseCommit,
        candidate: { commit: candidate.head, submittedAt: new Date().toISOString() },
        target: { branch: boundTarget, head: targetHead, verifiedAt: new Date().toISOString() },
        riskNotes: [],
      })
    } else if (record.target.head !== targetHead) {
      record = releaseStore.updateTarget(record.id, { head: targetHead, verifiedAt: new Date().toISOString() })
    }

    if (!merge.clean) {
      record = releaseStore.hold(record.id, {
        code: 'TARGET_CONFLICT',
        detail: '目标分支 ' + boundTarget + ' 已前进到 ' + targetHead + '，与候选 ' + candidate.head + ' 存在文本冲突；请由原执行会话变基/合并解决后重跑测试并按影响复验、交独立复审，再重新直提。登记保持待处理，不沿用本次失效证据。',
      })
      return { record, created: false, resent: false, held: true, reason: 'TARGET_CONFLICT', superseded }
    }

    // 已有回执但未确认：绝不重复写远端（除可证 push 阶段的同 SHA 重推）。
    if (record.receipts.length > 0) {
      const hasNumber = record.receipts.some(item => item.prNumber !== null)
      if (hasNumber) {
        return { record, created: false, resent: false, held: true, reason: 'RECEIPT_UNCONFIRMED', superseded }
      }
      const last = record.receipts.at(-1)
      const pushPhase = last.phase === 'push' || (typeof last.detail === 'string' && last.detail.includes('PUSH_FAILED'))
      if (!pushPhase) {
        return { record, created: false, resent: false, held: true, reason: 'DELIVERY_UNCERTAIN', superseded }
      }
      // push 阶段失败且只读检索为空：按 #40 契约允许同一 SHA 重推重建。
    }

    const diffStat = await diffStatBetween(exec, candidate.path, execution.baseCommit, candidate.head)
    const body = buildFinalPrBody({ intake, review, passRound, changedFiles, diffStat, target: { branch: boundTarget, head: targetHead }, candidateHead: candidate.head })
    const title = '[' + intake.repoKey.split('/').pop() + '#' + intake.number + '] ' + review.requirements.title

    // 持久写相位封条：崩溃后重载可见未知窗口，只读恢复前不得再次创建。
    record = releaseStore.markWritePhase(record.id, 'create')
    let raw
    try {
      raw = await deliveryAdapter.create({
        ...context,
        candidateCommit: candidate.head,
        targetHead,
        issueKey,
        title,
        body,
      })
    } catch (error) {
      const phase = typeof error?.phase === 'string' ? error.phase : null
      if (phase === 'push') {
        // 可证 push 阶段：可信地停在 create 之前，清封条，允许后续重推。
        record = releaseStore.markWritePhase(record.id, null)
      }
      record = releaseStore.recordReceipt(record.id, {
        state: 'pending',
        phase,
        prNumber: null,
        prUrl: null,
        head: null,
        base: null,
        detail: '递交异常（' + (error?.code ?? 'UNKNOWN') + '）：' + clip(error?.message ?? error, 400),
      })
      return { record, created: false, resent: true, held: true, reason: error?.code ?? 'DELIVERY_UNCERTAIN', superseded }
    }

    // 待核实/匹配回执契约：创建回执必须经 verifyPrReadback 读回核对才确认。
    const matched = raw && Number.isSafeInteger(raw.number) && raw.number > 0 && typeof raw.url === 'string' && raw.url.trim() !== ''
      ? await readBackMatch({ deliveryAdapter, context, number: raw.number, candidateCommit: candidate.head })
      : null
    record = releaseStore.recordReceipt(record.id, matched
      ? { state: 'confirmed', phase: null, prNumber: raw.number, prUrl: raw.url.trim(), head: candidate.head, base: targetHead, detail: '唯一匹配回执已经 verifyPrReadback 读回核对。' }
      : { state: 'unmatched', phase: null, prNumber: raw?.number ?? null, prUrl: raw?.url ?? null, head: candidate.head, base: targetHead, detail: raw ? '创建回执已收到但读回未通过 verifyPrReadback（仓/编号/分支/SHA 不一致或滞后）；保持待核实，不视为已创建。' : '适配器未返回有效创建回执。' })
    return { record, created: record.status === 'created', resent: true, held: record.status !== 'created', superseded }
  })
}

/** Delivery is never a merge authorization, even after a confirmed final PR. */
export function releaseMergeGate(record) {
  if (!record) return { allowed: false, mergeAuthorized: false, reason: '没有最终 PR 登记。' }
  if (record.mergeAuthorized !== false) return { allowed: false, mergeAuthorized: false, reason: '登记非法携带合入授权。' }
  if (record.status !== 'created') return { allowed: false, mergeAuthorized: false, reason: '最终 PR 状态为 ' + record.status + '，未确认创建不得合入。' }
  return { allowed: false, mergeAuthorized: false, reason: '最终 PR ' + record.pullRequest.url + ' 已确认创建仅完成递交；合入仍需用户针对候选 ' + record.candidate.commit + ' 的明确授权。' }
}
