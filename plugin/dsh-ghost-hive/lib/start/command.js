// Human-only /hive-start-auth entry (#104/#106). Registered as a native slash command,
// never as a model-visible tool. Agent guidance can only point the user here.
import { DISPLAY_MODE } from './authorization.js'
import { ACTION_POLICY_PRIORITY, START_MODES, START_SCOPES, START_ACTIONS, isStartAction, isStartRepoKey, isStartTaskKey, isMergeAllowTarget, normalizeStartScope, describeActionPolicyResolution } from '../authorization/start-policy.js'

const USAGE = [
  '用法：/hive-start-auth show',
  '　　/hive-start-auth pending',
  '　　/hive-start-auth set <范围> [动作|default] <manual|allowlist|model|full>',
  '　　/hive-start-auth forbid|unforbid <范围> [动作|default]',
  '　　/hive-start-auth allow|unallow <范围> [动作|default] <host/owner/repo[#编号]>',
  '　　/hive-start-auth clear <范围> [动作]',
  '　　/hive-start-auth explain [动作] <host/owner/repo#编号> [space:<空间ID>]',
  '　　/hive-start-auth confirm|reject <host/owner/repo#编号>',
  '范围：global、space:<空间ID>、repo:<host/owner/repo>、task:<host/owner/repo#编号>',
  '动作：' + START_ACTIONS.join('、') + '；省略作用对象即该范围的默认设置。',
  'merge 动作的白名单必须精确到目标分支：<host/owner/repo>@<目标分支>；裸仓名或任务键不授予合入权。',
].join('\n')

const labelWhere = position => position.scope === 'global' ? 'global' : `${position.scope}:${position.id}`
const shortAction = action => action ? ` ${action}` : ''

function parsePosition(token) {
  if (token === 'global') return { scope: 'global', id: null }
  const at = token.indexOf(':')
  if (at <= 0) throw new Error(`作用域格式无效：${token}`)
  const scope = token.slice(0, at)
  const id = token.slice(at + 1)
  if (!START_SCOPES.includes(scope) || scope === 'global' || id === '') throw new Error(`作用域格式无效：${token}`)
  return normalizeStartScope(scope, id)
}

function parseActionOrDefault(token) {
  if (token === 'default') return null
  if (!isStartAction(token)) return undefined
  return token
}

export function parseStartAuthorizationCommand(rawInput) {
  let text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text.startsWith('/hive-start-auth')) text = text.slice('/hive-start-auth'.length).trim()
  if (text === '' || text === 'help') return { action: 'help' }
  const tokens = text.split(/\s+/)
  const [verb, ...rest] = tokens
  try {
    if (verb === 'show' || verb === 'pending') return rest.length === 0 ? { action: verb } : { error: `「${verb}」不接受参数。` }
    if (verb === 'set') {
      if (rest.length !== 2 && rest.length !== 3) return { error: '格式：/hive-start-auth set <范围> [动作|default] <manual|allowlist|model|full>' }
      const position = parsePosition(rest[0])
      if (rest.length === 2) {
        if (!START_MODES.includes(rest[1])) return { error: '模式只接受 manual、allowlist、model、full。' }
        return { action: 'set', position, mode: rest[1] }
      }
      const policyAction = parseActionOrDefault(rest[1])
      if (policyAction === undefined) return { error: `格式：/hive-start-auth set <范围> [动作|default] <mode>；动作只接受 ${START_ACTIONS.join('、')} 或 default。` }
      if (!START_MODES.includes(rest[2])) return { error: '模式只接受 manual、allowlist、model、full。' }
      return { action: 'set', position, mode: rest[2], policyAction }
    }
    if (verb === 'forbid' || verb === 'unforbid' || verb === 'clear') {
      if (rest.length !== 1 && rest.length !== 2) return { error: `格式：/hive-start-auth ${verb} <范围> [动作|default]` }
      const position = parsePosition(rest[0])
      if (rest.length === 2) {
        const policyAction = parseActionOrDefault(rest[1])
        if (policyAction === undefined) return { error: `动作只接受 ${START_ACTIONS.join('、')} 或 default。` }
        return { action: verb, position, policyAction }
      }
      return { action: verb, position }
    }
    if (verb === 'allow' || verb === 'unallow') {
      if (rest.length !== 2 && rest.length !== 3) return { error: `格式：/hive-start-auth ${verb} <范围> [动作|default] <host/owner/repo[#编号]>` }
      const position = parsePosition(rest[0])
      let target
      let policyAction = null
      if (rest.length === 2) target = rest[1]
      else {
        policyAction = parseActionOrDefault(rest[1])
        if (policyAction === undefined) return { error: `动作只接受 ${START_ACTIONS.join('、')} 或 default。` }
        target = rest[2]
      }
      if (policyAction === 'merge') {
        if (!isMergeAllowTarget(target)) return { error: '合入白名单目标必须精确到仓与目标分支：<host/owner/repo>@<目标分支>，不支持裸仓名、任务键、前缀或通配符。' }
      } else if (!isStartRepoKey(target) && !isStartTaskKey(target)) {
        return { error: policyAction === null
          ? '白名单目标必须是完整的 host/owner/repo 或 host/owner/repo#编号（merge 动作须写 host/owner/repo@目标分支），不支持前缀或通配符。'
          : '白名单目标必须是完整的 host/owner/repo 或 host/owner/repo#编号，不支持分支限定、前缀或通配符。' }
      }
      return policyAction === null ? { action: verb, position, target } : { action: verb, position, target, policyAction }
    }
    if (verb === 'explain') {
      if (rest.length < 1 || rest.length > 3) return { error: '格式：/hive-start-auth explain [动作] <host/owner/repo#编号> [space:<空间ID>]' }
      let policyAction = 'start'
      let issueKey = rest[0]
      let index = 1
      if (isStartAction(rest[0])) {
        policyAction = rest[0]
        issueKey = rest[1] ?? ''
        index = 2
      }
      if (!isStartTaskKey(issueKey)) return { error: '格式：/hive-start-auth explain [动作] <完整 host/owner/repo#编号> [space:<空间ID>]' }
      let spaceId = null
      if (rest[index] !== undefined) {
        if (!rest[index].startsWith('space:') || rest[index].length <= 'space:'.length) return { error: '空间必须使用完整的 space:<空间ID> 格式。' }
        spaceId = normalizeStartScope('space', rest[index].slice('space:'.length)).id
        if (rest[index + 1] !== undefined) return { error: '格式：/hive-start-auth explain [动作] <host/owner/repo#编号> [space:<空间ID>]' }
      }
      return { action: 'explain', policyAction, issueKey, spaceId }
    }
    if (verb === 'confirm' || verb === 'reject') {
      if (rest.length !== 1 || !isStartTaskKey(rest[0])) return { error: `格式：/hive-start-auth ${verb} <完整 host/owner/repo#编号>` }
      return { action: 'manual', decision: verb === 'confirm' ? 'approved' : 'rejected', issueKey: rest[0] }
    }
    return { error: `未知子命令：${verb}\n${USAGE}` }
  } catch (caught) { return { error: String(caught?.message ?? caught) } }
}

