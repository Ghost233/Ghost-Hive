// #183 (M8 / #184): read-only whole-delivery acceptance. The manager verifies each
// repository against its ORIGINAL issue requirements and real evidence:
// report receipt / live PR / proved formal merge / verified publish+deploy receipts,
// current action authorization and applicable joint evidence. It never grants
// authorization, never merges, never publishes/deploys, and never replays actions.
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { finalCandidateGate } from './final-candidate.js'
import { proveIntegrationState } from './final-merge.js'
import { evaluateReleaseActionPolicy } from './release-deploy.js'
import { parseDeliveryRequirements, deliveryObligationLines, combinedDeliveryLevel, originalDeliveryOriginal } from './delivery-requirements.js'
import { verifiedReportReceipt } from './research-delivery.js'

function bindingOf(space, repoKey) {
  return allSpaceRepos(space).find(repo => repositoryKey(repo) === repoKey) ?? null
}

function contextOf(repoBinding, repoKey) {
  const [host, owner, repo] = repoKey.split('/')
  const remote = repoBinding?.remote ?? {}
  return {
    worktreePath: repoBinding?.workspacePath ?? null,
    remoteName: typeof remote.name === 'string' && remote.name.trim() !== '' ? remote.name.trim() : 'origin',
    host: remote.host ?? host,
    owner: remote.owner ?? owner,
    repo: remote.repo ?? repo,
    originUrl: remote.url ?? null,
    readUrl: remote.url ?? null,
  }
}

function parseKey(key) {
  const hash = String(key ?? '').lastIndexOf('#')
  if (hash <= 0) return null
  const repoKey = key.slice(0, hash)
  const number = Number(key.slice(hash + 1))
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return { repoKey, number, key }
}

/** Issues whose original requirements govern this repository under the trusted plan. */
export function repoIssueKeys({ trusted, repoKey }) {
  const seen = new Set()
  const keys = []
  for (const item of Array.isArray(trusted?.plan?.items) ? trusted.plan.items : []) {
    if (item?.role !== 'child' || item.included !== true || item.cancelled === true || item.repoKey !== repoKey || typeof item.key !== 'string') continue
    if (seen.has(item.key)) continue
    seen.add(item.key)
    keys.push(item.key)
  }
  if (keys.length === 0 && trusted?.repoKey === repoKey && Number.isSafeInteger(trusted?.number)) {
    keys.push(repoKey + '#' + trusted.number)
  }
  return keys
}

function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.username || url.password) return null
    return url
  } catch { return null }
}

function remoteIdentityMatches(record, parsed) {
  if (!record || typeof record !== 'object') return false
  if (record.repoKey && String(record.repoKey).toLowerCase() !== parsed.repoKey.toLowerCase()) return false
  if (record.number !== undefined && record.number !== null && Number(record.number) !== parsed.number) return false
  if (typeof record.title !== 'string' || record.title.trim() === '') return false
  const url = normalizeHttpUrl(record.url)
  if (!url) return false
  const [owner, repo, route, num, ...rest] = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
  if (rest.length > 0 || route !== 'issues' || num !== String(parsed.number)) return false
  const [, expectedOwner, expectedRepo] = parsed.repoKey.split('/')
  if (!owner || !repo || owner.toLowerCase() !== String(expectedOwner ?? '').toLowerCase() || repo.toLowerCase() !== String(expectedRepo ?? '').toLowerCase()) return false
  if (record.baseline && typeof record.baseline === 'object' && typeof record.baseline.title === 'string' && record.baseline.title !== record.title) return false
  return true
}

