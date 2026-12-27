import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveIssueRepo, assertBoundReadUrl } from './integration-merge.js'
import { reworkDeliveryGate } from './downstream-rework.js'

const execFileAsync = promisify(execFile)

const settleChains = new Map()

/** Serialize settle attempts of one issue inside this host process: a pending record is a write seal — a concurrent caller never sends a second PATCH. */
async function withSettleLock(key, fn) {
  const previous = settleChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  settleChains.set(key, tail)
  tail.finally(() => {
    if (settleChains.get(key) === tail) settleChains.delete(key)
  })
  return run
}

export class IntegrationSettleError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IntegrationSettleError'
    this.code = code
  }
}

function clip(text, limit = 1200) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/**
 * The settle gate states the boundary out loud: a settled integration merge only
 * authorizes closing the exact sub-issue named by the merge record. It never
 * authorizes closing the main issue, merging into a formal branch, or any other
 * issue-state action — those stay with the human coordinator.
 */
export function integrationSettleGate(record) {
  if (!record) return { settled: false, allowed: false, reason: '没有关单登记。' }
  if (record.status !== 'closed') return { settled: false, allowed: false, reason: `关单登记状态为 ${record.status}，未关闭。` }
  return {
    settled: true,
    allowed: false,
    reason: '子单已按集成回执关闭；主单、其它工单与正式分支动作均不在本路径授权内。',
  }
}

function markAttempt(settleStore, id, error) {
  settleStore.update(id, next => {
    next.attempts += 1
    next.lastError = { code: error?.code ?? 'UNKNOWN', message: clip(error?.message ?? error, 500), at: new Date().toISOString() }
  })
}

function isClosedSnapshot(snapshot) {
  return snapshot && snapshot.state === 'closed' && typeof snapshot.closedAt === 'string' && snapshot.closedAt.trim() !== ''
}

function parseIssueKey(key) {
  const match = /^(.+)#(\d+)$/.exec(String(key ?? '').trim())
  if (!match) return null
  const number = Number(match[2])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return { key: match[1], number }
}

/**
 * Big-int-safe ordering for exact decimal event-id strings (#29 string scheme): compare
 * by digit length, then lexicographically. Ids are identifiers, never numbers.
 */
export function compareEventIds(a, b) {
  const left = String(a).replace(/^0+/, '') || '0'
  const right = String(b).replace(/^0+/, '') || '0'
  if (left.length !== right.length) return left.length < right.length ? -1 : 1
  return left === right ? 0 : left < right ? -1 : 1
}

/** Highest event id of a stream as an exact string, or null when the stream is verifiably empty. */
export function maxEventId(events) {
  let max = null
  for (const entry of events) {
    if (max === null || compareEventIds(entry.id, max) > 0) max = entry.id
  }
  return max
}

export function closeTimeMatches(eventAt, receiptClosedAt) {
  const a = Date.parse(eventAt)
  const b = Date.parse(receiptClosedAt)
  if (Number.isFinite(a) && Number.isFinite(b)) return Math.abs(a - b) <= 2000
  return eventAt === receiptClosedAt
}

/**
 * Attribution proof (Q29), receipt-anchored: settling requires a SAVED successful write
 * receipt whose server-side close time matches the stream — exactly ONE close after our
 * pre-write watermark, the LATEST event, by the verified bound account, at the receipt's
 * close time. A same-account manual close with no saved write receipt satisfies none of
 * this and is recorded honestly as "remote closed, source unattributed"; it is never
 * impersonated as the Hive receipt.
 */
export function attributeClose({ events, watermark, login, receiptClosedAt }) {
  if (typeof receiptClosedAt !== 'string' || receiptClosedAt.trim() === '') return { attributed: null, reason: 'no-saved-receipt' }
  const after = events.filter(entry => entry.event === 'closed' && (watermark === null || compareEventIds(entry.id, watermark) > 0))
  const latest = events.length > 0 ? events[events.length - 1] : null
  const attributed = after.length === 1 && latest && latest.id === after[0].id
    && after[0].actor === login && closeTimeMatches(after[0].at, receiptClosedAt)
    ? after[0]
    : null
  return { attributed, after, latest }
}

/** Stream completeness: GitHub issue events are append-only, so a previously watermarked event must still be present. */
export function streamIncomplete(events, watermark) {
  return watermark !== null && !events.some(entry => entry.id === watermark)
}

