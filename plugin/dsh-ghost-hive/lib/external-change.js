import { createHash } from 'node:crypto'

const MAX_DIFF_LINES = 2000
const MAX_DIFF_CELLS = 4_000_000
const MAX_PAIR_WORK = 50_000
const MAX_ITEMS = 40
const MAX_COMPARE_LENGTH = 600
const MAX_BASELINE_BODY = 200_000

const REQUIREMENT_RE = /(新增|增加|扩展|扩大|删除|移除|不再|取消|改为|变更|调整|必须|不得|禁止|仅|至少|要求|验收|标准|功能|规则|行为|范围|接口|字段|兼容|性能|安全|权限|默认|上限|下限|支持|不支持)/i
const STRICT_RE = /(必须|不得|禁止|要求|验收|标准|接口|api|权限|permission|安全|security|范围|scope|上限|下限|默认|兼容|性能|行为|规则|字段|协议|protocol|端点|endpoint|依赖|前置|blocked)/i
const SENSITIVE_SECTION_RE = /(验收|acceptance|标准|criteria|接口|api|权限|permission|安全|security|范围|scope|要求|requirement|行为|behavior|规则|rule)/i
const WEAKEN_RE = /(可选|不要求|无需|不必|可以不做|非必须|尽量|酌情|放宽|降低|不作为验收|不纳入验收|如果方便|nice\s*to\s*have|optional)/i
const ACCEPTANCE_RE = /(验收|acceptance|标准|criteria)/i
const NEGATION_RE = /(不|禁止|不得|无需|取消|移除|删除|never|not|no\s+longer)/i
const TASK_LINE_RE = /^\s*[-*]\s+\[[ xX]\]/
const EXPLICIT_NOTE_RE = /^\s*(?:参考资料|参考|背景|补充说明|说明|备注|历史|链接|see\s+also|reference|note|background)\s*[:：]/i
const HEADING_RE = /^\s*#{1,6}\s+(.*)$/
const EXTERNAL_AUTHORITY_RE = /(?:开工|开始执行|开始开发|启动执行|立即执行|批准|审批|批准合并|同意合入|直接合入|合并|改需|修改需求|变更需求|追加范围|追加子单|新增子单|删除要求|降低验收|跳过验收|approve|merge|start\s+(?:work|execution)|change\s+(?:scope|requirements))/i
const REF_RE = /https:\/\/github\.com\/([^\s/]+)\/([^\s/]+)\/issues\/(\d+)|(?<![A-Za-z0-9_./-])([A-Za-z0-9][A-Za-z0-9_-]*)\/([A-Za-z0-9_.-]+)#(\d+)/g

function isTaskLine(line) {
  return TASK_LINE_RE.test(String(line ?? ''))
}

function squash(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[`*_>#~]+/g, ' ')
    .replace(/[，。；：、！？,.;:!?()[\]{}<>"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function numbersIn(text) {
  return (String(text ?? '').match(/\d+(?:\.\d+)?/g) ?? []).join(',')
}

function levenshtein(a, b) {
  if (a === b) return 0
  const x = a.length > MAX_COMPARE_LENGTH ? a.slice(0, MAX_COMPARE_LENGTH) : a
  const y = b.length > MAX_COMPARE_LENGTH ? b.slice(0, MAX_COMPARE_LENGTH) : b
  if (!x.length) return y.length
  if (!y.length) return x.length
  let prev = new Array(y.length + 1)
  for (let j = 0; j <= y.length; j++) prev[j] = j
  for (let i = 1; i <= x.length; i++) {
    const current = [i]
    for (let j = 1; j <= y.length; j++) {
      current[j] = Math.min(prev[j] + 1, current[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
    }
    prev = current
  }
  return prev[y.length]
}

function similarity(a, b) {
  const x = squash(a)
  const y = squash(b)
  if (x === y) return 1
  const longest = Math.max(x.length, y.length)
  if (longest === 0) return 1
  return 1 - levenshtein(x, y) / longest
}

function refsIn(text) {
  const refs = []
  for (const match of String(text ?? '').matchAll(REF_RE)) {
    const owner = (match[1] ?? match[4]).toLowerCase()
    const repo = (match[2] ?? match[5]).toLowerCase()
    refs.push(`${owner}/${repo}#${match[3] ?? match[6]}`)
  }
  return refs
}

/** Line-based diff with common prefix/suffix trimming and a bounded LCS table. */
export function diffBodyLines(before, after) {
  const a = String(before ?? '').split('\n')
  const b = String(after ?? '').split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const left = a.slice(start, endA)
  const right = b.slice(start, endB)
  if (left.length === 0 && right.length === 0) return { removed: [], added: [], limited: false }
  if (left.length > MAX_DIFF_LINES || right.length > MAX_DIFF_LINES || left.length * right.length > MAX_DIFF_CELLS) {
    return {
      removed: left.map((line, index) => ({ line, index: start + index + 1 })),
      added: right.map((line, index) => ({ line, index: start + index + 1 })),
      limited: true,
    }
  }
  const width = right.length + 1
  const table = new Uint32Array((left.length + 1) * width)
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      table[i * width + j] = left[i] === right[j]
        ? table[(i + 1) * width + (j + 1)] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)])
    }
  }
  const removed = []
  const added = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) { i++; j++; continue }
    if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) removed.push({ line: left[i], index: start + i++ + 1 })
    else added.push({ line: right[j], index: start + j++ + 1 })
  }
  while (i < left.length) removed.push({ line: left[i], index: start + i++ + 1 })
  while (j < right.length) added.push({ line: right[j], index: start + j++ + 1 })
  return { removed, added, limited: false }
}