async function readOriginalIssue({ key, issueReader, issueAdapter, context, intakeStore }) {
  const parsed = parseKey(key)
  if (!parsed) return { key, body: '', title: '', unreadable: true, failure: 'key' }
  let snapshot = null
  if (intakeStore && typeof intakeStore.getTakeover === 'function') {
    try { snapshot = intakeStore.getTakeover({ repoKey: parsed.repoKey, number: parsed.number }) } catch { snapshot = null }
  }
  if (!remoteIdentityMatches(snapshot, parsed)) return { key, body: '', title: '', unreadable: true, failure: 'identity' }
  const original = originalDeliveryOriginal(snapshot)
  if (!original) return { key, body: '', title: String(snapshot?.title ?? ''), unreadable: true, failure: 'original' }
  // The baseline is authoritative for the requirement text. The live issue is
  // read only to confirm the same remote issue still exists under this identity;
  // its edited body never overrides or weakens the original registration.
  const reader = issueReader ?? issueAdapter
  if (!reader || typeof reader.readIssue !== 'function') return { key, body: '', title: original.title, unreadable: true, failure: 'remote' }
  let live = null
  try {
    live = await reader.readIssue({ ...context, number: parsed.number, repoKey: parsed.repoKey, issueKey: key })
  } catch { live = null }
  if (!live || typeof live !== 'object') return { key, body: '', title: original.title, unreadable: true, failure: 'remote' }
  if (live.pullRequest || live.isPullRequest || Number(live.number) !== parsed.number) return { key, body: '', title: original.title, unreadable: true, failure: 'identity' }
  const snapUrl = normalizeHttpUrl(snapshot.url)
  const liveUrl = normalizeHttpUrl(live.url)
  if (!snapUrl || !liveUrl || snapUrl.origin !== liveUrl.origin || snapUrl.pathname.replace(/\/+$/, '') !== liveUrl.pathname.replace(/\/+$/, '')) return { key, body: '', title: original.title, unreadable: true, failure: 'identity' }
  if (live.title !== snapshot.title) return { key, body: '', title: original.title, unreadable: true, failure: 'identity' }
  return { key, body: original.body, title: original.title, unreadable: false, source: 'baseline' }
}

function planRepoKeysOf(trusted, fallbackRepoKey) {
  const keys = new Set()
  for (const item of Array.isArray(trusted?.plan?.items) ? trusted.plan.items : []) {
    if (item?.role === 'child' && item.included === true && item.cancelled !== true && typeof item.repoKey === 'string') {
      keys.add(item.repoKey)
    }
  }
  if (keys.size === 0 && fallbackRepoKey) keys.add(fallbackRepoKey)
  return keys
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchingReposInClause(clause, planRepoKeys) {
  const lower = clause.toLowerCase()
  const shortCounts = new Map()
  for (const key of planRepoKeys) {
    const short = key.split('/').pop()?.toLowerCase() ?? ''
    if (short) shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1)
  }
  const matched = []
  for (const key of planRepoKeys) {
    const keyLower = key.toLowerCase()
    const parts = key.split('/')
    const ownerRepo = parts.length >= 3 ? (parts[1] + '/' + parts[2]).toLowerCase() : ''
    const short = parts.length >= 3 ? parts[2].toLowerCase() : ''
    const fullHit = new RegExp('(?<![a-z0-9._/-])' + escapeRegExp(keyLower) + '(?![a-z0-9._/-])').test(lower)
    const ownerRepoHit = ownerRepo && new RegExp('(?<![a-z0-9._/-])' + escapeRegExp(ownerRepo) + '(?![a-z0-9._/-])').test(lower)
    const shortHit = short && shortCounts.get(short) === 1 && new RegExp('(?<![a-z0-9._/-])' + escapeRegExp(short) + '(?![a-z0-9._/-])').test(lower)
    if (fullHit || ownerRepoHit || shortHit) matched.push(key)
  }
  return matched
}

/**
 * Scope the main issue's original prose to one repository.
 * - Single-repo plans inherit every main obligation directly.
 * - Cross-repo plans apply only clauses naming this repo; untargeted publish/deploy
 *   obligations (or untargeted level obligations not matched by this repo's own
 *   explicit child requirements) fail closed as requirement-ambiguous.
 */
