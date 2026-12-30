import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveGitHubCommandEnv, sanitizeRemoteUrl } from './inspect.js'
import { parseArtifactMetadata, parseDependencyConditions, dependencyContentDigest, pullRequestEvidence } from './artifact-dependency.js'
import { classifyGithubFailure } from './offline.js'

const execFileAsync = promisify(execFile)
const ISSUE_JSON_FIELDS = 'number,title,body,state,stateReason,labels,url,author,createdAt,updatedAt,closedAt,subIssues,parent,blockedBy,closedByPullRequestsReferences'
const MAX_BODY_EXCERPT = 2000
const REF_PATTERN = /https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?!\d)|(?<![A-Za-z0-9_./-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)#(\d+)(?!\d)/g
const REF_SRC = '(?:https://github\\.com/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\\/([A-Za-z0-9_.-]+)\\/issues\\/(\\d+)(?!\\d)|([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\\/([A-Za-z0-9_.-]+)#(\\d+)(?!\\d))'
const ZH_PREFIX_SRC = '(?:(?:请|麻烦|帮我|请帮我)\\s*)?(?:(?:立即|现在|直接|正式)\\s*)?'
const ZH_TAKEOVER_VERB_SRC = '(?:再\\s*接管\\s*一次|再次\\s*(?:接管|开工|安排)|重新\\s*(?:接管|开工|安排)|接管)'
const ZH_START_SUFFIX_SRC = '(?:并|同时|然后|立即|直接|马上)\\s*(?:重新\\s*)?(?:开工|开始执行|开始开发|启动执行)'
const ZH_COMMAND_RE = new RegExp(`^${ZH_PREFIX_SRC}${ZH_TAKEOVER_VERB_SRC}\\s*${REF_SRC}(?:\\s*${ZH_START_SUFFIX_SRC})?$`)
const ZH_COMBINED_COMMAND_RE = new RegExp(`^${ZH_PREFIX_SRC}${ZH_TAKEOVER_VERB_SRC}\\s*${ZH_START_SUFFIX_SRC}\\s*${REF_SRC}$`)
const EN_COMMAND_RE = new RegExp(`^(?:please\\s+)?(?:re[-\\s]?take\\s*over|retake|take\\s+over|takeover|re-?start|re-?arrange)\\s+${REF_SRC}(?:\\s+and\\s+(?:re-?)?(start|execute))?$`, 'i')

export class IssueIntakeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IssueIntakeError'
    this.code = code
  }
}

