// Ghost-Hive #122 (M7): user-pending inbox projection. Questions only the user
// can decide come first with their original source, options, and recorded
// impact/recommendation. Technical blockers the team can resolve stay in a
// separate team-handled list; ordinary progress and completed work are counted
// separately. Missing originals never get invented question text or advice.
import { pendingBindingEventOf, pendingVersionOf } from './pending-binding.js'

export const TECHNICAL_PENDING_TYPES = new Set([
  'delivery-rejected', 'delivery-unknown', 'auto-resend-blocked', 'seat-held',
  'start-requested', 'issue-closed', 'contract-dispute-awaiting-team',
])

export const BUSINESS_PENDING_TYPES = new Set([
  'contract-dispute-awaiting-user', 'merge-conflict-awaiting-user',
  'research-awaiting-user', 'business-choice-awaiting-user',
])

const APPROVAL_INTENTS = new Set(['approval', 'plan-review'])
const BASIS_FIELDS = ['facts', 'options', 'recommendation', 'impact', 'consequences']

function textOrNull(value) {
  if (typeof value !== 'string') return null
  return value.trim() === '' ? null : value
}

function firstText(...values) {
  for (const value of values) {
    const text = textOrNull(value)
    if (text !== null) return text
  }
  return null
}

function listOfText(value) {
  if (typeof value === 'string') return value.trim() === '' ? null : [value]
  if (!Array.isArray(value)) return null
  const entries = value.filter(entry => typeof entry === 'string' && entry.trim() !== '')
  return entries.length > 0 ? entries : null
}

function textBlock(value) {
  if (typeof value === 'string') return textOrNull(value)
  if (!Array.isArray(value)) return null
  const entries = value.filter(entry => typeof entry === 'string' && entry.trim() !== '')
  return entries.length > 0 ? entries.join('\n') : null
}

function normalizeOptions(options) {
  if (!Array.isArray(options)) return []
  return options.map((option, index) => {
    if (option && typeof option === 'object') {
      const label = textOrNull(option.label) ?? ''
      return {
        key: firstText(option.key) ?? 'option-' + (index + 1),
        label,
        description: textOrNull(option.description),
        consequence: textOrNull(option.consequence),
      }
    }
    return { key: 'option-' + (index + 1), label: typeof option === 'string' ? option : '', description: null, consequence: null }
  }).filter(option => option.label !== '')
}

function isNativeApproval(row) {
  return row?.nativeApproval === true || row?.type === 'native-approval'
}

export function classifyHivePendingRow(row = {}) {
  if (isNativeApproval(row)) return 'native-approval'
  if (row.classification === 'technical' || row.handledBy === 'team' || row.pendingDecision?.classification === 'technical') return 'technical'
  if (row.classification === 'business' || row.classification === 'business-choice' || row.classification === 'native-approval' || row.requiresAuthorization === true || row.pendingDecision?.requiresAuthorization === true || row.pendingDecision?.classification === 'business' || row.pendingDecision?.classification === 'business-choice') return 'business-choice'
  if (BUSINESS_PENDING_TYPES.has(row.type)) return 'business-choice'
  if (TECHNICAL_PENDING_TYPES.has(row.type)) return 'technical'
  return 'technical'
}

function decorate(decisions, item) {
  const event = pendingBindingEventOf(item)
  const withVersion = { ...item, bindingVersion: pendingVersionOf(event) }
  if (!decisions || typeof decisions.decisionFor !== 'function') return withVersion
  return {
    ...withVersion,
    decision: decisions.decisionFor(item.id, event) ?? null,
    read: typeof decisions.readFor === 'function' ? (decisions.readFor(item.id) ?? null) : null,
  }
}