function scopeMainBodyForRepo({ mainBody, repoKey, planRepoKeys, childExplicitLevels }) {
  if (planRepoKeys.size <= 1) return { ok: true, scopedBody: mainBody }
  const scoped = []
  for (const line of deliveryObligationLines(mainBody)) {
    const clauses = line.split(/[；;。]+/).map(part => part.trim()).filter(Boolean)
    for (const clause of clauses) {
      const matched = matchingReposInClause(clause, planRepoKeys)
      if (matched.length > 0) {
        if (matched.includes(repoKey)) scoped.push(clause)
        continue
      }
      let clauseReq
      try { clauseReq = parseDeliveryRequirements(clause) } catch (error) {
        return { ok: false, reason: 'requirement-invalid', detail: String(error?.message ?? error) }
      }
      if (clauseReq.deliverable === 'unspecified') return { ok: false, reason: 'requirement-ambiguous', detail: '跨仓交付限制缺少适用仓库或明确交付物。' }
      if (clauseReq.publish.required || clauseReq.deploy.required) {
        return { ok: false, reason: 'requirement-ambiguous', detail: '跨仓主单存在未指定目标仓的明确发布/部署义务（' + clause + '）；无法确定适用仓库，保持待核实。' }
      }
      if (clauseReq.explicitDeliverable !== null) {
        const agrees = childExplicitLevels.length > 0 && childExplicitLevels.every(level => level === clauseReq.explicitDeliverable)
        if (!agrees) {
          return { ok: false, reason: 'requirement-ambiguous', detail: '跨仓主单存在未指定目标仓的明确交付要求（' + clause + '），与 ' + repoKey + ' 子单要求不一致或无法确定适用仓库；保持待核实。' }
        }
      }
    }
  }
  return { ok: true, scopedBody: scoped.join('\n') }
}

