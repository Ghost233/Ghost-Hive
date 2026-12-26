import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { inspectSceneDrift } from '../manual-change.js'
import { classifyResume } from '../resume-guidance.js'
import { spaceLifecycleOf } from '../store.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { readGitHubIssue, parseIssueReference } from '../github-issue.js'

export class InterventionError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'InterventionError'
    this.code = code
    this.details = details
  }
}

const CONTRACT_HINT = /(接口|契约|协议|字段|端点|schema|contract|api|protocol|endpoint|request|response|返回值|参数结构|消息格式)/i

function shortTicket(intake) {
  return intake.owner + '/' + intake.repo + '#' + intake.number
}

function canonicalDir(dir) {
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

/** Parse owner/repo#N, host/owner/repo#N or https://github.com/owner/repo/issues/N into a full repoKey ref. */
export function parseInterventionReference(reference) {
  const raw = typeof reference === 'string' ? reference.trim() : ''
  if (/^https?:\/\//i.test(raw)) {
    try { return parseIssueReference(raw) } catch (error) {
      throw new InterventionError('INVALID_REFERENCE', error?.message ?? String(error))
    }
  }
  const hostMatch = /^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?)\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(raw)
  if (hostMatch) {
    const host = hostMatch[1].toLowerCase()
    const owner = hostMatch[2].toLowerCase()
    const repo = hostMatch[3].toLowerCase()
    const number = Number.parseInt(hostMatch[4], 10)
    if (!owner.startsWith('.') && !repo.startsWith('.') && Number.isSafeInteger(number) && number > 0) {
      const repoKey = `${host}/${owner}/${repo}`
      return { host, owner, repo, number, repoKey, key: `${repoKey}#${number}`, url: `https://${repoKey}/issues/${number}` }
    }
  }
  try {
    return parseIssueReference(raw)
  } catch (error) {
    throw new InterventionError('INVALID_REFERENCE', `reference 必须是 owner/repo#N、host/owner/repo#N 或完整 GitHub URL：${raw}（${error?.message ?? ''}）`)
  }
}

function hashOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function manualCommitList(drift) {
  return (drift?.manualCommits ?? []).map(item => typeof item === 'string' ? { commit: item, subject: '' } : { commit: item.commit, subject: item.subject ?? '' })
}

export function judgeSceneAfterIntervention({ drift, execution, review, intake, issueState, afterBody, contractChanged = false }) {
  const candidate = review?.currentCandidate?.commit ?? execution?.currentCandidateCommit ?? drift?.candidate ?? null
  const branch = drift?.branch ?? null
  const head = drift?.head ?? null
  const expectedBranch = execution?.branch ?? null
  const branchMatches = !expectedBranch || branch === expectedBranch
  const resume = classifyResume({
    record: execution ?? { baseCommit: null, deliveries: [], resume: null, manualGate: null },
    intake: { ...intake, body: afterBody ?? intake?.baseline?.body ?? '' },
    evidence: { issueState: issueState ?? intake?.issueState ?? 'OPEN', body: afterBody ?? null, headCommit: head, manualGate: execution?.manualGate ?? null, pendingInput: null, commitProgress: drift?.baseIntact !== false && (drift?.manualCommits?.length ?? 0) > 0 },
  })

  const validResults = []
  if (drift && drift.baseIntact !== false && branchMatches && head) {
    validResults.push('分支 ' + (branch ?? '未知') + ' 与登记起点 ' + (execution?.baseCommit ?? '未登记') + ' 谱系完整，当前 HEAD ' + head)
  }
  for (const mc of manualCommitList(drift)) validResults.push('现场提交 ' + mc.commit + (mc.subject ? '：' + mc.subject : ''))
  for (const text of resume.acceptance?.checked ?? []) validResults.push('已勾选验收：' + text)
  if (candidate && head === candidate && branchMatches && drift?.baseIntact !== false) validResults.push('当前审查候选 ' + candidate + ' 与现场 HEAD 一致')

  const invalidatedCandidates = []
  if (candidate) {
    const reasons = []
    if (drift && drift.baseIntact === false) reasons.push('登记起点 ' + execution?.baseCommit + ' 已不是 HEAD 祖先，原候选谱系失效')
    if (!branchMatches) reasons.push('当前分支 ' + branch + ' 与登记分支 ' + expectedBranch + ' 不一致，原候选不对应本分支')
    if (head && candidate && head !== candidate) reasons.push('工作树 HEAD ' + head + ' 已偏离原候选提交 ' + candidate + '（用户直接修改/提交），需按新 HEAD 重核')
    if (contractChanged) reasons.push('工单接口/契约口径被用户修改，原候选绑定的契约假设失效')
    if (reasons.length) invalidatedCandidates.push({ commit: candidate, reasons })
  }

  const remainingAcceptance = [...(resume.acceptance?.remaining ?? [])]
  const blockers = []
  if (drift && !drift.head) blockers.push('工作树不存在或 HEAD 不可读，无法确认现场')
  if (drift?.baseIntact === false) blockers.push('工作树 HEAD 已脱离登记基点')
  for (const item of drift?.conflicts ?? []) if (!blockers.includes(item)) blockers.push(item)
  if (execution?.manualGate?.active === true) blockers.push('人工停止门禁生效中（' + (execution.manualGate.reason ?? 'stopped') + '）')
  if (issueState === 'CLOSED') blockers.push('工单当前处于 CLOSED 状态')

  const verdict = blockers.length > 0 ? 'blocked' : invalidatedCandidates.length > 0 ? 'reverify-candidate' : 'continue'
  return { verdict, candidateCommit: candidate, validResults, invalidatedCandidates, remainingAcceptance, blockers, resumeState: resume.state, resumeReason: resume.reason }
}

