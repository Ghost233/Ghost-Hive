// #103 / #105: per-repo discovery and rule / specified-scope takeover.
// - discover-only (#103): records stable notice ids and injects non-waking
//   native notices; never takes over.
// - rules / all (#105): creates at most one zero-start-intent takeover per
//   matched open issue via intakeStore.takeOver. It never synthesizes a user
//   turn, never requests START, and never dispatches work. START is re-checked
//   by #104 startAuthorization and only verified from real native receipts.
// It never calls prompt or changes user config outside its own ledgers.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveManagerSession, nativeNoticeExists, attemptNoticeDelivery } from '../reminders.js'
import { summarizeDelivery } from '../execution.js'
import { resolveRepository, repositoryKey } from '../multi-repo.js'
import { majorFactsOf } from '../events.js'
import {
  evaluateDiscoverTakeoverPolicy, evaluateDiscoverTakeoverPolicySync,
  decisionStillAllows, resolveDiscoverTakeoverSnapshot, requireDiscoverTakeoverPolicyStore,
} from '../authorization/discover-takeover-policy.js'

export const DISCOVERY_LEDGER_VERSION = 1
export const DISCOVERY_FILE = 'discovery.json'
export const DISCOVERY_PREFIX = '[HIVE-DISCOVERY] '
export const DISCOVERY_SOURCE_KIND = 'hive-discovery'
export const DISCOVERY_MODES = ['off', 'discover-only', 'rules', 'all']
const MAX_UNAVAILABLE_ATTEMPTS = 5
const NEGATION_RE = /(?:不(?:要|用|为|开启|启用|打开|开放|关闭|停用)|勿|暂不|先不|别\s*(?:为|替|开|启|打))/
const DISCUSSION_RE = /(?:讨论|商量|要不要|是否应该|建议|认为|听说|他说|她说|转告|考虑|\?|？)/
const MODE_WORDS = {
  'discover-only': /(?:仅发现|只发现|发现通知|discover)/i,
  rules: /(?:按规则接管|规则接管|按规则匹配|规则匹配)/,
  all: /(?:指定范围全部接管|范围内全部接管|全部接管|全量接管|所有工单全部接管)/,
}
const OFF_WORDS = /(?:关闭|停用|禁用|关掉|disable|turn\s+off)/i
const OFF_NEGATED_RE = /(?:不要|别|不用|勿|暂不|先不)\s*(?:关闭|停用|禁用|取消|关掉)/

function nowIso(now) { return new Date(now()).toISOString() }
function discoveryId(spaceId, repoKey, number) { return `discovery:${spaceId}:${repoKey}#${number}` }
function blankDocument() { return { version: DISCOVERY_LEDGER_VERSION, spaces: {}, notices: [] } }

export function modeOf(entry) {
  if (!entry) return 'off'
  if (DISCOVERY_MODES.includes(entry.mode)) return entry.mode
  return entry.enabled === true ? 'discover-only' : 'off'
}

function normalizeLogin(value, label) {
  const text = typeof value === 'string' ? value.trim().replace(/^@/, '') : ''
  if (!text || /\s/.test(text)) throw new Error('DISCOVERY_INVALID_RULE：' + label + '必须是非空 GitHub 登录名。')
  return text.toLowerCase()
}

function normalizeLabels(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('DISCOVERY_INVALID_RULE：' + label + '必须是标签名数组。')
  const out = []
  for (const item of value) {
    const text = typeof item === 'string' ? item.trim() : ''
    if (!text || /[\r\n]/.test(text)) throw new Error('DISCOVERY_INVALID_RULE：' + label + '包含无效标签名。')
    if (!out.some(existing => existing.toLowerCase() === text.toLowerCase())) out.push(text)
  }
  return out
}

export function normalizeDiscoveryFilter(raw, label, { allowEmpty = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('DISCOVERY_INVALID_RULE：' + label + '必须是对象。')
  const allowed = new Set(['id', 'creator', 'includeLabels', 'excludeLabels'])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new Error('DISCOVERY_INVALID_RULE：' + label + '包含未知字段 ' + key + '。')
  const creator = raw.creator === undefined || raw.creator === null || raw.creator === '' ? null : normalizeLogin(raw.creator, label + ' 的创建者')
  const includeLabels = normalizeLabels(raw.includeLabels, label + ' 的包含标签')
  const excludeLabels = normalizeLabels(raw.excludeLabels, label + ' 的排除标签')
  if (!allowEmpty && !creator && includeLabels.length === 0 && excludeLabels.length === 0) {
    throw new Error('DISCOVERY_INVALID_RULE：' + label + '至少需要一个创建者或标签条件，避免无条件吞并。')
  }
  return { creator, includeLabels, excludeLabels }
}

export function normalizeDiscoveryRules(rules) {
  if (!Array.isArray(rules) || rules.length === 0) throw new Error('DISCOVERY_INVALID_RULE：规则接管至少需要一条规则。')
  const seen = new Set()
  return rules.map((rule, index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('DISCOVERY_INVALID_RULE：规则必须是对象。')
    const id = typeof rule.id === 'string' && rule.id.trim() !== '' ? rule.id.trim() : 'rule-' + (index + 1)
    if (id.length > 64 || seen.has(id)) throw new Error('DISCOVERY_INVALID_RULE：规则 ID 无效或重复：' + id)
    seen.add(id)
    return { id, ...normalizeDiscoveryFilter(rule, '规则 ' + id) }
  })
}

export function matchesDiscoveryFilter(filter, issue) {
  const labels = Array.isArray(issue?.labels)
    ? issue.labels.map(item => typeof item === 'string' ? item : item?.name).filter(name => typeof name === 'string').map(name => name.toLowerCase())
    : []
  const author = typeof issue?.author === 'string' ? issue.author.toLowerCase() : (typeof issue?.author?.login === 'string' ? issue.author.login.toLowerCase() : '')
  if (filter?.creator && author !== filter.creator) return false
  if ((filter?.excludeLabels ?? []).some(label => labels.includes(label.toLowerCase()))) return false
  if ((filter?.includeLabels ?? []).some(label => !labels.includes(label.toLowerCase()))) return false
  return true
}

/** Evaluate one issue against a repo's active non-notice mode. Removal of a label after takeover never reaches this point because existing intakes are skipped first. */
export function matchDiscoveryRule(entry, issue, addedLabels = null) {
  const eligible = filter => matchesDiscoveryFilter(filter, issue) && (addedLabels === null ||
    (filter.includeLabels ?? []).some(label => addedLabels.has(label.toLowerCase())))
  const mode = modeOf(entry)
  if (mode === 'rules') {
    for (const rule of entry.rules ?? []) {
      if (eligible(rule)) return { mode, ruleId: rule.id, matchedBy: 'rule' }
    }
    return null
  }
  if (mode === 'all') {
    const scope = entry.scope ?? { creator: null, includeLabels: [], excludeLabels: [] }
    return eligible(scope) ? { mode, ruleId: null, matchedBy: 'scope-all' } : null
  }
  return null
}

function validateDocument(raw) {
  if (!raw || raw.version !== DISCOVERY_LEDGER_VERSION || typeof raw.spaces !== 'object' || raw.spaces === null || Array.isArray(raw.spaces) || !Array.isArray(raw.notices)) {
    throw new Error('dsh-ghost-hive: unsupported discovery ledger format')
  }
  return raw
}

function escapeRegExp(value) { return String(value).replace(/[.*+?^()|[\]\\{}$]/g, '\\$&') }

function hasBoundedMention(text, token) {
  if (typeof token !== 'string' || token === '') return false
  const pattern = new RegExp('(?<![A-Za-z0-9_.-])' + escapeRegExp(token) + '(?![A-Za-z0-9_.-])', 'i')
  return pattern.test(text)
}

function repoShortKey(key) {
  const parts = String(key).split('/')
  return parts.length >= 3 ? parts.slice(1).join('/') : String(key)
}

// Every repo-like mention in the message must be the exact target repository:
// a longer/shorter suffix or prefix, a foreign host prefix (github.com.evil/...)
// or any second owner/repo mention rejects the whole instruction as ambiguous.
function analyzeRepoMentions(text, key) {
  const target = String(key).toLowerCase()
  const short = repoShortKey(target)
  let mentioned = false
  let foreign = false
  const domainRe = /([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,})\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/issues\/[0-9]+)?/gi
  let rest = text.replace(domainRe, (match, host, owner, repo) => {
    const full = (host + '/' + owner + '/' + repo).toLowerCase()
    if (full === target) { mentioned = true; return ' ' }
    foreign = true
    return ' '
  })
  const bareRe = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g
  rest = rest.replace(bareRe, (match) => {
    if (match.toLowerCase() === short) { mentioned = true; return ' ' }
    foreign = true
    return ' '
  })
  if (foreign) return { ok: false, mentioned: false, key: target }
  return { ok: mentioned, mentioned, key: target }
}

