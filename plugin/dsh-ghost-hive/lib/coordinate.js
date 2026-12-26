import { createHash } from 'node:crypto'
import { allSpaceRepos, repositoryKey, displayRepository } from './multi-repo.js'
import { parseIssueReference, readGitHubIssue, extractReferences, extractRelatedIssueReferences, hasImmediateStartIntent, readCurrentTurnUserText, analyzeUserInstruction } from './github-issue.js'
import { parseDependencyConditions } from './artifact-dependency.js'
import { assertMainSessionHeader, findCallerRepos } from './intake.js'

// Ghost Hive iteration coordination (T27 / #33).
//
// One batch is analysed centrally: every open issue is read once, repositories
// are grouped once, dependencies/conflicts are derived from the batch itself,
// and the result is a plan handed to the space manager. Planning never creates
// or wakes a session per issue: the handoff carries at most one request per
// involved repository, and owner receipts outside that handoff are rejected.

export class CoordinateError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CoordinateError'
    this.code = code
  }
}

const MAX_BATCH_ISSUES = 50
const LABEL_BUSINESS_CHANGE = 'business-change'
const LABEL_MAJOR_TECHNICAL = 'major-technical'
const LABEL_TECHNICAL = 'technical-change'
const LABEL_RESOURCE_PREFIX = 'resource:'

const BUSINESS_RE = /^\s*(?:业务变更|业务改变|business change)\s*[:：]\s*(.+)$/i
const TECHNICAL_RE = /^\s*(?:重大技术调整|技术调整|major technical change|technical change)\s*[:：]\s*(.+)$/i
const RESOURCE_RE = /^\s*(?:互斥资源|共享资源|shared resource|mutex resource)\s*[:：]\s*(.+)$/i
const FILES_RE = /^\s*(?:涉及文件|文件|files?)\s*[:：]\s*(.+)$/i
const SPLIT_RE = /[,，、;；]/
const CLAUSE_SPLIT_RE = /[。！？!?\n，；,;]+/
const DIRECTIVE_RE = /(?:制定|编排|规划|调整)\s*迭代计划|迭代计划\s*[:：]|(?:重新)?制定这批/
const BC_ID_RE = /^bc:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+:\d+:[0-9a-f]{8}$/
// Whole-message semantics: a question, reported speech, or any conditional/negation marker
// anywhere disables confirmations and handoff for the entire turn — commas cannot cut a
// condition out of context, and quoted speech is never the current user's own instruction.
const AMBIENT_RE = /[？?]|如果|若|一旦|除非|只有|待|等|才|再|然后|之后|以后|假如|要是|说|表示|称|提到|转述|said|says|told|asked|reported|when|if|until|unless|once|after/i
const NEGATION_AMBIENT_RE = /不要|别|勿|无需|不用|拒绝|取消|先不|暂不|尚未|不复用|不确认|不批准|不交接/
// Explicit command formats: the clause must START with the verb and the remainder must be
// nothing but a list of valid content-bound IDs (confirmations) or the bare verb (handoff).
const CONFIRM_CMD_RE = /^(?:确认业务变更|confirm business change)\s+(.+)$/i
const HANDOFF_CMD_RE = /^(?:交接|协商|通知负责人)(?:\s*(?:计划|这批|批量|给负责人))?$/i

function splitList(text) {
  return String(text ?? '').split(SPLIT_RE).map(item => item.trim()).filter(Boolean)
}

function pushUnique(list, values) {
  for (const value of values) if (!list.includes(value)) list.push(value)
}

function bodyLines(issue) {
  return String(issue?.bodyExcerpt ?? '').split(/\r?\n/)
}

/** Explicit declarations carried by one issue: labels plus line-start body markers. */
export function collectIssueDeclarations(issue) {
  const declarations = { businessChanges: [], technicalAdjustments: [], resources: [], files: [] }
  const labels = Array.isArray(issue?.labels) ? issue.labels : []
  if (labels.includes(LABEL_BUSINESS_CHANGE)) declarations.businessChanges.push('工单标签声明业务变更')
  if (labels.includes(LABEL_MAJOR_TECHNICAL)) declarations.technicalAdjustments.push({ summary: '工单标签声明重大技术调整', major: true })
  else if (labels.includes(LABEL_TECHNICAL)) declarations.technicalAdjustments.push({ summary: '工单标签声明技术调整', major: false })
  for (const label of labels) {
    if (typeof label === 'string' && label.startsWith(LABEL_RESOURCE_PREFIX)) {
      pushUnique(declarations.resources, [label.slice(LABEL_RESOURCE_PREFIX.length).trim()].filter(Boolean))
    }
  }
  let fence = null
  for (const line of bodyLines(issue)) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = null
      continue
    }
    if (fence) continue
    let match = BUSINESS_RE.exec(line)
    if (match) { pushUnique(declarations.businessChanges, [match[1].trim()].filter(Boolean)); continue }
    match = TECHNICAL_RE.exec(line)
    if (match) { declarations.technicalAdjustments.push({ summary: match[1].trim(), major: /重大|major/i.test(line) }); continue }
    match = RESOURCE_RE.exec(line)
    if (match) { pushUnique(declarations.resources, splitList(match[1])); continue }
    match = FILES_RE.exec(line)
    if (match) pushUnique(declarations.files, splitList(match[1]))
  }
  return declarations
}


/**
 * Content version of one analysed issue: any external change to the title, labels,
 * declarations or dependencies produces a new version, so a confirmation or plan ID
 * bound to the old content can never be silently reused.
 */
export function itemContentHash(issue) {
  const declarations = collectIssueDeclarations(issue)
  const blockedBy = (issue?.blockedBy ?? []).map(item => item?.key ?? '#' + (item?.number ?? '?')).sort()
  const payload = JSON.stringify([
    issue?.title ?? null,
    issue?.state ?? null,
    (issue?.labels ?? []).slice().sort(),
    declarations.businessChanges,
    declarations.technicalAdjustments,
    declarations.resources.slice().sort(),
    declarations.files.slice().sort(),
    blockedBy,
  ])
  return createHash('sha256').update(payload).digest('hex').slice(0, 8)
}

