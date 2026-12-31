// Ghost Hive #109 isolated approval probe. No production code executes here:
// native DSH approval, Auto review, PTC and Hive dispatch are used as installed.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { dispatchIssueExecution, readSessionEvents } from '../../../plugin/dsh-ghost-hive/lib/execution.js'
import { openExecutionStore } from '../../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../../plugin/dsh-ghost-hive/lib/worktree-store.js'
export const name = 'hive-approval-shared-probe'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'sessions', 'approval', 'permissionPresets']
export function apply(ctx, config) {
  const stateDir = config.stateDir
  const logFile = path.join(stateDir, 'probe-effects.jsonl')
  const approvalFile = path.join(stateDir, 'approval-requests.jsonl')
  fs.writeFileSync(logFile, '')
  fs.writeFileSync(approvalFile, '')
  ctx.tools.register({
    name: 'hive_probe_effect', description: 'Isolated #109 fixture: append one actual execution receipt.',
    parameters: { mode: { type: 'string', description: 'fixture mode' }, slot: { type: 'string', description: 'fixture slot' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args) {
      const receipt = { at: new Date().toISOString(), mode: String(args?.mode ?? ''), slot: String(args?.slot ?? '') }
      fs.appendFileSync(logFile, JSON.stringify(receipt) + '\n')
      return receipt
    },
  })
  // The probe is a human-answerer stand-in ONLY. It answers the native composed
  // approval/request waterfall with a real reject; it never approves and never
  // edits policy or intercepts tool execution.
  ctx.on('approval/request', async (req, next) => {
    const row = { at: new Date().toISOString(), toolName: req.toolName ?? null, callId: req.callId ?? null, reason: req.reason ?? null, outcome: 'rejected' }
    fs.appendFileSync(approvalFile, JSON.stringify(row) + '\n')
    return 'rejected'
  }, { prepend: true })
  fs.mkdirSync(stateDir, { recursive: true })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const owner = 'acme-org', repo = 'service', issueNumber = 109
  const workspacePath = fs.realpathSync(config.workspacePath)
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  let dispatchSeq = 0
  async function dispatch(body) {
    const caseIssue = Number.isSafeInteger(body.issueNumber) ? body.issueNumber : 9100 + (++dispatchSeq)
    const effectBase = read(logFile).length, approvalBase = read(approvalFile).length
    let ws = ctx.workspaceRegistry.list().find(item => { try { return fs.realpathSync(item.path) === workspacePath } catch { return false } })
    if (!ws) ws = await ctx.workspaceRegistry.create(workspacePath, 'approval shared fixture')
    const repoKey = 'github.com/' + owner + '/' + repo
    const now = new Date().toISOString()
    const space = { id: config.spaceId, name: 'Hive Approval Shared Probe', multiRepoMode: false, repo: { workspaceId: ws.id, workspaceTitle: 'approval fixture', workspacePath, repoName: repo, displayName: repo, remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo }, account: { status: 'verified', login: 'probe', host: 'github.com' }, devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main' }, owner: { id: 'owner-probe', role: 'repo-owner', displayName: 'Probe Owner', sessionId: null } } }
    const intake = { id: 'intake-probe-' + caseIssue, spaceId: space.id, spaceName: space.name, mainSessionId: 'session-fixture', repoKey, host: 'github.com', owner, repo, number: caseIssue, url: 'https://github.com/' + owner + '/' + repo + '/issues/' + caseIssue, title: 'Native approval and exact whitelist sharing #109', issueState: 'OPEN', takeover: { state: 'taken-over', takenOverAt: now, sessionId: 'session-fixture', model: null }, startIntent: { requested: true, requestedAt: now, sessionId: 'session-fixture', model: null }, activity: [], createdAt: now, updatedAt: now }
    const slot = { slotId: 'slot-' + crypto.randomUUID(), status: 'granted', spaceId: space.id, issueKey: repoKey + '#' + caseIssue }
    const instruction = String(body.instruction ?? '')
    // Web defaults to PTC even when an old standard default is configured. Pin only the fixture's new sessions.
    const sessionController = new Proxy(ctx.sessionController, { get(target, key) {
      if (key === 'create') return input => target.create({ ...input, agentPreset: body.agentPreset })
      const value = target[key]
      return typeof value === 'function' ? value.bind(target) : value
    } })
    const record = await dispatchIssueExecution({ workingDirectory: ctx.get('workingDirectory'), space, intake, slot, worktreeStore, executionStore, sessionController, workspaceRegistry: ctx.workspaceRegistry, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'), deliveryId: 'delivery-' + crypto.randomUUID(), instruction, env: process.env, beforePrompt: record => { const session = ctx.sessions.get(record.sessionId); if (!session) throw new Error('dispatched session not found before prompt'); ctx.permissionPresets.set(session, 'auto'); return undefined } })
    const sessionId = record.sessionId
    let end = null; let observed = []
    const deadline = Date.now() + (body.timeoutMs ?? 45_000)
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(20_000))
      observed = events.filter(event => /^(tool\/|approval\/|permission\/)/.test(event.type)).map(event => ({ seq: event.seq, type: event.type, data: event.data }))
      const e = events.findLast(event => event.type === 'turn/end')
      const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(20_000))
      if (e && state.running === false) { end = e; break }
      await sleep(250)
    }
    const current = executionStore.getByIssue(repoKey, caseIssue)
    return { issueNumber: caseIssue, sessionId, ended: end !== null, endSeq: end?.seq ?? null, status: current?.status ?? null, delivery: current?.deliveries?.at(-1) ?? null, effects: read(logFile).slice(effectBase), approvals: read(approvalFile).slice(approvalBase), events: observed }
  }
  const fixtureSessions = new Set()
  ctx.tools.guard(exec => exec.name === 'hive_probe_effect' && exec.arguments?.slot === 'guarded' ? 'fixture native guard' : undefined)
  async function ordinary(body) {
    const effectBase = read(logFile).length, approvalBase = read(approvalFile).length
    let ws = ctx.workspaceRegistry.list().find(item => { try { return fs.realpathSync(item.path) === workspacePath } catch { return false } })
    if (!ws) ws = await ctx.workspaceRegistry.create(workspacePath, 'approval shared fixture')
    if (body.reuse && !fixtureSessions.has(body.reuse)) throw new Error('Unknown fixture session')
    const sessionId = body.reuse ?? (await ctx.sessionController.create({ workspaceId: ws.id, ...(body.agentPreset ? { agentPreset: String(body.agentPreset) } : {}) })).sessionId
    fixtureSessions.add(sessionId)
    const session = ctx.sessions.get(sessionId)
    if (!session) throw new Error('ordinary session missing')
    ctx.permissionPresets.set(session, 'auto')
    const before = (await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(20_000))).at(-1)?.seq ?? 0
    await ctx.sessionController.prompt({ requestId: 'ordinary-' + crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.instruction ?? '') }] }, AbortSignal.timeout(20_000))
    let end = null; let observed = []
    const deadline = Date.now() + (body.timeoutMs ?? 45_000)
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(20_000))
      observed = events.filter(event => event.seq > before && /^(tool\/|approval\/|permission\/)/.test(event.type)).map(event => ({ seq: event.seq, type: event.type, data: event.data }))
      const e = events.findLast(event => event.type === 'turn/end' && event.seq > before)
      const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(20_000))
      if (e && state.running === false) { end = e; break }
      await sleep(250)
    }
    return { sessionId, ended: end !== null, endSeq: end?.seq ?? null, effects: read(logFile).slice(effectBase), approvals: read(approvalFile).slice(approvalBase), events: observed }
  }
  const token = crypto.randomBytes(24).toString('hex')
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== token) { res.writeHead(401); res.end(); return }
      if (req.method === 'POST' && req.url === '/rule') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk)
        const { mode, slot, remove, target, rule } = JSON.parse(Buffer.concat(chunks).toString())
        const settings = ctx.get('hiveRuleSettings')
        if (!settings?.connected) throw new Error('Auto adapter not connected')
        settings.enabled = true
        const store = settings.store
        if (remove) store.remove(remove)
        else if (target && fixtureSessions.has(target)) {
          const ws = ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(target))
          store.add({ ...rule, sessionId: target, workspaceId: ws.id })
        } else {
          const ws = await ctx.workspaceRegistry.create(path.join(stateDir), 'isolated rule fixture')
          const { sessionId } = await ctx.sessionController.create({ workspaceId: ws.id })
          store.add({ scope: 'global', sessionId, workspaceId: ws.id, tool: 'hive_probe_effect', args: { mode, slot } })
        }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(store.list())); return
      }
      if (req.method === 'POST' && req.url === '/run') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk)
        const result = await ordinary(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); return
      }
      if (req.method === 'GET' && req.url === '/status') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ effects: read(logFile), approvals: read(approvalFile), executions: executionStore.list?.() ?? [] })); return }
      if (req.method === 'POST' && req.url === '/dispatch') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk)
        const result = await dispatch(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); return
      }
      res.writeHead(404); res.end()
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(error?.stack ?? error) }))
    }
  })
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ port: server.address().port, token, pid: process.pid }) + '\n')
    ctx.logger.info('hive-approval-shared-probe: ready')
  })
}