function describeRule(entry) {
  const parts = []
  if (entry.mode) parts.push(`${DISPLAY_MODE[entry.mode] ?? entry.mode}（${entry.mode}）`)
  if (entry.forbidden === true) parts.push('明确禁止')
  if (Array.isArray(entry.allowlist)) parts.push(`白名单 +${entry.allowlist.length}`)
  return parts.join(' · ') || '仅继承'
}

function describePolicy(policy) {
  const lines = [`全局（默认）：${describeRule(policy.global)}` ]
  const emit = (scope, id, entry) => {
    const where = scope === 'global' ? 'global' : `${scope}:${id}`
    for (const action of START_ACTIONS) {
      const rule = entry.actions?.[action]
      if (rule) lines.push(`${where} · 动作 ${action} → ${describeRule(rule)}`)
    }
    for (const target of entry.allowlist ?? []) lines.push(`　· 白名单 ${target}`)
  }
  emit('global', null, policy.global)
  for (const scope of ['space', 'repo', 'task']) {
    for (const [id, entry] of Object.entries(policy[scope] ?? {})) {
      lines.push(`${scope}:${id} · 默认 → ${describeRule(entry)}`)
      emit(scope, id, entry)
    }
  }
  return lines.join('\n')
}

const priorityLegend = () => ['覆盖顺序（禁止优先）：', ...ACTION_POLICY_PRIORITY.map((item, index) => ` ${index + 1}. ${item.label} [${item.key}]`)].join('\n')

