// User-owned start authorization policy and genuine refusals (#104/#106/#107).
// Genuine policy/model refusals live in denials (bound to native source), never
// in manualDecisions, which are strictly user-made approvals/rejections. There is deliberately no model-visible
// mutator: only the slash-command handler calls the mutation methods below.
import fs from 'node:fs'
import path from 'node:path'
import { START_MODES, START_ACTIONS, normalizeStartPolicy, normalizeStartScope, isStartAllowTarget, isStartAction, isMergeAllowTarget, isStartRepoKey, isStartTaskKey } from '../authorization/start-policy.js'

const VERSION = 1
const HISTORY_LIMIT = 200
const PERSISTED_DENIAL_REASONS = Object.freeze(['forbidden', 'model-denied'])
const error = (code, message) => Object.assign(new Error(message), { code })
const isPlain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isAllowedTarget = (action, target) => action === 'merge'
  ? isMergeAllowTarget(target)
  : (isStartRepoKey(target) || isStartTaskKey(target))
const allowInvalidMessage = action => action === 'merge'
  ? '合入白名单只接受完整 host/owner/repo@目标分支（精确到分支，不含空白或 @）；裸仓名或任务键不授予合入权。'
  : '开工白名单只接受完整 host/owner/repo 或 host/owner/repo#编号。'
const actionOf = options => {
  const action = options?.action
  if (action === undefined || action === null) return null
  if (!isStartAction(action)) throw error('START_POLICY_ACTION_INVALID', `未知动作：${String(action)}。支持 ${START_ACTIONS.join('、')}。`)
  return action
}

function defaultDocument() {
  return {
    version: VERSION,
    revision: 1,
    policy: normalizeStartPolicy(null),
    manualDecisions: {},
    denials: {},
    history: [],
  }
}

function readDocument(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!isPlain(parsed) || parsed.version !== VERSION || !Number.isSafeInteger(parsed.revision) || parsed.revision < 1) return defaultDocument()
    const policy = normalizeStartPolicy(parsed.policy)
    const manualDecisions = {}
    if (isPlain(parsed.manualDecisions)) {
      for (const [issueKey, entry] of Object.entries(parsed.manualDecisions)) {
        if (!isStartAllowTarget(issueKey) || !issueKey.includes('#') || !isPlain(entry)) continue
        if (typeof entry.fingerprint !== 'string' || !['approved', 'rejected'].includes(entry.decision)) continue
        manualDecisions[issueKey] = {
          fingerprint: entry.fingerprint,
          decision: entry.decision,
          recordedAt: typeof entry.recordedAt === 'string' ? entry.recordedAt : null,
          usedAt: typeof entry.usedAt === 'string' ? entry.usedAt : null,
        }
      }
    }
    const history = Array.isArray(parsed.history) ? parsed.history.filter(isPlain).slice(-HISTORY_LIMIT) : []
    // #107 genuine authorization refusals are persisted separately from human
    // decisions, keyed to the exact native source binding that was refused.
    const denials = {}
    if (isPlain(parsed.denials)) {
      for (const [issueKey, entry] of Object.entries(parsed.denials)) {
        if (!isStartAllowTarget(issueKey) || !issueKey.includes('#') || !isPlain(entry)) continue
        if (typeof entry.bindingKey !== 'string' || entry.bindingKey === '') continue
        if (!PERSISTED_DENIAL_REASONS.includes(entry.reason)) continue
        if (entry.fingerprint !== null && (typeof entry.fingerprint !== 'string' || entry.fingerprint === '')) continue
        denials[issueKey] = {
          bindingKey: entry.bindingKey,
          fingerprint: entry.fingerprint ?? null,
          reason: entry.reason,
          recordedAt: typeof entry.recordedAt === 'string' ? entry.recordedAt : null,
        }
      }
    }
    return { version: VERSION, revision: parsed.revision, policy, manualDecisions, denials, history }
  } catch {
    // Missing, unreadable or malformed settings never widen authority: manual is the safe default.
    return defaultDocument()
  }
}

