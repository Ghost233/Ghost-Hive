import fs from 'node:fs'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export const name = 'hive-cutover-fixture'
export const inject = ['workspaceRegistry', 'sessionController', 'agents', 'commands', 'sessions']

export async function apply(ctx, { root, workspace, controlPath, token }) {
  const { getHostEntry } = await import(pathToFileURL(root + '/plugin/dsh-ghost-hive/lib/host-registry.js'))
  const server = http.createServer(async (req, res) => {
    if (req.headers['x-probe-token'] !== token) { res.writeHead(401).end(); return }
    res.setHeader('content-type', 'application/json')
    try {
      const entry = getHostEntry('dsh-ghost-hive')
      if (!entry) throw new Error('Formal Hive plugin was not mounted')
      let body = ''
      for await (const chunk of req) body += chunk
      const args = body ? JSON.parse(body) : {}
      let result
      if (req.url === '/historical-session') {
        const registry = ctx.workspaceRegistry
        const row = registry.list().find(item => item.path === workspace || item.record?.path === workspace)
          ?? await registry.create(workspace)
        const { sessionId } = await ctx.sessionController.create({ workspaceId: row.id })
        result = { sessionId, workspaceId: row.id }
      } else if (req.url === '/setup') {
        const space = entry.store.createSpace({ name: 'Cutover fixture', multiRepoMode: false })
        entry.store.bindWorkspace({ spaceId: space.id, workspace: { id: args.workspaceId, path: workspace, title: 'fixture' }, repoFacts: {
          gitRoot: workspace, repoName: 'repo', remote: { host: 'github.com', owner: 'acme', repo: 'repo', url: 'https://github.com/acme/repo.git' },
          devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' }, account: { login: 'fixture', status: 'verified' },
        } })
        entry.store.setManagerSession({ spaceId: space.id, sessionId: args.sessionId })
        result = { spaceId: space.id }
      } else if (req.url === '/state') {
        result = { intakes: entry.intakeStore.listTakeovers(), executions: entry.executionStore.list(), preview: entry.capacityBackfill.preview() }
      } else if (req.url === '/allow-start') {
        const agent = ctx.agents.get(args.sessionId)
        const out = await ctx.commands.execute(agent, '/hive-start-auth set global full', [], new AbortController().signal)
        result = { kind: out?.result?.kind ?? null }
      } else if (req.url === '/native-delivery-count') {
        const events = ctx.sessions.get(args.sessionId)?.snapshotEvents() ?? []
        result = { count: events.filter(event => event.type === 'user/message' && event.data?.source?.rpcId === args.deliveryId).length }
      } else throw new Error('Unknown fixture route')
      res.end(JSON.stringify({ ok: true, ...result }))
    } catch (error) { res.writeHead(500).end(JSON.stringify({ ok: false, error: error.message })) }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  fs.writeFileSync(controlPath, JSON.stringify({ port: server.address().port, token }), { mode: 0o600 })
  ctx.effect(() => () => server.close())
}
