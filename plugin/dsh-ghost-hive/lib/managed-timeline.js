import { scopeOf } from '@deepseek-ai/dsh-scope'

const timelineTools = ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply']

export function installManagedTimelineIsolation(ctx, isManaged) {
  const isolated = new Map()

  function detach(agent) {
    const dispose = isolated.get(agent)
    isolated.delete(agent)
    dispose?.()
  }

  function sync(agent) {
    if (!agent?.session?.id) return
    if (!isManaged(agent.session.id)) {
      detach(agent)
      return
    }
    if (isolated.has(agent)) return
    const scope = scopeOf(agent.ctx)
    if (scope === undefined || !agent.ctx.systemPrompt) return

    const prompt = agent.ctx.systemPrompt
    const planning = prompt.section({ name: 'timeline:planning', order: 120, text: '', interpolate: false })
    const state = prompt.context({ name: 'timeline:state', order: 120, required: true, text: '', interpolate: false })
    const maintenance = prompt.context({ name: 'timeline:maintenance', order: 121, required: true, text: '', interpolate: false })
    const guard = agent.ctx.tools.guard(exec => exec.agent === agent && timelineTools.includes(exec.name)
      ? { reason: '托管会话使用工单执行计划。', info: { name: 'HiveIsolationError', code: 'TIMELINE_DISABLED_FOR_MANAGED' } }
      : undefined)

    // DSH Timeline 0.4.0-rc.1 and rc.2 have no public scoped opt-out for timed reports.
    // Claim only this agent's scope. Keep this internal contract in one place.
    const claim = agent.ctx.on('timeline/installation', installations => { installations.push({ scope }) })
    // Adding/removing the restriction refreshes Timeline's own todo_write mask.
    const restrict = agent.ctx.tools.restrict({ deny: timelineTools })
    isolated.set(agent, () => {
      claim()
      guard()
      maintenance()
      state()
      planning()
      restrict()
    })
  }

  function refresh() {
    for (const agent of ctx.agents?.list?.() ?? []) sync(agent)
  }

  ctx.on('agent/created', ({ agent }) => sync(agent), { global: true })
  ctx.on('agent/disposed', ({ agent }) => detach(agent), { global: true })
  // Claiming input precedes the tool snapshot and prompt assembly of its step.
  ctx.on('agent/inbox/claimed', ({ agent }) => sync(agent), { global: true })
  ctx.on('tools/result', exec => {
    if (exec.name.startsWith('hive_')) refresh()
  }, { global: true })
  ctx.effect?.(() => () => {
    for (const agent of isolated.keys()) detach(agent)
  }, 'dsh-ghost-hive.managed-timeline')
  refresh()
}
