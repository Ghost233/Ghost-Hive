// Independent authorization-model selection for Ghost Hive actions (#114).
// Uses the Host's official auxiliary-model task preference. Choosing a model
// here affects only Hive action authorization, never execution or supervision.
import { AuxiliaryModel } from '@deepseek-ai/dsh-auxiliary-model'

export const HIVE_AUTHORIZATION_TASK_ID = 'hive-authorization'
export const HIVE_AUTHORIZATION_TASK = Object.freeze({
  id: HIVE_AUTHORIZATION_TASK_ID,
  label: Object.freeze({ en: 'Hive action authorization', zh: 'Hive 动作授权' }),
  defaultModel: 'primary',
  defaultEffort: 'inherit',
})

function clean(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Bind Hive's authorization task to the Host auxiliary-model preference row. */
export function bindHiveAuthorizationModelSlot(ctx, logger = null) {
  if (!ctx || typeof ctx.inject !== 'function') return null
  try {
    return AuxiliaryModel.bindSlot(ctx, {
      id: HIVE_AUTHORIZATION_TASK.id,
      label: { ...HIVE_AUTHORIZATION_TASK.label },
      defaultModel: HIVE_AUTHORIZATION_TASK.defaultModel,
      defaultEffort: HIVE_AUTHORIZATION_TASK.defaultEffort,
    })
  } catch (error) {
    try { logger?.warn?.('dsh-ghost-hive authorization model slot unavailable: ' + String(error?.message ?? error)) } catch { /* logger optional */ }
    return null
  }
}

function configuredSelection(config, action) {
  if (!config || typeof config !== 'object') return null
  let selection = null
  if (action === 'cleanup') selection = config.cleanupAuthorizationModel ?? config.startAuthorizationModel
  else if (action === 'publish' || action === 'deploy') selection = config.releaseAuthorizationModel?.[action] ?? config.startAuthorizationModel
  else selection = config.startAuthorizationModel
  if (!selection || typeof selection !== 'object') return null
  const provider = clean(selection.provider)
  const model = clean(selection.model)
  return provider !== '' && model !== '' ? { provider, model, source: 'config' } : null
}

/**
 * Resolve one authorization-model selection at operation start.
 * Explicit plugin config stays highest precedence for compatibility; otherwise
 * resolve the official Host auxiliary-model task preference. Missing, invalid
 * or unavailable selections return null so callers fail closed to native
 * manual approval without any model call.
 */
export function createHiveAuthorizationSelection({ config = null, action = 'start', slot = null } = {}) {
  return async function resolveAuthorizationSelection({ signal = null } = {}) {
    const configured = configuredSelection(config, action)
    if (configured) return configured
    if (!slot || typeof slot.resolve !== 'function') return null
    try {
      const captured = await slot.resolve(undefined, signal ?? undefined)
      const provider = clean(captured?.route?.provider)
      const model = clean(captured?.route?.model)
      if (provider === '' || model === '') return null
      return {
        provider, model, source: 'auxiliary-model',
        ...(typeof captured?.configure === 'function' ? { configure: captured.configure } : {}),
      }
    } catch {
      return null
    }
  }
}