function bodyDiffOf(baseline, issue) {
  const beforeBody = String(baseline?.body ?? '')
  const afterBody = issue && typeof issue.body === 'string' ? issue.body : (issue && typeof issue.bodyExcerpt === 'string' ? issue.bodyExcerpt : beforeBody)
  const beforeTitle = String(baseline?.title ?? '')
  const afterTitle = issue && typeof issue.title === 'string' ? issue.title : beforeTitle
  const beforeLines = beforeBody.split('\n')
  const afterLines = afterBody.split('\n')
  const left = new Set(beforeLines)
  const right = new Set(afterLines)
  const removed = beforeLines.filter(line => !right.has(line)).map((line, index) => ({ line, index: index + 1 }))
  const added = afterLines.filter(line => !left.has(line)).map((line, index) => ({ line, index: index + 1 }))
  const titleChanged = beforeTitle !== afterTitle
  return { beforeBody, afterBody, beforeTitle, afterTitle, removed, added, titleChanged, bodyChanged: beforeBody !== afterBody, changed: Boolean(beforeBody !== afterBody || titleChanged) }
}

function relatedBusinessRepos(space, sourceRepoKey, intakeStore, intake) {
  if (!space.multiRepoMode) return []
  // Only business repos participate in cross-repo contract notifications; never include coordinationRepo or the source repo.
  const others = (space.businessRepos ?? []).map(repo => ({ repo, key: repositoryKey(repo) })).filter(entry => entry.key !== sourceRepoKey)
  const source = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
  if (!source || source.spaceId !== space.id) return []
  const root = source.parentKey ? intakeStore.listTakeovers().find(item => item.spaceId === space.id && `${item.repoKey}#${item.number}` === source.parentKey) : source
  const items = root?.plan?.items ?? []
  if (source.parentKey && !items.some(item => item.key === `${source.repoKey}#${source.number}` && item.included === true)) return []
  const relatedKeys = new Set(items.filter(item => item.included === true).map(item => item.repoKey))
  return others.filter(entry => relatedKeys.has(entry.key))
}

function formatRecheckSummary(intake, check) {
  const lines = [
    '【Hive 用户介入现场重核】工单 ' + intake.repoKey + '#' + intake.number + '（' + shortTicket(intake) + '）',
    '结论：' + check.judgement.verdict + '；契约变化：' + (check.contractChange?.changed ? '是' : '否'),
    '现场：分支 ' + (check.scene.branch ?? '无') + '，HEAD ' + (check.scene.headCommit ?? '不可读') + '，未提交文件 ' + check.changes.uncommitted.length + ' 项',
  ]
  if (check.changes.bodyChanged || check.changes.titleChanged) {
    lines.push('工单正文/标题有修改（删除 ' + check.changes.removed.length + ' 行、新增 ' + check.changes.added.length + ' 行）')
  }
  for (const item of check.judgement.invalidatedCandidates) lines.push('失效候选 ' + item.commit + '：' + item.reasons.join('；'))
  if (check.judgement.remainingAcceptance.length) lines.push('剩余验收：' + check.judgement.remainingAcceptance.join('；'))
  if (check.judgement.blockers.length) lines.push('阻塞：' + check.judgement.blockers.join('；'))
  return lines.join('\n')
}

