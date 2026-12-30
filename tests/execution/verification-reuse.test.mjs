import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { waitForReconciliation } from '../resume-management.mjs'
import { assessVerificationReuse, reuseMarkdownLines, reuseNoticeLines } from '../../plugin/dsh-ghost-hive/lib/verification-reuse.js'
import { createTaskReturnService } from '../../plugin/dsh-ghost-hive/lib/task-return/index.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { makeScene, inputFor, submit, read, REF } from '../work-record/helpers.mjs'
import { renderWorkRecordResult } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'

const ORIGINAL_PATH = process.env.PATH ?? ''
const ORIGINAL_FIXTURE_DIR = process.env.FAKE_GH_DIR
const ORIGINAL_GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
const ORIGINAL_GIT_CONFIG_NOSYSTEM = process.env.GIT_CONFIG_NOSYSTEM
const ORIGINAL_HIVE_FAKE_NODE = process.env.HIVE_FAKE_NODE
const ORIGINAL_HIVE_FAKE_GH_SCRIPT = process.env.HIVE_FAKE_GH_SCRIPT

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Hive Test',
      GIT_AUTHOR_EMAIL: 'hive@example.invalid',
      GIT_COMMITTER_NAME: 'Hive Test',
      GIT_COMMITTER_EMAIL: 'hive@example.invalid',
    },
  }).trim()
}

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

