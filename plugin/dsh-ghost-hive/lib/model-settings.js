import fs from 'node:fs'
import path from 'node:path'

export class ModelSettingsError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ModelSettingsError'
    this.code = code
  }
}

/** Roles that can own a model and reasoning effort. Order is display order. */
export const ROLES = [
  { id: 'space-manager', label: '空间总管', defaultModelName: 'Astra' },
  { id: 'repo-owner', label: '仓库负责人', defaultModelName: 'Sol' },
  { id: 'execution', label: '执行', defaultModelName: 'Sol' },
  { id: 'review', label: '独立审查', defaultModelName: 'Sol' },
  { id: 'arbitration', label: '技术裁定', defaultModelName: 'Sol' },
]

/** Independent service model selections stored separately from the five roles. */
export const SERVICE_MODELS = [
  { id: 'supervision', label: '监督巡检' },
  { id: 'diagnosis', label: '独立诊断' },
]

const ROLE_IDS = new Set(ROLES.map(role => role.id))
const SERVICE_MODEL_IDS = new Set(SERVICE_MODELS.map(item => item.id))
const REPOSITORY_MODES = new Set(['follow', 'independent'])

function assertRole(role) {
  if (!ROLE_IDS.has(role)) throw new ModelSettingsError('ROLE_NOT_FOUND', `未知模型角色：${String(role)}`)
}

function assertService(service) {
  if (!SERVICE_MODEL_IDS.has(service)) throw new ModelSettingsError('SERVICE_NOT_FOUND', `未知模型服务：${String(service)}`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function serviceSelection(input) {
  const current = typeof input === 'function' ? input() : input
  return {
    provider: typeof current?.provider === 'string' ? current.provider.trim() : '',
    model: typeof current?.model === 'string' ? current.model.trim() : '',
    ...(isNonEmptyString(current?.reasoningEffort) ? { reasoningEffort: current.reasoningEffort.trim() } : {}),
  }
}

// SessionController.selectModel also saves the user's global default on current hosts.
export async function selectServiceModel(agent, services, sessionId, selection) {
  if (typeof agent.model?.select === 'function' && typeof agent.model.current === 'function') {
    await services.llm?.resolveCallConfig?.(selection)
    await agent.model.select(selection)
    return agent.model.current()
  }
  const result = await services.sessionController.selectModel({ sessionId, ...selection })
  return result?.selected
}

/** Keep one complete provider/model/effort choice; omission means the adapter default effort. */
export function normalizeSelection(input) {
  if (!input || !isNonEmptyString(input.provider) || !isNonEmptyString(input.model)) {
    throw new ModelSettingsError('SELECTION_REQUIRED', '必须指定 provider 与 model。')
  }
  const selection = { provider: input.provider.trim(), model: input.model.trim() }
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== null) {
    if (!isNonEmptyString(input.reasoningEffort)) throw new ModelSettingsError('INVALID_REASONING_EFFORT', '推理强度必须是非空字符串。')
    selection.reasoningEffort = input.reasoningEffort.trim()
  }
  return selection
}

function validateSelectionShape(selection, where) {
  if (!selection || !isNonEmptyString(selection.provider) || !isNonEmptyString(selection.model)) {
    throw new Error(`dsh-ghost-hive: invalid model selection at ${where}`)
  }
  if (selection.reasoningEffort !== undefined && !isNonEmptyString(selection.reasoningEffort)) {
    throw new Error(`dsh-ghost-hive: invalid reasoning effort at ${where}`)
  }
}

function validateRoles(roles, where) {
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) throw new Error(`dsh-ghost-hive: invalid roles at ${where}`)
  for (const [role, selection] of Object.entries(roles)) {
    if (!ROLE_IDS.has(role)) throw new Error(`dsh-ghost-hive: unknown role ${role} at ${where}`)
    if (selection !== null) validateSelectionShape(selection, `${where}.${role}`)
  }
}