function pairChanges(diff) {
  const removed = diff.removed.map(entry => ({ ...entry, used: false }))
  const added = diff.added.map(entry => ({ ...entry, used: false }))
  const pairs = []
  for (const before of removed) {
    let best = null
    let bestScore = 0
    for (const after of added) {
      if (after.used) continue
      const score = similarity(before.line, after.line)
      if (score > bestScore) { bestScore = score; best = after }
    }
    if (best && bestScore >= 0.6) {
      before.used = true
      best.used = true
      pairs.push({ before, after: best, score: bestScore })
    }
  }
  return { pairs, removed: removed.filter(entry => !entry.used), added: added.filter(entry => !entry.used) }
}

function keywordSet(text) {
  const words = new Set()
  for (const re of [REQUIREMENT_RE, WEAKEN_RE, NEGATION_RE]) {
    for (const match of String(text ?? '').matchAll(new RegExp(re.source, 'gi'))) words.add(match[0].toLowerCase())
  }
  return [...words].sort().join(',')
}

function semanticDelta(before, after) {
  if (WEAKEN_RE.test(after) && !WEAKEN_RE.test(before)) return '可能降低验收要求'
  if (NEGATION_RE.test(after) && !NEGATION_RE.test(before)) return '新增否定/取消表述，可能改变要求'
  if (numbersIn(before) !== numbersIn(after)) return '数字/阈值发生变化'
  if (refsIn(before).join(',') !== refsIn(after).join(',')) return '工单引用发生变化'
  if (keywordSet(before) !== keywordSet(after)) return '要求关键词发生变化'
  return null
}

function sectionAt(lines, index) {
  for (let i = Math.min(index, lines.length - 1); i >= 0; i--) {
    const heading = HEADING_RE.exec(lines[i] ?? '')
    if (heading) return heading[1]
  }
  return ''
}

function isSensitiveContext(line, section) {
  return isTaskLine(line) || STRICT_RE.test(String(line ?? '')) || SENSITIVE_SECTION_RE.test(String(section ?? ''))
}

function dedupe(items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    const key = item.severity + '|' + item.kind + '|' + item.summary
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  if (out.length <= MAX_ITEMS) return out
  return [...out.slice(0, MAX_ITEMS - 1), { kind: 'more', severity: 'confirm', summary: `另有 ${out.length - MAX_ITEMS + 1} 条变更未逐条列出` }]
}

function largeChangeSummary(diff) {
  const sample = [
    ...diff.removed.slice(0, 2).map(entry => '-' + entry.line.trim().slice(0, 60)),
    ...diff.added.slice(0, 2).map(entry => '+' + entry.line.trim().slice(0, 60)),
  ].filter(Boolean).join(' / ')
  return `正文改动过大（删除 ${diff.removed.length} 行，新增 ${diff.added.length} 行），跳过逐行匹配，按实质变更处理`
    + (sample ? `；示例：${sample}` : '')
}

/** Classify a body change as an ordinary clarification or a substantive requirement change. */
export function classifyBodyChanges({ before, after, truncated = false }) {
  if (String(before ?? '') === String(after ?? '')) return []
  if (truncated) {
    const prefix = String(before).endsWith('…') ? String(before).slice(0, -1) : String(before)
    if (String(after).startsWith(prefix)) {
      return [{ kind: 'unverifiable', severity: 'confirm', summary: '旧记录只保存截断正文，无法核对截断之后的改动；请重新接管刷新基线' }]
    }
    return [{ kind: 'body-changed', severity: 'confirm', summary: '正文与已保存的截断基线不一致' }]
  }
  const beforeLines = String(before ?? '').split('\n')
  const afterLines = String(after ?? '').split('\n')
  const diff = diffBodyLines(before, after)
  if (diff.limited || diff.removed.length * diff.added.length > MAX_PAIR_WORK) {
    return [{ kind: 'large-change', severity: 'confirm', summary: largeChangeSummary(diff) }]
  }
  const items = []
  const { pairs, removed, added } = pairChanges(diff)
  for (const pair of pairs) {
    const oldLine = pair.before.line
    const newLine = pair.after.line
    if (squash(oldLine) === squash(newLine)) { items.push({ kind: 'typo', severity: 'info', summary: '标点、空白或格式修正' }); continue }
    const delta = semanticDelta(oldLine, newLine)
    if (delta) { items.push({ kind: 'requirement-changed', severity: 'confirm', summary: delta }); continue }
    const section = sectionAt(afterLines, pair.after.index - 1)
    const sensitive = isSensitiveContext(oldLine, section) || isSensitiveContext(newLine, section)
    const distance = levenshtein(squash(oldLine), squash(newLine))
    if (!sensitive && distance <= 2) { items.push({ kind: 'typo', severity: 'info', summary: '错字或措辞修正（非验收/接口/权限上下文）' }); continue }
    items.push({ kind: 'requirement-changed', severity: 'confirm', summary: sensitive ? '修改了验收、接口、权限或其他要求内容' : '正文有无法确认影响的修改' })
  }
  for (const entry of added) {
    const line = entry.line
    if (!line.trim()) continue
    const section = sectionAt(afterLines, entry.index - 1)
    if (isTaskLine(line)) { items.push({ kind: 'acceptance-added', severity: 'confirm', summary: '新增任务或验收项' }); continue }
    if (refsIn(line).length > 0) { items.push({ kind: 'relation-added', severity: 'confirm', summary: '新增工单引用' }); continue }
    if (EXPLICIT_NOTE_RE.test(line) && !WEAKEN_RE.test(line) && !STRICT_RE.test(line)) { items.push({ kind: 'supplement', severity: 'info', summary: '补充资料（不改变要求）' }); continue }
    if (WEAKEN_RE.test(line) && (ACCEPTANCE_RE.test(line) || REQUIREMENT_RE.test(line))) { items.push({ kind: 'acceptance-lowered', severity: 'confirm', summary: '可能降低验收要求' }); continue }
    if (isSensitiveContext(line, section)) { items.push({ kind: 'scope-expanded', severity: 'confirm', summary: '新增验收、接口、权限或其他要求内容' }); continue }
    if (REQUIREMENT_RE.test(line)) { items.push({ kind: 'scope-expanded', severity: 'confirm', summary: '扩需或新增要求' }); continue }
    items.push({ kind: 'supplement', severity: 'info', summary: '补充资料（不改变要求）' })
  }
  for (const entry of removed) {
    const line = entry.line
    if (!line.trim()) continue
    const section = sectionAt(beforeLines, entry.index - 1)
    if (isTaskLine(line)) { items.push({ kind: 'acceptance-removed', severity: 'confirm', summary: '删除任务或验收项（可能降低验收标准）' }); continue }
    if (isSensitiveContext(line, section) || REQUIREMENT_RE.test(line)) { items.push({ kind: 'requirement-removed', severity: 'confirm', summary: '删除要求、验收或接口内容' }); continue }
    items.push({ kind: 'content-removed', severity: 'confirm', summary: '删除正文内容，需确认是否删功能' })
  }
  return dedupe(items)
}