export function createStartAuthorizationCommandHandler({ store, authorization, intakeStore = null, onChanged = null }) {
  const guide = 'Agent 只能指引：请由你在输入框直接输入 /hive-start-auth …，模型不能修改或代替确认。'
  const notifyChanged = () => { if (typeof onChanged === 'function') { try { onChanged() } catch { /* scheduling only; command result already persisted */ } } }
  return async function handleStartAuthorization({ rawInput } = {}) {
    const parsed = parseStartAuthorizationCommand(rawInput)
    if (parsed.error) return { kind: 'error', text: parsed.error }
    try {
      if (parsed.action === 'help') return { kind: 'success', text: `${USAGE}\n${guide}` }
      if (parsed.action === 'show') {
        const snapshot = store.snapshot()
        const manual = Object.entries(snapshot.manualDecisions).map(([key, entry]) => `${key} → ${entry.decision === 'approved' ? '已确认' : '已拒绝'}${entry.usedAt ? '（已使用）' : ''}`)
        const recent = authorization.history?.() ?? []
        const lines = [`开工授权策略（修订 ${snapshot.revision}）`, priorityLegend(), '当前策略：', describePolicy(snapshot.policy), '规则：任何层级的明确禁止优先于所有放宽；其余按动作设置先于同范围默认，再由具体范围继承到较宽范围。']
        if (manual.length > 0) lines.push('人工决定：', ...manual)
        if (recent.length > 0) lines.push(`最近放行记录：${recent.length} 条（保留可查授权依据）`)
        lines.push(guide)
        return { kind: 'success', text: lines.join('\n') }
      }
      if (parsed.action === 'pending') {
        const rows = authorization.pending()
        if (rows.length === 0) return { kind: 'success', text: `当前没有已评估、等待人工确认的开工。\n${guide}` }
        const lines = ['等待人工确认的开工：', ...rows.map(row => `${row.issueKey} · ${row.mode} · ${row.reason} → /hive-start-auth confirm ${row.issueKey} 或 reject ${row.issueKey}`), guide]
        return { kind: 'success', text: lines.join('\n') }
      }
      if (parsed.action === 'explain') {
        const repoKey = parsed.issueKey.slice(0, parsed.issueKey.indexOf('#'))
        const lines = describeActionPolicyResolution(store.policy(), { issueKey: parsed.issueKey, repoKey, spaceId: parsed.spaceId }, parsed.policyAction)
        return { kind: 'success', text: [`授权判定 · 动作 ${parsed.policyAction} · 目标 ${parsed.issueKey}${parsed.spaceId ? ` · 空间 ${parsed.spaceId}` : ''}`, ...lines, guide].join('\n') }
      }
      const options = parsed.policyAction ? { action: parsed.policyAction } : {}
      if (parsed.action === 'set') {
        const result = store.setMode(parsed.position, parsed.mode, options)
        if (result.changed) notifyChanged()
        const where = labelWhere(parsed.position) + shortAction(parsed.policyAction)
        return { kind: 'success', text: (result.changed ? `已设置 ${where} 许可为 ${DISPLAY_MODE[parsed.mode]}（${parsed.mode}）。` : `${where} 已是 ${parsed.mode}，策略未改动。`) + `\n${guide}` }
      }
      if (parsed.action === 'forbid' || parsed.action === 'unforbid') {
        const value = parsed.action === 'forbid'
        const result = store.setForbidden(parsed.position, value, options)
        if (result.changed) notifyChanged()
        const where = labelWhere(parsed.position) + shortAction(parsed.policyAction)
        return { kind: 'success', text: (result.changed ? (value ? `已对 ${where} 设置明确禁止；它优先于所有允许。` : `已取消 ${where} 的明确禁止；其他层的禁止仍生效。`) : `${where} 的禁止状态未变化。`) + `\n${guide}` }
      }
      if (parsed.action === 'allow' || parsed.action === 'unallow') {
        const add = parsed.action === 'allow'
        const result = add ? store.addAllow(parsed.position, parsed.target, options) : store.removeAllow(parsed.position, parsed.target, options)
        if (result.changed) notifyChanged()
        const where = labelWhere(parsed.position) + shortAction(parsed.policyAction)
        return { kind: 'success', text: (result.changed ? (add ? `已向 ${where} 白名单加入精确目标 ${parsed.target}。` : `已从 ${where} 白名单移除 ${parsed.target}。`) : `${where} 白名单无变化（${parsed.target}）。`) + `\n${guide}` }
      }
      if (parsed.action === 'clear') {
        const result = store.clearScope(parsed.position, options)
        if (result.changed) notifyChanged()
        return { kind: 'success', text: (result.changed ? '已清除该局部授权覆盖，恢复继承。' : '该范围没有局部覆盖。') + `\n${guide}` }
      }
      if (parsed.action === 'manual') {
        const records = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
        const result = await authorization.manualDecision(parsed.issueKey, parsed.decision, records)
        notifyChanged()
        return { kind: 'success', text: `${result.issueKey} ${result.decision === 'approved' ? '已由用户确认开工' : '已由用户拒绝开工'}（原待定原因：${result.reason}）；不会重复询问。\n${guide}` }
      }
      return { kind: 'error', text: '未知开工授权命令。' }
    } catch (caught) { return { kind: 'error', text: String(caught?.message ?? caught) } }
  }
}

export function registerStartAuthorizationCommand(ctx, { store, authorization, intakeStore = null, onChanged = null }) {
  return ctx.inject(['commands'], scope => scope.commands.register({
    name: 'hive-start-auth',
    description: 'User-only start authorization policy: manual, allowlist, model, full, forbidden, local overrides and confirmation',
    recordInput: false,
    handler: createStartAuthorizationCommandHandler({ store, authorization, intakeStore, onChanged }),
  }))
}
