import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export const name = 'hive-277-combined-fixture'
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

export async function apply(ctx, { root, workspace, workspaceB, controlPath, token }) {
  const { getHostEntry } = await import(pathToFileURL(root + '/plugin/dsh-ghost-hive/lib/host-registry.js'))
  const { parseIssuePlan, prepareIssuePlan } = await import(pathToFileURL(root + '/plugin/dsh-ghost-hive/lib/work-record/plan.js'))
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
        const targetPath = args.workspace === 'b' && workspaceB ? workspaceB : workspace
        const registry = ctx.workspaceRegistry
        const row = registry.list().find(item => item.path === targetPath || item.record?.path === targetPath)
          ?? await registry.create(targetPath)
        const { sessionId } = await ctx.sessionController.create({ workspaceId: row.id })
        result = { sessionId, workspaceId: row.id }
      } else if (req.url === '/setup') {
        const space = entry.store.createSpace({ name: '277 Combined Space A', multiRepoMode: false })
        entry.store.bindWorkspace({
          spaceId: space.id,
          workspace: { id: args.workspaceId, path: workspace, title: 'fixture-a' },
          repoFacts: {
            gitRoot: workspace,
            repoName: 'repo',
            remote: { host: 'github.com', owner: 'acme', repo: 'repo', url: 'https://github.com/acme/repo.git' },
            devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' },
            account: { login: 'fixture', status: 'verified' },
          },
        })
        entry.store.setManagerSession({ spaceId: space.id, sessionId: args.sessionId })
        let spaceBId = null
        if (args.spaceBSessionId && args.spaceBWorkspaceId && workspaceB) {
          const spaceB = entry.store.createSpace({ name: '277 Combined Space B', multiRepoMode: false })
          entry.store.bindWorkspace({
            spaceId: spaceB.id,
            workspace: { id: args.spaceBWorkspaceId, path: workspaceB, title: 'fixture-b' },
            repoFacts: {
              gitRoot: workspaceB,
              repoName: 'repo-b',
              remote: { host: 'github.com', owner: 'acme', repo: 'repo-b', url: 'https://github.com/acme/repo-b.git' },
              devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' },
              account: { login: 'fixture', status: 'verified' },
            },
          })
          entry.store.setManagerSession({ spaceId: spaceB.id, sessionId: args.spaceBSessionId })
          spaceBId = spaceB.id
        }
        result = { spaceId: space.id, spaceBId }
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
          exclusiveResources: entry.exclusiveResourceStore?.listActive?.() ?? [],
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
          if (typeof rpcId === 'string' && rpcId.startsWith('h277c-user-turn-')) return 'user-prompt'
          if (typeof rpcId === 'string' && rpcId.startsWith('h277r-script-')) return 'script-review-trigger'
          if (t.includes('[HIVE-DISPATCH issue=')) return 'hive-dispatch'
          if (t.includes('[ghost-hive-participation]')) return 'hive-participation'
          if (t.includes('[HIVE-ADJUDICATION]')) return 'hive-adjudication-briefing'
          if (t.includes('[HIVE-REVIEW-FIX ')) return 'hive-review-fix'
          if (t.includes('[HIVE-REVIEW]')) return 'hive-review-briefing'
          if (typeof rpcId === 'string' && rpcId.startsWith('hive-')) return 'hive-notification'
          return 'other'
        }
        const buckets = { 'user-prompt': 0, 'script-review-trigger': 0, 'hive-dispatch': 0, 'hive-participation': 0, 'hive-review-briefing': 0, 'hive-review-fix': 0, 'hive-adjudication-briefing': 0, 'hive-notification': 0, 'dsh-system-context': 0, other: 0 }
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
          scriptReviewTriggers: buckets['script-review-trigger'],
          dispatchMessages: buckets['hive-dispatch'],
          participationMessages: buckets['hive-participation'],
          hiveReviewBriefings: buckets['hive-review-briefing'],
          hiveReviewFixes: buckets['hive-review-fix'],
          hiveAdjudicationBriefings: buckets['hive-adjudication-briefing'],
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
      } else if (req.url === '/render-plan') {
        // Pure formatting helper for simulating an external GitHub collaborator editing the plan comment.
        const ref = { host: 'github.com', owner: 'acme', repo: 'repo', number: args.number ?? 12, key: args.targetKey ?? 'github.com/acme/repo#12' }
        const prepared = prepareIssuePlan(ref, args.plan)
        result = { markdown: prepared.markdown, digest: prepared.digest }
      } else if (req.url === '/review-state') {
        result = {
          reviews: entry.reviewStore?.list?.() ?? [],
          adjudications: entry.adjudicationStore?.list?.() ?? [],
          pool: readJsonIfExists(path.join(entry.stateDir, 'review-pool.json'), null),
        }
      } else if (req.url === '/session-bash-results') {
        const events = ctx.sessions.get(args.sessionId)?.snapshotEvents?.() ?? []
        const results = events.filter(ev => ev?.type === 'tool/result').slice(-10).map(ev => ({
          seq: ev.seq ?? null,
          name: ev.data?.name ?? null,
          isError: Boolean(ev.data?.isError),
          preview: JSON.stringify(ev.data?.content ?? ev.data?.error ?? ev.data?.value ?? null).slice(0, 400),
        }))
        result = { results }
      } else if (req.url === '/review-prompt') {
        const accepted = await ctx.sessionController.prompt({
          requestId: String(args.requestId ?? ('h277r-script-' + Date.now())),
          sessionId: args.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: String(args.text ?? '') }],
        }, AbortSignal.timeout(args.timeoutMs ?? 60000))
        result = { accepted: accepted?.accepted ?? null }
      } else if (req.url === '/lineage-fork') {
        const parent = ctx.get?.('agents')?.get(args.parentSessionId) ?? ctx.agents?.get(args.parentSessionId)
        const service = ctx.get?.('subagents') ?? ctx.subagents
        if (!parent || typeof service?.startActivation !== 'function') {
          result = { childId: null, reason: 'native fork provider unavailable' }
        } else {
          const activation = await service.startActivation({
            provider: 'fork',
            label: 'g8-lineage-negative',
            prompt: [{ type: 'text', text: '[HIVE-277-LINEAGE-FORK-NEGATIVE]' }],
            parent,
            signal: AbortSignal.timeout(60000),
            delivery: 'caller',
          })
          await activation.result.catch(() => {})
          result = { childId: activation.childId ?? null }
        }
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
