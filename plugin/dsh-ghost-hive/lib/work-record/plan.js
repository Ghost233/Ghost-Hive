// Issue-driven unique plan comment & sanitized work-record events (#250).
// Reuses work-record sanitize/format/github helpers; never edits issue body.
import crypto from 'node:crypto'
import { parseWorkReference } from '../github-issue.js'
import { normalizeBody, parseWorkMarker } from './format.js'
import { sanitizeRecordText, sanitizeReadbackBody, sanitizeEvidenceUrl } from './sanitize.js'
import { readIssueWithViewer, readIssueSnapshot, postIssueComment, updateIssueComment, targetCommentUrl } from './github.js'

export class IssuePlanError extends Error {
  constructor(code, message) { super(message); this.name = 'IssuePlanError'; this.code = code }
}

export const PLAN_STATES = Object.freeze({
  pending: '待执行',
  in_progress: '进行中',
  blocked: '阻塞',
  failed: '失败',
  completed: '完成',
  cancelled: '取消',
  split: '已拆分',
})

const STATE_ALIASES = new Map([
  ['pending', 'pending'], ['待执行', 'pending'],
  ['in_progress', 'in_progress'], ['in-progress', 'in_progress'], ['进行中', 'in_progress'],
  ['blocked', 'blocked'], ['阻塞', 'blocked'],
  ['failed', 'failed'], ['失败', 'failed'],
  ['completed', 'completed'], ['done', 'completed'], ['完成', 'completed'],
  ['cancelled', 'cancelled'], ['canceled', 'cancelled'], ['取消', 'cancelled'],
  ['split', 'split'], ['已拆分', 'split'],
])

export const PLAN_RECORD_CATEGORIES = Object.freeze({
  plan_adjustment: '计划调整',
  outcome: '关键成果',
  blocker_change: '阻塞变化',
})

export const PLAN_REQUIREMENTS = Object.freeze({
  required: '必要',
  supplementary: '补充',
})

export const PLAN_STAGES = Object.freeze({
  commit: '提交',
  review: '审查',
  pr: 'PR',
  merge: '合入',
  close: '关单',
  acceptance: '验收',
})

export const PLAN_BLOCKER_KINDS = Object.freeze({
  objective: '客观',
  product: '产品',
})

export const PLAN_RESPONSIBILITIES = Object.freeze({
  self: '自有',
  delegated: '承接',
  parent: '上级',
})

const REQUIREMENT_ALIASES = new Map([
  ['required', 'required'], ['必要', 'required'], ['必要验收', 'required'], ['必要验证', 'required'],
  ['supplementary', 'supplementary'], ['optional', 'supplementary'], ['补充', 'supplementary'], ['补充检查', 'supplementary'],
])
const STAGE_ALIASES = new Map([
  ['commit', 'commit'], ['提交', 'commit'],
  ['review', 'review'], ['审查', 'review'],
  ['pr', 'pr'],
  ['merge', 'merge'], ['合入', 'merge'],
  ['close', 'close'], ['关单', 'close'],
  ['acceptance', 'acceptance'], ['验收', 'acceptance'],
])
const BLOCKER_KIND_ALIASES = new Map([
  ['objective', 'objective'], ['客观', 'objective'], ['客观阻塞', 'objective'], ['环境', 'objective'],
  ['product', 'product'], ['产品', 'product'], ['产品失败', 'product'], ['缺陷', 'product'],
])
const RESPONSIBILITY_ALIASES = new Map([
  ['self', 'self'], ['自有', 'self'],
  ['delegated', 'delegated'], ['承接', 'delegated'], ['委托', 'delegated'],
  ['parent', 'parent'], ['上级', 'parent'], ['分层', 'parent'],
])

const CATEGORY_ALIASES = new Map([
  ['plan_adjustment', 'plan_adjustment'], ['adjustment', 'plan_adjustment'], ['计划调整', 'plan_adjustment'],
  ['outcome', 'outcome'], ['milestone', 'outcome'], ['关键成果', 'outcome'],
  ['blocker_change', 'blocker_change'], ['blocker', 'blocker_change'], ['阻塞变化', 'blocker_change'],
])

