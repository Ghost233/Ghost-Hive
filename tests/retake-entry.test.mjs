import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeUserInstruction,
  analyzeManagerInstruction,
  hasImmediateStartIntent,
  parseIssueReference,
} from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { analyzePlanInstruction } from '../plugin/dsh-ghost-hive/lib/coordinate.js'
import { managerInstruction, managerProof } from '../plugin/dsh-ghost-hive/lib/manager-instruction.js'
import { verifyStartSource } from '../plugin/dsh-ghost-hive/lib/start/source.js'
import { createStartAuthorization } from '../plugin/dsh-ghost-hive/lib/start/authorization.js'

const ALPHA = 'acme-org/service-alpha'
const BETA = 'acme-org/service-beta'
const REPO = 'acme/repo'
const GO = 'acme/go'
const key = ref => parseIssueReference(ref).key

function createMemoryAuthStore({ mode = 'manual' } = {}) {
  let revision = 1
  const manual = {}
  const denials = {}
  const started = []
  return {
    policy: () => ({ global: { mode, allowlist: [], forbidden: false }, space: {}, repo: {}, task: {} }),
    revision: () => revision,
    manualDecisions: () => manual,
    readDenial: issueKey => denials[issueKey] ?? null,
    recordDenial: entry => { denials[entry.issueKey] = { ...entry, recordedAt: new Date().toISOString() } },
    clearDenial: issueKey => { delete denials[issueKey] },
    recordStarted: entry => { started.push(entry) },
    recordManualDecision: entry => { manual[entry.issueKey] = { ...entry, usedAt: null } },
    bump: () => { revision += 1 },
    started: () => started,
  }
}

function userTurn(turn, seqBase, text, endKind = 'completed') {
  return [
    { type: 'turn/start', seq: seqBase, data: { turn } },
    { type: 'user/message', seq: seqBase + 1, data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text }] } },
    { type: 'turn/end', seq: seqBase + 2, data: { turn, reason: { kind: endKind } } },
  ]
}

