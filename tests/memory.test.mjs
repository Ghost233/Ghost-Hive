import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assessMemoryScope,
  applyMemoryPolicy,
  memoryCharterText,
  memoryEnvelope,
  registerMemoryPolicyResolver,
  readWorkspaceMemoryConfig,
} from '../plugin/dsh-ghost-hive/lib/memory.js'

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-memory-'))
}

function writeConfig(workspace, file, value) {
  fs.mkdirSync(path.join(workspace, '.openviking'), { recursive: true })
  fs.writeFileSync(path.join(workspace, '.openviking', file), JSON.stringify(value, null, 2) + '\n')
}

function fakeService({ fail = false } = {}) {
  const calls = []
  return {
    calls,
    setSessionPolicy(sessionId, mode) {
      calls.push({ sessionId, mode })
      if (fail) throw new Error('policy store unavailable')
      return mode
    },
  }
}

test('without a memory plugin the consultation memory is reported unavailable and no policy is written', () => {
  const workspace = tempWorkspace()
  try {
    const assessment = assessMemoryScope({ workspacePath: workspace, memoryService: null })
    assert.equal(assessment.verdict, 'memory-unavailable')
    assert.equal(assessment.available, false)
    assert.equal(assessment.policyMode, null)
    assert.equal(assessment.sharedUserRootRisk, 'cannot-rule-out')
    const policy = applyMemoryPolicy({ memoryService: null, sessionId: 'session-owner', assessment })
    assert.deepEqual(policy, { applied: false, mode: 'unavailable' })
    assert.match(memoryCharterText(assessment, policy), /外部长期记忆不可用/)
    assert.match(memoryCharterText(assessment, policy), /不另建记忆系统/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('an explicit peer plus actor recall is still not proof of isolation: memory degrades to off', () => {
  const workspace = tempWorkspace()
  try {
    writeConfig(workspace, 'config.local.json', { version: 1, peer: { id: 'hive-space-alpha' }, recall: { peer_scope: 'actor' } })
    const service = fakeService()
    const assessment = assessMemoryScope({ workspacePath: workspace, memoryService: service })
    // Workspace files are user-writable; peer.id + actor cannot attest isolation.
    assert.equal(assessment.verdict, 'memory-degraded')
    assert.equal(assessment.isolation, 'unverified')
    assert.equal(assessment.diagnosticPeerId, 'hive-space-alpha')
    assert.equal(assessment.diagnosticRecallPeerScope, 'actor')
    assert.equal(assessment.policyMode, 'off')
    assert.equal(assessment.sharedUserRootRisk, 'cannot-rule-out')
    assert.match(assessment.reason, /不足以证明空间隔离/)
    const policy = applyMemoryPolicy({ memoryService: service, sessionId: 'session-owner', assessment })
    assert.deepEqual(policy, { applied: true, mode: 'off' })
    assert.deepEqual(service.calls, [{ sessionId: 'session-owner', mode: 'off' }])
    const text = memoryCharterText(assessment, policy)
    assert.match(text, /外部长期记忆已降级/)
    assert.match(text, /历史结论不得当作事实/)
    assert.match(text, /当前仓库为准/)
    const envelope = memoryEnvelope(assessment, policy)
    assert.equal(envelope.conflictRule, 'current-repo-evidence-wins')
    assert.equal(envelope.historicalMemoriesAreLeads, true)
    assert.equal(envelope.policyMode, 'off')
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('derived peers or peer_scope=all are unproven and turn the owner memory policy off', () => {
  const workspace = tempWorkspace()
  try {
    const service = fakeService()
    const noPeer = assessMemoryScope({ workspacePath: workspace, memoryService: service })
    assert.equal(noPeer.verdict, 'memory-degraded')
    assert.equal(noPeer.policyMode, 'off')
    assert.match(noPeer.reason, /不足以证明空间隔离/)
    writeConfig(workspace, 'config.json', { version: 1, peer: { id: 'hive-space-alpha' }, recall: { peer_scope: 'all' } })
    const allScope = assessMemoryScope({ workspacePath: workspace, memoryService: service })
    assert.equal(allScope.verdict, 'memory-degraded')
    assert.equal(allScope.policyMode, 'off')
    assert.equal(allScope.diagnosticRecallPeerScope, 'all')
    const policy = applyMemoryPolicy({ memoryService: service, sessionId: 'session-owner', assessment: allScope })
    assert.equal(policy.mode, 'off')
    const text = memoryCharterText(allScope, policy)
    assert.match(text, /外部长期记忆已降级/)
    assert.match(text, /普通咨询照常进行/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('the local layer overrides the committed layer and a disabled recall is honored', () => {
  const workspace = tempWorkspace()
  try {
    writeConfig(workspace, 'config.json', { version: 1, peer: { id: 'team-peer', source: 'git' }, recall: { peer_scope: 'all' } })
    writeConfig(workspace, 'config.local.json', { version: 1, peer: { id: 'space-local-peer' }, recall: { peer_scope: 'actor' } })
    const config = readWorkspaceMemoryConfig(workspace)
    assert.equal(config.peer.id, 'space-local-peer')
    assert.equal(config.peer.source, 'git')
    assert.equal(config.recall.peerScope, 'actor')
    assert.deepEqual(config.files.map(f => f.layer), ['team', 'local'])
    writeConfig(workspace, 'config.local.json', { version: 1, recall: { enabled: false } })
    const disabled = assessMemoryScope({ workspacePath: workspace, memoryService: fakeService() })
    assert.equal(disabled.verdict, 'memory-disabled')
    assert.equal(disabled.policyMode, 'off')
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('malformed layers are ignored with warnings instead of failing the consultation', () => {
  const workspace = tempWorkspace()
  try {
    fs.mkdirSync(path.join(workspace, '.openviking'), { recursive: true })
    fs.writeFileSync(path.join(workspace, '.openviking', 'config.json'), '{not json')
    writeConfig(workspace, 'config.local.json', { version: 2, peer: { id: 'ignored' } })
    const assessment = assessMemoryScope({ workspacePath: workspace, memoryService: fakeService() })
    assert.equal(assessment.verdict, 'memory-degraded')
    assert.equal(assessment.diagnosticPeerId, null)
    assert.equal(assessment.warnings.length, 2)
    assert.match(assessment.warnings.join('\n'), /不是有效 JSON/)
    assert.match(assessment.warnings.join('\n'), /version=2/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a failing memory service degrades memory without throwing', () => {
  const workspace = tempWorkspace()
  try {
    writeConfig(workspace, 'config.local.json', { version: 1, peer: { id: 'hive-space-alpha' }, recall: { peer_scope: 'actor' } })
    const service = fakeService({ fail: true })
    const assessment = assessMemoryScope({ workspacePath: workspace, memoryService: service })
    const policy = applyMemoryPolicy({ memoryService: service, sessionId: 'session-owner', assessment })
    assert.equal(policy.applied, false)
    assert.equal(policy.mode, 'degraded')
    assert.match(policy.error, /policy store unavailable/)
    assert.match(memoryCharterText(assessment, policy), /外部长期记忆已降级/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a resolver registered on the memory service is the persistent policy entry', () => {
  const registered = []
  const memoryService = { registerPolicyResolver(resolve) { registered.push(resolve); return () => registered.splice(registered.indexOf(resolve), 1) } }
  const result = registerMemoryPolicyResolver({ memoryService, resolve: () => 'off' })
  assert.equal(result.applied, true)
  assert.equal(result.via, 'registerPolicyResolver')
  assert.equal(registered.length, 1)
  assert.equal(registered[0]('session-owner'), 'off')
  result.dispose()
  assert.equal(registered.length, 0)
})

test('a mounted service without policy support is degraded, never reported as a missing plugin', () => {
  const workspace = tempWorkspace()
  try {
    const incapable = {}
    const assessment = assessMemoryScope({ workspacePath: workspace, memoryService: incapable })
    assert.equal(assessment.available, true)
    assert.equal(assessment.verdict, 'memory-degraded')
    assert.equal(assessment.policyMode, 'off')
    const policy = applyMemoryPolicy({ memoryService: incapable, sessionId: 'session-owner', assessment })
    assert.equal(policy.applied, false)
    assert.match(policy.error, /setSessionPolicy/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('setSessionPolicy returning a weaker actual mode is a failure, not applied', () => {
  const workspace = tempWorkspace()
  try {
    const service = { setSessionPolicy() { return 'read-only' } }
    const assessment = assessMemoryScope({ workspacePath: workspace, memoryService: service })
    assert.equal(assessment.policyMode, 'off')
    const policy = applyMemoryPolicy({ memoryService: service, sessionId: 'session-owner', assessment })
    assert.equal(policy.applied, false)
    assert.equal(policy.mode, 'read-only')
    assert.match(policy.error, /未达到要求的 off/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})
