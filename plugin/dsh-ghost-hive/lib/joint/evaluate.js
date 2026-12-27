// Per-repository joint verification evaluation (#182): every agreement carries a timing
// (pre-merge / post-delivery / unknown) and every participating repository's evidence is
// checked against THAT repository's exact candidate version. Other versions, other
// repositories or other rounds never count. Unknown applicability never passes silently.

import { normalizeJointPhase } from '../joint-source.js'

const COMMIT_RE = /^[0-9a-f]{40,64}$/

function short(sha) { return String(sha ?? '').slice(0, 12) }

/**
 * Resolve one repository's CURRENT pinned candidate commit for one space+main. The host may
 * inject an explicit lookup on the joint source (isolated tests, special environments);
 * otherwise the trusted candidate ledger is queried live. Only a prepared candidate counts
 * as pinned by default: a not-yet-verified candidate is not a trustworthy pin, so the joint
 * gate stays 待核实 instead of silently passing. Records of another space, main or repository
 * never match.
 */
export async function resolvePinnedCommit({ jointSource = null, candidateStore = null, spaceId, mainKey = null, mainNumber, repoKey, preferPrepared = true }) {
  if (jointSource && typeof jointSource.pinnedCommit === 'function') {
    return await jointSource.pinnedCommit({ spaceId, mainKey, mainNumber, repoKey })
  }
  const records = typeof candidateStore?.list === 'function' ? candidateStore.list() : []
  const matches = records.filter(item => item && item.spaceId === spaceId && item.mainNumber === mainNumber && item.repoKey === repoKey
    && (mainKey == null || item.mainKey == null || item.mainKey === mainKey))
  if (matches.length === 0) return null
  if (!preferPrepared) return matches[matches.length - 1].headCommit
  const prepared = matches.filter(item => item.status === 'prepared')
  return prepared.length > 0 ? prepared[prepared.length - 1].headCommit : null
}

function expectedCommitFor({ target, expectedCommits, repoKey, headCommit }) {
  if (expectedCommits instanceof Map || (expectedCommits && typeof expectedCommits === 'object')) {
    const value = expectedCommits instanceof Map ? expectedCommits.get(target) : expectedCommits[target]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  }
  if (target === repoKey && typeof headCommit === 'string' && headCommit.trim() !== '') return headCommit.trim()
  return undefined
}

function assessRepoEvidence({ target, expected, entries, local }) {
  const base = { repoKey: target, expectedCommit: expected ?? null }
  if (typeof expected !== 'string') {
    return { ...base, status: 'unpinned', evidenceCommit: null, exitCode: null, reason: '尚未取得 ' + target + ' 该场景已固定的当前提交；待核实' }
  }
  const matching = entries.filter(entry => entry && entry.commit === expected)
  const passing = matching.find(entry => entry.exitCode === 0)
  if (passing) {
    return { ...base, status: 'verified', evidenceId: passing.id ?? null, evidenceCommit: expected, exitCode: 0, at: passing.at ?? null, command: passing.command ?? null, summary: passing.summary ?? null, path: passing.path ?? null, exchangeRef: passing.exchangeRef ?? null, reason: null }
  }
  if (matching.length > 0) {
    const failed = matching[matching.length - 1]
    return { ...base, status: 'failed', evidenceId: failed.id ?? null, evidenceCommit: expected, exitCode: failed.exitCode, at: failed.at ?? null, command: failed.command ?? null, summary: failed.summary ?? null, path: failed.path ?? null, reason: target + ' 的联验证据绑定当前候选 ' + short(expected) + '，但实际结果为失败（退出码 ' + failed.exitCode + '）；待修复复验' }
  }
  if (entries.length > 0) {
    const other = entries[entries.length - 1]
    const reason = local
      ? '本仓证据绑定 ' + short(other.commit) + ' 与固定候选 ' + short(expected) + ' 不一致，待核实'
      : target + ' 证据绑定 ' + short(other.commit) + ' 与其固定候选 ' + short(expected) + ' 不一致，待核实'
    return { ...base, status: 'mismatch', evidenceId: other.id ?? null, evidenceCommit: other.commit ?? null, exitCode: other.exitCode ?? null, at: other.at ?? null, command: other.command ?? null, reason }
  }
  return { ...base, status: 'missing', evidenceCommit: null, exitCode: null, reason: '缺少 ' + target + ' 的联调证据（或未绑定提交）' }
}

/**
 * Evaluate every registered agreement of one exact space+main against per-repository
 * candidate versions. Returns per-expectation phase/status and three aggregate views:
 * - complete: only pre-merge (and applicability-unknown) requirements are satisfied; this
 *   is the delivery gate. Post-delivery scenarios never block an eligible repository.
 * - postDeliveryComplete: post-delivery scenarios all verified (main issue stays open until).
 * - allVerified: every agreement verified and no unknown applicability (settlement gate).
 */
