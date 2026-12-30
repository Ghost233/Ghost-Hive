// Verify the START source from native session events (#104).
// Authority is bound to the exact native user/message + turn/start observed by
// intake.js. Model arguments, issue text, notifications, tool results and
// assistant prose are never authority, and unrelated older history is never
// rediscovered after the bound turn was superseded or revoked.
import { managerProof } from '../manager-instruction.js'
import { createHash } from 'node:crypto'
import { analyzeUserInstruction, extractReferences, hasImmediateStartIntent, MANAGER_FOLLOWUP } from '../github-issue.js'
import { summarizeUserTurns } from '../resume-guidance.js'
import { repositoryKey } from '../multi-repo.js'

// Coordination roots have no executor slot. Their direct start is on the root plan item.
// This proves the start only. Delivery policy and current role checks remain separate.
export function hasCoordinationStart({ intake, space }, ref) {
  if (!space.multiRepoMode || !space.coordinationRepo || repositoryKey(space.coordinationRepo) !== ref.repoKey
    || intake.coordinationOnly !== true || intake.role !== 'root' || intake.parentKey != null
    || intake.takeover?.state !== 'taken-over' || !Array.isArray(intake.plan?.items)) return false
  const roots = intake.plan.items.filter(item => item.role === 'root')
  const root = roots[0]
  if (roots.length !== 1 || root.key !== ref.key || root.repoKey !== ref.repoKey || root.number !== ref.number
    || root.summary !== true || root.included !== true || root.cancelled || root.queue?.hold || root.hold?.active) return false
  const proof = root.authorization
  const source = proof?.startSource
  return proof?.source === 'direct-takeover-user-turn' && proof.startRequested === true
    && !!space.managerSessionId && proof.sessionId === space.managerSessionId && intake.mainSessionId === proof.sessionId
    && Number.isSafeInteger(source?.turnSeq) && source.turnSeq >= 0 && Number.isSafeInteger(source.userSeq) && source.userSeq > source.turnSeq
    && Number.isSafeInteger(source.turn) && source.turn >= 0
}

const HIVE_AUTOMATION_RE = /^\s*\[HIVE-(?:DISPATCH|RESUME)\b/
const REVOKE_START_RE = /(?:不要|别(?!人|的|处)|不用|先别|暂不|暂停|停止|终止|取消|撤销|撤回|拒绝|不(?:重新)?开工).{0,24}(?:开工|开始|执行|继续|授权|启动)|(?:不要|先别|暂不|停止|终止|取消|撤销|撤回|拒绝).{0,24}重新\s*(?:接管|安排)|不(?:重新)?开工|\b(?:stop|cancel|revoke|withdraw|pause)\s+(?:re-?starting|starting|re-?start|start|execution|work|the\s+task)\b|\b(?:do not|don't)\s+(?:re-?)?start\b/i
const START_VERB = '(?:开工|开始(?:执行|开发|工作)?|启动(?:执行|开发)?|执行|继续)'
const DEFER_START_RE = new RegExp(`(?:稍后|以后|之后|晚点|改天|过段时间|暂缓|暂时不|暂不|先不|先别|等[^\\n]{0,24}?(?:以后|之后|再|通过|完成|确认)|待[^\\n]{0,24}?(?:再|后))[^\\n]{0,24}?${START_VERB}|${START_VERB}[^\\n]{0,12}?(?:稍后|以后|之后|晚点|暂缓)`, 'i')
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 24)

function targetOf(record) {
  return {
    issueKey: `${record.repoKey}#${record.number}`,
    repoKey: record.repoKey,
    spaceId: record.spaceId ?? null,
  }
}

// extractReferences() accepts owner/repo#N and https issue URLs; native UI and
// handoff ledgers also write the full bare key github.com/owner/repo#N. Treat
// those as targeted mentions too, so revoking one ticket never reads as a
// global revocation and never silently authorizes another ticket.
function issueRefsIn(text) {
  const value = String(text ?? '')
  const refs = extractReferences(value)
  const seen = new Set(refs.map(ref => ref?.key))
  const pattern = /(?:https?:\/\/)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]+)(?:#(\d+)|\/issues\/(\d+))(?!\d)/g
  for (const match of value.matchAll(pattern)) {
    const key = `github.com/${match[1]}/${match[2]}#${match[3] ?? match[4]}`
    if (!seen.has(key)) { seen.add(key); refs.push({ key }) }
  }
  return refs
}

