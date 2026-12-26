// #174: minimal authorization policy for repository-description check settings.
// A model-facing write must be requested by a real direct user message in the
// current turn and match the target space, switch and interval exactly. The
// caller identity/space permission check stays in the plugin entry.
import { readCurrentTurnUserText } from '../github-issue.js'

const NEGATION_RE = /(?:不要|不用|不必|不用了|别|勿|暂不|先不|暂缓|拒绝|取消|不关|不停|不开|不启)/
const DISCUSSION_RE = /(?:[?？]|(?:吗|呢)\s*[。!！.~～]*$|讨论|商量|要不要|是否|建议|如果|假如|假设|听说|转告|认为|你觉得|可以吗|能不能|可不可以|行不行|好吗)/

/** Read only the real user's direct current-turn message; external/scheduled sources and closed turns never authorize. */
export async function readDirectUserText(agent) {
  try {
    return await readCurrentTurnUserText(agent, { requireOpen: true })
  } catch {
    return ''
  }
}

function resolveTargetSpace(userText, spaces) {
  const byId = (spaces ?? []).filter(space => typeof space?.id === 'string' && space.id !== '' && userText.includes(space.id))
  if (byId.length === 1) return { ok: true, space: byId[0] }
  if (byId.length > 1) return { ok: false, code: 'SPACE_UNRESOLVED', reason: '当前用户指令同时提到多个空间 id，无法唯一确定目标。' }
  const byName = (spaces ?? []).filter(space => typeof space?.name === 'string' && space.name.trim() !== '' && userText.includes(space.name.trim()))
  const unique = [...new Map(byName.map(space => [space.id, space])).values()]
  if (unique.length === 1) return { ok: true, space: unique[0] }
  if (unique.length > 1) return { ok: false, code: 'SPACE_UNRESOLVED', reason: '当前用户指令同时提到多个空间名称，无法唯一确定目标。' }
  return { ok: false, code: 'SPACE_UNRESOLVED', reason: '当前用户指令没有明确写出一个可唯一识别的空间 id 或名称。' }
}

function parseInterval(userText) {
  const values = []
  const patterns = [
    /(?:间隔|周期)[^0-9]{0,16}?(\d+)\s*分钟/g,
    /每\s*(\d+)\s*分钟/g,
    /米\s*(?:检查|核对)(?:一次)?[，,]?\s*(?:间隔|周期)?[^0-9]{0,12}?(\d+)\s*分钟/g,
    /interval[^0-9]{0,20}(\d+)\s*minutes?/gi,
    /every\s*(\d+)\s*minutes?/gi,
  ]
  for (const pattern of patterns) {
    for (const match of userText.matchAll(pattern)) values.push(Number.parseInt(match[1], 10))
  }
  const unique = [...new Set(values)]
  if (unique.length > 1) return { ok: false, code: 'CONFLICT', reason: '当前用户指令包含多个不一致的检查间隔，拒绝执行（零写入）。' }
  if (unique.length === 1 && (!Number.isSafeInteger(unique[0]) || unique[0] < 1 || unique[0] > 525600)) {
    return { ok: false, code: 'INVALID_INTERVAL', reason: '当前用户指令的检查间隔不是有效分钟数，拒绝执行（零写入）。' }
  }
  return { ok: true, intervalMinutes: unique.length === 1 ? unique[0] : null }
}

