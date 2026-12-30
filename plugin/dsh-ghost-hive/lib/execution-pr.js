import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseRemoteUrl, sanitizeRemoteUrl } from './inspect.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { mainIssueIdentity } from './worktree.js'

const execFileAsync = promisify(execFile)
const prChains = new Map()

export class ExecutionPrError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ExecutionPrError'
    this.code = code
  }
}

/** Serialize one execution's PR deliveries inside this host process; unrelated issues stay parallel. */
async function withPrLock(key, fn) {
  const previous = prChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  prChains.set(key, tail)
  tail.finally(() => {
    if (prChains.get(key) === tail) prChains.delete(key)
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
    throw new ExecutionPrError(code, `${message}${exit}${detail ? `：${detail}` : ''}`)
  }
  return result.stdout.trim()
}

function canonical(dir) {
  try { return fs.realpathSync(dir) } catch { return null }
}

/** Resolve the bound repository that owns an intake's repo identity inside one space (same rule as worktree preparation). */
function resolveIssueRepo(space, intake) {
  const wanted = String(intake?.repoKey ?? '').toLowerCase()
  const match = allSpaceRepos(space).find(repo => repositoryKey(repo).toLowerCase() === wanted)
  if (!match) {
    throw new ExecutionPrError('REPO_NOT_BOUND', `空间「${space?.name ?? space?.id}」未绑定工单仓库 ${intake?.repoKey}；不能递交执行 PR。`)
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

function urlMatchesIdentity(url, identity) {
  const actual = parseRemoteUrl(url)
  return Boolean(actual && identity
    && actual.host?.toLowerCase() === identity.host
    && actual.owner?.toLowerCase() === identity.owner
    && actual.repo?.toLowerCase() === identity.repo)
}

/** Fetch-side identity: the configured remote URLs must still name the bound repository. */
export async function assertBoundRemote({ exec, worktreePath, repoBinding }) {
  const remoteName = repoBinding.remote?.name ?? 'origin'
  const raw = await gitOrThrow(exec, worktreePath, ['remote', 'get-url', '--all', remoteName], 'REMOTE_UNREADABLE', `无法读取远端 ${remoteName} 的有效地址`)
  const urls = raw.split('\n').map(sanitizeRemoteUrl).filter(Boolean)
  const identity = identityOf(repoBinding)
  const mismatch = urls.find(url => !urlMatchesIdentity(url, identity))
  if (urls.length === 0 || mismatch !== undefined) {
    throw new ExecutionPrError('REMOTE_MISMATCH', `当前 Git 远端 ${remoteName}（${mismatch ?? '无地址'}）与空间绑定的目标仓 ${identity?.host ?? '?'}/${identity?.owner ?? '?'}/${identity?.repo ?? '?'} 不一致；未递交 PR。`)
  }
  return remoteName
}

/** Parse url.<base>.pushInsteadOf / insteadOf rewrite rules from the repository config. */
async function readUrlRewrites({ exec, worktreePath }) {
  const result = await git(exec, worktreePath, ['config', '--get-regexp', '^url\\..*\\.(pushinsteadof|insteadof)$'])
  if (!result.ok) return []
  const rewrites = []
  for (const line of result.stdout.split('\n')) {
    const index = line.indexOf(' ')
    if (index <= 0) continue
    const key = line.slice(0, index).toLowerCase()
    const prefix = line.slice(index + 1).trim()
    if (!prefix) continue
    if (key.endsWith('.pushinsteadof')) rewrites.push({ kind: 'push', base: key.slice('url.'.length, -'.pushinsteadof'.length), prefix })
    else if (key.endsWith('.insteadof')) rewrites.push({ kind: 'fetch', base: key.slice('url.'.length, -'.insteadof'.length), prefix })
  }
  return rewrites
}

function applyRewrite(url, rewrites, kind) {
  let best = null
  for (const rewrite of rewrites) {
    if (rewrite.kind !== kind) continue
    if (!url.startsWith(rewrite.prefix)) continue
    if (best === null || rewrite.prefix.length > best.prefix.length) best = rewrite
  }
  return best ? best.base + url.slice(best.prefix.length) : url
}

/**
 * Write-side identity: compute the URLs Git would actually push to (pushurl if
 * configured, otherwise the fetch URLs, with the longest matching
 * pushInsteadOf rewrite applied, else the longest insteadOf rewrite) and
 * require every one of them to resolve to the bound repository. A pushurl or
 * rewrite that redirects the push elsewhere refuses the delivery.
 */
export async function assertEffectivePushUrl({ exec, worktreePath, remoteName, repoBinding }) {
  const pushRaw = await git(exec, worktreePath, ['config', '--get-all', `remote.${remoteName}.pushurl`])
  let candidates
  if (pushRaw.ok && pushRaw.stdout.trim() !== '') {
    candidates = pushRaw.stdout.trim().split('\n').map(line => line.trim()).filter(Boolean)
  } else {
    const raw = await gitOrThrow(exec, worktreePath, ['remote', 'get-url', '--all', remoteName], 'REMOTE_UNREADABLE', `无法读取远端 ${remoteName} 的有效地址`)
    candidates = raw.split('\n').filter(Boolean)
  }
  const rewrites = await readUrlRewrites({ exec, worktreePath })
  const identity = identityOf(repoBinding)
  // Git applies the longest matching pushInsteadOf for push; only when no
  // pushInsteadOf matches does insteadOf apply.
  const effective = candidates.map(url => {
    const pushRewritten = applyRewrite(url, rewrites, 'push')
    return pushRewritten !== url ? pushRewritten : applyRewrite(url, rewrites, 'fetch')
  })
  const mismatch = effective.find(url => !urlMatchesIdentity(sanitizeRemoteUrl(url), identity))
  if (effective.length === 0 || mismatch !== undefined) {
    throw new ExecutionPrError('PUSH_URL_MISMATCH', `实际推送地址（含 pushurl/pushInsteadOf 改写后）${mismatch ?? '为空'} 与空间绑定的目标仓 ${identity?.host ?? '?'}/${identity?.owner ?? '?'}/${identity?.repo ?? '?'} 不一致；拒绝误投。`)
  }
  return effective
}

/** Read the exact scene Git shows for the reviewed candidate. */
async function readCandidateScene({ exec, worktreePath, expectedBranch, candidateCommit }) {
  const real = canonical(worktreePath)
  if (!real) throw new ExecutionPrError('WORKTREE_MISSING', `执行工作树不存在：${worktreePath}`)
  if (!fs.statSync(real).isDirectory()) throw new ExecutionPrError('WORKTREE_MISSING', `执行工作树不是目录：${real}`)
  const head = await gitOrThrow(exec, real, ['rev-parse', 'HEAD'], 'CANDIDATE_UNREADABLE', '无法读取执行工作树 HEAD')
  if (head !== candidateCommit) {
    throw new ExecutionPrError('CANDIDATE_MISMATCH', `工作树当前提交 ${head} 与独立审查通过的候选提交 ${candidateCommit} 不一致；拒绝把未审或已变的结果递交为执行 PR。`)
  }
  const branch = await git(exec, real, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!branch.ok || branch.stdout.trim() !== expectedBranch) {
    throw new ExecutionPrError('BRANCH_MISMATCH', `工作树当前分支 ${branch.ok ? branch.stdout.trim() : 'detached'} 与登记执行分支 ${expectedBranch} 不一致；拒绝误投。`)
  }
  const status = await gitOrThrow(exec, real, ['status', '--porcelain=v1', '--untracked-files=all'], 'CANDIDATE_UNREADABLE', '无法读取执行工作树状态')
  if (status !== '') {
    throw new ExecutionPrError('WORKTREE_DIRTY', '执行工作树有未提交改动；PR 只递交已审查的候选提交，请先提交或还原未提交增量。')
  }
  return { path: real, head }
}

async function assertDescendsFromBase({ exec, worktreePath, baseCommit, head }) {
  const result = await git(exec, worktreePath, ['merge-base', '--is-ancestor', baseCommit, head])
  if (result.ok) return
  if (result.code === 1) throw new ExecutionPrError('CANDIDATE_BASE_MISMATCH', `候选提交 ${head} 不是派发起点 ${baseCommit} 的后代；可能投错工作树。`)
  throw new ExecutionPrError('CANDIDATE_BASE_UNVERIFIED', `无法核对候选与起点 ${baseCommit} 的关系${result.code === null ? '' : `（git 退出码 ${result.code}）`}。`)
}

/** An active iteration registration is only a valid target while its local branch exists and has not regressed. */
async function assertIntegrationBranchUsable({ exec, worktreePath, iteration }) {
  const ref = `refs/heads/${iteration.branch}`
  const state = await git(exec, worktreePath, ['rev-parse', '--verify', '--quiet', ref])
  if (!state.ok) {
    throw new ExecutionPrError('ITERATION_BRANCH_MISSING', `存在 active 迭代登记 ${iteration.id}，但本地集成分支 ${iteration.branch} 已不存在；不递交。`)
  }
  const tip = state.stdout.trim()
  const lineage = await git(exec, worktreePath, ['merge-base', '--is-ancestor', iteration.integrationCommit, tip])
  if (!lineage.ok) {
    throw new ExecutionPrError('ITERATION_TIP_REGRESSED', `本地集成分支 ${iteration.branch} 当前 tip ${tip} 已不包含登记的最新有效集成提交 ${iteration.integrationCommit}；拒绝递交。`)
  }
  return tip
}

async function changedFiles({ exec, worktreePath, baseCommit, head }) {
  const output = await gitOrThrow(exec, worktreePath, ['diff', '--name-status', `${baseCommit}..${head}`], 'CANDIDATE_DIFF_UNREADABLE', '无法读取候选提交的改动文件')
  return output === '' ? [] : output.split('\n').filter(Boolean)
}

function clip(text, limit = 1200) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

function short(sha) { return String(sha ?? '').slice(0, 12) }

const SHARED_TRACE_START = '<!-- hive-shared-delivery:start -->'
const SHARED_TRACE_END = '<!-- hive-shared-delivery:end -->'

function renderSharedTraceSection(contributions) {
  const lines = [SHARED_TRACE_START, '## 逐单追溯', '']
  for (const item of contributions) {
    const files = Array.isArray(item.changed) && item.changed.length > 0 ? item.changed.join(', ') : '（无）'
    lines.push(`- ${item.issueKey}（${item.issueUrl ?? ''}）：提交 ${short(item.baseCommit)}..${short(item.candidateCommit)}；执行 ${item.executionId}，审查 ${item.reviewId}；改动：${files}`)
  }
  lines.push(SHARED_TRACE_END)
  return lines.join('\n')
}

function markerRangeOf(text) {
  if (typeof text !== 'string') return null
  const start = text.indexOf(SHARED_TRACE_START)
  if (start < 0) return null
  const end = text.indexOf(SHARED_TRACE_END, start + SHARED_TRACE_START.length)
  if (end < 0) return null
  return { start, end: end + SHARED_TRACE_END.length }
}

function mergeSharedPrBody(existingBody, fallbackBody, contributions) {
  if (typeof existingBody !== 'string' || existingBody === '') return fallbackBody
  const section = renderSharedTraceSection(contributions)
  const range = markerRangeOf(existingBody)
  if (range) {
    return existingBody.slice(0, range.start) + section + existingBody.slice(range.end)
  }
  return `${existingBody}\n\n${section}`
}

function preservedSegmentsOf(existingBody) {
  if (typeof existingBody !== 'string') return []
  const range = markerRangeOf(existingBody)
  if (range) {
    return [existingBody.slice(0, range.start).trim(), existingBody.slice(range.end).trim()].filter(Boolean)
  }
  const trimmed = existingBody.trim()
  return trimmed ? [trimmed] : []
}

/**
 * Render the execution PR body. It always links the issue, lists the actual
 * changes, quotes the native test and review evidence, and states the risk;
 * it also states that opening the PR is not integration.
 */
export function buildExecutionPrBody({ issueKey, issueUrl, execution, review, iteration, changed, candidateCommit, contributions = [] }) {
  const passingRound = review.rounds.at(-1)
  const lines = [
    '## 摘要',
    '',
    `- 关联工单：${issueKey}（${issueUrl}）`,
    `- 候选提交：${candidateCommit}（独立审查通过的确切提交）`,
    `- 执行分支：${execution.branch} → 目标集成分支：${iteration.branch}（本轮迭代登记 ${iteration.id}）`,
    '',
    '\`\`\`diff',
    changed.map(entry => ` ${entry}`).join('\n') || ' （无文件改动）',
    '\`\`\`',
    '',
    '## 证据',
    '',
    `- **审查证据：** 独立审查 ${review.id} 第 ${passingRound.round} 轮通过（共 ${review.rounds.length} 轮）；判定 ${passingRound.verdict}；六轴齐全、零问题；mergeAuthorized=false。`,
    '- **测试证据：**',
  ]
  for (const entry of passingRound.tests) {
    lines.push(`  - \`${entry.command}\` → 退出码 ${entry.exitCode}（会话 ${entry.native.sessionId} 事件 ${entry.native.seq}，HEAD ${entry.native.head}）`)
  }
  if (passingRound.tests.length === 0) lines.push('  - （无）')
  lines.push(
    '',
    `- **范围核对：** ${execution.issueKey} 的派发起点 ${short(execution.baseCommit)} → 候选 ${short(candidateCommit)}；工作树 ${execution.worktreePath}。`,
  )
  if (Array.isArray(contributions) && contributions.length > 0) {
    lines.push('', renderSharedTraceSection(contributions))
  }
  lines.push(
    '',
    '## 合并风险',
    '',
    '**门的类型：** 双向门（PR 未合入前可关闭或重推；本路径不产生任何合入动作）',
    '',
    `**影响范围：** ${review.repoKey}`,
    '',
    '- 创建本 PR 只是把独立审查通过的候选递交到本轮集成分支，**不视为已经集成**；合入仍需用户针对该候选提交的明确授权。',
  )
  return lines.join('\n')
}

/**
 * Verify one read-back PR snapshot against the exact delivery request. The
 * receipt number/url alone never proves the PR: the snapshot must come from
 * the target repository and carry the expected base repo+branch, head
 * repo+branch and the reviewed candidate as the head SHA.
 */
export function verifyPrReadback(readback, expected) {
  const fail = (code, message) => { throw new ExecutionPrError(code, message) }
  if (!readback || typeof readback !== 'object') fail('PR_READBACK_INVALID', '远端读回的不是有效的 PR 快照。')
  if (!Number.isSafeInteger(readback.number) || readback.number <= 0) fail('PR_READBACK_INVALID', '远端读回缺少有效编号。')
  if (readback.number !== expected.number) fail('PR_READBACK_MISMATCH', `远端读回编号 ${readback.number} 与创建回执 ${expected.number} 不一致。`)
  let url
  try { url = new URL(String(readback.url ?? '')) } catch { fail('PR_URL_INVALID', '远端读回的 PR 地址无效。') }
  if (url.protocol !== 'https:' || url.username || url.password) fail('PR_URL_INVALID', '远端读回的 PR 地址必须是干净的 https 链接。')
  const wantedPath = `/${expected.owner}/${expected.repo}/pull/${expected.number}`.toLowerCase()
  if (url.hostname.toLowerCase() !== expected.host.toLowerCase() || url.pathname.replace(/\/$/, '').toLowerCase() !== wantedPath) {
    fail('PR_URL_MISMATCH', `远端读回的 PR 地址 ${url.hostname}${url.pathname} 不属于目标仓 ${expected.host}/${expected.owner}/${expected.repo}/pull/${expected.number}。`)
  }
  const sameRepo = ref => ref && ref.owner?.toLowerCase() === expected.owner.toLowerCase() && ref.repo?.toLowerCase() === expected.repo.toLowerCase()
  if (!sameRepo(readback.base)) fail('PR_READBACK_MISMATCH', `远端读回的 base 仓不属于 ${expected.host}/${expected.owner}/${expected.repo}。`)
  if (readback.baseRefName !== expected.baseBranch) fail('PR_READBACK_MISMATCH', `远端读回的 base 分支 ${readback.baseRefName} 与目标集成分支 ${expected.baseBranch} 不一致。`)
  if (!sameRepo(readback.head)) fail('PR_READBACK_MISMATCH', `远端读回的 head 仓不属于 ${expected.host}/${expected.owner}/${expected.repo}。`)
  if (readback.headRefName !== expected.headBranch) fail('PR_READBACK_MISMATCH', `远端读回的 head 分支 ${readback.headRefName} 与执行分支 ${expected.headBranch} 不一致。`)
  if (readback.headSha !== expected.candidateCommit) fail('PR_READBACK_MISMATCH', `远端读回的 head SHA ${readback.headSha} 与审查候选提交 ${expected.candidateCommit} 不一致。`)
  return {
    number: readback.number,
    url: url.toString(),
    baseRepo: `${readback.base.owner}/${readback.base.repo}`,
    baseRefName: readback.baseRefName,
    headRepo: `${readback.head.owner}/${readback.head.repo}`,
    headRefName: readback.headRefName,
    headSha: readback.headSha,
    readAt: new Date().toISOString(),
  }
}

/** A created PR is never an integrated PR; delivery never grants merge authority. */
export function executionPrIntegrationGate(record) {
  if (!record) return { integrated: false, allowed: false, reason: '没有执行 PR 登记。' }
  if (record.integrated !== false) return { integrated: true, allowed: false, reason: '登记状态异常：PR 创建路径从不置 integrated。' }
  return {
    integrated: false,
    allowed: false,
    mergeAuthorized: false,
    reason: '创建执行 PR 只完成递交；集成（合入集成分支）需要用户针对该候选提交的明确授权，本路径不提供合入动作。',
  }
}

function markAttempt(prStore, id, error) {
  prStore.update(id, next => {
    next.attempts += 1
    next.lastError = { code: error?.code ?? 'UNKNOWN', message: clip(error?.message ?? error, 500), at: new Date().toISOString() }
  })
}

/**
 * Deliver one settled, independently reviewed execution result as a PR against
 * this round's registered iteration integration branch. Every mismatch —
 * target repository/remote or effective push URL, execution branch, reviewed
 * candidate commit, or a regressed integration branch — refuses the delivery
 * before any remote write and never records a pending state. The injected
 * adapter ({ create, read }) performs the actual push/create and the
 * read-back; a receipt alone never registers as created. When a write lands
 * without a verifiable receipt the version stays pending-verification and a
 * retry only reads the remote until a matching receipt appears.
 */
export async function createExecutionPr({
  space,
  intake,
  executionStore,
  reviewStore,
  iterationStore,
  prStore,
  prAdapter,
  worktreeStore = null,
  exec = execFileAsync,
}) {
  if (!iterationStore || typeof iterationStore.find !== 'function') throw new ExecutionPrError('ITERATION_STORE_REQUIRED', '缺少迭代集成分支登记存储，不能确定目标集成分支。')
  if (!prStore || typeof prStore.register !== 'function') throw new ExecutionPrError('PR_STORE_REQUIRED', '缺少执行 PR 登记存储。')
  if (!prAdapter || typeof prAdapter.create !== 'function' || typeof prAdapter.read !== 'function' || typeof prAdapter.find !== 'function' || typeof prAdapter.inspectRemoteHead !== 'function') {
    throw new ExecutionPrError('PR_ADAPTER_REQUIRED', '缺少注入的 PR 适配器（create/read/find/inspectRemoteHead；真实宿主用 gh 适配器，夹具用合成 CLI）。')
  }
  const issueRepo = resolveIssueRepo(space, intake)
  const issueKey = `${intake.repoKey}#${intake.number}`
  const wtRecord = worktreeStore?.getByIssue?.(intake.repoKey, intake.number) ?? null
  const lockKey = wtRecord?.sharedDelivery?.key
    ? `shared:${space.id}\u0000${intake.repoKey}\u0000${wtRecord.sharedDelivery.key}`
    : issueKey

  return withPrLock(lockKey, async () => {
    const execution = executionStore.getByIssue(intake.repoKey, intake.number)
    if (!execution) throw new ExecutionPrError('EXECUTION_NOT_FOUND', `工单 ${issueKey} 没有执行登记，不能递交执行 PR。`)
    const review = reviewStore.getByExecution(execution.id)
    if (!review) throw new ExecutionPrError('REVIEW_NOT_FOUND', `执行 ${execution.id} 没有独立审查登记；未经审查不得递交执行 PR。`)
    // One identity chain: space, issue, execution and review must all name the same thing.
    if (execution.spaceId !== space.id || execution.issueKey !== issueKey) {
      throw new ExecutionPrError('IDENTITY_CHAIN_MISMATCH', `执行登记 ${execution.id} 属于 ${execution.spaceId}/${execution.issueKey}，与本次 ${space.id}/${issueKey} 不一致；拒绝误投。`)
    }
    if (review.executionId !== execution.id || review.spaceId !== space.id || review.issueKey !== issueKey) {
      throw new ExecutionPrError('IDENTITY_CHAIN_MISMATCH', `审查登记 ${review.id} 与执行 ${execution.id}/工单 ${issueKey} 不在同一空间与工单链上；拒绝误投。`)
    }
    if (review.status !== 'passed') throw new ExecutionPrError('REVIEW_NOT_PASSED', `独立审查状态为 ${review.status}，未通过不得递交执行 PR。`)
    if (review.mergeAuthorized !== false) throw new ExecutionPrError('MERGE_AUTHORITY_UNEXPECTED', '审查登记异常：PR 创建路径要求 mergeAuthorized 恒为 false。')
    const candidateCommit = review.currentCandidate.commit
    if (review.branch !== execution.branch) {
      throw new ExecutionPrError('BRANCH_MISMATCH', `审查登记分支 ${review.branch} 与执行登记分支 ${execution.branch} 不一致；拒绝误投。`)
    }
    if (typeof execution.worktreePath !== 'string' || !path.isAbsolute(execution.worktreePath)) {
      throw new ExecutionPrError('EXECUTION_SCENE_MISSING', `执行登记 ${execution.id} 缺少已登记的工作树，不能递交。`)
    }
    const main = mainIssueIdentity(intake)
    const scene = await readCandidateScene({ exec, worktreePath: execution.worktreePath, expectedBranch: execution.branch, candidateCommit })
    const common = await gitOrThrow(exec, scene.path, ['rev-parse', '--git-common-dir'], 'WORKTREE_UNVERIFIED', '无法读取执行工作树的公共 Git 目录')
    const repoIdentity = canonical(path.resolve(scene.path, common))
    const iteration = iterationStore.find({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoIdentity })
    if (!iteration) throw new ExecutionPrError('ITERATION_NOT_FOUND', `主单 ${main.key}#${main.number} 在 ${repoIdentity ?? scene.path} 没有已登记的迭代集成分支；没有目标分支，不递交。`)
    if (iteration.status !== 'active') throw new ExecutionPrError('ITERATION_NOT_ACTIVE', `迭代登记 ${iteration.id} 状态为 ${iteration.status}，集成分支不可用；不递交。`)
    await assertIntegrationBranchUsable({ exec, worktreePath: scene.path, iteration })
    const remoteName = await assertBoundRemote({ exec, worktreePath: scene.path, repoBinding: issueRepo })
    const pushUrls = await assertEffectivePushUrl({ exec, worktreePath: scene.path, remoteName, repoBinding: issueRepo })
    await assertDescendsFromBase({ exec, worktreePath: scene.path, baseCommit: execution.baseCommit, head: candidateCommit })
    const sharedDelivery = wtRecord?.sharedDelivery ?? execution.sharedDelivery ?? null
    const issueBaseCommit = wtRecord?.issueBaseCommit ?? execution.issueBaseCommit ?? execution.baseCommit
    if (issueBaseCommit !== execution.baseCommit) {
      await assertDescendsFromBase({ exec, worktreePath: scene.path, baseCommit: issueBaseCommit, head: candidateCommit })
    }
    const changed = await changedFiles({ exec, worktreePath: scene.path, baseCommit: execution.baseCommit, head: candidateCommit })
    const issueChanged = issueBaseCommit === execution.baseCommit
      ? changed
      : await changedFiles({ exec, worktreePath: scene.path, baseCommit: issueBaseCommit, head: candidateCommit })
    const currentContribution = {
      issueKey,
      issueUrl: intake.url,
      executionId: execution.id,
      reviewId: review.id,
      baseCommit: issueBaseCommit,
      candidateCommit,
      changed: issueChanged,
    }
    const mergeContributions = priorList => {
      const list = Array.isArray(priorList) ? priorList.filter(item => item.executionId !== execution.id) : []
      return [...list, currentContribution]
    }
    const priorShared = sharedDelivery?.key && typeof prStore.findBySharedDelivery === 'function'
      ? prStore.findBySharedDelivery(space.id, intake.repoKey, sharedDelivery.key)
      : null
    const reusableShared = priorShared
      && priorShared.status === 'created'
      && priorShared.executionId !== execution.id
      && priorShared.branch === execution.branch
      && priorShared.baseBranch === iteration.branch
      ? priorShared
      : null
    const contributions = sharedDelivery?.key
      ? mergeContributions(reusableShared?.contributions ?? priorShared?.contributions ?? [])
      : []

    const title = `${review.requirements.title} (${issueRepo.repo ?? intake.repo}#${intake.number})`
    const body = buildExecutionPrBody({ issueKey, issueUrl: intake.url, execution, review, iteration, changed, candidateCommit, contributions })
    const identity = identityOf(issueRepo)
    const request = {
      worktreePath: scene.path,
      host: identity.host,
      owner: identity.owner,
      repo: identity.repo,
      number: intake.number,
      head: execution.branch,
      base: iteration.branch,
      candidateCommit,
      title,
      body,
      remoteName,
      originUrl: issueRepo.remote?.url ?? null,
      // The effective push URL already passed the identity check above; the
      // adapter reuses it for both the push and the read-only ls-remote check.
      pushUrl: pushUrls[0],
    }
    const expected = {
      number: null,
      host: identity.host,
      owner: identity.owner,
      repo: identity.repo,
      baseBranch: iteration.branch,
      headBranch: execution.branch,
      candidateCommit,
    }

    const settle = async (record, receipt) => {
      const readExpected = { ...expected, number: receipt.number }
      let readback = null
      try {
        readback = await prAdapter.read({ ...request, number: receipt.number })
      } catch (error) {
        markAttempt(prStore, record.id, error)
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `已收到创建回执但读回失败（${clip(error?.message ?? error, 200)}）；该版本保持待核实，重试只会只读远端，不会重复创建。`)
      }
      let verification
      try {
        verification = verifyPrReadback(readback, readExpected)
      } catch (error) {
        markAttempt(prStore, record.id, error)
        throw error
      }
      const settled = prStore.update(record.id, next => {
        next.status = 'created'
        next.pr = { number: receipt.number, url: receipt.url.trim() }
        next.verification = verification
        next.lastError = null
      })
      return { record: settled, created: true, integrated: false }
    }

    /**
     * One create attempt behind a durable seal. The seal marks the unknown
     * window before the create request can reach the remote; a push-phase
     * failure credibly stops before create (a later write stays allowed),
     * while a create-phase or process loss may only recover read-only. An
     * auth refusal never deletes a record that carries history.
     */
    const sealedCreate = async (record) => {
      prStore.update(record.id, next => { next.lastWritePhase = 'create' })
      try {
        return await prAdapter.create(request)
      } catch (error) {
        if (error?.phase === 'auth') {
          if (record.attempts === 0) {
            prStore.remove(record.id)
          } else {
            // Auth refused before any push: the attempt never entered the
            // unknown window, so restore the previous write-phase knowledge.
            prStore.update(record.id, next => { next.lastWritePhase = record.lastWritePhase })
            markAttempt(prStore, record.id, error)
          }
          throw new ExecutionPrError(error.code ?? 'PR_CREATION_FAILED', `递交前置校验失败：${clip(error?.message ?? error, 500)}`)
        }
        if (error?.phase === 'push') {
          prStore.update(record.id, next => { next.lastWritePhase = 'push' })
        }
        markAttempt(prStore, record.id, error)
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `递交结果未知（${clip(error?.message ?? error, 200)}）；该版本保持待核实，重试先只读核对远端，不会无证据重写。`)
      }
    }

    const settleReceipt = (record, receipt) => {
      if (!receipt || !Number.isSafeInteger(receipt.number) || receipt.number <= 0 || typeof receipt.url !== 'string' || receipt.url.trim() === '') {
        markAttempt(prStore, record.id, { code: 'PR_RECEIPT_INVALID' })
        throw new ExecutionPrError('PR_RECEIPT_INVALID', '创建入口没有返回可核对的回执（number/url）；该版本保持待核实，不登记为 created。')
      }
      const pr = { number: receipt.number, url: receipt.url.trim() }
      const withReceipt = prStore.update(record.id, next => { next.pr = pr })
      return settle(withReceipt, pr)
    }

    const bodyHasContributions = (text, list) => typeof text === 'string'
      && text.trim() !== ''
      && Array.isArray(list)
      && list.length > 0
      && list.every(item => {
        const files = Array.isArray(item.changed) && item.changed.length > 0 ? item.changed : ['（无）']
        return text.includes(item.issueKey)
          && text.includes(short(item.baseCommit))
          && text.includes(short(item.candidateCommit))
          && text.includes(item.executionId)
          && text.includes(item.reviewId)
          && files.every(entry => text.includes(entry))
      })

    const updateSharedPr = async (record) => {
      if (typeof prAdapter.pushHead !== 'function' || typeof prAdapter.update !== 'function') {
        throw new ExecutionPrError('PR_ADAPTER_REQUIRED', '共用 PR 更新需要适配器提供 pushHead 与 update 方法。')
      }
      const readExpected = { ...expected, number: record.pr.number }
      const list = record.contributions ?? contributions
      let remoteHead
      try {
        remoteHead = await prAdapter.inspectRemoteHead(request)
      } catch (error) {
        markAttempt(prStore, record.id, error)
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `共用 PR 待核实，只读检查远端分支失败（${clip(error?.message ?? error, 200)}）；不重复创建。`)
      }
      let currentReadback = null
      try {
        currentReadback = await prAdapter.read({ ...request, number: record.pr.number })
      } catch (error) {
        markAttempt(prStore, record.id, error)
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `共用 PR 待核实，只读读取远端 PR 正文失败（${clip(error?.message ?? error, 200)}）；不盲目覆盖或重复写入。`)
      }
      if (!currentReadback || typeof currentReadback.body !== 'string' || currentReadback.body.trim() === '') {
        markAttempt(prStore, record.id, { code: 'PR_READBACK_INVALID' })
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', '共用 PR 远端读回缺少真实正文，拒绝覆盖或重复写入。')
      }
      if (currentReadback.state && currentReadback.state !== 'open') {
        markAttempt(prStore, record.id, { code: 'PR_NOT_OPEN' })
        throw new ExecutionPrError('PR_NOT_OPEN', `共用 PR #${record.pr.number} 状态为 ${currentReadback.state}，不再追加推送或修改正文。`)
      }
      if (!remoteHead.exists || remoteHead.sha !== candidateCommit) {
        if (remoteHead.exists) {
          const ff = await git(exec, scene.path, ['merge-base', '--is-ancestor', remoteHead.sha, candidateCommit])
          if (!ff.ok) {
            markAttempt(prStore, record.id, { code: 'PR_REMOTE_HEAD_DIVERGED' })
            throw new ExecutionPrError('PR_REMOTE_HEAD_DIVERGED', `远端分支 ${execution.branch} 当前为 ${remoteHead.sha}，不是已审候选 ${candidateCommit} 的祖先；拒绝覆盖共用 PR。`)
          }
        }
        prStore.update(record.id, next => { next.lastWritePhase = 'push' })
        try {
          await prAdapter.pushHead(request)
        } catch (error) {
          markAttempt(prStore, record.id, error)
          throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `共用 PR 推送结果未知（${clip(error?.message ?? error, 200)}）；保持待核实，不重复创建。`)
        }
      }
      const preserved = preservedSegmentsOf(currentReadback.body)
      let readback = currentReadback
      const needsPatch = !bodyHasContributions(currentReadback.body, list)
      if (needsPatch) {
        const mergedBody = mergeSharedPrBody(currentReadback.body, body, list)
        prStore.update(record.id, next => { next.lastWritePhase = 'update' })
        try {
          const { title: _ignoredTitle, ...updateRequest } = request
          await prAdapter.update({ ...updateRequest, number: record.pr.number, body: mergedBody })
        } catch (error) {
          markAttempt(prStore, record.id, error)
          throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `共用 PR 元数据更新结果未知（${clip(error?.message ?? error, 200)}）；保持待核实，重试先只读核对，不重复创建。`)
        }
        try {
          readback = await prAdapter.read({ ...request, number: record.pr.number })
        } catch (error) {
          markAttempt(prStore, record.id, error)
          throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `共用 PR 更新后读回失败（${clip(error?.message ?? error, 200)}）；保持待核实。`)
        }
      } else if (currentReadback.headSha !== candidateCommit) {
        try {
          readback = await prAdapter.read({ ...request, number: record.pr.number })
        } catch (error) {
          markAttempt(prStore, record.id, error)
          throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `共用 PR 推送后读回失败（${clip(error?.message ?? error, 200)}）；保持待核实。`)
        }
      }
      let verification
      try {
        verification = verifyPrReadback(readback, readExpected)
        if (typeof readback.body !== 'string' || readback.body.trim() === '') {
          throw new ExecutionPrError('PR_READBACK_INVALID', '远端读回缺少真实 PR 正文，拒绝登记为 created。')
        }
        if (!bodyHasContributions(readback.body, list)) {
          throw new ExecutionPrError('PR_READBACK_MISMATCH', '远端读回的共用 PR 正文缺少逐单追溯条目。')
        }
        if (preserved.some(segment => !readback.body.includes(segment))) {
          throw new ExecutionPrError('PR_READBACK_MISMATCH', '远端读回的共用 PR 正文丢失原有内容或人工编辑。')
        }
      } catch (error) {
        markAttempt(prStore, record.id, error)
        throw error
      }
      const settled = prStore.update(record.id, next => {
        next.status = 'created'
        next.verification = verification
        next.lastError = null
      })
      return { record: settled, created: false, updated: needsPatch, integrated: false }
    }

    const existing = prStore.findByExecutionCandidate(execution.id, candidateCommit)
    if (existing?.status === 'created') return { record: existing, created: false, integrated: false }
    if (existing?.status === 'pending-verification') {
      if (existing.sharedPrFrom && existing.pr) return updateSharedPr(existing)
      // A previous write may have landed without a verifiable receipt: read first.
      if (existing.pr) return settle(existing, existing.pr)
      // No receipt in hand: look the PR up by its head branch (read-only GET) and
      // settle only an unambiguous exact match.
      let matches = []
      try {
        matches = await prAdapter.find(request)
      } catch (error) {
        markAttempt(prStore, existing.id, error)
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `该候选有待核实记录，按执行分支只读检索远端失败（${clip(error?.message ?? error, 200)}）；不重复创建。`)
      }
      const exact = matches.filter(item => item.headRefName === execution.branch)
      if (exact.length === 1) return settle(existing, { number: exact[0].number, url: exact[0].url })
      if (exact.length > 1) {
        markAttempt(prStore, existing.id, { code: 'PR_REMOTE_AMBIGUOUS' })
        throw new ExecutionPrError('PR_REMOTE_AMBIGUOUS', `远端按执行分支 ${execution.branch} 检索到多个 PR（${exact.map(item => item.number).join(', ')}）；保持待核实，不猜测、不重复创建。`)
      }
      // The list is empty. Further writes are allowed only when the previous
      // attempt credibly stopped at the push phase and never started create;
      // a create-phase stop or a lost process may only recover read-only
      // until a unique matching receipt appears.
      if (existing.lastWritePhase !== 'push') {
        markAttempt(prStore, existing.id, { code: 'PR_UNVERIFIED_PENDING' })
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `该候选有待核实记录（上次停止于 ${existing.lastWritePhase ?? '未知'} 阶段，创建可能已落地但尚未可见）；只读恢复中，列表暂空不重复创建，见到唯一匹配回执才完成。`)
      }
      // Known push-only stop: check the pushed ref itself (read-only ls-remote
      // against the verified push URL) before any re-push of the exact SHA.
      let remoteHead
      try {
        remoteHead = await prAdapter.inspectRemoteHead(request)
      } catch (error) {
        markAttempt(prStore, existing.id, error)
        throw new ExecutionPrError('PR_UNVERIFIED_PENDING', `该候选有待核实记录，只读核对远端分支失败（${clip(error?.message ?? error, 200)}）；不重复创建。`)
      }
      if (remoteHead.exists && remoteHead.sha !== candidateCommit) {
        markAttempt(prStore, existing.id, { code: 'PR_REMOTE_HEAD_DIVERGED' })
        throw new ExecutionPrError('PR_REMOTE_HEAD_DIVERGED', `远端分支 ${execution.branch} 当前为 ${remoteHead.sha}，与已审候选 ${candidateCommit} 不一致；保持待核实，不无证据重写。`)
      }
      const receipt = await sealedCreate(existing)
      return settleReceipt(existing, receipt)
    }

    // Record the pending version before any remote write can land.
    if (reusableShared) {
      await assertDescendsFromBase({ exec, worktreePath: scene.path, baseCommit: reusableShared.candidateCommit, head: candidateCommit })
      const { record: pending } = prStore.register({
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
        worktreePath: scene.path,
        branch: execution.branch,
        baseBranch: iteration.branch,
        candidateCommit,
        title,
        body,
        sharedDelivery: { key: sharedDelivery.key, primaryIssueKey: sharedDelivery.primaryIssueKey },
        sharedPrFrom: reusableShared.id,
        contributions,
        pr: { number: reusableShared.pr.number, url: reusableShared.pr.url },
        lastWritePhase: 'push',
      })
      return updateSharedPr(pending)
    }
    const { record: pending } = prStore.register({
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
      worktreePath: scene.path,
      branch: execution.branch,
      baseBranch: iteration.branch,
      candidateCommit,
      title,
      body,
      ...(sharedDelivery?.key ? {
        sharedDelivery: { key: sharedDelivery.key, primaryIssueKey: sharedDelivery.primaryIssueKey },
        contributions,
      } : {}),
    })
    const receipt = await sealedCreate(pending)
    return settleReceipt(pending, receipt)
  })
}