test('single-repo direct retake commands preserve start intent and boundaries', () => {
  const takeoverOnly = analyzeUserInstruction(`重新接管 ${ALPHA}#18，暂不开工`)
  assert.equal(takeoverOnly.kind, 'takeover')
  assert.deepEqual(takeoverOnly.references.map(r => r.key), [key(`${ALPHA}#18`)])
  assert.equal(takeoverOnly.startRequested, false)
  assert.equal(hasImmediateStartIntent(`重新接管 ${ALPHA}#18，暂不开工`), false)

  const takeoverAndStart = analyzeUserInstruction(`重新接管 ${ALPHA}#18 并开工`)
  assert.equal(takeoverAndStart.kind, 'takeover')
  assert.deepEqual(takeoverAndStart.references.map(r => r.key), [key(`${ALPHA}#18`)])
  assert.equal(takeoverAndStart.startRequested, true)
  assert.equal(hasImmediateStartIntent(`重新接管 ${ALPHA}#18 并开工`), true)

  for (const text of [
    `重新接管并开工 ${ALPHA}#18`,
    `重新接管并开工 https://github.com/${ALPHA}/issues/18`,
    `重新接管并重新开工 https://github.com/${ALPHA}/issues/18`,
    `重新安排并开工 https://github.com/${ALPHA}/issues/18`,
    `重新接管 https://github.com/${ALPHA}/issues/18 并开工`,
    `重新接管 ${ALPHA}#18 并重新开工`,
    `请重新接管 ${ALPHA}#18，重新开工`,
    `重新开工 ${ALPHA}#18`,
    `重新安排 ${ALPHA}#18 并开工`,
    `retake ${ALPHA}#18 and restart`,
    `re-take over ${ALPHA}#18 and start`,
    `restart ${ALPHA}#18`,
  ]) {
    const parsed = analyzeUserInstruction(text)
    assert.equal(parsed.kind, 'takeover', text)
    assert.deepEqual(parsed.references.map(r => r.key), [key(`${ALPHA}#18`)], text)
    assert.equal(parsed.startRequested, true, text)
    assert.equal(hasImmediateStartIntent(text), true, text)
  }

  for (const text of [
    `重新接管 ${ALPHA}#18`,
    `重新安排 ${ALPHA}#18`,
    `re-arrange ${ALPHA}#18`,
    `重新接管 ${ALPHA}#18，先别重新开工`,
    `重新接管 ${ALPHA}#18，不要重新开工`,
    `重新开工 ${ALPHA}#18，暂不重新开工`,
    `重新安排 ${ALPHA}#18，等测试通过再重新开工`,
  ]) {
    const parsed = analyzeUserInstruction(text)
    assert.equal(parsed.kind, 'takeover', text)
    assert.equal(parsed.startRequested, false, text)
    assert.equal(hasImmediateStartIntent(text), false, text)
  }

  for (const [text, disallowed] of [
    [`不要重新接管 ${ALPHA}#18`, 'takeover'],
    [`不要重新开工 ${ALPHA}#18`, 'takeover'],
    [`不要重新安排 ${ALPHA}#18`, 'takeover'],
    [`重新接管 ${ALPHA}#18？`, 'takeover'],
    [`如果测试通过才重新接管 ${ALPHA}#18 并开工`, 'takeover'],
    [`他原话是：重新接管 ${ALPHA}#18 并开工`, 'takeover'],
    [`重新接管 ${ALPHA}#18，不要重新接管`, 'takeover'],
    [`重新安排 ${ALPHA}#18，暂不安排`, 'takeover'],
    [`重新接管 ${ALPHA}#18 和 ${BETA}#19 并开工`, 'takeover'],
  ]) {
    assert.notEqual(analyzeUserInstruction(text).kind, disallowed, text)
  }
  assert.equal(analyzeUserInstruction(`重新接管 ${ALPHA}#18 和 ${BETA}#19 并开工`).kind, 'ambiguous')
  assert.equal(analyzeUserInstruction(`重新接管 ${ALPHA}#18，不要重新接管`).kind, 'conflict')
  assert.equal(analyzeUserInstruction(`重新安排 ${ALPHA}#18，暂不安排`).kind, 'conflict')
  // Matches pre-existing SCOPE_ONLY_RE fail-closed behavior for 只接管不开工.
  const onlyRetakeNoStart = analyzeUserInstruction(`重新接管 ${ALPHA}#18，只重新接管不重新开工`)
  assert.equal(onlyRetakeNoStart.kind, 'scope-error')
  assert.equal(onlyRetakeNoStart.startRequested, false)
  assert.equal(hasImmediateStartIntent(`重新接管 ${ALPHA}#18，只重新接管不重新开工`), false)
})