function normalizeNumber(value) {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const number = Number(text)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

function makeRef(owner, repo, number) {
  const lowerOwner = owner.toLowerCase()
  const lowerRepo = repo.toLowerCase()
  const repoKey = `github.com/${lowerOwner}/${lowerRepo}`
  return {
    host: 'github.com',
    owner: lowerOwner,
    repo: lowerRepo,
    number,
    repoKey,
    key: `${repoKey}#${number}`,
    url: `https://${repoKey}/issues/${number}`,
  }
}

/** Parse a full GitHub issue reference: owner/repo#N or https://github.com/owner/repo/issues/N. */
export function parseIssueReference(reference) {
  const raw = typeof reference === 'string' ? reference.trim() : ''
  const fail = () => { throw new IssueIntakeError('INVALID_ISSUE_REFERENCE', `需要完整 GitHub 工单引用（owner/repo#编号 或 https://github.com/owner/repo/issues/编号）：${raw || '空引用'}`) }
  if (!raw) fail()

  if (/^https?:\/\//i.test(raw)) {
    let url
    try { url = new URL(raw) } catch { fail() }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.port || url.username || url.password) fail()
    const match = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(url.pathname)
    if (!match) fail()
    const number = normalizeNumber(match[3])
    if (!number || match[1].startsWith('.') || match[2].startsWith('.')) fail()
    return makeRef(match[1], match[2], number)
  }
  const match = /^([^/\s#]+)\/([^/\s#]+)#(\d+)$/.exec(raw)
  if (!match) fail()
  const number = normalizeNumber(match[3])
  if (!number || match[1].startsWith('.') || match[2].startsWith('.')) fail()
  return makeRef(match[1], match[2], number)
}

export function parseWorkReference(raw) {
  const text = String(raw ?? '').trim()
  try { return parseIssueReference(text) }
  catch (error) {
    // Accepted shapes include the canonical repoKey form github.com/owner/repo#N used by managed records.
    const hosted = /^(?:github\.com)\/([^/\s]+\/[^/\s]+#\d+)$/i.exec(text)
    if (hosted) return parseIssueReference(hosted[1])
    throw error
  }
}

/** Extract every full issue reference (owner/repo#N or github.com URL) from free text. */
export function extractReferences(text) {
  const refs = []
  const seen = new Set()
  for (const match of text.matchAll(REF_PATTERN)) {
    const number = normalizeNumber(match[3] ?? match[6])
    if (!number) continue
    const ref = makeRef(match[1] ?? match[4], match[2] ?? match[5], number)
    if (!seen.has(ref.key)) { seen.add(ref.key); refs.push(ref) }
  }
  return refs
}

// #146: a confirmation skip is narrower than ordinary start intent. Each clause must
// itself carry an affirmative skip verb and at least one full issue reference; the
// whole message must not be a question. Negated, conditional, or reported clauses,
// bare #N numbers and unnamed scope never grant a skip.
const SKIP_CLAUSE_BLOCK_RE = /不要|不想|无需|不用|别|勿|拒绝|取消|撤销|撤回|暂不|先不|尚未|禁止|如果|假如|要是|若|一旦|除非|只有|等|待|才|稍后|晚点|之后|以后|听说|据说|说|转述|表示|称|提到|[？?吗呢]|是否|要不要|能不能|可不可以|该不该|said|says|told|asked|reported|\bif\b|\bunless\b|\bwhen\b|\buntil\b|\bafter\b|\blater\b|\bmaybe\b|\bnot\b|\bdon't\b/i
const SKIP_VERB_RE = /跳过|跳过掉|\bskip\b|\bskips\b|\bskipping\b/i
const CLAUSE_SPLIT_COMMON_RE = /[。！？!?\n，；,;]+/

export function isConfirmationSkipClause(clause) {
  const text = String(clause ?? '').trim()
  if (!text || !SKIP_VERB_RE.test(text) || SKIP_CLAUSE_BLOCK_RE.test(text)) return false
  return extractReferences(text).length > 0
}

/** Full issue references explicitly named in affirmative confirmation-skip clauses. */
export function parseConfirmationSkips(text) {
  const raw = String(text ?? '')
  const refs = []
  if (/[？?]/.test(raw)) return refs
  const seen = new Set()
  for (const clause of raw.split(CLAUSE_SPLIT_COMMON_RE).map(item => item.trim()).filter(Boolean)) {
    if (!isConfirmationSkipClause(clause)) continue
    for (const ref of extractReferences(clause)) {
      if (!seen.has(ref.key)) { seen.add(ref.key); refs.push(ref) }
    }
  }
  return refs
}

const ANY_REF_RE = new RegExp(
  'https://github\\.com/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\\/([A-Za-z0-9_.-]+)\\/issues\\/(\\d+)(?!\\d)'
  + '|(?<![A-Za-z0-9_./-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\\/([A-Za-z0-9_.-]+)#(\\d+)(?!\\d)'
  + '|(?<![A-Za-z0-9_./#-])#(\\d+)(?!\\d)',
  'g',
)
const TASK_LIST_LINE_RE = /^\s*[-*]\s+\[[ xX]\]\s+(.*)$/
const CHILD_KEYWORD_RE = /(?:子单|子工单|子任务|子\s*issue|sub-?issues?|child(?:\s+issue)?s?)\s*[:：]?/i
const SCOPE_ONLY_RE = new RegExp('(?:^|[\\s。！？!?；;，,])(?:只|仅|限定|only)\\s*(?:接管|处理|纳入|选择|做)?\\s*[:：]?\\s*', 'i')
const SCOPE_EXCLUDE_RE = /(?:不处理|不纳入|排除|跳过|除了|除外|exclude|skip|except)\s*[:：]?\s*/i
const PARENT_ONLY_RE = /只接管主单|仅主单|只主单|不展开子单|不接管子单|parent\s+only|root\s+only/i
const TAKEOVER_VERB_RE = /接管|\b(?:take\s*over|takeover)\b/i
const ARRANGE_CONFLICT_RE = /(?:不要|先不要|别|勿|先别|暂不|先不|取消|撤回|撤销|拒绝|不)\s*(?:重新\s*)?安排/
const ADJUST_ACTION_RE = /^(追加|增加|加入|纳入|增补|取消|移除|移出|撤下|撤销|修改|替换|换成|改为|add|append|cancel|remove|drop|replace|modify)(?![A-Za-z])/i
const ADJUST_PREFIX_RE = /^(?:调整|变更|更新)\s*[：:，,]?\s*/i
const ADJUST_TO_RE = /^\s*(?:为|成|换成|替换为|改为|->|→)\s*/
const ADJUST_CONDITIONAL_RE = /如果|假如|要是|若|等到|等待|等测试|等审核|等确认|等完成|以后|之后|稍后|晚点|暂缓|暂时不|先别|先不|不要|别\s*(?:追加|取消|修改|移除)|maybe|\bif\b|\bunless\b|\blater\b|\bafter\b|\bonce\b|\buntil\b/i
const CONDITIONAL_START_RE = /等|待|以后|之后|稍后|晚点|才能|如果|若|暂缓|\b(?:later|after|once|until|if)\b/i
const NEGATED_START_RE = /(?:不要|先不要|别|勿|先别|暂不|先不|不能|不得|不|未|尚未|无需|不用)\s*(?:(?:重新|再次|再)\s*)?(?:开工|开始执行|开始开发|启动执行|启动|执行)|只(?:重新)?接管不(?:重新)?开工|\b(?:do not|don't|not|never)\s+(?:re-?)?(?:start|execute)\b/i
const START_RE = /开工|开始执行|开始开发|启动执行|立即执行|\b(?:re-?start|start|execute)\b/i

function refsInText(text, baseRef) {
  const refs = []
  const seen = new Set()
  ANY_REF_RE.lastIndex = 0
  for (const match of String(text ?? '').matchAll(ANY_REF_RE)) {
    const number = normalizeNumber(match[3] ?? match[6] ?? match[7])
    if (!number) continue
    const ref = makeRef(match[1] ?? match[4] ?? baseRef.owner, match[2] ?? match[5] ?? baseRef.repo, number)
    if (ref.key === baseRef.key || seen.has(ref.key)) continue
    seen.add(ref.key)
    refs.push(ref)
  }
  return refs
}

const FENCE_RE = new RegExp('^\\s*(`{3,}|~{3,})')

function leadingRef(text, baseRef) {
  const trimmed = String(text ?? '').replace(/^[\s:：]+/, '')
  ANY_REF_RE.lastIndex = 0
  const match = ANY_REF_RE.exec(trimmed)
  if (!match || match.index !== 0) return { ref: null, rest: trimmed }
  const number = normalizeNumber(match[3] ?? match[6] ?? match[7])
  if (!number) return { ref: null, rest: trimmed }
  const ref = makeRef(match[1] ?? match[4] ?? baseRef.owner, match[2] ?? match[5] ?? baseRef.repo, number)
  return { ref: ref.key === baseRef.key ? null : ref, rest: trimmed.slice(match[0].length) }
}

function takeRefList(text, baseRef) {
  let rest = String(text ?? '')
  const refs = []
  const seen = new Set()
  while (true) {
    rest = rest.replace(/^[\s,，、;；:：和及与]+/, '')
    ANY_REF_RE.lastIndex = 0
    const match = ANY_REF_RE.exec(rest)
    if (!match || match.index !== 0) break
    const number = normalizeNumber(match[3] ?? match[6] ?? match[7])
    if (!number) break
    const ref = makeRef(match[1] ?? match[4] ?? baseRef.owner, match[2] ?? match[5] ?? baseRef.repo, number)
    if (ref.key !== baseRef.key && !seen.has(ref.key)) { seen.add(ref.key); refs.push(ref) }
    rest = rest.slice(match[0].length)
  }
  return { refs, rest }
}

/**
 * Split references found in an issue body into explicit child relations and ordinary mentions.
 * Only a task-list item whose own content starts with an issue reference, or a line that explicitly
 * names sub-issues, counts as a child relation. Fenced code blocks and prose mentions never dispatch.
 */
export function extractRelatedIssueReferences(body, baseRef) {
  const explicit = new Map()
  const plain = new Map()
  const addPlain = refs => { for (const ref of refs) if (!plain.has(ref.key)) plain.set(ref.key, ref) }
  let fence = null
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = null
      continue
    }
    if (fence) continue
    const task = TASK_LIST_LINE_RE.exec(line)
    if (task) {
      const { ref, rest } = leadingRef(task[1], baseRef)
      if (ref) {
        if (!explicit.has(ref.key)) explicit.set(ref.key, { ...ref, relation: 'task-list' })
        addPlain(refsInText(rest, baseRef))
      } else {
        addPlain(refsInText(task[1], baseRef))
      }
      continue
    }
    const keyword = CHILD_KEYWORD_RE.exec(line)
    if (keyword) {
      const { refs, rest } = takeRefList(line.slice(keyword.index + keyword[0].length), baseRef)
      if (refs.length > 0) {
        for (const ref of refs) if (!explicit.has(ref.key)) explicit.set(ref.key, { ...ref, relation: 'child-keyword' })
        addPlain(refsInText(rest, baseRef))
        continue
      }
    }
    addPlain(refsInText(line, baseRef))
  }
  for (const key of explicit.keys()) plain.delete(key)
  return { explicit: [...explicit.values()], plain: [...plain.values()] }
}
/** True only when every start-related clause is an immediate, non-negated, non-conditional start. */
export function hasImmediateStartIntent(text) {
  const clauses = String(text ?? '').split(/[。！？!?\n，；,;]+/).map(item => item.trim()).filter(Boolean)
  const startClauses = clauses.filter(clause => START_RE.test(clause))
  return startClauses.length > 0 && startClauses.every(isImmediateStart)
}

function isImmediateStart(clause) {
  return START_RE.test(clause) && !CONDITIONAL_START_RE.test(clause) && !NEGATED_START_RE.test(clause)
}

function refFromMatch(match) {
  const number = normalizeNumber(match[3] ?? match[6])
  if (!number) return null
  return makeRef(match[1] ?? match[4], match[2] ?? match[5], number)
}

function matchDirectCommand(clause) {
  const trimmed = clause.trim()
  for (const re of [ZH_COMMAND_RE, ZH_COMBINED_COMMAND_RE, EN_COMMAND_RE]) {
    const match = re.exec(trimmed)
    if (match) {
      const ref = refFromMatch(match)
      if (ref) return { ref }
    }
  }
  return null
}

/**
 * Authorize only an explicit, direct single-issue command at the start of the message:
 *   接管 owner/repo#N [并开工]  |  请接管 https://github.com/owner/repo/issues/N
 *   take over owner/repo#N [and start]
 * Reported speech, conditional takeover, questions, multiple targets, or conflicting later clauses
 * never grant takeover or start authorization. Conditional/deferred start after a direct takeover
 * records takeover only.
 */
function parseScope(text, rootRef) {
  let rest = String(text ?? '')
  let onlyRefs = null
  let excludedRefs = null
  let parentOnly = false
  while (rest.length > 0) {
    const candidates = []
    const parent = PARENT_ONLY_RE.exec(rest)
    if (parent) candidates.push({ type: 'parent', index: parent.index, length: parent[0].length })
    const only = SCOPE_ONLY_RE.exec(rest)
    if (only) candidates.push({ type: 'only', index: only.index, length: only[0].length })
    const exclude = SCOPE_EXCLUDE_RE.exec(rest)
    if (exclude) candidates.push({ type: 'exclude', index: exclude.index, length: exclude[0].length })
    if (candidates.length === 0) break
    candidates.sort((a, b) => a.index - b.index || b.length - a.length)
    const next = candidates[0]
    if (TAKEOVER_VERB_RE.test(rest.slice(0, next.index)) || ARRANGE_CONFLICT_RE.test(rest.slice(0, next.index))) return { conflict: true }
    rest = rest.slice(next.index + next.length)
    if (next.type === 'parent') {
      if (parentOnly) return { error: '重复的主单限定' }
      parentOnly = true
      continue
    }
    const parsed = takeRefList(rest, rootRef)
    if (parsed.refs.length === 0) {
      return { error: next.type === 'only' ? '「只处理/仅」后缺少可解析的完整工单列表' : '「排除」后缺少可解析的完整工单列表' }
    }
    if (/^[\s,，、;；]*(?:#|[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+#)/.test(parsed.rest)) {
      return { error: '限定列表中存在损坏或无法解析的工单引用（需完整 owner/repo#N 或 #N）' }
    }
    if (next.type === 'only') {
      if (onlyRefs) return { error: '出现多个「只处理/仅」限定' }
      onlyRefs = parsed.refs
    } else {
      if (excludedRefs) return { error: '出现多个「排除」限定' }
      excludedRefs = parsed.refs
    }
    rest = parsed.rest
  }
  if (TAKEOVER_VERB_RE.test(rest) || ARRANGE_CONFLICT_RE.test(rest)) return { conflict: true }
  if (parentOnly && (onlyRefs || excludedRefs)) return { error: '「只接管主单」不能与子单列表同时使用' }
  if (parentOnly) return { scope: { mode: 'parent-only', references: [], excluded: [] } }
  if (onlyRefs) return { scope: { mode: 'only', references: onlyRefs, excluded: excludedRefs ?? [] } }
  if (excludedRefs) return { scope: { mode: 'exclude', references: [], excluded: excludedRefs } }
  return { scope: { mode: 'all', references: [], excluded: [] } }
}

function adjustActionOf(word) {
  const value = String(word ?? '').toLowerCase()
  if (/^(追加|增加|加入|纳入|增补|add|append)$/.test(value)) return 'append'
  if (/^(取消|移除|移出|撤下|撤销|cancel|remove|drop)$/.test(value)) return 'cancel'
  return 'modify'
}

/**
 * Authorize an explicit in-flight scope adjustment for one iteration root:
 *   <root owner/repo#N> 追加 #12 [#13] | 取消 #12 | 修改 #12 为 #14
 * Only a direct user command grants append/modify/cancel. Questions, conditions, negation,
 * reported speech, issue bodies and model-supplied arguments never authorize a change.
 */
export function analyzeScopeAdjustment(text, rootRef) {
  const raw = typeof text === 'string' ? text.trim() : ''
  const base = { kind: 'not-direct', operations: [], references: [] }
  if (!raw) return base
  if (/[？?]/.test(raw)) return { kind: 'discussion', operations: [], references: [] }
  if (TAKEOVER_VERB_RE.test(raw)) return { ...base, reason: '这是接管指令，不是调整在途范围' }
  if (ADJUST_CONDITIONAL_RE.test(raw)) return { ...base, reason: '条件、否定或转述语句不授权调整在途范围' }
  let rest = raw.replace(/^(?:请|麻烦|帮我|请帮我)\s*/, '').replace(ADJUST_PREFIX_RE, '')
  ANY_REF_RE.lastIndex = 0
  const rootMatch = ANY_REF_RE.exec(rest)
  if (!rootMatch || rootMatch.index !== 0) return { ...base, reason: `调整指令必须以迭代主单完整引用开头：${rootRef.key}` }
  let parsedRoot
  try { parsedRoot = parseIssueReference(rootMatch[0]) } catch { return { ...base, reason: '迭代主单必须使用完整 owner/repo#编号 或完整 GitHub 链接' } }
  if (parsedRoot.key !== rootRef.key) return { ...base, reason: `调整指令指向 ${parsedRoot.key}，与本次调用的迭代主单 ${rootRef.key} 不一致` }
  rest = rest.slice(rootMatch[0].length).replace(/^[\s：:，,；;。、]+/, '')
  const operations = []
  const targets = []
  const error = scopeError => ({ kind: 'scope-error', operations, references: targets, scopeError })
  while (rest.length > 0) {
    const actionMatch = ADJUST_ACTION_RE.exec(rest)
    if (!actionMatch) return error(`无法识别调整动作或存在多余内容：${rest.slice(0, 40)}`)
    const action = adjustActionOf(actionMatch[1])
    rest = rest.slice(actionMatch[0].length)
    if (action === 'modify') {
      const fromParsed = takeRefList(rest, rootRef)
      if (fromParsed.refs.length !== 1) return error('一次修改只接受一个原工单，格式：修改 A 为 B')
      rest = fromParsed.rest
      const toMatch = ADJUST_TO_RE.exec(rest)
      if (!toMatch) return error('修改需要写明替换后的工单，格式：修改 A 为 B')
      rest = rest.slice(toMatch[0].length)
      const toParsed = takeRefList(rest, rootRef)
      if (toParsed.refs.length !== 1) return error('修改需要且只需要一个替换后的工单，格式：修改 A 为 B')
      rest = toParsed.rest
      const pair = { from: fromParsed.refs[0], to: toParsed.refs[0] }
      if (pair.from.key === pair.to.key) return error('修改前后的工单相同，没有可执行的变更')
      operations.push({ action, pairs: [pair] })
      targets.push(pair.from, pair.to)
    } else {
      const parsed = takeRefList(rest, rootRef)
      if (parsed.refs.length === 0) return error(`「${actionMatch[1]}」后缺少可解析的完整工单列表`)
      rest = parsed.rest
      operations.push({ action, refs: parsed.refs })
      targets.push(...parsed.refs)
    }
    rest = rest.replace(/^[\s：:，,；;。、]+/, '')
  }
  if (operations.length === 0) return { ...base, reason: '没有可执行的调整动作' }
  const counts = new Map()
  for (const ref of targets) {
    if (ref.key === rootRef.key) return error('不能把迭代主单本身作为调整对象')
    counts.set(ref.key, (counts.get(ref.key) ?? 0) + 1)
  }
  const duplicate = [...counts].find(([, count]) => count > 1)
  if (duplicate) return error(`同一工单在一次调整中出现多次：${duplicate[0]}`)
  return { kind: 'adjustment', root: rootRef, operations }
}

export function analyzeUserInstruction(text) {
  const raw = typeof text === 'string' ? text : ''
  // A question mark makes the message an inquiry, never an authorization.
  if (/[？?]/.test(raw)) return { kind: 'discussion', references: [], startRequested: false }
  const sentences = raw.split(/[。！？!?\n]+/).map(s => s.trim()).filter(Boolean)
  const firstClauses = (sentences[0] ?? '').split(/[，；,;]+/).map(c => c.trim()).filter(Boolean)
  const command = matchDirectCommand(firstClauses[0] ?? '')

  if (!command) {
    const first = firstClauses[0] ?? ''
    if (/讨论|要不要|是否应该/.test(first)) return { kind: 'discussion', references: [], startRequested: false }
    const refs = extractReferences(first)
    return { kind: refs.length > 1 ? 'ambiguous' : 'not-direct', references: refs, startRequested: false }
  }

  // A limiting phrase must parse completely; a missing, damaged or ambiguous list never falls back to "all".
  const remainder = [
    ...firstClauses.slice(1),
    ...sentences.slice(1),
  ].join('，')
  const parsedScope = parseScope(remainder, command.ref)
  if (parsedScope.conflict) return { kind: 'conflict', references: [command.ref], startRequested: false }
  if (parsedScope.error) return { kind: 'scope-error', references: [command.ref], startRequested: false, scopeError: parsedScope.error }
  const scope = parsedScope.scope

  // Start is authorized only when every start-related clause in the message is an immediate
  // start command: one negated, conditional, or deferred clause keeps takeover only.
  const allClauses = sentences.flatMap(s => s.split(/[，；,;]+/)).map(c => c.trim()).filter(Boolean)
  const startClauses = allClauses.filter(c => START_RE.test(c))
  const startRequested = startClauses.length > 0 && startClauses.every(isImmediateStart)
  return { kind: 'takeover', references: [command.ref], startRequested, scope }
}

// Manager delegation / multi-issue instruction parsing (natural language single/multi/ordered/short repo refs).
// Only a direct, unambiguous, affirmative instruction returns a result; quotes, discussion,
// questions, negation, conditional/deferred takeover, unresolved/ambiguous short refs and
// scope conflicts all return null.
const MANAGER_QUOTE_OR_BLOCK_RE = /[""“”「」『』]|^\s*>|```|\`[^\`]*#\d+/m
const MANAGER_QUESTION_RE = /[？?]|(?:吗|呢|么)\s*[。.!！]?$|是否|要不要|能不能|可不可以|该不该|是不是|可否|能否|怎么样|如何|怎么看|你觉得|你认为|请问|\b(?:should|could|would|can|may|whether|what\s+about|how\s+about)\b/i
const MANAGER_REPORTED_OR_DISCUSSION_RE = /(?:他|她|它|他们|她们|有人|大家|别人|刚才|之前|上面|主管|用户|客户|甲方|同事|群里|文档里?|工单里?|issue里?)\s*(?:说|表示|提到|提议|建议|声称|写道|写着|回复|评论)|听说|据说|转述|引用|原话|讨论|聊聊|分析一下|评估一下|总结一下|看看.{0,12}(?:风险|情况|怎么样|方案|可行性)|说说|说一下|例如|比如|举例|示例|模板|文案|这样说|这样发|意思是|我打算|打算|准备|考虑(?:一下)?|先聊聊|example|suppose|\b(?:said|says|told|asked|reported|quoted?)\b/i
const MANAGER_CONDITIONAL_RE = /如果|假如|要是|若(?!干)|一旦|除非|只有|暂缓|暂时不|稍后|晚点|待会|回头|改天|明天|下周|下个月|以后|\b(?:if|unless|when|later|tomorrow|maybe|perhaps|once\s+(?:approved|confirmed|reviewed|merged|ready))\b/i
const MANAGER_NEGATED_ACTION_RE = /(?:不要|先不要|(?<!分)别|勿|无需|不用|不必|不需要|并非|不是要|没让|未让|先别|先不|暂不|暂时不|拒绝|取消|撤销|撤回|禁止|停止|不(?=(?:让|叫|由|交给|派给|委派|安排|通知|重新|再次|接管|处理|去做|做|执行|负责|跟进|启动(?!执行)|推进|交接|协商|动|碰)))\s*(?:让|叫|由|交给|派给|委派|安排|通知|Hive|hive|项目主管|主管|对应|各个?|仓库|负责人|owner|重新|再次|再|\s)*(?:接管|处理|去做|做|执行|负责|跟进|启动(?!执行)|推进|交接|协商|派发|安排|动|碰)|\b(?:do\s+not|don't|never)\s+(?:re-?take\s*over|retake|take\s*over|handle|assign|delegate|work|run|do|re-?arrange|re-?start|execute)\b/i
const MANAGER_SCOPE_CONFLICT_RE = /排除|除外|不纳入|不处理|不做|(?<!分)别做|不要做|跳过|取消|撤销|撤回|忽略|除了|顺便|仅限主单|只接管主单|不要碰|(?<!分)别碰|再说|待定|\b(?:exclude|except|skip|cancel|drop|remove|ignore|parent\s+only|root\s+only)\b/i
const MANAGER_PARALLEL_RE = /并行|同时(?:接管|开工|做|处理|执行|启动|推进)|\bparallel(?:ly)?\b/i
const MANAGER_ORDER_RE = /按(?:先后)?顺序|依序|依次|先后顺序|串行|先.{0,80}(?:完成后再|做完后再|结束后再|搞定后再|然后|再|接着)|完成后(?:再|接着|继续)?|做完后(?:再|接着|继续)?|结束后(?:再|接着|继续)?|搞定后(?:再|接着|继续)?|然后(?:再|接着|继续)?(?:做|处理|接管|启动|执行)|\bin\s+order\b|\bsequentially\b|\bfirst\b.{0,80}\bthen\b/i
const MANAGER_COMPLETION_SEQ_RE = /(?:完成后|做完后|结束后|搞定后)/
const MANAGER_ACTOR_DELEGATE_RE = /^(?:(?:请|麻烦|帮我|请帮我|直接|现在|立即|马上)\s*)*(?:让|叫|由|请|麻烦|(?:(?:重新|再次)\s*)?安排|委派|派|派给|交给|交由|通知)\s*(?:(?:Hive|hive|项目主管|空间总管|总管|主管|对应|各个?|各|相应|目标|相关|本|该|这(?:些|个|批)?)\s*(?:的\s*)?){0,4}(?:仓库)?(?:负责人|owner|Hive|hive)(?:\s*(?:们|去|来))?(?:\s*(?:按(?:先后)?顺序|依序|依次|串行|分别|并行|直接|立即|马上|现在|正式|重新|再次|先|一起|统一|全部))*(?:\s*(?:接管|开发|处理|跟进|负责|执行|启动|开工|安排|做|推进|完成))/i
const MANAGER_DIRECT_ORDER_RE = /^(?:(?:请|麻烦|帮我|请帮我|直接|现在|立即|马上)\s*)*(?:(?:重新\s*|再次\s*)?(?:按(?:先后)?顺序|依序|依次|串行)\s*(?:重新\s*|再次\s*)?(?:接管|处理|做|执行|开工|启动|安排|完成)|先\s*(?:重新\s*|再次\s*)?(?:做|处理|接管|执行|启动|开工|安排|完成))/i
const MANAGER_DIRECT_MULTI_TAKEOVER_RE = /^(?:(?:请|麻烦|帮我|请帮我|直接|现在|立即|马上)\s*)*(?:(?:(?:重新|再次)\s*(?:接管|开工|安排)|接管)(?:\s*(?:并|且)?\s*(?:重新\s*)?(?:开工|开始执行|开始开发|启动执行|立即执行))?|\b(?:re-?take\s*over|retake|take\s*over|takeover|re-?start|re-?arrange)\b)/i
const MANAGER_START_RE = /开工|负责人(?:去|来)?开发|开始执行|开始开发|启动执行|立即执行|直接执行|马上执行|开始做|立即做|直接做|马上做|开始处理|先做|再做|接着做|按(?:先后)?顺序做|依次做|依序做|开始|\b(?:re-?start|start|execute)\b/i
const MANAGER_NEGATED_START_RE = /(?:不要|先不要|(?<!分)别|勿|先别|暂不|先不|不能|不得|不|未|尚未|无需|不用)\s*(?:(?:重新|再次|再)\s*)?(?:开工|开始执行|开始开发|启动执行|启动|执行|开始)|只(?:重新)?接管不(?:重新)?开工|\b(?:do\s+not|don't|not|never)\s+(?:re-?start|start|execute)\b/i
const MANAGER_DEFERRED_START_RE = /(?:等|待|以后|之后|稍后|晚点|明天|下周|暂缓|才能).{0,12}(?:开工|开始执行|开始开发|启动执行|立即执行)|(?:开工|开始执行|开始开发|启动执行).{0,6}(?:再说|待定)|\b(?:later|tomorrow)\b.{0,12}\b(?:start|execute)\b/i
const MANAGER_UNSUPPORTED_URL_RE = /https?:\/\/(?!github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]+\/issues\/\d+(?!\d))[^\s]+\/issues\/\d+/i
const MANAGER_MALFORMED_TRIPLE_REF_RE = /(?<![A-Za-z0-9_./-])(?!github\.com\/)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+/i
const MANAGER_REF_RE = new RegExp(
  'https://github\\.com/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/([A-Za-z0-9_.-]+)/issues/(\\d+)(?!\\d)'
  + '|(?<![A-Za-z0-9_./-])(?:github\\.com/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/([A-Za-z0-9_.-]+)#(\\d+)(?!\\d)'
  + '|(?<![A-Za-z0-9_./-])([A-Za-z0-9][A-Za-z0-9_.-]*)\\s*#(\\d+)(?!\\d)'
  + '|(?<![A-Za-z0-9_./#-])#(\\d+)(?!\\d)',
  'g',
)
const MANAGER_DEFERRED_WAIT_RE = /等(?:一下|一会|会儿?|待|测试|审核|评审|验收|确认|批准|我|你|他|她|他们|通知|消息|回复|排期|明天|下周|下个月|以后|有空|空闲|晚点|稍后|发布|上线|合并|合入|部署|稳定)/
const MANAGER_DEFERRED_DELEGATE_RE = /(?:等|待).{0,20}(?:接管|处理|派|交|通知|负责|安排)/
const MANAGER_ONLY_SCOPE_RE = /(?:只|仅)\s*(?:重新\s*)?(?:接管|处理|做|执行|安排|负责)/
const MANAGER_EXPANSION_RE = /全部|所有|整批|另外|其他|其余|同时|再做|然后做|并(?:且)?\s*(?:接管|处理|做|执行|安排|负责)|\s+(?:和|及|与|以及)\s+|、/
const MANAGER_BOUND_REPO_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)$/
const MANAGER_ONLY_START_NEG_RE = /^只(?:重新)?接管不(?:重新)?开工$/
const MANAGER_CLAUSE_SPLIT_RE = /[。！？!?\n，；,;]+/

function buildBoundRepoIndex(boundRepos) {
  const index = new Map()
  const seenFull = new Set()
  for (const item of Array.isArray(boundRepos) ? boundRepos : []) {
    if (typeof item !== 'string') continue
    const cleaned = item.trim().replace(/^github\.com\//i, '')
    const match = MANAGER_BOUND_REPO_RE.exec(cleaned)
    if (!match) continue
    const owner = match[1]
    const repo = match[2]
    const fullKey = owner.toLowerCase() + '/' + repo.toLowerCase()
    if (seenFull.has(fullKey)) continue
    seenFull.add(fullKey)
    const shortKey = repo.toLowerCase()
    if (!index.has(shortKey)) index.set(shortKey, [])
    index.get(shortKey).push({ owner, repo })
  }
  return index
}

export function extractManagerReferences(text, boundRepos) {
  if (MANAGER_UNSUPPORTED_URL_RE.test(text) || MANAGER_MALFORMED_TRIPLE_REF_RE.test(text)) return null
  const index = buildBoundRepoIndex(boundRepos)
  const refs = []
  const seen = new Set()
  MANAGER_REF_RE.lastIndex = 0
  for (const match of text.matchAll(MANAGER_REF_RE)) {
    let ref = null
    if (match[1] && match[2] && match[3]) {
      const number = normalizeNumber(match[3])
      if (!number) return null
      ref = makeRef(match[1], match[2], number)
    } else if (match[4] && match[5] && match[6]) {
      const number = normalizeNumber(match[6])
      if (!number) return null
      ref = makeRef(match[4], match[5], number)
    } else if (match[7] && match[8]) {
      const number = normalizeNumber(match[8])
      if (!number) return null
      const name = match[7].toLowerCase()
      const candidates = index.get(name) ?? (name.includes('-')
        ? [...index].filter(([repo]) => repo.endsWith('-' + name)).flatMap(([, items]) => items)
        : [])
      if (candidates.length !== 1) return null
      ref = makeRef(candidates[0].owner, candidates[0].repo, number)
    } else if (match[9]) {
      // Bare #N carries no repository identity and is always ambiguous.
      return null
    }
    if (ref && !seen.has(ref.key)) {
      seen.add(ref.key)
      refs.push(ref)
    }
  }
  return refs
}

export function managerRequestAllowed(raw) {
  if (!raw) return false
  if (MANAGER_QUOTE_OR_BLOCK_RE.test(raw)) return false
  // Repository names such as example-labs or sample-if must not become intent words.
  raw = raw.replace(MANAGER_REF_RE, (match, urlOwner, _repo, _num, fullOwner) => urlOwner || fullOwner ? '#1' : match)
  if (MANAGER_QUESTION_RE.test(raw)) return false
  if (MANAGER_REPORTED_OR_DISCUSSION_RE.test(raw)) return false
  if (MANAGER_CONDITIONAL_RE.test(raw)) return false
  if (MANAGER_SCOPE_CONFLICT_RE.test(raw)) return false
  if (MANAGER_NEGATED_ACTION_RE.test(raw)) return false
  return true
}

function hasBadDeferredWait(text) {
  if (MANAGER_DEFERRED_WAIT_RE.test(text) || MANAGER_DEFERRED_DELEGATE_RE.test(text)) return true
  // Allow "等 <ref> 完成后再..." only when referencing an earlier ticket in the same sequence.
  for (const match of text.matchAll(/等([^。！？!?\n]+)/g)) {
    const rest = match[1]
    if (!/^(?:.{1,80}?)(?:完成后|做完后|结束后|搞定后)/.test(rest)) return true
  }
  return false
}

/**
 * Parse a natural-language manager instruction targeting one or more issues:
 * - "让 Hive 仓库负责人接管 owner/repo#24 并开工。"
 * - "让 Hive 对应仓库负责人按顺序接管并开工 owner/repo#24 和 owner/repo2#531。"
 * - "先做 x/y#24，完成后再做 x/z#531"
 * Short repo references ("repo #N" / "repo#N") resolve only when boundRepos (full
 * "owner/repo" strings) yields a unique match. Quotes, discussions, questions,
 * negations, conditional/deferred takeovers and scope conflicts return null.
 * Returns null or { references, ordered, startRequested }.
 */
export function analyzeManagerInstruction(text, boundRepos = [], defaultOrdered = false) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!managerRequestAllowed(raw)) return null

  const isActorDelegate = MANAGER_ACTOR_DELEGATE_RE.test(raw)
  const isDirectOrder = MANAGER_DIRECT_ORDER_RE.test(raw)
  const isDirectMulti = MANAGER_DIRECT_MULTI_TAKEOVER_RE.test(raw)
  if (!isActorDelegate && !isDirectOrder && !isDirectMulti) return null

  // Deferred start ("等下周再开工" / "等我确认再开工") after an explicit takeover keeps
  // takeover only (startRequested: false), matching analyzeUserInstruction. Any other
  // deferred wait condition rejects the whole instruction.
  const clauses = raw.split(MANAGER_CLAUSE_SPLIT_RE).map(item => item.trim()).filter(Boolean)
  for (const clause of clauses) {
    if (MANAGER_START_RE.test(clause) && MANAGER_DEFERRED_START_RE.test(clause) && !MANAGER_DEFERRED_DELEGATE_RE.test(clause)) {
      continue
    }
    if (hasBadDeferredWait(clause)) return null
  }

  const references = extractManagerReferences(raw, boundRepos)
  if (!references || references.length === 0) return null

  // Preserve existing single-issue #19 direct takeover path in analyzePlanInstruction.
  if (!isActorDelegate && !isDirectOrder && references.length < 2) return null

  // Completion sequencing ("完成后再做 ...") without a preceding ticket is incomplete.
  if (MANAGER_COMPLETION_SEQ_RE.test(raw) && references.length < 2) return null

  // Check ordering vs parallel conflicts.
  const wantsOrder = MANAGER_ORDER_RE.test(raw)
  const wantsParallel = MANAGER_PARALLEL_RE.test(raw)
  if (wantsOrder && wantsParallel) return null
  const ordered = references.length > 1 && (wantsOrder || (defaultOrdered && !wantsParallel))

  // Reject conflicting "只/仅" limiters combined with multi-ref or expansion phrases.
  if (MANAGER_ONLY_SCOPE_RE.test(raw) && !MANAGER_ONLY_START_NEG_RE.test(raw.replace(/[。！!.]$/, ''))) {
    if (references.length > 1 || MANAGER_EXPANSION_RE.test(raw)) return null
  }

  // Start is authorized only when every start-related clause is immediate and non-negated.
  const startClauses = clauses.filter(clause => MANAGER_START_RE.test(clause))
  const hasExplicitNegatedStart = clauses.some(clause => MANAGER_NEGATED_START_RE.test(clause))
  const startRequested = !hasExplicitNegatedStart
    && startClauses.length > 0
    && startClauses.every(clause => !MANAGER_NEGATED_START_RE.test(clause) && !MANAGER_DEFERRED_START_RE.test(clause))

  return { references, ordered, startRequested }
}

/**
 * Narrow recovery-authorization parser (T23). Only the CURRENT turn's real user
 * words count. A question, discussion, reported speech or any negated clause
 * never authorizes recovery. The action ceiling comes from the user's own
 * words: 恢复/检查现场 => inspect; an explicit 重投/补投 clause => redispatch;
 * an explicit 另开/新开会话 clause => reopen. The tool argument can lower the
 * action but never raise it. Exactly one full reference must appear and it must
 * equal the reference passed to the tool — the user can never be re-pointed at
 * another issue by parameters.
 */
// T58b / #81: a diagnostics retry draft may pin the exact failure identity it
// was generated for (kind|code|deliveryId + the trusted projection fingerprint)
// in a bounded trailing clause. It reuses existing failure identifiers only —
// no paths, session ids or credentials ever appear. The clause is optional and
// strictly additive: user words WITHOUT it parse exactly as before.
const DIAGNOSTIC_BASIS_PATTERN = /[（(]\s*诊断错误依据\s+([a-z-]+)\|([A-Z_]+)(?:\|([A-Za-z0-9._-]+))?\s+指纹\s+([0-9a-f]{16})\s*[）)]$/

export function analyzeRecoveryInstruction(text, ref) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (/[？?]/.test(raw) || /(吗|呢)\s*$/.test(raw.trim())) return { kind: 'discussion', reason: '提问不构成恢复授权', action: 'inspect', references: [] }
  if (/(他说|她说|他们说|请问|你觉得|你认为|建议要不要|要不要|是否应该|是否可以|听说)/.test(raw)) {
    return { kind: 'discussion', reason: '转述/征询不构成恢复授权', action: 'inspect', references: [] }
  }
  if (/(?:不要|别|不用|不必|先别|暂不|拒绝|取消).{0,8}(?:恢复|重投|补投|另开|新开|核查|检查)/.test(raw)) {
    return { kind: 'negated', reason: '指令包含否定子句', action: 'inspect', references: [] }
  }
  const references = extractReferences(raw)
  if (references.length !== 1) {
    return { kind: references.length === 0 ? 'not-direct' : 'ambiguous', reason: references.length === 0 ? '指令中没有完整工单引用' : '指令包含多张工单，恢复必须一次只针对一张', action: 'inspect', references }
  }
  if (references[0].key !== ref.key) {
    return { kind: 'mismatch', reason: '指令中的工单与参数不一致：' + references[0].key + ' ≠ ' + ref.key, action: 'inspect', references }
  }
  // 提取（并摘除）可选的诊断错误身份限定；带限定的指令只允许明确重投，
  // 由恢复入口在工单锁内复验，失配绝不退级为无限定自动重投。
  let errorBasis = null
  let commandSource = raw.replace(/[。！!.]$/, '')
  const basisMatch = DIAGNOSTIC_BASIS_PATTERN.exec(commandSource)
  if (basisMatch) {
    errorBasis = { kind: basisMatch[1], code: basisMatch[2], deliveryId: basisMatch[3] ?? null, fingerprint: basisMatch[4] }
    commandSource = commandSource.slice(0, basisMatch.index).trim()
  }
  const command = commandSource.replace(REF_PATTERN, '@issue')
  const base = /^(?:请帮我|请|麻烦|帮我)?\s*(?:恢复|核查|检查|核对)\s*@issue(?:\s*(?:的\s*)?(?:派单|现场))?(?:\s*(?:并|，|,)\s*(.+))?$/.exec(command)
  const nextAction = base?.[1] ?? ''
  const redispatch = /^(?:明确\s*)?(?:重投|重新投递|补投|再发一次)$/
  const reopen = /^(?:原会话\s*)?(?:另开|新开|换个)\s*(?:执行)?会话(?:\s*继续)?$/
  let action = null
  if ((base && nextAction === '') || /^(?:please\s+)?(?:recover|inspect)\s+@issue$/i.test(command)) action = 'inspect'
  else if (redispatch.test(nextAction) || /^(?:请\s*)?(?:重投|重新投递|补投)\s*@issue$|^@issue\s*重投$|^(?:please\s+)?redispatch\s+@issue$/i.test(command)) action = 'redispatch'
  else if (reopen.test(nextAction) || /^(?:请\s*)?(?:为\s*)?@issue\s*(?:另开|新开)\s*(?:执行)?会话$|^(?:please\s+)?reopen\s+@issue$/i.test(command)) action = 'reopen'
  if (action === null) return { kind: 'not-direct', reason: '需要完整、无附加条件的单工单恢复命令', action: 'inspect', references }
  if (errorBasis && action !== 'redispatch') {
    return { kind: 'not-direct', reason: '诊断错误限定只与明确重投一起使用；请重新下达明确指令', action: 'inspect', references }
  }
  return { kind: 'recovery', reason: null, action, references, errorBasis }
}
/** Read the latest real user message belonging to the current turn only (never across an earlier turn boundary). */
export const MANAGER_FOLLOWUP = /^\s*\[HIVE-(?:REPO-NOTE-(?:READY|FAILED)|DISPATCH-FAILURE)\]/

export async function readCurrentTurnUserEvidence(agent, { requireOpen = false, includeTime = false } = {}) {
  const events = await agent?.session?.readEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (requireOpen && event.type === 'turn/end') return { text: '', userSeq: null, turnSeq: null, turn: null }
    if (event.type === 'turn/start') return { text: '', userSeq: null, turnSeq: null, turn: null }
    if (event.type === 'user/message') {
      const message = event.data
      if (message?.role === 'user' && message?.source?.kind === 'user') {
        let turnStart = null
        for (let before = index - 1; before >= 0; before--) {
          if (events[before]?.type === 'turn/start') { turnStart = events[before]; break }
        }
        const text = (message.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
        if (MANAGER_FOLLOWUP.test(text)) break
        return {
          text,
          ...(includeTime ? { time: event.time } : {}),
          userSeq: Number.isSafeInteger(event.seq) ? event.seq : null,
          turnSeq: Number.isSafeInteger(turnStart?.seq) ? turnStart.seq : null,
          turn: Number.isSafeInteger(turnStart?.data?.turn) ? turnStart.data.turn : Number.isSafeInteger(message?.turn) ? message.turn : null,
        }
      }
    }
  }
  return { text: '', userSeq: null, turnSeq: null, turn: null }
}

export async function readCurrentTurnUserText(agent, { requireOpen = false } = {}) {
  return (await readCurrentTurnUserEvidence(agent, { requireOpen })).text
}

function normalizeLinkedIssue(node) {
  if (!node || typeof node !== 'object') return null
  const number = normalizeNumber(node.number)
  let ref = null
  if (typeof node.url === 'string') {
    try { ref = parseIssueReference(node.url) } catch { ref = null }
  }
  const title = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : null
  const state = node.state === 'CLOSED' ? 'CLOSED' : node.state === 'OPEN' ? 'OPEN' : null
  if (!ref) {
    // Never assume the base repository from a bare number: an incomplete gh node is a gap.
    return number ? { number, key: null, repoKey: null, owner: null, repo: null, url: null, title, state, missing: 'GitHub 节点缺少完整仓库身份' } : null
  }
  return {
    ...ref, title, state,
    ...(node.createdAt === undefined ? {} : { createdAt: typeof node.createdAt === 'string' ? node.createdAt : null }),
  }
}

function linkedCollection(value) {
  const nodes = Array.isArray(value?.nodes) ? value.nodes : []
  const items = nodes.map(normalizeLinkedIssue).filter(Boolean)
  const totalCount = Number.isSafeInteger(value?.totalCount) && value.totalCount >= 0 ? value.totalCount : items.length
  const endCursor = typeof value?.pageInfo?.endCursor === 'string' ? value.pageInfo.endCursor : null
  return {
    items, totalCount, truncated: totalCount > items.length || value?.pageInfo?.hasNextPage === true,
    pageInfo: { hasNextPage: value?.pageInfo?.hasNextPage === true, endCursor },
  }
}

function parsePullRequestUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.port || url.username || url.password) return null
  const match = /^\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/.exec(url.pathname)
  if (!match) return null
  const number = normalizeNumber(match[3])
  if (!number) return null
  const repoKey = `github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}`
  return { host: 'github.com', owner: match[1].toLowerCase(), repo: match[2].toLowerCase(), repoKey, number, url: `https://${repoKey}/pull/${number}` }
}

function pullRequestIdentity(node) {
  const fromUrl = parsePullRequestUrl(node?.url)
  const declaredNumber = normalizeNumber(node?.number)
  if (declaredNumber && fromUrl && declaredNumber !== fromUrl.number) return { error: 'PR 引用编号与链接不一致' }
  const number = declaredNumber ?? fromUrl?.number ?? null
  let repoKey = fromUrl?.repoKey ?? null
  const repository = node?.repository
  if (repository && typeof repository === 'object') {
    let full = null
    if (typeof repository.nameWithOwner === 'string' && repository.nameWithOwner.includes('/')) full = repository.nameWithOwner
    else if (typeof repository.owner?.login === 'string' && typeof repository.name === 'string') full = repository.owner.login + '/' + repository.name
    if (full) {
      const declaredKey = 'github.com/' + full.toLowerCase()
      if (repoKey && repoKey !== declaredKey) return { error: 'PR 引用的仓库与链接不一致' }
      repoKey = repoKey ?? declaredKey
    }
  }
  if (!number || !repoKey || !/^github\.com\/[^/]+\/[^/]+$/.test(repoKey)) return { error: 'PR 引用缺少可核实的仓库或编号' }
  const [, owner, repo] = repoKey.split('/')
  return { host: 'github.com', owner, repo, repoKey, number, url: fromUrl?.url ?? null }
}

async function enrichPullRequests({ references, exec, env, ghPath }) {
  const nodes = Array.isArray(references) ? references : []
  const results = []
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const identity = pullRequestIdentity(node)
    const fallback = {
      id: node.id === undefined || node.id === null ? null : String(node.id),
      number: normalizeNumber(node.number) ?? identity.number ?? null,
      url: identity.url ?? (typeof node.url === 'string' ? sanitizeRemoteUrl(node.url) : null),
      repoKey: identity.repoKey ?? null,
      state: null, merged: false, mergedAt: null, baseRefName: null, verified: false,
    }
    if (identity.error) { results.push({ ...fallback, error: identity.error }); continue }
    let response
    try {
      response = await exec(ghPath, ['pr', 'view', String(identity.number), '--repo', `${identity.host}/${identity.owner}/${identity.repo}`, '--json', 'number,state,mergedAt,baseRefName,url'], {
        env, timeout: 10_000, maxBuffer: 256 * 1024,
      })
    } catch {
      results.push({ ...fallback, error: '只读查询 PR 失败，身份或合入状态未核实' })
      continue
    }
    if (response?.code) {
      results.push({ ...fallback, error: `只读查询 PR 失败（gh 退出码 ${response.code}），身份或合入状态未核实` })
      continue
    }
    let parsed
    try { parsed = JSON.parse(String(response.stdout ?? '')) } catch { parsed = null }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      results.push({ ...fallback, error: '只读查询 PR 返回无效 JSON，身份或合入状态未核实' })
      continue
    }
    const resultNumber = normalizeNumber(parsed.number)
    const resultUrl = parsePullRequestUrl(parsed.url)
    if (!resultNumber || !resultUrl || resultNumber !== identity.number || resultUrl.repoKey !== identity.repoKey || resultUrl.number !== identity.number) {
      results.push({ ...fallback, error: 'PR 返回的仓库、编号或链接与引用身份不一致，拒绝采用' })
      continue
    }
    const state = typeof parsed.state === 'string' ? parsed.state.toUpperCase() : null
    const mergedAt = typeof parsed.mergedAt === 'string' && parsed.mergedAt ? parsed.mergedAt : null
    const baseRefName = typeof parsed.baseRefName === 'string' && parsed.baseRefName.trim() ? parsed.baseRefName.trim().replace(/^refs\/heads\//, '') : null
    if (!['OPEN', 'CLOSED', 'MERGED'].includes(state) || !baseRefName || (state === 'MERGED' && !mergedAt)) {
      results.push({ ...fallback, error: 'PR 状态、合并时间或目标分支未核实，拒绝采用' })
      continue
    }
    results.push({
      id: node.id === undefined || node.id === null ? null : String(node.id),
      number: resultNumber, url: resultUrl.url, repoKey: resultUrl.repoKey,
      state, merged: state === 'MERGED' && mergedAt !== null, mergedAt, baseRefName, verified: true,
    })
  }
  return results
}