/** Exact ID of one business change, bound to the issue content version at analysis time. */
export function businessChangeId(issueKey, ordinal, contentHash) {
  return `bc:${issueKey}:${ordinal}:${contentHash}`
}

function clausesOf(text) {
  return String(text ?? '').split(CLAUSE_SPLIT_RE).map(item => item.trim()).filter(Boolean)
}

/**
 * A #19 intake record no longer authorizes a start when it is revoked: the issue is
 * closed, the record (or its scope) is explicitly cancelled, or the item has been
 * withdrawn from its root plan's selected scope (only-mode without it, or excluded).
 */
function intakeRevoked(record, intakes) {
  if (!record) return true
  if (record.issueState === 'CLOSED') return true
  if (record.scope?.state === 'cancelled' || record.scope?.cancelled === true || record.cancelled === true) return true
  if (record.parentKey) {
    const root = intakes.find(item => item.spaceId === record.spaceId && item.repoKey + '#' + item.number === record.parentKey)
    const scope = root?.plan?.scope
    const key = record.repoKey + '#' + record.number
    const planItem = root?.plan?.items?.find(item => item.key === key)
    if (planItem) return planItem.cancelled === true || planItem.included === false
    if (scope?.mode === 'only' && Array.isArray(scope.selected) && !scope.selected.includes(key)) return true
    if (Array.isArray(scope?.excluded) && scope.excluded.includes(key)) return true
  }
  return false
}

/**
 * Bounded parse of the CURRENT native user turn. Only one interpretable, affirmative,
 * non-conditional instruction counts per intent:
 * - item authorization: an explicit planning directive naming the references, or a direct
 *   takeover command (#19); mere discussion mentions never authorize;
 * - confirmations: an affirmative confirm/approve clause carrying the exact content-bound ID;
 * - handoff: an affirmative clause whose verb is 交接/协商/通知负责人;
 * - start: the existing immediate-start rule.
 * Negated, conditional or discussion text changes nothing.
 */
export function analyzePlanInstruction(text) {
  const raw = String(text ?? '')
  const clauses = clausesOf(raw)
  const directive = DIRECTIVE_RE.test(raw)
  const takeover = analyzeUserInstruction(raw)
  const references = directive ? extractReferences(raw) : (takeover.kind === 'takeover' ? takeover.references : [])
  // Whole-sentence semantics first: questions, reported speech, conditionals and negations
  // disable confirmations and handoff for the whole turn, no matter how clauses split.
  const ambientBlocked = AMBIENT_RE.test(raw) || NEGATION_AMBIENT_RE.test(raw)
  const confirmedBusinessChangeIds = []
  if (!ambientBlocked) {
    for (const clause of clauses) {
      const match = CONFIRM_CMD_RE.exec(clause)
      if (!match) continue
      const tokens = match[1].split(/[\s,，、;；]+/).map(token => token.trim()).filter(Boolean)
      if (tokens.length === 0 || !tokens.every(token => BC_ID_RE.test(token))) continue
      for (const id of tokens) if (!confirmedBusinessChangeIds.includes(id)) confirmedBusinessChangeIds.push(id)
    }
  }
  const handoffRequested = !ambientBlocked && clauses.some(clause => HANDOFF_CMD_RE.test(clause))
  return {
    references,
    startRequested: hasImmediateStartIntent(raw),
    confirmedBusinessChangeIds,
    handoffRequested,
  }
}

function handoffConsultId(planId, repoKey) {
  return `plan:${planId}:${repoKey}`
}

function planIdOf(space, keys) {
  const hash = createHash('sha256').update(space.id + '\n' + [...keys].sort().join('\n')).digest('hex').slice(0, 16)
  return `plan-${hash}`
}

function cycleSearch(edges, nodes) {
  const next = new Map(nodes.map(key => [key, []]))
  for (const edge of edges) next.get(edge.from)?.push(edge.to)
  const color = new Map() // 0 unseen, 1 visiting, 2 done
  const stack = []
  const cycles = []
  const visit = key => {
    color.set(key, 1)
    stack.push(key)
    for (const target of next.get(key) ?? []) {
      if (color.get(target) === 1) {
        const at = stack.indexOf(target)
        cycles.push([...stack.slice(at), target])
      } else if ((color.get(target) ?? 0) === 0) {
        visit(target)
      }
    }
    stack.pop()
    color.set(key, 2)
  }
  for (const key of nodes) if ((color.get(key) ?? 0) === 0) visit(key)
  return cycles
}

function topologicalOrder(edges, nodes) {
  const indegree = new Map(nodes.map(key => [key, 0]))
  const next = new Map(nodes.map(key => [key, []]))
  for (const edge of edges) {
    if (!indegree.has(edge.from) || !indegree.has(edge.to)) continue
    indegree.set(edge.to, indegree.get(edge.to) + 1)
    next.get(edge.from).push(edge.to)
  }
  const ready = nodes.filter(key => indegree.get(key) === 0).sort()
  const order = []
  while (ready.length > 0) {
    const key = ready.shift()
    order.push(key)
    for (const target of next.get(key).sort()) {
      indegree.set(target, indegree.get(target) - 1)
      if (indegree.get(target) === 0) { ready.push(target); ready.sort() }
    }
  }
  // A cycle leaves members unordered: append them deterministically and keep the cycle visible.
  for (const key of nodes) if (!order.includes(key)) order.push(key)
  return order
}

function unionFind(keys) {
  const parent = new Map(keys.map(key => [key, key]))
  const find = key => {
    let root = key
    while (parent.get(root) !== root) root = parent.get(root)
    while (parent.get(key) !== root) { const next = parent.get(key); parent.set(key, root); key = next }
    return root
  }
  const union = (a, b) => {
    const rootA = find(a)
    const rootB = find(b)
    if (rootA === rootB) return
    if (rootA < rootB) parent.set(rootB, rootA)
    else parent.set(rootA, rootB)
  }
  return { find, union }
}

function ownerOfRepo(repo) {
  return repo?.owner ? { id: repo.owner.id, displayName: repo.owner.displayName ?? repo.repoName ?? repo.owner.id } : null
}

function repoMapOf(space) {
  const map = new Map()
  for (const repo of allSpaceRepos(space)) map.set(repositoryKey(repo), repo)
  return map
}