function mentionsTarget(record, text) {
  const issueKey = targetOf(record).issueKey
  if (issueRefsIn(text).some(ref => ref?.key === issueKey || (record.parentKey && ref?.key === record.parentKey))) return true
  return new RegExp('#' + record.number + '(?![0-9])').test(text)
}

// Repository handoffs omit coordination summaries. Only the original live
// takeover can attest to that omission, never the child's parentKey alone.
export function coordinationSourceMatches(record, handoff, getTakeover) {
  const plan = handoff?.plan
  const parentKey = record?.parentKey
  if (typeof getTakeover !== 'function' || typeof parentKey !== 'string' || record.role !== 'child'
    || plan?.authorization?.mode !== 'registered-intake' || !Array.isArray(plan.items)
    || plan.items.some(item => item?.key === parentKey) || handoff.issueKeys.includes(parentKey)) return false
  const issueKey = targetOf(record).issueKey
  const item = plan.items.find(row => row?.key === issueKey)
  const owner = item?.ownership
  const evidence = plan.authorization.evidence
  if (!Array.isArray(evidence) || !evidence.some(row => row?.issueKey === issueKey && row.registeredIntake === true && row.registeredStart === true)
    || owner?.kind !== 'iteration-child' || owner.ownerKey !== parentKey || owner.parentKey !== parentKey
    || owner.spaceId !== record.spaceId || owner.ticketKey !== issueKey) return false
  const match = /^([^#]+)#([1-9][0-9]*)$/.exec(parentKey)
  if (!match || !Number.isSafeInteger(Number(match[2]))) return false
  let root
  try { root = getTakeover({ repoKey: match[1], number: Number(match[2]) }) } catch { return false }
  const sessionId = handoff.mainSessionId
  const live = row => row?.spaceId === handoff.spaceId && row.mainSessionId === sessionId && row.takeover?.state === 'taken-over'
    && row.issueState === 'OPEN' && row.scope?.state !== 'cancelled' && !row.hold?.active && !row.queue?.hold
  if (!live(record) || !live(root) || targetOf(root).issueKey !== parentKey || root.role !== 'root'
    || root.parentKey != null || root.coordinationOnly !== true || !Array.isArray(root.plan?.items)) return false
  const summary = root.plan.items.find(row => row?.key === parentKey)
  const child = root.plan.items.find(row => row?.key === issueKey)
  const active = row => row?.included === true && !row.cancelled && !row.queue?.hold && !row.hold?.active
  if (!active(item) || !active(summary) || summary.role !== 'root' || summary.summary !== true
    || !active(child) || child.role !== 'child' || child.summary !== false
    || child.authorization?.source !== 'original-snapshot-observed-at-baseline') return false
  const auth = summary.authorization
  const intent = record.startIntent
  const sameTurn = source => ['userSeq', 'turnSeq', 'turn'].every(key => Number.isSafeInteger(source?.[key]) && source[key] === handoff.source?.[key])
  return auth?.source === 'direct-takeover-user-turn' && auth.startRequested === true && auth.sessionId === sessionId
    && intent?.requested === true && intent.sessionId === sessionId && sameTurn(intent.source) && sameTurn(auth.startSource)
}

// A batch ticket is covered by the bound user turn only when the user named it
// directly, or when the persisted plan confirms it is an iteration child whose
// authorization root is the ticket the user did name. A sibling ticket in the
// same batch never borrows another ticket's mention.
function batchSourceCovers(record, handoff, planItem, boundRefKeys, getTakeover) {
  const plan = handoff.plan
  const issueKey = targetOf(record).issueKey
  if (boundRefKeys.has(issueKey)) return true
  const parentKey = record.parentKey
  if (typeof parentKey !== 'string' || parentKey === '' || parentKey === issueKey) return false
  const ownership = planItem?.ownership
  if (!ownership || ownership.kind !== 'iteration-child' || ownership.parentKey !== parentKey) return false
  if (ownership.ticketKey !== undefined && ownership.ticketKey !== issueKey) return false
  if (ownership.spaceId !== undefined && ownership.spaceId !== null && ownership.spaceId !== (record.spaceId ?? null)) return false
  if (!boundRefKeys.has(parentKey)) return false
  // An explicit exclusion in the batch always wins.
  const rootItem = Array.isArray(plan?.items) ? plan.items.find(item => item?.key === parentKey) : null
  if (rootItem) {
    if (rootItem.included === false || rootItem.cancelled === true) return false
    if (typeof getTakeover === 'function') {
      const match = /^([^#]+)#([1-9][0-9]*)$/.exec(parentKey)
      if (match && Number.isSafeInteger(Number(match[2]))) {
        let root
        try { root = getTakeover({ repoKey: match[1], number: Number(match[2]) }) } catch { root = null }
        if (root?.scope?.state === 'cancelled') return false
      }
    }
    return true
  }
  return coordinationSourceMatches(record, handoff, getTakeover)
}

// Older manager takeovers retained a plan even for plain, ignored references.
function managerPlanRoot(record, source) {
  if (record.role !== 'root' || record.parentKey != null || record.coordinationOnly || !Array.isArray(record.plan?.items)) return false
  const root = record.plan.items[0]
  if (root?.key !== targetOf(record).issueKey || root.role !== 'root' || root.included !== true
    || root.summary !== false || root.cancelled || root.queue?.hold || root.hold?.active) return false
  const auth = root.authorization
  return auth?.source === 'direct-takeover-user-turn' && auth.startRequested === true
    && auth.sessionId === record.startIntent.sessionId && auth.startSource?.managerProof === source.managerProof
    && ['userSeq', 'turnSeq', 'turn'].every(key => Number.isSafeInteger(source[key]) && source[key] === auth.startSource[key])
}

function turnAuthorizes(record, turn) {
  const text = String(turn?.text ?? '')
  if (text.trim() === '' || HIVE_AUTOMATION_RE.test(text)) return false
  const source = record.startIntent?.source
  if (source?.managerProof && turn.userSeq === source.userSeq) {
    const renewedChild = record.parentKey && record.scope?.state === 'active' && record.cancellationHistory?.length
      && record.mainSessionId === record.startIntent.sessionId && record.takeover?.sessionId === record.mainSessionId
    if (!renewedChild && record.standalone?.initiatedBy?.kind !== 'space-manager' && !managerPlanRoot(record, source)) return false
    const key = targetOf(record).issueKey
    return source.managerProof === managerProof(text, key, record.queue?.after ?? '')
  }
  const issueKey = targetOf(record).issueKey
  // Repository intent is not a manager approval. Preserve the local START policy.
  if (source?.intentProof) return [issueKey, record.parentKey].some(key => key && source.intentProof === managerProof(text, key))
  // Older records have no proof. Only those still need the original parser.
  if (!hasImmediateStartIntent(text)) return false
  const analysis = analyzeUserInstruction(text)
  if (analysis?.startRequested !== true) return false
  if (analysis?.kind === 'takeover') {
    if (analysis.references.some(ref => ref?.key === issueKey)) return true
    if (record.parentKey && analysis.references.some(ref => ref?.key === record.parentKey)) return true
  }
  return extractReferences(text).some(ref => ref?.key === issueKey)
}

function boundTurnOf(record, turns) {
  const source = record?.startIntent?.source
  if (!source || typeof source !== 'object' || !Number.isSafeInteger(source.userSeq)) return { bound: null, reason: 'source-unbound' }
  const bound = turns.find(turn => turn.kind === 'user' && !MANAGER_FOLLOWUP.test(turn.text) && turn.userSeq === source.userSeq
    && (source.turnSeq === null || source.turnSeq === undefined || turn.seq === source.turnSeq)
    && (source.turn === null || source.turn === undefined || turn.turn === source.turn))
  return bound ? { bound, reason: null } : { bound: null, reason: 'source-unverified' }
}

/**
 * @returns {{ok:boolean,pending:boolean,reason:string,fingerprint:string|null,evidence:object|null}}
 * Only the bound native user turn, after its turn/end and without a later
 * same-target open/negative turn, can authorize START.
 */
export async function verifyStartSource(record, { readEvents } = {}) {
  const target = targetOf(record)
  const intent = record?.startIntent
  if (intent?.requested !== true) return { ok: false, pending: false, reason: 'no-start-intent', fingerprint: null, evidence: null }
  const sessionId = typeof intent.sessionId === 'string' && intent.sessionId !== '' ? intent.sessionId : null
  if (!sessionId) return { ok: false, pending: false, reason: 'source-session-missing', fingerprint: null, evidence: null }
  if (typeof readEvents !== 'function') return { ok: false, pending: true, reason: 'source-unreadable', fingerprint: null, evidence: null }
  let events
  try { events = await readEvents(sessionId) } catch { return { ok: false, pending: true, reason: 'source-unreadable', fingerprint: null, evidence: null } }
  if (!Array.isArray(events)) return { ok: false, pending: true, reason: 'source-unreadable', fingerprint: null, evidence: null }
  const turns = summarizeUserTurns(events, [], { includeOpen: true, eachUserMessage: true })
  const { bound, reason: boundReason } = boundTurnOf(record, turns)
  if (!bound) return { ok: false, pending: false, reason: boundReason, fingerprint: null, evidence: { sessionId, target, binding: intent.source ?? null } }
  const boundOpen = bound.endKind === null || bound.endKind === undefined
  if (!boundOpen && bound.endKind !== 'completed') {
    // Manual stop/abort and error endings stay effective: a bound user turn
    // only authorizes after its own successful completion. This is a source
    // failure (not a pending ask), so user confirmation cannot bypass it.
    return {
      ok: false, pending: false, fingerprint: null,
      reason: bound.endKind === 'aborted' ? 'source-turn-aborted' : 'source-turn-not-completed',
      evidence: { sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, turn: bound.turn ?? null, endKind: bound.endKind, target, binding: intent.source },
    }
  }
  if (!turnAuthorizes(record, bound)) return { ok: false, pending: false, reason: 'source-unverified', fingerprint: null, evidence: { sessionId, target, binding: intent.source } }
  let openMatch = boundOpen
  const boundIndex = turns.indexOf(bound)
  for (let index = boundIndex + 1; index < turns.length; index++) {
    const turn = turns[index]
    if (turn.kind !== 'user' || turn.userSeq === null || MANAGER_FOLLOWUP.test(turn.text)) continue
    const text = String(turn.text ?? '')
    const mentions = mentionsTarget(record, text)
    const refs = issueRefsIn(text)
    const questioning = /[？?]/.test(text) || /讨论|是否|要不要|能不能|可不可以|该不该/.test(text)
    if (!questioning && REVOKE_START_RE.test(text) && (mentions || refs.length === 0)) {
      return { ok: false, pending: false, reason: 'source-revoked', fingerprint: null, evidence: { sessionId, userSeq: turn.userSeq, turnSeq: turn.seq, endKind: turn.endKind ?? null, target } }
    }
    if (!questioning && DEFER_START_RE.test(text) && (mentions || refs.length === 0)) {
      return { ok: false, pending: false, reason: 'source-superseded', fingerprint: null, evidence: { sessionId, userSeq: turn.userSeq, turnSeq: turn.seq, endKind: turn.endKind ?? null, target } }
    }
    if (mentions && turn.endKind == null) openMatch = true
  }
  if (openMatch) return { ok: false, pending: true, reason: 'source-turn-open', fingerprint: null, evidence: { sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, bindings: intent.source, target } }
  const fingerprint = digest(`${sessionId}:${bound.userSeq}:${bound.seq}:${bound.text}`)
  return {
    ok: true, pending: false, reason: 'verified-user-turn', fingerprint,
    evidence: { sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, turn: bound.turn ?? null, endKind: bound.endKind ?? null, textDigest: digest(bound.text), binding: intent.source, target },
  }
}

/** Persisted batch handoff ledger entry that covers this exact ticket in this space. */
export function batchHandoffFor(record, getPlanHandoff) {
  if (!record?.spaceId || !record?.repoKey || !Number.isSafeInteger(record?.number) || typeof getPlanHandoff !== 'function') return null
  const issueKey = `${record.repoKey}#${record.number}`
  let handoff
  try { handoff = getPlanHandoff({ spaceId: record.spaceId, issueKey }) } catch { return null }
  if (!handoff || handoff.spaceId !== record.spaceId || !Array.isArray(handoff.issueKeys) || !handoff.issueKeys.includes(issueKey)) return null
  return handoff
}

/**
 * Verify the native user source of a per-repo batch handoff (#98).
 * Authority comes from the batch handoff ledger (never ownership mutations on
 * the ticket): the bound native user turn on handoff.mainSessionId must have
 * completed normally with immediate start intent, the handoff must still carry
 * start authorization, and no later revoke/defer or open turn targeting this
 * ticket may be active. Existing tickets without startIntent.requested and new
 * tickets without startIntent.source are verified through this same path.
 */
export async function verifyBatchStartSource(record, { readEvents, getPlanHandoff, getTakeover } = {}) {
  const target = targetOf(record)
  const handoff = batchHandoffFor(record, getPlanHandoff)
  if (!handoff) return { ok: false, pending: false, reason: 'batch-handoff-missing', fingerprint: null, evidence: null }
  const plan = handoff.plan
  if (plan?.planId !== handoff.planId || plan?.dispatch?.started !== true || !plan?.authorization?.mode || plan.authorization.mode === 'none') {
    return { ok: false, pending: false, reason: 'batch-start-not-authorized', fingerprint: null, evidence: { planId: handoff.planId, target } }
  }
  const planItem = plan.items?.find(item => item?.key === target.issueKey)
  if (!planItem || planItem.included === false || planItem.cancelled === true) {
    return { ok: false, pending: false, reason: 'batch-item-not-included', fingerprint: null, evidence: { planId: handoff.planId, target } }
  }
  const sessionId = typeof handoff.mainSessionId === 'string' && handoff.mainSessionId !== '' ? handoff.mainSessionId : null
  if (!sessionId) return { ok: false, pending: false, reason: 'source-session-missing', fingerprint: null, evidence: null }
  const source = handoff.source
  if (!source || typeof source !== 'object' || !Number.isSafeInteger(source.userSeq)) {
    return { ok: false, pending: false, reason: 'source-unbound', fingerprint: null, evidence: { sessionId, target, binding: null } }
  }
  if (typeof readEvents !== 'function') return { ok: false, pending: true, reason: 'source-unreadable', fingerprint: null, evidence: null }
  let events
  try { events = await readEvents(sessionId) } catch { return { ok: false, pending: true, reason: 'source-unreadable', fingerprint: null, evidence: null } }
  if (!Array.isArray(events)) return { ok: false, pending: true, reason: 'source-unreadable', fingerprint: null, evidence: null }
  const turns = summarizeUserTurns(events, [], { includeOpen: true })
  const bound = turns.find(turn => turn.kind === 'user' && !MANAGER_FOLLOWUP.test(turn.text) && turn.userSeq === source.userSeq
    && (source.turnSeq === null || source.turnSeq === undefined || turn.seq === source.turnSeq)
    && (source.turn === null || source.turn === undefined || turn.turn === source.turn))
  if (!bound) return { ok: false, pending: false, reason: 'source-unverified', fingerprint: null, evidence: { sessionId, target, binding: source } }
  const boundOpen = bound.endKind === null || bound.endKind === undefined
  if (!boundOpen && bound.endKind !== 'completed') {
    return {
      ok: false, pending: false, fingerprint: null,
      reason: bound.endKind === 'aborted' ? 'source-turn-aborted' : 'source-turn-not-completed',
      evidence: { sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, turn: bound.turn ?? null, endKind: bound.endKind, target, binding: source },
    }
  }
  const boundText = String(bound.text ?? '')
  const boundRefKeys = new Set(issueRefsIn(boundText).map(ref => ref?.key))
  if (HIVE_AUTOMATION_RE.test(boundText) || !hasImmediateStartIntent(boundText) || !batchSourceCovers(record, handoff, planItem, boundRefKeys, getTakeover)) {
    return { ok: false, pending: false, reason: 'source-unverified', fingerprint: null, evidence: { sessionId, target, binding: source } }
  }
  let openMatch = boundOpen
  const boundIndex = turns.indexOf(bound)
  for (let index = boundIndex + 1; index < turns.length; index++) {
    const turn = turns[index]
    if (turn.kind !== 'user' || turn.userSeq === null || MANAGER_FOLLOWUP.test(turn.text)) continue
    const text = String(turn.text ?? '')
    const mentions = mentionsTarget(record, text)
    const refs = issueRefsIn(text)
    const questioning = /[？?]/.test(text) || /讨论|是否|要不要|能不能|可不可以|该不该/.test(text)
    if (!questioning && REVOKE_START_RE.test(text) && (mentions || refs.length === 0)) {
      return { ok: false, pending: false, reason: 'source-revoked', fingerprint: null, evidence: { sessionId, userSeq: turn.userSeq, turnSeq: turn.seq, endKind: turn.endKind ?? null, target } }
    }
    if (!questioning && DEFER_START_RE.test(text) && (mentions || refs.length === 0)) {
      return { ok: false, pending: false, reason: 'source-superseded', fingerprint: null, evidence: { sessionId, userSeq: turn.userSeq, turnSeq: turn.seq, endKind: turn.endKind ?? null, target } }
    }
    if (mentions && (turn.endKind === null || turn.endKind === undefined)) openMatch = true
  }
  if (openMatch) return { ok: false, pending: true, reason: 'source-turn-open', fingerprint: null, evidence: { sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, binding: source, target } }
  const fingerprint = digest(`batch:${handoff.planId}:${sessionId}:${bound.userSeq}:${bound.seq}:${boundText}`)
  return {
    ok: true, pending: false, reason: 'verified-batch-source', fingerprint,
    evidence: {
      sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, turn: bound.turn ?? null, endKind: bound.endKind ?? null,
      textDigest: digest(boundText), binding: { ...source, planId: handoff.planId }, target,
      batch: { planId: handoff.planId, registeredAt: handoff.registeredAt },
    },
  }
}