export function createInterventionService({ ctx, store, intakeStore, executionStore = null, reviewStore = null, lifecycle = null, exchange = null, exec = null, readIssue = null, workspaceRegistry = null } = {}) {
  const getService = name => {
    const resolved = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    return resolved ?? ctx?.[name] ?? null
  }
  const registryOf = () => workspaceRegistry ?? getService('workspaceRegistry')

  /** Authorize a native main session belonging to a legal role of the intake's space. Throws before any write/notification. */
  function assertCallerAuthorized(agent, intake) {
    const header = agent?.session?.header
    const sessionId = agent?.session?.id
    if (!agent || typeof sessionId !== 'string' || !sessionId || !header || header.parentSession || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) {
      throw new InterventionError('MAIN_SESSION_REQUIRED', '用户介入重核现场仅允许原生主会话调用，拒绝子代理、侧会话或未登记会话。')
    }
    const space = store.getSpace(intake.spaceId)
    if (!space) throw new InterventionError('SPACE_NOT_FOUND', '空间不存在：' + intake.spaceId)
    const repoKey = intake.repoKey
    if (space.managerSessionId === sessionId) return sessionId
    const targetRepo = allSpaceRepos(space).find(r => repositoryKey(r) === repoKey) ?? null
    if (targetRepo?.owner?.sessionId === sessionId) return sessionId
    const execution = findExecution(intake.spaceId, intake)
    const directory = getService('workingDirectory')
    const effective = directory?.get ? directory.get(agent.session) : header.cwd
    const cwd = effective ? canonicalDir(effective) : null
    if (execution?.sessionId === sessionId) {
      if (execution.worktreePath && cwd === canonicalDir(execution.worktreePath)) return sessionId
      throw new InterventionError('SPACE_ACCESS_DENIED', '当前执行会话已离开该工单登记的工作树，拒绝重核。')
    }
    const registry = registryOf()
    for (const candidate of [targetRepo, space.coordinationRepo ?? space.repo ?? null].filter(Boolean)) {
      const ws = candidate.workspaceId ? registry?.get?.(candidate.workspaceId) : null
      if (!ws || !Array.isArray(ws.sessionIds) || !ws.sessionIds.includes(sessionId)) continue
      if (!candidate.workspacePath || !cwd || canonicalDir(candidate.workspacePath) !== cwd) continue
      return sessionId
    }
    throw new InterventionError('SPACE_ACCESS_DENIED', `会话 ${sessionId} 不属于工单 ${intake.repoKey}#${intake.number} 所在空间的登记角色，拒绝跨空间或未授权重核。`)
  }
  function assertGates(spaceId) {
    if (lifecycle && typeof lifecycle.canAct === 'function' && !lifecycle.canAct()) {
      throw new InterventionError('LIFECYCLE_GATE_CLOSED', 'Hive 当前处于停用门禁中，拒绝重核现场或发送契约通知。')
    }
    const space = store?.getSpace(spaceId)
    if (!space) throw new InterventionError('SPACE_NOT_FOUND', '空间不存在：' + spaceId)
    const state = spaceLifecycleOf(space)
    if (state !== 'active') {
      throw new InterventionError('SPACE_NOT_ACTIVE', '空间「' + (space.name ?? space.id) + '」当前为 ' + state + ' 状态，暂停或归档空间拒绝现场重核写入与通知。')
    }
    return space
  }

  function findExecution(spaceId, intake) {
    if (!executionStore || typeof executionStore.list !== 'function') return null
    const matches = executionStore.list().filter(item => item.spaceId === spaceId && item.repoKey === intake.repoKey && item.number === intake.number)
    return matches.length ? matches[matches.length - 1] : null
  }

  function defaultReadIssue({ intake, repo }) {
    return readGitHubIssue({
      repoPath: repo?.workspacePath ?? process.cwd(),
      originUrl: repo?.remote?.url ?? null,
      ref: { host: intake.host, owner: intake.owner, repo: intake.repo, number: intake.number },
      env: process.env,
      ghPath: 'gh',
      ...(exec ? { exec } : {}),
    })
  }

  function nativeInboxHasRequest(sessionId, requestId) {
    try {
      const events = getService('sessions')?.get?.(sessionId)?.snapshotEvents?.() ?? []
      return events.some(e => e?.type === 'user/message' && e.data?.source?.rpcId === requestId)
    } catch {
      return false
    }
  }

  async function deliverToManager(managerSessionId, requestId, text, previousReceipt, mainRepo = null) {
    if (!managerSessionId) return { sessionId: null, delivered: false, status: 'manager-session-missing', error: '未登记空间主管会话' }
    // Refuse to deliver if the manager session is no longer in the space's coordination/main bound workspace.
    const registry = registryOf()
    if (mainRepo?.workspaceId && typeof registry?.get === 'function') {
      const ws = registry.get(mainRepo.workspaceId)
      if (!ws || !Array.isArray(ws.sessionIds) || !ws.sessionIds.includes(managerSessionId)) {
        return { sessionId: managerSessionId, requestId, delivered: false, status: 'manager-not-in-main-workspace', error: `主管会话 ${managerSessionId} 不在空间主绑定工作区 ${mainRepo.workspaceId} 内` }
      }
    }
    if (previousReceipt?.delivered === true) return { ...previousReceipt, duplicate: true }
    if (nativeInboxHasRequest(managerSessionId, requestId)) {
      return { sessionId: managerSessionId, requestId, delivered: true, status: 'delivered', duplicate: true }
    }
    const controller = getService('sessionController')
    if (!controller?.prompt) return { sessionId: managerSessionId, requestId, delivered: false, status: 'no-transport', error: 'sessionController.prompt 不可用' }
    try {
      const res = await controller.prompt({ requestId, sessionId: managerSessionId, mode: 'queue', content: [{ type: 'text', text }] }, new AbortController().signal)
      const delivered = res?.accepted === true || nativeInboxHasRequest(managerSessionId, requestId)
      return { sessionId: managerSessionId, requestId, delivered, status: delivered ? 'delivered' : 'delivery-rejected', error: delivered ? null : 'sessionController.prompt returned accepted: false' }
    } catch (error) {
      if (nativeInboxHasRequest(managerSessionId, requestId)) return { sessionId: managerSessionId, requestId, delivered: true, status: 'delivered', note: 'confirmed via native inbox after prompt error' }
      return { sessionId: managerSessionId, requestId, delivered: false, status: 'delivery-error', error: String(error?.message ?? error) }
    }
  }

  async function deliverContractChange({ space, intake, fingerprint, managerSessionId, beforeBody, afterBody, scene, userNote, previous, revalidate }) {
    const mainRepo = (space.multiRepoMode ? space.coordinationRepo : space.repo) ?? null
    const related = relatedBusinessRepos(space, intake.repoKey, intakeStore, intake)
    const prevOwners = Array.isArray(previous?.owners) ? previous.owners : []
    const owners = []
    const diffSummary = afterBody
      ? ('契约/接口内容修改后（全文首尾摘录）：新内容片段 ' + afterBody.split('\n').filter(l => CONTRACT_HINT.test(l)).slice(0, 5).join(' | '))
      : '工作树契约相关现场变化'
    const oldSummary = beforeBody ? beforeBody.split('\n').filter(l => CONTRACT_HINT.test(l)).slice(0, 5).join(' | ') : ''
    const message = 'contract-change 跨仓契约变化通知：关联工单 ' + intake.repoKey + '#' + intake.number + '（' + shortTicket(intake) + '），空间 ' + space.id + '。'
      + '原契约口径：' + oldSummary + '；新契约口径：' + diffSummary + '。'
      + (userNote ? '用户介入说明：' + userNote + '。' : '')
      + '现场 HEAD ' + (scene.headCommit ?? '不可读') + '（分支 ' + (scene.branch ?? '未知') + '），请核本仓接口与联调依赖。'
    const contractChange = {
      field: '跨仓接口/契约变更（源自 ' + intake.repoKey + '#' + intake.number + '）',
      from: oldSummary || '见工单基线',
      to: diffSummary.slice(0, 1500),
      reason: '用户介入修改后现场重核确认契约口径变化，指纹 ' + fingerprint.slice(0, 16),
      originalTicket: shortTicket(intake),
    }
    for (const { key } of related) {
      const live = revalidate()
      const repo = relatedBusinessRepos(live, intake.repoKey, intakeStore, intake).find(item => item.key === key)?.repo
      if (!repo) continue
      const prev = prevOwners.find(item => item.repoKey === key && item.sessionId === repo.owner?.sessionId)
      const exchangeId = 'hive-intv-' + hashOf({ fingerprint, kind: 'owner', repoKey: key, sessionId: repo.owner?.sessionId, managerSessionId }).slice(0, 32)
      if (!repo?.owner?.sessionId) {
        owners.push({ repoKey: key, sessionId: null, exchangeId, delivered: false, status: 'owner-session-missing', error: '业务仓未登记负责人会话' })
        continue
      }
      if (prev?.delivered === true) { owners.push({ ...prev, duplicate: true }); continue }
      if (!exchange || typeof exchange.submitExchange !== 'function') {
        owners.push({ repoKey: key, sessionId: repo.owner.sessionId, exchangeId, delivered: false, status: 'no-exchange-service', error: 'exchange 服务未注入' })
        continue
      }
      try {
        const res = await exchange.submitExchange({
          exchangeId,
          spaceId: space.id,
          ...(managerSessionId ? { fromSessionId: managerSessionId } : {}),
          target: 'owner',
          repository: key,
          ticket: shortTicket(intake),
          kind: 'contract-change',
          message,
          contractChange,
          originLabel: 'hive-intervention-recheck',
        })
        owners.push({ repoKey: key, sessionId: repo.owner.sessionId, exchangeId: res?.exchangeId ?? exchangeId, delivered: res?.delivered === true, status: res?.status ?? null, duplicate: res?.duplicate === true })
      } catch (error) {
        owners.push({ repoKey: key, sessionId: repo.owner.sessionId, exchangeId, delivered: false, status: 'delivery-error', error: String(error?.message ?? error) })
      }
    }
    const mgrRequestId = 'hive-intv-mgr-' + hashOf({ fingerprint, target: managerSessionId }).slice(0, 32)
    const mgrText = '[HIVE-INTERVENTION-CONTRACT] 跨仓契约变化（contract-change）工单 ' + shortTicket(intake) + '，仓库 ' + intake.repoKey + '（' + intake.repoKey + '#' + intake.number + '）。'
      + (userNote ? '用户介入说明：' + userNote + '。' : '') + '\n\n' + message
    revalidate()
    const manager = await deliverToManager(managerSessionId, mgrRequestId, mgrText, previous?.manager?.sessionId === managerSessionId ? previous.manager : null, mainRepo)
    return { owners, manager }
  }

  async function recheck({ reference = null, userNote = null, spaceId: givenSpaceId = null, repoKey: givenRepoKey = null, number: givenNumber = null, issue: providedIssue = null, agent = null, enforceAuth = false } = {}) {
    let intake = null
    if (reference) {
      const ref = parseInterventionReference(reference)
      intake = intakeStore.getTakeover({ repoKey: ref.repoKey, number: ref.number })
        ?? intakeStore.listTakeovers().find(item => item.repoKey.toLowerCase() === ref.repoKey && item.number === ref.number)
        ?? null
    } else if (givenSpaceId && givenRepoKey && Number.isInteger(givenNumber)) {
      const found = intakeStore.getTakeover({ repoKey: givenRepoKey, number: givenNumber })
      if (found && found.spaceId === givenSpaceId) intake = found
    }
    if (!intake) throw new InterventionError('INTAKE_NOT_FOUND', '未找到该工单对应的接管记录：' + (reference ?? givenRepoKey))
    const spaceId = intake.spaceId
    if (enforceAuth || agent) assertCallerAuthorized(agent, intake)
    const space = assertGates(spaceId)
    const repoKey = intake.repoKey
    const number = intake.number
    const managerSessionId = space.managerSessionId ?? intake.mainSessionId ?? null
    const execution = findExecution(spaceId, intake)
    const worktreePath = execution?.worktreePath ?? intake.worktreePath ?? (allSpaceRepos(space).find(r => repositoryKey(r) === repoKey)?.workspacePath ?? null)
    const review = reviewStore && typeof reviewStore.getLatestByIssue === 'function' ? reviewStore.getLatestByIssue(repoKey, number) : null
    const candidateCommit = review?.currentCandidate?.commit ?? execution?.currentCandidateCommit ?? null
    const drift = worktreePath
      ? await inspectSceneDrift({ ...(exec ? { exec } : {}), worktreePath, scene: { branch: execution?.branch ?? intake.branch ?? null, baseCommit: execution?.baseCommit ?? intake.baseCommit ?? null, currentCandidateCommit: candidateCommit }, boundRemote: null })
      : null
    let issue = providedIssue
    let issueReadError = null
    if (!issue) {
      const repo = allSpaceRepos(space).find(r => repositoryKey(r) === repoKey) ?? null
      try {
        issue = readIssue ? await readIssue({ intake, repo, ref: { repoKey, number, owner: intake.owner, repo: intake.repo, host: intake.host } }) : await defaultReadIssue({ intake, repo })
      } catch (error) {
        issueReadError = String(error?.message ?? error)
      }
    }
    const revalidate = () => {
      const live = assertGates(spaceId)
      if (enforceAuth || agent) assertCallerAuthorized(agent, intake)
      if ((live.managerSessionId ?? intake.mainSessionId ?? null) !== managerSessionId) throw new InterventionError('SPACE_ACCESS_DENIED', '现场重核期间主管已变更，须按当前绑定重新核实。')
      return live
    }
    revalidate()
    const diff = bodyDiffOf(intake.baseline, issue)
    const issueState = issue?.state ?? intake.issueState ?? 'OPEN'
    const contractChanged = diff.bodyChanged && CONTRACT_HINT.test(diff.removed.map(x => x.line).join('\n') + '\n' + diff.added.map(x => x.line).join('\n'))
    const judgement = judgeSceneAfterIntervention({ drift, execution, review, intake, issueState, afterBody: diff.afterBody, contractChanged })
    const scene = {
      worktreePath: worktreePath ?? null,
      branch: drift?.branch ?? null,
      headCommit: drift?.head ?? null,
      baseIntact: drift?.baseIntact ?? null,
      advanced: drift?.advanced ?? false,
      conflicts: [...(drift?.conflicts ?? [])],
    }
    const manualCommits = manualCommitList(drift)
    const uncommitted = (drift?.uncommitted ?? []).map(u => typeof u === 'string' ? { code: '', path: u } : { code: u.code ?? '', path: u.path })
    const fingerprint = hashOf({
      repoKey, number, scene, manualCommits: manualCommits.map(m => m.commit), uncommitted: uncommitted.map(u => u.code + ':' + u.path),
      beforeBody: diff.beforeBody, afterBody: diff.afterBody, beforeTitle: intake.baseline?.title ?? '', afterTitle: diff.afterTitle,
      issueState, candidateCommit, verdict: judgement.verdict,
    })
    const priorLatest = Array.isArray(intake.interventionChecks) ? intake.interventionChecks.at(-1) : null
    const check = {
      fingerprint,
      checkedAt: new Date().toISOString(),
      spaceId,
      repoKey, number, issueKey: intake.repoKey + '#' + number,
      userNote: userNote ? String(userNote).slice(0, 2000) : null,
      issueState,
      issueReadError,
      scene,
      changes: {
        bodyChanged: diff.bodyChanged,
        titleChanged: diff.titleChanged,
        manualCommits,
        uncommitted,
        removed: diff.removed.slice(0, 200),
        added: diff.added.slice(0, 200),
        beforeTitle: diff.beforeTitle,
        afterTitle: diff.afterTitle,
      },
      contractChange: { changed: contractChanged },
      judgement: {
        verdict: judgement.verdict,
        candidateCommit: judgement.candidateCommit,
        validResults: judgement.validResults,
        invalidatedCandidates: judgement.invalidatedCandidates,
        remainingAcceptance: judgement.remainingAcceptance,
        blockers: judgement.blockers,
      },
      notifications: priorLatest?.fingerprint === fingerprint && priorLatest.notifications
        ? structuredClone(priorLatest.notifications)
        : { owners: [], manager: null },
    }
    const saved = intakeStore.recordInterventionCheck({ repoKey, number, check })
    let notifications = check.notifications
    const crossRepoContract = contractChanged && space.multiRepoMode && relatedBusinessRepos(space, repoKey, intakeStore, intake).length > 0
    if (crossRepoContract) {
      revalidate()
      notifications = await deliverContractChange({ space, intake, fingerprint, managerSessionId, beforeBody: diff.beforeBody, afterBody: diff.afterBody, scene, userNote: check.userNote, previous: check.notifications, revalidate })
      revalidate()
      intakeStore.recordInterventionNotifications({ repoKey, number, fingerprint, notifications })
    }
    const finalCheck = structuredClone(saved?.check ?? check)
    finalCheck.notifications = notifications
    return { changed: saved?.created === true, check: finalCheck, judgement: finalCheck.judgement, notifications }
  }

  function formatSummary(result) {
    const intake = intakeStore.getTakeover({ repoKey: result.check.repoKey, number: result.check.number })
    return formatRecheckSummary(intake ?? { repoKey: result.check.repoKey, owner: '', repo: '', number: result.check.number }, result.check)
  }

  return { recheck, recheckIntervention: recheck, formatSummary, assertCallerAuthorized }
}
