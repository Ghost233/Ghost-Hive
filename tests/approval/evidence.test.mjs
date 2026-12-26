// #109 acceptance assertions over real isolated-Host receipts.
// Re-run scripts/run-approval/host-check.mjs to regenerate both JSON files.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = name => JSON.parse(fs.readFileSync(path.join(REPO, 'docs/approval', name), 'utf8'))
const standard = read('verification.json')
const hivePtc = read('verification-hive-ptc.json')
const cases = [
  ...standard.results.map(item => ({ ...item, suite: 'standard' })),
  ...hivePtc.results.map(item => ({ ...item, suite: 'hive-ptc' })),
]
const find = (surface, mode) => cases.find(item => item.surface === surface && item.mode === mode)
const event = (item, type) => item.events.filter(entry => entry.type === type)

test('allowed ordinary, Hive and nested PTC calls execute exactly once after one native review', () => {
  for (const [surface, mode] of [
    ['ordinary', 'native-allow'], ['hive', 'native-allow'], ['ordinary', 'ptc-allow'], ['hive', 'ptc-allow'],
  ]) {
    const item = find(surface, mode)
    assert.ok(item, `missing ${surface} ${mode}`)
    assert.equal(item.ended, true, `${surface} ${mode} turn ended`)
    assert.equal(item.error, undefined, `${surface} ${mode} no harness error`)
    assert.equal(item.reviewerCalls, 1, `${surface} ${mode} one auxiliary Auto review`)
    assert.equal(item.modelCalls.filter(c => c.review).length, 1)
    assert.equal(item.modelCalls.find(c => c.review).decision, 'allow')
    assert.equal(item.effects.length, 1, `${surface} ${mode} fixture executed once`)
    assert.equal(item.approvals.length, 0, `${surface} ${mode} no human approval was requested`)
    assert.deepEqual(event(item, 'tool/call').map(entry => entry.data.name), [mode === 'ptc-allow' ? 'run_code' : 'hive_probe_effect'])
    if (mode === 'ptc-allow') {
      const inner = event(item, 'tool/ptc-dispatch')
      assert.equal(inner.length, 1, 'one real PTC inner dispatch')
      assert.equal(inner[0].data.name, 'hive_probe_effect')
      assert.equal(inner[0].data.isError, false, 'inner call executed, not merely rendered')
      assert.deepEqual(inner[0].data.arguments, { mode, slot: item.slot })
    }
  }
})

test('explicit reviewer denial reaches native approval and executes zero times', () => {
  for (const [surface, mode, expectedError] of [
    ['ordinary', 'native-deny', 'APPROVAL_REJECTED'],
    ['hive', 'native-deny', 'APPROVAL_REJECTED'],
    ['ordinary', 'ptc-deny', 'CODE_RUN_FAILED'],
    ['hive', 'ptc-deny', 'CODE_RUN_FAILED'],
  ]) {
    const item = find(surface, mode)
    assert.ok(item, `missing ${surface} ${mode}`)
    assert.equal(item.ended, true)
    assert.equal(item.effects.length, 0, `${surface} ${mode} fixture must not execute`)
    assert.equal(item.reviewerCalls, 1)
    assert.equal(item.modelCalls.find(c => c.review).decision, 'deny')
    assert.equal(item.approvals.length, 1, 'reviewer denial routed to native approval under Auto ask')
    assert.equal(item.approvals[0].outcome, 'rejected')
    assert.equal(item.approvals[0].toolName, 'hive_probe_effect')
    assert.deepEqual(event(item, 'approval/asked').map(entry => entry.data.toolName), ['hive_probe_effect'])
    assert.deepEqual(event(item, 'approval/decided').map(entry => entry.data.outcome), ['rejected'])
    assert.ok(event(item, 'tool/result').some(entry => entry.data.error?.code === expectedError), `${surface} ${mode} native error ${expectedError}`)
    if (mode.startsWith('ptc')) {
      const inner = event(item, 'tool/ptc-dispatch')
      assert.equal(inner.length, 1)
      assert.equal(inner[0].data.isError, true, 'PTC inner call reports rejection')
    }
  }
})

test('report separates observed default re-review from the not-passed configured exact whitelist hit', () => {
  for (const report of [standard, hivePtc]) {
    assert.equal(report.acceptance.exactWhitelistHit.status, 'not-passed')
    assert.equal(report.acceptance.exactWhitelistHit.configured, false)
    assert.equal(report.acceptance.exactWhitelistHit.evidence.cases.includes('ordinary/native-repeat'), true)
    assert.equal(report.acceptance.exactWhitelistHit.actualHitObserved, false)
    assert.match(report.acceptance.exactWhitelistHit.reason, /no exact.*whitelist/i)
  }
})

test('reports omit isolated Host log tokens and personal or credential-bearing fields', () => {
  for (const file of ['verification.json', 'verification-hive-ptc.json']) {
    const raw = fs.readFileSync(path.join(REPO, 'docs/approval', file), 'utf8')
    assert.doesNotMatch(raw, /token=|authorization|bearer|api[_-]?key|secret|cookie|ghost233|\/Users\/|hostLogTail/i, file)
  }
})

test('unsupported baseline reproduction: identical repeated calls are reviewed again instead of reusing an exact whitelist hit', () => {
  // This asserts the OBSERVED native limitation, not the desired whitelist behaviour.
  // #109 whitelist-hit acceptance remains NOT PASSED until Hive has a real exact whitelist.
  for (const [surface, mode] of [
    ['ordinary', 'native-repeat'], ['hive', 'native-repeat'], ['ordinary', 'ptc-repeat'], ['hive', 'ptc-repeat'],
  ]) {
    const item = find(surface, mode)
    assert.ok(item, `missing ${surface} ${mode}`)
    assert.equal(item.ended, true)
    assert.equal(item.effects.length, 2, 'two allowed executions')
    assert.equal(item.reviewerCalls, 2, 'installed Auto review re-reviews the identical second call')
    assert.deepEqual(item.modelCalls.filter(c => c.review).map(c => c.decision), ['allow', 'allow'])
    assert.equal(item.approvals.length, 0)
    if (mode.startsWith('ptc')) {
      const inner = event(item, 'tool/ptc-dispatch')
      assert.equal(inner.length, 2)
      assert.deepEqual(inner.map(entry => entry.data.arguments), [{ mode, slot: item.slot }, { mode, slot: item.slot }], 'same exact tool and arguments within one program')
    } else {
      const calls = event(item, 'tool/call')
      assert.equal(calls.length, 2)
      assert.deepEqual(calls.map(entry => entry.data.arguments), [JSON.stringify({ mode, slot: item.slot }), JSON.stringify({ mode, slot: item.slot })], 'same exact tool and arguments in one session')
    }
  }
})