export async function resolveRepoRequirements({ space, trusted, repoKey, intakeStore, issueReader = null, issueAdapter = null }) {
  const repoBinding = bindingOf(space, repoKey)
  const context = contextOf(repoBinding, repoKey)
  const keys = repoIssueKeys({ trusted, repoKey })
  const allPlanRepoKeys = planRepoKeysOf(trusted, trusted?.repoKey ?? repoKey)
  const mainIssueKey = (trusted?.repoKey && Number.isSafeInteger(trusted?.number)) ? (trusted.repoKey + '#' + trusted.number) : null
  const parsedIssues = []
  for (const key of keys) {
    const original = await readOriginalIssue({ key, issueReader, issueAdapter, context, intakeStore })
    if (original.unreadable) {
      return { repoKey, issues: parsedIssues, unreadable: true, reason: 'requirement-unreadable', unresolvedKey: key, detail: '原单 ' + key + ' 的原始登记正文/远端身份无法核实（' + String(original.failure ?? 'unreadable') + '）；不判交付成功。' }
    }
    let requirements
    try { requirements = parseDeliveryRequirements(original.body) } catch (error) {
      return { repoKey, issues: parsedIssues, invalid: true, reason: 'requirement-invalid', detail: String(error?.message ?? error) }
    }
    parsedIssues.push({ issueKey: key, number: parseKey(key)?.number ?? null, title: original.title, body: original.body, requirements })
  }
  let mainIssue = null
  if (mainIssueKey && !keys.includes(mainIssueKey)) {
    const mainBinding = bindingOf(space, trusted.repoKey)
    const mainContext = contextOf(mainBinding, trusted.repoKey)
    const mainOriginal = await readOriginalIssue({ key: mainIssueKey, issueReader, issueAdapter, context: mainContext, intakeStore })
    if (mainOriginal.unreadable) {
      return { repoKey, issues: parsedIssues, unreadable: true, reason: 'requirement-unreadable', unresolvedKey: mainIssueKey, detail: '主单 ' + mainIssueKey + ' 的原始登记正文/远端身份无法核实（' + String(mainOriginal.failure ?? 'unreadable') + '）；不判交付成功。' }
    }
    const childExplicitLevels = parsedIssues.map(item => item.requirements.explicitDeliverable).filter(level => level !== null)
    const scoped = scopeMainBodyForRepo({ mainBody: mainOriginal.body, repoKey, planRepoKeys: allPlanRepoKeys, childExplicitLevels })
    if (!scoped.ok) {
      return { repoKey, issues: parsedIssues, invalid: true, reason: scoped.reason, unresolvedKey: mainIssueKey, detail: scoped.detail }
    }
    let mainRequirements
    try { mainRequirements = parseDeliveryRequirements(scoped.scopedBody) } catch (error) {
      return { repoKey, issues: parsedIssues, invalid: true, reason: 'requirement-invalid', detail: String(error?.message ?? error) }
    }
    mainIssue = { issueKey: mainIssueKey, number: trusted.number, title: mainOriginal.title, body: scoped.scopedBody, requirements: mainRequirements }
  }
  const governing = mainIssue ? [...parsedIssues, mainIssue] : parsedIssues
  const deliverable = combinedDeliveryLevel(governing.map(item => item.requirements))
  if (deliverable === 'unspecified') {
    return { repoKey, issues: parsedIssues, mainIssue, invalid: true, reason: 'requirement-ambiguous', detail: '原单限制了交付方式，无法据此确定可合入的范围。请先核实交付要求。' }
  }
  const publishIssues = governing.filter(item => item.requirements.publish.required)
  const deployIssues = governing.filter(item => item.requirements.deploy.required)
  const publishTargets = new Set(publishIssues.map(item => item.requirements.publish.target))
  const deployTargets = new Set(deployIssues.map(item => item.requirements.deploy.target))
  if (publishTargets.size > 1 || deployTargets.size > 1) return { repoKey, issues: parsedIssues, mainIssue, invalid: true, reason: 'requirement-ambiguous', detail: '主单与子单对发布标签或部署环境存在冲突，无法唯一确定；保持待核实。' }
  const publishTarget = publishTargets.size === 1 ? [...publishTargets][0] : null
  const deployTarget = deployTargets.size === 1 ? [...deployTargets][0] : null
  return {
    repoKey,
    issues: parsedIssues,
    mainIssue,
    deliverable,
    publish: publishTargets.size === 1 ? { required: true, target: publishTarget, issueKeys: publishIssues.map(item => item.issueKey) } : { required: false, target: null, issueKeys: [] },
    deploy: deployTargets.size === 1 ? { required: true, target: deployTarget, issueKeys: deployIssues.map(item => item.issueKey) } : { required: false, target: null, issueKeys: [] },
  }
}

function latestCandidateFor(candidates, repoKey) {
  return candidates.filter(item => item.repoKey === repoKey)
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    .at(-1) ?? null
}

async function verifyPrDelivered({ mergeAdapter, context, candidate }) {
  if (!mergeAdapter || typeof mergeAdapter.readPr !== 'function') return { ok: false, reason: 'pr-state-unknown' }
  const pr = await mergeAdapter.readPr({ ...context, head: candidate.headBranch, base: candidate.targetBranch, number: candidate.pr.number }).catch(() => null)
  if (!pr || pr.number !== candidate.pr.number) return { ok: false, reason: 'pr-state-unknown' }
  const expectedRepo = (context.owner + '/' + context.repo).toLowerCase()
  if ([pr.base, pr.head].some(repo => (String(repo?.owner ?? '') + '/' + String(repo?.repo ?? '')).toLowerCase() !== expectedRepo)) return { ok: false, reason: 'pr-state-unknown' }
  if (pr.baseRefName !== candidate.targetBranch || pr.headRefName !== candidate.headBranch) return { ok: false, reason: 'pr-state-unknown' }
  if (typeof pr.headSha !== 'string' || pr.headSha !== candidate.headCommit) return { ok: false, reason: 'pr-state-unknown' }
  if (pr.state !== 'open' && pr.merged !== true) return { ok: false, reason: 'pr-state-unknown' }
  return { ok: true, pr: { number: pr.number, url: candidate.pr.url ?? null, state: pr.state ?? null, merged: pr.merged === true } }
}