// Structured condition tokens: exclusion phrases are matched first as one unit so
// their inner 'label:' can never be misread as an include; creator logins stop at
// the first non-login character (alice2 is never alice); label values keep quoted
// spaces and bare punctuation boundaries.
const CONDITION_TOKEN_RE = /(?:排除|不含|exclude)\s*(?:(?:label|标签)\s*[:：]\s*|(?:label|标签)\s+|[:：]\s*)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s,，;；、]+))|(?:creator|author|创建者)\s*(?:(?:[:：]|是|为)\s*)?@?([A-Za-z0-9-]+)|(?:(包含|只包含|仅包含|只含|仅含|含|include)\s*)?(?:label|标签)\s*(?:[:：]\s*)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s,，;；、]+))/gi

function parseConditionTokens(text) {
  const tokens = []
  CONDITION_TOKEN_RE.lastIndex = 0
  let match
  while ((match = CONDITION_TOKEN_RE.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (match[4] !== undefined) tokens.push({ kind: 'creator', value: match[4], keyword: null, start, end })
    else if (match[1] !== undefined || match[2] !== undefined || match[3] !== undefined) tokens.push({ kind: 'exclude', value: match[1] ?? match[2] ?? match[3], keyword: null, start, end })
    else tokens.push({ kind: 'include', value: match[6] ?? match[7] ?? match[8], keyword: match[5] ?? null, start, end })
    if (match[0].length === 0) CONDITION_TOKEN_RE.lastIndex += 1
  }
  // An exclusion phrase continues over following bare labels joined only by
  // whitespace/list punctuation or additive conjunctions; switching back to an
  // include needs an explicit include keyword (包含/含/include).
  const CONTINUATION_RE = /^[\s,，、]*(?:以及|并且|还有|加上|和|与|及|且|并)?[\s,，、]*$/
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const current = tokens[index]
    const next = tokens[index + 1]
    if (current.kind !== 'exclude' || next.kind !== 'include' || next.keyword !== null) continue
    const gap = text.slice(current.end, next.start)
    if (CONTINUATION_RE.test(gap)) next.kind = 'exclude'
  }
  const leftover = text.replace(CONDITION_TOKEN_RE, ' ')
  return { tokens, leftover }
}

function filterFromTokens(tokens) {
  let creator = null
  const includeLabels = []
  const excludeLabels = []
  for (const token of tokens) {
    if (token.kind === 'creator') {
      const login = String(token.value).replace(/^@/, '').toLowerCase()
      if (!/^[a-z0-9-]+$/.test(login)) return null
      if (creator !== null && creator !== login) return null
      creator = login
    } else {
      const label = String(token.value).trim()
      if (!label) return null
      const bucket = token.kind === 'include' ? includeLabels : excludeLabels
      if (!bucket.some(existing => existing.toLowerCase() === label.toLowerCase())) bucket.push(label)
    }
  }
  if (includeLabels.some(label => excludeLabels.some(excluded => excluded.toLowerCase() === label.toLowerCase()))) return null
  return { creator, includeLabels, excludeLabels }
}

