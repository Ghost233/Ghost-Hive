import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { collectApprovalStats } = await import('../../plugin/dsh-ghost-hive/lib/approval-stats.js')
const execFileAsync = promisify(execFile)
const { HiveDiagnosticsService } = await import('../../plugin/dsh-ghost-hive/lib/diagnostics-service.js')
const { remoteMethods } = await import('@deepseek-ai/dsh-typert-protocol')

const NOW = Date.parse('2026-12-26T00:00:00.000Z')
const H = 60 * 60 * 1000
const D = 24 * H
let seq = 0
const call = (callId, command, time) => ({ seq: ++seq, type: 'tool/call', time, data: { turn: 1, step: 1, callId, name: 'bash', arguments: JSON.stringify({ command }) } })
const asked = (id, callId, time) => ({ seq: ++seq, type: 'approval/asked', time, data: { id, toolName: 'bash', callId, reason: 'test' } })
const decided = (id, outcome, time) => ({ seq: ++seq, type: 'approval/decided', time, data: { id, outcome } })

test('collector reads only visible sessions through sessionController, skipping logs older than 30 days', async () => {
  const requests = []
  const eventsBySession = {
    s1: [call('c1', 'git status', NOW - H), asked('a1', 'c1', NOW - H + 1), decided('a1', 'allowed-once', NOW - H + 2)],
    s2: [call('c2', 'npm test', NOW - 2 * H)],
    old: [call('c3', 'git log', NOW - 40 * D)],
  }
  const sessionController = {
    async list() { return { items: [
      { sessionId: 's1', updatedAt: NOW - H, running: false },
      { sessionId: 's2', updatedAt: NOW - 2 * H, running: false },
      { sessionId: 'old', updatedAt: NOW - 31 * D, running: false },
      { sessionId: 'blank', updatedAt: undefined, blank: true },
    ] } },
    async events(request) {
      requests.push(request)
      return { records: (eventsBySession[request.address.sessionId] ?? []).map(event => ({ type: 'event', event })), hasMore: false }
    },
  }
  const report = await collectApprovalStats({ sessionController, window: '24h', sort: 'approvals', nowMs: NOW })
  assert.equal(report.window, '24h')
  assert.equal(report.sort, 'approvals')
  assert.equal(report.groups.length, 2)
  assert.equal(report.groups.find(item => item.key === 'git status').approvals.allowedOnce, 1)
  assert.equal(report.sessions.listed, 4)
  assert.equal(report.sessions.skippedOutsideWindow, 1)
  assert.equal(report.sessions.read, 3)
  assert.equal(report.sessions.failed, 0)
  assert.equal(report.sessions.truncated, false)
  assert.equal(report.observability.complete, true)
  assert.equal(requests.some(request => request.address.sessionId === 'old'), false)
  assert.equal(requests.every(request => request.address.kind === 'session' && request.maxMessages === 500), true)
})

test('collector pages backward, stops once events are older than retention, and reports truncation', async () => {
  seq = 0
  const page1 = call('c3', 'git status', NOW - H)
  const page2 = call('c2', 'git status', NOW - 2 * H)
  const page3 = call('c1', 'git log', NOW - 40 * D)
  // Native seq increases with time; the newest page starts at 3, older pages at 2 and 1.
  page1.seq = 3; page2.seq = 2; page3.seq = 1
  const pages = {
    undefined: [page1],
    '3': [page2],
    '2': [page3],
  }
  const requests = []
  const controller = {
    async list() { return { items: [{ sessionId: 's1', updatedAt: NOW }] } },
    async events(request) {
      requests.push(request.beforeSeq)
      const key = request.beforeSeq === undefined ? 'undefined' : String(request.beforeSeq)
      const records = pages[key] ?? []
      const hasMore = key === 'undefined' || key === '3'
      return { records, hasMore }
    },
  }
  const report = await collectApprovalStats({ sessionController: controller, window: '30d', nowMs: NOW })
  assert.deepEqual(requests, [undefined, 3, 2])
  assert.equal(report.sessions.truncated, false)
  assert.equal(report.groups.find(item => item.key === 'git status').uses, 2)
  assert.equal(report.groups.find(item => item.key === 'git log'), undefined)

  // A session whose recent events exceed the page cap is explicitly marked incomplete.
  let n = 0
  const endless = {
    async list() { return { items: [{ sessionId: 'big', updatedAt: NOW }] } },
    async events(request) { n += 1; const base = (request.beforeSeq ?? 1000) - 1; return { records: [call('x' + n, 'git status', NOW - H - base - 1)], hasMore: true } },
  }
  const truncated = await collectApprovalStats({ sessionController: endless, window: '7d', nowMs: NOW, maxPages: 2 })
  assert.equal(truncated.sessions.truncated, true)
  assert.equal(truncated.observability.complete, false)
  assert.ok(truncated.sources.some(item => item.code === 'truncated'))
})

