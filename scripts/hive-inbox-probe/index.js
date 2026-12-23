// Ghost Hive T45 inbox probe (DSH 0.3.0-rc.4).
//
// Loopback control only. Like the board probe it drives the PRODUCTION capacity
// entry (same stores, same dispatch path) so real native execution sessions
// produce genuine seat/delivery receipts. It also exposes a TRACEABLE SYNTHETIC
// rejected-delivery writer so the 待我处理 lane can be verified against the
// real host without inventing UI-only state; the fixture ids are prefixed
// hive-synthetic- and recorded through the production execution store only.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'

export const name = 'hive-inbox-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions']

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return {} }
}

export function apply(ctx, config) {
  for (const key of ['stateDir']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error(`hive-inbox-probe: config.${key} is required`)
  }
  const stateDir = config.stateDir
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const production = () => getHostEntry('dsh-ghost-hive') ?? null
  const inboxSnapshot = entry => buildInboxSnapshot({
    intakes: entry.intakeStore.listTakeovers(),
    executions: entry.executionStore.list(),
    reminderLedger: entry.reminders?.ledger?.() ?? null,
    alertLedger: entry.reminders?.timelineAlerts?.() ?? null,
    readLedger: entry.inboxReads?.list?.() ?? null,
  })

  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const entry = production()
      if (!entry || typeof entry.capacityService?.tick !== 'function') { sendJson(res, 409, { error: 'dsh-ghost-hive production entry unavailable' }); return }
      if (req.method === 'POST' && url.pathname === '/capacity/backfill') { sendJson(res, 200, await entry.capacityService.tick()); return }
      if (req.method === 'GET' && url.pathname === '/status') {
        const agents = ctx.get('agents')
        const inbox = inboxSnapshot(entry)
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          snapshot: entry.capacityBackfill?.snapshot?.() ?? null,
          reminders: entry.reminders?.summary?.() ?? null,
          alerts: [...(entry.reminders?.timelineAlerts?.() ?? new Map()).values()],
          unread: inbox.unread,
          timelines: inbox.timelines.map(({ entries, ...rest }) => ({ ...rest, entryCount: entries.length, entryIds: entries.map(item => item.id) })),
          records: entry.executionStore.list(),
          intakes: entry.intakeStore.listTakeovers(),
          ledger: entry.reminders?.ledger ? [...entry.reminders.ledger().values()] : [],
          sessions: (agents?.list?.() ?? []).map(agent => ({ id: agent.id, status: agent.status, model: agent.model?.current?.()?.model ?? null })),
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/inbox') {
        // Read through the SAME production derivation the hive/inbox Remote uses.
        sendJson(res, 200, buildInboxSnapshot({
          intakes: entry.intakeStore.listTakeovers(),
          executions: entry.executionStore.list(),
          reminderLedger: entry.reminders?.ledger?.() ?? null,
        }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/retention/sweep') {
        if (typeof entry.retention?.sweep !== 'function') { sendJson(res, 409, { error: 'retention entry unavailable' }); return }
        sendJson(res, 200, { ok: true, result: entry.retention.sweep() })
        return
      }
      if (req.method === 'POST' && url.pathname === '/reminders/scan') {
        // Re-run the production reminder scan: idempotency evidence (no repeat inject).
        if (typeof entry.reminders?.scan !== 'function') { sendJson(res, 409, { error: 'reminder service unavailable' }); return }
        await entry.reminders.scan()
        sendJson(res, 200, { ok: true, summary: entry.reminders.summary(), ledger: [...entry.reminders.ledger().values()], alerts: [...entry.reminders.timelineAlerts().values()] })
        return
      }
      if (req.method === 'POST' && url.pathname === '/inbox/read') {
        // Same production read store the hive/markInboxRead Remote method uses.
        const body = await readBody(req)
        const repoKey = String(body?.repoKey ?? '')
        const number = Number(body?.number)
        if (repoKey === '' || !Number.isSafeInteger(number) || number <= 0) { sendJson(res, 400, { error: 'repoKey and positive number required' }); return }
        if (!entry.inboxReads || typeof entry.inboxReads.markRead !== 'function') { sendJson(res, 409, { error: 'inbox read store unavailable' }); return }
        const issueKey = repoKey + '#' + number
        const before = inboxSnapshot(entry)
        const timeline = before.timelines.find(item => item.issueKey === issueKey)
        if (!timeline) { sendJson(res, 404, { error: 'no timeline ' + issueKey }); return }
        const receipt = entry.inboxReads.markRead({ issueKey, revision: timeline.material.revision, eventIds: timeline.entries.map(item => item.id), material: timeline.material })
        const after = inboxSnapshot(entry)
        sendJson(res, 200, { ok: true, receipt, before: { unread: before.unread, timeline: { materialUnread: timeline.materialUnread, revision: timeline.material.revision, read: timeline.read } }, after: { unread: after.unread, timeline: after.timelines.find(item => item.issueKey === issueKey) ?? null } })
        return
      }
      if (req.method === 'POST' && url.pathname === '/intake/seed') {
        // Traceable fixture intake through the PRODUCTION intake store API (the
        // same validated commit path as hive_takeover_issue); used for the issue
        // that the capacity tick later dispatches to a real execution session.
        const body = await readBody(req)
        const spaceId = String(body?.spaceId ?? '')
        const repoKey = String(body?.repoKey ?? '')
        const number = Number(body?.number)
        const title = String(body?.title ?? '')
        const mainSessionId = String(body?.mainSessionId ?? '')
        const space = entry.store.getSpace(spaceId)
        if (!space) { sendJson(res, 404, { error: 'no space ' + spaceId }); return }
        if (repoKey === '' || !Number.isSafeInteger(number) || number <= 0 || title === '' || mainSessionId === '') { sendJson(res, 400, { error: 'spaceId, repoKey, positive number, title and mainSessionId required' }); return }
        const parts = repoKey.split('/')
        const ref = { repoKey, host: parts[0], owner: parts.slice(1, -1).join('/'), repo: parts.at(-1), number }
        const result = entry.intakeStore.takeOver({
          space,
          ref,
          issue: { url: 'https://github.com/' + ref.owner + '/' + ref.repo + '/issues/' + number, title, state: 'OPEN', labels: [], bodyExcerpt: 'T45 执行行夹具', bodyTruncated: false, updatedAt: new Date().toISOString(), closedAt: null },
          sessionId: mainSessionId,
          startRequested: true,
          queue: { ready: true },
        })
        sendJson(res, 200, { ok: true, record: result.record })
        return
      }
      if (req.method === 'POST' && url.pathname === '/synthetic/rejected') {
        const body = await readBody(req)
        const repoKey = typeof body?.repoKey === 'string' ? body.repoKey : ''
        const number = Number(body?.number)
        if (repoKey === '' || !Number.isSafeInteger(number) || number <= 0) { sendJson(res, 400, { error: 'repoKey and positive number required' }); return }
        const intake = entry.intakeStore.getTakeover({ repoKey, number })
        if (!intake) { sendJson(res, 404, { error: 'no intake record for ' + repoKey + '#' + number }); return }
        const space = entry.store.getSpace(intake.spaceId)
        if (!space) { sendJson(res, 404, { error: 'no space ' + intake.spaceId }); return }
        const issueKey = repoKey + '#' + number
        const slot = { status: 'granted', slotId: 'slot-synthetic-' + number, issueKey, spaceId: space.id, resources: [] }
        const acquired = entry.executionStore.acquireSeat({ space, intake, slot })
        const deliveryId = 'hive-synthetic-rejected-' + number + '-' + randomUUID().slice(0, 8)
        const updated = entry.executionStore.update(acquired.record.id, next => {
          next.deliveries.push({
            id: deliveryId, sessionId: null, requestedAt: new Date().toISOString(), acceptedAt: null,
            userSeq: null, turn: null, endSeq: null, endKind: null,
            status: 'rejected', error: 'synthetic probe fixture: native receipt rejected',
          })
          next.seats.at(-1).deliveryId = deliveryId
          next.autoResendBlocked = true
          next.status = 'failed'
          next.lastError = { phase: 'synthetic-probe', message: 'traceable fixture for the T45 action lane', code: null, at: new Date().toISOString() }
        })
        sendJson(res, 200, { ok: true, executionId: updated.id, deliveryId, issueKey })
        return
      }
      if (req.method === 'POST' && url.pathname === '/intake/progress') {
        // Routine progress through the production intake store: must never re-alert.
        const body = await readBody(req)
        const repoKey = String(body?.repoKey ?? '')
        const number = Number(body?.number)
        if (repoKey === '' || !Number.isSafeInteger(number) || number <= 0) { sendJson(res, 400, { error: 'repoKey and positive number required' }); return }
        const result = entry.intakeStore.recordProgressQuery({ ref: { repoKey, number }, sessionId: String(body?.sessionId ?? '') })
        sendJson(res, 200, { ok: true, found: result.found })
        return
      }
      if (req.method === 'POST' && url.pathname === '/synthetic/duplicate-report') {
        // A repeated report of the SAME problem: a new receipt id, same material code.
        const body = await readBody(req)
        const repoKey = String(body?.repoKey ?? '')
        const number = Number(body?.number)
        if (repoKey === '' || !Number.isSafeInteger(number) || number <= 0) { sendJson(res, 400, { error: 'repoKey and positive number required' }); return }
        const execution = entry.executionStore.list().find(record => record.issueKey === repoKey + '#' + number)
        if (!execution) { sendJson(res, 404, { error: 'no execution for ' + repoKey + '#' + number }); return }
        const deliveryId = 'hive-synthetic-duplicate-' + number + '-' + randomUUID().slice(0, 8)
        entry.executionStore.update(execution.id, next => {
          next.deliveries.push({ id: deliveryId, sessionId: null, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'rejected', error: 'synthetic probe fixture: repeated report of the same problem' })
        })
        sendJson(res, 200, { ok: true, deliveryId })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn(`hive-inbox-probe: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'inbox-control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info(`hive-inbox-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