export function analyzeRepoCheckInstruction(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return { kind: 'not-direct', reason: '当前回合没有真实用户消息' }
  if (DISCUSSION_RE.test(raw)) return { kind: 'discussion', reason: '询问、讨论、转述或条件句不构成设置授权' }
  if (NEGATION_RE.test(raw)) return { kind: 'negated', reason: '否定、暂缓或取消语句不构成设置授权' }
  if (!/仓库说明/.test(raw) || !/(?:检查|核对)/.test(raw)) return { kind: 'not-direct', reason: '需要明确针对仓库说明定时检查的设置指令' }
  const chinese = /[一-鿿]/.test(raw)
  const disable = chinese ? /(?:关闭|暂停|停用|禁用|停止|关掉)/.test(raw) : /(?:disable|pause|stop|turn\s+off|switch\s+off)/i.test(raw)
  const enable = chinese ? /(?:开启|启用|打开|恢复|启动|开启)/.test(raw) : /(?:enable|resume|turn\s+on|switch\s+on|start)/i.test(raw)
  if (disable && enable) return { kind: 'conflict', reason: '同时包含启用和停用子句，无法确定意图' }
  const enabled = disable ? false : enable ? true : null
  const interval = parseInterval(raw)
  if (!interval.ok) return { kind: interval.code === 'CONFLICT' ? 'conflict' : 'invalid', reason: interval.reason }
  if (enabled === null && interval.intervalMinutes === null) return { kind: 'not-direct', reason: '当前用户消息没有明确的启用/停用或检查间隔设置' }
  return { kind: 'command', enabled, intervalMinutes: interval.intervalMinutes }
}

export function matchRepoCheckInstruction({ userText, spaceId, enabled, intervalMinutes, spaces = [] } = {}) {
  const target = typeof spaceId === 'string' ? spaceId.trim() : ''
  if (target === '') return { ok: false, code: 'SPACE_ID_REQUIRED', reason: '必须明确提供一个空间 id；仓库说明定时检查没有模型可调用的全局写入入口。' }
  if (enabled !== undefined && typeof enabled !== 'boolean') return { ok: false, code: 'INVALID_ARGUMENTS', reason: 'enabled 必须是布尔值，拒绝执行（零写入）。' }
  if (intervalMinutes !== undefined && intervalMinutes !== null && (typeof intervalMinutes !== 'number' || !Number.isFinite(intervalMinutes))) {
    return { ok: false, code: 'INVALID_ARGUMENTS', reason: 'intervalMinutes 必须是分钟数，拒绝执行（零写入）。' }
  }
  const instruction = analyzeRepoCheckInstruction(userText)
  if (instruction.kind !== 'command') {
    return { ok: false, code: instruction.kind === 'negated' || instruction.kind === 'discussion' ? 'EXPLICIT_USER_REQUIRED' : instruction.code ?? 'EXPLICIT_USER_REQUIRED', reason: (instruction.reason ?? '当前用户消息不构成设置指令') + '，拒绝执行（零写入）。' }
  }
  const resolved = resolveTargetSpace(String(userText ?? '').trim(), spaces)
  if (!resolved.ok) return { ok: false, code: resolved.code, reason: resolved.reason + '，拒绝执行（零写入）。' }
  if (resolved.space.id !== target) return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令针对空间「' + resolved.space.id + '」，与调用参数 spaceId=' + target + ' 不一致，拒绝执行（零写入）。' }
  if (instruction.enabled === null) {
    if (enabled !== undefined) return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令没有明确要求启用或停用，调用参数却传入 enabled=' + String(enabled) + '，不一致，拒绝执行（零写入）。' }
  } else if (instruction.enabled !== enabled) {
    return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令要求' + (instruction.enabled ? '启用' : '停用') + '仓库说明定时检查，与调用参数 enabled=' + String(enabled) + ' 不一致，拒绝执行（零写入）。' }
  }
  const argsInterval = intervalMinutes === undefined || intervalMinutes === null ? null : intervalMinutes
  if (instruction.intervalMinutes === null) {
    if (argsInterval !== null) return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令未指定检查间隔，调用参数却传入 intervalMinutes=' + String(argsInterval) + '，不一致，拒绝执行（零写入）。' }
  } else if (instruction.intervalMinutes !== argsInterval) {
    return { ok: false, code: 'ARG_MISMATCH', reason: '当前用户指令明确检查间隔为 ' + instruction.intervalMinutes + ' 分钟，与调用参数 intervalMinutes=' + String(argsInterval ?? '未提供') + ' 不一致，拒绝执行（零写入）。' }
  }
  return { ok: true, space: resolved.space, enabled: instruction.enabled, intervalMinutes: instruction.intervalMinutes }
}