function normalizeNativeItem(raw, target, decisions) {
  const intentKind = firstText(raw.intentKind, raw.intent?.kind)
  const nativeApproval = isNativeApproval(raw) || raw.classification === 'native-approval' || (intentKind !== null && APPROVAL_INTENTS.has(intentKind))
  const classification = nativeApproval ? 'native-approval' : (raw.classification === 'business' || raw.classification === 'business-choice' ? 'business-choice' : 'user-question')
  const question = firstText(raw.question)
  const original = raw.original && typeof raw.original === 'object' ? { ...raw.original } : { available: false, reason: 'question-text-not-recorded' }
  if (question === null || original.available !== true) {
    original.available = false
    if (original.reason === undefined) original.reason = 'question-text-not-recorded'
  } else {
    original.available = true
  }
  const options = normalizeOptions(raw.options)
  const facts = listOfText(raw.facts)
  const recommendation = textBlock(raw.recommendation)
  const impact = textBlock(raw.impact)
  const consequences = textBlock(raw.consequences)
  const index = Number.isInteger(raw.questionIndex) ? raw.questionIndex : 0
  const callId = firstText(raw.callId)
  const questionId = firstText(raw.questionId) ?? 'q' + (index + 1)
  const spaceId = firstText(target.spaceId) ?? 'global'
  const id = 'user-pending/native/' + spaceId + '/' + target.issueKey + '/' + target.sessionId + '/' + (callId ?? 'approval') + '/' + questionId
  const missingBasis = classification === 'business-choice'
    ? BASIS_FIELDS.filter(field => field === 'facts' ? !facts : field === 'options' ? options.length === 0 : field === 'recommendation' ? recommendation === null : field === 'impact' ? impact === null : consequences === null)
    : []
  return decorate(decisions, {
    id,
    classification,
    nativeApproval,
    requiresAuthorization: nativeApproval || classification === 'business-choice' || raw.requiresAuthorization === true,
    answerable: !nativeApproval && raw.sourceState === 'continued' && original.available && question !== null && (classification !== 'business-choice' || options.length > 0),
    issueKey: target.issueKey,
    repoKey: target.repoKey ?? null,
    number: target.number ?? null,
    spaceId: target.spaceId ?? null,
    spaceName: target.spaceName ?? null,
    title: target.title ?? null,
    url: target.url ?? null,
    at: raw.at ?? null,
    sessionId: target.sessionId,
    callId,
    questionId,
    sourceState: raw.sourceState ?? null,
    intentKind,
    question,
    header: textOrNull(raw.header),
    detail: textOrNull(raw.detail),
    options,
    multiSelect: raw.multiSelect === true,
    facts,
    situation: textOrNull(raw.situation),
    impact,
    recommendation,
    consequences,
    missingBasis,
    original,
    source: {
      kind: 'native-session',
      sessionId: target.sessionId,
      callId,
      questionId,
      issueKey: target.issueKey,
      url: target.url ?? null,
      spaceId: target.spaceId ?? null,
      spaceName: target.spaceName ?? null,
      title: target.title ?? null,
    },
  })
}

function normalizeHiveItem(row, classification, decisions) {
  const pending = row.pendingDecision && typeof row.pendingDecision === 'object' ? row.pendingDecision : {}
  const nativeApproval = classification === 'native-approval'
  const question = firstText(pending.question, row.question)
  const originalAvailable = question !== null && row.original?.available !== false
  const originalReason = originalAvailable ? null : firstText(row.original?.reason) ?? 'question-text-not-recorded'
  const pendingOptions = normalizeOptions(pending.options)
  const rowOptions = normalizeOptions(Array.isArray(pending.options) && pending.options.length > 0 ? pending.options : row.options)
  const options = pendingOptions.length > 0 ? pendingOptions : rowOptions
  const facts = listOfText(pending.facts) ?? listOfText(row.facts) ?? listOfText(row.major?.evidence)
  const situation = firstText(pending.situation, row.situation, row.major?.change)
  const recommendation = textBlock(pending.recommendation) ?? textBlock(row.recommendation)
  const impact = textBlock(pending.impact) ?? textBlock(row.impact)
  const consequences = textBlock(pending.consequences) ?? textBlock(row.consequences)
  const missingBasis = classification === 'business-choice'
    ? BASIS_FIELDS.filter(field => field === 'facts' ? !facts : field === 'options' ? options.length === 0 : field === 'recommendation' ? recommendation === null : field === 'impact' ? impact === null : consequences === null)
    : []
  const sessionId = firstText(row.sessionId, row.session?.sessionId)
  const item = {
    id: row.id,
    classification,
    nativeApproval,
    requiresAuthorization: nativeApproval || classification === 'business-choice',
    answerable: !nativeApproval && originalAvailable && question !== null && (classification !== 'business-choice' || options.length > 0),
    issueKey: row.issueKey ?? null,
    repoKey: row.repoKey ?? null,
    number: row.number ?? null,
    spaceId: row.spaceId ?? null,
    spaceName: row.spaceName ?? null,
    title: row.title ?? null,
    url: row.url ?? null,
    at: row.at ?? row.major?.at ?? null,
    sessionId,
    callId: null,
    questionId: null,
    sourceState: row.sourceState ?? null,
    intentKind: pending.intent?.kind ?? null,
    question,
    header: firstText(pending.header, row.header),
    detail: firstText(pending.detail, row.detail),
    options,
    multiSelect: pending.multiSelect === true,
    facts,
    situation,
    impact,
    recommendation,
    consequences,
    missingBasis,
    original: { available: originalAvailable, ...(originalAvailable ? {} : { reason: originalReason }), source: 'hive-pending' },
    source: {
      kind: 'hive-pending',
      sessionId,
      issueKey: row.issueKey ?? null,
      url: row.url ?? null,
      spaceId: row.spaceId ?? null,
      spaceName: row.spaceName ?? null,
      title: row.title ?? null,
    },
  }
  return decorate(decisions, item)
}