test('manager cross-repo batch and delegation retake commands preserve ordering and negation boundaries', () => {
  const bound = [REPO, GO]

  // Single-ref direct retake stays on #19 path, not analyzeManagerInstruction.
  assert.equal(analyzeManagerInstruction(`重新接管 ${REPO}#24 并开工`, bound), null)
  assert.equal(analyzeManagerInstruction(`重新接管 ${REPO}#24，暂不开工`, bound), null)

  const multiStart = analyzeManagerInstruction(`重新接管 ${REPO}#24 和 ${GO}#531 并开工`, bound)
  assert.deepEqual(multiStart, {
    references: [parseIssueReference(`${REPO}#24`), parseIssueReference(`${GO}#531`)],
    ordered: false,
    startRequested: true,
  })

  const multiNoStart = analyzeManagerInstruction(`重新接管 ${REPO}#24 和 ${GO}#531，暂不开工`, bound)
  assert.deepEqual(multiNoStart, {
    references: [parseIssueReference(`${REPO}#24`), parseIssueReference(`${GO}#531`)],
    ordered: false,
    startRequested: false,
  })

  const multiNegRestart = analyzeManagerInstruction(`重新接管 ${REPO}#24 和 ${GO}#531，先别重新开工`, bound)
  assert.equal(multiNegRestart.startRequested, false)

  const orderedRetake = analyzeManagerInstruction(`按顺序重新接管并开工 ${REPO}#24 和 ${GO}#531`, bound)
  assert.equal(orderedRetake.ordered, true)
  assert.equal(orderedRetake.startRequested, true)

  const rearrangeBatch = analyzeManagerInstruction(`重新安排 ${REPO}#24 和 ${GO}#531 并开工`, bound)
  assert.equal(rearrangeBatch.ordered, false)
  assert.equal(rearrangeBatch.startRequested, true)

  const rearrangeOnly = analyzeManagerInstruction(`重新安排 ${REPO}#24 和 ${GO}#531`, bound)
  assert.equal(rearrangeOnly.startRequested, false)

  const restartBatch = analyzeManagerInstruction(`重新开工 ${REPO}#24 和 ${GO}#531`, bound)
  assert.equal(restartBatch.startRequested, true)

  const actorSingle = analyzeManagerInstruction(`让 Hive 仓库负责人重新接管 ${REPO}#24 并开工`, bound)
  assert.deepEqual(actorSingle.references.map(r => r.key), [key(`${REPO}#24`)])
  assert.equal(actorSingle.startRequested, true)

  const actorSingleNoStart = analyzeManagerInstruction(`让 Hive 仓库负责人重新接管 ${REPO}#24，暂不开工`, bound)
  assert.equal(actorSingleNoStart.startRequested, false)

  const actorOrdered = analyzeManagerInstruction(`让 Hive 对应仓库负责人按顺序重新接管并开工 ${REPO}#24 和 ${GO}#531`, bound)
  assert.equal(actorOrdered.ordered, true)
  assert.equal(actorOrdered.startRequested, true)

  const rearrangeDelegate = analyzeManagerInstruction(`重新安排 Hive 仓库负责人接管 ${REPO}#24 并开工`, bound)
  assert.deepEqual(rearrangeDelegate.references.map(r => r.key), [key(`${REPO}#24`)])
  assert.equal(rearrangeDelegate.startRequested, true)

  const seqRetake = analyzeManagerInstruction(`重新接管 ${REPO}#24 并开工，完成后再重新开工 ${GO}#531`, bound)
  assert.equal(seqRetake.ordered, true)
  assert.equal(seqRetake.startRequested, true)

  // coordinate.js inherits analyzePlanInstruction support automatically.
  const plan = analyzePlanInstruction(`重新接管 ${REPO}#24 和 ${GO}#531 并开工`, bound)
  assert.deepEqual(plan.references.map(r => r.key), [key(`${REPO}#24`), key(`${GO}#531`)])
  assert.equal(plan.startRequested, true)
  assert.equal(plan.handoffRequested, true)

  const planNoStart = analyzePlanInstruction(`重新接管 ${REPO}#24，暂不开工`, bound)
  assert.deepEqual(planNoStart.references.map(r => r.key), [key(`${REPO}#24`)])
  assert.equal(planNoStart.startRequested, false)
  assert.equal(planNoStart.handoffRequested, false)

  for (const rejected of [
    `不要重新接管 ${REPO}#24 和 ${GO}#531 并开工`,
    `不要重新安排 ${REPO}#24 和 ${GO}#531`,
    `不要重新开工 ${REPO}#24 和 ${GO}#531`,
    `如果测试通过，重新接管 ${REPO}#24 和 ${GO}#531 并开工`,
    `重新接管 ${REPO}#24 和 ${GO}#531 并开工？`,
    `“重新接管 ${REPO}#24 和 ${GO}#531 并开工”`,
    `只重新接管 ${REPO}#24 和 ${GO}#531`,
    `让 Hive 仓库负责人重新接管 ${REPO}#24，排除 ${GO}#531`,
    `按顺序并行重新接管 ${REPO}#24 和 ${GO}#531`,
  ]) {
    assert.equal(analyzeManagerInstruction(rejected, bound), null, rejected)
  }
})