function readPolicySafely(policyStore) {
  if (!policyStore || typeof policyStore.policy !== 'function') return null
  try {
    const value = policyStore.policy()
    return (value && typeof value === 'object' && value.global) ? value : null
  } catch { return null }
}

export function verifyReleaseRecords({ releaseDeployStore, policyStore, space, repoKey, mainKey, boundTarget, reqIssueKeys, allowedCommits, action, target }) {
  if (target === null || target === undefined || String(target).trim() === '') return { ok: false, reason: action + '-target-unresolved' }
  const targetBranch = String(boundTarget ?? '').trim()
  if (targetBranch === '') return { ok: false, reason: action + '-target-branch-missing' }
  const kind = action
  const currentPolicy = readPolicySafely(policyStore)
  const records = (releaseDeployStore && typeof releaseDeployStore.list === 'function' ? releaseDeployStore.list() : [])
  const matching = records.filter(record => record?.status === 'verified' && record.action === kind && record.repoKey === repoKey && record.issueKey === mainKey
    && record.target === target && allowedCommits.has(record.candidateCommit)
    && record.receipt && record.receipt.kind === kind && record.receipt.repoKey === repoKey
    && record.receipt.candidateCommit === record.candidateCommit
    && reqIssueKeys.has(record.receipt.issueKey)
    && (kind === 'publish'
      ? (record.receipt.tag === target && (record.receipt.target === undefined || record.receipt.target === target) && record.receipt.branch === targetBranch && (record.receipt.commit === undefined || record.receipt.commit === record.receipt.candidateCommit))
      : (record.receipt.environment === target && record.receipt.target === targetBranch)))
  if (matching.length > 0) {
    if (!currentPolicy) return { ok: false, reason: action + '-approval-pending' }
    const record = matching.at(-1)
    const reqKey = record.receipt.issueKey
    const policyTargets = reqKey === mainKey ? [reqKey] : [reqKey, mainKey]
    for (const issueKey of policyTargets) {
      const resolved = evaluateReleaseActionPolicy(currentPolicy, { repoKey, issueKey, spaceId: space?.id ?? null, targetBranch, environment: kind === 'deploy' ? target : null }, kind)
      if (resolved.forbidden) return { ok: false, reason: action + '-forbidden-by-policy' }
    }
    return { ok: true, action, recordId: record.id, target: record.target, targetBranch, issueKey: reqKey, candidateCommit: record.candidateCommit, receipt: record.receipt }
  }
  const pending = records.find(record => record && record.status !== 'verified' && record.action === kind && record.repoKey === repoKey && record.issueKey === mainKey
    && record.target === target && allowedCommits.has(record.candidateCommit))
  if (pending) return { ok: false, reason: action + '-receipt-unverified' }
  if (!currentPolicy) return { ok: false, reason: action + '-approval-pending' }
  const checkKeys = reqIssueKeys.size > 0 ? [...reqIssueKeys] : [mainKey]
  let needsApproval = false
  for (const issueKey of checkKeys) {
    const resolved = evaluateReleaseActionPolicy(currentPolicy, { repoKey, issueKey, spaceId: space?.id ?? null, targetBranch, environment: kind === 'deploy' ? target : null }, kind)
    if (resolved.forbidden) return { ok: false, reason: action + '-forbidden-by-policy' }
    if (resolved.mode === 'manual' || (resolved.mode === 'allowlist' && !resolved.allowlistHit)) needsApproval = true
  }
  if (needsApproval) return { ok: false, reason: action + '-approval-pending' }
  return { ok: false, reason: action + '-not-delivered' }
}

/**
 * Verify ONE repository's original requirement and real delivery evidence read-only.
 * Never changes any store or calls any write adapter.
 */