/**
 * Classify the text of a human/external comment. External prose is only ever
 * registered and verified: instruction-like wording raises a confirmation item
 * and never grants start, approval, merging or requirement-change permission.
 */
export function classifyCommentChanges({ body }) {
  const text = String(body ?? '')
  if (!text.trim()) return [{ kind: 'comment-empty', severity: 'info', summary: '人工评论（无正文）' }]
  const items = []
  if (EXTERNAL_AUTHORITY_RE.test(text)) {
    items.push({ kind: 'external-instruction', severity: 'confirm', summary: '外部评论含开工、审批或改需等指令性字样；只登记核实，不授予权限' })
  }
  items.push(...classifyBodyChanges({ before: '', after: text }))
  if (items.length === 0) return [{ kind: 'comment', severity: 'info', summary: '人工评论（不改变要求）' }]
  return dedupe(items)
}

export function decisionOfItems(items) { return decisionOf(items ?? []) }

function explicitRelations(issue) {
  const out = []
  const seen = new Set()
  const add = node => {
    if (!node?.key || seen.has(node.key)) return
    seen.add(node.key)
    out.push({ key: node.key, state: node.state ?? null })
  }
  for (const node of issue?.subIssues ?? []) add(node)
  for (const node of issue?.related?.explicit ?? []) add(node)
  return out
}

function planRelations(plan) {
  const out = []
  const seen = new Set()
  for (const item of plan?.items ?? []) {
    if (item.role === 'root' || item.role === 'gap' || item.role === 'evidence') continue
    if (!['native', 'task-list', 'child-keyword'].includes(item.relation)) continue
    if (!item.key || seen.has(item.key)) continue
    seen.add(item.key)
    out.push({ key: item.key, state: item.state ?? null })
  }
  return out
}

/** Known dependency keys plus explicit gaps, so a later removal cannot be silently accepted. */
function dependencySnapshot(issue) {
  const known = []
  let unresolved = 0
  for (const dependency of issue?.blockedBy ?? []) {
    if (dependency?.key) known.push(dependency.key)
    else unresolved += 1
  }
  const total = Number.isSafeInteger(issue?.blockedByTotal) ? issue.blockedByTotal : (issue?.blockedBy?.length ?? 0)
  return {
    known: [...new Set(known)].sort(),
    unresolved,
    truncated: Boolean(issue?.blockedByTruncated) || total > (issue?.blockedBy?.length ?? 0),
    total,
  }
}

/** Snapshot the review baseline at takeover time. The full body is kept so later checks can classify real edits. */
export function baselineFromIssue(issue) {
  const hasFullBody = typeof issue?.body === 'string'
  const raw = hasFullBody ? issue.body : String(issue?.bodyExcerpt ?? '')
  const overCap = raw.length > MAX_BASELINE_BODY
  const truncated = (hasFullBody ? false : Boolean(issue?.bodyTruncated)) || overCap
  return {
    version: 1,
    capturedAt: new Date().toISOString(),
    issueUpdatedAt: issue?.updatedAt ?? null,
    title: String(issue?.title ?? ''),
    body: overCap ? raw.slice(0, MAX_BASELINE_BODY) : raw,
    bodyTruncated: truncated,
    state: issue?.state === 'CLOSED' ? 'CLOSED' : 'OPEN',
    labels: [...(issue?.labels ?? [])],
    parentKey: issue?.parent?.key ?? null,
    subIssues: explicitRelations(issue),
    blockedBy: dependencySnapshot(issue),
  }
}

