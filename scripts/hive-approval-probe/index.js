// Ghost Hive T37 approval probe Host plugin (DSH 0.3.0-rc.4).
//
// Owns only a loopback control server and one fixture tool. Sessions, workspaces,
// native user turns, tool calls and persistence are real native DSH services; the
// approval itself is read from the REAL coordinator agent's native event stream by
// approveFinalMergeFromNative. No remote write exists here beyond the synthetic gh
// fixture the launcher prepares.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../../plugin/dsh-ghost-hive/lib/release-store.js'
import { openFinalMergeStore } from '../../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { approveFinalMergeFromNative } from '../../plugin/dsh-ghost-hive/lib/final-merge.js'
import { createGhIntegrationMergeAdapter } from '../../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'

export const name = 'hive-approval-probe'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'sessions']

const execFileAsync = promisify(execFile)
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

/** Route fixture fetches into the throwaway bare remote (identity-facing origin URL stays https). */
function localFetchExec(localRemote, env) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env })
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const refspec = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, refspec], { ...options, env })
    const branch = refspec.startsWith('refs/heads/') ? refspec.slice('refs/heads/'.length).split(':')[0] : refspec
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head], { env })
    return result
  }
}

export function apply(ctx, config) {
  for (const key of ['stateDir', 'workspacePath', 'spaceId', 'ghPath', 'bareRemote', 'remoteUrl']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error('hive-approval-probe: config.' + key + ' is required')
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const issueNumber = Number.isSafeInteger(config.issueNumber) ? config.issueNumber : 38
  const issueTitle = typeof config.issueTitle === 'string' ? config.issueTitle : 'T37 deliver approved final candidate'
  const remoteUrl = config.remoteUrl
  const notes = []
  const note = entry => { notes.push({ at: new Date().toISOString(), ...entry }); if (notes.length > 200) notes.shift() }
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const releaseStore = openReleaseStore(path.join(stateDir, 'releases.json'))
  const finalMergeStore = openFinalMergeStore(path.join(stateDir, 'final-merges.json'))
  const sceneExec = localFetchExec(config.bareRemote, process.env)

  /** The bound space, resolved against the REAL Host workspace registry by path. */
  function resolveSpace() {
    const dirOf = item => item.defaultEnvironmentId === undefined ? item.path : ctx.workspaceRegistry.environments.mainDirectory(item.defaultEnvironmentId)
    const ws = ctx.workspaceRegistry.list().find(item => { try { return fs.realpathSync(dirOf(item)) === fs.realpathSync(workspacePath) } catch { return false } })
    if (!ws) throw new Error('hive-approval-probe: workspace not registered for ' + workspacePath)
    return {
      id: config.spaceId,
      name: 'Hive Approval Probe Space',
      multiRepoMode: false,
      repo: {
        workspaceId: ws.id,
        workspaceTitle: 'approval probe checkout',
        workspacePath,
        repoName: repo,
        displayName: repo,
        remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main', remote: null },
        owner: { id: 'owner-probe', role: 'repo-owner', displayName: 'Probe Owner', sessionId: null },
      },
    }
  }

  function mergeAdapter() {
    return createGhIntegrationMergeAdapter({ exec: execFileAsync, env: process.env, ghPath: config.ghPath, pushUrl: config.bareRemote, ghTimeoutMs: 30_000 })
  }

  ctx.tools.register(defineTool({
    name: 'hive_probe_approve',
    description: 'Test probe: attempt the T37 native approval from the REAL current coordinator agent/session events. The user text of the current native turn is the only possible approval source.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { registered: { type: 'boolean' }, code: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, exec) {
      const space = resolveSpace()
      let outcome
      try {
        const result = await approveFinalMergeFromNative({
          agent: exec.agent,
          listSpaces: () => [space],
          workspaceRegistry: ctx.workspaceRegistry,
          intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore,
          mergeAdapter: mergeAdapter(),
          evidenceGate: null,
          exec: sceneExec,
        })
        outcome = { registered: true, reused: result.reused === true, superseded: result.superseded === true, recordId: result.record.id, approval: result.record.approval }
      } catch (error) {
        outcome = { registered: false, code: error?.code ?? 'UNKNOWN', message: compact(error?.message ?? error, 800) }
      }
      note({ kind: 'approve-attempt', sessionId: exec?.agent?.session?.id ?? null, outcome: { registered: outcome.registered, code: outcome.code ?? null, recordId: outcome.recordId ?? null } })
      return outcome
    },
  }))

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

  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : crypto.randomBytes(24).toString('hex')
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const rows = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, origin: item.origin ?? null, cwd: item.cwd ?? null }))
        const workspaces = ctx.workspaceRegistry.list().map(item => ({ id: item.id, path: item.defaultEnvironmentId === undefined ? item.path : ctx.workspaceRegistry.environments.mainDirectory(item.defaultEnvironmentId), sessionIds: item.sessionIds ?? [] }))
        sendJson(res, 200, { ok: true, sessions: rows, workspaces, merges: finalMergeStore.list(), notes: [...notes] })
        return
      }
      if (req.method === 'POST' && url.pathname === '/arm') {
        // 登记绑定工作区并在其中创建真实原生主会话（真实 workspace/session 服务）。
        const ws = await ctx.workspaceRegistry.create(workspacePath, 'approval probe checkout')
        const session = await ctx.sessionController.create({ workspaceId: ws.id })
        const space = resolveSpace()
        const issue = { url: 'https://github.com/' + owner + '/' + repo + '/issues/' + issueNumber, title: issueTitle, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: null }
        intakeStore.takeOver({ space, ref: { repoKey: 'github.com/' + owner + '/' + repo, host: 'github.com', owner, repo, number: issueNumber }, issue, sessionId: session.sessionId, startRequested: true, claimMainSession: true })
        sendJson(res, 200, { ok: true, mainSessionId: session.sessionId, workspaceId: ws.id })
        return
      }
      if (req.method === 'POST' && url.pathname === '/approve') {
        const body = await readJsonBody(req)
        const sessionId = body.sessionId
        const before = await lastSeq(sessionId)
        await ctx.sessionController.prompt({ requestId: 'approval-turn-' + crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(30_000))
        const turn = await waitTurnEnd(sessionId, before)
        const userEvent = turn.events.find(event => event.type === 'user/message' && event.seq > before && event.data?.role === 'user' && event.data?.source?.kind === 'user')
        sendJson(res, 200, { ok: true, endSeq: turn.endSeq, userEvent: userEvent ? { seq: userEvent.seq, time: userEvent.time ?? null } : null, merges: finalMergeStore.list(), notes: [...notes] })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn('hive-approval-probe: ' + (error?.stack ?? error))
      sendJson(res, 500, { error: compact(error?.stack ?? error, 1200) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    ctx.logger.info('hive-approval-probe: control server listening on 127.0.0.1:' + address.port)
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ port: address.port, token: controlToken }) + '\n')
  })
}
