// Pure action-authorization policy resolution (#104 start modes, #106 layered overrides).
// No I/O and no model: a caller can preview the effective decision without side effects.
export const START_MODES = Object.freeze(['manual', 'allowlist', 'model', 'full'])
export const START_SCOPES = Object.freeze(['global', 'space', 'repo', 'task'])
export const START_ACTIONS = Object.freeze(['discover', 'takeover', 'start', 'merge', 'publish', 'deploy', 'cleanup'])

// The single declared order used by both evaluation and the user-facing explanation.
export const ACTION_POLICY_PRIORITY = Object.freeze([
  Object.freeze({ key: 'forbidden', label: '禁止优先' }),
  Object.freeze({ key: 'task:action', label: '任务临时设置（动作）' }),
  Object.freeze({ key: 'task:default', label: '任务临时设置（默认）' }),
  Object.freeze({ key: 'repo:action', label: '仓库动作' }),
  Object.freeze({ key: 'repo:default', label: '仓库默认' }),
  Object.freeze({ key: 'space:action', label: '空间动作' }),
  Object.freeze({ key: 'space:default', label: '空间默认' }),
  Object.freeze({ key: 'global:action', label: '全局动作' }),
  Object.freeze({ key: 'global:default', label: '全局默认' }),
])

const MODES = new Set(START_MODES)
const ACTIONS = new Set(START_ACTIONS)
const REPO_RE = /^[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const TASK_RE = /^[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/
// #123 merge allowlists are branch-exact: a repo-only or task-only entry never authorizes a merge.
const MERGE_ALLOW_RE = /^([A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([^\s@]+)$/
const NON_EMPTY = value => typeof value === 'string' && value.trim() !== '' && !/\s/.test(value.trim())
const isPlain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const error = (code, message) => Object.assign(new Error(message), { code })
const DISPLAY_MODE = { manual: '人工确认', allowlist: '白名单', model: '模型判断', full: '完全授权' }

export const isStartAction = value => typeof value === 'string' && ACTIONS.has(value)
export const isStartRepoKey = value => typeof value === 'string' && REPO_RE.test(value)
export const isStartTaskKey = value => typeof value === 'string' && TASK_RE.test(value)
export const isMergeAllowTarget = value => typeof value === 'string' && MERGE_ALLOW_RE.test(value)
export function mergeAllowTarget(repoKey, targetBranch) {
  if (!isStartRepoKey(repoKey)) throw error('START_POLICY_ALLOW_INVALID', '合入白名单仓库必须是完整 host/owner/repo 标识。')
  if (typeof targetBranch !== 'string' || targetBranch === '' || /[\s@]/.test(targetBranch)) throw error('START_POLICY_ALLOW_INVALID', '合入白名单必须写明精确目标分支（不含空白或 @）。')
  return repoKey + '@' + targetBranch
}
// Branch-qualified merge entries are preserved by policy normalization; start matching
// still only accepts exact issue or repository keys, so a branch entry never grants start.
export const isStartAllowTarget = value => isStartRepoKey(value) || isStartTaskKey(value) || isMergeAllowTarget(value)

export function normalizeStartScope(scope, id) {
  if (!START_SCOPES.includes(scope)) throw error('START_POLICY_SCOPE_INVALID', `未知开工授权作用域：${scope}`)
  if (scope === 'global') {
    if (id !== undefined && id !== null && id !== '') throw error('START_POLICY_SCOPE_INVALID', 'global 作用域不接受标识。')
    return { scope: 'global', id: null }
  }
  if (!NON_EMPTY(id)) throw error('START_POLICY_SCOPE_INVALID', `${scope} 作用域需要精确标识。`)
  const value = id.trim()
  if (scope === 'repo' && !isStartRepoKey(value)) throw error('START_POLICY_SCOPE_INVALID', '仓库作用域必须使用完整 host/owner/repo 标识。')
  if (scope === 'task' && !isStartTaskKey(value)) throw error('START_POLICY_SCOPE_INVALID', '任务作用域必须使用完整 host/owner/repo#编号。')
  return { scope, id: value }
}

function normalizedMode(raw) {
  if (raw.mode === undefined) return undefined
  if (!MODES.has(raw.mode)) throw error('START_POLICY_MODE_INVALID', '开工许可只支持 manual、allowlist、model、full。')
  return raw.mode
}

function normalizeActionRule(raw, { keepEmpty = false } = {}) {
  if (!isPlain(raw)) return null
  const rule = {}
  const mode = normalizedMode(raw)
  if (mode !== undefined) rule.mode = mode
  if (raw.forbidden === true) rule.forbidden = true
  if (Array.isArray(raw.allowlist)) rule.allowlist = [...new Set(raw.allowlist.filter(isStartAllowTarget))]
  if (keepEmpty || Object.keys(rule).length > 0) { if (keepEmpty && rule.forbidden === undefined) rule.forbidden = false; return rule }
  return null
}

function normalizeEntry(raw) {
  if (!isPlain(raw)) return {}
  const entry = {}
  const mode = normalizedMode(raw)
  if (mode !== undefined) entry.mode = mode
  entry.forbidden = raw.forbidden === true
  if (Array.isArray(raw.allowlist)) entry.allowlist = [...new Set(raw.allowlist.filter(isStartAllowTarget))]
  if (isPlain(raw.actions)) {
    const actions = {}
    for (const action of START_ACTIONS) {
      if (!(action in raw.actions)) continue
      const rule = normalizeActionRule(raw.actions[action])
      if (rule) actions[action] = rule
    }
    for (const action of Object.keys(raw.actions)) {
      if (!isStartAction(action)) throw error('START_POLICY_ACTION_INVALID', `未知动作：${action}。支持 ${START_ACTIONS.join('、')}。`)
    }
    if (Object.keys(actions).length > 0) entry.actions = actions
  }
  return entry
}

export function normalizeStartPolicy(raw) {
  const input = isPlain(raw) ? raw : {}
  const global = { mode: 'manual', ...normalizeEntry(input.global) }
  if (!MODES.has(global.mode)) throw error('START_POLICY_MODE_INVALID', '开场开工许可模式无效。')
  const result = { global, space: {}, repo: {}, task: {} }
  for (const scope of ['space', 'repo', 'task']) {
    const table = input[scope]
    if (!isPlain(table)) continue
    for (const [id, value] of Object.entries(table)) {
      normalizeStartScope(scope, id)
      const entry = normalizeEntry(value)
      if (Object.keys(entry).length > 0) result[scope][id] = entry
    }
  }
  return result
}

function ruleEntry(entry, kind) {
  if (kind === 'action') return entry
  const rule = { forbidden: entry.forbidden === true }
  if (typeof entry.mode === 'string') rule.mode = entry.mode
  if (Array.isArray(entry.allowlist)) rule.allowlist = [...entry.allowlist]
  return rule
}

function ruleHasAuthority(rule, { isGlobal = false, kind = 'default' } = {}) {
  return kind === 'action' || isGlobal || rule.forbidden === true || typeof rule.mode === 'string' || Array.isArray(rule.allowlist)
}

// Applicable rules in strict precedence order. A scope's action rule precedes its own default.
// The task temporary setting is checked before any repository rule.
export function applicableActionRules(policy, target = {}, action = 'start') {
  if (!isStartAction(action)) throw error('START_POLICY_ACTION_INVALID', `未知动作：${String(action)}。支持 ${START_ACTIONS.join('、')}。`)
  const safe = policy && policy.global && policy.global.mode ? policy : normalizeStartPolicy(policy)
  const rules = []
  const push = (level, id, entry, kind, isGlobal = false) => {
    if (!isPlain(entry)) return
    const fields = ruleEntry(entry, kind)
    if (!ruleHasAuthority(fields, { isGlobal, kind })) return
    rules.push({ level, id, kind, action: kind === 'action' ? action : null, entry: fields })
  }
  const task = target?.issueKey ? safe.task?.[target.issueKey] : null
  if (task) {
    push('task', target.issueKey, task.actions?.[action], 'action')
    push('task', target.issueKey, task, 'default')
  }
  const repo = target?.repoKey ? safe.repo?.[target.repoKey] : null
  if (repo) {
    push('repo', target.repoKey, repo.actions?.[action], 'action')
    push('repo', target.repoKey, repo, 'default')
  }
  const space = target?.spaceId ? safe.space?.[target.spaceId] : null
  if (space) {
    push('space', target.spaceId, space.actions?.[action], 'action')
    push('space', target.spaceId, space, 'default')
  }
  push('global', null, safe.global?.actions?.[action], 'action', true)
  push('global', null, safe.global, 'default', true)
  return rules
}

/** Resolve effective policy for one action. Any explicit forbid wins before layer precedence is applied. */
export function resolveActionPolicy(policy, target = {}, action = 'start') {
  const rules = applicableActionRules(policy, target, action)
  const forbiddenSources = rules.filter(rule => rule.entry?.forbidden === true)
  const forbiddenRule = forbiddenSources[0] ?? null
  const modeRule = rules.find(rule => typeof rule.entry.mode === 'string') ?? rules.at(-1) ?? null
  const allowlistSources = rules.filter(rule => Array.isArray(rule.entry.allowlist))
  const allowlist = [...new Set(allowlistSources.flatMap(rule => rule.entry.allowlist))]
  const ruleKey = rule => `${rule.level}:${rule.kind}`
  const copyRule = rule => rule ? { key: ruleKey(rule), level: rule.level, id: rule.id, kind: rule.kind, action: rule.action } : null
  return {
    action,
    priority: ACTION_POLICY_PRIORITY.map(item => item.key),
    forbidden: forbiddenRule !== null,
    forbiddenSource: forbiddenRule?.level ?? null,
    forbiddenRule: forbiddenRule ? ruleKey(forbiddenRule) : null,
    forbiddenSourceRule: forbiddenRule ? ruleKey(forbiddenRule) : null,
    forbiddenSources: forbiddenSources.map(copyRule),
    mode: modeRule?.entry?.mode,
    modeSource: modeRule?.level ?? null,
    modeSourceRule: modeRule ? ruleKey(modeRule) : null,
    allowlist,
    allowlistSources: allowlistSources.map(rule => ({ ...copyRule(rule), count: rule.entry.allowlist.length })),
    // Every applicable rule is inspectable, including why it did or did not take effect.
    rules: rules.map(rule => ({
      ...copyRule(rule),
      entry: structuredClone(rule.entry),
      selectedForMode: rule === modeRule,
      forbiddenMatch: rule.entry?.forbidden === true,
      selectedForForbidden: rule === forbiddenRule,
    })),
    layers: rules.map(rule => ({ level: rule.level, id: rule.id, kind: rule.kind, action: rule.action, entry: structuredClone(rule.entry) })),
  }
}

/** #104-compatible start-action convenience wrapper. */
export function resolveStartPolicy(policy, target = {}) {
  return resolveActionPolicy(policy, target, 'start')
}

/** Exact whitelist match only: a repository entry grants all its issues; a task entry grants only itself. */
export function matchStartAllowlist(target, allowlist) {
  const entries = Array.isArray(allowlist) ? allowlist : []
  if (target?.issueKey && entries.includes(target.issueKey)) return { hit: true, matched: target.issueKey, kind: 'task' }
  if (target?.repoKey && entries.includes(target.repoKey)) return { hit: true, matched: target.repoKey, kind: 'repo' }
  return { hit: false, matched: null, kind: null }
}

const ruleLabel = rule => {
  if (!rule) return '未设置'
  if (rule.level === 'task') return rule.kind === 'action' ? '任务临时设置（按动作）' : '任务临时设置'
  if (rule.level === 'repo') return rule.kind === 'action' ? '仓库动作' : '仓库默认'
  if (rule.level === 'space') return rule.kind === 'action' ? '空间动作' : '空间默认'
  return rule.kind === 'action' ? '全局动作' : '全局默认'
}

function ruleSummary(rule) {
  const parts = []
  if (typeof rule.entry.mode === 'string') parts.push(`${DISPLAY_MODE[rule.entry.mode] ?? rule.entry.mode}（${rule.entry.mode}）`)
  if (rule.entry.forbidden === true) parts.push('明确禁止')
  if (Array.isArray(rule.entry.allowlist)) parts.push(`白名单 +${rule.entry.allowlist.length}`)
  const where = rule.level === 'global' ? 'global' : `${rule.level}:${rule.id}`
  return `${parts.join(' · ') || '未单独设置许可'}（${where}）`
}

/** Human-readable precedence and effective authority for a target; reads only the supplied policy snapshot. */
export function describeActionPolicyResolution(policy, target = {}, action = 'start') {
  const resolved = resolveActionPolicy(policy, target, action)
  const ruleById = key => resolved.rules.find(rule => rule.key === key) ?? null
  const activeModeKey = resolved.modeSourceRule
  const activeForbiddenKey = resolved.forbiddenRule
  const showRule = rule => `${rule.key}[${rule.level === 'global' ? 'global' : `${rule.level}:${rule.id}`}]`
  const lines = [`覆盖顺序：${ACTION_POLICY_PRIORITY.map(item => item.key).join(' → ')}` ]
  lines.push(resolved.forbiddenSources.length > 0
    ? `禁止优先：${showRule(resolved.forbiddenSources[0])} 明确禁止 → 禁止生效（优先于所有允许；人工确认不能覆盖）`
    : '禁止优先：适用各层均未明确禁止 → 继续按顺序判定')
  for (const item of ACTION_POLICY_PRIORITY.slice(1)) {
    const [level, kind] = item.key.split(':')
    const rule = resolved.rules.find(candidate => candidate.level === level && candidate.kind === kind) ?? null
    const marker = activeForbiddenKey === item.key
      ? ' ← 禁止生效'
      : (!resolved.forbidden && activeModeKey === item.key ? ' ← 实际生效' : '')
    const detail = rule ? ruleSummary(rule) : '未设置，继续继承'
    lines.push(`${item.label} [${item.key}]：${detail}${marker}`)
  }
  const modeText = resolved.mode ? `${DISPLAY_MODE[resolved.mode] ?? resolved.mode}（${resolved.mode}）` : '未设置'
  const modeRule = ruleById(activeModeKey)
  lines.push(resolved.forbidden
    ? `判定：禁止（forbidden）；生效来源：${showRule(resolved.forbiddenSources[0])}。禁止优先于任何层级的放宽，人工确认不能覆盖。`
    : `判定：${modeText}；生效来源：${showRule(modeRule)}。${modeRule?.kind === 'action' ? '具体动作优先于同范围默认。' : ''}`)
  if (resolved.forbidden && resolved.mode && activeForbiddenKey !== activeModeKey) {
    lines.push(`说明：优先序列中另有许可 ${modeText}（${modeRule?.key}），但已被禁止覆盖，不视为实际授权来源。`)
  }
  if (resolved.allowlist.length > 0) {
    lines.push(`精确白名单（各适用层相加，仅供 allowlist/model 模式使用；不绕过禁止）：${resolved.allowlist.join('、')}`)
  }
  return lines
}
