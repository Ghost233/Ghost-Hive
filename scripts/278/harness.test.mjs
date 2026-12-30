import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  assertLoopbackUrl,
  selectLocalModelRoute,
  resolveCandidatePlugin,
  initSyntheticRepo,
  applySyntheticDeltaCommit,
  initFakeGh,
  queryReadOnlyGhIssue,
  writeAndReadBackIssueComment,
  auditIssueCommentsUniqueness,
  auditHiveLedgers,
  verifyToolEvidence,
  buildOverlayYaml,
  sanitize278,
} from './harness.mjs'

const execFileAsync = promisify(execFile)

test('selectLocalModelRoute fails closed without explicit loopback modelUrl (no fallback)', async () => {
  await assert.rejects(() => selectLocalModelRoute({}), /Explicit loopback modelUrl is required/)
  await assert.rejects(() => selectLocalModelRoute({ modelUrl: 'https://example.com/v1' }), /Only local http:\/\//)
})

test('assertLoopbackUrl accepts local http loopback and rejects remote/auth URLs', () => {
  assert.equal(assertLoopbackUrl('http://127.0.0.1:54841/v1/'), 'http://127.0.0.1:54841/v1')
  assert.equal(assertLoopbackUrl('http://localhost:3425/v1'), 'http://localhost:3425/v1')
  assert.throws(() => assertLoopbackUrl('https://api.openai.com/v1'))
  assert.throws(() => assertLoopbackUrl('http://example.com:8080/v1'))
  assert.throws(() => assertLoopbackUrl('http://user:pass@127.0.0.1:54841/v1'))
})

test('resolveCandidatePlugin archives committed plugin snapshot cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h278-ut-cand-'))
  try {
    const res = await resolveCandidatePlugin({ ref: 'HEAD', targetDir: path.join(tmp, 'cand') })
    assert.match(res.commit, /^[0-9a-f]{40,64}$/)
    assert.ok(fs.existsSync(path.join(res.pluginDir, 'package.json')))
    assert.ok(res.tree.fileCount > 0)
    assert.match(res.tree.digest, /^[0-9a-f]{64}$/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('initSyntheticRepo creates file:// repo with unique random marker and incremental delta commit', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h278-ut-repo-'))
  try {
    const r1 = await initSyntheticRepo({ dir: path.join(tmp, 'r1') })
    const r2 = await initSyntheticRepo({ dir: path.join(tmp, 'r2') })
    assert.notEqual(r1.markerToken, r2.markerToken)
    assert.ok(r1.remoteUrl.startsWith('file://'))
    assert.equal(fs.readFileSync(path.join(r1.checkout, 'MARKER.txt'), 'utf8').trim(), r1.markerToken)
    const delta = await applySyntheticDeltaCommit({ checkout: r1.checkout, content: 'export const x = 1\n' })
    assert.notEqual(delta.commit, r1.baseCommit)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('readonly-gh reads snapshot with zero writes and rejects mutating commands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h278-ut-rogh-'))
  try {
    const fakeGh = initFakeGh({ tempDir: tmp, owner: 'acme-278', repo: 'synth', issueNumber: 901, title: 'Unit', body: 'Nonce: ABC-123' })
    const beforeCalls = fs.readFileSync(fakeGh.logPath, 'utf8')
    const res = await queryReadOnlyGhIssue({ fakeGh })
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.number, 901)
    assert.ok(parsed.body.includes('ABC-123'))
    assert.equal(fs.readFileSync(fakeGh.logPath, 'utf8'), beforeCalls)
    assert.equal(fs.existsSync(fakeGh.lockPath), false)
    assert.equal((fs.statSync(fakeGh.snapshotPath).mode & 0o222), 0)

    const env = { PATH: `${fakeGh.roBinDir}:${process.env.PATH ?? ''}`, ...fakeGh.roGhEnv }
    await assert.rejects(() => execFileAsync(fakeGh.roGhBin, ['issue', 'comment', '901', '--body', 'nope'], { env }))
    await assert.rejects(() => execFileAsync(fakeGh.roGhBin, ['api', '--method', 'POST', 'repos/acme-278/synth/issues/901/comments'], { env }))
    await assert.rejects(() => execFileAsync(fakeGh.roGhBin, ['api', 'repos/acme-278/synth/issues/901/comments', '-f', 'body=x'], { env }))

    // Host-side write updates snapshot read back by readonly-gh
    const wrb = await writeAndReadBackIssueComment({ fakeGh, body: 'host-comment-1' })
    assert.equal(wrb.matched, true)
    const apiComments = await queryReadOnlyGhIssue({ fakeGh, args: ['api', '--method', 'GET', 'repos/acme-278/synth/issues/901/comments'] })
    assert.equal(JSON.parse(apiComments.stdout).length, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('auditIssueCommentsUniqueness flags duplicates and missing arrays without faking ok', () => {
  assert.equal(auditIssueCommentsUniqueness({ comments: null }).ok, false)
  assert.equal(auditIssueCommentsUniqueness({ comments: null }).count, null)
  const uniq = auditIssueCommentsUniqueness({
    comments: [
      { id: 1, body: '<!-- ghost-hive-work-record v1 issue=acme/r#1 round=1 -->\nA' },
      { id: 2, body: '<!-- ghost-hive-work-record v1 issue=acme/r#1 round=2 -->\nB' },
    ],
  })
  assert.equal(uniq.ok, true)
  assert.equal(uniq.markerEntries.length, 2)
  const dup = auditIssueCommentsUniqueness({
    comments: [
      { id: 1, body: '<!-- ghost-hive-work-record v1 issue=acme/r#1 round=1 -->\nA' },
      { id: 2, body: '<!-- ghost-hive-work-record v1 issue=acme/r#1 round=1 -->\nB' },
    ],
  })
  assert.equal(dup.ok, false)
  assert.equal(dup.duplicateMarkerKeys.length, 1)
})

test('auditHiveLedgers never falls back to empty arrays on missing/malformed files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h278-ut-ledger-'))
  try {
    const missing = auditHiveLedgers({ dshHome: tmp, hostServices: { adjudicationStoreRegistered: false } })
    assert.equal(missing.adjudicationStoreRegistered, false)
    assert.equal(missing.reviews.count, null)
    assert.equal(missing.reviews.records, null)
    assert.equal(missing.adjudications.count, null)
    assert.equal(missing.workRecords.count, null)

    const dir = path.join(tmp, 'data/dsh-ghost-hive')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify({ version: 1, wrongKey: [] }))
    fs.writeFileSync(path.join(dir, 'work-records.json'), '{bad json')
    const bad = auditHiveLedgers({ dshHome: tmp })
    assert.equal(bad.reviews.arrayPresent, false)
    assert.equal(bad.reviews.count, null)
    assert.equal(bad.workRecords.parsed, false)
    assert.equal(bad.workRecords.count, null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('verifyToolEvidence requires separate clean tool evidence and rejects prompt leaks/EPERM', () => {
  const baseTrace = {
    approvalEvents: [],
    toolCalls: [
      { id: 'c1', source: 'tool/call', seq: 10, name: 'bash', arguments: JSON.stringify({ command: 'cat MARKER.txt' }) },
      { id: 'c2', source: 'tool/call', seq: 11, name: 'bash', arguments: JSON.stringify({ command: 'gh issue view 27801 --repo acme-278/synth --json number,title,body' }) },
    ],
    toolResults: [
      { callId: 'c1', seq: 12, isError: false, exitCode: null, sandboxDenied: false, permissionDenied: false, text: 'M-123\n' },
      { callId: 'c2', seq: 13, isError: false, exitCode: null, sandboxDenied: false, permissionDenied: false, text: '{"body":"Reference nonce: N-456"}' },
    ],
    finalAssistantText: '{"repoMarker":"M-123","issueNonce":"N-456"}',
  }
  assert.equal(verifyToolEvidence({ trace: baseTrace, markerToken: 'M-123', issueNonce: 'N-456', promptText: 'read files', readOnlyLocked: true }).passed, true)
  assert.equal(verifyToolEvidence({ trace: baseTrace, markerToken: 'M-123', issueNonce: 'N-456', promptText: 'N-456 leaked', readOnlyLocked: true }).passed, false)
  const deniedTrace = structuredClone(baseTrace)
  deniedTrace.toolResults[1].permissionDenied = true
  deniedTrace.toolResults[1].exitCode = 1
  assert.equal(verifyToolEvidence({ trace: deniedTrace, markerToken: 'M-123', issueNonce: 'N-456', promptText: 'read files', readOnlyLocked: true }).passed, false)
})

test('buildOverlayYaml preserves host permission/concurrency/subagent defaults', () => {
  const yaml = buildOverlayYaml({
    documentsDir: '/tmp/docs',
    stateDir: '/tmp/state',
    workspacePath: '/tmp/ws',
    controlToken: 'tok-test',
    modelRoute: { baseURL: 'http://127.0.0.1:54841/v1', model: 'qwen4-test' },
  })
  assert.ok(!yaml.includes('danger-full-access'))
  assert.ok(!yaml.includes('- id: permission'))
  assert.ok(!yaml.includes('concurrency'))
  assert.ok(!yaml.includes('subagent'))
  assert.ok(yaml.includes('hive-278-local'))
})

test('sanitize278 redacts tokens and temp paths', () => {
  const clean = sanitize278({ url: 'http://127.0.0.1:1234/?token=secret123', path: '/tmp/ghost-hive-278-abc/file', token: 'abc' }, { tempDir: '/tmp/ghost-hive-278-abc' })
  assert.equal(clean.token, '[REDACTED]')
  assert.ok(clean.url.includes('[REDACTED]'))
  assert.ok(!clean.path.includes('ghost-hive-278-abc'))
})