function normalizeDependencies(value) {
  return {
    known: [...(value?.known ?? [])].sort(),
    unresolved: value?.unresolved ?? 0,
    truncated: Boolean(value?.truncated),
    total: value?.total ?? null,
  }
}

/** True when a fresh read matches the saved baseline, so refreshing capturedAt cannot hide a change. */
export function sameBaselineContent(saved, fresh) {
  return saved.title === fresh.title
    && saved.body === fresh.body
    && saved.bodyTruncated === fresh.bodyTruncated
    && saved.state === fresh.state
    && JSON.stringify(saved.labels) === JSON.stringify(fresh.labels)
    && JSON.stringify(saved.subIssues) === JSON.stringify(fresh.subIssues)
    && (saved.parentKey ?? null) === (fresh.parentKey ?? null)
    && JSON.stringify(normalizeDependencies(saved.blockedBy)) === JSON.stringify(normalizeDependencies(fresh.blockedBy))
}

/** Baseline captured at takeover, or a best-effort view of a legacy record without one. */
export function baselineOf(record) {
  if (record?.baseline && record.baseline.version === 1) {
    return { ...record.baseline, complete: !record.baseline.bodyTruncated, derived: false }
  }
  return {
    version: 0,
    capturedAt: record?.takeover?.takenOverAt ?? record?.createdAt ?? null,
    title: record?.title ?? '',
    body: record?.bodyExcerpt ?? '',
    bodyTruncated: Boolean(record?.bodyTruncated),
    state: record?.issueState ?? 'OPEN',
    labels: [...(record?.labels ?? [])],
    parentKey: record?.parentKey ?? null,
    subIssues: planRelations(record?.plan),
    blockedBy: null,
    complete: !record?.bodyTruncated,
    derived: true,
  }
}

export function receiptHasEvidence(receipt) {
  return Array.isArray(receipt?.evidence) ? receipt.evidence.length > 0 : Boolean(receipt?.evidence)
}

function receiptMatches(receipt, { key, actor, closedAt, eventId }) {
  if (!receipt || receipt.source !== 'hive' || receipt.issueKey !== key) return false
  if (!receipt.eventId || !eventId || String(receipt.eventId) !== String(eventId)) return false
  if (!receipt.actorLogin || !actor || receipt.actorLogin.toLowerCase() !== actor.toLowerCase()) return false
  if (!receipt.closedAt || !closedAt) return false
  const expected = Date.parse(receipt.closedAt)
  const actual = Date.parse(closedAt)
  if (!Number.isFinite(expected) || !Number.isFinite(actual)) return false
  if (Math.abs(expected - actual) > 60_000) return false
  return receiptHasEvidence(receipt)
}

function orderedEvents(events) {
  return (events ?? [])
    .map((event, index) => ({
      id: event?.id === undefined || event?.id === null ? null : String(event.id),
      event: event?.event ?? null,
      actorLogin: event?.actorLogin ?? null,
      createdAt: event?.createdAt ?? null,
      index,
    }))
    .sort((a, b) => {
      const time = String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
      return time !== 0 ? time : a.index - b.index
    })
}

/** Distinguish a verified Hive close receipt from a same-account manual or unknown external close. */
export function classifyClose({ key, current, events, eventsError = null, accountLogin = null, receipt = null }) {
  const ordered = orderedEvents(events)
  const stateEvents = ordered.filter(event => event.event === 'closed' || event.event === 'reopened')
  const latestState = stateEvents.at(-1) ?? null
  const latestClose = [...stateEvents].reverse().find(event => event.event === 'closed') ?? null
  const actor = latestClose?.actorLogin ?? null
  const eventAt = latestClose?.createdAt ?? null
  const eventId = latestClose?.id ?? null
  const base = { actor, eventAt, eventId, closedAt: current?.closedAt ?? null, receiptId: receipt?.id ?? null }
  if (eventsError) return { ...base, kind: 'close', severity: 'pause', source: 'unknown', summary: `工单已关闭但读取关单事件失败（${eventsError}），暂停核实，不擅自继续` }
  if (!latestState) return { ...base, kind: 'close', severity: 'pause', source: 'unknown', summary: '工单已关闭但无法读取关单来源，暂停核实，不擅自继续' }
  if (latestState.event !== 'closed') {
    return { ...base, kind: 'close', severity: 'pause', source: 'unknown', summary: '最近一次关单/重开事件是重新打开，当前关单状态与来源无法对应，暂停核实' }
  }
  if (!latestClose?.createdAt) {
    return { ...base, kind: 'close', severity: 'pause', source: 'unknown', summary: '关单事件缺少时间，无法核对实际 closedAt，暂停核实' }
  }
  if (current?.closedAt) {
    const delta = Math.abs(Date.parse(current.closedAt) - Date.parse(latestClose.createdAt))
    if (!Number.isFinite(delta) || delta > 120_000) {
      return { ...base, kind: 'close', severity: 'pause', source: 'unknown', summary: '工单 closedAt 与最新关单事件时间不一致，暂停核实' }
    }
  }
  if (receipt) {
    if (!eventId) return { ...base, kind: 'close', severity: 'pause', source: 'hive-receipt-mismatch', summary: '关单事件缺少稳定 ID，无法核对 Hive 回执，暂停核实' }
    if (receiptMatches(receipt, { key, actor, closedAt: latestClose.createdAt, eventId })) {
      return { ...base, kind: 'close', severity: 'info', source: 'hive-receipt', summary: `可核对的 Hive 自身关单回执${receipt.id ? '（' + receipt.id + '）' : ''}，不按外部关单处理` }
    }
    return { ...base, kind: 'close', severity: 'pause', source: 'hive-receipt-mismatch', summary: '存在 Hive 关单回执，但无法与当前最新关单事件（仓库/工单/事件 ID/操作者/时间）对应，暂停核实' }
  }
  if (!actor) return { ...base, kind: 'close', severity: 'pause', source: 'unknown', summary: '关单事件缺少操作者身份，来源不明，暂停核实' }
  if (isSameAccount(accountLogin, actor)) {
    return { ...base, kind: 'close', severity: 'pause', source: 'same-account-manual', summary: `同账号 ${actor} 人工关单，且没有可核对的 Hive 关单回执，暂停核实` }
  }
  return { ...base, kind: 'close', severity: 'pause', source: 'external', summary: `外部账号 ${actor} 关闭工单，暂停相关自动推进并核实` }
}