export async function verifyRepoAcceptance({
  space, trusted, repoKey, mainKey, intakeStore, candidateStore, mainSettleStore, releaseDeployStore = null,
  policyStore = null, issueReader = null, issueAdapter = null, mergeAdapter = null,
}) {
  const requirements = await resolveRepoRequirements({ space, trusted, repoKey, intakeStore, issueReader, issueAdapter })
  if (requirements.unreadable || requirements.invalid) {
    return { status: 'pending', repoKey, reason: requirements.reason, detail: requirements.detail ?? ('原单 ' + String(requirements.unresolvedKey ?? '') + ' 无法读取完整正文'), requirements }
  }
  const kind = requirements.deliverable
  const governingIssues = requirements.mainIssue ? [...requirements.issues, requirements.mainIssue] : requirements.issues
  const reportIssues = governingIssues.filter(item => item.requirements.report.required || (item !== requirements.mainIssue && item.requirements.deliverable === 'report'))
  for (const issue of reportIssues) {
    const parsedIssue = parseKey(issue.issueKey)
    const intake = parsedIssue ? (intakeStore?.getTakeover?.({ repoKey: parsedIssue.repoKey, number: parsedIssue.number }) ?? null) : null
    const receipt = verifiedReportReceipt(intake, issue.issueKey)
    if (!receipt.verified) {
      const hasDeliveries = Array.isArray(intake?.researchDeliveries) && intake.researchDeliveries.length > 0
      return { status: 'pending', repoKey, reason: hasDeliveries ? 'report-receipt-unverified' : 'report-not-delivered', detail: '原单 ' + issue.issueKey + ' 要求的调研报告尚无当前最新版本的已核实发布回执（' + receipt.state + '）；旧版已发布记录或指向其他工单的评论链接不能代替。', requirements }
    }
  }
  if (kind === 'report') {
    if (requirements.publish.required || requirements.deploy.required) {
      return { status: 'pending', repoKey, reason: 'release-requires-code-delivery', detail: '仅报告任务同时要求发布或部署，但没有可绑定的代码交付版本。', requirements }
    }
    return { status: 'delivered', repoKey, kind: 'report', commit: null, requirements, evidence: { reportIssues: reportIssues.map(item => item.issueKey) } }
  }
  const candidates = (candidateStore && typeof candidateStore.list === 'function' ? candidateStore.list() : []).filter(item => item.spaceId === space?.id && item.mainKey === mainKey && item.mainNumber === trusted.number && item.repoKey === repoKey)
  const candidate = latestCandidateFor(candidates, repoKey)
  if (!candidate) return { status: 'pending', repoKey, reason: 'missing-candidate', detail: '计划内仓库 ' + repoKey + ' 尚无最终交付候选；主单保持开放。', requirements }
  if (candidate.status !== 'prepared') return { status: 'pending', repoKey, reason: 'candidate-stale', detail: '候选登记尚未递交完成；不批准、不关单。', requirements }
  const gate = finalCandidateGate(candidate)
  if (gate.usable !== true || candidate.complete !== true || (candidate.gaps ?? []).length > 0) return { status: 'pending', repoKey, reason: 'candidate-incomplete', detail: gate.usable !== true ? gate.reason : '候选仍有缺口或未联调项，不宣告完成。', requirements }
  const planKeys = requirements.issues.map(item => item.issueKey).sort()
  const sourceKeys = [...new Set((candidate.sources ?? []).map(source => source.issueKey))].sort()
  if (planKeys.length > 0 && (planKeys.length !== sourceKeys.length || planKeys.some((key, index) => key !== sourceKeys[index]))) {
    return { status: 'pending', repoKey, reason: 'CANDIDATE_EVIDENCE_STALE', detail: '候选来源与当前可信计划不一致；即使 SHA 未变也必须复验，不能补差。', requirements }
  }
  const repoBinding = bindingOf(space, repoKey)
  const context = contextOf(repoBinding, repoKey)
  const boundTarget = String(repoBinding?.devBranch?.name ?? '').trim()
  const committed = new Set([candidate.headCommit])
  let record = null
  let prProof = null
  if (kind === 'pr') {
    prProof = await verifyPrDelivered({ mergeAdapter, context, candidate })
    if (!prProof.ok) return { status: 'pending', repoKey, reason: prProof.reason, detail: '原单仅要求 PR，但当前 PR 与固定候选/目标/递交分支无法读回核对；不追加合入条件，也不得关单。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
  } else {
    record = mainSettleStore?.getActiveByRepo?.({ spaceId: space.id, mainKey, mainNumber: trusted.number, repoKey }) ?? null
    if (!record) return { status: 'pending', repoKey, reason: 'awaiting-approval', detail: '尚未批准正式合入该仓固定候选。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
    if (record.status !== 'delivered') return { status: 'pending', repoKey, reason: 'not-delivered', detail: '该仓正式合入尚未确认。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
    if (record.approval?.candidateCommit !== candidate.headCommit) return { status: 'pending', repoKey, reason: 'candidate-moved', detail: '已交付版本与当前固定候选不一致。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
    if (record.pr?.number !== candidate.pr?.number) return { status: 'pending', repoKey, reason: 'pr-mismatch', detail: '已交付 PR 与当前候选 PR 不一致。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
    const boundTarget = String(repoBinding?.devBranch?.name ?? '').trim()
    if (boundTarget !== '' && record.approval?.targetBranch !== boundTarget) return { status: 'pending', repoKey, reason: 'target-changed', detail: '已批准目标与当前绑定正式目标不一致。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
    const proof = await proveIntegrationState({
      issueAdapter, context: { ...context, targetBranch: record.approval.targetBranch, headBranch: null }, targetBranch: record.approval.targetBranch,
      mergeCommit: record.delivery?.headAfter, baseTip: record.delivery?.headBefore, candidateCommit: record.approval.candidateCommit,
    }).catch(() => ({ proved: false, reason: 'INTEGRATION_STATE_UNREADABLE' }))
    if (!proof.proved) return { status: 'pending', repoKey, reason: proof.reason ?? 'integration-state', detail: '正式合入成果的远端证明未通过。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
    if (record.delivery?.headAfter) committed.add(record.delivery.headAfter)
  }
  const releaseEvidence = []
  const mainIssueKey = String(mainKey).includes('#') ? mainKey : mainKey + '#' + trusted.number
  for (const action of ['publish', 'deploy']) {
    const requirement = requirements[action]
    if (!requirement.required) continue
    const reqIssueKeys = new Set(Array.isArray(requirement.issueKeys) && requirement.issueKeys.length > 0 ? requirement.issueKeys : requirements.issues.map(item => item.issueKey))
    const checked = verifyReleaseRecords({
      releaseDeployStore, policyStore, space, repoKey, mainKey: mainIssueKey, boundTarget, reqIssueKeys, allowedCommits: committed, action, target: requirement.target,
    })
    if (!checked.ok) return { status: 'pending', repoKey, reason: checked.reason, detail: '原单明确要求' + (action === 'publish' ? '发布 ' + String(requirement.target ?? '（未写明标签）') : '部署 ' + String(requirement.target ?? '（未写明环境）')) + '，但尚未取得 ' + repoKey + ' 候选 ' + candidate.headCommit.slice(0, 12) + ' 的独立核实回执或当前授权未就绪（' + checked.reason + '）。', requirements, candidateId: candidate.id, commit: candidate.headCommit }
    releaseEvidence.push(checked)
  }
  return {
    status: 'delivered', repoKey, kind, commit: candidate.headCommit, requirements,
    candidateId: candidate.id, prNumber: candidate.pr?.number ?? null, prUrl: candidate.pr?.url ?? null,
    mergeCommit: record?.delivery?.headAfter ?? null, deliveryId: record?.id ?? null,
    evidence: { pr: prProof?.pr ?? null, release: releaseEvidence },
  }
}