// Reuse #157's negation gate so a plain reference denied as collaboration is not inferred.
// This is only the read-only evidence classifier; it never evaluates release conditions.
const NEGATED_REFERENCE_RE = /无需|无须|不必|不用|不需(?:要)?|不要求|没有要求|未要求|并非必须|不必须|不再(?:需要|等待|依赖)|不等待|不等|不合入|不合并|不阻塞|不依赖|无阻塞|无依赖|无前置|不构成(?:阻塞|依赖|前置)?|不作为(?:阻塞|依赖|前置)|非阻塞|不额外阻塞|不会阻塞|不需合入/
const NATIVE_BLOCK_BASIS = 'GitHub 原生 blockedBy（原单未明示其他交付条件）'

function evidenceText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function explicitEvidence(issueKey, dependencyKey, condition, origin, nativeBlockedBy) {
  const evidence = {
    issueKey,
    dependencyKey,
    kind: condition.kind ?? 'completion',
    source: 'explicit',
    origin,
    blocking: true,
    nativeBlockedBy,
    basis: evidenceText(condition.basis) || (origin === 'native-block' ? NATIVE_BLOCK_BASIS : '原单既有结构化条件'),
  }
  for (const field of ['branch', 'version', 'operator', 'interfaceName', 'error', 'reason', 'inferred']) {
    if (condition[field] !== undefined) evidence[field] = condition[field]
  }
  return evidence
}

function requirementEvidence(issueKey, requirement, nativeSet) {
  const dependencyKey = requirement.dependencyKey ?? null
  const nativeBlockedBy = Boolean(dependencyKey && nativeSet.has(dependencyKey))
  const invalid = Boolean(requirement.error)
  const evidence = {
    issueKey,
    dependencyKey,
    kind: 'requirement',
    source: 'explicit',
    origin: 'hive-requires',
    blocking: !invalid && nativeBlockedBy,
    nativeBlockedBy,
    status: invalid ? 'invalid' : nativeBlockedBy ? 'declared' : 'non-native',
    basis: 'Hive-Requires',
    name: requirement.name ?? null,
    version: requirement.version ?? null,
    export: requirement.export ?? null,
  }
  if (invalid) evidence.error = requirement.error
  return evidence
}

/** Separate original/native conditions from non-blocking plain-reference clues; never adds edges. */
function collectDependencyEvidence({ item, ref, issue }) {
  const explicit = []
  const inferred = []
  const nativeKeys = (issue.blockedBy ?? []).map(dep => dep?.key).filter(Boolean)
  const nativeSet = new Set(nativeKeys)
  const body = String(issue.body || issue.bodyExcerpt || '')
  const declared = Array.isArray(issue.dependencyConditions) ? issue.dependencyConditions : null
  const conditions = declared ?? parseDependencyConditions(body, { baseRef: ref, dependencies: nativeKeys })
  const requirementKeys = new Set()
  for (const requirement of issue.artifactRequirements ?? []) {
    const evidence = requirementEvidence(item.key, requirement, nativeSet)
    explicit.push(evidence)
    if (evidence.dependencyKey) requirementKeys.add(evidence.dependencyKey)
  }
  const conditionKeys = new Set()
  for (const condition of conditions) {
    if (!condition?.dependencyKey) continue
    conditionKeys.add(condition.dependencyKey)
    explicit.push(explicitEvidence(item.key, condition.dependencyKey, condition, declared ? 'structured-condition' : 'original-text', nativeSet.has(condition.dependencyKey)))
  }
  for (const dependencyKey of nativeKeys) {
    if (conditionKeys.has(dependencyKey) || requirementKeys.has(dependencyKey)) continue
    explicit.push(explicitEvidence(item.key, dependencyKey, { kind: 'completion' }, 'native-block', true))
  }

  // Only plain prose references become clues. Native/task-list relations and anything already
  // declared by the original issue stay untouched; inference is never used for blocking.
  const explicitDependencyKeys = new Set(explicit.map(entry => entry.dependencyKey))
  const seenInBody = new Set()
  const inferredKeys = new Set()
  const addInferred = (dependencyKey, basis) => {
    if (!dependencyKey || dependencyKey === item.key || explicitDependencyKeys.has(dependencyKey) || inferredKeys.has(dependencyKey)) return
    inferredKeys.add(dependencyKey)
    inferred.push({
      issueKey: item.key,
      dependencyKey,
      kind: 'reference',
      source: 'inferred',
      origin: 'plain-reference',
      blocking: false,
      basis,
    })
  }
  let fence = null
  for (const rawLine of body.split(/\r?\n/)) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rawLine)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = null
      continue
    }
    if (fence) continue
    for (const rawClause of rawLine.split(/[。！？!?，,；;]+/)) {
      const clause = rawClause.trim()
      if (!clause) continue
      const plainRefs = extractRelatedIssueReferences(clause, ref).plain
      for (const dependency of plainRefs) seenInBody.add(dependency.key)
      if (NEGATED_REFERENCE_RE.test(clause)) continue
      const basis = clause.length > 300 ? clause.slice(0, 299) + '…' : clause
      for (const dependency of plainRefs) addInferred(dependency.key, basis)
    }
  }
  for (const dependency of issue.related?.plain ?? []) {
    if (!dependency?.key || seenInBody.has(dependency.key)) continue
    addInferred(dependency.key, '原单正文普通引用（正文片段未提供原文）')
  }
  return { explicit, inferred }
}

/**
 * Build one iteration plan from an already-collected batch.
 * entries: [{ ref, repo, issue }] where issue is the normalised read result.
 * Pure: no session, no consultation and no dispatch happens here.
 */
