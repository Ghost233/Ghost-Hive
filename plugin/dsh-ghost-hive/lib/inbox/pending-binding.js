// Ghost-Hive #122: answer binding for user-pending inbox items.
//
// The inbox projection shows the user one exact view of a pending question: its
// source identity, original text and options (including descriptions) and the
// recorded basis. A local answer may only be written for that exact view. The
// view version is a content digest computed on the server and submitted with the
// answer; the server recomputes it from the current live item before writing, so
// the client never supplies the replacement content and an old view cannot be
// silently re-bound to a newer source, question or option set.
import { createHash } from 'node:crypto'

export const PENDING_STALE_CODE = 'PENDING_STALE'

function textOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function listOfText(value) {
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : null
}

function optionSnapshot(option) {
  return {
    key: option?.key ?? null,
    label: option?.label ?? null,
    description: option?.description ?? null,
    consequence: option?.consequence ?? null,
  }
}

/** Canonical decision-relevant snapshot of one pending item. Display-only
 * decision/read history is excluded so recording an answer does not change the
 * view version that was just submitted; every source id, original field, option
 * label/description/consequence and recorded basis field is included. */
export function pendingBindingOf(event) {
  if (!event?.pendingSource || typeof event.pendingSource !== 'object' || Array.isArray(event.pendingSource)) return null
  const source = event.pendingSource
  return {
    source: {
      kind: source.kind ?? null,
      sessionId: source.sessionId ?? null,
      callId: source.callId ?? null,
      questionId: source.questionId ?? null,
      issueKey: source.issueKey ?? null,
      spaceId: source.spaceId ?? null,
      title: source.title ?? null,
      url: source.url ?? null,
    },
    issueKey: event.issueKey ?? null,
    repoKey: event.repoKey ?? null,
    number: event.number ?? null,
    spaceId: event.spaceId ?? null,
    spaceName: event.spaceName ?? null,
    title: event.title ?? null,
    url: event.url ?? null,
    type: event.type ?? null,
    question: typeof event.question === 'string' ? event.question : null,
    header: event.header ?? null,
    detail: event.detail ?? null,
    original: {
      available: event.original?.available === true,
      reason: event.original?.reason ?? null,
      source: event.original?.source ?? null,
      verifiedAgainstCall: typeof event.original?.verifiedAgainstCall === 'boolean' ? event.original.verifiedAgainstCall : null,
    },
    options: (Array.isArray(event.options) ? event.options : []).map(optionSnapshot),
    nativeApproval: event.nativeApproval === true,
    requiresAuthorization: event.requiresAuthorization === true,
    answerable: event.answerable === true,
    multiSelect: event.multiSelect === true,
    intentKind: event.intentKind ?? null,
    at: event.at ?? null,
    facts: listOfText(event.facts),
    situation: event.situation ?? null,
    impact: event.impact ?? null,
    recommendation: event.recommendation ?? null,
    consequences: event.consequences ?? null,
  }
}

/** Build the decision event strictly from the server's live normalized item. */
export function pendingBindingEventOf(item) {
  const source = item?.source && typeof item.source === 'object' ? item.source : {}
  const original = item?.original && typeof item.original === 'object' ? item.original : {}
  return {
    id: item.id,
    issueKey: item.issueKey ?? null,
    repoKey: item.repoKey ?? null,
    number: item.number ?? null,
    spaceId: item.spaceId ?? null,
    spaceName: item.spaceName ?? null,
    title: item.title ?? null,
    url: item.url ?? null,
    type: item.classification ?? null,
    lane: 'user-pending',
    pendingSource: {
      kind: source.kind ?? null,
      sessionId: item.sessionId ?? source.sessionId ?? null,
      callId: item.callId ?? source.callId ?? null,
      questionId: item.questionId ?? source.questionId ?? null,
      issueKey: item.issueKey ?? source.issueKey ?? null,
      spaceId: item.spaceId ?? source.spaceId ?? null,
      title: item.title ?? source.title ?? null,
      url: item.url ?? source.url ?? null,
    },
    question: typeof item.question === 'string' ? item.question : null,
    header: item.header ?? null,
    detail: item.detail ?? null,
    original: {
      available: original.available === true,
      reason: original.reason ?? null,
      source: original.source ?? null,
      verifiedAgainstCall: typeof original.verifiedAgainstCall === 'boolean' ? original.verifiedAgainstCall : null,
    },
    options: Array.isArray(item.options) ? item.options.map(optionSnapshot) : [],
    nativeApproval: item.nativeApproval === true,
    requiresAuthorization: item.requiresAuthorization === true,
    answerable: item.answerable === true,
    multiSelect: item.multiSelect === true,
    intentKind: item.intentKind ?? null,
    at: item.at ?? null,
    facts: listOfText(item.facts),
    situation: item.situation ?? null,
    impact: item.impact ?? null,
    recommendation: item.recommendation ?? null,
    consequences: item.consequences ?? null,
  }
}

/** Server-computed opaque version for the exact pending view currently shown. */
export function pendingVersionOf(event) {
  const binding = pendingBindingOf(event)
  if (!binding) return null
  return 'pending-v1:' + createHash('sha256').update(JSON.stringify(binding)).digest('hex')
}


export function pendingStaleError(message) {
  const error = new Error(message)
  error.code = PENDING_STALE_CODE
  return error
}

export function matchesPendingVersion(actual, expected) {
  return typeof actual === 'string' && typeof expected === 'string' && expected !== '' && actual === expected
}
