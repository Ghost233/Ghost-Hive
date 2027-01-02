// Per-repository joint evidence handback (#182). A current repository owner may hand back
// its own repository's actual verification result for its CURRENT prepared candidate while
// the registered manager session is verifiably idle (reusing #180 owner authority). The
// registered manager keeps its normal path; evidence is always bound to the exact candidate
// commit, so another version's result never counts toward the current delivery.

import { parseIssueReference } from '../github-issue.js'
import { OwnerIntegrationAuthorityError, authorizeRepoToolCall, authorizeMainIssueOrManagerSession, callerSessionId } from '../integration/owner-authority.js'
import {
  MainIssueSessionError,
  activeCoordinationSessionId,
  isSessionArchived,
  resolveCoordinationRecipientForIntake,
} from '../coordination/main-issue-session.js'
import { JointSourceError, normalizeJointPhase } from '../joint-source.js'
import { finalCandidateGate } from '../final-candidate.js'
import { spaceLifecycleOf } from '../store.js'

function clip(text, limit = 700) {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(0, limit) + '…'
}

/** Resolve the root intake and its space for a joint tool call (authorization happens next). */
export function resolveJointMain({ store, intakeStore, reference }) {
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new JointSourceError('INTAKE_STORE_REQUIRED', '缺少接管台账，无法核对主单。')
  const ref = parseIssueReference(reference)
  const matches = intakeStore.listTakeovers().filter(item => item.number === ref.number
    && String(item.owner).toLowerCase() === ref.owner.toLowerCase()
    && String(item.repo).toLowerCase() === ref.repo.toLowerCase())
  if (matches.length !== 1) throw new JointSourceError('MAIN_NOT_TAKEN_OVER', matches.length === 0 ? '接管台账中没有 ' + ref.key + '。' : ref.key + ' 有 ' + matches.length + ' 条接管记录，无法唯一确定。')
  const intake = matches[0]
  if (intake.parentKey) throw new JointSourceError('MAIN_IDENTITY_MISMATCH', '该引用 ' + ref.key + ' 是子单；联验回交只以主单为对象。')
  const space = store && typeof store.getSpace === 'function' ? store.getSpace(intake.spaceId) : null
  if (!space) throw new JointSourceError('ISSUE_MISMATCH', '主单所属空间不存在：' + intake.spaceId)
  return { intake, space, main: { key: intake.repoKey, number: intake.number } }
}

function scopedCandidates({ candidateStore, spaceId, mainKey, mainNumber, repoKey }) {
  if (!candidateStore || typeof candidateStore.list !== 'function') return null
  return candidateStore.list().filter(item => item && item.spaceId === spaceId && item.mainKey === mainKey
    && item.mainNumber === mainNumber && item.repoKey === repoKey)
}

function requireOwnerCandidate({ candidateStore, spaceId, mainKey, mainNumber, repoKey }) {
  const scoped = scopedCandidates({ candidateStore, spaceId, mainKey, mainNumber, repoKey })
  if (scoped === null) throw new JointSourceError('CANDIDATE_STORE_REQUIRED', '缺少最终交付候选登记存储，负责人无法核对本仓当前候选版本。')
  if (scoped.length === 0) throw new JointSourceError('CANDIDATE_NOT_FOUND', '仓库 ' + repoKey + ' 尚无最终交付候选；负责人只能回交本仓当前候选版本的实际联验结果。')
  if (scoped.length > 1) throw new JointSourceError('CANDIDATE_AMBIGUOUS', '仓库 ' + repoKey + ' 有 ' + scoped.length + ' 条最终候选登记，无法唯一确认当前候选版本。')
  const candidate = scoped[0]
  const gate = finalCandidateGate(candidate)
  if (candidate.status !== 'prepared' || gate.usable !== true) {
    throw new JointSourceError('CANDIDATE_NOT_READY', '仓库 ' + repoKey + ' 的当前候选版本尚未固定可用（状态 ' + candidate.status + '）；等待候选复验固定后再回交证据。')
  }
  return candidate
}

/**
 * Record one actual joint verification result through the real tool boundary.
 * - repo-owner: authorized only for its own repository while the manager is idle; commit
 *   MUST equal that repository's current prepared candidate headCommit.
 * - manager: keeps the existing path; a record for another commit is kept as history but
 *   the gate only counts evidence matching each repository's current candidate version.
 */
