import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { buildInboxSnapshot } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { createDecisionService } from '../plugin/dsh-ghost-hive/lib/decisions.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch {
        return nextResolve(specifier, { ...context, parentURL: hostAnchor })
      }
    }
    return nextResolve(specifier, context)
  },
})
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

const SPACE = { id: 'space-a', name: 'A 空间', multiRepoMode: false, repo: { workspaceId: 'ws-a' } }
const INTAKE = {
  spaceId: SPACE.id, spaceName: SPACE.name, repoKey: 'github.com/acme-org/service', number: 34,
  host: 'github.com', owner: 'acme-org', repo: 'service', title: '订单响应契约',
  url: 'https://github.com/acme-org/service/issues/34', mainSessionId: 'manager-a',
}
const USER_REFERRAL = {
  exchangeId: 'ex-referral', spaceId: SPACE.id, ticket: 'acme-org/service#34', originSessionId: 'owner-a',
  evidence: [{ command: 'rg "total" src/orders.js', exitCode: 0, summary: '提案方看到调用端按整数解析' }],
  contract: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', scope: 'public-contract', status: 'rejected', changesRequirements: false, requiresUserDecision: false },
  dispute: {
    status: 'awaiting-user',
    positions: {
      proposer: { sessionId: 'owner-a', role: 'owner', message: '请核对公共契约是否允许 total 改为整数。', contract: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders' }, evidence: [{ command: 'rg "total" src/orders.js', exitCode: 0, summary: '提案方看到调用端按整数解析' }] },
      responder: { sessionId: 'owner-b', role: 'owner', verdict: 'rejected', contractStatus: 'rejected', contractRef: 'docs/public-api.md#orders', answer: '拒绝：涉及对外公开契约版本策略，超出主管授权。', requiresUserDecision: false, evidence: [{ command: 'node scripts/check-contract.mjs orders', exitCode: 1, summary: '公开字段类型不一致' }] },
    },
    userReferral: { bySessionId: 'manager-a', basis: '涉及公共契约版本与业务取舍，超出主管授权，交用户决定。', evidence: [{ command: 'rg "version" docs/public-api.md', exitCode: 0, summary: '版本策略属于业务决定' }] },
  },
  escalation: { reason: 'manager-referred-to-user', disposition: 'user', status: 'awaiting-user', targetRole: 'user', targetSessionId: null, createdAt: '2026-12-25T09:00:00.000Z' },
  updatedAt: '2026-12-25T09:00:00.000Z',
}
const DIRECT_BEYOND = {
  exchangeId: 'ex-beyond', spaceId: SPACE.id, ticket: 'acme-org/service#34', originSessionId: 'owner-a',
  evidence: [],
  contract: { field: 'orders response total', from: 'string', to: 'integer', contractRef: 'docs/public-api.md#orders', scope: 'public-contract', status: 'pending', changesRequirements: true, requiresUserDecision: false, reason: '改变原需求验收范围' },
  dispute: null,
  escalation: { reason: 'beyond-manager-authority', disposition: 'user', status: 'awaiting-user', targetRole: 'user', targetSessionId: null, createdAt: '2026-12-25T09:01:00.000Z' },
  updatedAt: '2026-12-25T09:01:00.000Z',
}

test('inbox pending projection shows both sides evidence and the beyond-authority reason; the pending row grants no decision or authority', () => {
  {
    const otherSpaceExchange = { ...USER_REFERRAL, exchangeId: 'ex-other-space', spaceId: 'space-b' }
    const exchanges = [USER_REFERRAL, DIRECT_BEYOND, otherSpaceExchange]
    const snapshot = buildInboxSnapshot({ intakes: [INTAKE], executions: [], spaces: [SPACE], exchanges })
    const row = snapshot.pending.find(item => item.exchangeId === 'ex-referral' || String(item.id).includes('ex-referral'))
    assert.ok(row, 'awaiting-user contract dispute appears in the existing pending inbox projection')
    assert.equal(row.spaceId, SPACE.id)
    assert.equal(row.type, 'contract-dispute-awaiting-user')
    assert.equal(row.current, true)
    assert.equal(row.lane, 'action')
    assert.equal(row.decisionEligible, false)
    assert.deepEqual(row.options, [])
    const evidence = row.major.evidence.join('\n')
    assert.match(evidence, /提案方 owner-a/)
    assert.match(evidence, /提案方证据：rg "total" src\/orders\.js · exit 0 · 提案方看到调用端按整数解析/)
    assert.match(evidence, /接收方 owner-b/)
    assert.match(evidence, /接收方证据：node scripts\/check-contract\.mjs orders · exit 1 · 公开字段类型不一致/)
    assert.match(evidence, /越权原因（主管转交用户）：涉及公共契约版本与业务取舍，超出主管授权，交用户决定。/)
    assert.match(row.major.action, /不授予权限/)
    assert.equal(snapshot.pending.some(item => String(item.id).includes('ex-other-space')), false, 'another space never leaks into this inbox')
    const beyond = snapshot.pending.find(item => String(item.id).includes('ex-beyond'))
    assert.ok(beyond)
    assert.match(beyond.major.evidence.join('\n'), /越权原因（超出主管授权）：.*改变原需求或验收范围/)
    assert.equal(snapshot.filters.action >= 2, true)
  }
})

test('HiveRemoteService inbox exposes the awaiting-user row from the exchange ledger and inboxDecide rejects it without authority', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-inbox-service-'))
  try {
    const decisions = createDecisionService({ stateDir: path.join(root, 'state') })
    const exchanges = [USER_REFERRAL, DIRECT_BEYOND, { ...USER_REFERRAL, exchangeId: 'ex-other-space', spaceId: 'space-b' }]
    let exchangeReads = 0
    const ctx = {
      store: { listSpaces: () => [SPACE], getSpace: id => id === SPACE.id ? SPACE : null },
      registry: { list: () => [{ id: 'ws-a', sessionIds: ['manager-a'] }] },
      intakeStore: { listTakeovers: () => structuredClone([INTAKE]) },
      executionStore: { list: () => [] },
      decisions,
      exchange: {
        getStatus(spaceId) {
          exchangeReads += 1
          assert.equal(spaceId, SPACE.id, 'only visible spaces are queried')
          return { exchanges: structuredClone(exchanges), escalations: [] }
        },
      },
    }
    const inbox = HiveRemoteService.prototype.inbox.call(ctx)
    const row = inbox.pending.find(item => String(item.id).includes('ex-referral'))
    assert.ok(row)
    assert.equal(row.spaceId, SPACE.id)
    assert.equal(row.manager.sessionId, 'manager-a')
    assert.equal(inbox.pending.some(item => String(item.id).includes('ex-other-space')), false)
    assert.equal(row.decisionEligible, false)
    assert.throws(() => HiveRemoteService.prototype.inboxDecide.call(ctx, row.id, { kind: 'agree' }), /不提供收件箱业务决定/)
    assert.equal(decisions.decisionFor(row.id), null)
    const after = HiveRemoteService.prototype.inbox.call(ctx)
    assert.equal(after.pending.find(item => item.id === row.id).decision, null)
    assert.equal(exchanges[0].dispute.status, 'awaiting-user', 'reading or attempting a decision never resolves the exchange')
    assert.equal(exchanges[0].contract.status, 'rejected')
    assert.equal(exchanges[0].escalation.disposition, 'user')
    assert.equal(exchanges[0].escalation.status, 'awaiting-user')
    assert.equal(exchangeReads >= 2, true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