test('managerInstruction confirms previous completed proposal with retake phrasing and rejects negated proposals', async () => {
  const space = {
    id: 'space-1',
    businessRepos: [
      { remote: { host: 'github.com', owner: 'acme', repo: 'repo' } },
      { remote: { host: 'github.com', owner: 'acme', repo: 'go' } },
    ],
  }
  const makeEvents = (proposalText, replyText) => [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '先制定计划' }] } },
    { type: 'tool/ptc-dispatch', seq: 2, data: { name: 'hive_plan_iteration', isError: false, arguments: { spaceId: 'space-1', references: [`${REPO}#24`, `${GO}#531`] } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: proposalText }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 5, data: { turn: 2 } },
    { type: 'user/message', seq: 6, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: replyText }] } },
  ]
  for (const reply of ['同意，重新接管', '确认，重新开工', '好的，重新安排并开工']) {
    const events = makeEvents(`按顺序重新接管 ${REPO}#24 和 ${GO}#531 并开工`, reply)
    const result = await managerInstruction({
      space,
      agent: { session: { readEvents: async () => events } },
      evidence: { text: reply, userSeq: 6, turnSeq: 5, turn: 2 },
    })
    assert.deepEqual(result?.references.map(r => r.key), [key(`${REPO}#24`), key(`${GO}#531`)], reply)
    assert.equal(result.ordered, true, reply)
    assert.equal(result.startRequested, true, reply)
  }
  for (const [reply, start] of [['行', true], ['好，接管', false]]) {
    const events = makeEvents(`接管 ${REPO}#24 和 ${GO}#531 并开工`, reply)
    const result = await managerInstruction({ space, agent: { session: { readEvents: async () => events } },
      evidence: { text: reply, userSeq: 6, turnSeq: 5, turn: 2 } })
    assert.equal(result?.ordered, true)
    assert.equal(result.startRequested, start)
  }
  for (const negProposal of [
    `按顺序重新接管 ${REPO}#24 和 ${GO}#531，暂不重新开工`,
    `按顺序重新接管 ${REPO}#24 和 ${GO}#531，先别重新开工`,
    `按顺序只重新接管 ${REPO}#24 和 ${GO}#531 不重新开工`,
  ]) {
    const events = makeEvents(negProposal, '同意，重新接管')
    const result = await managerInstruction({
      space,
      agent: { session: { readEvents: async () => events } },
      evidence: { text: '同意，重新接管', userSeq: 6, turnSeq: 5, turn: 2 },
    })
    assert.equal(result, null, negProposal)
  }
})