/**
 * One lookup for every read/write: the storage key is the registered repository
 * identity `spaceId:repoKey`. Legacy single-repo documents stored bare
 * `spaceId` keys; a legacy value can only apply to its recorded repository.
 * If no repository identity was supplied, a legacy entry is usable only
 * when the space has no repository-specific entries.
 */
function repositoryEntry(document, spaceId, repoKey) {
  const key = repositorySettingsKey(spaceId, repoKey)
  const direct = key === null ? undefined : document.repositories[key]
  if (direct) return { key, repository: direct, legacy: false }
  if (isNonEmptyString(repoKey) && !isNonEmptyString(spaceId)) {
    const byRepo = Object.keys(document.repositories).filter(existing => existing === repoKey || existing.endsWith(`:${repoKey}`))
    if (byRepo.length === 1) return { key: byRepo[0], repository: document.repositories[byRepo[0]], legacy: false }
    return { key: null, repository: undefined, legacy: false }
  }
  if (!isNonEmptyString(spaceId)) return { key: null, repository: undefined, legacy: false }
  const bare = document.repositories[spaceId]
  if (!bare) return { key: null, repository: undefined, legacy: false }
  if (isNonEmptyString(repoKey)) {
    if (bare.repoKey !== repoKey) return { key: null, repository: undefined, legacy: false }
  } else if (Object.keys(document.repositories).some(existing => existing.startsWith(`${spaceId}:`))) {
    return { key: null, repository: undefined, legacy: false }
  }
  return { key: spaceId, repository: bare, legacy: true }
}
function validateDocument(document) {
  if (!document || document.version !== 1 || !document.global || typeof document.global !== 'object' || !document.repositories || typeof document.repositories !== 'object' || Array.isArray(document.repositories)) {
    throw new Error('dsh-ghost-hive: unsupported model settings format')
  }
  validateRoles(document.global.roles, 'global.roles')
  for (const [key, repository] of Object.entries(document.repositories)) {
    if (!repository || typeof repository !== 'object' || !REPOSITORY_MODES.has(repository.mode)) throw new Error(`dsh-ghost-hive: invalid repository model settings at ${key}`)
    validateRoles(repository.roles, `repositories.${key}.roles`)
  }
  if (document.services !== undefined) {
    if (!document.services || typeof document.services !== 'object' || Array.isArray(document.services)) {
      throw new Error('dsh-ghost-hive: invalid service model settings')
    }
    for (const [service, selection] of Object.entries(document.services)) {
      if (!SERVICE_MODEL_IDS.has(service)) throw new Error(`dsh-ghost-hive: unknown service model ${service}`)
      if (selection !== null) validateSelectionShape(selection, `services.${service}`)
    }
  }
  return document
}
function emptyDocument() {
  return { version: 1, global: { roles: {} }, repositories: {} }
}

/** Stable identity: the registered repository. Legacy single-repo keys stay readable. */
export function repositorySettingsKey(spaceId, repoKey) {
  if (!isNonEmptyString(repoKey)) return null
  return isNonEmptyString(spaceId) ? `${spaceId}:${repoKey}` : repoKey
}

function matchesSpace(key, spaceId) {
  return key === spaceId || key.startsWith(`${spaceId}:`)
}

/** Read the Host model catalog once: every advertised model plus its selectable reasoning efforts. */
export async function readModelCatalog(llm) {
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    throw new ModelSettingsError('LLM_UNAVAILABLE', '当前宿主未提供模型目录，无法选择已有模型与推理强度。')
  }
  const catalog = []
  for (const provider of llm.listProviders()) {
    const models = await llm.listModels(provider.id)
    for (const model of models) {
      const reasoningEfforts = typeof llm.resolveModelInfo === 'function'
        ? ((await llm.resolveModelInfo(model.provider, model.id))?.reasoning?.efforts ?? []).map(effort => effort.id)
        : []
      catalog.push({ provider: model.provider, id: model.id, name: model.name, reasoningEfforts })
    }
  }
  return catalog
}

