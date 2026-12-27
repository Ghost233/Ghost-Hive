// Ghost-Hive #122 (M7): read-only native pending-question sources for the
// user-pending inbox. This module never answers, approves, prompts or mutates
// a native session: it only reads state/projections/events and preserves the
// original question text and options verbatim. When the original cannot be
// obtained the item keeps its source identity and never invents a question.
import { readSessionEvents } from '../execution.js'

const APPROVAL_INTENTS = new Set(['approval', 'plan-review'])

function textOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function pendingKinds(state) {
  const list = Array.isArray(state?.pendingInput) ? state.pendingInput : []
  const kinds = new Set()
  for (const entry of list) {
    if (typeof entry === 'string') kinds.add(entry)
    else if (entry && typeof entry === 'object') {
      const kind = entry.kind ?? entry.type
      if (typeof kind === 'string') kinds.add(kind)
    }
  }
  return kinds
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try { return JSON.parse(raw) } catch { return null }
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
  }
  return JSON.stringify(value === undefined ? null : value)
}

function atOf(value) {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  return null
}

function normalizeOptions(options, originalOptions = []) {
  if (!Array.isArray(options)) return []
  const originalList = Array.isArray(originalOptions) ? originalOptions : []
  return options.map((option, index) => {
    if (option && typeof option === 'object') {
      const label = textOrNull(option.label) ?? ''
      const description = textOrNull(option.description)
      // Native ask_user_question options carry no id. Derive the local choice key
      // from the recorded tool call when available so removing or reordering a
      // displayed option never rebinds an old answer to a different choice.
      const originalIndex = originalList.findIndex(item => item && typeof item === 'object' && (textOrNull(item.label) ?? '') === label && textOrNull(item.description) === description)
      return {
        key: textOrNull(option.key) ?? 'option-' + (originalIndex >= 0 ? originalIndex + 1 : index + 1),
        label,
        description,
        consequence: textOrNull(option.consequence),
      }
    }
    const originalIndex = originalList.findIndex(item => item && typeof item === 'object' && (textOrNull(item.label) ?? '') === option && textOrNull(item.description) === null)
    return { key: 'option-' + (originalIndex >= 0 ? originalIndex + 1 : index + 1), label: typeof option === 'string' ? option : '', description: null, consequence: null }
  }).filter(option => option.label !== '')
}

function normalizeQuestion(raw, { callId, index, state, at, original, target, template = null }) {
  const question = textOrNull(raw?.question)
  const intent = raw?.intent && typeof raw.intent === 'object' ? raw.intent : null
  const intentKind = textOrNull(intent?.kind)
  const nativeApproval = (intentKind !== null && APPROVAL_INTENTS.has(intentKind)) || textOrNull(raw?.classification) === 'native-approval'
  const facts = Array.isArray(raw?.facts) ? raw.facts.filter(entry => typeof entry === 'string' && entry.trim() !== '') : (textOrNull(raw?.facts) ? [raw.facts] : null)
  const available = question !== null && original?.available !== false
  return {
    sessionId: target.sessionId,
    callId: textOrNull(callId),
    questionId: textOrNull(raw?.id) ?? 'q' + (index + 1),
    questionIndex: index,
    sourceState: state,
    question,
    header: textOrNull(raw?.header),
    detail: textOrNull(raw?.detail) ?? (template?.question === question ? textOrNull(template.detail) : null),
    options: normalizeOptions(raw?.options, template?.options),
    multiSelect: raw?.multiSelect === true,
    intentKind,
    nativeApproval,
    requiresAuthorization: nativeApproval,
    classification: nativeApproval ? 'native-approval' : null,
    answerable: false,
    original: { ...original, available },
    at,
    facts,
    impact: textOrNull(raw?.impact),
    recommendation: textOrNull(raw?.recommendation),
    consequences: textOrNull(raw?.consequences),
  }
}

function askCallQuestions(event) {
  if (event?.type !== 'tool/call') return null
  const data = event.data ?? {}
  if (data.name !== 'ask_user_question') return null
  const args = parseArguments(data.arguments)
  if (!Array.isArray(args?.questions)) return null
  return { callId: textOrNull(data.callId) ?? textOrNull(data.id), questions: args.questions, at: atOf(event.time) }
}

