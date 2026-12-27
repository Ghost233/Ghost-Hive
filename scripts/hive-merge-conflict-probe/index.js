// Ghost Hive T34 merge-conflict probe Host plugin (DSH 0.3.0-rc.4).
//
// Drives the REAL production entry inside a real Host: recordMergeConflict (the same
// internal entry the protected-merge refusal path calls) plus createMergeConflictService
// wired to the native sessionController (prompt requestId queue + probeRequest). One real
// managed executor session, one distractor session, one coordination main session and one
// registered owner session are created natively; decisions are derived by the service from
// the sessions' native event logs — callers cannot pass evidence.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { openMergeConflictStore } from '../../plugin/dsh-ghost-hive/lib/merge-conflict-store.js'
import { recordMergeConflict, createMergeConflictService } from '../../plugin/dsh-ghost-hive/lib/merge-conflict.js'
import { probeRequest, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'

export const name = 'hive-merge-conflict-probe'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'sessions']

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
    req.on('data', chunk => { size += chunk.length; if (size > MAX_BODY_BYTES) { reject(new Error('body too large')); req.destroy(); return } chunks.push(chunk) })
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8').trim(); if (raw === '') { resolve({}); return } try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error(`invalid JSON: ${error.message}`)) } })
    req.on('error', reject)
  })
}