const STEP_ID_RE = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/
const ISSUE_REF_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]+#[1-9]\d*$/
const PLAN_MARKER_RE = /^<!--\s*ghost-hive-issue-plan\s+v1\s+issue=([^\s]+)\s*-->$/
const ANY_PLAN_MARKER_RE = /<!--\s*ghost-hive-issue-plan\b|&lt;!--\s*ghost-hive-issue-plan\b/i
const ANY_PLAN_MARKER_GLOBAL_RE = new RegExp(ANY_PLAN_MARKER_RE.source, 'gi')
const ANY_WORK_RECORD_MARKER_RE = /<!--\s*ghost-hive-work-record\b|&lt;!--\s*ghost-hive-work-record\b/i
const PLAN_HEADING_RE = /^(?:#{1,4}\s+.*(?:执行计划|实施计划|工作计划|任务计划|任务清单|execution plan|implementation plan)|\*\*(?:执行计划|实施计划|工作计划|任务计划|任务清单)\*\*|#{1,4}\s*(?:计划|plan)\s*$)/im
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+\S/m
const CHECKBOX_ITEM_RE = /^\s*[-*+]\s+\[[ xX]\]\s+\S/m
const STATE_TAG_CHECKBOX_RE = /^\s*[-*+]\s+\[[ xX]\]\s+(?:`[^`]+`\s+)?\[(?:待执行|进行中|阻塞|失败|完成|取消|已拆分)\]/gm
const PLAN_ACTIONS = new Set(['sync', 'create', 'update'])
const LOCAL_PATH_RE = /(?:file:\/\/[^\s<>'")]+)|(?:(?<=[\s(,;:：，；]|^)\/(?:Users|home|Volumes|private|var\/folders|tmp)\/[^\s<>'")]+)|(?:(?<=[\s(,;:：，；]|^)[A-Za-z]:\\(?:Users|Temp|tmp)\\[^\s<>'")]+)/g
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/
const PROMPT_LINE_RE = /^\s*(?:\$|%|>|❯|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]*[\$#])\s+\S/
const LOG_LINE_RE = /^\s*(?:PASS|FAIL|ok\s+\d+|not ok\s+\d+|npm (?:WARN|notice|ERR!)|\[(?:INFO|DEBUG|TRACE)\])\b/i
const POLL_LINE_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}.*(?:poll|retry|heartbeat|waiting)/i
const NOISE_CATEGORY_SET = new Set(['log', 'command', 'command_log', 'stdout', 'stderr', 'polling', 'transcript'])

function digestBody(markdown) {
  return crypto.createHash('sha256').update(normalizeBody(markdown)).digest('hex')
}

function sanitizeText(value) {
  const first = sanitizeRecordText(value)
  const scrubbed = first.text.replace(LOCAL_PATH_RE, '[redacted-local-path]').replace(/\s*$/g, '')
  return { text: scrubbed.trim(), redacted: first.redacted || scrubbed !== first.text }
}

function normalizeState(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const key = STATE_ALIASES.get(String(raw).trim().toLowerCase()) ?? STATE_ALIASES.get(String(raw).trim())
  if (!key) throw new IssuePlanError('PLAN_STATE_INVALID', '未知的计划步骤状态：' + String(raw).slice(0, 40))
  return key
}

function normalizeOptionalEnum(raw, aliases, code, label) {
  if (raw === undefined || raw === null || raw === '') return null
  const text = String(raw).trim()
  const key = aliases.get(text.toLowerCase()) ?? aliases.get(text)
  if (!key) throw new IssuePlanError(code, '未知的' + label + '：' + text.slice(0, 40))
  return key
}

function sameIssueRef(link, issueKey) {
  if (!link || !issueKey || !ISSUE_REF_RE.test(link)) return false
  try { return parseWorkReference(link).key === issueKey } catch { return false }
}

function normalizeLink(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const trimmed = String(raw).trim()
  if (ISSUE_REF_RE.test(trimmed)) return trimmed
  const sanitized = sanitizeEvidenceUrl(trimmed)
  if (!sanitized) throw new IssuePlanError('PLAN_LINK_INVALID', '承接链接只接受 owner/repo#N 或公开 http(s) 链接，拒绝本机路径和凭据。')
  return sanitized
}

function isCommandNoise(text, rawCategory = '') {
  if (NOISE_CATEGORY_SET.has(String(rawCategory ?? '').trim().toLowerCase())) return true
  if (!text) return false
  if (ANSI_RE.test(text)) return true
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  let promptLines = 0
  let logLines = 0
  let pollLines = 0
  for (const line of lines) {
    if (PROMPT_LINE_RE.test(line)) promptLines += 1
    if (LOG_LINE_RE.test(line)) logLines += 1
    if (POLL_LINE_RE.test(line)) pollLines += 1
  }
  return promptLines >= 2 || logLines >= 3 || pollLines >= 3
}

/** Roll up parent status from effective children (cancelled children are excluded). */
export function computeParentStatus(children) {
  if (!Array.isArray(children) || children.length === 0) return 'pending'
  const effective = children.filter(child => child.status !== 'cancelled')
  if (effective.length === 0) return 'cancelled'
  // Supplementary checks default to non-blocking when core steps exist.
  const core = effective.filter(child => child.requirement !== 'supplementary')
  const active = core.length > 0 ? core : effective
  if (active.some(child => child.status === 'failed')) return 'failed'
  if (active.every(child => child.status === 'completed')) return 'completed'
  if (active.every(child => child.status === 'split')) return 'split'
  if (active.some(child => child.status === 'in_progress')) return 'in_progress'
  if (active.some(child => child.status === 'blocked')) return 'blocked'
  if (active.some(child => child.status === 'completed' || child.status === 'split')) return 'in_progress'
  return 'pending'
}

export function hasAnyPlanMarker(body) {
  return ANY_PLAN_MARKER_RE.test(String(body ?? ''))
}

function countPlanMarkers(text) {
  const matches = String(text ?? '').match(ANY_PLAN_MARKER_GLOBAL_RE)
  return matches ? matches.length : 0
}

/** Parse only the trailing line as a strict plan marker; reject multi-marker bodies. */
export function parsePlanMarker(body, targetKey) {
  const normalized = normalizeBody(body)
  if (!normalized) return null
  const cut = normalized.lastIndexOf('\n')
  const tail = cut >= 0 ? normalized.slice(cut + 1) : normalized
  const match = PLAN_MARKER_RE.exec(tail)
  if (!match) return null
  const markerCount = countPlanMarkers(normalized)
  if (markerCount !== 1) return { issueKey: match[1], valid: false, reason: 'multiple-plan-markers', markerCount }
  return { issueKey: match[1], valid: !targetKey || match[1] === targetKey }
}

/** Detect obvious unmarked human execution-plan comments so we reconcile instead of duplicating. */
export function isUnmarkedPlanComment(body) {
  const text = normalizeBody(body)
  if (!text) return false
  if (hasAnyPlanMarker(text) || parseWorkMarker(text) || ANY_WORK_RECORD_MARKER_RE.test(text)) return false
  if (PLAN_HEADING_RE.test(text) && (CHECKBOX_ITEM_RE.test(text) || LIST_ITEM_RE.test(text))) return true
  const stateMatches = text.match(STATE_TAG_CHECKBOX_RE)
  return Boolean(stateMatches && stateMatches.length >= 2)
}

/** Classify existing issue comments to enforce at most one unique plan comment per issue. */
export function locatePlanComment(comments, ref) {
  const matched = []
  const abnormal = []
  const unmarked = []
  for (const comment of Array.isArray(comments) ? comments : []) {
    const body = typeof comment?.body === 'string' ? comment.body : ''
    const marker = parsePlanMarker(body, ref.key)
    if (marker?.valid) {
      matched.push(comment)
    } else if (marker || hasAnyPlanMarker(body)) {
      abnormal.push({ comment, reason: marker?.reason === 'multiple-plan-markers' ? 'multiple-plan-markers' : 'malformed-or-foreign-marker' })
    } else if (isUnmarkedPlanComment(body)) {
      unmarked.push(comment)
    }
  }
  if (matched.length === 1 && abnormal.length === 0 && unmarked.length === 0) {
    const comment = matched[0]
    return {
      status: 'unique',
      comment: { ...comment, digest: digestBody(comment.body) },
      candidates: [],
      reason: null,
    }
  }
  if (matched.length === 0 && abnormal.length === 0 && unmarked.length === 0) {
    return { status: 'none', comment: null, candidates: [], reason: null }
  }
  const candidates = [
    ...matched.map(c => ({ rawId: c.rawId ?? null, url: c.url ?? null, author: c.author ?? null, reason: 'duplicate-plan-comment' })),
    ...abnormal.map(({ comment: c, reason }) => ({ rawId: c.rawId ?? null, url: c.url ?? null, author: c.author ?? null, reason })),
    ...unmarked.map(c => ({ rawId: c.rawId ?? null, url: c.url ?? null, author: c.author ?? null, reason: 'unmarked-plan-comment' })),
  ]
  const hasMultipleInComment = abnormal.some(entry => entry.reason === 'multiple-plan-markers')
  const reason = matched.length > 1
    ? '检测到多条计划评论，须先核对归属，禁止擅自覆盖或新建。'
    : hasMultipleInComment
      ? '检测到同一评论内存在多个计划标记，须先核对归属，禁止单凭尾标采信、覆盖或新建。'
      : abnormal.length > 0
        ? '检测到损坏或跨工单的计划标记，须先核对归属，禁止擅自新建。'
        : '检测到无标记但疑似人工执行计划的评论，须先核对归属，禁止自动另建。'
  return {
    status: 'ambiguous',
    comment: null,
    candidates,
    reason,
  }
}

function normalizeStepNode(raw, seenIds, depsToValidate, state, issueKey = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new IssuePlanError('PLAN_INVALID', '计划步骤必须是对象。')
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!STEP_ID_RE.test(id)) throw new IssuePlanError('PLAN_STEP_ID_INVALID', '步骤编号无效：' + String(raw.id ?? ''))
  if (seenIds.has(id)) throw new IssuePlanError('PLAN_STEP_ID_DUPLICATE', '步骤编号重复：' + id)
  seenIds.add(id)

  const titleRes = sanitizeText(raw.title)
  if (!titleRes.text) throw new IssuePlanError('PLAN_INVALID', '步骤 ' + id + ' 标题不能为空。')
  if (titleRes.redacted) state.redacted = true

  const rawChildren = raw.children === undefined ? [] : raw.children
  if (!Array.isArray(rawChildren)) throw new IssuePlanError('PLAN_INVALID', '步骤 ' + id + ' 的 children 必须是数组。')
  const children = rawChildren.map(child => normalizeStepNode(child, seenIds, depsToValidate, state, issueKey))

  const requirement = normalizeOptionalEnum(raw.requirement, REQUIREMENT_ALIASES, 'PLAN_REQUIREMENT_INVALID', '验证要求类型')
  const stage = normalizeOptionalEnum(raw.stage, STAGE_ALIASES, 'PLAN_STAGE_INVALID', '阶段标识')
  const blockerKind = normalizeOptionalEnum(raw.blockerKind, BLOCKER_KIND_ALIASES, 'PLAN_BLOCKER_KIND_INVALID', '阻塞类型')
  const responsibility = normalizeOptionalEnum(raw.responsibility, RESPONSIBILITY_ALIASES, 'PLAN_RESPONSIBILITY_INVALID', '责任归属')

  let status = normalizeState(raw.status)
  if (status === null) status = children.length ? computeParentStatus(children) : 'pending'
  if (children.length && status === 'completed') {
    const effective = children.filter(child => child.status !== 'cancelled')
    const core = effective.filter(child => child.requirement !== 'supplementary')
    const active = core.length > 0 ? core : effective
    if (active.some(child => child.status !== 'completed')) {
      throw new IssuePlanError('PLAN_INVALID_ROLLUP', '父步骤 ' + id + ' 仍有未完成的子步骤，不能标为完成。')
    }
  }
  if (status === 'completed' && blockerKind === 'objective') {
    throw new IssuePlanError('PLAN_UNTESTED_NOT_COMPLETED', '客观阻塞/未测步骤 ' + id + ' 不能标为完成。')
  }
  if (status === 'failed' && blockerKind === 'objective') {
    throw new IssuePlanError('PLAN_OBJECTIVE_NOT_PRODUCT_FAILURE', '客观阻塞步骤 ' + id + ' 不算产品失败，请标为阻塞（blocked）。')
  }

  const reasonRes = raw.reason ? sanitizeText(raw.reason) : { text: '', redacted: false }
  if (reasonRes.redacted) state.redacted = true
  const blockerRes = raw.blocker ? sanitizeText(raw.blocker) : { text: '', redacted: false }
  if (blockerRes.redacted) state.redacted = true
  const ownerRes = raw.owner ? sanitizeText(raw.owner) : { text: '', redacted: false }
  if (ownerRes.redacted) state.redacted = true

  if (status === 'cancelled' && !reasonRes.text) {
    throw new IssuePlanError('PLAN_REASON_REQUIRED', '取消步骤 ' + id + ' 必须保留取消原因。')
  }
  const link = normalizeLink(raw.link)
  if (status === 'split' && !link) {
    throw new IssuePlanError('PLAN_LINK_REQUIRED', '已拆分步骤 ' + id + ' 必须提供承接链接或 owner/repo#N。')
  }
  if (status === 'split' && sameIssueRef(link, issueKey)) {
    throw new IssuePlanError('PLAN_SPLIT_SELF_FORBIDDEN', '已拆分步骤 ' + id + ' 不能指向当前工单自身，禁止通过自拆绕过。')
  }

  const dependsOn = []
  if (raw.dependsOn !== undefined && raw.dependsOn !== null) {
    if (!Array.isArray(raw.dependsOn)) throw new IssuePlanError('PLAN_INVALID', '步骤 ' + id + ' 的 dependsOn 必须是数组。')
    const seen = new Set()
    for (const dep of raw.dependsOn) {
      const depId = typeof dep === 'string' ? dep.trim() : ''
      if (!depId) continue
      if (depId === id) throw new IssuePlanError('PLAN_DEPENDENCY_CYCLE', '步骤 ' + id + ' 不能依赖自身。')
      if (!seen.has(depId)) { seen.add(depId); dependsOn.push(depId) }
    }
  }
  depsToValidate.push({ id, dependsOn })

  return {
    id,
    title: titleRes.text,
    status,
    dependsOn,
    owner: ownerRes.text || null,
    blocker: blockerRes.text || null,
    reason: reasonRes.text || null,
    link,
    requirement,
    stage,
    blockerKind,
    responsibility,
    children,
  }
}

function validateDependencies(depsToValidate, seenIds) {
  const adj = new Map()
  for (const { id, dependsOn } of depsToValidate) {
    for (const dep of dependsOn) {
      if (!seenIds.has(dep)) throw new IssuePlanError('PLAN_DEPENDENCY_UNKNOWN', '步骤 ' + id + ' 引用了不存在的依赖：' + dep)
    }
    adj.set(id, dependsOn)
  }
  const visiting = new Set()
  const visited = new Set()
  function visit(id) {
    if (visited.has(id)) return
    if (visiting.has(id)) throw new IssuePlanError('PLAN_DEPENDENCY_CYCLE', '计划存在循环依赖：' + id)
    visiting.add(id)
    for (const dep of adj.get(id) ?? []) visit(dep)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of adj.keys()) visit(id)
}

function renderStepLines(steps, depth, lines) {
  const indent = '  '.repeat(depth)
  for (const step of steps) {
    const checkbox = step.status === 'completed' ? '[x]' : '[ ]'
    const meta = []
    if (step.dependsOn.length) meta.push('依赖：' + step.dependsOn.join(', '))
    if (step.owner) meta.push('负责：' + step.owner)
    if (step.blocker) meta.push('阻塞：' + step.blocker)
    if (step.reason) meta.push('原因：' + step.reason)
    if (step.link) meta.push('承接：' + step.link)
    if (step.requirement) meta.push('要求：' + PLAN_REQUIREMENTS[step.requirement])
    if (step.stage) meta.push('阶段：' + PLAN_STAGES[step.stage])
    if (step.blockerKind) meta.push('阻塞类型：' + PLAN_BLOCKER_KINDS[step.blockerKind])
    if (step.responsibility) meta.push('责任：' + PLAN_RESPONSIBILITIES[step.responsibility])
    const suffix = meta.length ? ' · ' + meta.join(' · ') : ''
    lines.push(`${indent}- ${checkbox} \`${step.id}\` [${PLAN_STATES[step.status]}] ${step.title}${suffix}`)
    if (step.children.length) renderStepLines(step.children, depth + 1, lines)
  }
}

