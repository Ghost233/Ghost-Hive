import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveSpaceManagerClaim } from '../../plugin/dsh-ghost-hive/lib/manager/authority.js'

test('space manager claim is the unique union of registered managerSessionId and intake main sessions of the same space', () => {
  const space = { id: 'space-manager' }
  assert.deepEqual(resolveSpaceManagerClaim(space, []), { claimCount: 0, sessionId: null })
  const records = [
    { spaceId: 'space-manager', mainSessionId: 'session-legacy' },
    { spaceId: 'space-other', mainSessionId: 'session-other' },
    { spaceId: 'space-manager', mainSessionId: '   ' },
    { spaceId: 'space-manager', mainSessionId: 42 },
  ]
  assert.deepEqual(resolveSpaceManagerClaim(space, records), { claimCount: 1, sessionId: 'session-legacy' })
  assert.deepEqual(resolveSpaceManagerClaim(space, [...records, { spaceId: 'space-manager', mainSessionId: 'session-legacy' }]), { claimCount: 1, sessionId: 'session-legacy' })
  assert.deepEqual(resolveSpaceManagerClaim({ id: 'space-manager', managerSessionId: 'session-legacy' }, records), { claimCount: 1, sessionId: 'session-legacy' })
  assert.deepEqual(resolveSpaceManagerClaim({ id: 'space-manager', managerSessionId: 'session-new' }, records), { claimCount: 2, sessionId: null })
  assert.deepEqual(resolveSpaceManagerClaim({ id: 'space-manager', managerSessionId: 'session-new' }, []), { claimCount: 1, sessionId: 'session-new' })
})