/**
 * Close one settled sub-issue on the strength of its actual integration receipt.
 *
 * Authorization chain — call parameters are never trusted as the sole authority:
 *   - the trusted parent/child ledger (#19 intake store) must hold a taken-over record
 *     for this exact repoKey+number in this space; a missing, cancelled or drifted
 *     scope refuses with zero remote calls;
 *   - the parent reference (from the LEDGER, not the parameter) must be a full
 *     repoKey+number pointing at a DIFFERENT issue — same-number sub-issues in other
 *     repositories are sub-issues, while the main issue itself is unreachable;
 *   - the #41 protected-merge registration must be status 'merged' and its receipt
 *     re-verified live, entirely read-only: PR merged with the recorded merge commit,
 *     the same repo/base branch/head branch and reviewed candidate SHA; the integration
 *     branch still contains that merge commit (ancestry); the commit's parents are the
 *     recorded base tip and candidate; and the merge commit's REAL affected paths
 *     (rename/delete aware, computed from the commit itself) are each retained at the
 *     tip exactly as merged. An empty path set, an in-scope drift (full or partial
 *     revert, revert-plus-unrelated-edit), or any unreadable proof refuses the close.
 * Only when every read-only proof passes does the single allowed write happen: one REST
 * close of the exact sub-issue. Settlement additionally requires event-stream
 * attribution (Q29): exactly one close after the pre-write watermark, latest, by the
 * verified account. A lost or uncertain close keeps the version pending-verification
 * and recovery is read-only only — if the issue reads back closed with attributable
 * evidence the receipt settles the version; if the closure is attributable to someone
 * else it is recorded as remote-closed-source-unattributed and never re-sent. Merge
 * failures and close failures use disjoint error codes.
 */