/** Read one GitHub issue through the host-trusted gh CLI with sanitized credentials and redacted errors. */
export async function readGitHubIssue({ exec = execFileAsync, repoPath, originUrl = null, ref, env = process.env, ghPath = 'gh' }) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env, ghPath })
  if (helperConfigured && !route) {
    throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法只读查询工单。' + routeReason)
  }
  let response
  try {
    response = await exec(ghPath, ['issue', 'view', String(ref.number), '--repo', `${ref.host}/${ref.owner}/${ref.repo}`, '--json', ISSUE_JSON_FIELDS], {
      env: cleanEnv,
      timeout: 10_000,
      maxBuffer: 256 * 1024,
    })
  } catch (error) {
    const failure = classifyGithubFailure(error)
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    const wrapped = new IssueIntakeError('ISSUE_READ_FAILED', failure === 'unavailable'
      ? `GitHub 暂不可达（只读查询失败${code}）；已授权且上下文完整的本地工作可继续，新接管与远端操作等待重连。`
      : `只读查询 GitHub 工单失败${code}；请检查宿主 gh 只读登录状态与仓库权限。`)
    wrapped.githubState = failure
    wrapped.remoteUnavailable = failure === 'unavailable'
    const detail = [error?.message, error?.stderr].filter(value => typeof value === 'string').join('\n')
    if (failure === 'unavailable' || /rate limit|too many requests|\b429\b|timed? out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|http 50[234]|temporarily unavailable/i.test(detail)) {
      // Rate limits, timeouts and transport failures are not proof the issue is unreadable.
      wrapped.transientFailure = true
    }
    throw wrapped
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_READ_FAILED', `只读查询 GitHub 工单失败（gh 退出码 ${response.code}）。`)
  let parsed
  try { parsed = JSON.parse(String(response.stdout ?? '')) } catch {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '只读查询返回的工单数据不是有效 JSON。')
  }
  if (!parsed || parsed.number !== ref.number || typeof parsed.title !== 'string' || !parsed.title.trim() || !['OPEN', 'CLOSED'].includes(parsed.state)) {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '只读查询返回的工单编号、标题或状态与请求不一致。')
  }
  let canonicalUrl = ref.url
  if (typeof parsed.url === 'string' && parsed.url.trim()) {
    let candidate
    try {
      candidate = parseIssueReference(parsed.url)
    } catch {
      throw new IssueIntakeError('ISSUE_READ_INVALID', '只读查询返回的工单链接无效或与目标工单不一致。')
    }
    if (candidate.repoKey !== ref.repoKey || candidate.number !== ref.number) {
      throw new IssueIntakeError('ISSUE_READ_INVALID', '只读查询返回的工单链接与目标完整仓或编号不一致。')
    }
    canonicalUrl = sanitizeRemoteUrl(parsed.url)
  }
  const body = typeof parsed.body === 'string' ? parsed.body : ''
  const artifactMetadata = parseArtifactMetadata(body)
  const contentDigest = dependencyContentDigest({ title: parsed.title, body })
  const labels = Array.isArray(parsed.labels) ? parsed.labels.map(item => typeof item === 'string' ? item : item?.name).filter(name => typeof name === 'string' && name.length > 0) : []
  const subIssues = linkedCollection(parsed.subIssues)
  const blockedBy = linkedCollection(parsed.blockedBy)
  const dependencyConditions = parseDependencyConditions(body, { baseRef: ref, dependencies: blockedBy.items.map(item => item.key).filter(Boolean) })
  const stateReason = typeof parsed.stateReason === 'string' && parsed.stateReason.trim() ? parsed.stateReason.trim().toUpperCase() : null
  return {
    number: parsed.number,
    title: parsed.title.trim(),
    body,
    bodyExcerpt: body.length > MAX_BODY_EXCERPT ? `${body.slice(0, MAX_BODY_EXCERPT - 1)}…` : body,
    bodyTruncated: body.length > MAX_BODY_EXCERPT,
    state: parsed.state,
    stateReason,
    labels,
    url: canonicalUrl,
    author: typeof parsed.author?.login === 'string' ? parsed.author.login : null,
    ...(parsed.createdAt === undefined ? {} : { createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : null }),
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    closedAt: typeof parsed.closedAt === 'string' ? parsed.closedAt : null,
    subIssues: subIssues.items,
    subIssuesTotal: subIssues.totalCount,
    subIssuesTruncated: subIssues.truncated,
    subIssuesPageInfo: subIssues.pageInfo,
    blockedBy: blockedBy.items,
    blockedByTotal: blockedBy.totalCount,
    blockedByTruncated: blockedBy.truncated,
    closedByPullRequestsReferences: await enrichPullRequests({ references: parsed.closedByPullRequestsReferences, exec, env: cleanEnv, ghPath }),
    parent: normalizeLinkedIssue(parsed.parent),
    related: extractRelatedIssueReferences(body, ref),
    artifactDeclarations: artifactMetadata.declarations,
    artifactRequirements: artifactMetadata.requirements,
    dependencyConditions,
    contentDigest,
  }
}