export function apply(ctx, config) {
  const stateDir = config.stateDir
  const workspacePath = config.workspacePath;
  const owner = config.owner ?? 'acme-org'
  const repo = config.repo ?? 'service'
  const repoKey = `github.com/${owner}/${repo}`
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const conflictStore = openMergeConflictStore(path.join(stateDir, 'merge-conflicts.json'))
  // The REAL production service bound to the native sessionController: native prompt queue
  // delivery, native probeRequest confirmation, and native-event-derived decisions.
  const service = createMergeConflictService({ conflictStore, sessionController: ctx.sessionController })

  const space = {
    id: 'space-mc-probe', name: 'service 空间', multiRepoMode: true,
    coordinationRepo: {
      workspaceId: 'ws-service', workspacePath, repoName: repo, displayName: repo,
      remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-service', role: 'repo-owner', displayName: 'service 负责人', sessionId: null },
    },
    businessRepos: [],
  }

  function makeIntake(number, title, mainSessionId) {
    return {
      id: `intake-${repoKey}-${number}`, spaceId: space.id, spaceName: space.name, mainSessionId,
      repoKey, host: 'github.com', owner, repo, number,
      url: `https://github.com/${owner}/${repo}/issues/${number}`, title,
      issueState: 'OPEN', parentKey: `${repoKey}#14`,
      takeover: { state: 'taken-over', takenOverAt: new Date().toISOString(), sessionId: mainSessionId, model: null },
      startIntent: { requested: true, requestedAt: new Date().toISOString(), sessionId: mainSessionId, model: null },
      activity: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
  }

  const sessions = {}
  async function ensureSessions() {
    if (sessions.main) return sessions;
    const canonical = fs.realpathSync(workspacePath)
    const existing = ctx.workspaceRegistry.list().find(item => item.path === canonical)
    const workspace = existing ?? ctx.workspaceRegistry.create(canonical, 'Hive · T34 merge-conflict probe');
    const created = {};
    for (const role of ['main', 'executor', 'distractor', 'owner']) {
      created[role] = await ctx.sessionController.create({ workspaceId: workspace.id });
    }
    Object.assign(sessions, created);
    return sessions;
  }

  async function waitEvent(sessionId, predicate, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(10_000));
      const hit = events.find(predicate);
      if (hit) return hit;
      await sleep(250);
    }
    return null;
  }

  const api = {
    async status() {
      await ensureSessions();
      const rows = await ctx.sessionController.list({}, AbortSignal.timeout(20_000));
      return { ok: true, pid: process.pid, dshHome: process.env.DSH_HOME ?? null, sessions: Object.fromEntries(Object.entries(sessions).map(([role, s]) => [role, s.sessionId])), rows: rows.items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, origin: item.origin ?? null })), conflicts: conflictStore.list() };
    },
    async registerOrdinary() {
      const s = await ensureSessions();
      const intake = makeIntake(22, '第二子单', s.main.sessionId);
      const execution = { id: 'exec-22', sessionId: s.executor.sessionId, originalSessionId: null, sessions: [{ sessionId: s.executor.sessionId }], worktreePath: workspacePath, branch: 'issue/22-dev', baseCommit: 'a'.repeat(40) };
      const { record } = recordMergeConflict({
        conflictStore, space, intake, execution,
        iteration: { id: 'iter-1' }, prRecord: { id: 'pr-22', candidateCommit: 'b'.repeat(40), pr: { number: 220, url: 'https://github.com/acme-org/service/pull/220' } },
        priorMerged: [], conflictedFiles: ['module.js'], source: 'trial', actorSessionId: s.main.sessionId,
      });
      return { record: conflictStore.findById(record.id) };
    },
    async registerDesign() {
      const s = await ensureSessions();
      // Bind the registered owner identity to the real owner session, then route a design conflict to it.
      space.coordinationRepo.owner.sessionId = s.owner.sessionId;
      const intake = makeIntake(62, '设计调整', s.main.sessionId);
      const execution = { id: 'exec-62', sessionId: s.executor.sessionId, worktreePath: workspacePath, branch: 'issue/62-dev', baseCommit: 'a'.repeat(40) };
      const { record } = recordMergeConflict({
        conflictStore, space, intake, execution,
        iteration: { id: 'iter-1' }, prRecord: { id: 'pr-62', candidateCommit: 'c'.repeat(40), pr: { number: 620, url: 'https://github.com/acme-org/service/pull/620' } },
        priorMerged: [], conflictedFiles: ['docs/DESIGN.md'], source: 'trial',
        proposal: { kind: 'repo-design', reason: 'docs/DESIGN.md 是仓内设计契约面' }, actorSessionId: s.main.sessionId,
      });
      return { record: conflictStore.findById(record.id) };
    },
    async deliver({ conflictId }) { return service.deliver({ conflictId }); },
    async userMessage({ text }) {
      const s = await ensureSessions();
      const requestId = `user-${randomUUID()}`;
      const res = await ctx.sessionController.prompt({ requestId, sessionId: s.main.sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30_000));
      const event = await waitEvent(s.main.sessionId, event => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes(requestId));
      return { requestId, accepted: res?.accepted === true, logged: event !== null, seq: event?.seq ?? null };
    },
    async decide({ conflictId, bySessionId, action, note, evidence }) {
      return service.decide({ conflictId, bySessionId, action, note, evidence });
    },
    async waitOwnerReply({ sessionId, conflictId }) {
      const event = await waitEvent(sessionId, event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).includes(conflictId), 45_000);
      return { replied: event !== null, seq: event?.seq ?? null };
    },
    async probe({ sessionId, requestId }) { return probeRequest({ sessionController: ctx.sessionController, sessionId, requestId, signal: AbortSignal.timeout(20_000) }); },
    async events({ sessionId }) { return readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000)); },
  };

  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const name = url.pathname.slice(1)
      if (req.method === 'GET' && name === 'status') { sendJson(res, 200, await api.status()); return }
      if (req.method !== 'POST') { sendJson(res, 404, { error: 'not found' }); return }
      if (typeof api[name] !== 'function') { sendJson(res, 404, { error: `unknown endpoint ${name}` }); return }
      sendJson(res, 200, await api[name](await readJsonBody(req)));
    } catch (error) {
      ctx.logger.warn(`hive-merge-conflict-probe: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error), code: error?.code ?? 'UNKNOWN' });
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info(`hive-merge-conflict-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