export async function settleIntegrationMerge({
  space,
  intake,
  intakeStore,
  iterationStore,
  mergeStore,
  settleStore,
  settleAdapter,
  reworkStore = null,
  mergeRecordId,
  exec = execFileAsync,
  env = process.env,
  beforeClose = null,
}) {
  if (!settleStore || typeof settleStore.register !== 'function') throw new IntegrationSettleError('SETTLE_STORE_REQUIRED', '缺少关单登记存储。')
  if (!mergeStore || typeof mergeStore.list !== 'function') throw new IntegrationSettleError('MERGE_STORE_REQUIRED', '缺少受保护合并登记存储。')
  if (!iterationStore || typeof iterationStore.getById !== 'function') throw new IntegrationSettleError('ITERATION_STORE_REQUIRED', '缺少迭代集成分支登记存储；无法核对父单是否本轮可信根。')
  if (!intakeStore || typeof intakeStore.getTakeover !== 'function') throw new IntegrationSettleError('INTAKE_STORE_REQUIRED', '缺少可信父子台账（intake store）；不相信调用参数作唯一授权。')
  if (!settleAdapter || typeof settleAdapter.authenticate !== 'function' || typeof settleAdapter.readIssue !== 'function'
    || typeof settleAdapter.readIssueEvents !== 'function' || typeof settleAdapter.readPr !== 'function'
    || typeof settleAdapter.readIntegrationState !== 'function' || typeof settleAdapter.closeIssue !== 'function') {
    throw new IntegrationSettleError('SETTLE_ADAPTER_REQUIRED', '缺少注入的关单适配器（authenticate/readIssue/readIssueEvents/readPr/readIntegrationState/closeIssue；真实宿主用 gh 适配器，夹具用合成 CLI）。')
  }

  return withSettleLock(String(intake?.repoKey ?? '') + '\u0000' + String(intake?.number ?? ''), async () => {
    const issueRepo = resolveIssueRepo(space, intake)
    const worktreePath = (() => { try { return fs.realpathSync(issueRepo.workspacePath) } catch { return null } })()
    if (!worktreePath) throw new IntegrationSettleError('WORKTREE_MISSING', `空间绑定工作区不存在：${issueRepo.workspacePath}`)

    const issueKeyOf = record => `${record.repoKey}#${record.number}`
    // Trusted scope from the ledger — never from the caller's parameter object alone.
    const trusted = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
    if (!trusted) throw new IntegrationSettleError('SCOPE_NOT_TRUSTED', `工单 ${intake.repoKey}#${intake.number} 没有可信父子台账记录；不据参数关单，零远端调用。`)
    if (trusted.takeover?.state !== 'taken-over') throw new IntegrationSettleError('SCOPE_CANCELLED', `工单 ${intake.repoKey}#${intake.number} 的接管范围为 ${trusted.takeover?.state ?? '未知'}（已取消/失效）；零写。`)
    // #28 reality: a cancellation may keep takeover.state='taken-over' alongside an explicit
    // scope.state='cancelled'. Either shape refuses before any remote call.
    if (trusted.scope && typeof trusted.scope === 'object' && trusted.scope.state === 'cancelled') {
      throw new IntegrationSettleError('SCOPE_CANCELLED', `工单 ${trusted.repoKey}#${trusted.number} 的 scope.state=cancelled（#28 取消形态）；零写。`)
    }
    if (trusted.spaceId !== space.id || trusted.repoKey !== intake.repoKey || trusted.number !== intake.number) {
      throw new IntegrationSettleError('SCOPE_DRIFT', `调用参数与可信台账不一致（台账 ${trusted.spaceId}/${trusted.repoKey}#${trusted.number}）；拒绝据漂移记录关单，零写。`)
    }
    if (intake.parentKey !== undefined && intake.parentKey !== trusted.parentKey) {
      throw new IntegrationSettleError('SCOPE_DRIFT', `调用参数 parentKey 与可信台账不一致；拒绝据漂移记录关单，零写。`)
    }
    const issueKey = issueKeyOf(trusted)
    // Full repoKey+number parent identity: a same-number issue in another repository is a
    // sub-issue; only the ledger's own issue as parent means main.
    const parent = parseIssueKey(trusted.parentKey)
    if (!parent) throw new IntegrationSettleError('NOT_A_SUBISSUE', `工单 ${issueKey} 在可信台账中没有完整父单引用（repoKey#number）；本路径只关闭执行子单，零写。`)
    if (parent.key === trusted.repoKey && parent.number === trusted.number) {
      throw new IntegrationSettleError('MAIN_ISSUE_NOT_CLOSEABLE', `工单 ${issueKey} 是主单本身；主单保持开放，集成回执只授权关闭对应执行子单。`)
    }

    const mergeRecord = mergeStore.list().find(item => item.id === mergeRecordId)
    if (!mergeRecord) throw new IntegrationSettleError('MERGE_RECORD_NOT_FOUND', `受保护合并登记 ${mergeRecordId} 不存在；没有集成结果依据，不关单。`)
    if (mergeRecord.spaceId !== space.id || mergeRecord.issueKey !== issueKey) {
      throw new IntegrationSettleError('IDENTITY_CHAIN_MISMATCH', `合并登记 ${mergeRecord.id} 属于 ${mergeRecord.spaceId}/${mergeRecord.issueKey}，与本次 ${space.id}/${issueKey} 不一致；拒绝误关。`)
    }
    if (mergeRecord.number !== trusted.number || mergeRecord.repoKey !== trusted.repoKey) {
      throw new IntegrationSettleError('IDENTITY_CHAIN_MISMATCH', `合并登记 ${mergeRecord.id} 指向工单 #${mergeRecord.number}，与本次 #${trusted.number} 不一致；拒绝误关。`)
    }
    if (mergeRecord.status !== 'merged' || !mergeRecord.merge) {
      throw new IntegrationSettleError('NOT_MERGED', `合并登记 ${mergeRecord.id} 状态为 ${mergeRecord.status}；未合入、撤销或结果不明时不误关。`)
    }

    // The parent must authorize THIS round: it has to be the trusted root of the very
    // iteration the merge registration belongs to — another parent can never authorize.
    if (reworkStore) {
      const verdict = reworkDeliveryGate({ store: reworkStore, issueKey, finalEvidenceIds: [mergeRecord.candidateCommit, mergeRecord.merge.commit] })
      if (!verdict.allowed) throw new IntegrationSettleError('DOWNSTREAM_REWORK_GATE', '下游返工证据门禁拒绝关单：' + clip(verdict.reasons.join('；'), 300))
    }
    const iteration = iterationStore.getById(mergeRecord.iterationId)
    if (!iteration) throw new IntegrationSettleError('ITERATION_NOT_FOUND', `合并登记 ${mergeRecord.id} 指向的迭代登记 ${mergeRecord.iterationId} 不存在；不能核对可信根，零写。`)
    if (iteration.mainKey !== parent.key || iteration.mainNumber !== parent.number) {
      throw new IntegrationSettleError('SCOPE_ROOT_MISMATCH', `台账父单 ${parent.key}#${parent.number} 不是本轮合并登记所属迭代（${iteration.mainKey}#${iteration.mainNumber}）的可信根；另一个父单不能授权，零写。`)
    }
    // Root record + root plan applicability (multi-iteration reality, #28): cancellation can
    // live in the root plan's item flags rather than in takeover state.
    const root = intakeStore.getTakeover({ repoKey: parent.key, number: parent.number })
    if (!root) throw new IntegrationSettleError('SCOPE_ROOT_UNKNOWN', `父单 ${parent.key}#${parent.number} 没有可信根记录；不据悬空父引用授权，零写。`)
    if (root.scope && typeof root.scope === 'object' && root.scope.state === 'cancelled') {
      throw new IntegrationSettleError('SCOPE_CANCELLED', `根单 ${parent.key}#${parent.number} 的 scope.state=cancelled；零写。`)
    }
    if (root.plan && typeof root.plan === 'object' && Array.isArray(root.plan.items)) {
      const item = root.plan.items.find(entry => entry?.key === issueKey)
      if (!item) throw new IntegrationSettleError('SCOPE_OUT_OF_PLAN', `工单 ${issueKey} 不在根单 ${parent.key}#${parent.number} 的适用计划内；多迭代按该根范围判定，零写。`)
      if (item.cancelled === true) throw new IntegrationSettleError('SCOPE_CANCELLED', `根计划中 ${issueKey} 标记 cancelled；零写。`)
      if (item.included === false) throw new IntegrationSettleError('SCOPE_CANCELLED', `根计划中 ${issueKey} included=false（明确排除/移出）；零写。`)
    }

    const identity = issueRepo.remote
    if (!identity?.host || !identity?.owner || !identity?.repo) throw new IntegrationSettleError('REPO_NOT_BOUND', `空间「${space?.name ?? space?.id}」的仓库绑定缺少远端身份；不能执行关单。`)
    const baseRequest = {
      worktreePath,
      host: identity.host.toLowerCase(),
      owner: identity.owner.toLowerCase(),
      repo: identity.repo.toLowerCase(),
      originUrl: identity.url ?? null,
    }
    // Read-side identity before any fetch: the effective fetch addresses (with insteadOf
    // rewrites) must resolve to the bound repository; never guess from a mutable origin.
    baseRequest.readUrl = await assertBoundReadUrl({ exec, worktreePath, repoBinding: issueRepo })

    /**
     * Every live proof this close rests on, read-only. Throws IntegrationSettleError on any gap.
     * The checkRetention flag is only for the close DECISION: an already-settled record re-entered
     * for confirmation keeps its historical receipt — later in-scope drift is new context for
     * humans, not a reason to rewrite the settled close — so re-entry verifies presence/ancestry only.
     */
    const verifyReceiptsReadOnly = async ({ checkRetention = true } = {}) => {
      const account = issueRepo.account ?? {}
      const auth = await settleAdapter.authenticate(baseRequest)
      if (account.status !== 'verified' || typeof account.login !== 'string' || account.login.trim() === '') {
        throw new IntegrationSettleError('ACCOUNT_UNVERIFIED', `空间绑定账号状态为 ${account.status ?? 'unknown'}；关单要求已核实的绑定账号，不关。`)
      }
      if (String(auth.login).toLowerCase() !== account.login.toLowerCase()) {
        throw new IntegrationSettleError('ACCOUNT_MISMATCH', `实时认证登录 ${auth.login} 与空间绑定账号 ${account.login} 不一致；拒绝关单。`)
      }
      // Fresh PR truth: the same repo, base branch, head branch and reviewed candidate SHA.
      const pr = await settleAdapter.readPr({ ...baseRequest, number: mergeRecord.pr.number })
      if (pr.number !== mergeRecord.pr.number) throw new IntegrationSettleError('PR_RECEIPT_MISMATCH', `远端读回 PR 编号 ${pr.number} 与登记回执 ${mergeRecord.pr.number} 不一致；待核实。`)
      if (String(pr.base?.owner ?? '').toLowerCase() !== baseRequest.owner || String(pr.base?.repo ?? '').toLowerCase() !== baseRequest.repo) {
        throw new IntegrationSettleError('PR_RECEIPT_MISMATCH', `远端 PR #${pr.number} 属于 ${pr.base?.owner ?? '?'}/${pr.base?.repo ?? '?'}，与绑定仓 ${baseRequest.owner}/${baseRequest.repo} 不一致；拒绝误关。`)
      }
      if (pr.baseRefName !== mergeRecord.baseBranch) throw new IntegrationSettleError('PR_RECEIPT_MISMATCH', `远端 PR base 分支 ${pr.baseRefName ?? '?'} 与登记集成分支 ${mergeRecord.baseBranch} 不一致；拒绝误关。`)
      if (pr.headRefName !== mergeRecord.branch || pr.headSha !== mergeRecord.candidateCommit) {
        throw new IntegrationSettleError('PR_RECEIPT_MISMATCH', `远端 PR head ${pr.headRefName ?? '?'}@${pr.headSha ?? '?'} 与登记执行分支 ${mergeRecord.branch} 的受审候选 ${mergeRecord.candidateCommit} 不一致；拒绝误关。`)
      }
      if (!pr.merged || pr.mergeCommitSha !== mergeRecord.merge.commit) {
        throw new IntegrationSettleError('MERGE_RECEIPT_LOST', `远端 PR #${mergeRecord.pr.number} 未读回 merged 状态或 merge_commit_sha 与登记合并提交 ${mergeRecord.merge.commit} 不符；集成回执不明，不误关。`)
      }
      const state = await settleAdapter.readIntegrationState({
        ...baseRequest,
        branch: mergeRecord.baseBranch,
        mergeCommit: mergeRecord.merge.commit,
        baseTip: mergeRecord.merge.baseTipBefore,
        candidateCommit: mergeRecord.candidateCommit,
      })
      if (!state.containsMerge) {
        throw new IntegrationSettleError('INTEGRATION_REWRITTEN', `远端集成分支 ${mergeRecord.baseBranch} 当前 tip ${state.tip} 已不包含登记合并提交 ${mergeRecord.merge.commit}；集成结果已被撤销或改写，不误关。`)
      }
      if (state.parents[0] !== mergeRecord.merge.baseTipBefore || state.parents[1] !== mergeRecord.candidateCommit) {
        throw new IntegrationSettleError('MERGE_RECEIPT_LOST', `远端合并提交父节点为 ${state.parents.join(', ')}，与登记基准 ${mergeRecord.merge.baseTipBefore} + 受审候选 ${mergeRecord.candidateCommit} 不一致；集成回执不明，不误关。`)
      }
      if (checkRetention) {
        if (!Array.isArray(state.affectedPaths) || state.affectedPaths.length === 0) {
          throw new IntegrationSettleError('INTEGRATION_RESULT_EMPTY', `登记合并提交 ${mergeRecord.merge.commit} 相对第一父没有可核对的受影响路径（空缺或不明）；证据缺口不关单。`)
        }
        if (state.revertedPaths.length > 0) {
          throw new IntegrationSettleError('INTEGRATION_REVERTED', `候选实际集成路径在集成分支上已被整体撤销（${clip(state.revertedPaths.join(', '), 200)}）；撤销证据存在时不误关。`)
        }
        if (state.modifiedPaths.length > 0) {
          throw new IntegrationSettleError('INTEGRATION_MODIFIED', `候选实际集成范围内 tip 与合并提交不同且无法用现有证据证明保留（${clip(state.modifiedPaths.join(', '), 200)}）；待核实不发 PATCH。无关路径的变化不影响关单。`)
      }
      }
      // The issue must be a real work item (PR-typed numbers are rejected by the adapter);
      // event-stream gaps are evidence gaps, never passes.
      let issue
      let events
      try {
        issue = await settleAdapter.readIssue({ ...baseRequest, number: trusted.number })
      } catch (error) {
        if (error?.code === 'ISSUE_IS_PULL_REQUEST') throw new IntegrationSettleError('ISSUE_IS_PULL_REQUEST', error.message)
        throw new IntegrationSettleError(error?.code ?? 'ISSUE_READ_FAILED', `读取工单 #${trusted.number} 失败：${clip(error?.message ?? error, 300)}`)
      }
      try {
        events = await settleAdapter.readIssueEvents({ ...baseRequest, number: trusted.number })
      } catch (error) {
        throw new IntegrationSettleError(error?.code ?? 'ISSUE_EVENTS_UNREADABLE', `读取工单 #${trusted.number} 事件流失败：${clip(error?.message ?? error, 300)}；事件无法核对不关单。`)
      }
      return { auth, pr, state, issue, events }
    }

    const existing = settleStore.findByMerge(mergeRecord.id)

    // Settled re-entry: read-only confirmation. The issue must still be closed, the merge
    // still contained, and the recorded attribution event still the latest close — a reopen
    // or an attribution break is a state change a human made on purpose: report it, never re-close.
    if (existing?.status === 'closed') {
      const { issue, state, events } = await verifyReceiptsReadOnly({ checkRetention: false })
      if (issue.state !== 'closed') {
        throw new IntegrationSettleError('CLOSE_STATE_UNKNOWN', `登记已关闭的子单 #${trusted.number} 远端读回状态为 ${issue.state}（被人工重开？）；不自动重关，请人工核对。`)
      }
      if (!state.containsMerge) {
        throw new IntegrationSettleError('INTEGRATION_REWRITTEN', `远端集成分支已不包含登记合并提交 ${mergeRecord.merge.commit}；已关闭子单的集成依据被撤销，请人工核对。`)
      }
      if (typeof existing.close?.eventId === 'number') {
        const latest = events.length > 0 ? events[events.length - 1] : null
        if (!latest || latest.id !== existing.close.eventId || latest.event !== 'closed') {
          throw new IntegrationSettleError('CLOSE_STATE_UNKNOWN', `登记关闭事件 #${existing.close.eventId} 已不再是该工单最新事件（人工重开/改动？）；不自动重关，请人工核对。`)
        }
      }
      return { record: existing, closed: false, settled: true }
    }

    if (existing?.status === 'pending-verification') {
      // The single write already happened (or its outcome is unknown): NEVER write again.
      // Read-only recovery only — a closed issue whose close is attributable to the verified
      // account after the watermark settles the version; any other closure is recorded
      // honestly as remote-closed-source-unattributed and never re-sent.
      const { auth, issue, state, events } = await verifyReceiptsReadOnly()
      if (!state.containsMerge) {
        throw new IntegrationSettleError('INTEGRATION_REWRITTEN', `远端集成分支已不包含登记合并提交 ${mergeRecord.merge.commit}；保持待核实，请人工核对。`)
      }
      if (isClosedSnapshot(issue)) {
        if (streamIncomplete(events, existing.eventWatermark)) {
          markAttempt(settleStore, existing.id, {
            code: 'ISSUE_EVENTS_INCOMPLETE',
            message: `事件流不完整：写入前水位事件 ${existing.eventWatermark} 在最新分页读取中缺失（缺页或历史被改写）；无法核对归因，不重发。`,
          })
          throw new IntegrationSettleError('ISSUE_EVENTS_INCOMPLETE', `工单 #${trusted.number} 事件流缺页或历史被改写；保持待核实，只读恢复，不重发。`)
        }
        // Without a SAVED successful write receipt, a same-account manual close is
        // indistinguishable from our own — the lead's exact repro — so it never settles.
        const receipt = existing.lastCloseReceipt
        const validReceipt = receipt && receipt.number === trusted.number && receipt.state === 'closed'
          && typeof receipt.closedAt === 'string' && receipt.closedAt.trim() !== ''
        if (!validReceipt) {
          markAttempt(settleStore, existing.id, {
            code: 'CLOSE_ATTRIBUTION_UNKNOWN',
            message: `远端工单 #${trusted.number} 已关闭（closedAt ${issue.closedAt}），但本版本没有已保存的成功写回执（合法仓/编号/关闭时间）；单次同账号人工关单也无法归因；如实记录远端已关闭、来源待核实，不登记 Hive 成功，不重发。`,
          })
          throw new IntegrationSettleError('CLOSE_ATTRIBUTION_UNKNOWN', `远端工单 #${trusted.number} 已关闭（${issue.closedAt}）但无已保存成功写回执，来源待核实；登记保持待核实，不冒充 Hive，不重发。`)
        }
        const { attributed } = attributeClose({ events, watermark: existing.eventWatermark, login: auth.login, receiptClosedAt: receipt.closedAt })
        if (attributed) {
          const settled = settleStore.update(existing.id, next => {
            next.status = 'closed'
            next.close = { state: 'closed', closedAt: issue.closedAt, readBackAt: new Date().toISOString(), eventId: attributed.id, actor: attributed.actor }
            next.lastCloseReceipt = null
            next.lastError = null
          })
          return { record: settled, closed: true, settled: true }
        }
        markAttempt(settleStore, existing.id, {
          code: 'CLOSE_ATTRIBUTION_UNKNOWN',
          message: `远端工单 #${trusted.number} 已关闭（closedAt ${issue.closedAt}）且有已保存写回执，但最新关闭事件与回执不匹配（操作者/时间与回执不符，或水位后不止一条 close）；如实记录来源待核实，不冒充 Hive 回执，不重发。`,
        })
        throw new IntegrationSettleError('CLOSE_ATTRIBUTION_UNKNOWN', `远端工单 #${trusted.number} 已关闭但最新关闭事件与已保存回执不匹配；登记保持待核实，不冒充 Hive，不重发。`)
      }
      markAttempt(settleStore, existing.id, { code: 'CLOSE_UNVERIFIED', message: `上次关单已开始、结果未知，远端工单 #${trusted.number} 读回 ${issue.state}；保持待核实，只读恢复，不再二次写入。` })
      throw new IntegrationSettleError('CLOSE_UNVERIFIED', `上次关单已开始、结果未知，远端工单 #${trusted.number} 读回 ${issue.state}；保持待核实，只读恢复，不再二次写入。`)
    } else if (existing) {
      throw new IntegrationSettleError('CLOSE_STATE_UNKNOWN', `关单登记 ${existing.id} 状态异常：${existing.status}。`)
    }

    // All read-only proofs must pass BEFORE any write; a refusal never records a pending state.
    const { auth, issue, events } = await verifyReceiptsReadOnly()
    if (issue.state !== 'open') {
      throw new IntegrationSettleError('ISSUE_NOT_OPEN', `远端工单 #${trusted.number} 状态为 ${issue.state}；只有 open 的子单按集成回执关闭，不误关。`)
    }
    const watermark = maxEventId(events)
    // #216: real integration merge success stays recorded, but the child close
    // waits until its action receipt is archived and verified. Retry is read-only
    // for the merge; it never calls the merge adapter again.
    if (typeof beforeClose === 'function') {
      const archiveGate = await beforeClose({ phase: 'close', record: mergeRecord })
      if (archiveGate?.allow !== true) return { record: mergeRecord, closed: false, settled: false, held: true, reason: archiveGate?.reason ?? 'DELIVERY_RECEIPT_REQUIRED', readiness: archiveGate?.readiness ?? archiveGate?.pending ?? null, detail: archiveGate?.gap ?? archiveGate?.detail ?? null }
    }

    const { record: pending } = settleStore.register({
      spaceId: space.id,
      issueKey,
      repoKey: trusted.repoKey,
      host: trusted.host,
      owner: trusted.owner,
      repo: trusted.repo,
      number: trusted.number,
      integrationMergeId: mergeRecord.id,
      iterationId: mergeRecord.iterationId,
      executionPrId: mergeRecord.executionPrId,
      candidateCommit: mergeRecord.candidateCommit,
      mergeCommit: mergeRecord.merge.commit,
      branch: mergeRecord.baseBranch,
      eventWatermark: watermark,
    })
    settleStore.update(pending.id, next => { next.lastWritePhase = 'close' })
    let receipt
    try {
      receipt = await settleAdapter.closeIssue({ ...baseRequest, number: trusted.number })
    } catch (error) {
      if (error?.phase === 'auth') {
        if (pending.attempts === 0) settleStore.remove(pending.id)
        else markAttempt(settleStore, pending.id, error)
        throw new IntegrationSettleError(error.code ?? 'CLOSE_FAILED', `关单前置校验失败：${clip(error?.message ?? error, 500)}`)
      }
      markAttempt(settleStore, pending.id, {
        code: error?.code ?? 'CLOSE_UNKNOWN',
        message: `关单结果未知（${clip(error?.message ?? error, 200)}）；该版本保持待核实，先只读核对远端，不盲重发。关单失败与合并失败分别记录，互不冒充。`,
      })
      if (error?.code === 'CLOSE_FORBIDDEN') {
        throw new IntegrationSettleError('CLOSE_FORBIDDEN', error.message)
      }
      throw new IntegrationSettleError('CLOSE_UNVERIFIED', `关单结果未知（${clip(error?.message ?? error, 200)}）；该版本保持待核实，先只读核对远端，不盲重发。关单失败与合并失败分别记录，互不冒充。`)
    }
    if (!receipt || receipt.number !== trusted.number || receipt.state !== 'closed') {
      markAttempt(settleStore, pending.id, { code: 'CLOSE_RECEIPT_INVALID', message: '关单入口没有返回可核对的回执（number/closed）；该版本保持待核实。' })
      throw new IntegrationSettleError('CLOSE_UNVERIFIED', '关单入口没有返回可核对的回执（number/closed）；该版本保持待核实。')
    }
    const withReceipt = settleStore.update(pending.id, next => { next.lastCloseReceipt = receipt })
    // Read the closed state AND the event stream back fresh — neither the reply nor a bare
    // closed+closedAt alone ever settles the version. A momentarily unreadable event stream
    // keeps the version pending WITH its saved receipt; a later read-only retry can settle.
    const readBack = await settleAdapter.readIssue({ ...baseRequest, number: trusted.number })
    if (!isClosedSnapshot(readBack)) {
      markAttempt(settleStore, withReceipt.id, { code: 'CLOSE_RECEIPT_LOST', message: `关单回执为 ${receipt.number} closed，但远端读回状态为 ${readBack.state}；保持待核实，只读恢复，不再二次写入。` })
      throw new IntegrationSettleError('CLOSE_UNVERIFIED', `关单回执为 ${receipt.number} closed，但远端读回状态为 ${readBack.state}；保持待核实，只读恢复，不再二次写入。`)
    }
    let eventsAfter
    try {
      eventsAfter = await settleAdapter.readIssueEvents({ ...baseRequest, number: trusted.number })
    } catch (error) {
      markAttempt(settleStore, withReceipt.id, {
        code: 'CLOSE_EVENTS_UNREADABLE',
        message: `关单已执行且读回 closed（${readBack.closedAt}），但写入后事件流一时不可读（${clip(error?.message ?? error, 200)}）；登记保持待核实并已保存写回执，稍后只读重试归因，不重发。`,
      })
      throw new IntegrationSettleError('CLOSE_EVENTS_UNREADABLE', `工单 #${trusted.number} 写入后事件流不可读；登记保持待核实（写回执已保存），只读恢复，不重发。`)
    }
    if (streamIncomplete(eventsAfter, watermark)) {
      markAttempt(settleStore, withReceipt.id, {
        code: 'ISSUE_EVENTS_INCOMPLETE',
        message: `写入后事件流不完整：写入前水位事件 ${watermark ?? '(空水位)'} 缺失（缺页或历史被改写）；无法核对归因，不重发。`,
      })
      throw new IntegrationSettleError('ISSUE_EVENTS_INCOMPLETE', `工单 #${trusted.number} 写入后事件流缺页或历史被改写；登记保持待核实，不重发。`)
    }
    const { attributed } = attributeClose({ events: eventsAfter, watermark, login: auth.login, receiptClosedAt: receipt.closedAt })
    if (!attributed) {
      markAttempt(settleStore, withReceipt.id, {
        code: 'CLOSE_ATTRIBUTION_UNKNOWN',
        message: `远端已关闭（${readBack.closedAt}）但写入后最新关闭事件与已保存写回执不匹配（操作者/时间）；不冒充 Hive 回执，登记保持待核实。`,
      })
      throw new IntegrationSettleError('CLOSE_ATTRIBUTION_UNKNOWN', `远端工单 #${trusted.number} 已关闭但最新关闭事件与回执不匹配；登记保持待核实，不冒充 Hive 回执，不重发。`)
    }
    const settled = settleStore.update(withReceipt.id, next => {
      next.status = 'closed'
      next.close = { state: 'closed', closedAt: readBack.closedAt, readBackAt: new Date().toISOString(), eventId: attributed.id, actor: attributed.actor }
      next.lastCloseReceipt = null
      next.lastError = null
    })
    return { record: settled, closed: true, settled: true }
  })
}