function makeTaskReturnFixture(t) {
  const dir = makeTempDir('hive-ver-reuse-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openHiveStore(path.join(dir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(dir, 'intake.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const space = store.createSpace({ name: 'Reuse Space' })
  const otherSpace = store.createSpace({ name: 'Other Space' })
  const repoPath = path.join(dir, 'repo')
  fs.mkdirSync(repoPath, { recursive: true })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'service', path: repoPath },
    repoFacts: {
      gitRoot: repoPath,
      repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme/service.git', host: 'github.com', owner: 'acme', repo: 'service' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setManagerSession({ spaceId: space.id, sessionId: 'session-main' })
  const otherPath = path.join(dir, 'other-repo')
  fs.mkdirSync(otherPath, { recursive: true })
  store.bindWorkspace({
    spaceId: otherSpace.id,
    workspace: { id: 'ws-other', title: 'other', path: otherPath },
    repoFacts: {
      gitRoot: otherPath,
      repoName: 'other',
      remote: { name: 'origin', url: 'https://github.com/acme/other.git', host: 'github.com', owner: 'acme', repo: 'other' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setManagerSession({ spaceId: otherSpace.id, sessionId: 'session-other-main' })

  const boundSpace = store.getSpace(space.id)
  const boundOther = store.getSpace(otherSpace.id)
  const repoKey = 'github.com/acme/service'
  const addIssue = (number, title, targetSpace = boundSpace, slug = 'acme/service', managerSession = 'session-main') => {
    const ref = parseIssueReference(slug + '#' + number)
    intakeStore.takeOver({
      space: targetSpace,
      ref,
      issue: { number, url: 'https://github.com/' + slug + '/issues/' + number, title, state: 'OPEN', body: 'Verify candidate.' },
      sessionId: managerSession,
      model: null,
      startRequested: true,
    })
    return intakeStore.getTakeover(ref)
  }
  const intake101 = addIssue(101, 'Candidate v1.0.0 baseline verification')
  const intake102 = addIssue(102, 'Candidate v1.1.0-web reuse check')
  const intake103 = addIssue(103, 'Candidate v1.2.0-shared reuse check')
  addIssue(201, 'Other space issue', boundOther, 'acme/other', 'session-other-main')

  const sessionRows = [
    { sessionId: 'session-main', parentSessionId: null, cwd: repoPath },
    { sessionId: 'session-dev', parentSessionId: null, cwd: repoPath },
    { sessionId: 'session-qa', parentSessionId: null, cwd: repoPath },
    { sessionId: 'session-other-main', parentSessionId: null, cwd: otherPath },
  ]
  const sessionController = { list: async () => ({ items: sessionRows }) }
  const notices = []
  const consult = {
    injectStatus: async ({ sessionId, noticeId, text }) => {
      notices.push({ sessionId, noticeId, text })
      return { accepted: true }
    },
  }
  const taskReturn = createTaskReturnService({
    stateDir: dir,
    store,
    intakeStore,
    executionStore,
    consult,
    sessionController,
  })
  return { dir, store, intakeStore, executionStore, space: boundSpace, otherSpace: boundOther, repoKey, intakes: { intake101, intake102, intake103 }, notices, taskReturn, sessionController }
}

test('compares two known candidate evidences: Web-only change reuses mobile observations and keeps non-fresh provenance', async t => {
  const fx = makeTaskReturnFixture(t)

  // Candidate 1: known baseline v1.0.0
  const v1 = await fx.taskReturn.returnResult({
    reference: 'acme/service#101',
    summary: 'v1.0.0 三端基线验证通过',
    evidence: ['https://example.invalid/reports/v1.0.0'],
    receiptId: 'rcpt-v1',
    sessionId: 'session-main',
    verification: {
      target: { kind: 'candidate', version: '1.0.0', commit: '1111111111111111111111111111111111111111' },
      environment: { os: 'macOS-15', runtime: 'node-22', region: 'cn' },
      kind: 'self-test',
      verdict: 'passed',
    },
  })
  assert.equal(v1.accepted, true)
  assert.equal(v1.delivery.verification.effectiveVerdict, 'passed')

  // In-flight Android v1 verification (high value, low remaining cost, no contention) -> continue
  const { record: androidExec } = fx.executionStore.acquireSeat({
    space: fx.space,
    intake: fx.intakes.intake101,
    slot: { status: 'granted', slotId: 'slot-android', issueKey: fx.repoKey + '#101', spaceId: fx.space.id },
  })

  // Candidate 2a: Web-exclusive change v1.1.0-web
  const v2Web = await fx.taskReturn.returnResult({
    reference: 'acme/service#102',
    summary: '仅修改 Web 样式与路由，移动端复用 v1.0.0 观察，Web 需补测',
    evidence: ['https://example.invalid/reports/v1.1.0-web-reuse'],
    receiptId: 'rcpt-v2-web',
    sessionId: 'session-main',
    verification: {
      target: { kind: 'candidate', version: '1.1.0-web', commit: '2222222222222222222222222222222222222222' },
      environment: { os: 'macOS-15', runtime: 'node-22', region: 'cn' },
      kind: 'self-test',
      verdict: 'passed',
      reuse: {
        sourceReceiptId: 'rcpt-v1',
        sourceDependencies: { core: '1.0.0', 'web-ui': '1.0.0' },
        targetDependencies: { core: '1.0.0', 'web-ui': '1.1.0' },
        sourceAcceptance: ['login-flow', 'checkout-flow'],
        targetAcceptance: ['login-flow', 'checkout-flow'],
        changedScopes: ['web'],
        sharedChange: false,
        changedPaths: ['apps/web/src/header.css'],
        scopes: [
          { scope: 'web', relevantDependencies: ['core', 'web-ui'], relevantPaths: ['apps/web/'] },
          { scope: 'android', relevantDependencies: ['core'], relevantPaths: ['apps/android/'] },
          { scope: 'ios', relevantDependencies: ['core'], relevantPaths: ['apps/ios/'] },
        ],
        inFlight: [
          {
            executionId: androidExec.id,
            scope: 'android',
            targetVersion: '1.0.0',
            value: 'high',
            remainingCost: 'low',
            resourceContention: 'none',
          },
          {
            taskId: 'inflight-web-v1',
            scope: 'web',
            targetVersion: '1.0.0',
            value: 'low',
            remainingCost: 'medium',
            resourceContention: 'none',
          },
        ],
      },
    },
  })

  const ver = v2Web.delivery.verification
  assert.equal(ver.conclusionLimited, true, 'must limit conclusion when scopes require retest or reuse old evidence')
  assert.equal(ver.effectiveVerdict, 'limited', 'must never pass off reused/incomplete result as fresh passed')
  assert.ok(ver.reuse)
  assert.equal(ver.reuse.isFreshMeasurement, false)
  assert.equal(ver.reuse.sourceProvenance, 'host-receipt')
  assert.equal(ver.reuse.originalVersion.version, '1.0.0')
  assert.equal(ver.reuse.targetVersion.version, '1.1.0-web')
  assert.deepEqual(ver.reuse.reusedScopes, ['android', 'ios'])
  assert.deepEqual(ver.reuse.retestScopes, ['web'])
  assert.equal(ver.reuse.scopes.find(s => s.scope === 'android').isFreshMeasurement, false)
  assert.equal(ver.reuse.scopes.find(s => s.scope === 'ios').isFreshMeasurement, false)
  assert.equal(ver.reuse.scopes.find(s => s.scope === 'web').decision, 'retest')
  assert.equal(ver.reuse.scopes.find(s => s.scope === 'web').factors.dependency.status, 'changed')

  const androidDisp = ver.reuse.inFlight.find(item => item.executionId === androidExec.id)
  const webDisp = ver.reuse.inFlight.find(item => item.taskId === 'inflight-web-v1')
  assert.equal(androidDisp.disposition, 'continue')
  assert.equal(androidDisp.verifiedByHost, true)
  assert.equal(webDisp.disposition, 'stop')

  const noticeText = fx.notices.find(n => n.text.includes('[Hive 正式回传] github.com/acme/service#102'))?.text ?? ''
  assert.match(noticeText, /1\.0\.0/)
  assert.match(noticeText, /1\.1\.0-web/)
  assert.match(noticeText, /不冒充/)
  assert.match(noticeText, /android/)
  assert.match(noticeText, /继续/)
  assert.match(noticeText, /停止/)
  const batchNotice102 = fx.notices.find(n => n.text.includes('[Hive 批次汇总]') && n.text.includes('1.1.0-web'))?.text ?? ''
  assert.match(batchNotice102, /复用 2\/补测 1 · 非新实测/)

  // Candidate 2b: shared change invalidates all three scopes and stops contended old verification
  const v2Shared = await fx.taskReturn.returnResult({
    reference: 'acme/service#103',
    summary: '共享协议与核心依赖变化，三端均需补测，停止争用设备的旧验证',
    evidence: ['https://example.invalid/reports/v1.2.0-shared-reuse'],
    receiptId: 'rcpt-v2-shared',
    sessionId: 'session-main',
    verification: {
      target: { kind: 'candidate', version: '1.2.0-shared', commit: '3333333333333333333333333333333333333333' },
      environment: { os: 'macOS-15', runtime: 'node-22', region: 'cn' },
      kind: 'self-test',
      verdict: 'passed',
      reuse: {
        sourceReceiptId: 'rcpt-v1',
        sourceDependencies: { core: '1.0.0' },
        targetDependencies: { core: '2.0.0' },
        sourceAcceptance: ['login-flow'],
        targetAcceptance: ['login-flow', 'offline-sync'],
        sharedChange: true,
        scopes: [
          { scope: 'web', affected: false },
          { scope: 'android', affected: false },
          { scope: 'ios', affected: false },
        ],
        inFlight: [
          {
            taskId: 'inflight-android-v1-contended',
            scope: 'android',
            targetVersion: '1.0.0',
            value: 'low',
            remainingCost: 'high',
            resourceContention: 'high',
            competingWith: ['pixel-9-pro'],
          },
          {
            taskId: 'inflight-ios-v1-high-value-contended',
            scope: 'ios',
            targetVersion: '1.0.0',
            value: 'high',
            remainingCost: 'high',
            resourceContention: 'high',
            competingWith: ['iphone-16'],
          },
        ],
      },
    },
  })

  const sVer = v2Shared.delivery.verification
  assert.equal(sVer.effectiveVerdict, 'limited')
  assert.deepEqual(sVer.reuse.reusedScopes, [])
  assert.deepEqual(sVer.reuse.retestScopes, ['web', 'android', 'ios'])
  for (const s of sVer.reuse.scopes) {
    assert.equal(s.factors.change.status, 'changed', 'sharedChange must override affected:false')
    assert.equal(s.factors.dependency.status, 'changed')
    assert.equal(s.factors.acceptance.status, 'changed')
  }
  assert.equal(sVer.reuse.inFlight.find(i => i.taskId === 'inflight-android-v1-contended').disposition, 'stop')
  assert.equal(sVer.reuse.inFlight.find(i => i.taskId === 'inflight-ios-v1-high-value-contended').disposition, 'stop')

  // Batch summary exposes reuse evidence cleanly
  const batch = await fx.taskReturn.getBatchSummary({ spaceId: fx.space.id, sessionId: 'session-main' })
  const webBatchItem = batch.items.find(i => i.issueKey === fx.repoKey + '#102')
  assert.ok(webBatchItem?.verification?.reuse)
  assert.deepEqual(webBatchItem.verification.reuse.reusedScopes, ['android', 'ios'])
  assert.deepEqual(webBatchItem.verification.reuse.retestScopes, ['web'])
})

test('rejects claiming reused evidence as fresh/unrestricted pass and enforces non-fresh verdict when all scopes reuse', async t => {
  const fx = makeTaskReturnFixture(t)
  await fx.taskReturn.returnResult({
    reference: 'acme/service#101',
    summary: 'v1.0.0 passed',
    evidence: ['https://example.invalid/v1'],
    receiptId: 'rcpt-v1',
    sessionId: 'session-main',
    verification: {
      target: { kind: 'candidate', version: '1.0.0', commit: '1111111' },
      environment: 'staging',
      kind: 'self-test',
      verdict: 'passed',
    },
  })

  const allReuseInput = {
    sourceReceiptId: 'rcpt-v1',
    dependencyChanged: false,
    acceptanceChanged: false,
    changedScopes: ['web'],
    sharedChange: false,
    scopes: ['android', 'ios'],
  }

  // Cannot claim unrestricted or fresh measurement
  await assert.rejects(
    fx.taskReturn.returnResult({
      reference: 'acme/service#102',
      summary: 'Attempt unrestricted reuse',
      evidence: ['https://example.invalid/v2'],
      sessionId: 'session-main',
      verification: {
        target: { kind: 'candidate', version: '1.0.1', commit: '2222222' },
        environment: 'staging',
        kind: 'self-test',
        verdict: 'passed',
        unrestricted: true,
        reuse: allReuseInput,
      },
    }),
    err => err.code === 'REUSED_EVIDENCE_NOT_FRESH',
  )

  await assert.rejects(
    fx.taskReturn.returnResult({
      reference: 'acme/service#102',
      summary: 'Attempt claimFreshMeasurement',
      evidence: ['https://example.invalid/v2'],
      sessionId: 'session-main',
      verification: {
        target: { kind: 'candidate', version: '1.0.1', commit: '2222222' },
        environment: 'staging',
        kind: 'self-test',
        verdict: 'passed',
        claimFreshMeasurement: true,
        reuse: allReuseInput,
      },
    }),
    err => err.code === 'REUSED_EVIDENCE_NOT_FRESH',
  )

  // Even when all requested scopes are safely reused, verdict becomes 'reused', NOT 'passed'
  const res = await fx.taskReturn.returnResult({
    reference: 'acme/service#102',
    summary: '仅记录移动端跨版本复用观察',
    evidence: ['https://example.invalid/v2-reuse'],
    sessionId: 'session-main',
    verification: {
      target: { kind: 'candidate', version: '1.0.1', commit: '2222222' },
      environment: 'staging',
      kind: 'self-test',
      verdict: 'passed',
      reuse: allReuseInput,
    },
  })
  assert.equal(res.delivery.verification.effectiveVerdict, 'reused')
  assert.equal(res.delivery.verification.conclusionLimited, true)
  assert.equal(res.delivery.verification.reuse.isFreshMeasurement, false)
})

test('applicability fails closed for unknown version, failed/limited source, uncertain impact, environment diff, and cross-space mismatch', async t => {
  const fx = makeTaskReturnFixture(t)

  // Unknown-version receipt in same space -> cannot reuse
  await fx.taskReturn.returnResult({
    reference: 'acme/service#101',
    summary: 'unknown version observation',
    evidence: ['https://example.invalid/unknown'],
    receiptId: 'rcpt-unknown',
    sessionId: 'session-main',
    verification: {
      target: { kind: 'website', url: 'https://staging.example.invalid' },
      environment: 'staging',
      kind: 'self-test',
      verdict: 'observed',
    },
  })

  const assessedUnknown = assessVerificationReuse({
    sourceReceiptId: 'rcpt-unknown',
    changedScopes: ['web'],
    sharedChange: false,
    dependencyChanged: false,
    acceptanceChanged: false,
    scopes: ['android'],
  }, {
    target: { kind: 'candidate', version: '2.0.0', commit: '2222222', versionKnown: true },
    environment: 'staging',
    spaceId: fx.space.id,
    lookupPriorReceipt: id => fx.taskReturn.getReceipt(id),
  })
  assert.deepEqual(assessedUnknown.reusedScopes, [])
  assert.deepEqual(assessedUnknown.retestScopes, ['android'])
  assert.equal(assessedUnknown.scopes[0].factors.sourceValidity.status, 'invalid')

  // Cross-space receipt lookup rejected
  await fx.taskReturn.returnResult({
    reference: 'acme/other#201',
    summary: 'other space receipt',
    evidence: ['https://example.invalid/other'],
    receiptId: 'rcpt-other',
    sessionId: 'session-other-main',
    verification: {
      target: { kind: 'candidate', version: '1.0.0', commit: 'aaaaaaa' },
      environment: 'prod',
      verdict: 'passed',
    },
  })
  assert.throws(
    () => assessVerificationReuse({
      sourceReceiptId: 'rcpt-other',
      scopes: ['web'],
    }, {
      target: { kind: 'candidate', version: '2.0.0', commit: 'bbbbbbb', versionKnown: true },
      environment: 'prod',
      spaceId: fx.space.id,
      lookupPriorReceipt: id => fx.taskReturn.getReceipt(id),
    }),
    err => err.code === 'SOURCE_MISMATCH',
  )

  // Declared source (no host receipt): self-claimed passed verdict CANNOT be treated as verified reuse
  const assessedEnvAndUnknown = assessVerificationReuse({
    sourceTarget: { kind: 'candidate', version: '1.0.0', commit: '1111111' },
    sourceEnvironment: { os: 'macOS-14', node: '20' },
    sourceVerdict: 'passed',
    environmentChanged: false,
    dependencyChanged: false,
    acceptanceChanged: false,
    scopes: [
      { scope: 'android', impactStatus: 'uncertain' },
      { scope: 'ios', affected: false },
    ],
  }, {
    target: { kind: 'candidate', version: '1.1.0', commit: '2222222', versionKnown: true },
    environment: { os: 'macOS-15', node: '22' },
    spaceId: fx.space.id,
  })
  assert.equal(assessedEnvAndUnknown.sourceProvenance, 'declared')
  assert.deepEqual(assessedEnvAndUnknown.reusedScopes, [])
  assert.deepEqual(assessedEnvAndUnknown.retestScopes, ['android', 'ios'])
  assert.deepEqual(assessedEnvAndUnknown.uncertainScopes, ['android', 'ios'])
  assert.equal(assessedEnvAndUnknown.scopes[0].factors.sourceValidity.status, 'uncertain')
  assert.equal(assessedEnvAndUnknown.scopes[1].factors.sourceValidity.status, 'uncertain')
  assert.equal(assessedEnvAndUnknown.scopes[1].factors.environment.status, 'changed')

  // Digest and kind mismatches between outerTarget and reuse.target are rejected
  const digestA = 'sha256:' + 'a'.repeat(64)
  const digestB = 'sha256:' + 'b'.repeat(64)
  assert.throws(
    () => assessVerificationReuse({
      sourceReceiptId: 'rcpt-unknown',
      target: { kind: 'candidate', version: '2.0.0', digest: digestB },
      scopes: ['web'],
    }, {
      target: { kind: 'candidate', version: '2.0.0', digest: digestA, versionKnown: true },
      environment: 'staging',
      lookupPriorReceipt: id => fx.taskReturn.getReceipt(id),
    }),
    err => err.code === 'SUBJECT_MISMATCH',
  )
  assert.throws(
    () => assessVerificationReuse({
      sourceReceiptId: 'rcpt-unknown',
      target: { kind: 'package', version: '2.0.0' },
      scopes: ['web'],
    }, {
      target: { kind: 'candidate', version: '2.0.0', versionKnown: true },
      environment: 'staging',
      lookupPriorReceipt: id => fx.taskReturn.getReceipt(id),
    }),
    err => err.code === 'SUBJECT_MISMATCH',
  )

  // Declared reuse.target cannot upgrade unknown outerTarget to versionKnown:true
  const unknownOuter = assessVerificationReuse({
    sourceTarget: { kind: 'candidate', version: '1.0.0', commit: '1111111' },
    target: { kind: 'candidate', version: '2.0.0', commit: '2222222' },
    scopes: ['web'],
  }, {
    target: { kind: 'unknown', versionKnown: false },
    environment: 'staging',
  })
  assert.equal(unknownOuter.targetVersion.versionKnown, false)

  // Unbacked declared-only source with all "unchanged" axes still fails closed to retest
  const unbackedSelfClaim = assessVerificationReuse({
    sourceTarget: { kind: 'candidate', version: '1.0.0', commit: '1111111' },
    sourceEnvironment: 'staging',
    sourceVerdict: 'passed',
    changedScopes: ['web'],
    sharedChange: false,
    dependencyChanged: false,
    acceptanceChanged: false,
    scopes: ['android'],
  }, {
    target: { kind: 'candidate', version: '1.0.1', commit: '2222222', versionKnown: true },
    environment: 'staging',
  })
  assert.equal(unbackedSelfClaim.sourceProvenance, 'declared')
  assert.deepEqual(unbackedSelfClaim.reusedScopes, [])
  assert.deepEqual(unbackedSelfClaim.retestScopes, ['android'])
  assert.equal(unbackedSelfClaim.scopes[0].factors.sourceValidity.status, 'uncertain')
  assert.match(reuseMarkdownLines(unbackedSelfClaim).join('\n'), /未核实来源/)

  // Secret redaction in free-text reasons
  const token = 'ghp_' + 'Z'.repeat(24)
  const redactedAssessment = assessVerificationReuse({
    sourceTarget: { kind: 'candidate', version: '1.0.0', commit: '1111111' },
    sourceEnvironment: 'staging',
    sourceVerdict: 'passed',
    changedScopes: ['web'],
    dependencyChanged: false,
    acceptanceChanged: false,
    scopes: [{ scope: 'android', reason: 'token=' + token }],
  }, {
    target: { kind: 'candidate', version: '1.0.1', commit: '2222222', versionKnown: true },
    environment: 'staging',
  })
  assert.equal(redactedAssessment.redacted, true)
  const md = reuseMarkdownLines(redactedAssessment).join('\n')
  assert.equal(md.includes(token), false)
  assert.equal(reuseNoticeLines(redactedAssessment).join('\n').includes(token), false)

  // Missing source receipt when lookupPriorReceipt is supplied throws SOURCE_MISMATCH
  assert.throws(
    () => assessVerificationReuse({ sourceReceiptId: 'missing-id', scopes: ['web'] }, {
      target: { kind: 'candidate', version: '1.0.1', commit: '2222222', versionKnown: true },
      environment: 'staging',
      lookupPriorReceipt: () => null,
    }),
    err => err.code === 'SOURCE_MISMATCH',
  )
})

test('work-record archives and reads back cross-version reuse judgment with redaction and non-fresh disclosure', async () => {
  const scene = makeScene()
  try {
    const token = 'ghp_' + 'K'.repeat(24)
    const digestA = 'sha256:' + 'a'.repeat(64)
    const digestB = 'sha256:' + 'b'.repeat(64)
    const baseReuse = {
      sourceTarget: { kind: 'candidate', version: '1.0.0', commit: '1111111111111111111111111111111111111111' },
      sourceEnvironment: { os: 'macOS-15', node: '22' },
      sourceDependencies: { core: '1.0.0', web: '1.0.0' },
      target: { kind: 'candidate', version: '1.1.0-web', commit: '2222222222222222222222222222222222222222', digest: digestA },
      targetEnvironment: { os: 'macOS-15', node: '22' },
      targetDependencies: { core: '1.0.0', web: '1.1.0' },
      sourceAcceptance: ['ac-1'],
      targetAcceptance: ['ac-1'],
      sourceVerdict: 'passed',
      changedScopes: ['web'],
      sharedChange: false,
      scopes: [
        { scope: 'web', relevantDependencies: ['core', 'web'] },
        { scope: 'android', relevantDependencies: ['core'], reason: '密钥 ' + token + ' 不得写入评论' },
      ],
      inFlight: [
        { taskId: 'old-web-run', scope: 'web', targetVersion: '1.0.0', value: 'low', remainingCost: 'high', resourceContention: 'none' },
      ],
    }

    // Version, commit, and digest conflicts between work-record version and reuse.target must reject with zero writes
    await assert.rejects(
      submit(scene.deps, inputFor(REF, {
        kind: 'verification', title: 'version mismatch', summary: 'conflict',
        version: { branch: 'main', label: '9.9.9-conflict', commit: '2222222222222222222222222222222222222222', digest: digestA },
        reuse: baseReuse,
      }), scene.agent('exec-1')),
      err => err.code === 'SUBJECT_MISMATCH',
    )
    await assert.rejects(
      submit(scene.deps, inputFor(REF, {
        kind: 'verification', title: 'commit mismatch', summary: 'conflict',
        version: { branch: 'main', label: '1.1.0-web', commit: '9999999999999999999999999999999999999999', digest: digestA },
        reuse: baseReuse,
      }), scene.agent('exec-1')),
      err => err.code === 'SUBJECT_MISMATCH',
    )
    await assert.rejects(
      submit(scene.deps, inputFor(REF, {
        kind: 'verification', title: 'digest mismatch', summary: 'conflict',
        version: { branch: 'main', label: '1.1.0-web', commit: '2222222222222222222222222222222222222222', digest: digestB },
        reuse: baseReuse,
      }), scene.agent('exec-1')),
      err => err.code === 'SUBJECT_MISMATCH',
    )
    assert.equal(scene.gh.writes, 0)
    assert.equal(scene.workStore.list().length, 0)

    // Without host receipt backing, self-declared passed verdict cannot be recorded as verified reuse
    const unbackedResult = await submit(scene.deps, inputFor(REF, {
      kind: 'verification',
      title: 'Web 专属变更复用判断（无宿主回执）',
      summary: '缺少宿主回执佐证时不得标为已核实复用',
      version: { branch: 'main', label: '1.1.0-web', commit: '2222222222222222222222222222222222222222', digest: digestA },
      reuse: baseReuse,
    }), scene.agent('exec-1'))
    assert.equal(unbackedResult.status, 'verified')
    assert.equal(unbackedResult.redacted, true)
    assert.equal(unbackedResult.record.reuse.sourceProvenance, 'declared')
    assert.deepEqual(unbackedResult.record.reuse.reusedScopes, [])
    assert.deepEqual(unbackedResult.record.reuse.retestScopes, ['web', 'android'])
    assert.deepEqual(unbackedResult.record.reuse.uncertainScopes, ['web', 'android'])
    const unbackedPosted = scene.gh.issues.get(REF.key).comments.at(-1).body
    assert.match(unbackedPosted, /未核实来源/)
    assert.match(unbackedPosted, /缺少可信宿主回执佐证/)
    assert.equal(unbackedPosted.includes(token), false)

    // With trusted host receipt backing, android reuses non-freshly and web retests
    const trustedDeps = {
      ...scene.deps,
      taskReturn: {
        getReceipt: id => id === 'host-rcpt-v1'
          ? {
              receiptId: 'host-rcpt-v1',
              spaceId: scene.spaces[0].id,
              verification: {
                target: { kind: 'candidate', version: '1.0.0', commit: '1111111111111111111111111111111111111111', versionKnown: true },
                environment: { os: 'macOS-15', node: '22' },
                effectiveVerdict: 'passed',
                conclusionLimited: false,
              },
            }
          : null,
      },
    }
    const result = await submit(trustedDeps, inputFor(REF, {
      kind: 'verification',
      title: 'Web 专属变更复用判断',
      summary: 'Android 保留 v1.0.0 观察，Web 需补测',
      version: { branch: 'main', label: '1.1.0-web', commit: '2222222222222222222222222222222222222222', digest: digestA },
      reuse: { ...baseReuse, sourceReceiptId: 'host-rcpt-v1' },
    }), scene.agent('exec-1'))
    assert.equal(result.status, 'verified')
    assert.equal(result.redacted, true)
    assert.equal(result.record.reuse.isFreshMeasurement, false)
    assert.equal(result.record.reuse.sourceProvenance, 'host-receipt')
    assert.deepEqual(result.record.reuse.reusedScopes, ['android'])
    assert.deepEqual(result.record.reuse.retestScopes, ['web'])
    const posted = scene.gh.issues.get(REF.key).comments.at(-1).body
    assert.match(posted, /跨版本复用与补测判断/)
    assert.match(posted, /1\.0\.0/)
    assert.match(posted, /1\.1\.0-web/)
    assert.match(posted, /不冒充/)
    assert.match(posted, /停止/)
    assert.equal(posted.includes(token), false)

    const rendered = renderWorkRecordResult(result)
    assert.match(rendered, /复用.*android/)
    assert.match(rendered, /补测.*web/)

    const readBack = await read(trustedDeps, scene.agent('exec-1'), REF.key)
    const stored = readBack.records.find(r => r.workKey === result.workKey)
    assert.ok(stored)
    assert.deepEqual(stored.basis.reuse.reusedScopes, ['android'])
    assert.equal(readBack.comments.at(-1).source, 'automatic')
    assert.equal(readBack.comments.at(-1).receiptVerified, true)
  } finally {
    scene.cleanup()
  }
})

test('real apply() public tool schemas expose reuse without developerSessionIds and route reuse end-to-end', async t => {
  const root = makeTempDir('hive-reuse-apply-')
  const disposers = []
  t.after(() => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch {} }
    process.env.PATH = ORIGINAL_PATH
    if (ORIGINAL_FIXTURE_DIR === undefined) delete process.env.FAKE_GH_DIR
    else process.env.FAKE_GH_DIR = ORIGINAL_FIXTURE_DIR
    if (ORIGINAL_GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = ORIGINAL_GIT_CONFIG_GLOBAL
    if (ORIGINAL_GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = ORIGINAL_GIT_CONFIG_NOSYSTEM
    if (ORIGINAL_HIVE_FAKE_NODE === undefined) delete process.env.HIVE_FAKE_NODE
    else process.env.HIVE_FAKE_NODE = ORIGINAL_HIVE_FAKE_NODE
    if (ORIGINAL_HIVE_FAKE_GH_SCRIPT === undefined) delete process.env.HIVE_FAKE_GH_SCRIPT
    else process.env.HIVE_FAKE_GH_SCRIPT = ORIGINAL_HIVE_FAKE_GH_SCRIPT
    fs.rmSync(root, { recursive: true, force: true })
  })

  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  t.after(() => {
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
  })
  const repoDir = path.join(root, 'service')
  const originDir = path.join(root, 'service-origin.git')
  const stateDir = path.join(root, 'state')
  const ghDir = path.join(root, 'gh-fixtures')
  const binDir = path.join(root, 'bin')
  for (const d of [repoDir, stateDir, ghDir, binDir]) fs.mkdirSync(d, { recursive: true })
  git(root, ['init', '--bare', originDir])
  git(repoDir, ['init', '-b', 'main'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# service\n')
  git(repoDir, ['add', 'README.md'])
  git(repoDir, ['commit', '-m', 'init'])
  git(repoDir, ['remote', 'add', 'origin', originDir])
  git(repoDir, ['push', '-u', 'origin', 'main'])

  const fakeGhJs = path.join(binDir, 'fake-gh.mjs')
  const ghStatePath = path.join(root, 'gh-state.json')
  fs.writeFileSync(ghStatePath, JSON.stringify({
    nextId: 1000,
    writes: 0,
    issues: {
      264: { number: 264, title: 'Reuse v1 baseline', state: 'open', locked: false, comments: [] },
      265: { number: 265, title: 'Reuse check v2', state: 'open', locked: false, comments: [] },
    },
  }))
  fs.writeFileSync(fakeGhJs, `import fs from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
const dir = process.env.FAKE_GH_DIR
const stateFile = ${JSON.stringify(ghStatePath)}
const loadState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
const saveState = s => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2))
if (args[0] === 'auth' && args[1] === 'status') {
  console.log('github.com\\n  ✓ Logged in to github.com account alice (oauth_token)\\n  - Token scopes: repo')
  process.exit(0)
}
if (args[0] === 'api' && args.includes('user')) {
  if (args.includes('--jq')) console.log('alice')
  else console.log(JSON.stringify({ login: 'alice' }))
  process.exit(0)
}
if (args[0] === 'api' && args.some(a => a === 'repos/acme-org/service')) {
  console.log(JSON.stringify({ full_name: 'acme-org/service', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } }))
  process.exit(0)
}
const commentsArg = args.find(a => /^repos\\/acme-org\\/service\\/issues\\/\\d+\\/comments/.test(a))
if (args[0] === 'api' && commentsArg) {
  const num = commentsArg.match(/issues\\/(\\d+)/)[1]
  const state = loadState()
  console.log(JSON.stringify([state.issues[num]?.comments ?? []]))
  process.exit(0)
}
const issueArg = args.find(a => /^repos\\/acme-org\\/service\\/issues\\/\\d+$/.test(a))
if (args[0] === 'api' && issueArg) {
  const num = issueArg.match(/issues\\/(\\d+)$/)[1]
  const state = loadState()
  const issue = state.issues[num]
  console.log(JSON.stringify({ number: issue.number, html_url: 'https://github.com/acme-org/service/issues/' + num, title: issue.title, state: issue.state, locked: issue.locked, comments: issue.comments.length }))
  process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'comment') {
  const num = args[2]
  const fileIdx = args.indexOf('--body-file')
  const body = fs.readFileSync(args[fileIdx + 1], 'utf8')
  const state = loadState()
  const id = state.nextId++
  const url = 'https://github.com/acme-org/service/issues/' + num + '#issuecomment-' + id
  state.issues[num].comments.push({ id, html_url: url, user: { login: 'alice' }, body, created_at: '2026-12-29T00:00:00Z' })
  state.writes += 1
  saveState(state)
  console.log(url)
  process.exit(0)
}
if (args[0] === 'api' && args[1] === 'graphql') {
  const num = args.join(' ').match(/number=(\\d+)/)?.[1] ?? '264'
  const raw = JSON.parse(fs.readFileSync(path.join(dir, num + '.json'), 'utf8'))
  console.log(JSON.stringify({ data: { repository: { issue: raw } } }))
  process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'view') {
  const num = args[2]
  const raw = fs.readFileSync(path.join(dir, num + '.json'), 'utf8')
  console.log(raw)
  process.exit(0)
}
process.exit(0)
`)
  const fakeGhBin = path.join(binDir, 'gh')
  fs.writeFileSync(fakeGhBin, '#!/bin/sh\nexec "$HIVE_FAKE_NODE" "$HIVE_FAKE_GH_SCRIPT" "$@"\n', { mode: 0o755 })
  process.env.PATH = binDir + path.delimiter + ORIGINAL_PATH
  process.env.FAKE_GH_DIR = ghDir
  process.env.HIVE_FAKE_NODE = process.execPath
  process.env.HIVE_FAKE_GH_SCRIPT = fakeGhJs

  const tools = new Map()
  const sessions = new Map()
  const makeLive = (id, cwd) => {
    const events = []
    return {
      id, status: 'idle', header: { id, cwd },
      append(type, data) { events.push({ type, seq: events.length + 1, data }) },
      readEvents: async () => events,
      whenIdle: async () => {},
      inject() {},
    }
  }
  const mainLive = makeLive('session-main', repoDir)
  sessions.set('session-main', mainLive)
  const workspace = { id: 'ws-main', title: 'service', path: repoDir, sessionIds: ['session-main'] }
  const noop = () => {}
  const stubs = {
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) }, list: () => [...tools.values()] },
    commands: { register: () => noop },
    userQuestions: { ask: async () => ({ cancelled: true }) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: id => id === workspace.id ? workspace : null, list: () => [workspace], directoryOf: ws => ws?.path ?? null },
    sessionController: {
      list: async () => ({ items: [...sessions.values()].map(s => ({ sessionId: s.id, parentSessionId: null, cwd: s.header.cwd, status: s.status })) }),
      create: async () => ({ sessionId: 'unused' }),
      prompt: async () => ({ accepted: true }),
      cancel: async () => ({ ok: true }),
    },
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => sessions.has(id) ? { id, status: 'idle', session: sessions.get(id), model: { current: () => ({ provider: 'mock', model: 'mock-echo' }) }, whenIdle: async () => {}, inject() {} } : undefined },
    subagents: { waitForTreeWork: async () => true },
    permissionPresets: { set: noop },
    llm: { listProviders: () => [{ id: 'mock' }], listModels: async () => [{ provider: 'mock', id: 'mock-echo', name: 'Mock Echo' }] },
    jobs: { list: () => [] },
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    reflect: { provide: noop },
    inject: (_deps, callback) => callback(ctx),
    ...stubs,
  }
  const startAuthorizationStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  startAuthorizationStore.setMode({ scope: 'repo', id: 'github.com/acme-org/service' }, 'full', { action: 'start' })
  const { hiveRemote } = apply(ctx, { stateDir, startAuthorizationStore })
  await waitForReconciliation(tools.get('hive_lifecycle'))
  await hiveRemote.changeScheduling('resume', await hiveRemote.schedulingStatus(), true)

  const returnTool = tools.get('hive_return_task_result')
  const recordTool = tools.get('hive_record_work')
  const readRecordTool = tools.get('hive_read_work_records')
  const schemaProps = def => def?.inputSchema?.properties ?? def?.parameters?.properties ?? def?.parameters ?? {}
  assert.equal('reuse' in (schemaProps(returnTool).verification?.properties ?? {}), true)
  assert.equal('claimFreshMeasurement' in (schemaProps(returnTool).verification?.properties ?? {}), true)
  assert.equal('developerSessionIds' in (schemaProps(returnTool).verification?.properties ?? {}), false)
  assert.equal('reuse' in schemaProps(recordTool), true)
  assert.equal('digest' in (schemaProps(recordTool).version?.properties ?? {}), true)

  const host = getHostEntry('dsh-ghost-hive')
  const space = host.store.createSpace({ name: 'Reuse Apply' })
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: workspace.id, title: workspace.title, path: repoDir },
    repoFacts: {
      gitRoot: repoDir, repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  host.store.setManagerSession({ spaceId: space.id, sessionId: 'session-main' })
  const boundSpace = host.store.getSpace(space.id)
  const addApplyIssue = (number, title) => {
    const ref = parseIssueReference('acme-org/service#' + number)
    host.intakeStore.takeOver({
      space: boundSpace, ref,
      issue: { number, url: 'https://github.com/acme-org/service/issues/' + number, title, state: 'OPEN', body: 'Verify candidate.' },
      sessionId: 'session-main', model: null, startRequested: true,
    })
  }
  addApplyIssue(264, 'Reuse v1 baseline')
  addApplyIssue(265, 'Reuse check v2')

  const mainExec = { agent: stubs.agents.get('session-main'), signal: new AbortController().signal }
  const digestV2 = 'sha256:' + '2'.repeat(64)
  const digestBad = 'sha256:' + '9'.repeat(64)
  await returnTool.execute({
    reference: 'acme-org/service#264',
    summary: 'v1.0.0 baseline',
    evidence: ['https://example.invalid/v1'],
    receiptId: 'apply-v1',
    verification: {
      target: { kind: 'candidate', version: '1.0.0', commit: '1111111' },
      environment: 'staging',
      kind: 'self-test',
      verdict: 'passed',
    },
  }, mainExec)

  // Public hive_return_task_result rejects version/commit/digest conflicts with zero writes
  for (const badReuseTarget of [
    { kind: 'candidate', version: '9.9.9', commit: '2222222', digest: digestV2 },
    { kind: 'candidate', version: '1.1.0-web', commit: '9999999', digest: digestV2 },
    { kind: 'candidate', version: '1.1.0-web', commit: '2222222', digest: digestBad },
  ]) {
    await assert.rejects(
      returnTool.execute({
        reference: 'acme-org/service#265',
        summary: 'Conflict check',
        evidence: ['https://example.invalid/v2-conflict'],
        receiptId: 'apply-conflict',
        verification: {
          target: { kind: 'candidate', version: '1.1.0-web', commit: '2222222', digest: digestV2 },
          environment: 'staging',
          kind: 'self-test',
          verdict: 'passed',
          reuse: {
            sourceReceiptId: 'apply-v1',
            target: badReuseTarget,
            changedScopes: ['web'],
            sharedChange: false,
            dependencyChanged: false,
            acceptanceChanged: false,
            scopes: ['web', 'android'],
          },
        },
      }, mainExec),
      err => err.code === 'SUBJECT_MISMATCH',
    )
  }
  assert.equal(host.taskReturn?.getReceipt?.('apply-conflict') ?? null, null)
  assert.equal(fs.existsSync(path.join(stateDir, 'task-return.json')), true)
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(stateDir, 'task-return.json'), 'utf8')).receipts).includes('apply-conflict'), false)

  // Public hive_return_task_result: unbacked self-declared passed source cannot be marked reused/verified
  const unbackedReturn = await returnTool.execute({
    reference: 'acme-org/service#265',
    summary: 'Unbacked self-declared reuse check',
    evidence: ['https://example.invalid/v2-unbacked'],
    receiptId: 'apply-unbacked',
    verification: {
      target: { kind: 'candidate', version: '1.1.0-web', commit: '2222222', digest: digestV2 },
      environment: 'staging',
      kind: 'self-test',
      verdict: 'passed',
      reuse: {
        sourceTarget: { kind: 'candidate', version: '1.0.0', commit: '1111111' },
        sourceEnvironment: 'staging',
        sourceVerdict: 'passed',
        changedScopes: ['web'],
        sharedChange: false,
        dependencyChanged: false,
        acceptanceChanged: false,
        scopes: ['android', 'ios'],
      },
    },
  }, mainExec)
  assert.equal(unbackedReturn.delivery.verification.effectiveVerdict, 'limited')
  assert.deepEqual(unbackedReturn.delivery.verification.reuse.reusedScopes, [])
  assert.deepEqual(unbackedReturn.delivery.verification.reuse.uncertainScopes, ['android', 'ios'])

  // Public hive_record_work rejects version/commit/digest conflicts with zero GitHub/local writes
  const beforeGhWrites = JSON.parse(fs.readFileSync(ghStatePath, 'utf8')).writes
  for (const badVersion of [
    { branch: 'main', label: '9.9.9', commit: '2222222', digest: digestV2 },
    { branch: 'main', label: '1.1.0-web', commit: '9999999', digest: digestV2 },
    { branch: 'main', label: '1.1.0-web', commit: '2222222', digest: digestBad },
  ]) {
    await assert.rejects(
      recordTool.execute({
        reference: 'acme-org/service#265',
        title: '冲突目标拒绝',
        summary: '不应写入',
        role: 'manager',
        kind: 'verification',
        version: badVersion,
        evidence: [{ label: 'report', url: 'https://example.invalid/report' }],
        reuse: {
          sourceReceiptId: 'apply-v1',
          target: { kind: 'candidate', version: '1.1.0-web', commit: '2222222', digest: digestV2 },
          targetEnvironment: 'staging',
          changedScopes: ['web'],
          sharedChange: false,
          dependencyChanged: false,
          acceptanceChanged: false,
          scopes: ['web', 'android', 'ios'],
        },
      }, mainExec),
      err => err.code === 'SUBJECT_MISMATCH',
    )
  }
  assert.equal(JSON.parse(fs.readFileSync(ghStatePath, 'utf8')).writes, beforeGhWrites)

  // Public hive_record_work with matching version & real host receipt apply-v1 succeeds and reads back verified
  const recOut = await recordTool.execute({
    reference: 'acme-org/service#265',
    title: 'Web 专属变更复用留档',
    summary: '移动端复用 apply-v1 观察，Web 需补测',
    role: 'manager',
    kind: 'verification',
    version: { branch: 'main', label: '1.1.0-web', commit: '2222222', digest: digestV2 },
    evidence: [{ label: 'report', url: 'https://example.invalid/report' }],
    reuse: {
      sourceReceiptId: 'apply-v1',
      target: { kind: 'candidate', version: '1.1.0-web', commit: '2222222', digest: digestV2 },
      targetEnvironment: 'staging',
      changedScopes: ['web'],
      sharedChange: false,
      dependencyChanged: false,
      acceptanceChanged: false,
      scopes: ['web', 'android', 'ios'],
    },
  }, mainExec)
  assert.equal(recOut.status, 'verified')
  assert.equal(recOut.record.reuse.sourceProvenance, 'host-receipt')
  assert.deepEqual(recOut.record.reuse.reusedScopes, ['android', 'ios'])
  assert.deepEqual(recOut.record.reuse.retestScopes, ['web'])

  const readRecOut = await readRecordTool.execute({ reference: 'acme-org/service#265' }, mainExec)
  const matched = readRecOut.records.find(r => r.workKey === recOut.workKey)
  assert.ok(matched)
  assert.equal(matched.basis.reuse.sourceProvenance, 'host-receipt')
  assert.deepEqual(matched.basis.reuse.reusedScopes, ['android', 'ios'])
  assert.equal(readRecOut.comments.at(-1).source, 'automatic')
  assert.equal(readRecOut.comments.at(-1).receiptVerified, true)

  // Public hive_return_task_result with real apply-v1 receipt on fresh issue #266
  addApplyIssue(266, 'Reuse valid v2')
  const out = await returnTool.execute({
    reference: 'acme-org/service#266',
    summary: 'Web-only change reuse',
    evidence: ['https://example.invalid/v2'],
    receiptId: 'apply-v2',
    verification: {
      target: { kind: 'candidate', version: '1.1.0-web', commit: '2222222' },
      environment: 'staging',
      kind: 'self-test',
      verdict: 'passed',
      reuse: {
        sourceReceiptId: 'apply-v1',
        changedScopes: ['web'],
        sharedChange: false,
        dependencyChanged: false,
        acceptanceChanged: false,
        scopes: ['web', 'android', 'ios'],
      },
    },
  }, mainExec)
  assert.equal(out.delivery.verification.effectiveVerdict, 'limited')
  assert.deepEqual(out.delivery.verification.reuse.reusedScopes, ['android', 'ios'])
  assert.deepEqual(out.delivery.verification.reuse.retestScopes, ['web'])
  const rendered = returnTool.output.render({}, out)[0].text
  assert.match(rendered, /复用.*android/)
  assert.match(rendered, /补测.*web/)
  assert.match(rendered, /不冒充/)
})