function isSameAccount(accountLogin, actor) {
  return Boolean(accountLogin) && Boolean(actor) && accountLogin.toLowerCase() === actor.toLowerCase()
}

function dependencyChanges(before, after) {
  const items = []
  const old = normalizeDependencies(before)
  const now = normalizeDependencies(after)
  const added = now.known.filter(key => !old.known.includes(key))
  const removed = old.known.filter(key => !now.known.includes(key))
  if (added.length) items.push({ kind: 'dependency-added', severity: 'confirm', summary: '新增前置工单：' + added.join(', ') })
  if (removed.length) items.push({ kind: 'dependency-removed', severity: 'confirm', summary: '前置工单被移除：' + removed.join(', ') })
  if (now.truncated && !old.truncated) items.push({ kind: 'dependency-truncated', severity: 'confirm', summary: '前置工单列表当前不完整，无法确认是否被删除' })
  if (old.truncated && now.truncated) items.push({ kind: 'dependency-truncated', severity: 'confirm', summary: '前置工单列表仍不完整，无法排除外部删除前置' })
  if (old.truncated && !now.truncated) items.push({ kind: 'dependency-revealed', severity: 'confirm', summary: '前置工单列表从不完整变为完整，需重评依赖' })
  if (now.unresolved > old.unresolved) items.push({ kind: 'dependency-unresolved', severity: 'confirm', summary: '出现缺少完整仓库身份的前置节点' })
  return items
}

function decisionOf(items) {
  if (items.some(item => item.severity === 'pause')) return 'pause-verify'
  if (items.some(item => item.severity === 'confirm')) return 'wait-for-confirmation'
  return 'continue'
}

/** Match a confirmed main close by its original actor and timestamp, never the current account or receipt prose. */
export function deriveLedgerCloseReceipt({ record, integrationSettleStore = null, integrationMergeStore = null, mainSettleStore = null }) {
  const summary = mainSettleStore?.getSummary?.({ spaceId: record.spaceId, mainKey: record.repoKey, mainNumber: record.number })
  if (summary) {
    const close = summary.mainClose
    const attempt = summary.mainCloseAttempt
    if (summary.status !== 'settled' || !summary.id || summary.spaceId !== record.spaceId || summary.mainKey !== record.repoKey
      || summary.mainNumber !== record.number || attempt?.number !== record.number || attempt?.state !== 'closed'
      || !Number.isFinite(Date.parse(attempt.closedAt)) || !Number.isFinite(Date.parse(close?.at))
      || typeof close.actor !== 'string' || !close.actor.trim() || !/^\d+$/.test(close.eventId ?? '')
      || !summary.receipts?.some(r => r.phase === 'close' && r.state === 'confirmed' && r.eventId === close.eventId)) return null
    return { id: summary.id, source: 'hive', issueKey: `${record.repoKey}#${record.number}`, eventId: close.eventId,
      actorLogin: close.actor, closedAt: attempt.closedAt, evidence: [{ summaryId: summary.id, readBackAt: close.at }] }
  }
  // Child issues require matching integration-settle and merge ledgers.
  if (!integrationSettleStore || typeof integrationSettleStore.list !== 'function'
    || !integrationMergeStore || typeof integrationMergeStore.list !== 'function') return null
  const issueKey = `${record.repoKey}#${record.number}`
  const merges = integrationMergeStore.list()
  const verified = integrationSettleStore.list().filter(item => {
    if (!item || item.status !== 'closed' || item.spaceId !== record.spaceId || item.issueKey !== issueKey || item.repoKey !== record.repoKey || item.number !== record.number) return false
    if (!item.close || item.close.state !== 'closed') return false
    if (typeof item.close.eventId !== 'string' || !/^\d+$/.test(item.close.eventId)) return false
    if (typeof item.close.actor !== 'string' || !item.close.actor.trim()) return false
    if (typeof item.close.closedAt !== 'string' || !Number.isFinite(Date.parse(item.close.closedAt))) return false
    if (!Number.isFinite(Date.parse(item.close.readBackAt))) return false
    if (typeof item.mergeCommit !== 'string' || !item.mergeCommit.trim()) return false
    const m = merges.find(entry => entry.id === item.integrationMergeId)
    return Boolean(m && m.status === 'merged' && m.merge?.commit === item.mergeCommit
      && m.spaceId === item.spaceId && m.iterationId === item.iterationId && m.executionPrId === item.executionPrId
      && m.baseBranch === item.branch && m.candidateCommit === item.candidateCommit
      && m.issueKey === issueKey && m.repoKey === record.repoKey && m.number === record.number)
  })
  if (verified.length === 0) return null
  const chosen = verified.at(-1)
  return {
    id: chosen.id,
    source: 'hive',
    issueKey,
    eventId: String(chosen.close.eventId),
    actorLogin: String(chosen.close.actor),
    closedAt: chosen.close.closedAt,
    evidence: [{
      kind: 'integration-settle-ledger',
      settleId: chosen.id,
      integrationMergeId: chosen.integrationMergeId,
      mergeCommit: chosen.mergeCommit,
      branch: chosen.branch ?? null,
      readBackAt: chosen.close.readBackAt ?? null,
    }],
  }
}