export async function handbackJointEvidence({
  space, intake, agent, workspaceRegistry, sessionController, intakeStore,
  jointSource, candidateStore = null, repoKey, jointId, command, exitCode, commit,
  summary = null, path = null, exchangeRef = null, verifyExchangeRef = null, signal = undefined,
}) {
  const repo = String(repoKey ?? '').trim()
  const scenario = String(jointId ?? '').trim()
  const sha = String(commit ?? '').trim()
  if (repo === '') throw new JointSourceError('INVALID_EVIDENCE', '必须指定回交证据的仓库身份。')
  if (scenario === '') throw new JointSourceError('INVALID_EVIDENCE', '必须指定已登记的联验场景 jointId。')
  if (spaceLifecycleOf(space) !== 'active') {
    throw new JointSourceError('SPACE_NOT_ACTIVE', '空间当前为 ' + spaceLifecycleOf(space) + '，不登记联验证据；零写入。')
  }
  const caller = callerSessionId(agent)
  if (isSessionArchived(workspaceRegistry, caller)) {
    throw new MainIssueSessionError('MAIN_ISSUE_SESSION_ARCHIVED', `会话 ${caller} 已归档，拒绝回交联验证据。`)
  }
  const isMainIssueCaller = Boolean(caller) && activeCoordinationSessionId(intake) === caller
  const authority = isMainIssueCaller
    ? authorizeMainIssueOrManagerSession({ space, rootIntake: intake, targetIntake: intake, agent, workspaceRegistry, intakeStore })
    : await authorizeRepoToolCall({
        space, intake, agent, workspaceRegistry, sessionController, intakeStore,
        expectedRepoKey: null, signal,
      })
  const mainKey = intake.repoKey
  const mainNumber = intake.number
  const main = { spaceId: space.id, mainKey, mainNumber }
  let ownerCandidate = null
  if (authority.kind === 'repo-owner') {
    if (authority.repoKey !== repo) {
      throw new OwnerIntegrationAuthorityError('OWNER_REPO_MISMATCH', '当前负责人只负责 ' + authority.repoKey + '，不能回交 ' + repo + ' 的联验证据。')
    }
    ownerCandidate = requireOwnerCandidate({ candidateStore, spaceId: space.id, mainKey, mainNumber, repoKey: repo })
    if (sha !== ownerCandidate.headCommit) {
      throw new JointSourceError('CANDIDATE_MISMATCH', '回交证据的提交 ' + (sha || '（缺失）') + ' 不是本仓当前固定候选 ' + ownerCandidate.headCommit + '；不为其他版本登记当前交付证据。')
    }
  }
  if (exchangeRef !== null && typeof verifyExchangeRef === 'function') await verifyExchangeRef(exchangeRef)
  const evidence = jointSource.recordEvidence({
    ...main, jointId: scenario, repoKey: repo, command, exitCode,
    commit: sha === '' ? null : sha, summary, path, exchangeRef,
  })
  const agreement = jointSource.listAgreements(main).find(item => item.jointId === scenario) ?? null
  const phase = normalizeJointPhase(agreement?.phase)
  let currentCandidate = ownerCandidate
  if (currentCandidate === null) {
    try {
      const scoped = scopedCandidates({ candidateStore, spaceId: space.id, mainKey, mainNumber, repoKey: repo }) ?? []
      currentCandidate = scoped.length === 1 ? scoped[0] : null
    } catch { currentCandidate = null }
  }
  const candidateBound = currentCandidate !== null && currentCandidate.headCommit === evidence.commit
  const feedbackTarget = resolveCoordinationRecipientForIntake({
    space, intake, intakes: intakeStore?.listTakeovers?.() ?? [intake],
  })
  return {
    evidence,
    handback: {
      actor: authority.kind,
      role: authority.kind === 'repo-owner' ? 'repo-owner' : authority.kind === 'main-issue-session' ? 'main-issue-session' : 'manager',
      actorSessionId: authority.ownerSessionId ?? authority.sessionId ?? authority.managerSessionId ?? null,
      rootKey: feedbackTarget.rootKey,
      coordinationSessionId: feedbackTarget.route === 'main-issue-session' ? feedbackTarget.sessionId : null,
      coordinationGeneration: feedbackTarget.coordinationGeneration,
      feedbackTarget: { sessionId: feedbackTarget.sessionId, route: feedbackTarget.route },
      repoKey: repo,
      jointId: scenario,
      phase,
      applicability: phase,
      candidateCommit: currentCandidate?.headCommit ?? null,
      evidenceCommit: evidence.commit,
      candidateBound,
      managerSessionId: authority.managerSessionId ?? null,
      managerState: authority.managerState ?? null,
      verifiedAt: authority.verifiedAt ?? null,
      note: phase === 'unknown'
        ? '联验适用性未知：先核实该场景是合入前联验还是交付后联验；证据已按仓库与候选登记，但暂不计入放行。'
        : phase === 'post-delivery'
          ? '交付后联验证据已按仓库与候选登记：不阻止其他符合条件的仓先交付，主单在该证据核实前保持开启。'
          : '合入前联验证据已按仓库与候选登记：证据不足时交付必须等待，其他版本的结果不计入当前交付。',
    },
  }
}