test('unreadable sessions are counted, redacted and never replaced with fabricated data', async () => {
  const SECRET_PATH = '/Users/someone/private/secret-file.json'
  const SECRET_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
  const controller = {
    async list() { return { items: [{ sessionId: 'ok', updatedAt: NOW }, { sessionId: 'broken', updatedAt: NOW }] } },
    async events(request) {
      if (request.address.sessionId === 'broken') throw new Error('cannot read ' + SECRET_PATH + ' with token ' + SECRET_TOKEN)
      return { records: [call('c1', 'git status', NOW - H)], hasMore: false }
    },
  }
  const report = await collectApprovalStats({ sessionController: controller, nowMs: NOW })
  assert.equal(report.sessions.listed, 2)
  assert.equal(report.sessions.read, 1)
  assert.equal(report.sessions.failed, 1)
  assert.equal(report.observability.complete, false)
  assert.equal(report.totals.uses, 1)
  assert.ok(report.sources.some(item => item.code === 'session-unreadable'))
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes(SECRET_PATH), false)
  assert.equal(serialized.includes(SECRET_TOKEN), false)
})

test('collector validates window/sort before any native read and fails clearly without native service', async () => {
  let listed = 0
  const controller = { async list() { listed += 1; return { items: [] } }, async events() { return { records: [] } } }
  await assert.rejects(() => collectApprovalStats({ sessionController: controller, window: 'never', nowMs: NOW }), /window/)
  await assert.rejects(() => collectApprovalStats({ sessionController: controller, sort: 'popular', nowMs: NOW }), /sort/)
  assert.equal(listed, 0)
  await assert.rejects(() => collectApprovalStats({ sessionController: null, nowMs: NOW }), /原生会话服务不可用/)
  await assert.rejects(() => collectApprovalStats({ sessionController: { list: 'nope' }, nowMs: NOW }), /原生会话服务不可用/)
})

test('gateway callers cannot turn back the retention clock', async () => {
  const expired = Date.now() - 32 * 24 * H
  const sessionController = {
    async list() { return { items: [{ sessionId: 's1', updatedAt: expired }] } },
    async events() { return { records: [call('c1', 'git status', expired)], hasMore: false } },
  }
  const fake = { nativeServices: () => ({ sessionController }) }
  const report = await HiveDiagnosticsService.prototype.approvalStats.call(fake, { window: '30d', nowMs: expired + H })
  assert.equal(report.groups.length, 0)
})

test('diagnostics Remote exposes approvalStats and returns the production report', async () => {
  const NOW = Date.now()
  const markers = remoteMethods(Object.create(HiveDiagnosticsService.prototype)).map(item => item.method)
  for (const name of ['diagnostics', 'recheck', 'retryPlan', 'approvalStats']) assert.ok(markers.includes(name), name)
  const sessionController = {
    async list() { return { items: [{ sessionId: 's1', updatedAt: NOW }] } },
    async events() { return { records: [call('c1', 'git status', NOW - H)], hasMore: false } },
  }
  const fake = { nativeServices: () => ({ sessionController }) }
  const report = await HiveDiagnosticsService.prototype.approvalStats.call(fake, { window: '24h', sort: 'recent', nowMs: NOW, added: ['git status'] })
  assert.equal(report.groups[0].key, 'git status')
  assert.equal(report.groups[0].added, true)
  assert.equal(report.window, '24h')
  await assert.rejects(() => HiveDiagnosticsService.prototype.approvalStats.call(fake, { added: 'git status' }), /added/)
  await assert.rejects(() => HiveDiagnosticsService.prototype.approvalStats.call({ nativeServices: () => ({}) }, {}), /原生会话服务不可用/)
})
// Mirrors the installed @deepseek-ai/dsh-api-gateway SRC signature check.
function gatewayParameterNames(fn) {
  const source = Function.prototype.toString.call(fn)
  const open = source.indexOf('(')
  const close = source.indexOf(')', open + 1)
  assert.ok(open >= 0 && close > open)
  const body = source.slice(open + 1, close).trim()
  if (body.length === 0) return []
  const names = new Set()
  for (const part of body.split(',').map(item => item.trim())) {
    assert.match(part, /^[$A-Z_a-z][$\w]*$/u, 'Gateway rejects non-identifier/default parameter: ' + part)
    assert.equal(names.has(part), false, 'duplicate parameter ' + part)
    names.add(part)
  }
  return [...names]
}