export function openStartAuthorizationStore({ filePath } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw error('START_POLICY_PATH_REQUIRED', '开工授权策略需要持久化文件路径。')
  let document = readDocument(filePath)
  function persist(next) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now()
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, filePath)
    } catch (caught) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* best effort */ }
      throw caught
    }
    document = next
  }
  function mutate(change, { bump = true } = {}) {
    const next = structuredClone(document)
    const changed = change(next)
    if (changed === false) return { changed: false, revision: document.revision }
    // Persist one canonical policy shape so in-memory and reopened views match, and
    // empty action/default containers never linger as if they were overrides.
    next.policy = normalizeStartPolicy(next.policy)
    if (bump) next.revision = document.revision + 1
    persist(next)
    return { changed: true, revision: next.revision }
  }
  function entryFor(target, position, create) {
    const { scope, id } = normalizeStartScope(position.scope, position.id)
    if (scope === 'global') return target.policy.global
    if (!target.policy[scope]) target.policy[scope] = {}
    if (!target.policy[scope][id] && create) target.policy[scope][id] = {}
    return target.policy[scope][id] ?? null
  }
  function lookup(target, scope, id) {
    return scope === 'global' ? target.policy.global : target.policy[scope]?.[id] ?? null
  }
  function actionRule(target, position, action, create) {
    const entry = entryFor(target, position, create)
    if (!entry) return null
    if (!isPlain(entry.actions)) {
      if (!create) return null
      entry.actions = {}
    }
    if (!entry.actions[action] && create) entry.actions[action] = {}
    return entry.actions[action] ?? null
  }
  // A removed rule disappears instead of lingering as an empty override. Defaults are
  // the flat fields of an entry; named actions live under entry.actions.
  function cleanup(target, scope, id, action) {
    const entry = lookup(target, scope, id)
    if (!entry) return
    if (action) {
      if (!isPlain(entry.actions)) return
      const rule = entry.actions[action]
      if (rule && rule.mode === undefined && rule.forbidden !== true && (!Array.isArray(rule.allowlist) || rule.allowlist.length === 0)) delete entry.actions[action]
      if (Object.keys(entry.actions).length === 0) delete entry.actions
    }
    if (scope === 'global') return
    const empty = entry.mode === undefined && entry.forbidden !== true && (!Array.isArray(entry.allowlist) || entry.allowlist.length === 0) && (!isPlain(entry.actions) || Object.keys(entry.actions).length === 0)
    if (empty) delete target.policy[scope][id]
  }
  return {
    filePath,
    revision() { return document.revision },
    policy() { return structuredClone(document.policy) },
    setMode(position, mode, options = {}) {
      if (!START_MODES.includes(mode)) throw error('START_POLICY_MODE_INVALID', '开工许可只支持 manual、allowlist、model、full。')
      const { scope, id } = normalizeStartScope(position?.scope, position?.id)
      const action = actionOf(options)
      return mutate(next => {
        const target = action ? actionRule(next, { scope, id }, action, true) : entryFor(next, { scope, id }, true)
        if (target.mode === mode) return false
        target.mode = mode
      })
    },
    setForbidden(position, value, options = {}) {
      const { scope, id } = normalizeStartScope(position?.scope, position?.id)
      const action = actionOf(options)
      const wanted = value === true
      return mutate(next => {
        const target = action ? actionRule(next, { scope, id }, action, wanted) : entryFor(next, { scope, id }, wanted)
        if (!target) return false
        if ((target.forbidden === true) === wanted) return false
        target.forbidden = wanted
        if (!wanted) cleanup(next, scope, id, action)
      })
    },
    addAllow(position, allowTarget, options = {}) {
      const { scope, id } = normalizeStartScope(position?.scope, position?.id)
      const action = actionOf(options)
      if (!isAllowedTarget(action, allowTarget)) throw error('START_POLICY_ALLOW_INVALID', allowInvalidMessage(action))
      return mutate(next => {
        const target = action ? actionRule(next, { scope, id }, action, true) : entryFor(next, { scope, id }, true)
        if (!Array.isArray(target.allowlist)) target.allowlist = []
        if (target.allowlist.includes(allowTarget)) return false
        target.allowlist.push(allowTarget)
      })
    },
    removeAllow(position, allowTarget, options = {}) {
      const { scope, id } = normalizeStartScope(position?.scope, position?.id)
      const action = actionOf(options)
      if (!isAllowedTarget(action, allowTarget)) throw error('START_POLICY_ALLOW_INVALID', allowInvalidMessage(action))
      return mutate(next => {
        let target = null
        if (action) target = actionRule(next, { scope, id }, action, false)
        else target = entryFor(next, { scope, id }, false)
        if (!target || !Array.isArray(target.allowlist) || !target.allowlist.includes(allowTarget)) return false
        target.allowlist = target.allowlist.filter(item => item !== allowTarget)
        cleanup(next, scope, id, action)
      })
    },
    clearScope(position, options = {}) {
      const { scope, id } = normalizeStartScope(position?.scope, position?.id)
      const action = actionOf(options)
      if (!action) {
        if (scope === 'global') throw error('START_POLICY_SCOPE_REQUIRED', '不能清除全局策略；请显式设置为某一档、取消禁止或清除单个动作。')
        if (!lookup(document, scope, id)) return { changed: false, revision: document.revision }
        return mutate(next => { cleanup(next, scope, id, null); delete next.policy[scope][id] })
      }
      const entry = lookup(document, scope, id)
      if (!isPlain(entry?.actions) || !entry.actions[action]) return { changed: false, revision: document.revision }
      return mutate(next => {
        const target = lookup(next, scope, id)
        delete target.actions[action]
        cleanup(next, scope, id, action)
      })
    },
    recordManualDecision({ issueKey, fingerprint, decision, recordedAt }) {
      if (!isStartTaskKey(issueKey)) throw error('START_POLICY_TARGET_INVALID', '人工决定必须对应完整工单标识。')
      if (!['approved', 'rejected'].includes(decision)) throw error('START_POLICY_DECISION_INVALID', '人工决定只接受 approved 或 rejected。')
      if (typeof fingerprint !== 'string' || fingerprint === '') throw error('START_POLICY_SOURCE_REQUIRED', '缺少经核实的用户开工来源。')
      return mutate(next => {
        next.manualDecisions[issueKey] = { fingerprint, decision, recordedAt: recordedAt ?? new Date().toISOString(), usedAt: null }
      })
    },
    recordStarted({ issueKey, fingerprint, decision, at }) {
      return mutate(next => {
        const manual = next.manualDecisions[issueKey]
        if (manual && manual.fingerprint === fingerprint && manual.decision === 'approved' && manual.usedAt === null) manual.usedAt = at
        next.history.push(structuredClone({ at, issueKey, fingerprint, decision }))
        if (next.history.length > HISTORY_LIMIT) next.history.splice(0, next.history.length - HISTORY_LIMIT)
      })
    },
    recordDenial({ issueKey, bindingKey, fingerprint = null, reason, recordedAt } = {}) {
      if (!isStartAllowTarget(issueKey) || !issueKey.includes('#')) throw error('START_POLICY_TARGET_INVALID', '拒绝记录必须对应完整工单标识。')
      if (typeof bindingKey !== 'string' || bindingKey === '') throw error('START_DENIAL_BINDING_REQUIRED', '拒绝记录必须绑定原生来源。')
      if (!PERSISTED_DENIAL_REASONS.includes(reason)) throw error('START_DENIAL_REASON_INVALID', '只能持久化策略禁止或模型拒绝。')
      if (fingerprint !== null && (typeof fingerprint !== 'string' || fingerprint === '')) throw error('START_DENIAL_SOURCE_REQUIRED', '拒绝记录的来源指纹格式无效。')
      let changed = false
      const result = mutate(next => {
        if (!isPlain(next.denials)) next.denials = {}
        const previous = next.denials[issueKey]
        if (previous && previous.bindingKey === bindingKey && previous.reason === reason && (previous.fingerprint ?? null) === fingerprint) return false
        next.denials[issueKey] = {
          bindingKey,
          fingerprint,
          reason,
          recordedAt: typeof recordedAt === 'string' ? recordedAt : new Date().toISOString(),
        }
        changed = true
      }, { bump: false })
      return { changed, revision: result.revision }
    },
    clearDenial(issueKey) {
      if (!isPlain(document.denials) || !document.denials[issueKey]) return { changed: false, revision: document.revision }
      return mutate(next => { delete next.denials[issueKey] }, { bump: false })
    },
    readDenial(issueKey) {
      const entry = isPlain(document.denials) ? document.denials[issueKey] : null
      return entry ? structuredClone(entry) : null
    },
    denials() { return structuredClone(document.denials ?? {}) },
    history(limit = HISTORY_LIMIT) {
      const n = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, HISTORY_LIMIT) : HISTORY_LIMIT
      return structuredClone(document.history.slice(-n))
    },
    manualDecisions() { return structuredClone(document.manualDecisions) },
    snapshot() {
      return { version: document.version, revision: document.revision, policy: structuredClone(document.policy), manualDecisions: structuredClone(document.manualDecisions), denials: structuredClone(document.denials ?? {}), history: structuredClone(document.history) }
    },
  }
}
