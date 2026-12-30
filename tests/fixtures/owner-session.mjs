import { createOwnerAsyncService, OWNER_TASK_RESULT_PREFIX } from '../../plugin/dsh-ghost-hive/lib/owner-async.js'

// Simulate native turns, including the agent tool call, without replacing the production runner.
export function sessionService({ ctx = {}, onTurn, ...options }) {
  const [space] = options.store.listSpaces()
  const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
  const repos = space.multiRepoMode ? [primary, ...space.businessRepos] : [primary]
  const workspaces = repos.filter(Boolean).map(r => ({
    id: r.workspaceId, path: r.workspacePath, sessionIds: [r.owner?.sessionId, r === primary && space.managerSessionId].filter(Boolean),
    attachSession(id) { this.sessionIds.push(id) },
  }))
  const workspaceRegistry = { list: () => workspaces, get: id => workspaces.find(w => w.id === id) }
  const sessions = new Map(), logs = new Map()
  const sessionController = {
    async create({ workspaceId }) {
      const sessionId = `worker-${sessions.size}`
      sessions.set(sessionId, { id: sessionId, workspaceId, cwd: workspaceRegistry.get(workspaceId).path })
      return { sessionId }
    },
    async prompt({ requestId, sessionId, content }) {
      if (!sessions.has(sessionId)) {
        await ctx.agents?.get(sessionId)?.inject?.({ content })
        return { accepted: true }
      }
      const events = [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { source: { rpcId: requestId }, content } },
      ]
      logs.set(sessionId, events)
      const taskId = content[0].text.match(/taskId=([^ ]+)/)[1]
      if (onTurn) await onTurn({ sessionId, taskId })
      else await service.executeMaintenance({ taskId }, { agent: { session: sessions.get(sessionId) } })
      events.push(
        { seq: 3, type: 'assistant/message', data: { content: [{ type: 'text', text: OWNER_TASK_RESULT_PREFIX + '{"status":"succeeded"}' }] } },
        { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      )
      return { accepted: true }
    },
    async readEvents({ sessionId }) {
      if (!logs.has(sessionId) && ctx.sessionController) return ctx.sessionController.readEvents({ sessionId })
      return { events: logs.get(sessionId) ?? [] }
    },
  }
  const permissionPresets = { set(live, preset) { live.preset = preset }, current: live => live.preset }
  const service = createOwnerAsyncService({ ...options, ctx: { ...ctx, workspaceRegistry, sessions, sessionController, permissionPresets } })
  return service
}
