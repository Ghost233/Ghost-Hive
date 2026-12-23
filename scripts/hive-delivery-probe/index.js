// Loopback control bridge for the single-repository development acceptance.
// Creates native sessions, sends fixture user turns and reads persisted results.
import fs from 'node:fs'
import { workspaceDirectory } from '../../plugin/dsh-ghost-hive/lib/workspace.js'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../../plugin/dsh-ghost-hive/lib/release-store.js'
import { openFinalMergeStore } from '../../plugin/dsh-ghost-hive/lib/final-merge-store.js'

export const name = 'hive-delivery-probe'
export const inject = ['sessionController', 'workspaceRegistry']

const MAX_BODY_BYTES = 128 * 1024
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => { size += chunk.length; if (size > MAX_BODY_BYTES) { reject(new Error('request body too large')); req.destroy(); return } chunks.push(chunk) })
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8').trim(); if (raw === '') { resolve({}); return } try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error('invalid JSON: ' + error.message)) } })
    req.on('error', reject)
  })
}
function compact(value, limit = 300) { const text = String(value ?? ''); return text.length > limit ? text.slice(0, limit) + '…(+' + (text.length - limit) + ')' : text }

export function apply(ctx, config) {
  for (const key of ['stateDir', 'workspacePath']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error(`hive-delivery-probe: config.${key} is required`)
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)

  // Reopen the production ledgers so this bridge only observes their current contents.
  function snapshot() {
    return {
      spaces: openHiveStore(path.join(stateDir, 'spaces.json')).listSpaces(),
      intakes: openIntakeStore(path.join(stateDir, 'intakes.json')).listTakeovers().map(intakeSummary),
      executions: openExecutionStore(path.join(stateDir, 'executions.json')).list(),
      reviews: openReviewStore(path.join(stateDir, 'reviews.json')).list(),
      releases: openReleaseStore(path.join(stateDir, 'release-prs.json')).list(),
      merges: openFinalMergeStore(path.join(stateDir, 'final-merges.json')).list(),
    }
  }

  async function waitTurnEnd(sessionId, afterSeq, timeoutMs = 240_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
      const end = events.findLast(event => event.type === 'turn/end' && event.seq > afterSeq)
      const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(20_000))
      if (end && state.running === false) return { endSeq: end.seq, events }
      await sleep(300)
    }
    throw new Error('timeout waiting for turn end in ' + sessionId)
  }

  async function lastSeq(sessionId) {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    return events.at(-1)?.seq ?? 0
  }

  function intakeSummary(item) {
    return { id: item.id, number: item.number, mainSessionId: item.mainSessionId, repoKey: item.repoKey, issueState: item.issueState ?? null, researchDeliveries: (item.researchDeliveries ?? []).map(delivery => ({ id: delivery.id, digest: delivery.digest, remote: delivery.remote })) }
  }

  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : crypto.randomBytes(24).toString('hex')
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const rows = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, origin: item.origin ?? null, cwd: item.cwd ?? null }))
        const workspaces = ctx.workspaceRegistry.list().map(item => ({
          id: item.id, path: workspaceDirectory(ctx.workspaceRegistry, item), sessionIds: item.sessionIds ?? [],
          directoryCount: item.defaultEnvironmentId === undefined ? 1 : ctx.workspaceRegistry.environments.get(item.defaultEnvironmentId).resources.length,
        }))
        sendJson(res, 200, { ok: true, sessions: rows, workspaces, ...snapshot() })
        return
      }
      if (req.method === 'POST' && url.pathname === '/arm') {
        // 登记绑定工作区并创建真实原生主会话（真实 workspace/session 服务）；空间由原生工具在回合中创建绑定。
        const ws = await ctx.workspaceRegistry.create(workspacePath, 'delivery probe checkout')
        if (ws.defaultEnvironmentId !== undefined) {
          const extra = fs.mkdtempSync(path.join(stateDir, 'extra-root-'))
          await ctx.workspaceRegistry.environments.setResources(ws.defaultEnvironmentId, [
            { kind: 'dir', path: workspacePath }, { kind: 'dir', path: extra },
          ])
        }
        const session = await ctx.sessionController.create({ workspaceId: ws.id })
        sendJson(res, 200, { ok: true, mainSessionId: session.sessionId, workspaceId: ws.id })
        return
      }
      if (req.method === 'POST' && url.pathname === '/reviewer') {
        const workspace = ctx.workspaceRegistry.list().find(item => workspaceDirectory(ctx.workspaceRegistry, item) === workspacePath)
        if (!workspace) throw new Error('review workspace is not registered')
        const reviewer = await ctx.sessionController.create({ workspaceId: workspace.id })
        sendJson(res, 200, { sessionId: reviewer.sessionId })
        return
      }
      if (req.method === 'POST' && url.pathname === '/capacity-pause') {
        const { paused } = await readJsonBody(req)
        if (typeof paused !== 'boolean') throw new Error('capacity pause requires a boolean')
        const remote = ctx.get('hiveRemote')
        sendJson(res, 200, await remote.setCapacityPaused(paused, AbortSignal.timeout(60000)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/turn') {
        const body = await readJsonBody(req)
        const sessionId = body.sessionId
        const before = await lastSeq(sessionId)
        await ctx.sessionController.prompt({ requestId: 'delivery-turn-' + crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(30_000))
        const turn = await waitTurnEnd(sessionId, before)
        const userEvent = turn.events.find(event => event.type === 'user/message' && event.seq > before && event.data?.role === 'user' && event.data?.source?.kind === 'user')
        const toolEvents = turn.events.filter(event => event.seq > before && (event.type === 'tool/call' || event.type === 'tool/result'))
        sendJson(res, 200, { ok: true, endSeq: turn.endSeq, userEvent: userEvent ? { seq: userEvent.seq, time: userEvent.time ?? null } : null, toolEvents, ...snapshot() })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-delivery-probe: ' + (error?.stack ?? error))
      sendJson(res, 500, { error: compact(error?.stack ?? error, 1200) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    ctx.logger.info('hive-delivery-probe: control server listening on 127.0.0.1:' + address.port)
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(stateDir, 'delivery-probe-control.json'), JSON.stringify({ port: address.port, token: controlToken }) + '\n')
  })
}