/** Validate, sanitize, and render a tree-shaped issue plan comment. */
export function prepareIssuePlan(ref, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new IssuePlanError('PLAN_INVALID', '计划必须是对象。')
  }
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new IssuePlanError('PLAN_INVALID', '计划至少需要 1 个步骤。')
  }
  const state = { redacted: false }
  const seenIds = new Set()
  const depsToValidate = []
  const steps = input.steps.map(step => normalizeStepNode(step, seenIds, depsToValidate, state, ref?.key ?? null))
  validateDependencies(depsToValidate, seenIds)

  const explicitOrder = []
  if (input.explicitOrder !== undefined && input.explicitOrder !== null) {
    if (!Array.isArray(input.explicitOrder)) throw new IssuePlanError('PLAN_INVALID', 'explicitOrder 必须是数组。')
    const seen = new Set()
    for (const rawId of input.explicitOrder) {
      const id = typeof rawId === 'string' ? rawId.trim() : ''
      if (!seenIds.has(id)) throw new IssuePlanError('PLAN_ORDER_UNKNOWN', '指定顺序引用了不存在的步骤：' + id)
      if (!seen.has(id)) { seen.add(id); explicitOrder.push(id) }
    }
  }

  const goalRes = input.goal ? sanitizeText(input.goal) : { text: '', redacted: false }
  const noteRes = input.note ? sanitizeText(input.note) : { text: '', redacted: false }
  if (goalRes.redacted || noteRes.redacted) state.redacted = true

  const lines = ['### 执行计划', '']
  lines.push('**工单**：' + ref.owner + '/' + ref.repo + '#' + ref.number)
  if (explicitOrder.length) lines.push('**指定顺序**：' + explicitOrder.join(' → '))
  if (goalRes.text) lines.push('**当前目标**：' + goalRes.text)
  lines.push('')
  renderStepLines(steps, 0, lines)
  if (noteRes.text) lines.push('', '**变更摘要**：' + noteRes.text)
  lines.push('<!-- ghost-hive-issue-plan v1 issue=' + ref.key + ' -->')
  const markdown = lines.join('\n') + '\n'
  if (markdown.length > 60000) throw new IssuePlanError('PLAN_INVALID', '计划正文过长（上限 60000 字符）。')
  return {
    issueKey: ref.key,
    goal: goalRes.text || null,
    explicitOrder,
    note: noteRes.text || null,
    steps,
    markdown,
    digest: digestBody(markdown),
    redacted: state.redacted,
  }
}

