// Narrow manager-session control helpers (T60a / #85, Q113): a space manager
// session may explicitly continue ONE manually-stopped managed issue only when
// the CURRENT native user message itself is an explicit continue command whose
// full issue reference matches the tool argument exactly. Pure intent folding
// and read-only gate projection live here; native delivery is delegated to the
// existing continueManagedIssue path (board-control.js) so there is still only
// one once-only native continue mechanism.

import { parseIssueReference } from './github-issue.js'

const CONTINUE_COMMAND = /^(?:(?:请(?:明确)?\s*)?(?:继续(?:执行)?|恢复执行)\s*|(?:please\s+)?(?:continue|resume)\s+)([^\s，,？！?。！]+?)(?:[，,]\s*另一单先不动)?[。！!.]?$/i

/**
 * Fold the current native user text into a single explicit continue verdict.
 * Questions, negated/deferred instructions and messages without a full
 * reference (or referencing another issue) never authorize a continue.
 */
export function analyzeManagerContinueIntent(text, reference) {
  const target = parseIssueReference(reference)
  const raw = typeof text === 'string' ? text : ''
  const reject = reason => ({ allowed: false, reason, ref: target })
  if (raw.trim() === '') return reject('当前回合没有真实用户指令，不能继续。')
  const command = CONTINUE_COMMAND.exec(raw.trim())
  const invalid = () => reject('请发送明确的单工单继续指令，例如「继续 owner/repo#编号」。')
  if (!command) return invalid()
  let requested
  try { requested = parseIssueReference(command[1]) } catch { return invalid() }
  if (requested.key !== target.key) return reject(`消息中的完整引用与目标 ${target.owner}/${target.repo}#${target.number} 不一致。`)
  return { allowed: true, reason: null, ref: target }
}

/**
 * Pure read-only projection of the latest persisted execution seat and manual
 * gate. Never calls sync, never writes a store and never schedules a tick.
 */
export function summarizeExecutionGate(record) {
  if (!record) {
    return { present: false, sessionId: null, seat: null, gateActive: false, gateReason: null, continueStatus: null }
  }
  const seat = Array.isArray(record.seats) && record.seats.length > 0 ? record.seats.at(-1) : null
  const gate = record.manualGate ?? null
  const wait = record.registeredWait
  const registeredWait = wait?.issueKey && wait.issueKey === record.issueKey && wait.sessionId === record.sessionId
    && Number.isFinite(Date.parse(wait.registeredAt)) && (wait.active === true || (wait.active === false && Date.parse(wait.resolvedAt) >= Date.parse(wait.registeredAt)))
    ? { active: wait.active, registeredAt: wait.registeredAt, resolvedAt: wait.active ? null : wait.resolvedAt } : null
  return {
    present: true,
    ...(registeredWait ? { registeredWait } : {}),
    sessionId: record.sessionId ?? null,
    seat: seat?.status ?? null,
    gateActive: gate?.active === true,
    gateReason: typeof gate?.reason === 'string' ? gate.reason : null,
    continueStatus: record.boardContinue?.status ?? null,
  }
}

export function renderExecutionGateSummary(execution) {
  if (!execution || execution.present !== true) return ['执行登记（只读）：暂无受管执行会话，未派发执行。']
  const reasonLabel = execution.gateReason === 'questioning'
    ? '连续只读提问保持停止'
    : execution.gateReason === 'stopped'
      ? '人工停止'
      : (execution.gateReason ?? '无')
  return [
    `执行登记（只读）：原生会话=${execution.sessionId ?? '未知'}；席位=${execution.seat ?? '未知'}${execution.continueStatus ? '；最近继续投递状态=' + execution.continueStatus : ''}。`,
    ...(execution.registeredWait ? [execution.registeredWait.active
      ? `登记等待仍有效（${execution.registeredWait.registeredAt}），须由执行者核实原条件后解除。CI 成功不会自动解除。`
      : `登记等待已解除（${execution.registeredWait.resolvedAt}）。`] : []),
    execution.gateActive
      ? `执行门状态：人工门闩保持停止（原因=${reasonLabel}）。普通提问、解释和只读进度查询均不解除停止；只有明确继续才恢复。`
      : '执行门状态：人工门闩未落栓（当前不处于人工停止保持状态）。',
  ]
}
