// Read-only action-authorization view (#106) for the Hive Remote facade.
// It only reads a user-owned policy store; it never mutates policy, decisions or audit history.
import {
  ACTION_POLICY_PRIORITY,
  START_ACTIONS,
  isStartAction,
  isStartRepoKey,
  isStartTaskKey,
  normalizeStartScope,
  resolveActionPolicy,
} from './start-policy.js'

const error = (code, message) => Object.assign(new Error(message), { code })
const isPlain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const ALLOWED_QUERY_KEYS = new Set(['action', 'spaceId', 'repoKey', 'issueKey'])

function targetFromQuery(query) {
  const action = query.action === undefined || query.action === null ? 'start' : query.action
  if (!isStartAction(action)) throw error('START_POLICY_ACTION_INVALID', `未知动作：${String(action)}。支持 ${START_ACTIONS.join('、')}。`)
  const has = value => typeof value === 'string' && value !== ''
  if (!has(query.spaceId) && !has(query.repoKey) && !has(query.issueKey)) {
    throw error('START_POLICY_TARGET_INVALID', '必须指定 spaceId、repoKey 或 issueKey 才能解析动作授权。')
  }
  let issueKey = null
  let repoKey = null
  if (query.issueKey !== undefined && query.issueKey !== null) {
    if (!isStartTaskKey(query.issueKey)) throw error('START_POLICY_TARGET_INVALID', '任务目标必须使用完整 host/owner/repo#编号。')
    issueKey = query.issueKey
    repoKey = issueKey.slice(0, issueKey.indexOf('#'))
  }
  if (query.repoKey !== undefined && query.repoKey !== null) {
    if (!isStartRepoKey(query.repoKey)) throw error('START_POLICY_SCOPE_INVALID', '仓库目标必须使用完整 host/owner/repo 标识。')
    if (repoKey !== null && repoKey !== query.repoKey) throw error('START_POLICY_TARGET_INVALID', 'issueKey 与 repoKey 不属于同一仓库。')
    repoKey = query.repoKey
  }
  let spaceId = null
  if (query.spaceId !== undefined && query.spaceId !== null) {
    spaceId = normalizeStartScope('space', query.spaceId).id
  }
  return { action, target: { issueKey, repoKey, spaceId } }
}

function buildChain(resolved) {
  const slots = ACTION_POLICY_PRIORITY.slice(1)
  const forbiddenActive = resolved.forbidden && resolved.forbiddenSourceRule !== null
  return slots.map(item => {
    const rule = resolved.rules.find(candidate => candidate.key === item.key) ?? null
    let status = 'unset'
    if (forbiddenActive) status = item.key === resolved.forbiddenSourceRule ? 'forbidden' : 'skipped'
    else if (rule) status = item.key === resolved.modeSourceRule ? 'effective' : 'overridden'
    return {
      rule: item.key,
      level: rule?.level ?? item.key.split(':')[0],
      kind: rule?.kind ?? item.key.split(':')[1],
      action: rule?.action ?? null,
      label: item.label,
      configured: rule !== null,
      status,
      value: rule ? structuredClone(rule.entry) : null,
    }
  })
}

/** Build a revision-bound, immutable-seeming view from cloned store reads; no write method is called. */
export function buildActionAuthorizationView(store, query = {}) {
  if (!store || typeof store.policy !== 'function' || typeof store.revision !== 'function') {
    throw error('START_POLICY_STORE_UNAVAILABLE', '动作授权策略存储尚未接入。')
  }
  if (!isPlain(query)) throw error('START_POLICY_TARGET_INVALID', '授权查询必须是对象。')
  for (const key of Object.keys(query)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) throw error('START_POLICY_TARGET_INVALID', `未知查询字段：${key}。`)
  }
  const { action, target } = targetFromQuery(query)
  const revision = store.revision()
  const policy = store.policy()
  const resolved = resolveActionPolicy(policy, target, action)
  return {
    readOnly: true,
    revision,
    actions: [...START_ACTIONS],
    priority: ACTION_POLICY_PRIORITY.map(item => ({ ...item })),
    policy,
    target: { action, ...target },
    resolved,
    chain: buildChain(resolved),
  }
}
