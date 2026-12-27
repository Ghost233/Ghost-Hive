// Owner-authorized in-scope splitting and inherited start permission (#160).
// Pure policy only: no GitHub calls, no model output and no issue/comment text can grant authority.
import { createHash, randomUUID } from 'node:crypto'

export const OWNER_SPLIT_SCHEMA_VERSION = 1

const KEEP_INTACT_PATTERNS = [
  /(?:原单|本单|此单|该单|本工单|此工单|该工单|任务)?\s*(?:必须|需|应|要|请)?\s*(?:保持|维持|保留)\s*(?:原样|完整|整体)(?:交付|执行|处理|不拆|，不拆|、不拆)?/i,
  /(?:不得|不可|不能|不要|禁止|请勿|严禁|不允许)\s*(?:拆分|拆单|拆成|拆分为|拆分子单|拆成子单|创建正式子单)/i,
  /(?:整单|整体)\s*(?:交付|执行|处理|完成)/i,
  /\b(?:do\s+not|don't|never|must\s+not|cannot|no)\s+(?:split|splitting|decompose|create\s+(?:sub-?issues?|child\s+issues?))\b/i,
  /\bkeep\s+(?:it|this|the\s+(?:issue|ticket|task))?\s*intact\b/i,
]

const CONTRACT_OVERRIDE_PATTERNS = [
  /(?:修改|变更|改变|取消|降低|放宽|覆盖|替代|绕过)\s*(?:原单|外层|上级|父单|原)?\s*(?:需求|验收标准|验收|跨仓契约|公共契约|契约)/i,
  /\b(?:replace|override|weaken|lower|change|bypass|relax)\s+(?:the\s+)?(?:parent|outer|original)?\s*(?:requirements?|acceptance|contracts?)\b/i,
]

const REPORTED_OR_DISCUSSING = /(?:他说|她说|他们说|听说|据说|相传|讨论|是否|如果|假如|假设|要是|倘若|若|也许|可能|建议|要不要|能否|可否|是否可以|暂不|暂缓|先别|不要|别\s*(?:授权|允许|拆分|拆单)|不得|不可|不能|禁止|未获|未经授权|没有获准|没获准|不授权|不允许|不批准|不许可|保持完整|不拆分|整单交付)/
const QUESTION = /[？?]|(?:吗|呢)\s*$/
const GRANT_VERB = '(?:正式)?(?:授权|允许|准许|批准|许可|同意)'
const SPLIT_ACTION = '(?:拆分|拆单|拆成|拆分为|拆分子单|拆成子单|拆正式子单|创建正式子单|调整下级任务|分解)'

/** Digested identity of the outer title/body (which carries requirements, acceptance and contracts). */
export function ownerSplitRequirementDigest(issue) {
  const title = String(issue?.title ?? '').replace(/\s+/g, ' ').trim()
  const body = String(issue?.body ?? issue?.bodyExcerpt ?? '').replace(/\r\n/g, '\n').trim()
  return createHash('sha256').update(JSON.stringify({ title, body })).digest('hex')
}

/** A parent that explicitly asks to stay whole can never be split, even with owner authority. */
export function analyzeKeepIntact(issue) {
  const text = [issue?.title, issue?.body ?? issue?.bodyExcerpt].filter(Boolean).join('\n')
  for (const pattern of KEEP_INTACT_PATTERNS) {
    const match = pattern.exec(text)
    if (match) return { keepIntact: true, matched: match[0], reason: '原单明确要求保持完整，不拆分' }
  }
  return { keepIntact: false, matched: null, reason: null }
}

function prohibitionMatches(entry) {
  if (typeof entry === 'string') {
    const text = entry.trim()
    if (!text || /(?:允许|许可|allow|permit)/i.test(text)) return false
    return /拆分|拆单|sub-?issues?|split|decompos/i.test(text) || text === '*' || /^all$/i.test(text)
  }
  if (!entry || typeof entry !== 'object') return false
  if (entry.enabled === false || entry.active === false || entry.disabled === true) return false
  if (typeof entry.effect === 'string' && /^(?:allow|permit|grant)$/i.test(entry.effect)) return false
  if (typeof entry.decision === 'string' && /^(?:allow|permit|grant)$/i.test(entry.decision)) return false
  if (entry.allowed === true && entry.prohibited !== true && entry.denied !== true) return false
  const action = [entry.action, entry.name, entry.id, entry.code, entry.kind, entry.resource].filter(value => typeof value === 'string').join(' ')
  if (/(?:拆分|拆单|sub-?issues?|split|decompos)/i.test(action)) return true
  if (action === '*' || /^(?:all|everything|\*)$/i.test(action.trim())) return true
  if (entry.prohibited === true && !action) return Boolean(entry.all === true || entry.split === true || entry.scope === 'split')
  if (Object.prototype.hasOwnProperty.call(entry, 'split') && (entry.split === true || entry.split === false || entry.split === 'deny' || entry.split === 'forbidden')) return true
  return false
}

/** Repository prohibitions are hard constraints: a trusted grant can never lift them. */
export function findRepoProhibition(prohibitions) {
  const list = Array.isArray(prohibitions) ? prohibitions : (prohibitions == null ? [] : [prohibitions])
  for (const entry of list) {
    if (prohibitionMatches(entry)) {
      const label = typeof entry === 'string' ? entry : String(entry.name ?? entry.action ?? entry.code ?? entry.id ?? '禁止拆分')
      return { active: true, rule: label, reason: `仓库禁止项生效（${label}），不得拆分或调整下级任务` }
    }
  }
  return { active: false, rule: null, reason: null }
}

export function collectRepoProhibitions(space, repo) {
  const values = [
    repo?.prohibitions, repo?.policy?.prohibitions, repo?.actionPolicy?.prohibitions, repo?.governance?.prohibitions,
    space?.prohibitions, space?.actionPolicy?.prohibitions,
  ]
  const out = []
  for (const value of values) {
    if (Array.isArray(value)) out.push(...value)
    else if (value && typeof value === 'object') out.push(value)
    else if (typeof value === 'string' && value.trim()) out.push(value)
  }
  return out
}

/** Reject a child whose own text claims to override outer requirements, acceptance or cross-repo contracts. */
export function analyzeChildContract(child) {
  const title = String(child?.title ?? '')
  const body = String(child?.body ?? child?.bodyExcerpt ?? '')
  const text = (title + '\n' + body)
    .replace(/(?:不|不得|不可|不能|未|勿|严禁|禁止|没有)\s*(?:修改|变更|改变|取消|降低|放宽|覆盖|替代|绕过|replace|override|change|weaken|lower|bypass|relax)/gi, '')
  for (const pattern of CONTRACT_OVERRIDE_PATTERNS) {
    const match = pattern.exec(text)
    if (match) return { conflict: true, matched: match[0], reason: '拆分内容试图改变外层需求、验收或跨仓契约；子单只能细化执行，不能覆盖外层约定' }
  }
  return { conflict: false, matched: null, reason: null }
}

function ownerRoleClause(clause) {
  return new RegExp(`^(?:请|麻烦|帮我|请帮我)?\\s*(?:我)?\\s*${GRANT_VERB}\\s*(?:给)?\\s*(?:你|本仓|本仓库)?\\s*(?:(?:仓库)?负责人)?\\s*(?:可以|可|来)?\\s*(?:在(?:原|本仓|授权|原单)?范围内?)?\\s*${SPLIT_ACTION}`).test(clause)
  || new RegExp(`^(?:请|麻烦|帮我|请帮我)?\\s*(?:你|本仓)?\\s*(?:仓库)?负责人?\\s*(?:已|已经)?(?:获准|获授权|被授权|可以|可)\\s*(?:在(?:原|本仓|授权|原单)?范围内?)?\\s*${SPLIT_ACTION}`).test(clause)
}
function splitCommandClause(clause, targetKey) {
  const key = targetKey.replace(/^github\.com\//, '')
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const ref = `(?:github\\.com/)?${escaped.replace('#', '(?:#|/issues/)')}`
  const starts = new RegExp(`^(?:请|麻烦|帮我|请帮我)?\\s*(?:你)?\\s*(?:把|将)?\\s*${ref}\\s*(?:按(?:原)?授权)?\\s*${SPLIT_ACTION}`).test(clause)
  const verbFirst = new RegExp(`^(?:请|麻烦|帮我|请帮我)?\\s*(?:按(?:原)?授权)?\\s*${SPLIT_ACTION}\\s*${ref}`).test(clause)
  return starts || verbFirst
}

/**
 * Parse a trusted owner-split grant ONLY from a direct real-user turn. Callers must pass
 * readCurrentTurnUserText(agent) output, never model text, tool parameters or GitHub issue content.
 * The user must directly name the exact target reference (or a takeover command already named it).
 */
export function parseOwnerSplitGrant(text, {
  targetKey, rootKey = targetKey, parentKey = targetKey, repoKey, ownerId, ownerSessionId = null,
  githubLogin = null, sessionId, now = new Date().toISOString(),
  context = 'owner-tool',
} = {}) {
  const raw = typeof text === 'string' ? text.trim() : ''
  const base = { grant: null, claimed: false, reason: null }
  if (!raw) return { ...base, reason: '当前回合没有真实用户消息，不能授予拆分权限' }
  const clauses = raw.split(/[。！？!?\n；;，,]+/).map(item => item.trim()).filter(Boolean)
  const suspects = clauses.filter(clause => new RegExp(`${GRANT_VERB}|${SPLIT_ACTION}|负责人.{0,6}(?:授权|拆分|拆单|子单)`).test(clause))
  if (suspects.length === 0) return { ...base, reason: '用户消息没有明确授予负责人拆分权限或直接要求拆分' }
  const claimed = true
  if (QUESTION.test(raw)) return { grant: null, claimed, reason: '提问或征询不构成拆分授权' }
  if (REPORTED_OR_DISCUSSING.test(raw)) return { grant: null, claimed, reason: '条件、否定、转述或讨论语句不构成拆分授权' }
  // Extract GitHub references (both owner/repo#N and URL forms) from the user's own words.
  const refs = []
  const regex = /(?:https?:\/\/github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)(?:#|\/issues\/)(\d+)/g
  for (const match of raw.matchAll(regex)) refs.push(`github.com/${match[1]}/${match[2]}#${match[3]}`.toLowerCase())
  const uniqueRefs = [...new Set(refs)]
  if (uniqueRefs.length > 1 || uniqueRefs.some(key => key !== targetKey && key !== rootKey)) {
    return { grant: null, claimed, reason: '用户授权消息指名的工单与目标工单不一致或包含多张工单' }
  }
  if (uniqueRefs.length === 0) {
    return { grant: null, claimed, reason: `用户授权消息必须点名完整工单引用 ${targetKey}` }
  }
  const matched = clauses.some(clause => ownerRoleClause(clause) || splitCommandClause(clause, targetKey) || splitCommandClause(clause, rootKey))
  if (!matched) return { grant: null, claimed, reason: '用户消息不是明确的负责人拆分授权/拆分指令' }
  const grant = {
    version: OWNER_SPLIT_SCHEMA_VERSION,
    id: `owner-split-grant-${randomUUID()}`,
    scope: 'owner-split',
    source: 'direct-user-turn',
    context,
    rootKey, grantedForKey: parentKey, repoKey,
    ownerId, ownerSessionId, githubLogin: githubLogin ? String(githubLogin).toLowerCase() : null,
    grantedAt: now, sessionId: sessionId ?? null,
    sourceTurn: 'current-real-user-message',
    parentRequirementDigest: null, parentTitle: null,
  }
  return { grant, claimed, reason: null }
}

export function validateOwnerSplitGrant(grant, { rootKey, parentKey, repoKey, ownerId, ownerSessionId, githubLogin = null } = {}) {
  if (!grant || typeof grant !== 'object' || grant.version !== OWNER_SPLIT_SCHEMA_VERSION) return { valid: false, code: 'OWNER_SPLIT_GRANT_INVALID', reason: '缺少受信的负责人拆分授权记录' }
  if (grant.scope !== 'owner-split' || grant.source !== 'direct-user-turn' || grant.sourceTurn !== 'current-real-user-message') {
    return { valid: false, code: 'OWNER_SPLIT_GRANT_UNTRUSTED', reason: '负责人拆分授权必须来自真实用户直接回合，模型自述或普通 GitHub 内容不算授权' }
  }
  // Authority is bound to the permanent owner identity and the repo/key scope. A grant created
  // before the owner session is lazily provisioned records ownerSessionId=null; once the real
  // registered session for the same ownerId exists it may use that grant. A grant already bound
  // to a concrete session still rejects any different session.
  if (!ownerId || !ownerSessionId || grant.ownerId !== ownerId) {
    return { valid: false, code: 'OWNER_SPLIT_OWNER_MISMATCH', reason: '拆分授权不属于当前仓库负责人或负责人会话不一致' }
  }
  if (grant.ownerSessionId !== null && grant.ownerSessionId !== undefined && grant.ownerSessionId !== ownerSessionId) {
    return { valid: false, code: 'OWNER_SPLIT_OWNER_MISMATCH', reason: '拆分授权不属于当前仓库负责人或负责人会话不一致' }
  }
  if (grant.repoKey !== repoKey || grant.rootKey !== rootKey) return { valid: false, code: 'OWNER_SPLIT_SCOPE_MISMATCH', reason: '拆分授权不属于该迭代或仓库范围' }
  if (grant.grantedForKey !== rootKey && grant.grantedForKey !== parentKey) return { valid: false, code: 'OWNER_SPLIT_PARENT_OUT_OF_GRANT', reason: '拆分授权未覆盖该父级汇总单' }
  if (githubLogin && grant.githubLogin !== String(githubLogin).toLowerCase()) return { valid: false, code: 'OWNER_SPLIT_ACCOUNT_MISMATCH', reason: '拆分授权记录的负责人 GitHub 账号与当前仓库账号不一致' }
  if (typeof grant.parentRequirementDigest !== 'string' || !grant.parentRequirementDigest) return { valid: false, code: 'OWNER_SPLIT_DIGEST_MISSING', reason: '拆分授权缺少原单需求指纹，无法确认外层约定未被改变' }
  return { valid: true, code: null, reason: null }
}

/** All persisted direct-user grants for a root record, including the legacy single slot. */
export function collectOwnerSplitGrants(record) {
  if (!record || typeof record !== 'object') return []
  const out = []
  const seenIds = new Set()
  const seenKeys = new Set()
  const push = value => {
    if (!value || typeof value !== 'object') return
    const id = typeof value.id === 'string' && value.id ? value.id : null
    const key = `${value.repoKey ?? ''}|${value.grantedForKey ?? ''}`
    if (id && seenIds.has(id)) return
    if (seenKeys.has(key)) return
    if (id) seenIds.add(id)
    seenKeys.add(key)
    out.push(structuredClone(value))
  }
  for (const list of [record.plan?.ownerSplitAuthorizations, record.ownerSplitAuthorizations]) {
    if (Array.isArray(list)) for (const grant of list) push(grant)
  }
  push(record.plan?.ownerSplitAuthorization)
  push(record.ownerSplitAuthorization)
  return out
}

/** True persisted Hive split receipts on a root plan (or its compatibility mirror). */
export function ownerSplitReceiptsOf(record) {
  if (!record || typeof record !== 'object') return []
  const out = []
  const seen = new Set()
  for (const entry of [...(Array.isArray(record.plan?.ownerSplits) ? record.plan.ownerSplits : []), ...(Array.isArray(record.ownerSplits) ? record.ownerSplits : [])]) {
    if (!entry || typeof entry !== 'object') continue
    const grantId = entry.authorization?.grantedBy?.grantId ?? entry.grantId ?? ''
    const signature = `${entry.parentKey ?? ''}|${entry.key ?? ''}|${grantId}`
    if (seen.has(signature)) continue
    seen.add(signature)
    out.push(structuredClone(entry))
  }
  return out
}

/** Match one real Hive owner-split receipt by child, parent, grant and permanent owner. */
export function findOwnerSplitReceipt(receipts, { parentKey, childKey, grant, ownerId } = {}) {
  const list = Array.isArray(receipts) ? receipts : []
  const expectedGrantId = typeof grant?.id === 'string' ? grant.id : null
  const expectedOwnerId = ownerId ?? grant?.ownerId ?? null
  if (!parentKey || !childKey || !expectedGrantId || !expectedOwnerId) return null
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || entry.key !== childKey || entry.parentKey !== parentKey) continue
    if (entry.relation && entry.relation !== 'owner-split') continue
    const auth = entry.authorization && typeof entry.authorization === 'object' ? entry.authorization : null
    if (auth?.source && auth.source !== 'owner-authorized-split') continue
    const grantedBy = auth?.grantedBy ?? entry.grantedBy ?? null
    const receiptGrantId = grantedBy?.grantId ?? grantedBy?.id ?? auth?.grantId ?? entry.grantId ?? null
    const receiptOwnerId = grantedBy?.ownerId ?? auth?.ownerId ?? entry.ownerId ?? null
    if (receiptGrantId !== expectedGrantId || receiptOwnerId !== expectedOwnerId) continue
    return entry
  }
  return null
}

export function evaluateOwnerSplitPreconditions({ parentIssue, parentItem = null, grant, rootKey, parentKey, repoKey, ownerId, ownerSessionId, githubLogin = null, repoProhibitions = [] } = {}) {
  if (!parentIssue || parentIssue.state === 'CLOSED') return { allowed: false, code: 'OWNER_SPLIT_PARENT_CLOSED', reason: '父级工单不存在或已关闭，不能拆分' }
  const prohibition = findRepoProhibition(repoProhibitions)
  if (prohibition.active) return { allowed: false, code: 'REPO_PROHIBITION_ACTIVE', reason: prohibition.reason, rule: prohibition.rule }
  const intact = analyzeKeepIntact(parentIssue)
  if (intact.keepIntact) return { allowed: false, code: 'OWNER_SPLIT_KEEP_INTACT', reason: intact.reason, matched: intact.matched }
  const valid = validateOwnerSplitGrant(grant, { rootKey, parentKey, repoKey, ownerId, ownerSessionId, githubLogin })
  if (!valid.valid) return { allowed: false, code: valid.code, reason: valid.reason }
  const digest = ownerSplitRequirementDigest(parentIssue)
  if (grant.grantedForKey === parentKey && digest !== grant.parentRequirementDigest) return { allowed: false, code: 'OWNER_SPLIT_OUTER_REQUIREMENTS_CHANGED', reason: '原单外层需求/验收/契约内容已变化，不能沿用旧拆分授权；需重新核实' }
  // A root-level grant covers included subordinate summaries too; the root digest anchors the
  // outer contract, while the subordinate snapshot must at least still match its known title.
  if (parentKey !== grant.grantedForKey) {
    if (parentItem?.title && parentIssue.title && String(parentItem.title).trim() !== String(parentIssue.title).trim()) {
      return { allowed: false, code: 'OWNER_SPLIT_OUTER_REQUIREMENTS_CHANGED', reason: '下级任务标题或范围相对接管快照已变化，不能沿用旧拆分授权；需重新核实' }
    }
  }
  if (parentItem && parentItem.cancelled === true) return { allowed: false, code: 'OWNER_SPLIT_PARENT_CANCELLED', reason: '父级汇总单已取消，不能拆分' }
  return { allowed: true, code: null, reason: null, digest }
}

/** Child must stay in the same repo and cannot override outer requirements/acceptance/contracts. */
export function evaluateOwnerSplitChild({ parentIssue, child, grant, repoKey } = {}) {
  if (!child) return { allowed: false, code: 'OWNER_SPLIT_CHILD_MISSING', reason: '缺少拆分后的正式子单内容或工单' }
  if (!repoKey || repoKey !== grant?.repoKey) return { allowed: false, code: 'OWNER_SPLIT_CROSS_REPO_FORBIDDEN', reason: '拆分必须留在原仓，不得改变跨仓契约或新开跨仓子单' }
  const title = String(child.title ?? '').trim()
  if (!title) return { allowed: false, code: 'OWNER_SPLIT_CHILD_TITLE_REQUIRED', reason: '新增正式子单需要标题' }
  const contract = analyzeChildContract(child)
  if (contract.conflict) return { allowed: false, code: 'OWNER_SPLIT_OUTER_CONTRACT_CHANGED', reason: contract.reason, matched: contract.matched }
  return { allowed: true, code: null, reason: null }
}

function eventActor(relation) {
  const raw = relation?.addedBy ?? relation?.actorLogin ?? relation?.actor?.login ?? relation?.relationAddedBy ?? null
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null
}

/**
 * Classify a relation added AFTER the takeover baseline for one child only.
 * - verified owner actor + valid trusted grant + intact/prohibition/scope checks => authorized split, inherits start
 * - missing actor => attribution unknown, verify only this item
 * - other actors or no owner grant => external/unauthorized addition, never inherits
 * - invalid owner split => denied owner split, never inherits
 */
export function classifyOwnerSplitRelation({ parentIssue, parentKey, childIssue = null, childCandidate = null, relation = {}, grant = null, ownerSplitReceipts = [], baselineAt = null, repoKey, ownerId, ownerSessionId, githubLogin = null, repoProhibitions = [], rootKey, parentItem = null, explicitDenial = null } = {}) {
  const addedAt = relation.addedAt ?? null
  const afterBaseline = Number.isFinite(Date.parse(addedAt)) && Number.isFinite(Date.parse(baselineAt)) && Date.parse(addedAt) > Date.parse(baselineAt)
  if (!afterBaseline) return { classification: 'not-after-baseline', allowed: false }
  const actor = eventActor(relation)
  const validGrant = grant ? validateOwnerSplitGrant(grant, { rootKey, parentKey, repoKey, ownerId, ownerSessionId, githubLogin }) : { valid: false, code: 'OWNER_SPLIT_GRANT_MISSING', reason: '负责人没有获准拆分正式子单的授权' }
  const relationEvidence = { relationAddedAt: addedAt, addedBy: actor, relation }
  if (actor === null) {
    if (validGrant.valid) return { classification: 'unknown-attribution', allowed: false, code: 'OWNER_SPLIT_ATTRIBUTION_UNKNOWN', reason: '关系建立者未知，无法确认属于负责人合法拆单还是外部新增；仅该项待核实', authorizesOthers: false, ...relationEvidence }
    return { classification: 'external-addition', allowed: false, code: 'EXTERNAL_ADDITION', reason: '关系建立时间晚于交办基线，属于外部追加，不继承本次授权，未纳入执行范围', authorizationSource: 'trusted-relation-added-after-baseline', ...relationEvidence }
  }
  if (!validGrant.valid) {
    const ownerActor = githubLogin && String(actor) === String(githubLogin).toLowerCase()
    return { classification: 'external-addition', allowed: false, code: validGrant.code ?? 'OWNER_SPLIT_UNAUTHORIZED', reason: ownerActor ? '负责人关系建立缺少真实用户授予的拆分权限，不继承开工许可，需核实授权' : (validGrant.reason ?? '外部追加不继承授权，未纳入执行范围'), authorizationSource: ownerActor ? 'owner-split-authorization-missing' : 'trusted-relation-added-after-baseline', ...relationEvidence }
  }
  if (!githubLogin || String(actor) !== String(githubLogin).toLowerCase()) {
    return { classification: 'external-addition', allowed: false, code: 'EXTERNAL_ADDITION', reason: `关系由 ${actor} 建立，不是本仓负责人账号，属于外部追加，不继承授权`, authorizationSource: 'trusted-relation-added-by-non-owner', ...relationEvidence }
  }
  const childKey = childIssue?.key ?? childCandidate?.key
    ?? (childIssue?.repoKey && childIssue?.number ? `${childIssue.repoKey}#${childIssue.number}` : null)
  // The repo account login is the human user's own GitHub identity. A same-account relation
  // without a persisted Hive split receipt cannot be distinguished from a manual web addition.
  // Verify only that item as unknown attribution; never include or inherit start from the name alone.
  const receipt = findOwnerSplitReceipt(ownerSplitReceipts, { parentKey, childKey, grant, ownerId: ownerId ?? grant.ownerId })
  if (!receipt) {
    return {
      classification: 'unknown-attribution', allowed: false, code: 'OWNER_SPLIT_RECEIPT_MISSING',
      reason: '关系由本仓负责人账号建立，但缺少与该父级、子单和授权一致的真实 Hive 拆单回执，无法区分合法拆单与人工外部追加；仅该项待核实',
      authorizesOthers: false, ...relationEvidence,
    }
  }
  const pre = explicitDenial ?? evaluateOwnerSplitPreconditions({ parentIssue, parentItem, grant, rootKey, parentKey, repoKey, ownerId, ownerSessionId, githubLogin, repoProhibitions })
  if (!pre.allowed) return { classification: 'split-denied', allowed: false, code: pre.code, reason: pre.reason, matched: pre.matched ?? null, ...relationEvidence }
  const child = childIssue ?? childCandidate
  const own = evaluateOwnerSplitChild({ parentIssue, child: childIssue ?? childCandidate, grant, repoKey: child?.repoKey ?? repoKey })
  if (!own.allowed) return { classification: 'split-denied', allowed: false, code: own.code, reason: own.reason, matched: own.matched ?? null, ...relationEvidence }
  return {
    classification: 'owner-authorized-split', allowed: true, code: null, reason: null,
    grantedBy: { source: grant.source, sessionId: grant.sessionId, grantedAt: grant.grantedAt, grantId: grant.id, ownerId: grant.ownerId, ownerSessionId: grant.ownerSessionId },
    scope: { rootKey, parentKey, repoKey },
    parentRequirementDigest: grant.parentRequirementDigest,
    ownerSplitReceipt: { key: receipt.key, parentKey: receipt.parentKey, grantId: receipt.authorization?.grantedBy?.grantId ?? grant.id, ownerId: receipt.authorization?.grantedBy?.ownerId ?? ownerId ?? grant.ownerId },
    ...relationEvidence,
  }
}

/** Trace every authorized split subordinate under the queried summary/root to its current result state. */
export function buildOwnerSplitTrace({ record, intakeStore = null, executionStore = null } = {}) {
  if (!record) return []
  const records = intakeStore?.listTakeovers?.() ?? []
  const queriedKey = record.repoKey + '#' + record.number
  const byRecord = new Map(records.map(item => [item.repoKey + '#' + item.number, item]))
  byRecord.set(queriedKey, record)
  const planRecords = [...records]
  if (record.plan && !planRecords.some(item => item.repoKey === record.repoKey && item.number === record.number)) planRecords.push(record)
  let ownerRecord = record.plan ? record : null
  if (!ownerRecord) {
    ownerRecord = planRecords.find(candidate => Array.isArray(candidate.plan?.items)
      && candidate.plan.items.some(item => item?.key === queriedKey && item.included === true && item.cancelled !== true)) ?? null
  }
  if (!ownerRecord || !Array.isArray(ownerRecord.plan?.items)) return []
  const items = ownerRecord.plan.items
  const ownerRecordKey = ownerRecord.repoKey + '#' + ownerRecord.number
  const byItemKey = new Map(items.filter(item => item?.key).map(item => [item.key, item]))
  const isDescendantOf = (key, ancestor) => {
    let current = byItemKey.get(key)?.parentKey ?? null
    const seen = new Set()
    while (current && !seen.has(current)) {
      if (current === ancestor) return true
      seen.add(current)
      current = byItemKey.get(current)?.parentKey ?? null
    }
    return false
  }
  const keys = []
  for (const item of items) {
    if (!item?.key || item.key === queriedKey) continue
    const isSplit = item.ownerSplit === true || item.authorization?.source === 'owner-authorized-split'
    if (!isSplit || !item.included || item.cancelled === true || item.role === 'root') continue
    if (queriedKey !== ownerRecordKey && !isDescendantOf(item.key, queriedKey)) continue
    if (!keys.includes(item.key)) keys.push(item.key)
  }
  const trace = []
  for (const key of keys) {
    const item = byItemKey.get(key)
    const child = byRecord.get(key) ?? null
    const execution = executionStore?.getByIssue?.(item.repoKey, item.number) ?? null
    const latestDelivery = Array.isArray(execution?.deliveries) && execution.deliveries.length ? execution.deliveries.at(-1) : null
    const result = execution
      ? { state: execution.status ?? 'unknown', latestDeliveryStatus: latestDelivery?.status ?? null, sessionId: execution.sessionId ?? null, deliveryId: latestDelivery?.id ?? null }
      : { state: child?.startIntent?.requested ? 'awaiting-dispatch' : 'not-dispatched', latestDeliveryStatus: null, sessionId: null, deliveryId: null }
    trace.push({
      key: item.key, repoKey: item.repoKey, number: item.number, title: item.title ?? child?.title ?? null,
      parentKey: item.parentKey ?? null,
      relation: item.relation ?? null,
      authorization: item.authorization ?? null,
      inheritedStart: item.inheritedStart === true || item.authorization?.inheritedStart === true,
      childStartRequested: child?.startIntent?.requested === true,
      childHeld: child?.hold?.active === true ? child.hold.reason ?? null : null,
      issueState: child?.issueState ?? item.state ?? null,
      result,
    })
  }
  return trace
}

export function renderOwnerSplitTrace(trace = []) {
  if (!Array.isArray(trace) || trace.length === 0) return []
  const lines = [`负责人授权拆单追踪（${trace.length} 项）：`]
  for (const entry of trace) {
    const id = entry.key ?? `${entry.repoKey}#${entry.number}`
    const start = entry.inheritedStart ? (entry.childStartRequested ? '已继承开工许可' : '继承开工许可待登记') : '不继承开工许可'
    const result = entry.result?.state ?? 'unknown'
    const delivery = entry.result?.latestDeliveryStatus ? `；最近投递=${entry.result.latestDeliveryStatus}` : ''
    lines.push(`  · ${id}「${entry.title ?? '未命名'}」· ${start} · 结果=${result}${delivery}${entry.childHeld ? ` · 暂停：${entry.childHeld}` : ''}`)
  }
  return lines
}
