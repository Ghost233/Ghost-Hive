// Verify the START source from native session events (#104).
// Authority is bound to the exact native user/message + turn/start observed by
// intake.js. Model arguments, issue text, notifications, tool results and
// assistant prose are never authority, and unrelated older history is never
// rediscovered after the bound turn was superseded or revoked.
import { createHash } from 'node:crypto'
import { analyzeUserInstruction, extractReferences, hasImmediateStartIntent } from '../github-issue.js'
import { summarizeUserTurns } from '../resume-guidance.js'

const HIVE_AUTOMATION_RE = /^\s*\[HIVE-(?:DISPATCH|RESUME)\b/
const REVOKE_START_RE = /(?:不要|别(?!人|的|处)|不用|先别|暂不|暂停|停止|终止|取消|撤销|撤回|拒绝|不开工).{0,24}(?:开工|开始|执行|继续|授权|启动)|\b(?:stop|cancel|revoke|withdraw|pause)\s+(?:starting|start|execution|work|the\s+task)\b|\b(?:do not|don't)\s+start\b/i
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

function mentionsTarget(record, text) {
  const issueKey = targetOf(record).issueKey
  if (extractReferences(text).some(ref => ref?.key === issueKey || (record.parentKey && ref?.key === record.parentKey))) return true
  return new RegExp('#' + record.number + '(?![0-9])').test(text)
}

function turnAuthorizes(record, turn) {
  const text = String(turn?.text ?? '')
  if (text.trim() === '' || HIVE_AUTOMATION_RE.test(text)) return false
  if (!hasImmediateStartIntent(text)) return false
  const issueKey = targetOf(record).issueKey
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
  const bound = turns.find(turn => turn.kind === 'user' && turn.userSeq === source.userSeq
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
  const turns = summarizeUserTurns(events, [], { includeOpen: true })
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
    if (turn.kind !== 'user' || turn.userSeq === null) continue
    const text = String(turn.text ?? '')
    const mentions = mentionsTarget(record, text)
    const refs = extractReferences(text)
    const questioning = /[？?]/.test(text) || /讨论|是否|要不要|能不能|可不可以|该不该/.test(text)
    if (!questioning && REVOKE_START_RE.test(text) && (mentions || refs.length === 0)) {
      return { ok: false, pending: false, reason: 'source-revoked', fingerprint: null, evidence: { sessionId, userSeq: turn.userSeq, turnSeq: turn.seq, endKind: turn.endKind ?? null, target } }
    }
    if (!questioning && DEFER_START_RE.test(text) && (mentions || refs.length === 0)) {
      return { ok: false, pending: false, reason: 'source-superseded', fingerprint: null, evidence: { sessionId, userSeq: turn.userSeq, turnSeq: turn.seq, endKind: turn.endKind ?? null, target } }
    }
    if (!mentions) continue
    if (turn.endKind === null || turn.endKind === undefined) { openMatch = true; continue }
    if (turnAuthorizes(record, turn)) continue
    // Neutral progress questions/discussion after the bound turn do not silently
    // cancel a still-valid authorization; only explicit revocation/deferral does.
    continue
  }
  if (openMatch) return { ok: false, pending: true, reason: 'source-turn-open', fingerprint: null, evidence: { sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, bindings: intent.source, target } }
  const fingerprint = digest(`${sessionId}:${bound.userSeq}:${bound.seq}:${bound.text}`)
  return {
    ok: true, pending: false, reason: 'verified-user-turn', fingerprint,
    evidence: { sessionId, userSeq: bound.userSeq, turnSeq: bound.seq, turn: bound.turn ?? null, endKind: bound.endKind ?? null, textDigest: digest(bound.text), binding: intent.source, target },
  }
}
