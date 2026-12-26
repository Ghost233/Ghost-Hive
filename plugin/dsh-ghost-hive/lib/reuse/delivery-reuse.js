import fs from 'node:fs'
import path from 'node:path'
import { allSpaceRepos } from '../multi-repo.js'
import { workspaceDirectory } from '../workspace.js'
import { spaceLifecycleOf } from '../store.js'
import { dependencyBlockersOf, evaluateArtifactSet, parseArtifactMetadata, pullRequestEvidence } from '../artifact-dependency.js'
import { deriveLedgerCloseReceipt } from '../external-change.js'

export const DELIVERY_REUSE_FILE = 'delivery-reuse.json'

export class DeliveryReuseError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DeliveryReuseError'
    this.code = code
  }
}

function issueKeyOf(issue, item = {}) {
  if (typeof item.key === 'string' && item.key) return item.key
  if (typeof issue?.key === 'string' && issue.key) return issue.key
  if (issue?.repoKey && issue?.number) return `${issue.repoKey}#${issue.number}`
  return null
}

function sourceRepoOf(issue, key) {
  if (issue?.repoKey) return issue.repoKey
  const match = /^([^\s/]+\/[^/\s]+\/[^/#\s]+)#(\d+)$/.exec(key ?? '')
  return match ? match[1] : null
}

function sourceNumberOf(issue, key) {
  if (Number.isSafeInteger(issue?.number)) return issue.number
  const match = /#(\d+)$/.exec(key ?? '')
  return match ? Number(match[1]) : null
}

function branchOf(pr) {
  return pr.baseRefName ?? (typeof pr.branch === 'string' ? pr.branch.replace(/^refs\/heads\//, '') : null)
}

/** Collect verifiable delivery facts from GitHub read-only facts and verified Hive ledgers. */
function deliveryEvidence({ issue, item = {}, record, integrationSettleStore, integrationMergeStore, finalMergeStore }) {
  const issueKey = issueKeyOf(issue, item)
  const issueRepoKey = sourceRepoOf(issue, issueKey)
  const issueNumber = sourceNumberOf(issue, issueKey)
  const pullRequests = pullRequestEvidence(issue).filter(pr => pr.merged).map(pr => ({
    number: pr.number, url: pr.url, mergedAt: pr.mergedAt, branch: branchOf(pr),
  }))
  const candidateCommits = []
  const mergeCommits = []
  const branches = new Set()
  for (const pr of pullRequests) if (pr.branch) branches.add(pr.branch)
  const researchDigests = (Array.isArray(record?.researchDeliveries) ? record.researchDeliveries : [])
    .filter(item => item && item.digest && item.remote?.state === 'posted')
    .map(item => item.digest)

  let closeReceipt = null
  if (integrationSettleStore && integrationMergeStore && issueRepoKey && issueNumber !== null) {
    const spaceId = record?.spaceId ?? integrationSettleStore.list().find(item => item?.issueKey === issueKey)?.spaceId
    if (spaceId) closeReceipt = deriveLedgerCloseReceipt({ record: { spaceId, repoKey: issueRepoKey, number: issueNumber }, integrationSettleStore, integrationMergeStore })
    if (closeReceipt) {
      const settleId = closeReceipt.evidence?.[0]?.settleId
      const settle = integrationSettleStore.list().find(item => item.id === settleId)
      const mergeCommit = closeReceipt.evidence?.[0]?.mergeCommit ?? settle?.mergeCommit
      if (typeof mergeCommit === 'string' && mergeCommit && !mergeCommits.includes(mergeCommit)) mergeCommits.push(mergeCommit)
      if (typeof settle?.candidateCommit === 'string' && settle.candidateCommit && !candidateCommits.includes(settle.candidateCommit)) candidateCommits.push(settle.candidateCommit)
      const branch = closeReceipt.evidence?.[0]?.branch ?? settle?.branch
      if (typeof branch === 'string' && branch) branches.add(branch)
    }
  }

  // Final PR delivery records verified via openFinalMergeStore closed schema and confirmed receipts.
  const finalMerges = typeof finalMergeStore?.list === 'function' ? finalMergeStore.list() : []
  for (const fm of finalMerges) {
    if (!fm || fm.status !== 'closed' || fm.repoKey !== issueRepoKey || fm.number !== issueNumber) continue
    const receipts = Array.isArray(fm.receipts) ? fm.receipts : []
    const headAfter = fm.merge?.headAfter
    const mergeConfirmed = Boolean(typeof headAfter === 'string' && headAfter
      && receipts.some(r => r?.phase === 'merge' && r.state === 'confirmed' && r.head === headAfter))
    const closeConfirmed = receipts.some(r => r?.phase === 'close' && r.state === 'confirmed')
    if (!mergeConfirmed || !closeConfirmed) continue
    const candidateCommit = fm.approval?.candidateCommit
    if (typeof candidateCommit === 'string' && candidateCommit && !candidateCommits.includes(candidateCommit)) candidateCommits.push(candidateCommit)
    if (!mergeCommits.includes(headAfter)) mergeCommits.push(headAfter)
    if (typeof fm.target?.branch === 'string' && fm.target.branch) branches.add(fm.target.branch)
    if (typeof fm.approval?.targetBranch === 'string' && fm.approval.targetBranch) branches.add(fm.approval.targetBranch)
    if (typeof fm.merge?.prUrl === 'string' && fm.merge.prUrl && !pullRequests.some(pr => pr.url === fm.merge.prUrl)) {
      pullRequests.push({ number: fm.merge.prNumber ?? null, url: fm.merge.prUrl, mergedAt: fm.merge.mergedAt ?? null, branch: fm.target?.branch ?? null })
    }
  }

  const hasVerifiedDelivery = pullRequests.length > 0 || Boolean(closeReceipt) || mergeCommits.length > 0 || researchDigests.length > 0
  return {
    delivered: {
      commits: [...new Set([...candidateCommits, ...mergeCommits])],
      mergeCommits,
      candidateCommits,
      pullRequests,
      branches: [...branches],
      artifactVersions: [],
      researchDigests,
      contentDigest: issue?.contentDigest ?? null,
    },
    hasVerifiedDelivery,
    closeReceiptId: closeReceipt?.id ?? null,
  }
}

function sectionLinesAfterHeading(body, headingRe) {
  const lines = String(body ?? '').split(/\r?\n/)
  const out = []
  let inside = false
  for (const raw of lines) {
    const line = raw.trim()
    if (/^#{1,4}\s+/.test(line)) {
      inside = headingRe.test(line)
      continue
    }
    if (inside && line) out.push(line.replace(/^[-*+]\s+/, '').trim())
  }
  return out.filter(Boolean)
}

/** Explicit new scope written in the new main ticket's body is handled separately, never merged into old facts. */
export function extractNewScope(body) {
  return sectionLinesAfterHeading(body, /本次新增范围|新增范围|新增需求|additional\s+scope|new\s+scope/i)
}

/**
 * Pure verification of whether a closed source ticket's delivered version can be reused
 * for a new main ticket's requirements. Never mutates any store and never assumes unproven facts.
 */
export function assessDeliveryReuse({
  issue, item = {}, record = null,
  requirements = [], conditions = [],
  expectedCommit = null, expectedBranch = null,
  newScope = [], repoPath = null, now = new Date(), identityByKey = null,
  integrationSettleStore = null, integrationMergeStore = null, finalMergeStore = null,
}) {
  const key = issueKeyOf(issue, item)
  const gaps = []
  const verified = []
  const scope = Array.isArray(newScope) ? newScope.filter(text => typeof text === 'string' && text.trim()).map(text => text.trim()) : []

  if (!issue) gaps.push('只读读取未返回目标工单数据，无法核对交付证据')
  if (issue?.state !== 'CLOSED') gaps.push(`目标工单当前状态为 ${issue?.state ?? '未知'}，不是已关闭的已交付工单`)
  if (issue?.stateReason !== 'COMPLETED') gaps.push(`关闭原因不是 COMPLETED（当前：${issue?.stateReason ?? '未知'}），不假定已按约交付`)
  if (record?.scope?.state === 'cancelled') gaps.push('原单在 Hive 中的范围已被取消或被替换，不能作为有效交付复用')

  const evidence = issue ? deliveryEvidence({ issue, item, record, integrationSettleStore, integrationMergeStore, finalMergeStore }) : { delivered: { commits: [], mergeCommits: [], candidateCommits: [], pullRequests: [], branches: [], artifactVersions: [], researchDigests: [], contentDigest: null }, hasVerifiedDelivery: false, closeReceiptId: null }
  if (issue && !evidence.hasVerifiedDelivery) {
    gaps.push('缺少已核实的交付证据（已核实合入 PR、Hive 集成合入结算回执、最终 PR 合入回执或已发布研究交付）')
  }

  const ownRequirements = requirements.filter(r => r && r.dependencyKey === key)
  const ownConditions = conditions.filter(c => c && c.dependencyKey === key)
  let artifactCheck = null
  if (issue && (ownRequirements.length > 0 || ownConditions.length > 0)) {
    artifactCheck = evaluateArtifactSet({
      dependencies: [{ issue: { ...issue, key, artifactDeclarations: issue.artifactDeclarations ?? parseArtifactMetadata(issue.body).declarations }, repoPath }],
      requirements: ownRequirements,
      conditions: ownConditions,
      now,
      identityByKey,
    })
    const detail = artifactCheck.details.find(d => d.key === key)
    if (detail) {
      for (const art of detail.artifacts ?? []) {
        if (art.digestVerified && art.availableVersion) {
          const label = `${art.name ?? ownRequirements[0]?.name ?? '产物'}@${art.availableVersion}`
          if (!evidence.delivered.artifactVersions.includes(label)) evidence.delivered.artifactVersions.push(label)
        }
      }
    }
    for (const blocker of dependencyBlockersOf(artifactCheck)) gaps.push(blocker)
    for (const entry of artifactCheck.unresolved ?? []) {
      const reason = entry.blocker ?? entry.error ?? '所需产物或交付条件未满足'
      if (!gaps.includes(reason)) gaps.push(reason)
    }
  }

  if (expectedBranch) {
    if (evidence.delivered.branches.includes(expectedBranch)) verified.push(`交付分支 ${expectedBranch} 与要求一致`)
    else gaps.push(`实际交付分支（${evidence.delivered.branches.join('、') || '无已核实分支'}）与本次要求的分支 ${expectedBranch} 不一致`)
  }
  if (expectedCommit) {
    if (evidence.delivered.commits.includes(expectedCommit)) verified.push(`交付版本提交 ${expectedCommit} 已核实一致`)
    else gaps.push(`实际交付提交（${evidence.delivered.commits.join('、') || '无已核实提交'}）与本次要求的提交 ${expectedCommit} 不一致`)
  }
  if (evidence.delivered.pullRequests.length > 0) verified.push(`已核实 ${evidence.delivered.pullRequests.length} 个已合入 PR`)
  if (evidence.closeReceiptId) verified.push('已核实 Hive 集成合入结算回执 ' + evidence.closeReceiptId)
  if (evidence.delivered.artifactVersions.length > 0) verified.push('已核实交付产物：' + evidence.delivered.artifactVersions.join('、'))

  const reusable = Boolean(issue) && gaps.length === 0
  return {
    key,
    sourceKey: key,
    reusable,
    decision: reusable ? 'reuse' : 'gap',
    delivered: evidence.delivered,
    evidence: verified,
    gaps,
    newScope: scope,
    newScopeAction: scope.length > 0 ? 'separate' : 'none',
    checkedAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
    artifactReady: artifactCheck ? artifactCheck.unresolved.length === 0 && artifactCheck.details.every(d => d.status === 'ready') : null,
  }
}

function normalizeReuses(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.reuses || typeof raw.reuses !== 'object' || Array.isArray(raw.reuses)) {
    throw new DeliveryReuseError('INVALID_REUSE_STORE', 'delivery-reuse.json 结构损坏（必须是 { version, reuses: {...} } 对象）')
  }
  const map = {}
  for (const [k, v] of Object.entries(raw.reuses)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw new DeliveryReuseError('INVALID_REUSE_STORE', 'delivery-reuse.json 台账条目损坏：' + k)
    }
    map[k] = v
  }
  return map
}

function callerBelongsToSpace({ listSpaces, workspaceRegistry, agent, spaceId }) {
  if (!agent?.session?.id) return false
  const header = agent.session.header
  if (!header || header.parentSession || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) return false
  const sessionId = agent.session.id
  const cwd = header.cwd ? path.resolve(header.cwd) : null
  const allSpaces = typeof listSpaces === 'function' ? listSpaces() : []
  for (const space of allSpaces) {
    if (space.id !== spaceId) continue
    for (const repo of allSpaceRepos(space)) {
      const ws = workspaceRegistry?.get?.(repo.workspaceId)
      const directory = workspaceDirectory(workspaceRegistry, ws)
      if (!directory || path.resolve(directory) !== path.resolve(repo.workspacePath)) continue
      if (ws.defaultEnvironmentId !== undefined && !cwd) continue
      if (!ws.sessionIds?.includes(sessionId)) continue
      if (cwd && cwd !== path.resolve(repo.workspacePath)) continue
      return true
    }
  }
  return false
}

const READ_ONLY_REUSE_ACTIONS = new Set(['read-evidence', 'reference-version'])

/**
 * Local reuse ledger service. Stores only reuse links and verified version facts;
 * never touches source intake records, execution seats, worktrees or GitHub issues.
 */
export function createDeliveryReuseService(options) {
  const { stateDir, store, listSpaces = null, workspaceRegistry = null, intakeStore = null, lifecycle = null,
    integrationSettleStore = null, integrationMergeStore = null, finalMergeStore = null } = options ?? {}
  if (!stateDir) throw new DeliveryReuseError('INVALID_STATE_DIR', 'deliveryReuse 服务需要 stateDir')
  const file = path.join(stateDir, DELIVERY_REUSE_FILE)
  const spaces = () => typeof listSpaces === 'function' ? listSpaces() : (typeof store?.listSpaces === 'function' ? store.listSpaces() : [])
  const registry = () => typeof workspaceRegistry === 'function' ? workspaceRegistry() : workspaceRegistry

  const readMap = () => {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return {}
      throw new DeliveryReuseError('INVALID_REUSE_STORE', '读取 delivery-reuse.json 失败：' + (error?.message ?? error))
    }
    try {
      return normalizeReuses(JSON.parse(text))
    } catch (error) {
      if (error instanceof DeliveryReuseError) throw error
      throw new DeliveryReuseError('INVALID_REUSE_STORE', 'delivery-reuse.json JSON 解析失败，拒绝覆写历史台账：' + (error?.message ?? error))
    }
  }
  const writeMap = map => {
    fs.mkdirSync(stateDir, { recursive: true })
    const tmp = file + '.tmp.' + process.pid
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, reuses: map }, null, 2))
      fs.renameSync(tmp, file)
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* best-effort cleanup */ }
      throw error
    }
  }

  const assertAccess = ({ spaceId, agent = null, write = false }) => {
    const space = spaces().find(item => item.id === spaceId) ?? store?.getSpace?.(spaceId)
    if (!space) throw new DeliveryReuseError('SPACE_NOT_FOUND', `空间 ${spaceId} 不存在`)
    if (spaceLifecycleOf(space) !== 'active') throw new DeliveryReuseError('SPACE_NOT_ACTIVE', `空间「${space.name}」当前不是 active 状态（${spaceLifecycleOf(space)}），拒绝写入或授权成果复用`)
    if (write && lifecycle && typeof lifecycle.canAct === 'function' && !lifecycle.canAct()) {
      throw new DeliveryReuseError('LIFECYCLE_INACTIVE', 'Hive 全局生命周期门禁未开启（停用中），拒绝写入成果复用记录')
    }
    let declaredMain = null
    if (write) {
      const declaredMains = new Set()
      if (typeof space.managerSessionId === 'string' && space.managerSessionId) declaredMains.add(space.managerSessionId)
      for (const record of intakeStore?.listTakeovers?.() ?? []) {
        if (record?.spaceId === space.id && typeof record.mainSessionId === 'string' && record.mainSessionId) declaredMains.add(record.mainSessionId)
      }
      if (declaredMains.size > 1) {
        throw new DeliveryReuseError('MAIN_SESSION_CONFLICT', '空间存在多个冲突的总管主会话声明（' + [...declaredMains].join('、') + '），fail-closed 拒绝写入')
      }
      declaredMain = [...declaredMains][0] ?? null
      if (!agent?.session?.id) throw new DeliveryReuseError('MAIN_SESSION_REQUIRED', '写入成果复用台账必须提供原生主会话 agent')
    }
    if (agent) {
      if (!callerBelongsToSpace({ listSpaces: spaces, workspaceRegistry: registry(), agent, spaceId: space.id })) {
        throw new DeliveryReuseError('SPACE_ACCESS_DENIED', '调用会话不是该空间已绑定仓库的原生主会话成员，无权操作成果复用')
      }
    }
    if (write) {
      if (declaredMain && agent.session.id !== declaredMain) {
        throw new DeliveryReuseError('MAIN_SESSION_REQUIRED', '写入成果复用台账需要空间已记录的总管主会话')
      }
    }
    return space
  }

  const service = {
    inspectItem(input) {
      return assessDeliveryReuse({
        ...input,
        integrationSettleStore, integrationMergeStore, finalMergeStore,
      })
    },
    assess(input) {
      const { spaceId, agent = null } = input ?? {}
      if (spaceId) assertAccess({ spaceId, agent, write: false })
      return assessDeliveryReuse({
        ...input,
        integrationSettleStore, integrationMergeStore, finalMergeStore,
      })
    },

    verifyAndRecord(input) {
      const { spaceId, agent = null, consumerKey, issue, item = {}, record = null, requirements = [], conditions = [], expectedCommit = null, expectedBranch = null, newScope = [], repoPath = null } = input ?? {}
      assertAccess({ spaceId, agent, write: true })
      if (!consumerKey) throw new DeliveryReuseError('INVALID_CONSUMER', '必须提供复用方主工单键 consumerKey')
      const assessment = assessDeliveryReuse({
        issue, item, record, requirements, conditions, expectedCommit, expectedBranch, newScope, repoPath,
        integrationSettleStore, integrationMergeStore, finalMergeStore,
      })
      if (!assessment.reusable) {
        return { recorded: false, reusable: false, decision: 'gap', gaps: assessment.gaps, newScope: assessment.newScope, newScopeAction: assessment.newScopeAction, assessment }
      }
      const map = readMap()
      const mapKey = `${consumerKey}|${assessment.sourceKey}`
      const previous = map[mapKey]
      const entry = {
        consumerKey,
        sourceKey: assessment.sourceKey,
        sourceRepoKey: sourceRepoOf(issue, assessment.sourceKey),
        sourceNumber: sourceNumberOf(issue, assessment.sourceKey),
        spaceId,
        decision: 'reuse',
        version: assessment.delivered,
        evidence: assessment.evidence,
        newScope: assessment.newScope,
        newScopeAction: assessment.newScopeAction,
        createdAt: previous?.createdAt ?? assessment.checkedAt,
        updatedAt: assessment.checkedAt,
      }
      map[mapKey] = entry
      writeMap(map)
      return { recorded: true, reusable: true, decision: 'reuse', gaps: [], newScope: assessment.newScope, newScopeAction: assessment.newScopeAction, entry: structuredClone(entry) }
    },

    list(filter) {
      const { spaceId = null, consumerKey = null, sourceKey = null } = filter ?? {}
      return Object.values(readMap()).filter(entry =>
        (!spaceId || entry.spaceId === spaceId)
        && (!consumerKey || entry.consumerKey === consumerKey)
        && (!sourceKey || entry.sourceKey === sourceKey))
        .map(entry => structuredClone(entry))
    },

    get(query) {
      const { consumerKey, sourceKey } = query ?? {}
      const entry = readMap()[`${consumerKey}|${sourceKey}`]
      return entry ? structuredClone(entry) : null
    },

    authorizeConsumerAction(query) {
      const { consumerKey, sourceKey, action } = query ?? {}
      if (READ_ONLY_REUSE_ACTIONS.has(action)) {
        return { allowed: true, action, sourceKey, reason: '只读查看或引用已核实的交付证据与版本' }
      }
      return {
        allowed: false,
        action,
        sourceKey,
        reason: `成果复用保持原工单唯一归属（复用方 ${consumerKey ?? '未知'} 不可对原单 ${sourceKey ?? '未知'} 执行 ${action ?? '未知'}）：禁止调度原执行者、重开或修改原单、变更原单范围、使用原工作树或继承原执行会话操作权限`,
      }
    },

    clearAll() {
      writeMap({})
      return { cleared: true }
    },
  }
  return service
}