export async function evaluateJointCoverage({
  jointSource = null, candidateStore = null,
  spaceId, mainKey, mainNumber,
  repoKey = null, headCommit = null, planRepoKeys = new Set(),
  expectedCommits = null,
}) {
  if (!jointSource || typeof jointSource.listAgreements !== 'function') {
    return { expectations: [], complete: false, preMergeComplete: false, postDeliveryComplete: false, allVerified: false, unknown: true, reason: '联调约定登记入口缺失，无法证明无约定' }
  }
  const agreements = jointSource.listAgreements({ spaceId, mainKey, mainNumber })
  if (agreements.length === 0) {
    // Zero agreements only means "no joint work" when the trusted plan cannot span repositories,
    // or when the manager explicitly declared it. Otherwise it is UNKNOWN: an unregistered
    // joint must never read as verified.
    const declared = typeof jointSource.listNoJointDeclarations === 'function'
      ? jointSource.listNoJointDeclarations({ spaceId, mainKey, mainNumber })
      : []
    if (declared.length === 0 && planRepoKeys.size > 1) {
      return { expectations: [], complete: false, preMergeComplete: false, postDeliveryComplete: false, allVerified: false, unknown: true, reason: '多仓计划尚未登记联调约定，也未明确声明无需联调' }
    }
    return { expectations: [], complete: true, preMergeComplete: true, postDeliveryComplete: true, allVerified: true, unknown: false, reason: null }
  }
  const evaluated = []
  const scopedToRepo = typeof repoKey === 'string' && repoKey.trim() !== ''
  for (const agreement of agreements) {
    const phase = normalizeJointPhase(agreement.phase)
    const repos = Array.isArray(agreement.repos) ? agreement.repos.slice() : []
    const expectation = { id: agreement.jointId, summary: agreement.summary, repos, phase }
    const inScope = repos.length > 0 && repos.every(target => planRepoKeys.has(target))
    if (!inScope) {
      const reason = phase === 'unknown'
        ? '联验适用性未知：先核实约定 ' + agreement.jointId + ' 是合入前联验还是交付后联验'
        : '超出 #19 可信计划的约定范围'
      // An out-of-scope agreement cannot be cleanly attributed to another repository in
      // the trusted plan; keep it blocking delivery until scope is clarified.
      evaluated.push({ ...expectation, verified: false, covered: false, appliesToRepo: true, blocksDelivery: phase !== 'post-delivery', boundCommit: null, reason, repoEvidence: repos.map(target => ({ repoKey: target, expectedCommit: null, status: 'out-of-scope', evidenceCommit: null, exitCode: null, reason })) })
      continue
    }
    const evidenceList = typeof jointSource.listEvidence === 'function'
      ? jointSource.listEvidence({ spaceId, mainKey, mainNumber, agreementId: agreement.id })
      : []
    const usableList = evidenceList.filter(entry => entry && repos.includes(entry.repoKey))
    const repoEvidence = []
    for (const target of repos) {
      const local = target === repoKey
      let expected = expectedCommitFor({ target, expectedCommits, repoKey, headCommit })
      if (expected === undefined) {
        expected = await resolvePinnedCommit({ jointSource, candidateStore, spaceId, mainKey, mainNumber, repoKey: target })
        if (typeof expected !== 'string' || expected === '') expected = null
      }
      const entries = usableList.filter(item => item.repoKey === target)
      repoEvidence.push(assessRepoEvidence({ target, expected, entries, local }))
    }
    const localEvidence = repoEvidence.find(item => item.repoKey === repoKey) ?? null
    const boundCommit = localEvidence && localEvidence.status === 'verified' ? localEvidence.expectedCommit : null
    const appliesToRepo = !scopedToRepo || repos.includes(repoKey)
    const blocksDelivery = phase !== 'post-delivery' && appliesToRepo
    if (phase === 'unknown') {
      evaluated.push({ ...expectation, verified: false, covered: false, appliesToRepo, blocksDelivery, boundCommit: null, applicabilityUnknown: true, repoEvidence, reason: '联验适用性未知：先核实约定 ' + agreement.jointId + ' 是合入前联验还是交付后联验' })
      continue
    }
    const missing = repoEvidence.filter(item => item.status === 'missing').map(item => item.repoKey)
    const failed = repoEvidence.filter(item => item.status !== 'verified')
    let reason = null
    if (failed.length > 0) {
      if (missing.length > 0 && failed.every(item => item.status === 'missing')) reason = '缺少 ' + missing.join(', ') + ' 的联调证据（或未绑定提交）'
      else reason = failed[0].reason
    }
    const verified = failed.length === 0
    evaluated.push(verified
      ? { ...expectation, verified: true, covered: true, appliesToRepo, blocksDelivery, boundCommit, repoEvidence, reason: null }
      : { ...expectation, verified: false, covered: false, appliesToRepo, blocksDelivery, boundCommit: null, repoEvidence, reason })
  }
  // With an explicit repoKey this is a per-repository delivery gate: only agreements
  // participating in this repository (plus scope-unclear out-of-scope agreements) count.
  // Without repoKey it is the whole-main settlement view over every agreement and repo.
  const blocking = evaluated.filter(item => item.phase !== 'post-delivery' && item.blocksDelivery !== false)
  const post = evaluated.filter(item => item.phase === 'post-delivery' && item.appliesToRepo !== false)
  const preMergeComplete = blocking.every(item => item.verified)
  const postDeliveryComplete = post.every(item => item.verified)
  const complete = preMergeComplete
  const allVerified = preMergeComplete && postDeliveryComplete
  return {
    expectations: evaluated,
    complete,
    preMergeComplete,
    postDeliveryComplete,
    allVerified,
    unknown: false,
    reason: null,
  }
}