function resultCallId(event) {
  if (event?.type !== 'tool/result') return null
  const data = event.data ?? {}
  return textOrNull(data.message?.toolCallId) ?? textOrNull(data.toolCallId) ?? null
}

// #209: once a user-question reply was steered, the call is already being
// answered even if its tool/result has not reached the log yet. Do not project
// it again as an answerable/blocking question.
function repliedCallId(event) {
  if (event?.type !== 'user/message') return null
  const source = event.data?.source
  return source?.kind === 'user-question-reply' ? textOrNull(source.callId) : null
}

function withTimeout(promise, timeoutMs) {
  if (!(timeoutMs > 0)) return promise
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ __timedOut: true }), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function readTarget(sessionController, target, signal) {
  if (!sessionController || typeof sessionController !== 'object') {
    return { ...target, readable: false, reason: 'session-controller-unavailable', items: [] }
  }
  let state = null, stateError = null, projection = null, projectionError = null, events = null, eventsError = null
  try { if (typeof sessionController.state === 'function') state = await sessionController.state({ sessionId: target.sessionId }, signal) } catch (error) { stateError = String(error?.message ?? error) }
  try { if (typeof sessionController.projections === 'function') projection = await sessionController.projections({ sessionId: target.sessionId }, signal) } catch (error) { projectionError = String(error?.message ?? error) }
  try { if (typeof readSessionEvents === 'function' && typeof sessionController.events === 'function') events = await readSessionEvents(sessionController, target.sessionId, signal) } catch (error) { eventsError = String(error?.message ?? error) }
  const stateOk = state !== null
  const projectionOk = projection !== null
  const eventsOk = Array.isArray(events)
  if (!stateOk && !projectionOk && !eventsOk) {
    return { ...target, readable: false, reason: stateError ?? projectionError ?? eventsError ?? 'session-unreadable', items: [] }
  }
  const kinds = pendingKinds(state)
  const calls = new Map()
  const settled = new Set()
  for (const event of events ?? []) {
    const call = askCallQuestions(event)
    if (call && call.callId) calls.set(call.callId, call)
    const resultId = resultCallId(event)
    if (resultId) {
      const content = event.data?.message?.content
      const text = Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : null
      let pending = false
      try { pending = JSON.parse(text)?.pending === true } catch { /* ordinary non-JSON result */ }
      if (!pending && event.data?.error?.code !== 'TOOL_OUTCOME_UNKNOWN') settled.add(resultId)
    }
    const repliedId = repliedCallId(event)
    if (repliedId) settled.add(repliedId)
  }
  const userQuestions = projection?.kind === 'sequenced' ? projection.values?.userQuestions : null
  const active = Array.isArray(userQuestions?.active) ? userQuestions.active : []
  const items = []
  const seen = new Set()
  for (const entry of active) {
    if (!entry || typeof entry !== 'object') continue
    const callId = textOrNull(entry.callId)
    if (callId && settled.has(callId)) continue
    const call = callId ? calls.get(callId) : null
    let verified = false
    if (eventsOk) verified = Boolean(call) && stable(call.questions) === stable(entry.questions)
    const at = atOf(entry.at) ?? atOf(entry.time) ?? call?.at ?? null
    const original = {
      available: true,
      source: 'session-questions-projection',
      ...(eventsOk ? { verifiedAgainstCall: verified } : {}),
      ...(eventsOk && call && !verified ? { reason: 'session-call-mismatch' } : {}),
    }
    const questions = Array.isArray(entry.questions) ? entry.questions : []
    if (questions.length === 0) {
      items.push(normalizeQuestion({}, { callId, index: 0, state: entry.state === 'continued' ? 'continued' : 'open', at, original: { available: false, reason: 'question-text-not-recorded', source: 'session-questions-projection' }, target }))
      continue
    }
    questions.forEach((raw, index) => {
      const rawId = textOrNull(raw?.id) ?? 'q' + (index + 1)
      seen.add((callId ?? '') + '|' + rawId)
      const template = call?.questions?.find(item => textOrNull(item?.id) === rawId) ?? call?.questions?.[index] ?? null
      items.push(normalizeQuestion(raw, { callId, index, state: entry.state === 'continued' ? 'continued' : 'open', at, original, target, template }))
    })
  }
  const blockingApplies = kinds.has('question') || kinds.has('approval')
  if (blockingApplies) {
    for (const call of calls.values()) {
      if (!call.callId || settled.has(call.callId)) continue
      call.questions.forEach((raw, index) => {
        const id = (call.callId ?? '') + '|' + (textOrNull(raw?.id) ?? 'q' + (index + 1))
        if (seen.has(id)) return
        seen.add(id)
        items.push(normalizeQuestion(raw, { callId: call.callId, index, state: 'blocking', at: call.at, original: { available: true, source: 'ask_user_question', verifiedAgainstCall: true }, target }))
      })
    }
  }
  if (items.length === 0 && kinds.has('approval')) {
    items.push(normalizeQuestion({}, { callId: null, index: 0, state: 'approval', at: null, original: { available: false, reason: 'approval-not-in-session-log', source: 'state.pendingInput' }, target }))
    items[0].nativeApproval = true
    items[0].requiresAuthorization = true
    items[0].classification = 'native-approval'
  } else if (items.length === 0 && kinds.has('question')) {
    items.push(normalizeQuestion({}, { callId: null, index: 0, state: 'state-only', at: null, original: { available: false, reason: 'question-text-not-recorded', source: 'state.pendingInput' }, target }))
  }
  return { ...target, readable: true, items }
}