function sameLabelSet(left, right) {
  const a = new Set(left.map(value => String(value).trim().toLowerCase()))
  const b = new Set(right.map(value => String(value).trim().toLowerCase()))
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

function sameFilter(parsed, arg) {
  return parsed.creator === (arg.creator ?? null)
    && sameLabelSet(parsed.includeLabels, arg.includeLabels ?? [])
    && sameLabelSet(parsed.excludeLabels, arg.excludeLabels ?? [])
}

function stripScopeMentions(text, space, repoInfo) {
  let out = text
  for (const token of [space.name, space.id].filter(value => typeof value === 'string' && value !== '')) {
    out = out.replace(new RegExp('(?<![A-Za-z0-9_.-])' + escapeRegExp(token) + '(?![A-Za-z0-9_.-])', 'gi'), ' ')
  }
  const short = repoShortKey(repoInfo.key)
  const repoRe = new RegExp('(?<![A-Za-z0-9_.-])(?:' + escapeRegExp(repoInfo.key) + '|' + escapeRegExp(short) + ')(?![A-Za-z0-9_.-])', 'gi')
  out = out.replace(repoRe, ' ')
  out = out.replace(/\/issues\/[0-9]+/gi, ' ')
  return out
}

// Anything left after removing condition tokens, the exact space/repo mention,
// and recognized directive words/connectors makes the instruction ambiguous.
// Disjunctions (或/或者) and negations are deliberately not boilerplate.
function isBoilerplateOnly(leftover) {
  let text = leftover
  const patterns = [
    /https?:\/\/?/gi,
    /规则\s*(?:[0-9]+|[一二三四五六七八九十]+|[A-Za-z](?![A-Za-z0-9_]))\s*[:：]?/g,
    /(?<![A-Za-z0-9_])(?:rule|r)\s*[0-9]+(?![A-Za-z0-9_])/gi,
    /指定范围全部接管|范围内全部接管|所有工单全部接管|全量接管|全部接管/g,
    /按规则接管|规则接管|按规则匹配|规则匹配|按规则/g,
    /仅发现通知|仅发现|只发现|发现通知/g,
    /只接管不开工|只接管/g,
    /启用|开启|打开|开放|关闭|停用|禁用|关掉/g,
    /(?<![A-Za-z])(?:discover(?:\s+only)?|enable[ds]?|disable[ds]?|turn\s+on|turn\s+off|take\s*over|takeover|rules?|mode|space|repo(?:sitory)?|configure[ds]?|set|for|in|on|to|the|a|an|with|and|also|only|all|include[ds]?|including|exclude[ds]?|creator|author|labels?|issues?)(?![A-Za-z])/gi,
    /创建者|标签|排除|不含|包含|只含|仅含|含|规则|接管|匹配|通知|监听|轮询|空间|仓库|模式|配置|设置|修改|改为|切换为|切换成|调整为|调整成|进行|执行|一下|以及|并且|还有|另外|同时|加上|并|且|和|与|及|把|将|对|给|向|请|帮|麻烦|的|了|吧|是|为|只|仅|所有|全部|这些|其中|每个|每条|一个|单个|该|此/g,
  ]
  for (const pattern of patterns) text = text.replace(pattern, ' ')
  text = text.replace(/[\s，,。、；;：:！!？?（）()\[\]【】"“”'‘’<>《》\/\\|~—-]+/g, ' ')
  return text.trim() === ''
}

// Rules are separated by explicit numbered markers (规则1/规则一/规则A/r1/rule 1)
// or by ; / ； / newline. A single clause can never authorize two rule groups.
function splitRuleClauses(text) {
  const markerRe = /(?:规则\s*(?:[0-9]+|[一二三四五六七八九十]+|[A-Za-z](?![A-Za-z0-9_]))\s*[:：]?|(?<![A-Za-z0-9_])(?:rule|r)\s*[0-9]+(?![A-Za-z0-9_])\s*[:：]?)/gi
  return text.replace(markerRe, '\u0000').split(/[\u0000;；\n]+/).map(part => part.trim()).filter(part => part.length > 0)
}

function parseClause(rawClause, space, repoInfo) {
  const cleaned = stripScopeMentions(rawClause, space, repoInfo)
  const { tokens, leftover } = parseConditionTokens(cleaned)
  if (tokens.length === 0) return { empty: true, valid: isBoilerplateOnly(leftover), filter: null }
  const filter = filterFromTokens(tokens)
  if (!filter) return { empty: false, valid: false, filter: null }
  if (!isBoilerplateOnly(leftover)) return { empty: false, valid: false, filter: null }
  return { empty: false, valid: true, filter }
}

export function matchDiscoveryInstruction({ spaces = [] } = {}) {
  return ({ userText, spaceId, repoKey } = {}) => {
    const text = typeof userText === 'string' ? userText.trim() : ''
    if (!text || DISCUSSION_RE.test(text) || NEGATION_RE.test(text)) return null
    if (!/(?:仅发现|只发现|发现通知|discover)/i.test(text)) return null
    const enable = /(?:启用|开启|打开|开放|enable|turn\s+on)/i.test(text)
    const disable = /(?:关闭|停用|禁用|关掉|disable|turn\s+off)/i.test(text)
    if (enable === disable) return null
    const space = spaces.find(item => item?.id === spaceId)
    if (!space) return null
    if (!hasBoundedMention(text, space.id) && !hasBoundedMention(text, space.name)) return null
    let binding
    try { binding = resolveRepository(space, repoKey) } catch { return null }
    const key = repositoryKey(binding)
    const repoInfo = analyzeRepoMentions(text, key)
    if (!repoInfo.ok || !repoInfo.mentioned) return null
    return { enabled: enable, spaceId, repoKey: key }
  }
}

/**
 * Authorization for #105 mode switches. Only the CURRENT real user message can
 * configure a repo. Structured parser: every creator/include/exclude condition
 * is matched as an exact token with its direction, creator and repo mentions
 * require token boundaries, and multi-rule instructions need unambiguous
 * grouping. Any unparsed leftover, missing/inverted/extra condition, or foreign
 * space/repo host mention rejects the whole instruction without writes.
 */
export function matchDiscoveryModeInstruction({ spaces = [] } = {}) {
  return ({ userText, spaceId, repoKey, mode, rules, scope } = {}) => {
    const text = typeof userText === 'string' ? userText.trim() : ''
    if (!text || !DISCOVERY_MODES.includes(mode)) return null
    if (DISCUSSION_RE.test(text) || /(?:听说|他说|她说|他们说|据说|据报道|有人(?:说|提出)|转告|[\u4e00-\u9fa5A-Za-z]{1,8}说[:：]|\breportedly\b)/i.test(text)) return null
    // Structured protocol markers (e.g. copied from a body/comment or prompt text) are never natural mode instructions.
    if (/(?:\[hive\]|\bstartRequested\b|\bmode\s*[=：]|(?:^|[\s【\[])评论\s*[:：])/.test(text)) return null
    if (mode === 'off') {
      if (OFF_NEGATED_RE.test(text) || !OFF_WORDS.test(text)) return null
      if (!/(?:接管|发现|规则|监听|轮询|discover)/i.test(text)) return null
      if (rules !== undefined || scope !== undefined) return null
    } else {
      if (NEGATION_RE.test(text) || OFF_WORDS.test(text)) return null
      if (!MODE_WORDS[mode].test(text)) return null
      for (const other of ['discover-only', 'rules', 'all']) {
        if (other !== mode && MODE_WORDS[other].test(text)) return null
      }
      if (mode === 'rules') {
        if (scope !== undefined) return null
      } else if (mode === 'all') {
        if (rules !== undefined) return null
      } else if (rules !== undefined || scope !== undefined) return null
    }
    const space = spaces.find(item => item?.id === spaceId)
    if (!space) return null
    if (!hasBoundedMention(text, space.id) && !hasBoundedMention(text, space.name)) return null
    for (const other of spaces) {
      if (!other || other.id === space.id) continue
      if (hasBoundedMention(text, other.id) || hasBoundedMention(text, other.name)) return null
    }
    let binding
    try { binding = resolveRepository(space, repoKey) } catch { return null }
    const key = repositoryKey(binding)
    const repoInfo = analyzeRepoMentions(text, key)
    if (!repoInfo.ok || !repoInfo.mentioned) return null

    if (mode === 'off' || mode === 'discover-only') {
      const parsed = parseClause(text, space, repoInfo)
      if (!parsed.empty || !parsed.valid) return null
      return { mode, enabled: mode !== 'off', spaceId, repoKey: key }
    }
    if (mode === 'all') {
      let normalized
      try { normalized = normalizeDiscoveryFilter(scope ?? {}, '指定范围', { allowEmpty: true }) } catch { return null }
      const parsed = parseClause(text, space, repoInfo)
      if (parsed.empty) {
        if (!parsed.valid) return null
        if (!sameFilter({ creator: null, includeLabels: [], excludeLabels: [] }, normalized)) return null
      } else {
        if (!parsed.valid || !sameFilter(parsed.filter, normalized)) return null
      }
      return { mode, enabled: true, spaceId, repoKey: key }
    }
    let normalizedRules
    try { normalizedRules = normalizeDiscoveryRules(rules) } catch { return null }
    const parsedFilters = []
    for (const clause of splitRuleClauses(text)) {
      const parsed = parseClause(clause, space, repoInfo)
      if (parsed.empty) {
        if (!parsed.valid) return null
        continue
      }
      if (!parsed.valid) return null
      parsedFilters.push(parsed.filter)
    }
    if (parsedFilters.length !== normalizedRules.length) return null
    const used = new Array(normalizedRules.length).fill(false)
    for (const parsed of parsedFilters) {
      const index = normalizedRules.findIndex((rule, i) => !used[i] && sameFilter(parsed, rule))
      if (index < 0) return null
      used[index] = true
    }
    return { mode, enabled: true, spaceId, repoKey: key }
  }
}

export function discoveryEvents(document = {}) {
  const notices = Array.isArray(document?.notices) ? document.notices : []
  const seen = new Set()
  const events = []
  for (const notice of notices) {
    if (!notice || notice.status !== 'delivered' || typeof notice.id !== 'string' || notice.id === '' || seen.has(notice.id)) continue
    seen.add(notice.id)
    const issueKey = String(notice.repoKey) + '#' + Number(notice.number)
    const event = {
      id: notice.id,
      at: notice.deliveredAt ?? notice.createdAt ?? null,
      lane: 'major',
      type: 'discovered-issue',
      issueKey,
      repoKey: notice.repoKey,
      number: Number(notice.number),
      spaceId: notice.spaceId ?? null,
      spaceName: notice.spaceName ?? null,
      title: notice.title ?? issueKey,
      url: notice.url ?? null,
      sessionId: notice.sessionId ?? null,
      model: null,
      text: `发现外部新单 ${issueKey}：${notice.title ?? ''}（仅发现通知，未接管、未开工）`,
      evidence: { noticeId: notice.id, createdAt: notice.createdAt ?? null, discoveredAt: notice.deliveredAt ?? null, mode: 'discover-only' },
    }
    event.major = majorFactsOf(event)
    events.push(event)
  }
  return events
}

function spaceIsActive(space) {
  if (!space) return false
  const lifecycle = space.lifecycle?.state ?? 'active'
  return lifecycle === 'active'
}

export function createDiscoveryService({ stateDir, store, intakeStore, workspaceRegistry = null, adapter = null, now = () => Date.now(), nativeServices = () => ({}), startAuthorization: defaultStartAuthorization = null, executionStore: defaultExecutionStore = null, readEvents: defaultReadEvents = null, policyStore = null, authorizeDiscoverModel = null, authorizeTakeoverModel = null } = {}) {
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('dsh-ghost-hive: discovery requires a state directory')
  if (!store || typeof store.listSpaces !== 'function' || typeof store.getSpace !== 'function') throw new Error('dsh-ghost-hive: discovery requires the hive store')
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new Error('dsh-ghost-hive: discovery requires the intake store')
  if (policyStore) requireDiscoverTakeoverPolicyStore(policyStore)
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, DISCOVERY_FILE)
  let document = fs.existsSync(filePath) ? validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))) : blankDocument()
  const state = { epoch: 0, disposed: false, activeTick: null, inFlight: new Set() }

  function persist() {
    const temp = filePath + '.' + process.pid + '.' + randomUUID() + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  if (!fs.existsSync(filePath)) persist()

  function intakes() { return intakeStore.listTakeovers() ?? [] }
  function configOf(spaceId, repoKey) { return document.spaces?.[spaceId]?.repos?.[repoKey] ?? null }
  function boundRepository(space, repoKey) {
    if (!space) return null
    try {
      const binding = resolveRepository(space, repoKey)
      return repositoryKey(binding) === repoKey ? binding : null
    } catch { return null }
  }
  function authorizedSession(spaceId, agent) {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('DISCOVERY_NOT_AUTHORIZED：当前会话不是该空间已登记的授权主会话。')
    const check = resolveManagerSession({ spaceId, mainSessionId: sessionId }, intakes(), { store, workspaceRegistry })
    if (!check.ok) throw new Error('DISCOVERY_NOT_AUTHORIZED：当前会话不是该空间已登记的授权主会话。')
    return sessionId
  }

  function resolveBound(space, repoKey) {
    if (!space) throw new Error('DISCOVERY_SPACE_NOT_FOUND：空间不存在。')
    let binding
    try { binding = resolveRepository(space, repoKey) } catch (error) { throw new Error('DISCOVERY_REPO_UNBOUND：' + String(error?.message ?? error)) }
    return { binding, key: repositoryKey(binding) }
  }

  async function configure({ spaceId, repoKey, enabled, mode, rules, scope, agent } = {}) {
    if (state.disposed) throw new Error('DISCOVERY_DISPOSED')
    let nextMode = mode
    if (nextMode === undefined) {
      if (typeof enabled !== 'boolean') throw new Error('DISCOVERY_INVALID_ENABLED：enabled 必须是布尔值。')
      nextMode = enabled ? 'discover-only' : 'off'
    } else {
      if (!DISCOVERY_MODES.includes(nextMode)) throw new Error('DISCOVERY_INVALID_MODE：mode 必须是 ' + DISCOVERY_MODES.join(' / ') + '。')
      if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') throw new Error('DISCOVERY_INVALID_ENABLED：enabled 必须是布尔值。')
        if (enabled !== (nextMode !== 'off')) throw new Error('DISCOVERY_INVALID_MODE_CONFIG：enabled 与 mode 不一致。')
      }
      enabled = nextMode !== 'off'
    }
    const space = store.getSpace(spaceId)
    const sessionId = authorizedSession(spaceId, agent)
    const { binding, key } = resolveBound(space, repoKey)
    const existing = configOf(spaceId, key)
    if (!enabled && existing === null) throw new Error('DISCOVERY_NOT_ENABLED：该仓库尚未配置监听或接管。')
    const normalizedRules = nextMode === 'rules' ? normalizeDiscoveryRules(rules) : null
    const normalizedScope = nextMode === 'all' ? normalizeDiscoveryFilter(scope ?? {}, '指定范围', { allowEmpty: true }) : null
    if (nextMode !== 'rules' && rules !== undefined && rules !== null) throw new Error('DISCOVERY_INVALID_MODE_CONFIG：rules 仅用于 mode=rules。')
    if (nextMode !== 'all' && scope !== undefined && scope !== null) throw new Error('DISCOVERY_INVALID_MODE_CONFIG：scope 仅用于 mode=all。')
    const at = nowIso(now)
    const opensWindow = existing === null || modeOf(existing) === 'off'
    const next = {
      ...(opensWindow ? {} : existing),
      mode: nextMode,
      enabled: nextMode !== 'off',
      enabledAt: opensWindow ? at : (existing.enabledAt ?? at),
      windowId: opensWindow ? randomUUID() : (existing.windowId ?? randomUUID()),
      workspaceId: binding.workspaceId,
      updatedAt: at,
      configuredBy: sessionId,
    }
    if (normalizedRules) next.rules = normalizedRules
    else delete next.rules
    if (normalizedScope) next.scope = normalizedScope
    else delete next.scope
    document.spaces[spaceId] ??= { repos: {} }
    document.spaces[spaceId].repos[key] = next
    document.spaces[spaceId].updatedAt = at
    persist()
    return { spaceId, repoKey: key, displayRepository: binding.remote ? `${binding.remote.owner}/${binding.remote.repo}` : key, ...next }
  }

  function status({ spaceId } = {}) {
    const spaces = spaceId === undefined ? document.spaces : (document.spaces[spaceId] === undefined ? {} : { [spaceId]: document.spaces[spaceId] })
    const notices = spaceId === undefined ? document.notices : document.notices.filter(notice => notice.spaceId === spaceId)
    return { version: DISCOVERY_LEDGER_VERSION, spaces: structuredClone(spaces), notices: structuredClone(notices) }
  }

  function statusForViewer({ allowedSpaceIds = [] } = {}) {
    const allowed = allowedSpaceIds instanceof Set ? allowedSpaceIds : new Set(allowedSpaceIds)
    const spaces = Object.fromEntries(Object.entries(document.spaces).filter(([id]) => allowed.has(id)))
    const notices = document.notices.filter(notice => allowed.has(notice.spaceId))
    return { version: DISCOVERY_LEDGER_VERSION, spaces: structuredClone(spaces), notices: structuredClone(notices) }
  }

  function scanEligibility(spaceId, repoKey, capturedEntry, epoch) {
    if (state.disposed || state.epoch !== epoch) return { ok: false, stale: true, reason: '服务或数据代次已变化' }
    const entry = configOf(spaceId, repoKey)
    if (!entry?.enabled) return { ok: false, stale: true, reason: '发现开关已关闭' }
    if (!capturedEntry?.windowId || entry.windowId !== capturedEntry.windowId) return { ok: false, stale: true, reason: '发现启用窗口已更替' }
    if (modeOf(entry) !== modeOf(capturedEntry)) return { ok: false, stale: true, reason: '仓库监听模式已更替' }
    const space = store.getSpace(spaceId)
    if (!space) return { ok: false, stale: true, reason: '空间已移除或解绑' }
    if (!spaceIsActive(space)) return { ok: false, stale: true, reason: '空间已暂停或归档' }
    const binding = boundRepository(space, repoKey)
    if (!binding || (entry.workspaceId && binding.workspaceId !== entry.workspaceId)) return { ok: false, stale: true, reason: '来源仓库已解绑或绑定已变化' }
    return { ok: true, entry, space, binding }
  }

  function deliveryEligibility(notice) {
    if (state.disposed) return { ok: false, status: 'cancelled-disposed', reason: '服务已卸载' }
    const space = store.getSpace(notice.spaceId)
    if (!space) return { ok: false, status: 'cancelled-unbound', reason: '空间已移除或解绑' }
    if (!spaceIsActive(space)) return { ok: false, status: 'cancelled-paused', reason: '空间已暂停或归档' }
    const binding = boundRepository(space, notice.repoKey)
    if (!binding) return { ok: false, status: 'cancelled-unbound', reason: '来源仓库已解绑' }
    if (notice.workspaceId && binding.workspaceId !== notice.workspaceId) return { ok: false, status: 'cancelled-unbound', reason: '来源绑定工作区已变化' }
    const entry = configOf(notice.spaceId, notice.repoKey)
    if (!entry?.enabled) return { ok: false, status: 'cancelled-disabled', reason: '发现开关已关闭' }
    if (modeOf(entry) !== 'discover-only') return { ok: false, status: 'cancelled-disabled', reason: '仓库已切换到非仅发现模式' }
    if (entry.workspaceId && binding.workspaceId !== entry.workspaceId) return { ok: false, status: 'cancelled-unbound', reason: '来源绑定已变化' }
    if (!entry.windowId || notice.windowId !== entry.windowId) return { ok: false, status: 'cancelled-window-changed', reason: '旧启用窗口的请求已失效' }
    if (!Number.isFinite(Date.parse(entry.enabledAt)) || !Number.isFinite(Date.parse(notice.createdAt)) || Date.parse(notice.createdAt) <= Date.parse(entry.enabledAt)) return { ok: false, status: 'cancelled-window-changed', reason: '该单不在当前启用窗口内' }
    const currentIntakes = intakes()
    const mains = new Set(currentIntakes.filter(item => item?.spaceId === notice.spaceId && typeof item.mainSessionId === 'string' && item.mainSessionId !== '').map(item => item.mainSessionId))
    if (mains.size === 0) return { ok: false, status: 'unavailable', reason: '空间没有已登记的主会话' }
    if (!mains.has(notice.sessionId)) return { ok: false, status: 'cancelled-manager-changed', reason: '主管会话已更替，旧请求不再投递' }
    if (mains.size > 1) return { ok: false, status: 'unavailable', reason: '空间主会话登记不唯一' }
    if (currentIntakes.some(item => item?.repoKey === notice.repoKey && Number(item?.number) === Number(notice.number))) return { ok: false, status: 'cancelled-managed', reason: '工单已被接管，不再作为外部新单通知' }
    const check = resolveManagerSession({ spaceId: notice.spaceId, mainSessionId: notice.sessionId }, currentIntakes, { store, workspaceRegistry })
    if (!check.ok) return { ok: false, status: 'unavailable', reason: String(check.reason) }
    return { ok: true, sessionId: notice.sessionId }
  }

  function isEligibleForInject(notice, epoch, sessionId) {
    if (state.disposed || state.epoch !== epoch || !document.notices.includes(notice) || notice.status !== 'sending') return false
    const current = deliveryEligibility(notice)
    return current.ok && current.sessionId === sessionId
  }

  async function reconcileSending(epoch) {
    const native = nativeServices() ?? {}
    let changed = false
    for (const notice of [...document.notices]) {
      if (notice.status !== 'sending' || state.inFlight.has(notice)) continue
      const found = await nativeNoticeExists(notice.sessionId, notice.id, { prefix: DISCOVERY_PREFIX, sourceKind: DISCOVERY_SOURCE_KIND, idField: 'noticeId', sessionController: native.sessionController ?? null })
      if (state.disposed || state.epoch !== epoch || !document.notices.includes(notice) || notice.status !== 'sending') return
      if (found === true) {
        notice.status = 'delivered'
        notice.deliveredAt = notice.deliveredAt ?? nowIso(now)
        notice.lastError = null
      } else {
        notice.status = 'pending'
        notice.lastError = '发送回执未知；已根据恢复核对重新安排投递'
      }
      changed = true
    }
    if (changed && !state.disposed && state.epoch === epoch) persist()
  }

  async function deliverPending(epoch) {
    const native = nativeServices() ?? {}
    let delivered = 0
    for (const notice of [...document.notices]) {
      if (state.disposed || state.epoch !== epoch) break
      if (!document.notices.includes(notice)) continue
      if (notice.status !== 'pending' && notice.status !== 'unavailable' && notice.status !== 'unsupported') continue
      if ((notice.status === 'unavailable' || notice.status === 'unsupported') && (notice.attempts ?? 0) >= MAX_UNAVAILABLE_ATTEMPTS) continue
      const eligible = deliveryEligibility(notice)
      if (!eligible.ok) {
        if (eligible.status === 'unavailable') {
          notice.status = 'unavailable'
          notice.attempts = (notice.attempts ?? 0) + 1
        } else {
          notice.status = eligible.status
        }
        notice.lastError = eligible.reason
        persist()
        continue
      }
      const sessionId = eligible.sessionId
      const payload = { noticeId: notice.id, text: `发现外部新单 ${notice.repoKey}#${notice.number}：${notice.title}。仅发现通知，未接管、未开工。`, repoKey: notice.repoKey, issueKey: notice.repoKey + '#' + notice.number, number: notice.number, title: notice.title, url: notice.url, spaceId: notice.spaceId }
      const envelope = DISCOVERY_PREFIX + JSON.stringify(payload)
      const summary = `发现外部新单 ${notice.repoKey}#${notice.number}：${notice.title}（仅发现通知，未接管或开工）`
      notice.status = 'sending'
      notice.attempts = (notice.attempts ?? 0) + 1
      notice.lastAttemptAt = nowIso(now)
      state.inFlight.add(notice)
      persist()
      const result = await attemptNoticeDelivery({
        sessionId, envelope, summary, agents: native.agents ?? null, sessionController: native.sessionController ?? null,
        sourceKind: DISCOVERY_SOURCE_KIND, canInject: () => isEligibleForInject(notice, epoch, sessionId),
      })
      state.inFlight.delete(notice)
      if (state.disposed) break
      if (state.epoch !== epoch || !document.notices.includes(notice)) break
      if (result.status === 'delivered') {
        notice.status = 'delivered'
        notice.deliveredAt = nowIso(now)
        notice.lastError = null
        delivered += 1
      } else if (result.status === 'cancelled-disabled') {
        const after = deliveryEligibility(notice)
        notice.status = after.ok ? 'cancelled-disabled' : after.status
        notice.lastError = after.ok ? (result.error ?? '投递前复核未通过') : after.reason
      } else {
        notice.status = result.status === 'pending' || result.status === 'unsupported' || result.status === 'unavailable' ? result.status : 'unavailable'
        notice.lastError = result.error ?? null
      }
      persist()
    }
    return delivered
  }

  async function tick() {
    if (state.disposed) return { checked: 0, discovered: 0, delivered: 0, taken: 0, results: [] }
    if (state.activeTick !== null) return state.activeTick
    const epoch = state.epoch
    const stale = () => state.disposed || state.epoch !== epoch
    const promise = (async () => {
      let checked = 0
      let discovered = 0
      let taken = 0
      const results = []
      await reconcileSending(epoch)
      if (stale()) return { checked, discovered, delivered: 0, taken, results }
      for (const [spaceId, spaceConfig] of Object.entries(document.spaces)) {
        if (stale()) return { checked, discovered, delivered: 0, taken, results }
        const spaceAtStart = store.getSpace(spaceId)
        if (!spaceAtStart || !spaceIsActive(spaceAtStart)) continue
        for (const [repoKey, capturedEntry] of Object.entries(spaceConfig.repos ?? {})) {
          if (stale()) return { checked, discovered, delivered: 0, taken, results }
          if (capturedEntry?.enabled !== true) continue
          const before = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
          if (!before.ok) {
            if (!before.stale && configOf(spaceId, repoKey)?.windowId === capturedEntry.windowId) {
              const entry = configOf(spaceId, repoKey)
              entry.lastOutcome = 'unbound'
              entry.lastError = 'DISCOVERY_REPO_UNBOUND：来源已不再绑定到该空间，跳过'
            }
            results.push({ spaceId, repoKey, ok: false, error: before.reason })
            continue
          }
          // #184/#106: the independent discover action policy is checked BEFORE any
          // remote read. Explicit forbid/tightening blocks the network call entirely;
          // only the untouched factory default global manual honors per-repo config.
          let discoverDecision = null
          const discoverDefaultReason = modeOf(before.entry) !== 'off' ? 'per-repo-discovery-config' : null
          if (policyStore) {
            discoverDecision = await evaluateDiscoverTakeoverPolicy({
              store: policyStore, action: 'discover', repoKey, issueKey: null, spaceId,
              authorizeModel: authorizeDiscoverModel, defaultRepoAuthorization: discoverDefaultReason,
              evidence: { trigger: 'discovery-poll', spaceId, repoKey, mode: modeOf(before.entry) },
            })
            if (!scanEligibility(spaceId, repoKey, capturedEntry, epoch).ok) continue
            if (discoverDecision.effect !== 'allow') {
              before.entry.lastError = 'DISCOVERY_POLICY_DENIED：当前 discover 动作策略未授权读取远端（' + discoverDecision.reason + '）。'
              before.entry.lastOutcome = 'policy-denied'
              results.push({ spaceId, repoKey, ok: false, policyDenied: true, reason: discoverDecision.reason, error: before.entry.lastError })
              continue
            }
          }
          checked += 1
          if (!adapter || typeof adapter.listIssues !== 'function') {
            before.entry.lastError = 'DISCOVERY_ADAPTER_UNAVAILABLE：GitHub 轮询不可用'
            results.push({ spaceId, repoKey, ok: false, error: before.entry.lastError })
            continue
          }
          let issues
          try {
            issues = await adapter.listIssues(repoKey, { spaceId, enabledAt: before.entry.enabledAt, mode: modeOf(before.entry) })
          } catch (error) {
            if (stale()) return { checked, discovered, delivered: 0, taken, results }
            const afterError = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
            if (!afterError.ok) { results.push({ spaceId, repoKey, ok: false, stale: true, error: afterError.reason }); continue }
            const message = String(error?.message ?? error).slice(0, 500)
            afterError.entry.lastError = message
            afterError.entry.lastOutcome = error?.code === 'DISCOVERY_RATE_LIMITED' ? 'rate-limited' : 'error'
            afterError.entry.lastScannedAt = nowIso(now)
            results.push({ spaceId, repoKey, ok: false, error: message })
            continue
          }
          if (stale()) return { checked, discovered, delivered: 0, taken, results }
          const after = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
          if (!after.ok) { results.push({ spaceId, repoKey, ok: false, stale: true, error: after.reason }); continue }
          // Re-check after the async remote read: policy tightening while the read
          // was in flight must prevent any discovery/notice/takeover write.
          if (policyStore && !decisionStillAllows(discoverDecision, {
            store: policyStore, action: 'discover', repoKey, issueKey: null, spaceId, defaultRepoAuthorization: discoverDefaultReason,
          })) {
            after.entry.lastError = 'DISCOVERY_POLICY_CHANGED：远端读取返回后 discover 动作策略已变化，本次不写入发现结果。'
            after.entry.lastOutcome = 'policy-denied'
            results.push({ spaceId, repoKey, ok: false, policyDenied: true, reason: 'policy-changed', error: after.entry.lastError })
            continue
          }
          if (!Array.isArray(issues)) issues = []
          const activeMode = modeOf(after.entry)
          const issueStillAllowed = issueKey => {
            if (!policyStore) return true
            if (!discoverDecision || discoverDecision.effect !== 'allow') return false
            let snap
            try {
              snap = resolveDiscoverTakeoverSnapshot({ store: policyStore, action: 'discover', repoKey, issueKey, spaceId })
            } catch { return false }
            if (snap.revision !== discoverDecision.policyRevision || snap.forbidden) return false
            if (discoverDecision.reason === 'model-approved') {
              return snap.mode === 'model' || snap.mode === 'full' || (snap.mode === 'allowlist' && snap.allowlistMatch.hit)
            }
            try {
              return evaluateDiscoverTakeoverPolicySync({
                store: policyStore, action: 'discover', repoKey, issueKey, spaceId, defaultRepoAuthorization: discoverDefaultReason,
              }).effect === 'allow'
            } catch { return false }
          }
          const takeoverDefaultReason = activeMode === 'rules' || activeMode === 'all' ? 'per-repo-takeover-config' : null
          let added = 0
          if (activeMode === 'discover-only') {
            const enabledAtMs = Date.parse(after.entry.enabledAt)
            const knownIntakes = intakes()
            for (const issue of issues) {
              const number = Number(issue?.number)
              if (!Number.isSafeInteger(number) || number <= 0) continue
              const createdAtMs = Date.parse(issue?.createdAt)
              if (!Number.isFinite(enabledAtMs) || !Number.isFinite(createdAtMs) || createdAtMs <= enabledAtMs) continue
              if (issue.state && String(issue.state).toLowerCase() !== 'open') continue
              if (knownIntakes.some(intake => intake?.repoKey === repoKey && Number(intake?.number) === number)) continue
              if (!issueStillAllowed(repoKey + '#' + number)) continue
              const id = discoveryId(spaceId, repoKey, number)
              if (document.notices.some(notice => notice.id === id)) continue
              document.notices.push({ id, spaceId, spaceName: after.space.name ?? null, repoKey, number, title: String(issue.title ?? ''), url: typeof issue.url === 'string' ? issue.url : null, createdAt: new Date(createdAtMs).toISOString(), discoveredAt: nowIso(now), status: 'pending', sessionId: after.entry.configuredBy, attempts: 0, lastError: null, windowId: after.entry.windowId, workspaceId: after.binding.workspaceId })
              added += 1
              discovered += 1
            }
            after.entry.lastScannedAt = nowIso(now)
            after.entry.lastOutcome = added > 0 ? 'new' : 'no-change'
            after.entry.lastError = null
            results.push({ spaceId, repoKey, ok: true, listed: issues.length, added })
          } else {
            // Rules / specified-scope-all takeover (#105) + trigger watching (#152):
            // Old issues require a matching addition since enable. Use native label
            // events until an issue has a persisted baseline, then compare locally.
            if (typeof intakeStore.takeOver !== 'function') {
              after.entry.lastError = 'DISCOVERY_INTAKE_UNAVAILABLE：接管台账不支持写入。'
              after.entry.lastOutcome = 'error'
              persist()
              results.push({ spaceId, repoKey, ok: false, error: after.entry.lastError })
              continue
            }
            const shortKey = repoKey.replace(/^github\.com\//, '')
            const keyParts = shortKey.split('/')
            const owner = after.binding.remote?.owner ?? keyParts[0]
            const repo = after.binding.remote?.repo ?? keyParts[1]
            const prevObserved = after.entry.observed && typeof after.entry.observed === 'object' && !Array.isArray(after.entry.observed) ? after.entry.observed : {}
            const nextObserved = { ...prevObserved }
            const enabledAtMs = Date.parse(after.entry.enabledAt)
            let takenHere = 0
            let eventRateLimited = false
            let closedSkipped = 0
            let unmatchedSkipped = 0
            let failed = 0
            let policySkipped = 0
            for (const raw of issues) {
              const liveCheck = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
              if (!liveCheck.ok) { results.push({ spaceId, repoKey, ok: false, stale: true, error: liveCheck.reason }); break }
              if (policyStore && !decisionStillAllows(discoverDecision, {
                store: policyStore, action: 'discover', repoKey, issueKey: null, spaceId, defaultRepoAuthorization: discoverDefaultReason,
              })) { results.push({ spaceId, repoKey, ok: false, policyDenied: true, stale: true, reason: 'policy-changed' }); break }
              const number = Number(raw?.number)
              if (!Number.isSafeInteger(number) || number <= 0) continue
              if (raw?.repoKey && String(raw.repoKey).replace(/^github\.com\//, '') !== shortKey) continue
              if (!issueStillAllowed(repoKey + '#' + number)) { policySkipped += 1; continue }
              const currentLabels = Array.isArray(raw.labels)
                ? raw.labels.map(item => typeof item === 'string' ? item : item?.name).filter(name => typeof name === 'string' && name.trim() !== '').map(name => name.trim())
                : []
              const observedUpdatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt !== '' ? raw.updatedAt : nowIso(now)
              if (raw?.state && String(raw.state).toLowerCase() !== 'open') {
                closedSkipped += 1
                nextObserved[number] = { labels: currentLabels, updatedAt: observedUpdatedAt }
                continue
              }
              // Idempotence is checked against the LIVE intake ledger on every
              // item so duplicate hits, concurrent scans and later label changes
              // can never create a second ownership record. Already-managed issues
              // keep their ownership even when labels are removed.
              if (intakes().some(intake => intake?.repoKey === repoKey && Number(intake?.number) === number)) {
                nextObserved[number] = { labels: currentLabels, updatedAt: observedUpdatedAt }
                continue
              }
              let match = matchDiscoveryRule(after.entry, raw)
              const createdAtMs = Date.parse(raw.createdAt)
              const isNewIssue = Number.isFinite(enabledAtMs) && Number.isFinite(createdAtMs) && createdAtMs > enabledAtMs
              if (match && !isNewIssue) {
                const prev = prevObserved[number]
                let added = []
                if (Array.isArray(prev?.labels)) {
                  const known = new Set(prev.labels.map(label => label.toLowerCase()))
                  added = currentLabels.filter(label => !known.has(label.toLowerCase()))
                } else if (Date.parse(raw.updatedAt) > enabledAtMs && typeof adapter.addedLabelsSince === 'function' &&
                    matchDiscoveryRule(after.entry, raw, new Set(currentLabels.map(label => label.toLowerCase())))) {
                  if (eventRateLimited) continue
                  // An edit alone cannot distinguish a newly labeled issue from matching stock.
                  try {
                    added = await adapter.addedLabelsSince(repoKey, number, after.entry.enabledAt)
                  } catch (error) {
                    failed += 1
                    after.entry.lastError = String(error?.message ?? error).slice(0, 500)
                    eventRateLimited = error?.code === 'DISCOVERY_RATE_LIMITED'
                    continue // Leave this issue unobserved so a later scan retries the event read.
                  }
                  const current = scanEligibility(spaceId, repoKey, capturedEntry, epoch)
                  if (!current.ok || current.entry !== after.entry) break
                  if (!issueStillAllowed(repoKey + '#' + number)) { policySkipped += 1; continue }
                  if (intakes().some(row => row?.repoKey === repoKey && Number(row.number) === number)) continue
                }
                match = matchDiscoveryRule(after.entry, raw, new Set(added.map(label => label.toLowerCase())))
              }
              if (!match) {
                unmatchedSkipped += 1
                nextObserved[number] = { labels: currentLabels, updatedAt: observedUpdatedAt }
                continue
              }
              const body = typeof raw.body === 'string' ? raw.body : ''
              const labels = currentLabels
              const url = typeof raw.url === 'string' && raw.url !== '' ? raw.url : `https://github.com/${shortKey}/issues/${number}`
              const ref = { host: 'github.com', owner, repo, number, repoKey, key: `${repoKey}#${number}`, url }
              if (policyStore) {
                // #184/#105/#106 independent takeover action check: per-repo rules/scope
                // and policy must BOTH allow; forbidden/failed/uncertain never creates records.
                const takeoverDecision = await evaluateDiscoverTakeoverPolicy({
                  store: policyStore, action: 'takeover', repoKey, issueKey: ref.key, spaceId,
                  authorizeModel: authorizeTakeoverModel, defaultRepoAuthorization: takeoverDefaultReason,
                  evidence: { trigger: 'discovery', spaceId, repoKey, mode: activeMode, ruleId: match.ruleId ?? null, matchedBy: match.matchedBy, issueKey: ref.key },
                })
                if (!scanEligibility(spaceId, repoKey, capturedEntry, epoch).ok) break
                if (!issueStillAllowed(ref.key)) { policySkipped += 1; continue }
                if (takeoverDecision.effect !== 'allow' || !decisionStillAllows(takeoverDecision, {
                  store: policyStore, action: 'takeover', repoKey, issueKey: ref.key, spaceId, defaultRepoAuthorization: takeoverDefaultReason,
                })) {
                  policySkipped += 1
                  after.entry.lastError = 'DISCOVERY_TAKEOVER_POLICY_DENIED：工单未获 takeover 动作策略允许，未产生接管记录（' + takeoverDecision.reason + '）。'
                  continue
                }
              }
              const issue = {
                number,
                title: String(raw.title ?? ''),
                body,
                bodyExcerpt: body.length > 4000 ? body.slice(0, 3999) + '…' : body,
                bodyTruncated: body.length > 4000,
                state: 'OPEN',
                stateReason: null,
                labels,
                url,
                author: typeof raw.author === 'string' ? raw.author : (raw.author?.login ?? null),
                updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt !== '' ? raw.updatedAt : (typeof raw.createdAt === 'string' && raw.createdAt !== '' ? raw.createdAt : nowIso(now)),
                closedAt: null,
              }
              try {
                const result = intakeStore.takeOver({
                  space: after.space, ref, issue,
                  sessionId: after.entry.configuredBy, model: null,
                  startRequested: false, startSource: null, claimMainSession: false,
                  origin: { kind: 'discovery', mode: activeMode, ruleId: match.ruleId ?? null, matchedBy: match.matchedBy },
                })
                if (result?.created) {
                  added += 1
                  taken += 1
                  takenHere += 1
                }
                nextObserved[number] = { labels: currentLabels, updatedAt: observedUpdatedAt }
              } catch (error) {
                failed += 1
                // Keep the previous observed labels on write failure so the next
                // tick still sees the label addition and retries cleanly.
                after.entry.lastError = String(error?.message ?? error).slice(0, 500)
              }
            }
            after.entry.observed = nextObserved
            after.entry.baselineAt = after.entry.baselineAt ?? nowIso(now)
            after.entry.lastScannedAt = nowIso(now)
            after.entry.lastOutcome = failed > 0 ? 'error' : (takenHere > 0 ? 'taken' : (policySkipped > 0 ? 'policy-denied' : 'no-change'))
            if (failed === 0 && (takenHere > 0 || policySkipped === 0)) after.entry.lastError = null
            results.push({ spaceId, repoKey, ok: failed === 0, listed: issues.length, added, taken: takenHere, skipped: { closed: closedSkipped, unmatched: unmatchedSkipped, policyDenied: policySkipped }, ...(failed > 0 || (policySkipped > 0 && takenHere === 0) ? { error: after.entry.lastError } : {}) })
          }
        }
      }
      if (stale()) return { checked, discovered, delivered: 0, taken, results }
      persist()
      const delivered = await deliverPending(epoch)
      return { checked, discovered, delivered, taken, results }
    })()
    state.activeTick = promise
    try { return await promise } finally { if (state.activeTick === promise) state.activeTick = null }
  }

  function clearAll() {
    state.epoch += 1
    state.activeTick = null
    state.inFlight.clear()
    document = blankDocument()
    persist()
  }

  function dispose() {
    if (state.disposed) return
    state.disposed = true
    state.activeTick = null
    let changed = false
    for (const notice of document.notices) {
      if (!state.inFlight.has(notice)) continue
      notice.status = 'cancelled-disposed'
      notice.lastError = '服务已卸载，取消在途通知'
      changed = true
    }
    state.inFlight.clear()
    if (changed) persist()
  }

  function inboxSnapshot({ allowedSpaceIds = [] } = {}) {
    return statusForViewer({ allowedSpaceIds })
  }
  /**
   * Separate START gate for a taken-over issue (#105). Rule/scope takeover only
   * creates an intake with startIntent.requested=false; START then requires the
   * real startAuthorization service (native user turn + policy). When START has
   * run, the execution receipt is verified against the native session log via
   * deliveryId/rpcId — never inferred from ledger text alone.
   */
  async function startStatus({ spaceId, repoKey, number, startAuthorization = defaultStartAuthorization, executionStore = defaultExecutionStore, readEvents = defaultReadEvents } = {}) {
    const key = Number(number)
    const canonicalRepo = typeof repoKey === 'string' && repoKey.startsWith('github.com/') ? repoKey : ('github.com/' + repoKey)
    const record = (intakes() ?? []).find(item => (spaceId == null || item?.spaceId === spaceId) && item?.repoKey === canonicalRepo && Number(item?.number) === key)
    if (!record) throw new Error('DISCOVERY_NOT_TAKEN_OVER：该工单尚未被接管。')
    repoKey = canonicalRepo
    const issueKey = `${repoKey}#${key}`
    const verifyReceipt = async () => {
      if (!executionStore) return { status: 'unchecked', verified: false, reason: 'execution-store-unavailable' }
      const execution = typeof executionStore.getByIssue === 'function'
        ? executionStore.getByIssue(repoKey, key)
        : (typeof executionStore.list === 'function' ? executionStore.list().find(item => item?.issueKey === issueKey || (item?.repoKey === repoKey && Number(item?.number) === key)) : null)
      if (!execution) return { status: 'not-started', verified: false, reason: 'no-execution-record' }
      const deliveries = Array.isArray(execution.deliveries) ? execution.deliveries : []
      const delivery = [...deliveries].reverse().find(item => item?.id && (item.status === 'accepted' || item.status === 'observed' || item.status === 'unknown'))
      if (!delivery) return { status: 'unverified', verified: false, reason: 'no-accepted-delivery', executionId: execution.id ?? null, executionStatus: execution.status ?? null }
      const deliverySessionId = delivery.sessionId ?? execution.sessionId
      if (typeof readEvents !== 'function' || !deliverySessionId) return { status: 'unverified', verified: false, reason: 'native-log-unavailable', deliveryId: delivery.id, executionId: execution.id ?? null }
      let events
      try { events = await readEvents(deliverySessionId) } catch { return { status: 'unverified', verified: false, reason: 'native-log-unreadable', deliveryId: delivery.id, executionId: execution.id ?? null } }
      if (!Array.isArray(events)) return { status: 'unverified', verified: false, reason: 'native-log-unreadable', deliveryId: delivery.id, executionId: execution.id ?? null }
      const summary = summarizeDelivery(events, delivery.id)
      if (!summary) return { status: 'unverified', verified: false, reason: 'native-delivery-not-found', deliveryId: delivery.id, executionId: execution.id ?? null, sessionId: deliverySessionId }
      return { status: 'observed', verified: true, deliveryId: delivery.id, executionId: execution.id ?? null, sessionId: deliverySessionId, userSeq: summary.userSeq, turn: summary.turn, endKind: summary.endKind, endedAt: summary.endedAt, provider: summary.provider, model: summary.model }
    }
    if (!startAuthorization || typeof startAuthorization.evaluate !== 'function') {
      return { issueKey, startAuthorized: false, effect: 'deny', reason: 'start-authorization-unavailable', startIntentRequested: record.startIntent?.requested === true, receipt: await verifyReceipt() }
    }
    const decision = await startAuthorization.evaluate(record, { readOnly: true })
    return {
      issueKey,
      startAuthorized: decision.effect === 'allow',
      effect: decision.effect,
      reason: decision.reason,
      policyRevision: decision.policyRevision ?? null,
      startIntentRequested: record.startIntent?.requested === true,
      sourceEvidence: decision.evidence?.source ?? null,
      receipt: await verifyReceipt(),
    }
  }
  return { configure, tick, status, statusForViewer, inboxSnapshot, startStatus, clearAll, dispose }
}

export { createGhDiscoveryAdapter } from './gh.js'
export function startDiscoveryLoop(service, { intervalMs = 60_000 } = {}) {
  if (!service || typeof service.tick !== 'function') throw new Error('discovery loop requires a discovery service')
  const period = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.max(10, intervalMs) : 60_000
  const timer = setInterval(() => { service.tick().catch(() => {}) }, period)
  timer.unref?.()
  return { intervalMs: period, stop() { clearInterval(timer) } }
}
export default createDiscoveryService