/** Human-readable reason why a candidate must not be delivered yet, or null when ready. */
export function jointDeliveryBlocker(joint) {
  if (!joint) return null
  if (joint.complete === true) return null
  if (joint.unknown === true) return joint.reason ?? '联验约定登记入口缺失，无法证明无约定'
  const blocking = (joint.expectations ?? []).filter(item => item.phase !== 'post-delivery' && !item.verified && item.blocksDelivery !== false)
  if (blocking.length === 0) return '联验状态待核实'
  if (blocking.some(item => item.phase === 'unknown')) {
    return blocking.filter(item => item.phase === 'unknown').map(item => item.id + '：' + (item.reason ?? '联验适用性未知')).join('；')
  }
  return blocking.map(item => item.id + '（' + item.phase + '）：' + (item.reason ?? '待核实')).join('；')
}

/** Whether a joint evaluation failure is because applicability itself is unknown. */
export function jointHasUnknownApplicability(joint) {
  if (!joint) return false
  if (joint.unknown === true) return true
  return (joint.expectations ?? []).some(item => item.blocksDelivery !== false && item.appliesToRepo !== false
    && (item.phase === 'unknown' || (item.repoEvidence ?? []).some(entry => entry.status === 'out-of-scope')))
}

/**
 * Settlement assessment: for every in-scope DELIVERED repository (expectedCommits maps
 * repoKey → approved/delivered candidate commit), require every applicable agreement of
 * either phase to be verified against that exact candidate. Returns per-repo hold codes.
 */
export async function assessJointForSettlement({ jointSource, spaceId, mainKey, mainNumber, planRepoKeys, expectedCommits }) {
  const joint = await evaluateJointCoverage({
    jointSource, candidateStore: null, spaceId, mainKey, mainNumber,
    repoKey: null, headCommit: null, planRepoKeys, expectedCommits,
  })
  const reasons = new Map()
  const pinned = target => {
    const value = expectedCommits instanceof Map ? expectedCommits.get(target) : expectedCommits?.[target]
    return typeof value === 'string' && value.trim() !== ''
  }
  if (joint.unknown === true) {
    for (const repo of planRepoKeys) {
      if (pinned(repo)) reasons.set(repo, 'joint-applicability-unknown')
    }
    return { joint, reasons }
  }
  for (const expectation of joint.expectations ?? []) {
    if (expectation.verified) continue
    for (const target of expectation.repos ?? []) {
      if (!planRepoKeys.has(target) || !pinned(target)) continue
      const evidence = (expectation.repoEvidence ?? []).find(item => item.repoKey === target)
      const outOfScope = (expectation.repoEvidence ?? []).some(item => item.status === 'out-of-scope')
      let code
      if (expectation.phase === 'unknown' || outOfScope) code = 'joint-applicability-unknown'
      else if (expectation.phase === 'post-delivery') code = 'joint-post-delivery-pending'
      else code = 'joint-pre-merge-pending'
      if (!reasons.has(target)) reasons.set(target, code)
    }
  }
  return { joint, reasons }
}

/** Compact per-repository view for delivery summaries and handback receipts. */
export function jointRepoView(joint, repoKey) {
  if (!joint) return null
  const applicable = (joint.expectations ?? []).filter(item => (item.repos ?? []).includes(repoKey)).map(item => {
    const evidence = (item.repoEvidence ?? []).find(entry => entry.repoKey === repoKey) ?? null
    return {
      id: item.id,
      summary: item.summary,
      phase: item.phase,
      verified: item.verified,
      evidenceStatus: evidence?.status ?? null,
      candidateCommit: evidence?.expectedCommit ?? null,
      evidenceCommit: evidence?.evidenceCommit ?? null,
      exitCode: evidence?.exitCode ?? null,
      reason: item.verified ? null : (evidence?.reason ?? item.reason ?? null),
    }
  })
  return {
    unknown: joint.unknown === true,
    reason: joint.unknown === true ? (joint.reason ?? null) : null,
    applicable,
  }
}