export async function collectNativePendingQuestions({ sessionController = null, sessions = [], timeoutMs = 8000 } = {}) {
  const targets = Array.isArray(sessions) ? sessions.filter(target => target && typeof target.sessionId === 'string' && target.sessionId !== '') : []
  return Promise.all(targets.map(async target => {
    try {
      // Native reads require an AbortSignal; abort the pending RPCs when the bound expires.
      const readSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
      const result = await withTimeout(readTarget(sessionController, target, readSignal), timeoutMs)
      if (result && result.__timedOut) return { ...target, readable: false, reason: 'timeout', items: [] }
      return result
    } catch (error) {
      return { ...target, readable: false, reason: String(error?.message ?? error), items: [] }
    }
  }))
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/**
 * Only execution-seat sessions that map to exactly one managed issue are read.
 * A manager session or a session shared by several issues is excluded so its
 * pending question is never attributed to the wrong ticket.
 */
export function managedQuestionTargets({ intakes = [], executions = [] } = {}) {
  const intakeByKey = new Map()
  for (const record of Array.isArray(intakes) ? intakes : []) {
    const key = firstText(record?.issueKey, record?.repoKey && record?.number !== undefined ? record.repoKey + '#' + record.number : null)
    if (key) intakeByKey.set(key, record)
  }
  const counts = new Map()
  const candidates = []
  for (const execution of Array.isArray(executions) ? executions : []) {
    const sessionId = firstText(execution?.sessionId)
    const issueKey = firstText(execution?.issueKey, execution?.repoKey && execution?.number !== undefined ? execution.repoKey + '#' + execution.number : null)
    if (!sessionId || !issueKey) continue
    counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
    candidates.push({ execution, sessionId, issueKey })
  }
  const seen = new Set()
  const targets = []
  for (const { execution, sessionId, issueKey } of candidates) {
    if ((counts.get(sessionId) ?? 0) > 1 || seen.has(sessionId)) continue
    seen.add(sessionId)
    const intake = intakeByKey.get(issueKey) ?? {}
    targets.push({
      sessionId,
      spaceId: firstText(execution.spaceId, intake.spaceId),
      spaceName: firstText(execution.spaceName, intake.spaceName),
      issueKey,
      repoKey: firstText(execution.repoKey, intake.repoKey, execution.issueKey?.split('#')[0]),
      number: execution.number ?? intake.number ?? null,
      title: firstText(execution.title, intake.title),
      url: firstText(execution.url, intake.url),
    })
  }
  return targets
}

export default collectNativePendingQuestions