const CLASSIFICATION_RANK = { 'business-choice': 0, 'native-approval': 1, 'user-question': 2 }

function comparePending(a, b) {
  const rank = (CLASSIFICATION_RANK[a.classification] ?? 9) - (CLASSIFICATION_RANK[b.classification] ?? 9)
  if (rank !== 0) return rank
  const atA = typeof a.at === 'string' ? Date.parse(a.at) : NaN
  const atB = typeof b.at === 'string' ? Date.parse(b.at) : NaN
  const validA = Number.isFinite(atA), validB = Number.isFinite(atB)
  if (validA && validB && atA !== atB) return atB - atA
  if (validA !== validB) return validA ? -1 : 1
  return String(a.id).localeCompare(String(b.id))
}

export function buildUserPendingView({ inbox = {}, nativeSessions = [], decisions = null } = {}) {
  const sessions = Array.isArray(nativeSessions) ? nativeSessions : []
  const userPending = []
  const teamHandled = []
  const unavailable = []
  let readable = 0
  for (const session of sessions) {
    if (!session || typeof session !== 'object') continue
    if (session.readable === false) {
      unavailable.push({
        sessionId: session.sessionId ?? null,
        issueKey: session.issueKey ?? null,
        url: session.url ?? null,
        spaceId: session.spaceId ?? null,
        spaceName: session.spaceName ?? null,
        title: session.title ?? null,
        reason: session.reason ?? 'session-unreadable',
      })
      continue
    }
    readable += 1
    const items = Array.isArray(session.items) ? session.items : []
    items.forEach((raw, index) => {
      if (!raw || typeof raw !== 'object') return
      const item = normalizeNativeItem({ ...raw, questionIndex: Number.isInteger(raw.questionIndex) ? raw.questionIndex : index }, session, decisions)
      userPending.push(item)
    })
  }
  for (const row of Array.isArray(inbox.pending) ? inbox.pending : []) {
    if (!row || typeof row !== 'object') continue
    const classification = classifyHivePendingRow(row)
    if (classification === 'technical') {
      teamHandled.push(decorate(decisions, { ...row, classification: 'technical', handledBy: 'team' }))
      continue
    }
    userPending.push(normalizeHiveItem(row, classification, decisions))
  }
  userPending.sort(comparePending)
  const progress = []
  const completed = []
  for (const timeline of Array.isArray(inbox.timelines) ? inbox.timelines : []) {
    if (!timeline || typeof timeline !== 'object' || typeof timeline.issueKey !== 'string') continue
    if (timeline.resolution === null || timeline.resolution === undefined) progress.push(timeline.issueKey)
    else completed.push(timeline.issueKey)
  }
  return {
    userPending,
    teamHandled,
    counts: {
      userPending: userPending.length,
      teamHandled: teamHandled.length,
      progress: progress.length,
      completed: completed.length,
    },
    sections: {
      userPending: userPending.map(item => item.id),
      teamHandled: teamHandled.map(item => item.id),
      progress,
      completed,
    },
    sources: { total: sessions.length, readable, unavailable },
    generatedAt: new Date().toISOString(),
  }
}

export default buildUserPendingView