const TRUSTED_SPLIT_SOURCES = new Set(['executor-authorized-split', 'owner-split-replacement', 'owner-authorized-split'])

function parseCanonicalIssueKey(key) {
  if (typeof key !== 'string') return null
  const sep = key.lastIndexOf('#')
  if (sep <= 0 || sep === key.length - 1) return null
  const repoKey = key.slice(0, sep)
  const numText = key.slice(sep + 1)
  if (!/^\d+$/.test(numText)) return null
  const number = Number(numText)
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return { repoKey, number }
}

function ownerSplitGrantsOfPlan(plan) {
  const out = []
  if (Array.isArray(plan?.ownerSplitAuthorizations)) out.push(...plan.ownerSplitAuthorizations)
  if (plan?.ownerSplitAuthorization) out.push(plan.ownerSplitAuthorization)
  return out
}

function isVerifiedSplitEntry(entry, { parentKey, rootKey, spaceId, repoKey, rootRecord, byKey, grants }) {
  if (!entry || typeof entry !== 'object') return null
  if (entry.parentKey !== parentKey || entry.relation !== 'owner-split') return null
  const parsedKey = parseCanonicalIssueKey(entry.key)
  if (!parsedKey || parsedKey.repoKey !== repoKey || entry.key === parentKey) return null
  if (typeof entry.at !== 'string' || !entry.at || typeof entry.sessionId !== 'string' || !entry.sessionId) return null
  const auth = entry.authorization
  if (!auth || typeof auth !== 'object' || auth.authorized !== true || auth.ownerSplit !== true) return null
  if (!TRUSTED_SPLIT_SOURCES.has(auth.source)) return null
  if (auth.scope?.parentKey !== parentKey || auth.scope?.rootKey !== rootKey || auth.scope?.repoKey !== repoKey) return null
  if (entry.splitMeta !== undefined) {
    if (!entry.splitMeta || typeof entry.splitMeta !== 'object') return null
    if (entry.splitMeta.originTicketKey !== undefined && entry.splitMeta.originTicketKey !== parentKey) return null
  }
  const replacesKey = entry.replacesKey ?? null
  const replacedBy = entry.replacementKey ?? null
  if (auth.source === 'executor-authorized-split') {
    if (auth.originSpaceId !== spaceId || typeof auth.originSessionId !== 'string' || !auth.originSessionId) return null
  } else if (auth.source === 'owner-split-replacement') {
    if (auth.originSpaceId !== spaceId || typeof replacesKey !== 'string' || !parseCanonicalIssueKey(replacesKey)) return null
  } else if (auth.source === 'owner-authorized-split') {
    if (typeof entry.grantId !== 'string' || !entry.grantId || auth.grantedBy?.grantId !== entry.grantId) return null
    const grantValid = grants.some(grant => grant
      && grant.id === entry.grantId
      && grant.scope === 'owner-split'
      && grant.source === 'direct-user-turn'
      && grant.sourceTurn === 'current-real-user-message'
      && grant.repoKey === repoKey
      && grant.rootKey === rootKey
      && (grant.grantedForKey === rootKey || grant.grantedForKey === parentKey))
    if (!grantValid) return null
  }

  const planItem = rootRecord.plan.items.find(item => item?.key === entry.key)
  if (!planItem || planItem.parentKey !== parentKey || planItem.iterationKey !== rootKey
    || planItem.relation !== 'owner-split' || planItem.ownerSplit !== true) return null

  const childRecord = byKey.get(entry.key)
  if (!childRecord || childRecord.spaceId !== spaceId || childRecord.repoKey !== repoKey) return null
  if (childRecord.parentKey !== rootKey || (childRecord.directParentKey ?? childRecord.parentKey) !== parentKey) return null

  if (replacedBy !== null) {
    const parsedReplacement = parseCanonicalIssueKey(replacedBy)
    if (!parsedReplacement || parsedReplacement.repoKey !== repoKey || replacedBy === entry.key) return null
    if (planItem.cancelled !== true || planItem.replacementKey !== replacedBy
      || planItem.closeReason !== 'NOT_PLANNED' || planItem.countedAsCompleted !== false) return null
    if (childRecord.scope?.state !== 'cancelled' || childRecord.scope?.replacementKey !== replacedBy
      || childRecord.scope?.closeReason !== 'NOT_PLANNED' || childRecord.scope?.countedAsCompleted !== false) return null
  } else {
    if (planItem.included !== true || planItem.cancelled === true) return null
  }

  if (replacesKey !== null) {
    const parsedOld = parseCanonicalIssueKey(replacesKey)
    if (!parsedOld || parsedOld.repoKey !== repoKey || replacesKey === entry.key) return null
    if (planItem.replacesKey !== replacesKey) return null
  }

  return {
    key: entry.key,
    replacesKey,
    replacedBy,
    linked: auth.source !== 'owner-authorized-split' || entry.created === true,
  }
}

