import { createHash } from 'node:crypto'
import path from 'node:path'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { openRules, simpleCommand, grantableTool } from './rules.js'
import { collectApprovalStats } from './collect.js'

class RuleSettings extends TypertRemoteService {
  constructor(ctx, store, owners) {
    super(ctx, 'hiveRuleSettings')
    this.store = store
    this.owners = owners
    this.connected = false
    this.enabled = false
  }
  async manage(input, signal) {
    if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') throw new Error('仅宿主所有者可以管理授权')
    if (!this.store) throw new Error('授权规则文件不可用，请检查文件或恢复备份。')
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
    if (action === 'toggle') {
      if (typeof input.enabled !== 'boolean' || (input.enabled && !this.connected)) throw new Error('尚未接入 Auto 审核')
      this.enabled = input.enabled
    } else if (action === 'add') this.store.add({ ...rule, sessionId, workspaceId })
    else if (action === 'remove') this.store.remove(id)
    else if (action !== 'list') throw new Error('未知操作')
    return { connected: this.connected, enabled: this.enabled, rules: this.store.list(), targets: this.owners() }
  }
}
Remote({ name: 'manage' })(RuleSettings.prototype.manage, {
  name: 'manage', private: false, static: false,
  addInitializer(init) { init.call(Object.create(RuleSettings.prototype)) },
})

export function registerRuleSettings(ctx, stateDir, fallbackDir = process.env.DSH_PROFILE_DIR) {
  const profileDir = ctx.get?.('profileContext')?.dir ?? fallbackDir
  if (!profileDir) return
  const registry = ctx.workspaceRegistry
  const owners = () => registry.list().flatMap(w => (w.sessionIds ?? []).map(sessionId => ({ sessionId, workspaceId: w.id, title: w.title ?? w.id })))
  const profile = createHash('sha256').update(path.resolve(profileDir)).digest('hex')
  let store
  try {
    store = openRules(path.join(stateDir, 'auto-rules', profile + '.json'), sid => {
      const matches = registry.list().filter(w => w.sessionIds?.includes(sid))
      return matches.length === 1 ? matches[0].id : undefined
    })
  } catch {
    console.warn('Ghost Hive: could not load allow rules, using original Auto Review')
  }

  return new RuleSettings(ctx, store, owners)
}