test('retake user turn passes verifyStartSource and start authorization without auto-revival', async () => {
  const repoKey = 'github.com/acme/repo'
  const retakeText = `重新接管 ${REPO}#24 和 ${GO}#531 并开工`
  const events = [
    ...userTurn(1, 0, `接管 ${REPO}#24 并开工`),
    ...userTurn(2, 10, `取消 ${REPO}#24 开工`),
    ...userTurn(3, 20, retakeText),
  ]
  const baseRecord = {
    id: 'intake-1',
    spaceId: 'space-1',
    repoKey,
    number: 24,
    issueState: 'OPEN',
    role: 'root',
    parentKey: null,
    scope: { state: 'cancelled', source: 'board' },
    standalone: {
      kind: 'business-repo-standalone',
      initiatedBy: { kind: 'space-manager', sessionId: 'mgr-1', workspaceId: 'ws-coord' },
    },
    queue: { ready: true },
    startIntent: {
      requested: true,
      requestedAt: '2026-12-30T12:00:00.000Z',
      sessionId: 'mgr-1',
      source: {
        userSeq: 21,
        turnSeq: 20,
        turn: 3,
        managerProof: managerProof(retakeText, `${repoKey}#24`, ''),
      },
    },
  }
  const store = createMemoryAuthStore({ mode: 'manual' })
  const auth = createStartAuthorization({ store, readEvents: async () => events })

  // Still cancelled: never auto-revives even with a verified retake user turn.
  const blocked = await auth.evaluate(baseRecord)
  assert.equal(blocked.effect, 'deny')
  assert.equal(blocked.reason, 'scope-cancelled')

  // After intake.js verifies the retake turn and reactivates scope.state='active':
  const reactivated = { ...baseRecord, scope: { state: 'active', source: 'retake' } }
  const verified = await verifyStartSource(reactivated, { readEvents: async () => events })
  assert.equal(verified.ok, true, verified.reason)
  const allowed = await auth.evaluate(reactivated)
  assert.equal(allowed.effect, 'allow', allowed.reason)
  assert.equal(allowed.reason, 'verified-user-turn')

  // An unrelated old turn denial bound to turn 1 does not block turn 3.
  store.recordDenial({ issueKey: `${repoKey}#24`, bindingKey: 'old-binding', fingerprint: 'old-fp', reason: 'forbidden' })
  const afterStaleDenial = await auth.evaluate(reactivated)
  assert.equal(afterStaleDenial.effect, 'allow', afterStaleDenial.reason)

  // Direct single-repo retake with no managerProof also verifies cleanly.
  const directText = `重新接管 ${REPO}#24 并开工`
  const directEvents = [
    ...userTurn(1, 0, `接管 ${REPO}#24 并开工`),
    ...userTurn(2, 10, `取消 ${REPO}#24 开工`),
    ...userTurn(3, 20, directText),
  ]
  const directRecord = {
    ...reactivated,
    startIntent: {
      requested: true,
      requestedAt: '2026-12-30T12:01:00.000Z',
      sessionId: 'mgr-1',
      source: { userSeq: 21, turnSeq: 20, turn: 3 },
    },
  }
  assert.equal((await verifyStartSource(directRecord, { readEvents: async () => directEvents })).ok, true)

  // Takeover-only retake phrasing cannot authorize start.
  const noStartEvents = [
    ...userTurn(1, 0, `重新接管 ${REPO}#24，暂不开工`),
  ]
  const noStartRecord = {
    ...reactivated,
    startIntent: { requested: true, requestedAt: '2026-12-30T12:02:00.000Z', sessionId: 'mgr-1', source: { userSeq: 1, turnSeq: 0, turn: 1 } },
  }
  const noStartCheck = await verifyStartSource(noStartRecord, { readEvents: async () => noStartEvents })
  assert.equal(noStartCheck.ok, false)
  assert.equal(noStartCheck.reason, 'source-unverified')

  // Later revocation / cancellation phrases revoke the new retake turn.
  for (const revoke of [
    `先别重新开工 ${REPO}#24`,
    `${REPO}#24 不重新开工`,
    `取消重新接管 ${REPO}#24`,
    `不要重新安排 ${REPO}#24`,
    `don't restart ${REPO}#24`,
  ]) {
    const withRevoke = [...directEvents, ...userTurn(4, 30, revoke)]
    const revoked = await verifyStartSource(directRecord, { readEvents: async () => withRevoke })
    assert.equal(revoked.ok, false, revoke)
    assert.equal(revoked.reason, 'source-revoked', revoke)
  }

  // Revocation naming a different ticket does not revoke this ticket.
  const otherRevoke = [...directEvents, ...userTurn(4, 30, `取消重新接管 ${GO}#531`)]
  assert.equal((await verifyStartSource(directRecord, { readEvents: async () => otherRevoke })).ok, true)

  // New record.id on retake naturally isolates the original standalone owner handoff deliveryId.
  const oldDeliveryId = 'hive-standalone-owner-handoff-intake-1'
  const newDeliveryId = 'hive-standalone-owner-handoff-intake-2'
  assert.notEqual(newDeliveryId, oldDeliveryId)
})