const STEP_LINE_RE = /^(\s*)- \[([ xX])\] `([^`]+)` \[([^\]]+)\]\s*(.+)$/
const META_SPLIT_RE = /\s+·\s+(?=(?:依赖|负责|阻塞|原因|承接|要求|阶段|阻塞类型|责任)：)/

/** Parse a rendered plan comment back into structured steps and detect checkbox mismatches. */
export function parseIssuePlan(markdown, targetKey) {
  const normalized = normalizeBody(markdown)
  const marker = parsePlanMarker(normalized, targetKey)
  const lines = normalized.split('\n')
  const explicitOrder = []
  let goal = null
  let note = null
  const steps = []
  const stack = []
  const checkboxMismatches = []

  for (const line of lines) {
    if (line.startsWith('**指定顺序**：')) {
      const value = line.slice('**指定顺序**：'.length).trim()
      for (const token of value.split(/\s*→\s*|\s*,\s*/).filter(Boolean)) explicitOrder.push(token)
      continue
    }
    if (line.startsWith('**当前目标**：')) {
      goal = line.slice('**当前目标**：'.length).trim() || null
      continue
    }
    if (line.startsWith('**变更摘要**：')) {
      note = line.slice('**变更摘要**：'.length).trim() || null
      continue
    }
    const match = STEP_LINE_RE.exec(line)
    if (!match) continue
    const depth = Math.floor(match[1].length / 2)
    const checked = match[2].toLowerCase() === 'x'
    const id = match[3].trim()
    const statusLabel = match[4].trim()
    const status = STATE_ALIASES.get(statusLabel) ?? null
    if (!status) continue
    if (checked !== (status === 'completed')) {
      checkboxMismatches.push({ id, checked, status, statusLabel })
    }
    const parts = match[5].split(META_SPLIT_RE)
    const title = parts[0].trim()
    const node = { id, title, status, dependsOn: [], owner: null, blocker: null, reason: null, link: null, requirement: null, stage: null, blockerKind: null, responsibility: null, children: [] }
    for (const extra of parts.slice(1)) {
      if (extra.startsWith('依赖：')) node.dependsOn = extra.slice(3).split(/\s*,\s*/).filter(Boolean)
      else if (extra.startsWith('负责：')) node.owner = extra.slice(3).trim() || null
      else if (extra.startsWith('阻塞类型：')) node.blockerKind = BLOCKER_KIND_ALIASES.get(extra.slice(5).trim().toLowerCase()) ?? BLOCKER_KIND_ALIASES.get(extra.slice(5).trim()) ?? null
      else if (extra.startsWith('阻塞：')) node.blocker = extra.slice(3).trim() || null
      else if (extra.startsWith('原因：')) node.reason = extra.slice(3).trim() || null
      else if (extra.startsWith('承接：')) node.link = extra.slice(3).trim() || null
      else if (extra.startsWith('要求：')) node.requirement = REQUIREMENT_ALIASES.get(extra.slice(3).trim().toLowerCase()) ?? REQUIREMENT_ALIASES.get(extra.slice(3).trim()) ?? null
      else if (extra.startsWith('阶段：')) node.stage = STAGE_ALIASES.get(extra.slice(3).trim().toLowerCase()) ?? STAGE_ALIASES.get(extra.slice(3).trim()) ?? null
      else if (extra.startsWith('责任：')) node.responsibility = RESPONSIBILITY_ALIASES.get(extra.slice(3).trim().toLowerCase()) ?? RESPONSIBILITY_ALIASES.get(extra.slice(3).trim()) ?? null
    }
    while (stack.length > depth) stack.pop()
    if (stack.length === 0) steps.push(node)
    else stack[stack.length - 1].children.push(node)
    stack.push(node)
  }

  return {
    marker,
    goal,
    explicitOrder,
    note,
    steps,
    checkboxMismatches,
    digest: digestBody(normalized),
    valid: Boolean(marker?.valid) && checkboxMismatches.length === 0 && steps.length > 0,
  }
}

/** Return pending steps whose real dependencies are completed, honoring explicitOrder over numbering. */
export function computeReadySteps(plan) {
  const all = []
  const byId = new Map()
  const walk = nodes => {
    for (const node of nodes ?? []) {
      all.push(node)
      byId.set(node.id, node)
      if (node.children?.length) walk(node.children)
    }
  }
  walk(plan?.steps)

  const ready = all.filter(node => {
    if (node.status !== 'pending') return false
    if (node.children?.length) return false
    return (node.dependsOn ?? []).every(depId => byId.get(depId)?.status === 'completed')
  })

  const orderIndex = new Map((plan?.explicitOrder ?? []).map((id, idx) => [id, idx]))
  const declIndex = new Map(all.map((node, idx) => [node.id, idx]))
  return ready.sort((a, b) => {
    const ai = orderIndex.has(a.id) ? orderIndex.get(a.id) : Number.MAX_SAFE_INTEGER
    const bi = orderIndex.has(b.id) ? orderIndex.get(b.id) : Number.MAX_SAFE_INTEGER
    if (ai !== bi) return ai - bi
    return (declIndex.get(a.id) ?? 0) - (declIndex.get(b.id) ?? 0)
  })
}

/** Validate, filter noise, redact, and format a plan-linked work-record comment compatible with work-record markers. */
export function preparePlanWorkRecord(ref, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new IssuePlanError('PLAN_RECORD_INVALID', '工作记录必须是对象。')
  }
  const rawCategory = String(input.category ?? '').trim()
  if (isCommandNoise('', rawCategory)) {
    throw new IssuePlanError('PLAN_RECORD_NOISE_REJECTED', '普通命令流水或轮询日志不入档。')
  }
  const category = CATEGORY_ALIASES.get(rawCategory.toLowerCase()) ?? CATEGORY_ALIASES.get(rawCategory)
  if (!category) throw new IssuePlanError('PLAN_RECORD_INVALID', '工作记录类别必须是 plan_adjustment、outcome 或 blocker_change。')

  const rawTitle = String(input.title ?? '')
  const rawSummary = String(input.summary ?? '')
  const rawReason = String(input.reason ?? '')
  const rawBlocker = String(input.blocker ?? '')
  const rawUnblock = String(input.unblockCondition ?? '')
  if (isCommandNoise(rawSummary, rawCategory) || isCommandNoise(rawReason, rawCategory) || isCommandNoise(rawBlocker, rawCategory)) {
    throw new IssuePlanError('PLAN_RECORD_NOISE_REJECTED', '检测到普通命令流水、ANSI 日志或轮询输出，拒绝入档。')
  }

  const title = sanitizeText(rawTitle)
  const summary = sanitizeText(rawSummary)
  const reason = sanitizeText(rawReason)
  const blocker = sanitizeText(rawBlocker)
  const unblock = sanitizeText(rawUnblock)
  if (!title.text || !summary.text) {
    throw new IssuePlanError('PLAN_RECORD_INVALID', '工作记录必须包含非空标题与结论摘要。')
  }
  if (category === 'plan_adjustment' && !reason.text) {
    throw new IssuePlanError('PLAN_REASON_REQUIRED', '计划调整记录必须写明调整原因。')
  }

  const evidence = []
  let evidenceRedacted = false
  if (Array.isArray(input.evidence)) {
    for (const item of input.evidence) {
      const rawUrl = typeof item === 'string' ? item : item?.url
      if (typeof rawUrl !== 'string') throw new IssuePlanError('PLAN_LINK_INVALID', '证据缺少有效的 http(s) 链接。')
      const cleanUrl = sanitizeEvidenceUrl(rawUrl)
      if (!cleanUrl) throw new IssuePlanError('PLAN_LINK_INVALID', '证据只接受公开 http(s) 链接，拒绝本机路径和凭据。')
      if (cleanUrl !== rawUrl.trim().replace(/\/$/, '')) evidenceRedacted = true
      const labelRes = item?.label ? sanitizeText(item.label) : { text: new URL(cleanUrl).hostname, redacted: false }
      if (labelRes.redacted) evidenceRedacted = true
      evidence.push({ label: labelRes.text || new URL(cleanUrl).hostname, url: cleanUrl })
    }
  }

  const redacted = title.redacted || summary.redacted || reason.redacted || blocker.redacted || unblock.redacted || evidenceRedacted
  const canonical = JSON.stringify({
    issue: ref.key,
    category,
    title: title.text,
    summary: summary.text,
    reason: reason.text || null,
    blocker: blocker.text || null,
    unblockCondition: unblock.text || null,
    evidence,
  })
  const workKey = 'wr-' + crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  const lines = [
    '### ' + title.text,
    '',
    '**工作记录**：' + PLAN_RECORD_CATEGORIES[category] + ' · ' + workKey,
    '',
    '**关键结论**',
    summary.text,
  ]
  if (reason.text) lines.push('', '**调整原因**', reason.text)
  if (blocker.text || unblock.text) {
    lines.push('', '**阻塞与解除条件**')
    if (blocker.text) lines.push('- 阻塞：' + blocker.text)
    if (unblock.text) lines.push('- 解除条件：' + unblock.text)
  }
  if (evidence.length) {
    lines.push('', '**必要证据**')
    for (const item of evidence) lines.push('- ' + item.label + '：<' + item.url + '>')
  }
  const prefix = lines.join('\n').trimEnd()
  const contentDigest = crypto.createHash('sha256').update(prefix).digest('hex')
  const marker = '<!-- ghost-hive-work-record v1 issue=' + ref.key + ' key=' + workKey + ' content=' + contentDigest + ' -->'
  const markdown = prefix + '\n' + marker + '\n'
  return {
    workKey,
    category,
    title: title.text,
    summary: summary.text,
    reason: reason.text || null,
    blocker: blocker.text || null,
    unblockCondition: unblock.text || null,
    evidence,
    markdown,
    contentDigest,
    digest: digestBody(markdown),
    redacted,
  }
}

function sanitizeParsedPlan(rawBody, targetKey) {
  const sanitized = sanitizeReadbackBody(rawBody)
  const parsed = parseIssuePlan(sanitized.text, targetKey)
  return { ...parsed, digest: digestBody(rawBody), redacted: sanitized.redacted }
}

/** Read-only: locate and parse the issue's unique plan comment without modifying anything. */
export async function readIssuePlan({ exec, env = process.env, ghPath = 'gh', repoPath, originUrl = null, expectedLogin = null, reference, preflight = null, signal = null }) {
  const ref = parseWorkReference(reference)
  const { viewer, issue } = preflight ?? await readIssueWithViewer({ exec, env, ghPath, repoPath, originUrl, expectedLogin, ref, signal })
  const located = locatePlanComment(issue.comments, ref)
  return {
    ref,
    viewer,
    issueUrl: issue.url,
    issueState: issue.state,
    locked: issue.locked,
    status: located.status,
    comment: located.comment ? { rawId: located.comment.rawId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest } : null,
    candidates: located.candidates,
    reason: located.reason,
    plan: located.comment ? sanitizeParsedPlan(located.comment.body, ref.key) : null,
  }
}

function findWorkRecordComments(comments, ref, workKey) {
  const hits = []
  for (const comment of Array.isArray(comments) ? comments : []) {
    const marker = parseWorkMarker(comment?.body ?? '', ref.key)
    if (marker?.valid && marker.workKey === workKey) hits.push(comment)
  }
  return hits
}

function sameAuthor(comment, login) {
  return typeof comment?.author === 'string' && typeof login === 'string' && comment.author.toLowerCase() === login.toLowerCase()
}

function normalizePlanAction(action) {
  const value = action === undefined || action === null || action === '' ? 'sync' : String(action).trim().toLowerCase()
  if (!PLAN_ACTIONS.has(value)) {
    throw new IssuePlanError('PLAN_ACTION_INVALID', '计划操作只接受 create、update 或 sync。')
  }
  return value
}

/**
 * Re-read, validate, and create/update the single unique plan comment on an issue.
 * Never edits the issue body. Refuses ambiguous matches (including unmarked human
 * plan comments), enforces expectedCommentDigest on updates, skips no-op rewrites,
 * and refuses to report success unless readback confirms one unique matching comment.
 */
export async function syncIssuePlan({
  exec,
  env = process.env,
  ghPath = 'gh',
  repoPath,
  originUrl = null,
  expectedLogin = null,
  reference,
  plan,
  record = null,
  basePlan = null,
  expectedCommentDigest = null,
  action = 'sync',
  mode = 'sync',
  preflight = null,
  onBeforeWrite = null,
  onWriteOutcome = null,
  signal = null,
}) {
  const ref = parseWorkReference(reference)
  if (mode === 'investigate') {
    const current = await readIssuePlan({ exec, env, ghPath, repoPath, originUrl, expectedLogin, reference, preflight, signal })
    return { ...current, wrote: false, verified: false, record: null }
  }
  const normalizedAction = normalizePlanAction(action)
  const expectedDigest = typeof expectedCommentDigest === 'string' && expectedCommentDigest.trim() !== ''
    ? expectedCommentDigest.trim().toLowerCase()
    : null
  let targetPlan = prepareIssuePlan(ref, plan)
  const preparedPlan = targetPlan
  const preparedRecord = record ? preparePlanWorkRecord(ref, record) : null

  const loaded = preflight ?? await readIssueWithViewer({ exec, env, ghPath, repoPath, originUrl, expectedLogin, ref, signal })
  const viewer = loaded.viewer
  const cleanEnv = loaded.cleanEnv ?? loaded.env
  const issue = loaded.issue
  if (issue.locked) throw new IssuePlanError('ISSUE_LOCKED', '工单已锁定，未写入计划或工作记录。')

  const located = locatePlanComment(issue.comments, ref)
  if (located.status === 'ambiguous') {
    return {
      status: 'ambiguous',
      wrote: false,
      verified: false,
      ref,
      viewer,
      candidates: located.candidates,
      reason: located.reason,
      comment: null,
      plan: null,
      record: null,
    }
  }
  if (located.status === 'none' && normalizedAction === 'update') {
    throw new IssuePlanError('PLAN_NOT_FOUND', '当前工单尚未建立唯一计划评论，请先使用 create 创建。')
  }

  let planStatus = 'none'
  let planComment = null
  let planVerified = false
  let planWrote = false
  let readback = null
  const ghOpts = { exec, env, ghPath, repoPath, originUrl, ref, cleanEnv, signal }

  let mergedApplied = false
  if (located.status === 'unique') {
    const remoteMeta = { rawId: located.comment.rawId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest }
    if (located.comment.digest === preparedPlan.digest && (!expectedDigest || located.comment.digest === expectedDigest || basePlan)) {
      // Idempotent no-op: identical content must not trigger PATCH or POST.
      planStatus = 'unchanged'
      planComment = remoteMeta
      planVerified = true
      readback = issue
    } else if (expectedDigest && located.comment.digest !== expectedDigest) {
      const sanitizedRemote = sanitizeParsedPlan(located.comment.body, ref.key)
      if (!basePlan) {
        return {
          status: 'conflict',
          wrote: false,
          verified: false,
          ref,
          viewer,
          comment: remoteMeta,
          remote: sanitizedRemote,
          local: preparedPlan,
          conflicts: [],
          reason: '计划评论已被外部更新，已保留双方内容，请先合并后再写回。',
          record: null,
        }
      }
      let preparedBase
      try {
        preparedBase = prepareIssuePlan(ref, basePlan)
      } catch (error) {
        return {
          status: 'conflict',
          wrote: false,
          verified: false,
          ref,
          viewer,
          comment: remoteMeta,
          remote: sanitizedRemote,
          local: preparedPlan,
          base: basePlan,
          conflicts: [{ scope: 'plan', field: 'base-invalid', reason: String(error?.message ?? error) }],
          reason: '三方合并提供的 basePlan 无法通过结构核验，已保留双方依据，拒绝自动合并覆盖。',
          record: null,
        }
      }
      if (preparedBase.digest !== expectedDigest) {
        return {
          status: 'conflict',
          wrote: false,
          verified: false,
          ref,
          viewer,
          comment: remoteMeta,
          remote: sanitizedRemote,
          local: preparedPlan,
          base: basePlan,
          conflicts: [{ scope: 'plan', field: 'base-digest-mismatch', expectedDigest, baseDigest: preparedBase.digest, reason: '三方合并提供的 basePlan 与原可信摘要 expectedCommentDigest 不符。' }],
          reason: '三方合并提供的 basePlan 与原可信摘要不符，已保留双方依据，拒绝自动合并覆盖。',
          record: null,
        }
      }
      let remoteLossless = false
      if (sanitizedRemote.valid && !sanitizedRemote.redacted) {
        try {
          const rerendered = prepareIssuePlan(ref, {
            goal: sanitizedRemote.goal ?? undefined,
            explicitOrder: sanitizedRemote.explicitOrder?.length ? sanitizedRemote.explicitOrder : undefined,
            note: sanitizedRemote.note ?? undefined,
            steps: sanitizedRemote.steps,
          })
          remoteLossless = normalizeBody(rerendered.markdown) === normalizeBody(located.comment.body)
        } catch {
          remoteLossless = false
        }
      }
      if (!remoteLossless) {
        return {
          status: 'conflict',
          wrote: false,
          verified: false,
          ref,
          viewer,
          comment: remoteMeta,
          remote: sanitizedRemote,
          local: preparedPlan,
          base: preparedBase,
          conflicts: [{ scope: 'plan', field: 'remote-lossy', reason: '远端计划评论含无法无损解析的人工文本、脱敏改动或非标准结构。' }],
          reason: '远端计划评论含无法无损解析的人工文本，已保留双方依据，拒绝自动合并覆盖。',
          record: null,
        }
      }
      const mergeOutcome = mergeIssuePlans(preparedBase, preparedPlan, sanitizedRemote)
      if (mergeOutcome.status !== 'merged') {
        return {
          status: 'conflict',
          wrote: false,
          verified: false,
          ref,
          viewer,
          comment: remoteMeta,
          remote: sanitizedRemote,
          local: preparedPlan,
          base: basePlan,
          conflicts: mergeOutcome.conflicts,
          reason: '本地更新与外部更新存在冲突，已保留双方依据，未覆盖远端。',
          record: null,
        }
      }
      try {
        targetPlan = prepareIssuePlan(ref, mergeOutcome.merged)
      } catch (error) {
        return {
          status: 'conflict',
          wrote: false,
          verified: false,
          ref,
          viewer,
          comment: remoteMeta,
          remote: sanitizedRemote,
          local: preparedPlan,
          base: basePlan,
          conflicts: [{ scope: 'plan', field: 'merged-invalid', reason: String(error?.message ?? error) }],
          reason: '合并后的计划未通过结构核验，已保留双方依据，未覆盖远端。',
          record: null,
        }
      }
      if (targetPlan.digest === located.comment.digest) {
        planStatus = 'unchanged'
        planComment = remoteMeta
        planVerified = true
        readback = issue
      } else {
        mergedApplied = true
      }
    } else if (normalizedAction === 'create') {
      return {
        status: 'conflict',
        wrote: false,
        verified: false,
        ref,
        viewer,
        comment: remoteMeta,
        remote: sanitizeParsedPlan(located.comment.body, ref.key),
        local: preparedPlan,
        conflicts: [],
        reason: '唯一计划评论已存在且内容不同，请使用 update 并传入 expectedCommentDigest。',
        record: null,
      }
    } else if (!expectedDigest) {
      return {
        status: 'conflict',
        wrote: false,
        verified: false,
        ref,
        viewer,
        comment: remoteMeta,
        remote: sanitizeParsedPlan(located.comment.body, ref.key),
        local: preparedPlan,
        conflicts: [],
        reason: '更新已有计划评论必须提供当前评论的 expectedCommentDigest，以防覆盖外部更新。',
        record: null,
      }
    }
  }

  if (planStatus !== 'unchanged') {
    let target = null
    let expectedId = null
    const baselineCommentIds = issue.comments.map(c => targetCommentUrl(c.url, ref)?.commentId).filter(id => Number.isSafeInteger(id))
    if (located.status === 'none') {
      if (typeof onBeforeWrite === 'function') {
        await onBeforeWrite({
          operation: 'create',
          targetCommentId: null,
          preWriteRemoteDigest: null,
          expectedDigest: targetPlan.digest,
          markdown: targetPlan.markdown,
          plan: targetPlan,
          baselineCommentIds,
        })
      }
      try {
        target = await postIssueComment({ ...ghOpts, markdown: targetPlan.markdown })
        planWrote = true
      } catch (error) {
        let readSucceeded = false
        try {
          readback = await readIssueSnapshot(ghOpts)
          readSucceeded = true
        } catch {
          readback = null
        }
        const after = readback ? locatePlanComment(readback.comments, ref) : null
        if (after?.status === 'unique' && after.comment.digest === targetPlan.digest && sameAuthor(after.comment, viewer)) {
          target = { url: after.comment.url, commentId: after.comment.rawId }
          planWrote = true
        } else if (after?.status === 'ambiguous') {
          if (typeof onWriteOutcome === 'function') {
            await onWriteOutcome({ outcome: 'ambiguous', operation: 'create', wrote: false, readSucceeded, candidates: after.candidates, reason: after.reason })
          }
          return {
            status: 'ambiguous',
            wrote: false,
            verified: false,
            redacted: targetPlan.redacted,
            ref,
            viewer,
            candidates: after.candidates,
            reason: after.reason,
            comment: null,
            plan: null,
            record: null,
          }
        } else {
          if (typeof onWriteOutcome === 'function') {
            await onWriteOutcome({ outcome: 'unconfirmed', operation: 'create', wrote: false, readSucceeded, error })
            return {
              status: 'unverified',
              wrote: false,
              verified: false,
              redacted: targetPlan.redacted,
              ref,
              viewer,
              comment: null,
              reason: readSucceeded
                ? '创建计划评论失败且即时读回未发现新评论；已保留待核实状态，须再次确认缺席后补写。'
                : '创建计划评论回执不明且即时读回失败；已保留待核实状态，恢复后先查重再决定。',
              plan: targetPlan,
              record: null,
            }
          }
          throw new IssuePlanError('PLAN_WRITE_UNCONFIRMED', '创建计划评论回执不明，已阻止重复写入；请先读回核实。')
        }
      }
      planStatus = 'created'
    } else {
      let rawId = Number(located.comment.rawId)
      if (!Number.isSafeInteger(rawId) || rawId <= 0) {
        const parsed = targetCommentUrl(located.comment.url, ref)
        if (!parsed) throw new IssuePlanError('PLAN_COMMENT_ID_MISSING', '现有计划评论缺少可核实的评论 ID，拒绝新建第二条。')
        rawId = parsed.commentId
      }
      expectedId = rawId
      if (typeof onBeforeWrite === 'function') {
        await onBeforeWrite({
          operation: 'update',
          targetCommentId: expectedId,
          preWriteRemoteDigest: located.comment.digest,
          expectedDigest: targetPlan.digest,
          markdown: targetPlan.markdown,
          plan: targetPlan,
          baselineCommentIds,
        })
      }
      try {
        target = await updateIssueComment({ ...ghOpts, commentId: expectedId, markdown: targetPlan.markdown })
        planWrote = true
      } catch (error) {
        let readSucceeded = false
        try {
          readback = await readIssueSnapshot(ghOpts)
          readSucceeded = true
        } catch {
          readback = null
        }
        const after = readback ? locatePlanComment(readback.comments, ref) : null
        if (after?.status === 'unique' && Number(after.comment.rawId) === expectedId && after.comment.digest === targetPlan.digest) {
          target = { url: after.comment.url, commentId: expectedId }
          planWrote = true
        } else if (after?.status === 'ambiguous') {
          if (typeof onWriteOutcome === 'function') {
            await onWriteOutcome({ outcome: 'ambiguous', operation: 'update', wrote: false, readSucceeded, candidates: after.candidates, reason: after.reason })
          }
          return {
            status: 'ambiguous',
            wrote: false,
            verified: false,
            redacted: targetPlan.redacted,
            ref,
            viewer,
            candidates: after.candidates,
            reason: after.reason,
            comment: null,
            plan: null,
            record: null,
          }
        } else {
          if (typeof onWriteOutcome === 'function') {
            await onWriteOutcome({ outcome: 'unconfirmed', operation: 'update', wrote: false, readSucceeded, error })
            return {
              status: 'unverified',
              wrote: false,
              verified: false,
              redacted: targetPlan.redacted,
              ref,
              viewer,
              comment: { rawId: expectedId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest },
              reason: readSucceeded
                ? '更新计划评论失败且即时读回未见新内容；已保留待核实状态，须再次确认后再补写。'
                : '更新计划评论回执不明且即时读回失败；已保留待核实状态，恢复后先查重再决定。',
              plan: targetPlan,
              record: null,
            }
          }
          throw new IssuePlanError('PLAN_WRITE_UNCONFIRMED', '更新计划评论回执不明，已阻止重复写入；请先读回核实。')
        }
      }
      planStatus = mergedApplied ? 'merged' : 'updated'
    }

    if (!readback) {
      try {
        readback = await readIssueSnapshot(ghOpts)
      } catch (error) {
        if (typeof onWriteOutcome === 'function') {
          await onWriteOutcome({ outcome: 'unconfirmed', operation: expectedId === null ? 'create' : 'update', wrote: planWrote, readSucceeded: false, target, error })
        }
        return {
          status: 'unverified',
          wrote: planWrote,
          verified: false,
          redacted: targetPlan.redacted,
          ref,
          viewer,
          comment: { rawId: target.commentId ?? expectedId, url: target.url, author: viewer, digest: null },
          reason: '写入已返回目标地址，但读回暂不可用；保留待核实，恢复后先查重再核验。',
          plan: targetPlan,
          record: null,
        }
      }
    }
    const after = locatePlanComment(readback.comments, ref)
    if (after.status === 'ambiguous') {
      if (typeof onWriteOutcome === 'function') {
        await onWriteOutcome({ outcome: 'ambiguous', operation: expectedId === null ? 'create' : 'update', wrote: planWrote, readSucceeded: true, candidates: after.candidates, reason: after.reason })
      }
      return {
        status: 'ambiguous',
        wrote: planWrote,
        verified: false,
        redacted: targetPlan.redacted,
        ref,
        viewer,
        candidates: after.candidates,
        reason: after.reason,
        comment: null,
        plan: null,
        record: null,
      }
    }
    const idMatches = expectedId === null || Number(after.comment?.rawId) === expectedId
    const matchesTarget = after.status === 'unique'
      && after.comment.url === target.url
      && idMatches
      && after.comment.digest === targetPlan.digest
      && Boolean(parsePlanMarker(after.comment.body, ref.key)?.valid)
    if (!matchesTarget) {
      if (typeof onWriteOutcome === 'function') {
        await onWriteOutcome({ outcome: 'unverified', operation: expectedId === null ? 'create' : 'update', wrote: planWrote, readSucceeded: true, target, comment: after.comment ?? null })
      }
      return {
        status: 'unverified',
        wrote: planWrote,
        verified: false,
        redacted: targetPlan.redacted,
        ref,
        viewer,
        comment: after.comment ? { rawId: after.comment.rawId, url: after.comment.url, author: after.comment.author, digest: after.comment.digest } : { rawId: target.commentId ?? expectedId, url: target.url, author: viewer, digest: null },
        reason: '回读未能唯一确认与写入一致的计划评论，未报成功，请先核对。',
        plan: null,
        record: null,
      }
    }
    planVerified = true
    planComment = { rawId: after.comment.rawId ?? target.commentId, url: after.comment.url, author: after.comment.author ?? viewer, digest: after.comment.digest }
    if (typeof onWriteOutcome === 'function') {
      await onWriteOutcome({ outcome: 'verified', operation: expectedId === null ? 'create' : 'update', wrote: planWrote, readSucceeded: true, comment: planComment, plan: targetPlan, merged: mergedApplied })
    }
  }

  let recordResult = null
  if (preparedRecord) {
    const existing = findWorkRecordComments(readback.comments, ref, preparedRecord.workKey)
    if (existing.length > 1) {
      recordResult = {
        status: 'ambiguous',
        wrote: false,
        verified: false,
        workKey: preparedRecord.workKey,
        category: preparedRecord.category,
        redacted: preparedRecord.redacted,
        url: null,
      }
    } else if (existing.length === 1) {
      recordResult = {
        status: 'reused',
        wrote: false,
        verified: true,
        workKey: preparedRecord.workKey,
        category: preparedRecord.category,
        redacted: preparedRecord.redacted,
        url: existing[0].url,
      }
    } else {
      let target = null
      let recordReadback = null
      try {
        target = await postIssueComment({ ...ghOpts, markdown: preparedRecord.markdown })
      } catch {
        recordReadback = await readIssueSnapshot(ghOpts)
        const after = findWorkRecordComments(recordReadback.comments, ref, preparedRecord.workKey)
        if (after.length === 1 && digestBody(after[0].body) === preparedRecord.digest && sameAuthor(after[0], viewer)) {
          target = { url: after[0].url, commentId: after[0].rawId }
        } else {
          throw new IssuePlanError('PLAN_RECORD_WRITE_UNCONFIRMED', '追加工作记录回执不明，已阻止重复写入；请先读回核实。')
        }
      }
      if (!recordReadback) recordReadback = await readIssueSnapshot(ghOpts)
      const found = findWorkRecordComments(recordReadback.comments, ref, preparedRecord.workKey)
      const ok = found.length === 1
        && found[0].url === target.url
        && digestBody(found[0].body) === preparedRecord.digest
        && sameAuthor(found[0], viewer)
      recordResult = {
        status: ok ? 'created' : (found.length > 1 ? 'ambiguous' : 'unverified'),
        wrote: true,
        verified: ok,
        workKey: preparedRecord.workKey,
        category: preparedRecord.category,
        redacted: preparedRecord.redacted,
        url: ok ? found[0].url : target.url,
      }
    }
  }

  return {
    status: planStatus,
    wrote: planWrote || recordResult?.wrote === true,
    verified: planVerified && (!recordResult || recordResult.verified === true),
    merged: mergedApplied,
    redacted: targetPlan.redacted || recordResult?.redacted === true,
    ref,
    viewer,
    comment: planComment,
    plan: targetPlan,
    record: recordResult,
  }
}

/** Deterministic single ledger key for an issue's unique plan comment inside a space (#251). */
export function planSyncWorkKey(spaceId, issueKey) {
  return 'wr-' + crypto.createHash('sha256').update('plan|' + String(spaceId ?? '') + '|' + String(issueKey ?? '')).digest('hex').slice(0, 16)
}

/** True only when a previously verified remote plan baseline is persisted locally. */
export function hasReliablePlanBaseline(record) {
  const baseline = record?.baseline
  return Boolean(
    baseline
    && typeof baseline.comment?.digest === 'string'
    && baseline.comment.digest.length === 64
    && Array.isArray(baseline.plan?.steps)
    && baseline.plan.steps.length > 0,
  )
}

const MERGE_SCALAR_FIELDS = ['title', 'status', 'owner', 'blocker', 'reason', 'link', 'requirement', 'stage', 'blockerKind', 'responsibility']

function normalizeNullableString(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return text === '' ? null : text
}

function normalizeDepsArray(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(v => String(v ?? '').trim()).filter(Boolean))]
}

function depsEqual(a, b) {
  const sa = [...normalizeDepsArray(a)].sort()
  const sb = [...normalizeDepsArray(b)].sort()
  return sa.length === sb.length && sa.every((v, i) => v === sb[i])
}

function stepFieldsEqual(a, b) {
  if (!a || !b) return false
  for (const field of MERGE_SCALAR_FIELDS) {
    if (normalizeNullableString(a[field]) !== normalizeNullableString(b[field])) return false
  }
  return depsEqual(a.dependsOn, b.dependsOn)
}

function normalizeMergeStep(raw) {
  return {
    id: String(raw.id).trim(),
    title: String(raw.title ?? '').trim(),
    status: normalizeState(raw.status) ?? (Array.isArray(raw.children) && raw.children.length ? computeParentStatus(raw.children.map(normalizeMergeStep)) : 'pending'),
    dependsOn: normalizeDepsArray(raw.dependsOn),
    owner: normalizeNullableString(raw.owner),
    blocker: normalizeNullableString(raw.blocker),
    reason: normalizeNullableString(raw.reason),
    link: normalizeNullableString(raw.link),
    requirement: normalizeOptionalEnum(raw.requirement, REQUIREMENT_ALIASES, 'PLAN_REQUIREMENT_INVALID', '验证要求类型'),
    stage: normalizeOptionalEnum(raw.stage, STAGE_ALIASES, 'PLAN_STAGE_INVALID', '阶段标识'),
    blockerKind: normalizeOptionalEnum(raw.blockerKind, BLOCKER_KIND_ALIASES, 'PLAN_BLOCKER_KIND_INVALID', '阻塞类型'),
    responsibility: normalizeOptionalEnum(raw.responsibility, RESPONSIBILITY_ALIASES, 'PLAN_RESPONSIBILITY_INVALID', '责任归属'),
  }
}

function indexPlanSteps(steps) {
  const byId = new Map()
  const order = []
  const walk = (nodes, parentId) => {
    for (const raw of Array.isArray(nodes) ? nodes : []) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue
      const step = normalizeMergeStep(raw)
      if (!byId.has(step.id)) {
        byId.set(step.id, { step, parentId, hasChildren: Array.isArray(raw.children) && raw.children.length > 0 })
        order.push(step.id)
      }
      if (Array.isArray(raw.children) && raw.children.length > 0) walk(raw.children, step.id)
    }
  }
  walk(steps, null)
  return { byId, order }
}

function mergeOrderArray(base, local, remote) {
  const norm = arr => Array.isArray(arr) ? arr.map(v => String(v ?? '').trim()).filter(Boolean) : []
  const b = norm(base), l = norm(local), r = norm(remote)
  const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i])
  if (same(l, b)) return { ok: true, value: r }
  if (same(r, b)) return { ok: true, value: l }
  if (same(l, r)) return { ok: true, value: l }
  return { ok: false, base: b, local: l, remote: r }
}

function mergeNullableText(base, local, remote) {
  const b = normalizeNullableString(base)
  const l = normalizeNullableString(local)
  const r = normalizeNullableString(remote)
  if (l === b) return { ok: true, value: r }
  if (r === b) return { ok: true, value: l }
  if (l === r) return { ok: true, value: l }
  return { ok: false, base: b, local: l, remote: r }
}

/**
 * Deterministic 3-way merge of tree-shaped issue plans (#251).
 * Preserves disjoint local & external step updates, rejects checkbox-mismatched
 * remote edits, and reports explicit conflicts without dropping either side.
 */
export function mergeIssuePlans(basePlan, localPlan, remotePlan) {
  if (!basePlan || !localPlan || !remotePlan) {
    return { status: 'conflict', merged: null, conflicts: [{ scope: 'plan', field: 'missing-plan', base: Boolean(basePlan), local: Boolean(localPlan), remote: Boolean(remotePlan) }] }
  }
  if (remotePlan.valid === false || (Array.isArray(remotePlan.checkboxMismatches) && remotePlan.checkboxMismatches.length > 0)) {
    return {
      status: 'conflict',
      merged: null,
      conflicts: [{ scope: 'plan', field: 'remote-invalid', mismatches: remotePlan.checkboxMismatches ?? [], reason: '远端计划存在勾选不一致或无法可靠解析，已保留双方内容。' }],
    }
  }
  const conflicts = []
  const goalRes = mergeNullableText(basePlan.goal, localPlan.goal, remotePlan.goal)
  if (!goalRes.ok) conflicts.push({ scope: 'plan', field: 'goal', base: goalRes.base, local: goalRes.local, remote: goalRes.remote })

  const orderRes = mergeOrderArray(basePlan.explicitOrder, localPlan.explicitOrder, remotePlan.explicitOrder)
  if (!orderRes.ok) conflicts.push({ scope: 'plan', field: 'explicitOrder', base: orderRes.base, local: orderRes.local, remote: orderRes.remote })

  const noteRes = mergeNullableText(basePlan.note, localPlan.note, remotePlan.note)
  const mergedNote = noteRes.ok ? noteRes.value : [noteRes.local, noteRes.remote].filter(Boolean).join('；')

  const baseIdx = indexPlanSteps(basePlan.steps)
  const localIdx = indexPlanSteps(localPlan.steps)
  const remoteIdx = indexPlanSteps(remotePlan.steps)

  // Stable order: base order, then remote additions, then local additions.
  const allIds = []
  const seenIds = new Set()
  for (const id of [...baseIdx.order, ...remoteIdx.order, ...localIdx.order]) {
    if (!seenIds.has(id)) { seenIds.add(id); allIds.push(id) }
  }

  const surviving = new Map()
  const parentOf = new Map()
  const directStatusConflict = new Set()

  for (const id of allIds) {
    const b = baseIdx.byId.get(id) ?? null
    const l = localIdx.byId.get(id) ?? null
    const r = remoteIdx.byId.get(id) ?? null

    if (b && !l && !r) continue
    if (b && !l && r) {
      if (!stepFieldsEqual(b.step, r.step) || b.parentId !== r.parentId) {
        conflicts.push({ scope: 'step', stepId: id, field: 'removed', base: b.step, local: null, remote: r.step })
      }
      continue
    }
    if (b && l && !r) {
      if (!stepFieldsEqual(b.step, l.step) || b.parentId !== l.parentId) {
        conflicts.push({ scope: 'step', stepId: id, field: 'removed', base: b.step, local: l.step, remote: null })
      }
      continue
    }
    if (!b && l && !r) {
      surviving.set(id, { ...l.step, children: [] })
      parentOf.set(id, l.parentId)
      continue
    }
    if (!b && !l && r) {
      surviving.set(id, { ...r.step, children: [] })
      parentOf.set(id, r.parentId)
      continue
    }
    if (!b && l && r) {
      if (stepFieldsEqual(l.step, r.step) && l.parentId === r.parentId) {
        surviving.set(id, { ...l.step, children: [] })
        parentOf.set(id, l.parentId)
      } else {
        conflicts.push({ scope: 'step', stepId: id, field: 'added', base: null, local: l.step, remote: r.step })
      }
      continue
    }

    // Present in base, local, and remote
    let chosenParent = b.parentId
    if (l.parentId === b.parentId) chosenParent = r.parentId
    else if (r.parentId === b.parentId) chosenParent = l.parentId
    else if (l.parentId === r.parentId) chosenParent = l.parentId
    else conflicts.push({ scope: 'step', stepId: id, field: 'parent', base: b.parentId, local: l.parentId, remote: r.parentId })

    const mergedStep = { id, children: [] }
    for (const field of MERGE_SCALAR_FIELDS) {
      const bv = normalizeNullableString(b.step[field])
      const lv = normalizeNullableString(l.step[field])
      const rv = normalizeNullableString(r.step[field])
      if (lv === bv) mergedStep[field] = rv
      else if (rv === bv) mergedStep[field] = lv
      else if (lv === rv) mergedStep[field] = lv
      else {
        mergedStep[field] = rv
        if (field === 'status' && (b.hasChildren || l.hasChildren || r.hasChildren)) {
          directStatusConflict.add(id)
        } else {
          conflicts.push({ scope: 'step', stepId: id, field, base: bv, local: lv, remote: rv })
        }
      }
    }
    if (depsEqual(l.step.dependsOn, b.step.dependsOn)) mergedStep.dependsOn = r.step.dependsOn
    else if (depsEqual(r.step.dependsOn, b.step.dependsOn)) mergedStep.dependsOn = l.step.dependsOn
    else if (depsEqual(l.step.dependsOn, r.step.dependsOn)) mergedStep.dependsOn = l.step.dependsOn
    else {
      mergedStep.dependsOn = r.step.dependsOn
      conflicts.push({ scope: 'step', stepId: id, field: 'dependsOn', base: b.step.dependsOn, local: l.step.dependsOn, remote: r.step.dependsOn })
    }
    surviving.set(id, mergedStep)
    parentOf.set(id, chosenParent)
  }

  // Ensure surviving steps point to surviving dependencies and parents
  for (const [id, step] of surviving.entries()) {
    const pid = parentOf.get(id)
    if (pid !== null && !surviving.has(pid)) {
      conflicts.push({ scope: 'step', stepId: id, field: 'parent', base: pid, local: pid, remote: null })
    }
    for (const dep of step.dependsOn) {
      if (!surviving.has(dep)) {
        conflicts.push({ scope: 'step', stepId: id, field: 'dependsOn', reason: '依赖步骤已不存在：' + dep, base: dep, local: step.dependsOn, remote: dep })
      }
    }
  }

  if (conflicts.length > 0) {
    return { status: 'conflict', merged: null, conflicts }
  }

  // Rebuild tree in stable order
  const roots = []
  for (const id of allIds) {
    const step = surviving.get(id)
    if (!step) continue
    const pid = parentOf.get(id)
    if (pid !== null && surviving.has(pid)) surviving.get(pid).children.push(step)
    else roots.push(step)
  }

  // Recompute parent status from effective children where appropriate
  const rollup = nodes => {
    for (const node of nodes) {
      if (node.children.length > 0) {
        rollup(node.children)
        const baseHadChildren = baseIdx.byId.get(node.id)?.hasChildren === true
        const localChangedParent = localIdx.byId.get(node.id)?.step.status !== baseIdx.byId.get(node.id)?.step.status
        const remoteChangedParent = remoteIdx.byId.get(node.id)?.step.status !== baseIdx.byId.get(node.id)?.step.status
        const childrenChanged = node.children.some(child => child.status !== baseIdx.byId.get(child.id)?.step.status)
        if (!baseHadChildren || directStatusConflict.has(node.id) || localChangedParent || remoteChangedParent || childrenChanged) {
          node.status = computeParentStatus(node.children)
        }
      }
    }
  }
  rollup(roots)

  // Validate explicitOrder references against surviving steps
  const cleanOrder = orderRes.value.filter(id => surviving.has(id))
  if (cleanOrder.length !== orderRes.value.length) {
    return { status: 'conflict', merged: null, conflicts: [{ scope: 'plan', field: 'explicitOrder', reason: '指定顺序引用了已被移除的步骤。', base: basePlan.explicitOrder ?? [], local: localPlan.explicitOrder ?? [], remote: remotePlan.explicitOrder ?? [] }] }
  }

  return {
    status: 'merged',
    merged: {
      goal: goalRes.value ?? undefined,
      explicitOrder: cleanOrder.length ? cleanOrder : undefined,
      note: mergedNote ?? undefined,
      steps: roots,
    },
    conflicts: [],
  }
}