test('approvalStats uses a Gateway-valid SRC signature and forwards the native signal', async () => {
  const NOW = Date.now()
  const fn = HiveDiagnosticsService.prototype.approvalStats
  const names = gatewayParameterNames(fn)
  assert.deepEqual(names, ['options', 'signal'])
  let seenSignal = null
  const sessionController = {
    async list(request, signal) { seenSignal = signal; return { items: [{ sessionId: 's1', updatedAt: NOW }] } },
    async events(request, signal) { assert.equal(signal, seenSignal); return { records: [call('c1', 'git status', NOW - H)], hasMore: false } },
  }
  const fake = { nativeServices: () => ({ sessionController }) }
  const controller = new AbortController()
  const viaGatewayOptions = await HiveDiagnosticsService.prototype.approvalStats.call(fake, { window: '24h', sort: 'approvals', nowMs: NOW }, controller.signal)
  assert.equal(viaGatewayOptions.window, '24h')
  assert.equal(viaGatewayOptions.sort, 'approvals')
  assert.equal(seenSignal, controller.signal)
  // Under Gateway SRC an omitted JSON parameter arrives as undefined.
  const omitted = await HiveDiagnosticsService.prototype.approvalStats.call(fake, undefined, controller.signal)
  assert.equal(omitted.window, '7d')
  assert.equal(omitted.sort, 'usage')
})

test('web client sends approvalStats options under the Gateway options wire field and keeps typo fixed', () => {
  const client = fs.readFileSync(new URL('../../plugin/dsh-ghost-hive/client.js', import.meta.url), 'utf8')
  assert.match(client, /callRemote\('approvalStats', \{ options: \{ window, sort \} \}\)/)
  assert.equal(client.includes('加密、超长、敏感或解析不清'), false)
  assert.equal(client.includes('组合、超长、敏感或解析不清'), true)
  for (const file of ['lib/diagnostics-service.js', 'package.json']) {
    const text = fs.readFileSync(new URL('../../plugin/dsh-ghost-hive/' + file, import.meta.url), 'utf8')
    assert.equal(text.endsWith('\n'), true, file + ' must end with a newline')
  }
})

test('real isolated Host Gateway /api RPC serves hive/approvalStats for options and default payloads', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-stats-gateway-test-'))
  try {
    const script = fileURLToPath(new URL('../../scripts/run-approval-stats', import.meta.url))
    const { stdout } = await execFileAsync(process.execPath, [script, '--out', outDir], { timeout: 240_000, maxBuffer: 8 * 1024 * 1024 })
    const summary = JSON.parse(stdout.trim())
    assert.equal(summary.pass, true, JSON.stringify(summary.failures))
    assert.equal(summary.failures.length, 0)
    const evidence = JSON.parse(fs.readFileSync(path.join(outDir, 'evidence.json'), 'utf8'))
    const byId = id => evidence.checks.find(item => item.id === id)
    for (const id of ['H19', 'H20', 'H21']) { assert.ok(byId(id), 'missing ' + id); assert.equal(byId(id).pass, true, id + ': ' + JSON.stringify(byId(id).detail)) }
    assert.equal(evidence.checks.every(item => item.pass), true)
  } finally { fs.rmSync(outDir, { recursive: true, force: true }) }
})
