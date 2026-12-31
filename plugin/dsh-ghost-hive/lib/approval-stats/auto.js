// Only the opt-in composition owns the Auto preset. Keep the official config and fallback.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { wrapReview, singleNativeCall } from './rules.js'

const resolvePeer = createRequire(process.env.DSH_PROFILE_DIR
  ? path.join(process.env.DSH_PROFILE_DIR, 'package.json')
  : import.meta.url)
const peer = '@deepseek-ai/dsh-experimental-auto-review'
const official = await import(pathToFileURL(resolvePeer.resolve(peer)).href)
export const Config = official.Config
export const name = 'ghost-hive-auto-review'
export const inject = [...official.inject, 'hiveRuleSettings']

export async function apply(ctx, config) {
  const settings = ctx.get('hiveRuleSettings')
  if (!settings?.store || typeof ctx.tools.guard !== 'function') return official.apply(ctx, config)
  const store = { match: exec => settings.connected && settings.enabled && singleNativeCall(exec) ? settings.store.match(exec) : undefined }
  const hits = new WeakMap()
  const preset = session => ctx.permissionPresets.current(session)
  ctx.tools.guard(exec => {
    const id = hits.get(exec.token)
    if (id && (preset(exec.agent.session) !== 'auto' || store.match(exec) !== id)) return '授权或工作区已变化，请重新发起调用。'
  })
  // Decorate only the listener registered by this invocation. The shared Context,
  // all other policies, and the official fallback implementation stay untouched.
  let wrapped = false
  const local = new Proxy(ctx, { get(target, key) {
    if (key !== 'on') return Reflect.get(target, key, target)
    return (event, fn, ...options) => {
      if (event !== 'tools/pre-execute') return target.on(event, fn, ...options)
      wrapped = true
      return target.on(event, wrapReview(store, preset, fn, hits), ...options)
    }
  } })
  await official.apply(local, config)
  ctx.effect(() => {
    settings.connected = wrapped
    return () => { settings.connected = false; settings.enabled = false }
  }, 'ghost-hive: Auto rule activation')
}