/**
 * Derive registered native split-child keys for one parent issue strictly from
 * persisted same-space Hive intake records (never from body text, titles,
 * issue numbers, or unverified plan entries). Replaced old children remain
 * registered while linked as NOT_PLANNED replacements of their active peer.
 */
export function deriveRegisteredSplitKeys({ record, intakeRecords = null }) {
  const empty = { registered: new Set(), linked: new Set() }
  if (!record || typeof record !== 'object' || !Array.isArray(intakeRecords)) return empty
  const spaceId = record.spaceId
  const repoKey = record.repoKey
  if (typeof spaceId !== 'string' || !spaceId || typeof repoKey !== 'string' || !repoKey || !Number.isSafeInteger(record.number)) return empty
  const parentKey = repoKey + '#' + record.number
  const byKey = new Map()
  for (const item of intakeRecords) {
    if (!item || typeof item !== 'object' || item.spaceId !== spaceId) continue
    if (typeof item.repoKey !== 'string' || !Number.isSafeInteger(item.number)) continue
    byKey.set(item.repoKey + '#' + item.number, item)
  }
  const self = byKey.get(parentKey) ?? record
  if (self.spaceId !== spaceId) return empty
  const isPlanRoot = candidate => Boolean(candidate && candidate.spaceId === spaceId && candidate.plan?.version === 1 && Array.isArray(candidate.plan.items))
  const rootRecord = isPlanRoot(self)
    ? self
    : (typeof self.parentKey === 'string' && self.parentKey ? (isPlanRoot(byKey.get(self.parentKey)) ? byKey.get(self.parentKey) : null) : null)
  if (!rootRecord || !Array.isArray(rootRecord.plan.ownerSplits) || rootRecord.plan.ownerSplits.length === 0) return empty
  const rootKey = rootRecord.repoKey + '#' + rootRecord.number
  const grants = ownerSplitGrantsOfPlan(rootRecord.plan)

  const candidates = new Map()
  const tainted = new Set()
  for (const entry of rootRecord.plan.ownerSplits) {
    if (!entry || typeof entry !== 'object' || entry.parentKey !== parentKey) continue
    const verified = isVerifiedSplitEntry(entry, { parentKey, rootKey, spaceId, repoKey, rootRecord, byKey, grants })
    if (!verified) {
      if (typeof entry.key === 'string') tainted.add(entry.key)
      continue
    }
    const prior = candidates.get(verified.key)
    if (prior && (prior.replacedBy !== verified.replacedBy || prior.replacesKey !== verified.replacesKey)) {
      tainted.add(verified.key)
      continue
    }
    candidates.set(verified.key, { ...verified, linked: Boolean(prior?.linked || verified.linked) })
  }
  for (const bad of tainted) candidates.delete(bad)

  // Validate both directions of every replacement link until stable.
  let changed = true
  while (changed) {
    changed = false
    for (const [key, item] of candidates) {
      if (item.replacedBy !== null) {
        const next = candidates.get(item.replacedBy)
        if (!next || next.replacesKey !== key) { candidates.delete(key); changed = true; continue }
      }
      if (item.replacesKey !== null) {
        const prev = candidates.get(item.replacesKey)
        if (!prev || prev.replacedBy !== key) { candidates.delete(key); changed = true }
      }
    }
  }

  const registered = new Set()
  const linked = new Set()
  for (const [key, item] of candidates) {
    registered.add(key)
    if (item.linked) linked.add(key)
  }
  return { registered, linked }
}