function nameMatches(name, hint) {
  const escaped = hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^A-Za-z0-9])${escaped}([^A-Za-z0-9]|$)`, 'i').test(String(name ?? ''))
}

/**
 * Resolve a role's shipped default by display name against the live catalog.
 * Exactly one match is required; zero or several matches stay unresolved
 * instead of guessing a route.
 */
export function matchRoleDefault(catalog, role) {
  const definition = ROLES.find(item => item.id === role)
  if (!definition || !Array.isArray(catalog)) return null
  const matches = catalog.filter(entry => nameMatches(entry.name, definition.defaultModelName))
  return matches.length === 1 ? { provider: matches[0].provider, model: matches[0].id } : null
}

/** Reject a selection the live Host catalog does not offer, including an unsupported effort. */
export function validateRoleSelection(catalog, selection) {
  const normalized = normalizeSelection(selection)
  const entry = Array.isArray(catalog) ? catalog.find(item => item.provider === normalized.provider && item.id === normalized.model) : undefined
  if (!entry) throw new ModelSettingsError('MODEL_UNAVAILABLE', `模型 ${normalized.provider}/${normalized.model} 不在当前宿主可用目录中。`)
  if (normalized.reasoningEffort !== undefined && !(entry.reasoningEfforts ?? []).includes(normalized.reasoningEffort)) {
    throw new ModelSettingsError('REASONING_EFFORT_UNAVAILABLE', `模型 ${normalized.provider}/${normalized.model} 不支持推理强度 ${normalized.reasoningEffort}；可用：${(entry.reasoningEfforts ?? []).join(', ') || '无（使用模型默认）'}。`)
  }
  return entry
}

export function formatSelection(selection) {
  if (!selection) return '宿主默认'
  return `${selection.provider}/${selection.model}${selection.reasoningEffort === undefined ? '' : ` · ${selection.reasoningEffort}`}`
}

/**
 * Resolve an independent service model (supervision or diagnosis).
 * Precedence: persisted user choice in models.json, then explicit host plugin
 * config, otherwise unconfigured (never auto-selected or borrowed).
 */
export function resolveServiceSelection({ modelSettings = null, service, hostConfig = null, catalog = undefined } = {}) {
  assertService(service)
  const saved = modelSettings?.getService?.(service) ?? null
  const configFallback = isNonEmptyString(hostConfig?.provider) && isNonEmptyString(hostConfig?.model)
    ? normalizeSelection({ provider: hostConfig.provider, model: hostConfig.model }) : null
  const selection = saved ?? configFallback ?? null
  const source = saved ? 'saved' : (configFallback ? 'config' : 'none')
  const inCatalog = catalog === undefined || catalog === null || !selection
    ? null
    : Array.isArray(catalog) && catalog.some(item => item.provider === selection.provider && item.id === selection.model)
  return {
    id: service,
    configured: selection !== null,
    selection,
    source,
    saved,
    inCatalog,
  }
}

/**
 * Persistent model configuration for Hive roles.
 *
 * One global default set applies to every repository that follows it; a
 * repository may keep independent values that survive later global changes.
 * This store never selects a model on any Session by itself.
 */
export function openModelSettings(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = emptyDocument(); persist(document) }

  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  return {
    list() { return structuredClone(document) },
    getGlobal(role) { assertRole(role); return document.global.roles[role] ? structuredClone(document.global.roles[role]) : null },
    getService(service) {
      assertService(service)
      const entry = document.services?.[service]
      return entry ? structuredClone(entry) : null
    },
    /** Persist or clear an independent service model choice without touching role settings. */
    setService({ service, selection }) {
      assertService(service)
      const next = structuredClone(document)
      if (selection === null) {
        if (!next.services?.[service]) return null
        delete next.services[service]
        if (!Object.keys(next.services).length) delete next.services
        commit(next)
        return null
      }
      const normalized = normalizeSelection(selection)
      if (!next.services) next.services = {}
      next.services[service] = normalized
      commit(next)
      return structuredClone(normalized)
    },
    getRepository({ spaceId = null, repoKey = null } = {}) {
      const { repository } = repositoryEntry(document, spaceId, repoKey)
      return repository === undefined ? null : structuredClone(repository)
    },
    /** Replace one global role default; repository-independent values are untouched. */
    setGlobal({ role, selection }) {
      assertRole(role)
      const normalized = normalizeSelection(selection)
      const next = structuredClone(document)
      next.global.roles[role] = normalized
      commit(next)
      return structuredClone(normalized)
    },
    /**
     * Change one repository's mode and/or one independent role value.
     * Setting a role value implies independent mode. Switching to follow
     * keeps the stored independent values inactive so they can be restored.
     */
    setRepository({ spaceId, repoKey = null, mode, role, selection }) {
      const key = repositorySettingsKey(spaceId, repoKey)
      if (!isNonEmptyString(spaceId)) throw new ModelSettingsError('SPACE_REQUIRED', '仓库独立配置必须指定空间。')
      if (mode !== undefined && !REPOSITORY_MODES.has(mode)) throw new ModelSettingsError('INVALID_MODE', `未知仓库模型模式：${String(mode)}`)
      if (role !== undefined) assertRole(role)
      if (mode === undefined && role === undefined) throw new ModelSettingsError('NOTHING_TO_CHANGE', '请指定 followGlobal 或要设置的角色模型。')
      const normalized = selection === undefined ? undefined : normalizeSelection(selection)
      const next = structuredClone(document)
      const { key: existingKey, legacy } = repositoryEntry(next, spaceId, repoKey)
      const effectiveKey = key ?? existingKey
      if (effectiveKey === null || effectiveKey === undefined) throw new ModelSettingsError('SPACE_REQUIRED', '仓库独立配置必须指定空间。')
      const current = next.repositories[effectiveKey] ?? { repoKey: null, mode: 'follow', roles: {}, updatedAt: null }
      if (legacy) delete next.repositories[spaceId]
      if (repoKey !== null) current.repoKey = repoKey
      if (mode !== undefined) current.mode = mode
      if (role !== undefined) {
        current.roles[role] = normalized
        current.mode = 'independent'
      }
      current.updatedAt = new Date().toISOString()
      next.repositories[effectiveKey] = current
      commit(next)
      return structuredClone(current)
    },
    /** Effective value for one role: repository independent, then global, then the shipped role default, then Host default. */
    resolveRole({ role, spaceId = null, repoKey = null, catalog = [] }) {
      assertRole(role)
      const { repository } = repositoryEntry(document, spaceId, repoKey)
      if (repository?.mode === 'independent' && repository.roles[role]) {
        return { role, source: 'repository', selection: structuredClone(repository.roles[role]), repositoryMode: 'independent' }
      }
      const globalSelection = document.global.roles[role]
      if (globalSelection) return { role, source: 'global', selection: structuredClone(globalSelection), repositoryMode: repository?.mode ?? null }
      const fallback = matchRoleDefault(catalog, role)
      if (fallback) return { role, source: 'role-default', selection: fallback, repositoryMode: repository?.mode ?? null }
      return { role, source: 'host-default', selection: null, repositoryMode: repository?.mode ?? null }
    },
    /** Full effective table for display and for one dispatch decision. */
    describe({ spaceId = null, repoKey = null, catalog = [] } = {}) {
      const { repository } = repositoryEntry(document, spaceId, repoKey)
      return {
        global: structuredClone(document.global.roles),
        repository: repository === undefined ? null : structuredClone(repository),
        roles: ROLES.map(definition => ({ ...this.resolveRole({ role: definition.id, spaceId, repoKey, catalog }), label: definition.label })),
      }
    },
  }
}