/**
 * Read one page of native sub-issues. The ordinary issue view only carries the first
 * page, so continuing a large hierarchy needs the connection cursor. Each page stays
 * independently checkable; callers persist the cursor before advancing.
 */
export async function readGitHubSubIssuesPage({
  exec = execFileAsync, repoPath, originUrl = null, ref, after = null, first = 20,
  env = process.env, ghPath = 'gh',
}) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env, ghPath })
  if (helperConfigured && !route) {
    throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法只读查询工单。' + routeReason)
  }
  const pageSize = Math.max(1, Math.min(100, Number.isSafeInteger(first) ? first : 20))
  const query = `query($owner:String!,$repo:String!,$number:Int!,$first:Int!,$after:String){
  repository(owner:$owner,name:$repo){ issue(number:$number){ number updatedAt subIssues(first:$first,after:$after){
    totalCount pageInfo{hasNextPage endCursor} nodes{number title state url createdAt}
  } timelineItems(first:100,itemTypes:[SUB_ISSUE_ADDED_EVENT,SUB_ISSUE_REMOVED_EVENT]){
    pageInfo{hasNextPage endCursor} nodes{__typename ... on SubIssueAddedEvent{createdAt actor{login} subIssue{number url}} ... on SubIssueRemovedEvent{createdAt actor{login} subIssue{number url}}}
  } } }
}`
  const args = ['api', 'graphql', '-f', 'query=' + query, '-F', 'owner=' + ref.owner, '-F', 'repo=' + ref.repo,
    '-F', 'number=' + ref.number, '-F', 'first=' + pageSize]
  if (after) args.push('-F', 'after=' + after)
  let response
  try {
    response = await exec(ghPath, args, { env: cleanEnv, timeout: 10_000, maxBuffer: 512 * 1024 })
  } catch (error) {
    const failure = classifyGithubFailure(error)
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    const wrapped = new IssueIntakeError('ISSUE_READ_FAILED', `只读查询 GitHub 子单分页失败${code}；保留已保存的续取位置。`)
    wrapped.githubState = failure
    wrapped.remoteUnavailable = failure === 'unavailable'
    const detail = [error?.message, error?.stderr].filter(value => typeof value === 'string').join('\n')
    if (failure === 'unavailable' || /rate limit|too many requests|\b429\b|timed? out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|http 50[234]|temporarily unavailable/i.test(detail)) wrapped.transientFailure = true
    throw wrapped
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_READ_FAILED', `只读查询 GitHub 子单分页失败（gh 退出码 ${response.code}）。`)
  let parsed
  try { parsed = JSON.parse(String(response.stdout ?? '')) } catch { throw new IssueIntakeError('ISSUE_READ_INVALID', '只读子单分页返回的不是有效 JSON。') }
  const issue = parsed?.data?.repository?.issue
  if (!issue || issue.number !== ref.number || !issue.subIssues || !Number.isSafeInteger(issue.subIssues.totalCount) || issue.subIssues.totalCount < 0) {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '只读子单分页缺少一致的工单身份或总数。')
  }
  const nodes = Array.isArray(issue.subIssues.nodes) ? issue.subIssues.nodes : []
  const items = nodes.map(normalizeLinkedIssue).filter(Boolean)
  const pageInfo = {
    hasNextPage: issue.subIssues.pageInfo?.hasNextPage === true,
    endCursor: typeof issue.subIssues.pageInfo?.endCursor === 'string' ? issue.subIssues.pageInfo.endCursor : null,
  }
  if (pageInfo.hasNextPage && (!pageInfo.endCursor || pageInfo.endCursor === after)) {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '只读子单分页游标没有前进，停止以免重复读取。')
  }
  const parseTimeline = value => (value?.nodes ?? []).filter(event => event && typeof event === 'object'
    && /SubIssue(?:Added|Removed)Event/.test(String(event.__typename ?? '')))
    .map(event => ({ type: /Removed/i.test(event.__typename) ? 'removed' : 'added', createdAt: event.createdAt,
      actorLogin: typeof event.actor?.login === 'string' ? event.actor.login : null,
      subIssue: event.subIssue ? { number: event.subIssue.number, url: event.subIssue.url } : null }))
  const relationEvents = parseTimeline(issue.timelineItems)
  let historyTruncated = false
  let historyAfter = typeof issue.timelineItems?.pageInfo?.endCursor === 'string' && issue.timelineItems.pageInfo.endCursor
    ? issue.timelineItems.pageInfo.endCursor : null
  let historyMore = issue.timelineItems?.pageInfo?.hasNextPage === true
  // The first page is only a prefix of relationship history. Follow the event
  // cursor until complete; if it cannot be followed, mark it truncated so old
  // additions can never be mistaken for current relationship evidence.
  if (historyMore && !historyAfter) historyTruncated = true
  const historyQuery = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){ issue(number:$number){
    timelineItems(first:100,after:$after,itemTypes:[SUB_ISSUE_ADDED_EVENT,SUB_ISSUE_REMOVED_EVENT]){
      pageInfo{hasNextPage endCursor} nodes{__typename ... on SubIssueAddedEvent{createdAt actor{login} subIssue{number url}} ... on SubIssueRemovedEvent{createdAt actor{login} subIssue{number url}}}
    } } }
}`
  for (let historyPages = 0; historyMore && !historyTruncated; historyPages++) {
    if (historyPages >= 1000) { historyTruncated = true; break }
    let extra
    try {
      extra = await exec(ghPath, ['api', 'graphql', '-f', 'query=' + historyQuery,
        '-F', 'owner=' + ref.owner, '-F', 'repo=' + ref.repo, '-F', 'number=' + ref.number,
        '-F', 'after=' + historyAfter], { env: cleanEnv, timeout: 10_000, maxBuffer: 1024 * 1024 })
      if (extra?.code) { historyTruncated = true; break }
      extra = JSON.parse(String(extra?.stdout ?? ''))
    } catch { historyTruncated = true; break }
    const historyIssue = extra?.data?.repository?.issue
    if (!historyIssue || historyIssue.number !== ref.number || !Array.isArray(historyIssue.timelineItems?.nodes)) {
      historyTruncated = true; break
    }
    relationEvents.push(...parseTimeline(historyIssue.timelineItems))
    historyMore = historyIssue.timelineItems.pageInfo?.hasNextPage === true
    const nextAfter = typeof historyIssue.timelineItems.pageInfo?.endCursor === 'string'
      ? historyIssue.timelineItems.pageInfo.endCursor : null
    if (historyMore && (!nextAfter || nextAfter === historyAfter)) { historyTruncated = true; break }
    historyAfter = nextAfter
  }
  return { items, totalCount: issue.subIssues.totalCount, pageInfo,
    updatedAt: typeof issue.updatedAt === 'string' ? issue.updatedAt : null,
    relationEvents, relationHistoryTruncated: historyTruncated, relationHistoryComplete: !historyTruncated }
}

/** Preserve opaque numeric IDs exactly; JSON.parse would round integers above 2^53. */
function parseEventJson(text) {
  const preserved = String(text ?? '').replace(/\"id\"(\s*):(\s*)(-?\d+)/g, '"id"$1:$2"$3"')
  return JSON.parse(preserved)
}

/** Read only the close/reopen event actors of one issue through the host-trusted gh CLI. */
export async function readIssueCloseEvents({ exec = execFileAsync, repoPath, originUrl = null, ref, env = process.env, ghPath = 'gh' }) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env, ghPath })
  if (helperConfigured && !route) {
    throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法只读查询关单事件。' + routeReason)
  }
  const endpoint = `repos/${ref.owner}/${ref.repo}/issues/${ref.number}/events`
  let response
  try {
    response = await exec(ghPath, ['api', '--hostname', ref.host, endpoint, '--paginate', '--slurp'], {
      env: cleanEnv,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    })
  } catch (error) {
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    throw new IssueIntakeError('ISSUE_EVENTS_READ_FAILED', `只读查询工单关单事件失败${code}；请检查宿主 gh 只读登录状态与仓库权限。`)
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_EVENTS_READ_FAILED', `只读查询工单关单事件失败（gh 退出码 ${response.code}）。`)
  let parsed
  try { parsed = parseEventJson(response.stdout) } catch {
    throw new IssueIntakeError('ISSUE_EVENTS_READ_INVALID', '只读查询返回的关单事件不是有效 JSON。')
  }
  const pages = Array.isArray(parsed) ? parsed : []
  const events = (pages.every(Array.isArray) ? pages.flat() : pages)
    .filter(event => event && typeof event === 'object' && typeof event.event === 'string')
    .map(event => ({
      // Keep the native event ID as an opaque string: GitHub IDs are integers that can exceed
      // Number.MAX_SAFE_INTEGER, so never do arithmetic on them.
      id: event.id === undefined || event.id === null ? null : String(event.id),
      event: event.event,
      actorLogin: typeof event.actor?.login === 'string' ? event.actor.login : null,
      createdAt: typeof event.created_at === 'string' ? event.created_at : null,
    }))
  return events
}

/**
 * Write a formal child issue and link it as a native sub-issue of the parent.
 * Used only by an already-authorized owner split; never edits the parent title/body/acceptance.
 * Returns only identity facts; the caller re-reads the child through the normal read path.
 */
export async function createGitHubSubIssue({
  exec = execFileAsync, repoPath, originUrl = null, parentRef, title, body = '',
  env = process.env, ghPath = 'gh' } = {}) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: parentRef.host, originUrl, env, ghPath })
  if (helperConfigured && !route) {
    const error = new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法创建拆分后的正式子单。' + routeReason)
    error.preWrite = true
    throw error
  }
  const repo = `${parentRef.host}/${parentRef.owner}/${parentRef.repo}`
  let response
  try {
    response = await exec(ghPath, ['issue', 'create', '--repo', repo, '--title', String(title ?? ''), '--body', String(body ?? '')], {
      env: cleanEnv, timeout: 20_000, maxBuffer: 256 * 1024,
    })
  } catch (error) {
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    throw new IssueIntakeError('ISSUE_CREATE_FAILED', `创建拆分后的正式子单失败${code}；父单和已有范围未被修改。`)
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_CREATE_FAILED', `创建拆分后的正式子单失败（gh 退出码 ${response.code}）；父单未被修改。`)
  let childRef
  try {
    const created = parseIssueReference(String(response?.stdout ?? '').trim().split(/\s+/).find(token => /^https:\/\/github\.com\//.test(token)) ?? '')
    if (created.repoKey !== parentRef.repoKey || created.number === parentRef.number) throw new Error('wrong repository or parent issue')
    childRef = created
  } catch {
    throw new IssueIntakeError('ISSUE_CREATE_INVALID', '创建工单返回的链接无效、不属于原仓库或指向父单本身，未建立父子关系。')
  }
  const createdIssue = { ref: childRef, url: childRef.url }
  try {
    const { firstId: parentId, secondId: childId } = await fetchSameRepoIssueNodeIds({ exec, cleanEnv, ghPath, firstRef: parentRef, secondRef: childRef })
    const linkMutation = 'mutation($issueId:ID!,$subIssueId:ID!){addSubIssue(input:{issueId:$issueId,subIssueId:$subIssueId}){issue{number subIssues{totalCount}}}}'
    const linkResponse = await exec(ghPath, ['api', 'graphql', '-f', 'query=' + linkMutation, '-F', 'issueId=' + parentId, '-F', 'subIssueId=' + childId], {
      env: cleanEnv, timeout: 10_000, maxBuffer: 256 * 1024,
    })
    if (linkResponse?.code) throw new Error('gh exit ' + linkResponse.code)
    const linked = JSON.parse(String(linkResponse?.stdout ?? ''))
    if (Array.isArray(linked?.errors) && linked.errors.length > 0) {
      throw new Error(linked.errors.map(item => item?.message).filter(Boolean).join('; ') || 'addSubIssue GraphQL error')
    }
    if (!linked?.data?.addSubIssue?.issue) throw new Error('addSubIssue returned no issue')
  } catch (cause) {
    const detail = [cause?.stderr, cause?.message].filter(v => typeof v === 'string' && v.trim()).join(' ').replace(/\s+/g, ' ').trim().slice(0, 180)
    const error = new IssueIntakeError('ISSUE_SUBISSUE_LINK_FAILED', `正式子单 ${childRef.key} 已创建，但关联为原父单的原生子单失败；未把它纳入授权范围，需核对后重试。${detail ? '（' + detail + '）' : ''}`)
    error.createdIssue = createdIssue
    error.cause = cause
    throw error
  }
  return { ...createdIssue, linked: true, parentKey: parentRef.key }
}

async function fetchSameRepoIssueNodeIds({ exec, cleanEnv, ghPath, firstRef, secondRef }) {
  if (firstRef.repoKey !== secondRef.repoKey) throw new Error('cross-repo node id query forbidden')
  const idsQuery = 'query($owner:String!,$repo:String!,$issue:Int!,$sub:Int!){repository(owner:$owner,name:$repo){parent:issue(number:$issue){id} child:issue(number:$sub){id}}}'
  const idsResponse = await exec(ghPath, ['api', 'graphql', '-f', 'query=' + idsQuery, '-F', 'owner=' + firstRef.owner, '-F', 'repo=' + firstRef.repo, '-F', 'issue=' + firstRef.number, '-F', 'sub=' + secondRef.number], {
    env: cleanEnv, timeout: 10_000, maxBuffer: 256 * 1024,
  })
  if (idsResponse?.code) throw new Error('gh exit ' + idsResponse.code)
  const parsed = JSON.parse(String(idsResponse?.stdout ?? ''))
  const firstId = parsed?.data?.repository?.parent?.id
  const secondId = parsed?.data?.repository?.child?.id
  if (typeof firstId !== 'string' || !firstId || typeof secondId !== 'string' || !secondId) throw new Error('missing issue node ids')
  return { firstId, secondId }
}

/** Link an existing same-repository issue as a native sub-issue of parentRef without editing parent text. */
export async function linkGitHubSubIssue({
  exec = execFileAsync, repoPath, originUrl = null, parentRef, childRef, env = process.env, ghPath = 'gh',
} = {}) {
  if (!parentRef || !childRef || parentRef.repoKey !== childRef.repoKey || parentRef.number === childRef.number) {
    throw new IssueIntakeError('ISSUE_SUBISSUE_LINK_INVALID', '原生父子关联仅支持同仓不同工单。')
  }
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: parentRef.host, originUrl, env, ghPath })
  if (helperConfigured && !route) throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法建立原生父子关系。' + routeReason)
  try {
    const { firstId: parentId, secondId: childId } = await fetchSameRepoIssueNodeIds({ exec, cleanEnv, ghPath, firstRef: parentRef, secondRef: childRef })
    const linkMutation = 'mutation($issueId:ID!,$subIssueId:ID!){addSubIssue(input:{issueId:$issueId,subIssueId:$subIssueId}){issue{number subIssues{totalCount}}}}'
    const linkResponse = await exec(ghPath, ['api', 'graphql', '-f', 'query=' + linkMutation, '-F', 'issueId=' + parentId, '-F', 'subIssueId=' + childId], {
      env: cleanEnv, timeout: 10_000, maxBuffer: 256 * 1024,
    })
    if (linkResponse?.code) throw new Error('gh exit ' + linkResponse.code)
    const linked = JSON.parse(String(linkResponse?.stdout ?? ''))
    if (Array.isArray(linked?.errors) && linked.errors.length > 0) {
      throw new Error(linked.errors.map(item => item?.message).filter(Boolean).join('; ') || 'addSubIssue GraphQL error')
    }
    if (!linked?.data?.addSubIssue?.issue) throw new Error('addSubIssue returned no issue')
  } catch (error) {
    const wrapped = new IssueIntakeError('ISSUE_SUBISSUE_LINK_FAILED', `关联原生子单 ${childRef.key} 到 ${parentRef.key} 失败；未将其视为已完成关联。`)
    wrapped.cause = error
    throw wrapped
  }
  return { linked: true, parentKey: parentRef.key, childKey: childRef.key }
}

/** Add a native GitHub blocked-by dependency (issueRef is blocked by blockingRef). */
export async function addGitHubIssueDependency({
  exec = execFileAsync, repoPath, originUrl = null, issueRef, blockingRef, env = process.env, ghPath = 'gh',
} = {}) {
  if (!issueRef || !blockingRef || issueRef.repoKey !== blockingRef.repoKey || issueRef.number === blockingRef.number) {
    throw new IssueIntakeError('ISSUE_DEPENDENCY_LINK_INVALID', '原生阻塞依赖关联仅支持同仓不同工单。')
  }
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: issueRef.host, originUrl, env, ghPath })
  if (helperConfigured && !route) throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法建立原生阻塞依赖。' + routeReason)
  try {
    const { firstId: issueId, secondId: blockingIssueId } = await fetchSameRepoIssueNodeIds({ exec, cleanEnv, ghPath, firstRef: issueRef, secondRef: blockingRef })
    const mutation = 'mutation($issueId:ID!,$blockingIssueId:ID!){addBlockedBy(input:{issueId:$issueId,blockingIssueId:$blockingIssueId}){issue{number blockedBy{totalCount}} blockingIssue{number}}}'
    const response = await exec(ghPath, ['api', 'graphql', '-f', 'query=' + mutation, '-F', 'issueId=' + issueId, '-F', 'blockingIssueId=' + blockingIssueId], {
      env: cleanEnv, timeout: 10_000, maxBuffer: 256 * 1024,
    })
    if (response?.code) throw new Error('gh exit ' + response.code)
    const parsed = JSON.parse(String(response?.stdout ?? ''))
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      throw new Error(parsed.errors.map(item => item?.message).filter(Boolean).join('; ') || 'addBlockedBy GraphQL error')
    }
    if (!parsed?.data?.addBlockedBy?.issue || !parsed?.data?.addBlockedBy?.blockingIssue) throw new Error('addBlockedBy returned incomplete payload')
  } catch (error) {
    const wrapped = new IssueIntakeError('ISSUE_DEPENDENCY_LINK_FAILED', `为 ${issueRef.key} 建立前置阻塞依赖 ${blockingRef.key} 失败；未将其视为已完成依赖关联。`)
    wrapped.cause = error
    throw wrapped
  }
  return { linked: true, issueKey: issueRef.key, blockingKey: blockingRef.key }
}

/** Remove a native GitHub blocked-by dependency (issueRef is no longer blocked by blockingRef). */
export async function removeGitHubIssueDependency({
  exec = execFileAsync, repoPath, originUrl = null, issueRef, blockingRef, env = process.env, ghPath = 'gh',
} = {}) {
  if (!issueRef || !blockingRef || issueRef.repoKey !== blockingRef.repoKey || issueRef.number === blockingRef.number) {
    throw new IssueIntakeError('ISSUE_DEPENDENCY_UNLINK_INVALID', '移除原生阻塞依赖仅支持同仓不同工单。')
  }
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: issueRef.host, originUrl, env, ghPath })
  if (helperConfigured && !route) throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法移除原生阻塞依赖。' + routeReason)
  try {
    const { firstId: issueId, secondId: blockingIssueId } = await fetchSameRepoIssueNodeIds({ exec, cleanEnv, ghPath, firstRef: issueRef, secondRef: blockingRef })
    const mutation = 'mutation($issueId:ID!,$blockingIssueId:ID!){removeBlockedBy(input:{issueId:$issueId,blockingIssueId:$blockingIssueId}){issue{number blockedBy{totalCount}} blockingIssue{number}}}'
    const response = await exec(ghPath, ['api', 'graphql', '-f', 'query=' + mutation, '-F', 'issueId=' + issueId, '-F', 'blockingIssueId=' + blockingIssueId], {
      env: cleanEnv, timeout: 10_000, maxBuffer: 256 * 1024,
    })
    if (response?.code) throw new Error('gh exit ' + response.code)
    const parsed = JSON.parse(String(response?.stdout ?? ''))
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      throw new Error(parsed.errors.map(item => item?.message).filter(Boolean).join('; ') || 'removeBlockedBy GraphQL error')
    }
    if (!parsed?.data?.removeBlockedBy?.issue || !parsed?.data?.removeBlockedBy?.blockingIssue) throw new Error('removeBlockedBy returned incomplete payload')
  } catch (error) {
    const wrapped = new IssueIntakeError('ISSUE_DEPENDENCY_UNLINK_FAILED', `移除 ${issueRef.key} 对 ${blockingRef.key} 的前置阻塞依赖失败；未将其视为已解绑。`)
    wrapped.cause = error
    throw wrapped
  }
  return { unlinked: true, issueKey: issueRef.key, blockingKey: blockingRef.key }
}

/** Read one page of native blocking issues (downstream issues blocked by ref). */
export async function readGitHubBlockingIssuesPage({
  exec = execFileAsync, repoPath, originUrl = null, ref, after = null, first = 50,
  env = process.env, ghPath = 'gh',
} = {}) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env, ghPath })
  if (helperConfigured && !route) {
    throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法读取下游阻塞关系。' + routeReason)
  }
  const pageSize = Math.max(1, Math.min(100, Number.isSafeInteger(first) ? first : 50))
  const query = `query($owner:String!,$repo:String!,$number:Int!,$first:Int!,$after:String){
  repository(owner:$owner,name:$repo){ issue(number:$number){ number updatedAt blocking(first:$first,after:$after){
    totalCount pageInfo{hasNextPage endCursor} nodes{number title state url createdAt}
  } } }
}`
  const args = ['api', 'graphql', '-f', 'query=' + query, '-F', 'owner=' + ref.owner, '-F', 'repo=' + ref.repo,
    '-F', 'number=' + ref.number, '-F', 'first=' + pageSize]
  if (after) args.push('-F', 'after=' + after)
  let response
  try {
    response = await exec(ghPath, args, { env: cleanEnv, timeout: 10_000, maxBuffer: 512 * 1024 })
  } catch (error) {
    const failure = classifyGithubFailure(error)
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    const wrapped = new IssueIntakeError('ISSUE_READ_FAILED', `读取 GitHub 下游阻塞分页失败${code}；未改写下游依赖。`)
    wrapped.githubState = failure
    wrapped.remoteUnavailable = failure === 'unavailable'
    throw wrapped
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_READ_FAILED', `读取 GitHub 下游阻塞分页失败（gh 退出码 ${response.code}）。`)
  let parsed
  try { parsed = JSON.parse(String(response?.stdout ?? '')) } catch {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '下游阻塞分页返回的不是有效 JSON。')
  }
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    throw new IssueIntakeError('ISSUE_READ_FAILED', parsed.errors.map(item => item?.message).filter(Boolean).join('; ') || '下游阻塞分页返回 GraphQL 错误。')
  }
  const issue = parsed?.data?.repository?.issue
  if (!issue || issue.number !== ref.number || !issue.blocking || !Number.isSafeInteger(issue.blocking.totalCount) || issue.blocking.totalCount < 0) {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '下游阻塞分页缺少一致的工单身份或总数。')
  }
  const nodes = Array.isArray(issue.blocking.nodes) ? issue.blocking.nodes : []
  const items = nodes.map(normalizeLinkedIssue).filter(Boolean)
  const pageInfo = {
    hasNextPage: issue.blocking.pageInfo?.hasNextPage === true,
    endCursor: typeof issue.blocking.pageInfo?.endCursor === 'string' && issue.blocking.pageInfo.endCursor ? issue.blocking.pageInfo.endCursor : null,
  }
  if (pageInfo.hasNextPage && (!pageInfo.endCursor || pageInfo.endCursor === after)) {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '下游阻塞分页游标没有前进，停止以免漏读下游。')
  }
  return { items, totalCount: issue.blocking.totalCount, pageInfo }
}

/** Read one page of same-repository issues ordered newest-first for lost-receipt split reconciliation. */
export async function listGitHubRepoIssuesPage({
  exec = execFileAsync, repoPath, originUrl = null, ref, after = null, first = 50,
  env = process.env, ghPath = 'gh',
} = {}) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env, ghPath })
  if (helperConfigured && !route) throw new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法核对同仓既有工单。' + routeReason)
  const size = Number.isInteger(first) && first > 0 ? Math.min(first, 100) : 50
  const query = after
    ? 'query($owner:String!,$repo:String!,$first:Int!,$after:String!){repository(owner:$owner,name:$repo){issues(first:$first,after:$after,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{number title state url body createdAt parent{number url title state}}}}}'
    : 'query($owner:String!,$repo:String!,$first:Int!){repository(owner:$owner,name:$repo){issues(first:$first,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{number title state url body createdAt parent{number url title state}}}}}'
  const args = ['api', 'graphql', '-f', 'query=' + query, '-F', 'owner=' + ref.owner, '-F', 'repo=' + ref.repo, '-F', 'first=' + size]
  if (after) args.push('-F', 'after=' + after)
  let response
  try {
    response = await exec(ghPath, args, { env: cleanEnv, timeout: 10_000, maxBuffer: 1024 * 1024 })
  } catch (error) {
    const wrapped = new IssueIntakeError('ISSUE_READ_FAILED', '核对同仓工单分页失败，无法确认此前建单是否成功。')
    wrapped.cause = error
    throw wrapped
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_READ_FAILED', `核对同仓工单分页失败（gh 退出码 ${response.code}）。`)
  let parsed
  try { parsed = JSON.parse(String(response?.stdout ?? '')) } catch {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '核对同仓工单分页返回的不是有效 JSON。')
  }
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    throw new IssueIntakeError('ISSUE_READ_FAILED', parsed.errors.map(item => item?.message).filter(Boolean).join('; ') || '核对同仓工单分页返回 GraphQL 错误。')
  }
  const conn = parsed?.data?.repository?.issues
  if (!conn || !Array.isArray(conn.nodes)) {
    throw new IssueIntakeError('ISSUE_READ_INVALID', '核对同仓工单分页缺少有效 nodes 列表。')
  }
  const items = conn.nodes.map(node => {
    const normalized = normalizeLinkedIssue(node)
    if (!normalized || normalized.repoKey !== ref.repoKey) return null
    return {
      ...normalized,
      body: typeof node?.body === 'string' ? node.body : '',
      parent: normalizeLinkedIssue(node?.parent),
    }
  }).filter(Boolean)
  const pageInfo = {
    hasNextPage: conn.pageInfo?.hasNextPage === true,
    endCursor: typeof conn.pageInfo?.endCursor === 'string' && conn.pageInfo.endCursor ? conn.pageInfo.endCursor : null,
  }
  return { items, pageInfo }
}

/** Create one standalone issue in the explicitly named target repository with the host gh adapter. */
export async function createGitHubIssue({ exec = execFileAsync, repoPath, originUrl = null, ref, title, body = '', env = process.env, ghPath = 'gh' } = {}) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env, ghPath })
  if (helperConfigured && !route) {
    const error = new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法在目标仓创建正式工单。' + routeReason)
    error.preWrite = true
    throw error
  }
  const repo = `${ref.host}/${ref.owner}/${ref.repo}`
  let response
  try {
    response = await exec(ghPath, ['issue', 'create', '--repo', repo, '--title', String(title ?? ''), '--body', String(body ?? '')], {
      env: cleanEnv, timeout: 20_000, maxBuffer: 256 * 1024,
    })
  } catch (error) {
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    throw new IssueIntakeError('ISSUE_CREATE_FAILED', `创建目标仓正式工单失败${code}；回执不明，需核对目标仓是否已产生工单。`)
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_CREATE_FAILED', `创建目标仓正式工单失败（gh 退出码 ${response.code}）；回执不明，需核对目标仓是否已产生工单。`)
  let created
  try {
    created = parseIssueReference(String(response?.stdout ?? '').trim().split(/\s+/).find(token => /^https:\/\/github\.com\//.test(token)) ?? '')
    if (created.repoKey !== ref.repoKey) throw new Error('wrong repository')
  } catch {
    throw new IssueIntakeError('ISSUE_CREATE_INVALID', '创建目标仓工单返回的链接无效或不属于目标仓，回执不明，未纳入范围。')
  }
  return { ref: created, url: created.url, key: created.key }
}

/** Close one issue in its own repository with the host gh adapter. Callers must read back the issue state. */
export async function closeGitHubIssue({ exec = execFileAsync, repoPath, originUrl = null, ref, reason = null, env = process.env, ghPath = 'gh' } = {}) {
  const { env: cleanEnv, route, helperConfigured, reason: routeReason } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env, ghPath })
  if (helperConfigured && !route) {
    const error = new IssueIntakeError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法关闭原单。' + routeReason)
    error.preWrite = true
    throw error
  }
  const repo = `${ref.host}/${ref.owner}/${ref.repo}`
  const closeArgs = ['issue', 'close', String(ref.number), '--repo', repo]
  if (typeof reason === 'string' && reason.trim()) closeArgs.push('--reason', reason.trim())
  let response
  try {
    response = await exec(ghPath, closeArgs, { env: cleanEnv, timeout: 20_000, maxBuffer: 256 * 1024 })
  } catch (error) {
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    throw new IssueIntakeError('ISSUE_CLOSE_FAILED', `关闭原单失败${code}；回执不明，需核对原单状态。`)
  }
  if (response?.code) throw new IssueIntakeError('ISSUE_CLOSE_FAILED', `关闭原单失败（gh 退出码 ${response.code}）；回执不明，需核对原单状态。`)
  return { closed: true, ref }
}
