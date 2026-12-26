import test from 'node:test'
import assert from 'node:assert/strict'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'
import { discoveryEvents } from '../../plugin/dsh-ghost-hive/lib/discover/index.js'

const ALPHA = 'github.com/acme-org/service-alpha'
const notice = {
  id: 'discovery:space-alpha:' + ALPHA + '#31', spaceId: 'space-alpha', spaceName: 'Alpha 空间', repoKey: ALPHA,
  number: 31, title: '外部新单', url: 'https://github.com/acme-org/service-alpha/issues/31',
  createdAt: '2026-12-22T00:00:10.000Z', status: 'delivered', deliveredAt: '2026-12-22T00:01:00.000Z',
}

test('inbox exposes one user-visible row for a delivered discover-only notice', () => {
  const snapshot = buildInboxSnapshot({ discovery: { version: 1, notices: [notice, { ...notice }] }, nowMs: Date.parse('2026-12-22T01:00:00.000Z') })
  const rows = snapshot.events.filter(event => event.type === 'discovered-issue')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, notice.id)
  assert.equal(rows[0].lane, 'major')
  assert.equal(rows[0].issueKey, ALPHA + '#31')
  assert.equal(rows[0].title, '外部新单')
  assert.equal(rows[0].evidence.noticeId, notice.id)
  assert.equal(snapshot.filters.major, 1)
  assert.equal(snapshot.timelines.length, 1)
})

test('pending or unavailable notices are not shown as confirmed user notifications', () => {
  assert.equal(discoveryEvents({ notices: [{ ...notice, status: 'pending' }] }).length, 0)
  assert.equal(discoveryEvents({ notices: [{ ...notice, status: 'sending' }] }).length, 0)
  assert.equal(discoveryEvents({ notices: [] }).length, 0)
})

test('inbox without a discovery ledger stays unchanged', () => {
  const snapshot = buildInboxSnapshot({})
  assert.deepEqual(snapshot.events, [])
})

