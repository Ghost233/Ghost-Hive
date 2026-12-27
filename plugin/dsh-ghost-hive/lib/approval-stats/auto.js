// Explicit, opt-in Auto composition. Do not load beside the standalone Auto row.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { openRules, wrapReview, simpleCommand, grantableTool } from './rules.js'
import { collectApprovalStats } from './collect.js'

// Resolve the installed profile's peer from its own manifest, including symlinked bundles.
const resolvePeer = createRequire(path.join(process.env.DSH_PROFILE_DIR, 'package.json'))
const peer = '@deepseek-ai/dsh-experimental-auto-review'
const metadata = resolvePeer(peer + '/package.json')
const { apply: applyAuto, inject: autoServices } = await import(pathToFileURL(resolvePeer.resolve(peer)).href)

export const name = 'ghost-hive-auto-review'
export const inject = [...autoServices, 'workspaceRegistry', 'sessionController']

class RuleSettings extends TypertRemoteService {
  constructor(ctx, store, owners) {
    super(ctx, 'hiveRuleSettings')
    this.store = store
    this.owners = owners
  }
  async manage(input, signal) {
    if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') throw new Error('仅宿主所有者可以管理授权')
    const { action, sessionId, workspaceId, rule, id } = input
    if (action === 'choices') {
      const choices = new Map()
      await collectApprovalStats({ sessionController: this.ctx.sessionController, window: input.window, signal,
        onUsage(classification, args, source) {
          if (classification.groupKey !== input.key || classification.kind !== input.kind || choices.size >= 50) return
          if (input.kind === 'command' && (!simpleCommand(args.command) || Object.keys(args).some(k => !['command', 'description'].includes(k)))) return
          if (input.kind === 'tool' && !grantableTool(classification.command)) return
          const candidate = input.kind === 'command' ? { commands: [args.command] } : { tool: classification.command, args }
          const key = JSON.stringify(candidate)
          if (key.length <= 1024 && !choices.has(key)) choices.set(key, { candidate, source })
        },
      })
      return [...choices.values()]
    }
    if (action === 'add') this.store.add({ ...rule, sessionId, workspaceId })
    else if (action === 'remove') this.store.remove(id)
    else if (action !== 'list') throw new Error('未知操作')
    return { rules: this.store.list(), targets: this.owners() }
  }
}
Remote({ name: 'manage' })(RuleSettings.prototype.manage, {
  name: 'manage', private: false, static: false,
  addInitializer(init) { init.call(Object.create(RuleSettings.prototype)) },
})

export function apply(ctx) {
  if (metadata.version !== '0.4.0-alpha.1' || typeof ctx.tools.guard !== 'function') return applyAuto(ctx)
  const registry = ctx.workspaceRegistry
  const owners = () => registry.list().flatMap(w => (w.sessionIds ?? []).map(sessionId => ({ sessionId, workspaceId: w.id, title: w.title ?? w.id })))
  const profile = createHash('sha256').update(path.resolve(process.env.DSH_PROFILE_DIR)).digest('hex')
  let store
  try {
    store = openRules(dshPath('data', 'dsh-ghost-hive', 'auto-rules', profile + '.json'), sid => {
      const matches = registry.list().filter(w => w.sessionIds?.includes(sid))
      return matches.length === 1 ? matches[0].id : undefined
    })
  } catch {
    console.warn('Ghost Hive: could not load allow rules, using original Auto Review')
    return applyAuto(ctx)
  }
  new RuleSettings(ctx, store, owners)
  const hits = new WeakMap()
  const preset = session => ctx.permissionPresets.current(session)
  ctx.tools.guard(exec => {
    const id = hits.get(exec.token)
    if (id && (preset(exec.agent.session) !== 'auto' || store.match(exec) !== id)) return '授权或工作区已变化，请重新发起调用。'
  })
  // Decorate only the listener registered by this invocation. The shared Context,
  // all other policies, and the official fallback implementation stay untouched.
  const local = new Proxy(ctx, { get(target, key) {
    if (key !== 'on') return Reflect.get(target, key, target)
    return (event, fn, ...options) => target.on(event, event === 'tools/pre-execute'
      ? wrapReview(store, preset, fn, hits) : fn, ...options)
  } })
  return applyAuto(local)
}