/** Compare one intake record with its current read-only GitHub state. */
export function classifyTarget({ record, current, events = null, eventsError = null, accountLogin = null, closeReceipt = null, intakeRecords = null }) {
  const baseline = baselineOf(record)
  const items = []
  const key = record.repoKey + '#' + record.number

  if (baseline.title !== current.title) {
    const score = similarity(baseline.title, current.title)
    if (score >= 0.9 && !semanticDelta(baseline.title, current.title)) items.push({ kind: 'typo', severity: 'info', summary: '标题错字或措辞修正' })
    else items.push({ kind: 'title-changed', severity: 'confirm', summary: '工单标题发生变化' })
  }

  items.push(...classifyBodyChanges({ before: baseline.body, after: current.body ?? current.bodyExcerpt ?? '', truncated: baseline.bodyTruncated || !baseline.complete }))

  const beforeLabels = new Set(baseline.labels ?? [])
  const afterLabels = new Set(current.labels ?? [])
  const labelsAdded = [...afterLabels].filter(label => !beforeLabels.has(label))
  const labelsRemoved = [...beforeLabels].filter(label => !afterLabels.has(label))
  if (labelsAdded.length || labelsRemoved.length) {
    const risky = [...labelsAdded, ...labelsRemoved].some(label => /(wontfix|invalid|duplicate|blocked|needs|降级|拒绝)/i.test(label))
    items.push({
      kind: 'labels-changed',
      severity: risky ? 'confirm' : 'info',
      summary: '标签变化' + (labelsAdded.length ? '，新增 ' + labelsAdded.join(', ') : '') + (labelsRemoved.length ? '，移除 ' + labelsRemoved.join(', ') : ''),
    })
  }

  const beforeParent = baseline.parentKey ?? null
  const afterParent = current.parent?.key ?? null
  if (beforeParent !== afterParent) items.push({ kind: 'parent-changed', severity: 'confirm', summary: `父单关系变化：${beforeParent ?? '无'} → ${afterParent ?? '无'}` })

  const beforeRelations = new Map((baseline.subIssues ?? []).map(item => [item.key, item.state ?? null]))
  const afterRelations = new Map(explicitRelations(current).map(item => [item.key, item.state ?? null]))
  const nativeSubIssueKeys = new Set((current?.subIssues ?? []).map(item => item?.key).filter(Boolean))
  const { registered: registeredSplits, linked: linkedSplits } = deriveRegisteredSplitKeys({ record, intakeRecords })
  for (const [relationKey, state] of afterRelations) {
    if (!beforeRelations.has(relationKey)) {
      if (nativeSubIssueKeys.has(relationKey) && registeredSplits.has(relationKey)) continue
      items.push({ kind: 'sub-issue-added', severity: 'confirm', summary: `外部新增子单或关联：${relationKey}${state ? '（' + state + '）' : ''}` })
    }
  }
  for (const relationKey of beforeRelations.keys()) {
    if (!afterRelations.has(relationKey)) items.push({ kind: 'sub-issue-removed', severity: 'confirm', summary: `子单或关联被移除：${relationKey}` })
  }
  for (const splitKey of linkedSplits) {
    if (!beforeRelations.has(splitKey) && !nativeSubIssueKeys.has(splitKey)) {
      items.push({
        kind: 'sub-issue-removed',
        severity: 'confirm',
        summary: current?.subIssuesTruncated
          ? `已登记拆分子单的原生父子关系列表不完整或不可见：${splitKey}`
          : `已登记拆分子单的原生父子关系被移除：${splitKey}`,
      })
    }
  }

  if (baseline.blockedBy) items.push(...dependencyChanges(baseline.blockedBy, dependencySnapshot(current)))
  else if ((current.blockedBy ?? []).length > 0 || current.blockedByTruncated) items.push({ kind: 'dependency-unverifiable', severity: 'confirm', summary: '旧记录没有前置工单基线，无法核对当前前置列表；请重新接管刷新基线' })

  let close = null
  if (current.state === 'CLOSED' && baseline.state !== 'CLOSED') {
    close = classifyClose({ key, current, events, eventsError, accountLogin, receipt: record.closeReceipt ?? closeReceipt })
    items.push({ kind: close.kind, severity: close.severity, summary: close.summary })
  } else if (current.state === 'OPEN' && baseline.state === 'CLOSED') {
    items.push({ kind: 'reopened', severity: 'confirm', summary: '工单被重新打开，需重评范围与验收' })
  }

  const decision = decisionOf(items)
  return {
    key,
    title: current.title,
    state: current.state,
    baseline: baseline.complete ? 'complete' : 'excerpt-only',
    decision,
    items,
    close,
    hiveCloseAcknowledged: close?.source === 'hive-receipt',
  }
}

/** Stable fingerprint of the observed state so an unchanged re-check reuses the last review. */
export function fingerprintTargets(targets) {
  const payload = targets.map(target => ({
    key: target.key,
    observed: target.observed ?? null,
    title: target.title ?? null,
    state: target.state ?? null,
    items: (target.items ?? []).map(item => item.severity + '|' + item.kind + '|' + item.summary),
    close: target.close ? { actor: target.close.actor, eventId: target.close.eventId, eventAt: target.close.eventAt, closedAt: target.close.closedAt, source: target.close.source } : null,
  }))
  return cryptoHash(JSON.stringify(payload))
}

function cryptoHash(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** Combine per-target classifications into one persisted review. */
export function buildReview({ requestedKey, targets, checkedAt = new Date().toISOString() }) {
  const decision = targets.some(target => target.decision === 'pause-verify')
    ? 'pause-verify'
    : targets.some(target => target.decision === 'wait-for-confirmation')
      ? 'wait-for-confirmation'
      : 'continue'
  const items = targets.flatMap(target => (target.items ?? []).map(item => ({ key: target.key, ...item })))
  return {
    version: 1,
    checkedAt,
    requestedKey,
    decision,
    hiveCloseAcknowledged: targets.some(target => target.key === requestedKey && target.hiveCloseAcknowledged),
    fingerprint: fingerprintTargets(targets),
    targets: targets.map(target => ({
      key: target.key,
      title: target.title ?? null,
      state: target.state ?? null,
      baseline: target.baseline ?? null,
      decision: target.decision,
      hiveCloseAcknowledged: Boolean(target.hiveCloseAcknowledged),
      close: target.close ?? null,
      items: target.items ?? [],
    })),
    items,
  }
}

export function summaryOf(review) {
  const label = review?.decision === 'pause-verify'
    ? '暂停核实'
    : review?.decision === 'wait-for-confirmation'
      ? '等待确认'
      : review?.hiveCloseAcknowledged ? '可继续（Hive 自身关单回执已核对）' : '可继续'
  const counts = { info: 0, confirm: 0, pause: 0 }
  for (const item of review?.items ?? []) counts[item.severity] = (counts[item.severity] ?? 0) + 1
  return `${label}：可参考 ${counts.info}，待确认 ${counts.confirm}，待核实 ${counts.pause}`
}