export function analyzeIteration({
  space,
  entries,
  userReferenceKeys = [],
  intakes = [],
  currentSessionId = null,
  confirmedBusinessChangeIds = [],
  startRequested = false,
  now = () => new Date().toISOString(),
}) {
  if (!space) throw new CoordinateError('SPACE_NOT_FOUND', '空间不存在。')
  if (!Array.isArray(entries) || entries.length === 0) throw new CoordinateError('INVALID_BATCH', '迭代计划至少需要一张工单。')
  const repoMap = repoMapOf(space)
  const items = []
  const seen = new Set()
  for (const entry of entries) {
    const ref = entry.ref
    if (!ref?.key || seen.has(ref.key)) continue
    seen.add(ref.key)
    const repo = entry.repo ?? repoMap.get(ref.repoKey) ?? null
    const issue = entry.issue ?? null
    const base = {
      key: ref.key, repoKey: ref.repoKey, number: ref.number,
      title: issue?.title ?? null, state: issue?.state ?? null,
      ownerId: repo?.owner?.id ?? null,
      role: 'issue', included: false, missing: [],
      ownership: null,
      declarations: issue ? collectIssueDeclarations(issue) : { businessChanges: [], technicalAdjustments: [], resources: [], files: [] },
      dependencies: [], externalDependencies: [],
    }
    if (!repo) {
      items.push({ ...base, role: 'gap', missing: ['目标仓库未绑定到当前空间，无法核对负责人与工单'] })
      continue
    }
    if (!issue) {
      const reason = entry.readError ? `只读读取工单失败：${entry.readError}` : '工单内容不可用'
      items.push({ ...base, role: 'gap', missing: [reason] })
      continue
    }
    if (issue.state === 'CLOSED') {
      items.push({ ...base, role: 'evidence', missing: ['已关闭，仅作证据，不纳入本轮'] })
      continue
    }
    // Only intake evidence belonging to THIS space and THIS coordination session, with a
    // start intent that is still in force (not a closed/revoked record), may authorize.
    const intake = intakes.find(record => record.repoKey === ref.repoKey && record.number === ref.number && record.spaceId === space.id)
    // Read-only ownership projection: the persisted parent decides the owner, never batch order.
    base.ownership = intake
      ? {
          ticketKey: ref.key,
          ownerKey: intake.parentKey ?? ref.key,
          parentKey: intake.parentKey ?? null,
          kind: intake.parentKey ? 'iteration-child' : 'standalone',
          spaceId: intake.spaceId,
        }
      : null
    const revoked = Boolean(intake && intakeRevoked(intake, intakes))
    const registeredStart = !revoked && intake?.startIntent?.requested === true
      && (intake.mainSessionId ?? intake.startIntent.sessionId) === currentSessionId
    const authorization = {
      inUserInstruction: !revoked && userReferenceKeys.includes(ref.key),
      registeredIntake: registeredStart,
      registeredStart,
      authorized: false, // filled after the batch is known
    }
    items.push({ ...base, included: true, authorization, contentHash: itemContentHash(issue) })
  }

  const itemByKey = new Map(items.map(item => [item.key, item]))
  const included = items.filter(item => item.included)
  const batchKeys = included.map(item => item.key)
  // Authorization evidence decides what the plan may claim. An item is authorized only when
  // the current user message itself names it, or a #19 intake already registered it; a model
  // can discuss anything but cannot start, confirm or dispatch without that evidence.
  for (const item of included) item.authorization.authorized = item.authorization.inUserInstruction || item.authorization.registeredIntake
  const unauthorizedKeys = included.filter(item => !item.authorization.authorized).map(item => item.key)
  const allAuthorized = included.length > 0 && unauthorizedKeys.length === 0
  const userNamedCount = included.filter(item => item.authorization.inUserInstruction).length
  const registeredCount = included.filter(item => item.authorization.registeredIntake).length
  const authorizationMode = !allAuthorized
    ? 'none'
    : userNamedCount === included.length
      ? 'user-direct-instruction'
      : registeredCount === included.length
        ? 'registered-intake'
        : 'mixed'
  // Q77: an execution ticket has one owning main. A legacy second plan that still lists it
  // is a manager-verifiable conflict, independent of the intakes array read order.
  const ownershipConflicts = []
  for (const item of included) {
    const intake = intakes.find(record => record.repoKey === item.repoKey && record.number === item.number && record.spaceId === space.id)
    if (!intake?.parentKey) continue
    const recordKey = record => `${record.repoKey}#${record.number}`
    const conflictingPlanKeys = [...new Set(intakes
      .filter(record => record.spaceId === space.id
        && recordKey(record) !== intake.parentKey
        && record !== intake
        && Array.isArray(record.plan?.items)
        && record.plan.items.some(other => other?.key === item.key && other.included === true && other.cancelled !== true))
      .map(recordKey))].sort()
    if (conflictingPlanKeys.length === 0) continue
    const conflict = {
      code: 'OWNERSHIP_CONFLICT',
      kind: 'shared-plan',
      key: item.key,
      declaredOwnerKey: intake.parentKey,
      conflictingPlanKeys,
      requiresManagerVerification: true,
      reason: `工单 ${item.key} 已归属主单 ${intake.parentKey}，但计划 ${conflictingPlanKeys.join('、')} 仍宣称纳入；不得重派或复制权限，需管理者核实。`,
    }
    ownershipConflicts.push(conflict)
    item.ownershipConflict = conflict
    item.authorization.authorized = false
    item.authorization.ownershipBlocked = true
  }
  const participantMap = new Map()
  for (const item of included) {
    const repo = repoMap.get(item.repoKey)
    if (!participantMap.has(item.repoKey)) {
      participantMap.set(item.repoKey, {
        repoKey: item.repoKey,
        displayName: displayRepository(repo),
        workspaceId: repo.workspaceId,
        workspacePath: repo.workspacePath,
        owner: ownerOfRepo(repo),
        issueKeys: [],
        wake: 'once',
      })
    }
    participantMap.get(item.repoKey).issueKeys.push(item.key)
  }
  for (const participant of participantMap.values()) participant.issueKeys.sort()

  const spaceRepoKeys = new Set(repoMap.keys())
  const dependencyEdges = []
  const entriesByKey = new Map(entries.filter(entry => entry.ref?.key).map(entry => [entry.ref.key, entry]))
  const dependencyEvidence = { explicit: [], inferred: [] }
  for (const item of included) {
    const entry = entriesByKey.get(item.key)
    const issue = entry?.issue
    for (const dependency of issue?.blockedBy ?? []) {
      if (!dependency?.key) {
        item.missing.push(`前置节点 #${dependency?.number ?? '?'} 缺少完整仓库身份，需核实`)
        continue
      }
      item.dependencies.push(dependency.key)
      if (itemByKey.get(dependency.key)?.included) dependencyEdges.push({ from: dependency.key, to: item.key, kind: 'blocked-by' })
      else item.externalDependencies.push({ dependsOn: dependency.key, inSpace: spaceRepoKeys.has(dependency.repoKey), title: dependency.title ?? null })
    }
    if (issue?.blockedByTruncated || (issue?.blockedByTotal ?? 0) > (issue?.blockedBy?.length ?? 0)) {
      item.missing.push(`前置工单列表不完整（只返回 ${issue?.blockedBy?.length ?? 0}/${issue?.blockedByTotal ?? '?'}），其余不可见，需核实`)
    }
    if (issue) {
      const evidence = collectDependencyEvidence({ item, ref: entry.ref, issue })
      dependencyEvidence.explicit.push(...evidence.explicit)
      dependencyEvidence.inferred.push(...evidence.inferred)
    }
  }
  const cycles = cycleSearch(dependencyEdges, batchKeys)

  // Resource conflicts: one checkout per workspace, declared shared resources and overlapping files.
  const conflicts = []
  const workspaceHolders = new Map()
  const resourceHolders = new Map()
  const fileHolders = new Map()
  for (const item of included) {
    const workspaceId = participantMap.get(item.repoKey)?.workspaceId
    if (!workspaceHolders.has(workspaceId)) workspaceHolders.set(workspaceId, [])
    workspaceHolders.get(workspaceId).push(item.key)
    for (const resource of item.declarations.resources) {
      if (!resourceHolders.has(resource)) resourceHolders.set(resource, [])
      resourceHolders.get(resource).push(item.key)
    }
    for (const file of item.declarations.files) {
      if (!fileHolders.has(file)) fileHolders.set(file, [])
      fileHolders.get(file).push(item.key)
    }
  }
  const ownerIdsOf = keys => [...new Set(keys.map(key => itemByKey.get(key)?.ownerId).filter(Boolean))].sort()
  for (const [workspaceId, holders] of [...workspaceHolders.entries()].sort(([a], [b]) => String(a).localeCompare(String(b)))) {
    if (!workspaceId || holders.length < 2) continue
    conflicts.push({ id: `rc-${conflicts.length + 1}`, kind: 'workspace', resource: workspaceId, holders: [...holders].sort(), ownerIds: ownerIdsOf(holders), resolution: 'serialize' })
  }
  for (const [resource, holders] of [...resourceHolders.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (holders.length < 2) continue
    conflicts.push({ id: `rc-${conflicts.length + 1}`, kind: 'shared-resource', resource, holders: [...holders].sort(), ownerIds: ownerIdsOf(holders), resolution: 'joint-verification' })
  }
  for (const [file, holders] of [...fileHolders.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (holders.length < 2) continue
    conflicts.push({ id: `rc-${conflicts.length + 1}`, kind: 'file-overlap', resource: file, holders: [...holders].sort(), ownerIds: ownerIdsOf(holders), resolution: 'joint-verification' })
  }

  const uf = unionFind(batchKeys)
  const reasonsByKey = new Map(batchKeys.map(key => [key, []]))
  for (const conflict of conflicts) {
    const [first, ...rest] = conflict.holders
    for (const key of rest) uf.union(first, key)
    const reason = conflict.kind === 'workspace'
      ? `共享工作区/检出 workspace:${conflict.resource}，需串行并联合验证`
      : conflict.kind === 'shared-resource'
        ? `互斥资源 ${conflict.resource}`
        : `同一文件 ${conflict.resource}`
    for (const key of conflict.holders) reasonsByKey.get(key).push(reason)
  }
  const groups = new Map()
  for (const key of batchKeys) {
    const root = uf.find(key)
    if (!groups.has(root)) groups.set(root, { issueKeys: [], reasons: [] })
    const group = groups.get(root)
    group.issueKeys.push(key)
    pushUnique(group.reasons, reasonsByKey.get(key))
  }
  const jointVerification = [...groups.values()]
    .filter(group => group.issueKeys.length > 1)
    .map((group, index) => ({
      id: `jv-${index + 1}`,
      issueKeys: group.issueKeys.sort(),
      ownerIds: ownerIdsOf(group.issueKeys),
      reasons: group.reasons,
      resolution: 'joint',
    }))

  // Business changes always require the exact ID confirmed by the user in the current turn;
  // confirmations on items the user never authorized stay pending.
  const businessChanges = []
  for (const item of included) {
    item.declarations.businessChanges.forEach((summary, index) => {
      // The ID embeds the content version: if the underlying declaration text changes
      // externally, the previously confirmed ID simply no longer exists.
      const id = businessChangeId(item.key, index + 1, item.contentHash)
      const approved = allAuthorized && confirmedBusinessChangeIds.includes(id)
      businessChanges.push({ id, issueKey: item.key, repoKey: item.repoKey, summary, contentHash: item.contentHash, approved, requiresUserConfirmation: !approved })
    })
  }

  const participants = [...participantMap.values()].sort((a, b) => a.repoKey.localeCompare(b.repoKey))

  const adjustments = []
  for (const item of included) {
    item.declarations.technicalAdjustments.forEach((adjustment, index) => {
      adjustments.push({ id: `ta:${item.key}:${index + 1}`, issueKey: item.key, repoKey: item.repoKey, summary: adjustment.summary, major: adjustment.major })
    })
  }
  for (const adjustment of adjustments) {
    adjustment.withinAuthorization = true
    adjustment.notify = adjustment.major
  }
  const notifications = adjustments.filter(adjustment => adjustment.notify).map(adjustment => ({
    id: `nt:${adjustment.id}`,
    kind: adjustment.major ? 'major-technical' : 'technical',
    issueKey: adjustment.issueKey,
    repoKey: adjustment.repoKey,
    summary: adjustment.summary,
    pending: true,
    canProceed: true,
  }))

  const unapprovedBusinessChanges = businessChanges.filter(change => !change.approved)
  // Start intent is honored only with evidence: either the current user turn demands an
  // immediate start, or every included issue already carries a registered start intent
  // for this main session. Without item authorization the whole plan stays read-only.
  const effectiveStartRequested = allAuthorized && ownershipConflicts.length === 0 && startRequested
  const blockedBy = []
  if (!allAuthorized) blockedBy.push(...unauthorizedKeys.map(key => `unauthorized:${key}`))
  if (ownershipConflicts.length > 0) blockedBy.push(...ownershipConflicts.map(conflict => `ownership-conflict:${conflict.key}`))
  if (cycles.length > 0) blockedBy.push(...cycles.map(cycle => `cycle:${cycle.join('->')}`))
  blockedBy.push(...unapprovedBusinessChanges.map(change => change.id))
  const dispatchState = !allAuthorized
    ? 'read-only-discussion'
    : ownershipConflicts.length > 0
      ? 'blocked-ownership-conflict'
      : cycles.length > 0
        ? 'blocked-dependency-cycle'
        : unapprovedBusinessChanges.length > 0
          ? 'blocked-user-confirmation'
          : effectiveStartRequested ? 'ready-for-dispatch' : 'waiting-for-start'

  // Plan identity = batch + content versions: same batch with unchanged content dedups
  // to the same plan, while any substantive external change produces a genuinely new
  // plan and thus a new re-negotiation round.
  const planId = planIdOf(space, batchKeys) + '-' + createHash('sha256')
    .update(included.map(item => item.contentHash).sort().join('\n'))
    .digest('hex').slice(0, 8)
  const executionOrder = topologicalOrder(dependencyEdges, batchKeys)
  const handoffEnvelopes = participants.map(participant => ({
    requestId: `hive:plan:${planId}:${participant.workspaceId}`,
    consultId: handoffConsultId(planId, participant.repoKey),
    ownerId: participant.owner?.id ?? null,
    repoKey: participant.repoKey,
    issueKeys: participant.issueKeys,
    mode: 'one-batch-per-repository',
    asks: [...new Set(participant.issueKeys.flatMap(key => {
      const item = itemByKey.get(key)
      const asks = []
      if (item.externalDependencies.length > 0) asks.push(`外部前置：${item.externalDependencies.map(dep => dep.dependsOn).join(', ')}`)
      for (const conflict of conflicts.filter(entry => entry.holders.includes(key) && entry.holders.some(other => other !== key))) asks.push(`冲突 ${conflict.resource}（${conflict.id}）`)
      for (const change of businessChanges.filter(entry => entry.issueKey === key)) asks.push(`业务变更 ${change.id}：${change.summary}`)
      return asks
    }))],
    expectedReceipt: { repoKey: participant.repoKey, ownerId: participant.owner?.id ?? null, issueKeys: participant.issueKeys },
  }))

  return {
    version: 1,
    planId,
    generatedAt: now(),
    spaceId: space.id,
    spaceName: space.name,
    batch: { issueCount: included.length, repoCount: participants.length, keys: batchKeys.sort() },
    participants,
    wakePlan: {
      policy: 'one-batch-per-involved-repository',
      repositories: participants.map(p => p.repoKey),
      plannedWakes: participants.length,
      wakesPerIssue: 0,
      executedWakes: 0,
      sessionsCreated: 0,
    },
    items,
    dependencies: { edges: dependencyEdges, cycles },
    dependencyEvidence,
    resourceConflicts: conflicts,
    ownershipConflicts,
    jointVerification,
    businessChanges,
    technicalAdjustments: adjustments,
    notifications,
    authorization: {
      mode: authorizationMode,
      currentTurnUserText: authorizationMode !== 'none',
      evidence: included.map(item => ({
        issueKey: item.key,
        inUserInstruction: item.authorization.inUserInstruction,
        registeredIntake: item.authorization.registeredIntake,
        registeredStart: item.authorization.registeredStart,
      })),
    },
    dispatch: {
      state: dispatchState,
      started: effectiveStartRequested,
      dispatched: false,
      requiresUserConfirmation: unapprovedBusinessChanges.length > 0,
      blockedBy,
      executionOrder,
    },
    handoff: {
      to: 'space-manager',
      planId,
      ownerEnvelopes: handoffEnvelopes,
      deliveries: [],
      requiresUserConfirmation: unapprovedBusinessChanges.length > 0,
      pendingNotifications: notifications.map(notification => notification.id),
      summary: `${participants.length} 个仓库 / ${included.length} 张工单：${dispatchState}`,
    },
  }
}


/**
 * Verify an owner receipt against the REAL consult ledger (#31 machinery), not just
 * the plan object. Production behavior is fail-closed but non-throwing: only a receipt
 * backed by a registered consult of this plan AND an actually routed reply counts as
 * handed-off (status 'verified'). Anything else — undelivered, another repository,
 * another owner, an arbitrary object — stays 'pending-verification' and is never
 * treated as accepted.
 */
export function validateOwnerReceipt(plan, receipt = {}, { consultStatus = null, mainSessionId = null } = {}) {
  const pending = reason => ({ accepted: false, status: 'pending-verification', reason, receipt: null })
  const participant = plan.participants.find(item => item.repoKey === receipt?.repoKey)
  if (!participant) return pending(`回执来自本轮未参与的仓库：${receipt?.repoKey ?? '(未指定或非对象)'}`)
  if (receipt.ownerId && receipt.ownerId !== participant.owner?.id) {
    return pending(`回执声称的负责人 ${receipt.ownerId} 不是 ${participant.repoKey} 的负责人 ${participant.owner?.id ?? '(未登记)'}`)
  }
  const issueKeys = Array.isArray(receipt.issueKeys) ? receipt.issueKeys : receipt.issueKey ? [receipt.issueKey] : []
  if (issueKeys.length === 0) return pending('回执必须列出至少一张工单。')
  for (const key of issueKeys) {
    if (!participant.issueKeys.includes(key)) return pending(`工单 ${key} 不属于 ${participant.repoKey} 的本轮批量交接。`)
  }
  // The consult ledger is MANDATORY authority: without registered consult records and the
  // actually routed reply, a receipt is always pending — a model-supplied summary or
  // timestamp can never substitute for the host-side evidence.
  if (!consultStatus || typeof consultStatus !== 'object') {
    return pending('缺少已登记的咨询台账，回执只能待核实。')
  }
  if (typeof mainSessionId !== 'string' || !mainSessionId.trim()) return pending('缺少协调主会话身份，回执只能待核实。')
  {
    const consultId = handoffConsultId(plan.planId, participant.repoKey)
    if (receipt.consultId && receipt.consultId !== consultId) {
      return pending(`回执 ${receipt.consultId} 不属于计划 ${plan.planId} 在 ${participant.repoKey} 的交接。`)
    }
    const consult = consultStatus.consults?.[consultId]
    if (!consult) return pending(`本计划没有向 ${participant.repoKey} 交付过交接 ${consultId}。`)
    if (consult.ownerId !== participant.owner?.id) return pending('交接记录的负责人与计划负责人不一致。')
    if (receipt.ownerSessionId && consult.ownerSessionId !== receipt.ownerSessionId) {
      return pending(`回执声称的负责人会话 ${receipt.ownerSessionId} 与交付的负责人会话 ${consult.ownerSessionId} 不一致。`)
    }
    if (consult.delivered !== true) return pending(`交接 ${consultId} 尚未送达负责人。`)
    const reply = consultStatus.replies?.[`reply:${consultId}`]
    if (!reply || reply.routed !== true) return pending(`交接 ${consultId} 还没有已回投的负责人答复。`)
    if (!consult.ownerSessionId || reply.fromSessionId !== consult.ownerSessionId) {
      return pending(`答复不是从交付的负责人会话 ${consult.ownerSessionId} 发出的。`)
    }
    if (reply.toSessionId !== mainSessionId) {
      return pending(`答复回投到了 ${reply.toSessionId}，不是当前协调主会话 ${mainSessionId}。`)
    }
  }
  return {
    accepted: true,
    status: 'verified',
    receipt: {
      repoKey: participant.repoKey,
      ownerId: participant.owner?.id ?? null,
      issueKeys: [...new Set(issueKeys)].sort(),
      requestId: receipt.requestId ?? null,
      summary: typeof receipt.summary === 'string' ? receipt.summary : '',
      acceptedAt: receipt.acceptedAt ?? new Date().toISOString(),
    },
  }
}

/**
 * Deliver one handoff consultation per participating repository through the existing
 * #31 owner-consult machinery. Each repository is woken at most once per plan: the
 * consultId is derived from the plan id, so a repeated plan reuses the effective
 * handoff (native idempotent dedup) instead of waking anyone again.
 */
export async function deliverPlanHandoff({ plan, consult, fromSessionId, requesterLabel = '空间总管' }) {
  if (!consult) throw new CoordinateError('CONSULT_UNAVAILABLE', '缺少负责人咨询通道，无法交接。')
  const deliveries = []
  for (const envelope of plan.handoff.ownerEnvelopes) {
    const participant = plan.participants.find(item => item.repoKey === envelope.repoKey)
    const question = [
      `[HIVE-PLAN-HANDOFF] 计划 ${plan.planId} · 空间「${plan.spaceName}」`,
      `本仓纳入工单的批量计划（不逐单唤醒）：${envelope.issueKeys.join(', ')}`,
      envelope.asks.length > 0 ? `需要核对：${envelope.asks.join('；')}` : '无需额外核对项。',
      '请横向协商后由空间总管汇总；此咨询不占正式工单名额。',
    ].join('\n')
    const result = await consult.submitConsultation({
      spaceId: plan.spaceId,
      repository: envelope.repoKey,
      question,
      consultId: envelope.consultId,
      ticket: plan.batch.keys.join(' '),
      fromSessionId,
      fromLabel: requesterLabel,
      coordinator: true,
    })
    deliveries.push({ repoKey: envelope.repoKey, consultId: envelope.consultId, ...result })
  }
  plan.handoff.deliveries = deliveries
  return deliveries
}


export function renderCoordinatePlan(plan) {
  const lines = [`迭代协调计划 ${plan.planId} · 空间「${plan.spaceName}」（${plan.spaceId}）`]
  lines.push(`批量：${plan.batch.issueCount} 张工单 / ${plan.batch.repoCount} 个参与仓库；交接按仓库打包，不逐单唤醒。`)
  const modeLabel = {
    'user-direct-instruction': '当前用户直接指令',
    'registered-intake': '已登记接管授权',
    mixed: '直接指令与登记授权混合',
    none: '无用户授权证据',
  }[plan.authorization?.mode] ?? plan.authorization?.mode
  lines.push(`授权依据：${modeLabel ?? '未知'}${plan.authorization?.mode === 'none' ? '；本计划为只读讨论，不显示开工/确认、不作为授权、不派单' : ''}`)
  for (const participant of plan.participants) {
    lines.push(`  · ${participant.displayName}（${participant.repoKey}）· 负责人 ${participant.owner?.displayName ?? '未知'}（${participant.owner?.id ?? '未登记'}）· 工单 ${participant.issueKeys.join(', ')} · 唤醒 1 次`)
  }
  const gaps = plan.items.filter(item => item.role === 'gap' || item.role === 'evidence')
  for (const gap of gaps) lines.push(`  · ${gap.role === 'evidence' ? '证据' : '缺口'} ${gap.key}：${gap.missing.join('；')}`)
  if (plan.dependencies.edges.length > 0) lines.push('依赖：' + plan.dependencies.edges.map(edge => `${edge.from} → ${edge.to}`).join('；'))
  if (plan.dependencies.cycles.length > 0) lines.push('依赖环：' + plan.dependencies.cycles.map(cycle => cycle.join(' → ')).join('；'))
  const explicitOrigin = {
    'original-text': '原文',
    'structured-condition': '原文（既有结构化声明）',
    'native-block': 'GitHub 原生阻塞',
    'hive-requires': '原文（Hive-Requires 结构化要求）',
  }
  for (const evidence of plan.dependencyEvidence?.explicit ?? []) {
    const status = evidence.status === 'invalid' ? '格式无效' : evidence.status === 'non-native' ? '非原生关系，不建依赖边' : ''
    const artifact = evidence.kind === 'requirement' ? [
      `产物 ${evidence.name ?? '（名称未解析）'}`,
      `版本 ${evidence.version ?? '（版本未解析）'}`,
      evidence.export ? `导出 ${evidence.export}` : '导出（未声明）',
    ] : []
    const detail = [
      ...artifact,
      evidence.branch ? `分支 ${evidence.branch}` : '',
      evidence.kind !== 'requirement' && evidence.version ? `版本 ${evidence.operator ?? ''} ${evidence.version}`.trim() : '',
      evidence.interfaceName ? `接口 ${evidence.interfaceName}` : '',
      evidence.error ? `${evidence.status === 'invalid' ? '格式无效' : '未核实'}：${evidence.error}` : '',
      evidence.reason ? `说明：${evidence.reason}` : '',
    ].filter(Boolean).join('；')
    lines.push(`明示条件${status ? `（${status}）` : ''}：${evidence.issueKey} ← ${evidence.dependencyKey ?? '(未指明前置)'} · ${evidence.kind} · ${explicitOrigin[evidence.origin] ?? evidence.origin} · 依据「${evidence.basis}」${detail ? ' · ' + detail : ''}`)
  }
  for (const evidence of plan.dependencyEvidence?.inferred ?? []) {
    lines.push(`推断依赖（不阻塞）：${evidence.issueKey} ⇢ ${evidence.dependencyKey} · 正文普通引用 · 依据「${evidence.basis}」`)
  }
  for (const conflict of plan.resourceConflicts) {
    lines.push(`资源冲突 ${conflict.id}：${conflict.kind} ${conflict.resource} · ${conflict.holders.join(', ')} · ${conflict.resolution} · 负责人 ${conflict.ownerIds.join(', ') || '未知'}`)
  }
  for (const group of plan.jointVerification) {
    lines.push(`联合验证 ${group.id}：${group.issueKeys.join(', ')} · ${group.reasons.join('；')} · 负责人 ${group.ownerIds.join(', ') || '未知'}`)
  }
  for (const change of plan.businessChanges) {
    lines.push(`业务变更 ${change.id}（${change.issueKey}）：${change.summary} · ${change.approved ? '已由用户确认' : '待用户确认，未派单'}`)
  }
  for (const notification of plan.notifications) {
    lines.push(`待通知 ${notification.id}：${notification.summary}（${notification.repoKey}${notification.issueKey ? ' · ' + notification.issueKey : ''}）· 授权内仍需通知`)
  }
  lines.push(`派单：${plan.dispatch.state} · 已开工=${plan.dispatch.started} · 已派单=${plan.dispatch.dispatched}${plan.dispatch.blockedBy.length ? ' · 阻塞 ' + plan.dispatch.blockedBy.join(', ') : ''}`)
  lines.push(`执行顺序：${plan.dispatch.executionOrder.join(' → ') || '（无）'}`)
  lines.push(`交接：${plan.handoff.ownerEnvelopes.length} 个仓库信封（每仓 1 个）→ ${plan.handoff.to}`)
  return lines.join('\n')
}

/**
 * Tool-level entry: resolve the caller, read each issue exactly once and build the plan.
 * Start intent, business confirmations and the owner handoff are derived ONLY from the
 * current native user turn (or #19-registered intake authorizations); the model supplies
 * the reference list but can never mark anything started, confirmed or authorized.
 */
export async function executeCoordinateIteration({
  listSpaces,
  workspaceRegistry,
  agent,
  spaceId,
  references,
  intakeStore = null,
  consult = null,
  readIssue = readGitHubIssue,
  env = process.env,
  ghPath = 'gh',
  exec,
}) {
  if (!Array.isArray(references) || references.length === 0) throw new CoordinateError('INVALID_BATCH', '请提供至少一个完整工单引用（owner/repo#N 或完整 URL）。')
  if (references.length > MAX_BATCH_ISSUES) throw new CoordinateError('INVALID_BATCH', `单次迭代计划最多 ${MAX_BATCH_ISSUES} 张工单。`)
  const space = listSpaces().find(item => item.id === spaceId)
  if (!space) throw new CoordinateError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
  assertMainSessionHeader(agent)
  const callerRepos = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  if (!callerRepos.some(entry => entry.space.id === space.id)) {
    throw new CoordinateError('SPACE_ACCESS_DENIED', `当前会话不是空间「${space.name}」已登记原生工作区的成员，拒绝跨空间制定迭代计划。`)
  }
  const refs = []
  const seen = new Set()
  for (const raw of references) {
    const ref = parseIssueReference(raw)
    if (seen.has(ref.key)) continue
    seen.add(ref.key)
    refs.push(ref)
  }
  const userText = await readCurrentTurnUserText(agent)
  const instruction = analyzePlanInstruction(userText)
  const intakes = intakeStore ? intakeStore.listTakeovers() : []
  const repos = allSpaceRepos(space)
  const entries = []
  for (const ref of refs) {
    const repo = repos.find(item => repositoryKey(item) === ref.repoKey)
    if (!repo) { entries.push({ ref, repo: null, issue: null }); continue }
    try {
      const issue = await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref, env, ghPath })
      entries.push({ ref, repo, issue })
    } catch (error) {
      entries.push({ ref, repo, issue: null, readError: error?.message ?? String(error) })
    }
  }
  const plan = analyzeIteration({
    space,
    entries,
    userReferenceKeys: instruction.references.map(ref => ref.key),
    intakes,
    currentSessionId: agent.session.id,
    confirmedBusinessChangeIds: instruction.confirmedBusinessChangeIds,
    startRequested: instruction.startRequested,
  })
  // Registered start authorization (#19): every included issue already carries a start
  // intent recorded for this main session by an explicit user command.
  if (!instruction.startRequested && plan.authorization.mode !== 'none') {
    const evidence = plan.authorization.evidence
    if (evidence.length > 0 && evidence.every(item => item.registeredStart)) {
      plan.dispatch.started = true
      if (plan.dispatch.state === 'waiting-for-start' && !plan.dispatch.requiresUserConfirmation && plan.dispatch.blockedBy.length === 0) {
        plan.dispatch.state = 'ready-for-dispatch'
      }
    }
  }
  const result = { plan, userInstruction: instruction }
  // Owner negotiation handoff: only on the user's explicit ask, one consult per repo.
  if (instruction.handoffRequested && plan.dispatch.state !== 'read-only-discussion') {
    result.deliveries = await deliverPlanHandoff({ plan, consult, fromSessionId: agent.session.id })
  }
  return result
}
