import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export const name = 'hive-277-participants-fixture'
export const inject = ['workspaceRegistry', 'sessionController', 'agents', 'commands', 'sessions']

function isSubagentHeader(header) {
  if (!header || typeof header !== 'object') return false
  return Boolean(header.parentSessionId || header.subagent || header.kind === 'subagent' || header.origin?.type === 'subagent')
}

function readJsonIfExists(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export async function apply(ctx, { root, workspace, controlPath, token }) {
  const { getHostEntry } = await import(pathToFileURL(root + '/plugin/dsh-ghost-hive/lib/host-registry.js'))
  const { parseIssuePlan } = await import(pathToFileURL(root + '/plugin/dsh-ghost-hive/lib/work-record/plan.js'))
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
      if (req.url === '/create-workspace-session') {
        const registry = ctx.workspaceRegistry
        const row = registry.list().find(item => item.path === workspace || item.record?.path === workspace)
          ?? await registry.create(workspace)
        const { sessionId } = await ctx.sessionController.create({ workspaceId: row.id })
        result = { sessionId, workspaceId: row.id }
      } else if (req.url === '/setup') {
        const space = entry.store.createSpace({ name: '277 Participants fixture', multiRepoMode: false })
        entry.store.bindWorkspace({
          spaceId: space.id,
          workspace: { id: args.workspaceId, path: workspace, title: 'fixture' },
          repoFacts: {
            gitRoot: workspace,
            repoName: 'repo',
            remote: { host: 'github.com', owner: 'acme', repo: 'repo', url: 'https://github.com/acme/repo.git' },
            devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' },
            account: { login: 'fixture', status: 'verified' },
          },
        })
        entry.store.setManagerSession({ spaceId: space.id, sessionId: args.sessionId })
        result = { spaceId: space.id }
      } else if (req.url === '/allow-start') {
        const agent = ctx.agents.get(args.sessionId)
        const out = await ctx.commands.execute(agent, '/hive-start-auth set global full', [], new AbortController().signal)
        result = { kind: out?.result?.kind ?? null }
      } else if (req.url === '/state') {
        const partFile = path.join(entry.stateDir, 'participations.json')
        const workRecFile = path.join(entry.stateDir, 'work-records.json')
        const participationsRaw = readJsonIfExists(partFile, {})
        const participations = Array.isArray(participationsRaw?.issues)
          ? participationsRaw.issues
          : Object.values(participationsRaw?.issues ?? {})
        const workRecordsRaw = readJsonIfExists(workRecFile, {})
        const capSettings = entry.capacityService?.settings?.() ?? null
        result = {
          intakes: entry.intakeStore.listTakeovers(),
          executions: entry.executionStore.list(),
          participations,
          workRecords: Array.isArray(workRecordsRaw?.records) ? workRecordsRaw.records : Object.values(workRecordsRaw?.records ?? {}),
          worktrees: entry.worktreeStore?.list?.() ?? [],
          capacity: capSettings,
          preview: entry.capacityBackfill?.preview?.() ?? null,
        }
      } else if (req.url === '/sessions') {
        const workspaces = ctx.workspaceRegistry.list()
        const sessionIds = new Set()
        for (const ws of workspaces) {
          for (const sid of ws.sessionIds ?? []) sessionIds.add(sid)
        }
        for (const rec of entry.executionStore.list()) {
          if (rec?.sessionId) sessionIds.add(rec.sessionId)
        }
        const rows = []
        for (const sid of sessionIds) {
          const live = ctx.sessions.get(sid)
          const events = live?.snapshotEvents?.() ?? []
          const ws = workspaces.find(w => Array.isArray(w.sessionIds) && w.sessionIds.includes(sid)) ?? null
          const dispatchMessages = events.filter(ev =>
            ev?.type === 'user/message' && (ev.data?.content ?? []).some(p => typeof p?.text === 'string' && p.text.includes('[HIVE-DISPATCH issue=')))
          const participationMessages = events.filter(ev =>
            ev?.type === 'user/message' && (ev.data?.content ?? []).some(p => typeof p?.text === 'string' && p.text.includes('[ghost-hive-participation]')))
          const timelineOwnership = events.filter(ev => ev?.type === 'timeline/installation').map(ev => ev.data ?? {})
          rows.push({
            sessionId: sid,
            workspaceId: ws?.id ?? null,
            cwd: live?.header?.cwd ?? null,
            archived: live?.archived === true,
            closed: live?.closed === true,
            isSubagent: isSubagentHeader(live?.header),
            eventCount: events.length,
            dispatchMessages: dispatchMessages.map(ev => ({ seq: ev.seq ?? null, rpcId: ev.data?.source?.rpcId ?? null })),
            participationMessages: participationMessages.map(ev => ({ seq: ev.seq ?? null, rpcId: ev.data?.source?.rpcId ?? null })),
            timelineOwnership,
          })
        }
        result = { sessions: rows }
      } else if (req.url === '/board') {
        result = { board: typeof entry.hiveRemote?.board === 'function' ? entry.hiveRemote.board() : null }
      } else if (req.url === '/lifecycle') {
        result = {
          lifecycle: typeof entry.lifecycle?.snapshot === 'function' ? entry.lifecycle.snapshot() : null,
          canAct: typeof entry.lifecycle?.canAct === 'function' ? entry.lifecycle.canAct() : null,
        }
      } else if (req.url === '/turn-counts') {
        const sid = args.sessionId
        const events = ctx.sessions.get(sid)?.snapshotEvents?.() ?? []
        const userMessages = events.filter(ev => ev?.type === 'user/message')
        const textsOf = ev => (ev.data?.content ?? []).map(p => typeof p?.text === 'string' ? p.text : '').join('')
        const systemKinds = new Set(['runtime-context', 'skill-catalog', 'time-context'])
        const classify = ev => {
          const t = textsOf(ev)
          const srcKind = ev.data?.source?.kind ?? ''
          const rpcId = ev.data?.source?.rpcId ?? ''
          if (systemKinds.has(srcKind)) return 'dsh-system-context'
          if (typeof rpcId === 'string' && rpcId.startsWith('h277-user-turn-')) return 'user-prompt'
          if (t.includes('[HIVE-DISPATCH issue=')) return 'hive-dispatch'
          if (t.includes('[ghost-hive-participation]')) return 'hive-participation'
          if (typeof rpcId === 'string' && rpcId.startsWith('hive-')) return 'hive-notification'
          return 'other'
        }
        const buckets = { 'user-prompt': 0, 'hive-dispatch': 0, 'hive-participation': 0, 'hive-notification': 0, 'dsh-system-context': 0, other: 0 }
        const details = userMessages.map(ev => {
          const kind = classify(ev)
          buckets[kind] = (buckets[kind] ?? 0) + 1
          return {
            seq: ev.seq ?? null,
            kind,
            sourceKind: ev.data?.source?.kind ?? null,
            rpcId: ev.data?.source?.rpcId ?? null,
            firstLine: textsOf(ev).split('\n')[0].slice(0, 140),
          }
        })
        result = {
          sessionId: sid,
          totalUserMessages: userMessages.length,
          humanUserMessages: buckets['user-prompt'],
          dispatchMessages: buckets['hive-dispatch'],
          participationMessages: buckets['hive-participation'],
          hiveNotifications: buckets['hive-notification'],
          dshSystemContexts: buckets['dsh-system-context'],
          otherUserMessages: buckets.other,
          details,
        }
      } else if (req.url === '/native-delivery-count') {
        const events = ctx.sessions.get(args.sessionId)?.snapshotEvents() ?? []
        const byRpc = args.deliveryId
          ? events.filter(ev => ev?.type === 'user/message' && ev.data?.source?.rpcId === args.deliveryId).length
          : 0
        const byText = args.textContains
          ? events.filter(ev => ev?.type === 'user/message' && (ev.data?.content ?? []).some(p => typeof p?.text === 'string' && p.text.includes(args.textContains))).length
          : 0
        result = { count: args.deliveryId ? byRpc : byText, byRpc, byText }
      } else if (req.url === '/parse-plan') {
        result = { parsed: parseIssuePlan(String(args.body ?? ''), args.targetKey ?? 'github.com/acme/repo#12') }
      } else {
        throw new Error('Unknown fixture route: ' + req.url)
      }
      res.end(JSON.stringify({ ok: true, ...result }))
    } catch (error) {
      res.writeHead(500).end(JSON.stringify({ ok: false, error: error.message }))
    }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  fs.writeFileSync(controlPath, JSON.stringify({ port: server.address().port, token }), { mode: 0o600 })
  ctx.effect(() => () => server.close())
}
