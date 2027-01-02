import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { createHiveCatalog } from '../../plugin/dsh-ghost-hive/lib/tool-catalog.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createOwnerArrangement, assessSharedPartCoordination, findConflictingSharedPartWriters } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { executeOwnerArrange, coordinationPlanStepId, renderOwnerArrangementResult } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-service.js'
import { executeOwnerQueryRepoIssues, findSameRepoActiveIssues, extractPlanSummary } from '../../plugin/dsh-ghost-hive/lib/owner/repo-issues.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { prepareIssuePlan, parseIssuePlan, planSyncWorkKey } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { executeSyncIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'

const realExec = promisify(execFile)
import { createUserModuleFixture, savePlanBaseline } from '../fixtures/user-module-coordination.mjs'

function createFakePlanSync(f, { handler = null } = {}) {
  const calls = []
  const remoteComments = new Map()
  async function syncIssuePlan(args) {
    calls.push(structuredClone({
      reference: args.reference,
      action: args.action,
      expectedCommentDigest: args.expectedCommentDigest ?? null,
      basePlan: args.basePlan ?? null,
      plan: args.plan,
      record: args.record ?? null,
    }))
    if (typeof handler === 'function') {
      const override = await handler(args, { calls, remoteComments })
      if (override !== undefined) return override
    }
    const ref = parseIssueReference(args.reference)
    const prepared = prepareIssuePlan(ref, args.plan)
    const existing = remoteComments.get(ref.key)
    if (existing && args.expectedCommentDigest && existing.digest !== args.expectedCommentDigest) {
      return {
        status: 'needs-decision',
        wrote: false,
        verified: false,
        ref,
        gap: { code: 'plan-conflict', message: '计划评论已被并发编辑，已保留双方内容。' },
        conflicts: [{ scope: 'plan', field: 'markdown', reason: 'remote digest mismatch' }],
      }
    }
    savePlanBaseline({
      workRecordStore: f.workRecordStore,
      spaceId: f.space.id,
      repo: f.repo,
      number: ref.number,
      planInput: args.plan,
      status: 'verified',
      sessionId: args.agent?.session?.id ?? 'session-owner-1',
    })
    const comment = { rawId: `comment-${ref.number}`, url: `${ref.url}#issuecomment-${ref.number}`, digest: prepared.digest, markdown: prepared.markdown }
    remoteComments.set(ref.key, comment)
    return { status: 'verified', wrote: true, verified: true, ref, comment: { rawId: comment.rawId, url: comment.url, digest: comment.digest }, plan: prepared }
  }
  return { syncIssuePlan, calls, remoteComments }
}

function seedLoginAndAuthExtensions(f) {
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录',
    children: [{ number: 101, title: '实现登录' }],
    sessionId: 'session-manager-a',
  })
  f.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '协调主单 B：密码与邮箱',
    children: [
      { number: 201, title: '实现重置密码' },
      { number: 202, title: '实现绑定邮箱' },
    ],
    sessionId: 'session-manager-a',
  })
  f.savePlan({
    number: 101,
    planInput: {
      goal: '登录与共享会话',
      steps: [{ id: 's1', status: 'in_progress', title: '实现登录流程 · 范围：src/auth/login.js, src/auth/session.js' }],
    },
  })
  f.savePlan({
    number: 201,
    planInput: {
      goal: '重置密码流程',
      steps: [{ id: 'r1', status: 'pending', title: '实现重置密码 · 范围：src/auth/reset-password.js, src/auth/session.js' }],
    },
  })
  f.savePlan({
    number: 202,
    planInput: {
      goal: '绑定邮箱流程',
      steps: [{ id: 'e1', status: 'pending', title: '实现绑定邮箱 · 范围：src/auth/bind-email.js, src/auth/session.js' }],
    },
  })
}

function baseDeps(f, syncIssuePlan) {
  return {
    listSpaces: opts => f.hiveStore.listSpaces(opts),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
    agent: f.ownerAgent(),
    ...(syncIssuePlan ? { syncIssuePlan } : {}),
  }
}

test('concurrent writer claims in both arrival orders allow only one writer while consumer continues independent steps', async t => {
  for (const order of ['login-first', 'reset-first']) {
    const f = createUserModuleFixture(t)
    seedLoginAndAuthExtensions(f)
    const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
    const fullKey = n => `${f.repo.repoKey}#${n}`
    let releaseFirst
    const firstEntered = new Promise(resolve => { releaseFirst = resolve })
    let holdFirst = true
    let resolveGate
    const gate = new Promise(resolve => { resolveGate = resolve })
    const fakeSync = createFakePlanSync(f, {
      handler: async () => {
        if (holdFirst) {
          holdFirst = false
          releaseFirst()
          await gate
        }
        return undefined
      },
    })
    const reqLogin = () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(100),
      tickets: [{
        reference: refText(101),
        coordination: [{
          part: 'src/auth/session.js',
          mode: 'single-writer',
          writer: refText(101),
          independentWork: '登录界面与提交',
          doNotModify: ['src/auth/reset-password.js'],
          resumeWhen: '完成 session 契约提交后通知使用方',
          reason: '登录已在修改会话生成逻辑',
        }],
      }],
    })
    const reqReset = () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{
          part: 'src/auth/session.js',
          mode: 'single-writer',
          writer: refText(201),
          independentWork: '重置密码校验与邮件模板',
          reason: '尝试接管共享会话修改权',
        }],
      }],
    })
    const p1 = order === 'login-first' ? reqLogin() : reqReset()
    await firstEntered
    const p2 = order === 'login-first' ? reqReset() : reqLogin()
    // Give p2 a tick to hit the repo lock before releasing p1.
    await new Promise(resolve => setTimeout(resolve, 25))
    resolveGate()
    const [r1, r2] = await Promise.allSettled([p1, p2])
    assert.equal(r1.status, 'fulfilled', `first (${order}) must succeed`)
    assert.equal(r2.status, 'rejected', `second (${order}) must fail closed on writer conflict`)
    assert.equal(r2.reason.code, 'SHARED_PART_WRITER_CONFLICT')

    const winnerNum = order === 'login-first' ? 101 : 201
    const loserNum = order === 'login-first' ? 201 : 101
    const loserRoot = order === 'login-first' ? 200 : 100
    assert.equal(f.arrangementStore.getByRoot(fullKey(loserRoot)), null, 'losing arrangement must not be saved')

    // Arrange loser as consumer referencing the winner: its independent work stays dispatchable!
    const consumer = await executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(loserRoot),
      tickets: [{
        reference: refText(loserNum),
        coordination: [{
          part: 'src/auth/session.js',
          mode: 'single-writer',
          writer: refText(winnerNum),
          independentWork: loserNum === 201 ? '重置密码独立校验' : '登录表单独立步骤',
          doNotModify: ['src/auth/session.js'],
          resumeWhen: `等待 ${refText(winnerNum)} 完成共享 session 逻辑提交后接续`,
          reason: '遵守已生效分工，仅引用结论并继续独立部分',
        }],
      }],
    })
    const consumerTicket = consumer.arrangement.tickets.find(item => item.key === fullKey(loserNum))
    assert.equal(consumerTicket.state, 'dispatchable', 'consumer independent work must proceed')
    assert.equal(consumerTicket.coordination[0].writer, fullKey(winnerNum))

    // Verify writer plan comment carries decision; consumer plan comment only references writer via link.
    const writerPlan = f.workRecordStore.get(fullKey(winnerNum), planSyncWorkKey(f.space.id, fullKey(winnerNum)))
    const consumerPlan = f.workRecordStore.get(fullKey(loserNum), planSyncWorkKey(f.space.id, fullKey(loserNum)))
    assert.ok(writerPlan?.baseline?.plan?.markdown.includes('src/auth/session.js'))
    assert.ok(writerPlan?.baseline?.plan?.markdown.includes('范围：src/auth/session.js'))
    const parsedConsumer = parseIssuePlan(consumerPlan.baseline.plan.markdown, fullKey(loserNum))
    const refStep = parsedConsumer.steps.find(step => step.id.startsWith('coord-'))
    assert.ok(refStep, 'consumer plan must contain coordination reference step')
    assert.equal(refStep.link, refText(winnerNum))
    assert.match(refStep.title, /暂不改：src\/auth\/session\.js/)
    assert.match(refStep.title, /下一步：/)
  }
})

test('same-root siblings enforce single-writer and support parallel, contract-parallel, and wait-step without whole-ticket dependency', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  // Two siblings under #200 both claiming single-writer for the same named rule across different files.
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [
        { reference: refText(201), coordination: [{ part: 'rule:session-expiry', mode: 'single-writer', writer: refText(201), reason: '修改过期规则' }] },
        { reference: refText(202), coordination: [{ part: 'rule:session-expiry', mode: 'single-writer', writer: refText(202), reason: '也修改过期规则' }] },
      ],
    }),
    error => error.code === 'SHARED_PART_WRITER_CONFLICT',
  )
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null)

  // Owner verifies: #201 keeps rule:session-expiry with contract-parallel/wait-step; #202 uses parallel for distinct logic in same file.
  const arranged = await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(200),
    tickets: [
      {
        reference: refText(201),
        coordination: [
          { part: 'rule:session-expiry', mode: 'single-writer', writer: refText(201), reason: '负责过期规则' },
          { part: 'src/auth/session.js', mode: 'parallel', reason: '同文件不同函数，已核实无重叠' },
        ],
      },
      {
        reference: refText(202),
        coordination: [
          { part: 'rule:session-expiry', mode: 'wait-step', waitFor: refText(201), waitStep: '接入过期规则', independentWork: '邮箱格式校验与绑定接口', doNotModify: ['src/auth/session.js'], resumeWhen: '等待 #201 过期规则合入' },
          { part: 'src/auth/session.js', mode: 'parallel', reason: '只新增 email claim 导出函数' },
        ],
      },
    ],
  })
  const t202 = arranged.arrangement.tickets.find(item => item.key === fullKey(202))
  assert.equal(t202.state, 'dispatchable', 'wait-step must not turn into a whole-ticket dependency')
  assert.deepEqual(t202.after, [], 'wait-step must not add a whole-ticket after link')
  assert.equal(arranged.sameRepoActiveAll.items.some(item => item.issueKey === fullKey(101)), true)
  const rendered = renderOwnerArrangementResult(arranged)
  assert.match(rendered, /共享部分协调/)
  assert.match(rendered, /rule:session-expiry/)
})

test('overlap assessment flags suspected overlaps and unknown peers as needs-verification without auto whole-ticket dependency', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '登录',
    children: [{ number: 101, title: '实现登录' }],
  })
  f.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '重置密码',
    children: [{ number: 201, title: '实现重置密码' }],
  })
  // #101 has no plan baseline, and #201 shares src/auth/session.js in dirty worktree.
  f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    files: { 'src/auth/session.js': 'export function createSession() { return 2 }\n' },
  })
  f.savePlan({
    number: 201,
    planInput: {
      goal: '重置密码',
      steps: [{ id: 's1', status: 'pending', title: '修改会话 · 范围：src/auth/session.js' }],
    },
  })
  const active = await findSameRepoActiveIssues({
    repoKey: f.repo.repoKey,
    workspacePath: f.repoPath,
    spaces: f.hiveStore.listSpaces({ includeArchived: true }),
    excludeIssueKeys: [`${f.repo.repoKey}#200`],
    intakeStore: f.intakeStore,
    arrangementStore: f.arrangementStore,
    executionStore: f.executionStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
  })
  const assessment = assessSharedPartCoordination({
    targetTickets: [{ key: `${f.repo.repoKey}#201`, coordination: [] }],
    activeIssues: active.items,
    allArrangements: [],
    repoKey: f.repo.repoKey,
    repoKeys: [f.repo.repoKey],
  })
  const overlap = assessment.items.find(item => item.peerIssueKey === `${f.repo.repoKey}#101`)
  assert.ok(overlap, 'must detect overlap against #101 dirty uncommitted file')
  assert.equal(overlap.status, 'needs-verification')
  assert.equal(overlap.autoWholeTicketDependency, false)
  assert.ok(overlap.overlappingParts.includes('src/auth/session.js'))
  assert.ok(overlap.suggestedModes.includes('contract-parallel'))
  assert.ok(overlap.suggestedModes.includes('wait-step'))
})

test('writer handoff requires explicit handoffFrom, quiescence, and clean worktree before transferring ownership and keeping history', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  const wt101 = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    files: { 'src/auth/session.js': 'export const dirty = true\n' },
  })
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101.wtRecord.id,
    status: 'active',
  })

  await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '登录先写' }],
    }],
  })

  // 1) Missing handoffFrom -> rejected
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), reason: '无交接声明抢写权' }],
      }],
    }),
    error => error.code === 'SHARED_PART_WRITER_CONFLICT',
  )

  // 2) Old writer still holds seat -> rejected
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '试图交接' }],
      }],
    }),
    error => error.code === 'SHARED_PART_WRITER_NOT_SETTLED',
  )

  // 3) Old writer settled but worktree still has uncommitted changes -> rejected with dirty file list
  f.executionStore.update(exec101.id, rec => {
    rec.seats = rec.seats.map(seat => ({ ...seat, status: 'released', releasedAt: '2026-12-25T02:00:00.000Z', releaseReason: 'settled', releaseCount: 1 }))
    rec.deliveries = [{ id: 'd101', sessionId: 'session-exec-login', status: 'observed', endKind: 'completed', endSeq: 12, requestedAt: '2026-12-25T01:00:00.000Z', observedAt: '2026-12-25T02:00:00.000Z' }]
    rec.status = 'settled'
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '核对未交付差异' }],
      }],
    }),
    error => error.code === 'SHARED_PART_UNCOMMITTED_CHANGES' && /src\/auth\/session\.js/.test(error.message),
  )

  // 4) Commit/clean old writer worktree -> handoff succeeds, preserves history, and updates both plans.
  f.git(wt101.wtPath, ['add', 'src/auth/session.js'])
  f.git(wt101.wtPath, ['commit', '-m', 'finish login session changes'])
  const handedOff = await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(200),
    tickets: [{
      reference: refText(201),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '登录已提交停改，交接给重置密码' }],
    }],
  })
  assert.equal(handedOff.created, true)
  assert.equal(handedOff.handoffs.length, 1)
  assert.equal(handedOff.handoffs[0].fromWriter, fullKey(101))
  assert.equal(handedOff.handoffs[0].toWriter, fullKey(201))
  assert.equal(handedOff.handoffs[0].uncommittedCount, 0)
  const oldArr = f.arrangementStore.getByRoot(fullKey(100))
  const oldCoord = oldArr.tickets.find(item => item.key === fullKey(101)).coordination[0]
  assert.equal(oldCoord.writer, fullKey(201), 'previous writer arrangement must reflect new owner')
  assert.ok(oldArr.decisions.some(d => d.type === 'shared-part-handoff'), 'handoff history must be preserved on old arrangement')
  assert.ok(handedOff.arrangement.decisions.some(d => d.type === 'shared-part-handoff'), 'handoff history must be recorded on new arrangement')
  assert.ok(fakeSync.calls.some(call => call.reference === refText(101) && call.record?.category === 'plan_adjustment'))
})

test('plan sync conflict, permission denial, and missing syncIssuePlan preserve original arrangement without silent overwrite', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  // Initial baseline arrangement on #100
  const initial = await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '初始负责' }],
    }],
  })
  const rev1 = f.arrangementStore.getByRoot(fullKey(100))
  assert.equal(initial.arrangement.revision, 1)

  // 1) Missing syncIssuePlan when modifying coordination -> fail closed
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, undefined),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'parallel', reason: '口头结论不得生效' }],
      }],
    }),
    error => error.code === 'PLAN_SYNC_REQUIRED',
  )
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null)

  // 2) Permission denied on plan comment -> fail closed, original arrangement preserved
  const forbiddenSync = createFakePlanSync(f, {
    handler: async () => ({
      status: 'needs-decision',
      wrote: false,
      verified: false,
      gap: { code: 'permission-denied', message: '无权评论该 Issue' },
    }),
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, forbiddenSync.syncIssuePlan),
      reference: refText(100),
      adjustments: [{
        reference: refText(101),
        coordination: [{ part: 'src/auth/session.js', mode: 'contract-parallel', contract: 'v2', reason: '尝试改分工' }],
      }],
    }),
    error => error.code === 'PLAN_COMMENT_FORBIDDEN',
  )
  assert.deepEqual(f.arrangementStore.getByRoot(fullKey(100)), rev1)

  // 3) Concurrent plan edit conflict -> fail closed, original arrangement preserved
  const conflictSync = createFakePlanSync(f, {
    handler: async () => ({
      status: 'needs-decision',
      wrote: false,
      verified: false,
      gap: { code: 'plan-conflict', message: '远端计划评论已变更' },
      conflicts: [{ scope: 'step', field: 'title', reason: 'external edit' }],
    }),
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, conflictSync.syncIssuePlan),
      reference: refText(100),
      adjustments: [{
        reference: refText(101),
        coordination: [{ part: 'src/auth/session.js', mode: 'contract-parallel', contract: 'v3', reason: '并发编辑测试' }],
      }],
    }),
    error => error.code === 'PLAN_SYNC_CONFLICT',
  )
  assert.deepEqual(f.arrangementStore.getByRoot(fullKey(100)), rev1)

  // 4) Writer sync succeeds then consumer sync fails -> arrangement still NOT committed and partial write reported
  let callIndex = 0
  const partialSync = createFakePlanSync(f, {
    handler: async (args) => {
      callIndex += 1
      if (callIndex === 2) {
        return { status: 'needs-decision', wrote: false, verified: false, gap: { code: 'plan-conflict', message: '使用方计划冲突' } }
      }
      return undefined
    },
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, partialSync.syncIssuePlan),
      reference: refText(200),
      tickets: [
        { reference: refText(201), coordination: [{ part: 'src/auth/reset-password.js', mode: 'single-writer', writer: refText(201), reason: '负责方' }] },
        { reference: refText(202), coordination: [{ part: 'src/auth/reset-password.js', mode: 'single-writer', writer: refText(201), doNotModify: ['src/auth/reset-password.js'], independentWork: '邮箱界面', reason: '使用方' }] },
      ],
    }),
    error => error.code === 'PLAN_SYNC_CONFLICT' && Array.isArray(error.writtenPlans) && error.writtenPlans.length === 1,
  )
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null)
})

test('new owner session recovers shared coordination state from persisted stores and repo-issues query', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), doNotModify: ['src/auth/reset-password.js'], resumeWhen: '接口稳定后交接', reason: '登录独占修改' }],
    }],
  })
  // Simulate session switch to a brand new owner session.
  f.workspace.sessionIds.push('session-owner-2')
  f.hiveStore.replaceOwnerSession({ spaceId: f.space.id, sessionId: 'session-owner-2', expectedSessionId: 'session-owner-1' })
  const reloadedArr = openOwnerArrangementStore(path.join(f.stateDir, 'owner-arrangements.json'))
  const recovered = await executeOwnerQueryRepoIssues({
    listSpaces: opts => f.hiveStore.listSpaces(opts),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    arrangementStore: reloadedArr,
    executionStore: f.executionStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
    agent: f.agent('session-owner-2', f.repoPath),
    reference: refText(201),
  })
  const peer = recovered.items.find(item => item.issueKey === fullKey(101))
  assert.ok(peer?.arrangement?.coordination?.length === 1)
  assert.equal(peer.arrangement.coordination[0].writer, fullKey(101))
  assert.equal(peer.arrangement.coordination[0].part, 'src/auth/session.js')
})

test('capacity scheduler lets consumer proceed and blocks corrupted dual single-writer claims from double dispatch', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const fullKey = n => `${f.repo.repoKey}#${n}`
  f.arrangementStore.put(createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    rootKey: fullKey(100),
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    tickets: [{
      key: fullKey(101),
      title: '实现登录',
      role: 'child',
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: fullKey(101) }],
    }],
  }))
  f.arrangementStore.put(createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    rootKey: fullKey(200),
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    tickets: [{
      key: fullKey(201),
      title: '实现重置密码',
      role: 'child',
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: fullKey(101), doNotModify: ['src/auth/session.js'], independentWork: '校验逻辑' }],
    }],
  }))
  const dispatched = []
  const makeService = () => createCapacityService({ get: () => undefined }, {
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    store: f.hiveStore,
    arrangementStore: f.arrangementStore,
  }, {
    capacity: 4,
    capacityResolveSpace: id => f.hiveStore.getSpace(id),
    capacityResumeOverride: () => null,
    capacitySpaceLifecycle: () => 'active',
    capacityDispatchOverride: async ({ entry }) => {
      dispatched.push(entry.key)
      return { sessionId: `s-${entry.number}`, seats: [] }
    },
  }).capacityService

  const normal = await makeService().tick()
  assert.ok(normal.granted.includes(fullKey(101)))
  assert.ok(normal.granted.includes(fullKey(201)), 'consumer independent work must dispatch in parallel')

  // Simulate externally corrupted dual-writer store state: scheduler must fail closed!
  dispatched.length = 0
  const arr200 = f.arrangementStore.getByRoot(fullKey(200))
  arr200.tickets[1].coordination[0].writer = fullKey(201)
  arr200.revision += 1
  f.arrangementStore.put(arr200, { expectedRevision: 1 })
  const blocked = await makeService().tick()
  assert.equal(blocked.granted.includes(fullKey(101)), false)
  assert.equal(blocked.granted.includes(fullKey(201)), false)
  assert.ok(blocked.skipped.some(item => item.key === fullKey(101) && item.reason === 'shared-part-writer-conflict'))
  assert.ok(blocked.skipped.some(item => item.key === fullKey(201) && item.reason === 'shared-part-writer-conflict'))
})

test('plugin wires hive_owner_arrange_tasks with coordination parameter and syncIssuePlan', async t => {
  const prevProfileDir = process.env.DSH_PROFILE_DIR
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    if (prevProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prevProfileDir
  })
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-arrange-coord-tool-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const captured = []
  let catalogSource = null
  const noop = () => {}
  const stubs = {
    tools: { include: s => { catalogSource = s }, register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: () => undefined, list: () => [] },
    sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, effect: noop,
    reflect: { provide: noop },
    [Context.services]: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  const allTools = catalogSource ? catalogSource.getAll() : captured
  const tool = allTools.find(item => item.name === 'hive_owner_arrange_tasks')
  assert.ok(tool, 'hive_owner_arrange_tasks must be registered')
  const ticketsDesc = tool.parameters?.tickets?.description ?? tool.parameters?.properties?.tickets?.description ?? tool.inputSchema?.properties?.tickets?.description ?? ''
  assert.match(ticketsDesc, /coordination/)
  const catalog = createHiveCatalog({ include() {} }, () => 'owner')
  assert.ok(catalog)
})

function createMockGitHubTransport({ viewer = 'fixture-bot' } = {}) {
  let nextId = 3000
  const gh = {
    viewer,
    repos: {},
    issues: new Map(),
    posts: 0,
    patches: 0,
    planPosts: new Map(),
    planPatches: new Map(),
    bodyEdits: 0,
    calls: [],
    addRepo(slug, settings = {}) {
      const [owner, repo] = slug.split('/')
      gh.repos[slug] = { full_name: slug, owner: { login: owner }, name: repo, archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false }, ...settings }
    },
    addIssue(ref, { body = '原始需求正文：不得修改。', comments = [], locked = false, title = '测试工单' } = {}) {
      gh.issues.set(ref.key, { body, locked, title, number: ref.number, url: `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`, comments: [] })
      for (const c of comments) gh.addComment(ref.key, c)
    },
    addComment(key, { author = viewer, body, createdAt = '2026-12-29T01:00:00Z' }) {
      const issue = gh.issues.get(key)
      const id = nextId++
      const slug = key.slice(key.indexOf('/') + 1).replace(/#\d+$/, '')
      const number = Number(key.slice(key.lastIndexOf('#') + 1))
      const comment = { id, author, body, createdAt, url: `https://github.com/${slug}/issues/${number}#issuecomment-${id}` }
      issue.comments.push(comment)
      return structuredClone(comment)
    },
    async exec(cmd, args = [], opts = {}) {
      if (cmd !== 'gh') return realExec(cmd, args, { ...opts, env: { ...(opts?.env ?? process.env), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
      gh.calls.push([...args])
      if (args[0] === 'issue' && args[1] === 'edit') {
        gh.bodyEdits += 1
        throw Object.assign(new Error('forbidden body edit'), { code: 9 })
      }
      if (args[0] === 'api' && args.includes('user')) {
        return { stdout: gh.viewer + '\n' }
      }
      if (args[0] === 'api' && args.includes('PATCH')) {
        const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')
        const m = /^repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(endpoint)
        if (!m) { gh.bodyEdits += 1; throw Object.assign(new Error('bad patch'), { code: 9 }) }
        const commentId = Number(m[2])
        const payload = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'))
        gh.patches += 1
        let hit = null
        let hitKey = null
        for (const [k, issue] of gh.issues.entries()) {
          const c = issue.comments.find(item => Number(item.id) === commentId)
          if (c) { hit = c; hitKey = k; break }
        }
        if (!hit) throw Object.assign(new Error('missing comment'), { code: 4 })
        hit.body = payload.body
        if (payload.body.includes('ghost-hive-issue-plan')) {
          gh.planPatches.set(hitKey, (gh.planPatches.get(hitKey) ?? 0) + 1)
        }
        return { stdout: JSON.stringify({ id: commentId, html_url: hit.url, user: { login: hit.author }, body: hit.body }) }
      }
      if (args[0] === 'api') {
        const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')
        const parts = endpoint.slice(6).split('/')
        const slug = parts.slice(0, 2).join('/')
        const tail = parts.slice(2).join('/')
        const repo = gh.repos[slug]
        if (!repo) throw Object.assign(new Error('repo missing'), { code: 4 })
        if (tail === '') return { stdout: JSON.stringify(repo) }
        const match = /^issues\/(\d+)(\/comments)?(?:\?.*)?$/.exec(tail)
        if (!match) throw Object.assign(new Error('bad endpoint'), { code: 2 })
        const key = `github.com/${slug}#${Number(match[1])}`
        const issue = gh.issues.get(key)
        if (!issue) throw Object.assign(new Error('issue missing'), { code: 4 })
        if (match[2]) {
          const all = issue.comments.map(c => ({
            id: c.id,
            url: `https://api.github.com/repos/${slug}/issues/comments/${c.id}`,
            html_url: c.url,
            user: { login: c.author },
            body: c.body,
            created_at: c.createdAt,
            updated_at: c.createdAt,
          }))
          return { stdout: JSON.stringify([all]) }
        }
        return {
          stdout: JSON.stringify({
            number: issue.number,
            url: `https://api.github.com/repos/${slug}/issues/${issue.number}`,
            html_url: issue.url,
            state: 'open',
            title: issue.title,
            locked: issue.locked,
            body: issue.body,
            comments: issue.comments.length,
          }),
        }
      }
      if (args[0] === 'issue' && args[1] === 'comment') {
        const number = Number(args[2])
        const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\.com\//, '')
        const key = `github.com/${slug}#${number}`
        const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')
        gh.posts += 1
        const comment = gh.addComment(key, { author: gh.viewer, body })
        if (body.includes('ghost-hive-issue-plan')) {
          gh.planPosts.set(key, (gh.planPosts.get(key) ?? 0) + 1)
        }
        return { stdout: comment.url + '\n' }
      }
      throw new Error('unexpected fake gh: ' + args.join(' '))
    },
  }
  return gh
}

test('clearing or partially removing single-writer requires quiescence/clean worktree and cancels stale plan steps without losing other steps', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  const wt101 = f.createTicketWorktree({
    number: 101,
    branch: 'hive/101-login',
    files: { 'src/auth/session.js': 'export const wip = true\n' },
  })
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101.wtRecord.id,
    status: 'active',
  })

  await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [
        { part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '独占 session' },
        { part: 'rule:token-ttl', mode: 'single-writer', writer: refText(101), reason: '独占过期规则' },
      ],
    }],
  })

  // Clearing while writer #101 is still active must fail closed.
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(100),
      adjustments: [{ reference: refText(101), coordination: [] }],
      note: '尝试在途清空',
    }),
    error => error.code === 'SHARED_PART_WRITER_NOT_SETTLED',
  )

  // Settling with dirty uncommitted changes must still block withdrawal.
  f.executionStore.update(exec101.id, rec => {
    rec.seats = rec.seats.map(seat => ({ ...seat, status: 'released', releasedAt: '2026-12-25T02:00:00.000Z', releaseReason: 'settled', releaseCount: 1 }))
    rec.deliveries = [{ id: 'd101', sessionId: 'session-exec-login', status: 'observed', endKind: 'completed', endSeq: 12, requestedAt: '2026-12-25T01:00:00.000Z', observedAt: '2026-12-25T02:00:00.000Z' }]
    rec.status = 'settled'
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(100),
      adjustments: [{ reference: refText(101), coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '保留 session' }] }],
      note: '部分撤销过期规则',
    }),
    error => error.code === 'SHARED_PART_UNCOMMITTED_CHANGES',
  )

  // Clean worktree: partial removal cancels rule:token-ttl, keeps session.js and original step s1 intact.
  f.git(wt101.wtPath, ['add', 'src/auth/session.js'])
  f.git(wt101.wtPath, ['commit', '-m', 'finish wip'])
  const partial = await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    adjustments: [{ reference: refText(101), coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '保留 session' }] }],
    note: '撤销过期规则修改权',
  })
  assert.equal(partial.releases.length, 1)
  assert.equal(partial.releases[0].part, 'rule:token-ttl')
  const planAfterPartial = f.workRecordStore.get(fullKey(101), planSyncWorkKey(f.space.id, fullKey(101)))
  const parsedPartial = parseIssuePlan(planAfterPartial.baseline.plan.markdown, fullKey(101))
  assert.ok(parsedPartial.steps.some(s => s.id === 's1'), 'unrelated step s1 must be preserved')
  const ttlStep = parsedPartial.steps.find(s => s.id === coordinationPlanStepId('rule:token-ttl'))
  assert.equal(ttlStep?.status, 'cancelled')
  assert.match(ttlStep?.title ?? '', /已撤销共享分工：rule:token-ttl/)
  assert.doesNotMatch(ttlStep?.title ?? '', /范围：/)
  assert.ok(parsedPartial.steps.some(s => s.id === coordinationPlanStepId('src/auth/session.js') && s.status === 'in_progress'))
  assert.ok(partial.arrangement.decisions.some(d => d.type === 'shared-part-release'))

  // Full clear: coordination: [] cancels session.js step and removes active 范围 from extractPlanSummary.
  const cleared = await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    adjustments: [{ reference: refText(101), coordination: [] }],
    note: '全部清空分工',
  })
  assert.equal(cleared.releases.length, 1)
  assert.equal(cleared.releases[0].part, 'src/auth/session.js')
  const planAfterClear = f.workRecordStore.get(fullKey(101), planSyncWorkKey(f.space.id, fullKey(101)))
  const parsedClear = parseIssuePlan(planAfterClear.baseline.plan.markdown, fullKey(101))
  assert.ok(parsedClear.steps.some(s => s.id === 's1'), 'unrelated step s1 must still be preserved after full clear')
  const sessionStep = parsedClear.steps.find(s => s.id === coordinationPlanStepId('src/auth/session.js'))
  assert.equal(sessionStep?.status, 'cancelled')
  assert.doesNotMatch(sessionStep?.title ?? '', /范围：|暂不改：/)
  const clearSummary = extractPlanSummary(planAfterClear, fullKey(101))
  assert.ok(clearSummary.declaredScope.includes('src/auth/session.js'), 'original step s1 scope still visible')
  assert.ok(fakeSync.calls.at(-1)?.record?.summary?.includes('已撤销原指定单一修改方分工'))
})

test('partial multi-ticket plan sync failure records durable hold blocking scheduler dispatch until full re-sync succeeds', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`

  let failConsumer = true
  const partialSync = createFakePlanSync(f, {
    handler: async args => {
      if (failConsumer && args.reference === refText(202)) {
        return { status: 'needs-decision', wrote: false, verified: false, gap: { code: 'plan-conflict', message: '使用方计划冲突' } }
      }
      return undefined
    },
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, partialSync.syncIssuePlan),
      reference: refText(200),
      tickets: [
        { reference: refText(201), coordination: [{ part: 'src/auth/reset-password.js', mode: 'single-writer', writer: refText(201), reason: '负责方' }] },
        { reference: refText(202), coordination: [{ part: 'src/auth/reset-password.js', mode: 'single-writer', writer: refText(201), doNotModify: ['src/auth/reset-password.js'], independentWork: '邮箱界面', reason: '使用方' }] },
      ],
    }),
    error => error.code === 'PLAN_SYNC_CONFLICT' && error.writtenPlans.length === 1,
  )
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null)
  assert.equal(f.arrangementStore.listCoordinationSyncHolds().length, 1)

  const makeService = () => createCapacityService({ get: () => undefined }, {
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    store: f.hiveStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
  }, {
    capacity: 4,
    capacityResolveSpace: id => f.hiveStore.getSpace(id),
    capacityResumeOverride: () => null,
    capacitySpaceLifecycle: () => 'active',
    capacityDispatchOverride: async ({ entry }) => ({ sessionId: `s-${entry.number}`, seats: [] }),
  }).capacityService

  // Even though #200 has no saved arrangement yet, the durable sync hold MUST block #201 and #202.
  const blocked = await makeService().tick()
  assert.equal(blocked.granted.includes(fullKey(201)), false)
  assert.equal(blocked.granted.includes(fullKey(202)), false)
  assert.ok(blocked.skipped.some(item => item.key === fullKey(201) && item.reason === 'coordination-sync-incomplete'))
  assert.ok(blocked.skipped.some(item => item.key === fullKey(202) && item.reason === 'coordination-sync-incomplete'))

  // Re-running after resolving the conflict clears the hold and allows normal dispatch.
  failConsumer = false
  await executeOwnerArrange({
    ...baseDeps(f, partialSync.syncIssuePlan),
    reference: refText(200),
    tickets: [
      { reference: refText(201), coordination: [{ part: 'src/auth/reset-password.js', mode: 'single-writer', writer: refText(201), reason: '负责方' }] },
      { reference: refText(202), coordination: [{ part: 'src/auth/reset-password.js', mode: 'single-writer', writer: refText(201), doNotModify: ['src/auth/reset-password.js'], independentWork: '邮箱界面', reason: '使用方' }] },
    ],
  })
  assert.equal(f.arrangementStore.listCoordinationSyncHolds().length, 0)
  const resumed = await makeService().tick()
  assert.ok(resumed.granted.includes(fullKey(201)))
  assert.ok(resumed.granted.includes(fullKey(202)))
})

test('same physical repository aliases share mutex, writer uniqueness check, and scheduler conflict blocking', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const aliasRepo = 'workspace:ws-alias'
  const aliasKey = n => `${aliasRepo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`

  // Link workspace:ws-alias and github.com/acme-org/user-service to the exact same physical git repoIdentity.
  f.createTicketWorktree({ number: 101, branch: 'hive/101-main' })
  f.worktreeStore.register({
    spaceId: f.space.id,
    repoKey: aliasRepo,
    number: 501,
    path: f.repoPath,
    repoIdentity: f.repoIdentity,
    branch: 'hive/501-alias',
    baseRef: f.repo.devBranch,
    baseCommit: f.baseCommit,
    status: 'ready',
    initialization: { status: 'done' },
  })

  // Seed an existing arrangement under workspace:ws-alias holding single-writer for src/auth/session.js.
  f.arrangementStore.put(createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: aliasRepo,
    rootKey: aliasKey(500),
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    tickets: [{
      key: aliasKey(501),
      title: '别名单',
      role: 'child',
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: aliasKey(501) }],
    }],
  }))

  // Attempting to claim single-writer from github.com/acme-org/user-service must be rejected via repoIdentity alias set!
  const fakeSync = createFakePlanSync(f)
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), reason: '不同别名尝试双写' }],
      }],
    }),
    error => error.code === 'SHARED_PART_WRITER_CONFLICT',
  )
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null)

  // Corrupted dual single-writer across aliases must also be caught by findConflictingSharedPartWriters and capacity scheduler.
  f.arrangementStore.put(createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    rootKey: fullKey(200),
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    tickets: [{
      key: fullKey(201),
      title: '实现重置密码',
      role: 'child',
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: fullKey(201) }],
    }],
  }))
  const directConflicts = findConflictingSharedPartWriters(f.arrangementStore.list(), {
    repoKey: f.repo.repoKey,
    repoKeys: [f.repo.repoKey, aliasRepo],
    ticketKey: fullKey(201),
  })
  assert.equal(directConflicts.length, 1)
  const svc = createCapacityService({ get: () => undefined }, {
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    store: f.hiveStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
  }, {
    capacity: 4,
    capacityResolveSpace: id => f.hiveStore.getSpace(id),
    capacityResumeOverride: () => null,
    capacitySpaceLifecycle: () => 'active',
    capacityDispatchOverride: async ({ entry }) => ({ sessionId: `s-${entry.number}`, seats: [] }),
  }).capacityService
  const tick = await svc.tick()
  assert.equal(tick.granted.includes(fullKey(201)), false)
  assert.ok(tick.skipped.some(item => item.key === fullKey(201) && item.reason === 'shared-part-writer-conflict'))
})

test('real executeSyncIssuePlan and workRecordStore integration verifies create, update, withdraw, handoff, permission denial, and partial conflict hold', async t => {
  const f = createUserModuleFixture(t)
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录',
    children: [{ number: 101, title: '实现登录' }],
    sessionId: 'session-manager-a',
  })
  f.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '协调主单 B：重置密码',
    children: [{ number: 201, title: '实现重置密码' }],
    sessionId: 'session-manager-a',
  })
  const wt101 = f.createTicketWorktree({ number: 101, branch: 'hive/101-login' })
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101.wtRecord.id,
    status: 'active',
  })
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const slug = `${f.repo.owner}/${f.repo.repo}`
  const gh = createMockGitHubTransport({ viewer: 'fixture-bot' })
  gh.addRepo(slug)
  gh.addIssue(parseIssueReference(refText(101)), { title: '实现登录' })
  gh.addIssue(parseIssueReference(refText(201)), { title: '实现重置密码' })

  const realSync = planArgs => executeSyncIssuePlan({
    reference: planArgs.reference,
    action: planArgs.action,
    expectedCommentDigest: planArgs.expectedCommentDigest,
    basePlan: planArgs.basePlan,
    plan: planArgs.plan,
    record: planArgs.record,
    listSpaces: opts => f.hiveStore.listSpaces(opts),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    reviewStore: { list: () => [] },
    adjudicateStore: { list: () => [] },
    workStore: f.workRecordStore,
    exec: gh.exec,
    env: { HOME: f.rootDir, GIT_CONFIG_NOSYSTEM: '1', PATH: process.env.PATH },
    agent: planArgs.agent ?? f.ownerAgent(),
  })

  // 1) Initial creation through real executeSyncIssuePlan + real workRecordStore.
  const created = await executeOwnerArrange({
    ...baseDeps(f, realSync),
    exec: gh.exec,
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '登录先写共享会话' }],
    }],
  })
  assert.equal(created.created, true)
  assert.equal(gh.planPosts.get(fullKey(101)), 1)
  assert.equal(gh.bodyEdits, 0)
  const stored101Initial = f.workRecordStore.get(fullKey(101), planSyncWorkKey(f.space.id, fullKey(101)))
  assert.equal(stored101Initial?.status, 'verified')
  assert.match(stored101Initial.baseline.plan.markdown, /范围：src\/auth\/session\.js/)
  const firstCommentId = gh.issues.get(fullKey(101)).comments.find(c => c.body.includes('ghost-hive-issue-plan')).id

  // 2) Update PATCHes the SAME single plan comment and appends a plan_adjustment work-record comment.
  const updated = await executeOwnerArrange({
    ...baseDeps(f, realSync),
    exec: gh.exec,
    reference: refText(100),
    adjustments: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), doNotModify: ['src/auth/reset-password.js'], resumeWhen: '接口稳定后通知', reason: '补充不改范围' }],
    }],
    note: '补充边界说明',
  })
  assert.equal(updated.changed, true)
  assert.equal(gh.planPosts.get(fullKey(101)), 1, 'update must never create a duplicate plan comment')
  assert.equal(gh.planPatches.get(fullKey(101)), 1)
  const updatedPlanComment = gh.issues.get(fullKey(101)).comments.find(c => c.body.includes('ghost-hive-issue-plan'))
  assert.equal(updatedPlanComment.id, firstCommentId)
  assert.match(updatedPlanComment.body, /暂不改：src\/auth\/reset-password\.js/)
  assert.ok(gh.issues.get(fullKey(101)).comments.some(c => c.body.includes('ghost-hive-work-record') && c.body.includes('补充边界说明')))

  // 3) Real GitHub permission denial blocks update and preserves original arrangement.
  const revBeforePerm = f.arrangementStore.getByRoot(fullKey(100))
  gh.repos[slug].permissions.push = false
  gh.issues.get(fullKey(101)).locked = true
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, realSync),
      exec: gh.exec,
      reference: refText(100),
      adjustments: [{
        reference: refText(101),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), resumeWhen: '权限拒绝测试', reason: '无权修改' }],
      }],
    }),
    error => error.code === 'PLAN_COMMENT_FORBIDDEN',
  )
  assert.deepEqual(f.arrangementStore.getByRoot(fullKey(100)), revBeforePerm)
  gh.repos[slug].permissions.push = true
  gh.issues.get(fullKey(101)).locked = false

  // 4) Real handoff after #101 settles cleanly: #201 plan comment created, #101 plan comment PATCHed to reference #201.
  f.executionStore.update(exec101.id, rec => {
    rec.seats = rec.seats.map(seat => ({ ...seat, status: 'released', releasedAt: '2026-12-25T02:00:00.000Z', releaseReason: 'settled', releaseCount: 1 }))
    rec.deliveries = [{ id: 'd101', sessionId: 'session-exec-login', status: 'observed', endKind: 'completed', endSeq: 12, requestedAt: '2026-12-25T01:00:00.000Z', observedAt: '2026-12-25T02:00:00.000Z' }]
    rec.status = 'settled'
  })

  // First simulate concurrent external edit on #101 -> partial failure creates sync hold blocking scheduler!
  const originalBody101 = gh.issues.get(fullKey(101)).comments.find(c => c.body.includes('ghost-hive-issue-plan')).body
  const externalStep = '- [ ] `ext-1` [进行中] 外部并发编辑步骤\n'
  gh.issues.get(fullKey(101)).comments.find(c => c.body.includes('ghost-hive-issue-plan')).body = originalBody101.replace('<!-- ghost-hive-issue-plan', externalStep + '<!-- ghost-hive-issue-plan')
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, realSync),
      exec: gh.exec,
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '交接给重置密码' }],
      }],
    }),
    error => error.code === 'PLAN_SYNC_CONFLICT' && error.writtenPlans.length === 1,
  )
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null)
  assert.equal(f.arrangementStore.getByRoot(fullKey(100)).revision, revBeforePerm.revision)
  assert.equal(f.arrangementStore.listCoordinationSyncHolds().length, 1)

  const scheduler = createCapacityService({ get: () => undefined }, {
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    store: f.hiveStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
  }, {
    capacity: 4,
    capacityResolveSpace: id => f.hiveStore.getSpace(id),
    capacityResumeOverride: () => null,
    capacitySpaceLifecycle: () => 'active',
    capacityDispatchOverride: async ({ entry }) => ({ sessionId: `s-${entry.number}`, seats: [] }),
  }).capacityService
  const heldTick = await scheduler.tick()
  assert.equal(heldTick.granted.includes(fullKey(201)), false)
  assert.ok(heldTick.skipped.some(item => item.key === fullKey(201) && item.reason === 'coordination-sync-incomplete'))

  // Restore remote #101 to verified baseline and retry handoff: succeeds end-to-end and clears the hold!
  gh.issues.get(fullKey(101)).comments.find(c => c.body.includes('ghost-hive-issue-plan')).body = originalBody101
  const handedOff = await executeOwnerArrange({
    ...baseDeps(f, realSync),
    exec: gh.exec,
    reference: refText(200),
    tickets: [{
      reference: refText(201),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '登录已停改，正式交接给重置密码' }],
    }],
    note: '正式交接 session 修改权',
  })
  assert.equal(handedOff.handoffs.length, 1)
  assert.equal(f.arrangementStore.listCoordinationSyncHolds().length, 0)
  const stored201 = f.workRecordStore.get(fullKey(201), planSyncWorkKey(f.space.id, fullKey(201)))
  const stored101Final = f.workRecordStore.get(fullKey(101), planSyncWorkKey(f.space.id, fullKey(101)))
  assert.equal(stored201?.status, 'verified')
  assert.equal(stored101Final?.status, 'verified')
  const parsed101Final = parseIssuePlan(stored101Final.baseline.plan.markdown, fullKey(101))
  const coordStep101 = parsed101Final.steps.find(s => s.id === coordinationPlanStepId('src/auth/session.js'))
  assert.equal(coordStep101?.link, refText(201))
  assert.match(coordStep101?.title ?? '', /引用共享分工：src\/auth\/session\.js/)
  assert.equal(gh.bodyEdits, 0)
  assert.equal(gh.planPosts.get(fullKey(101)), 1, 'old writer issue still has only ONE unique plan comment')
  assert.equal(gh.planPosts.get(fullKey(201)), 1, 'new writer issue has exactly ONE unique plan comment')

  // 5) Real withdrawal on #201 (coordination: []) PATCHes the SAME plan comment to cancelled with reason.
  const withdrawn = await executeOwnerArrange({
    ...baseDeps(f, realSync),
    exec: gh.exec,
    reference: refText(200),
    adjustments: [{ reference: refText(201), coordination: [] }],
    note: '真实同步撤销分工',
  })
  assert.equal(withdrawn.releases.length, 1)
  assert.equal(gh.planPosts.get(fullKey(201)), 1, 'withdraw must PATCH existing plan comment, never duplicate')
  assert.equal(gh.planPatches.get(fullKey(201)), 2, '1 patch on handoff note update + 1 patch on withdraw')
  const stored201Withdrawn = f.workRecordStore.get(fullKey(201), planSyncWorkKey(f.space.id, fullKey(201)))
  const parsed201Withdrawn = parseIssuePlan(stored201Withdrawn.baseline.plan.markdown, fullKey(201))
  const withdrawnStep = parsed201Withdrawn.steps.find(s => s.id === coordinationPlanStepId('src/auth/session.js'))
  assert.equal(withdrawnStep?.status, 'cancelled')
  assert.match(withdrawnStep?.title ?? '', /已撤销共享分工：src\/auth\/session\.js/)
  assert.doesNotMatch(withdrawnStep?.title ?? '', /范围：|暂不改：/)
  assert.ok(gh.issues.get(fullKey(201)).comments.some(c => c.body.includes('ghost-hive-work-record') && c.body.includes('真实同步撤销分工')))
})

test('same-root same-tickets sync for an unrelated part (captcha) must not clear an unresolved auth sync hold', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`

  let failAuthB = true
  const sync = createFakePlanSync(f, {
    handler: async args => {
      const touchesAuth = args.plan.steps.some(step => step.id === coordinationPlanStepId('src/auth/session.js'))
      if (failAuthB && touchesAuth && args.reference === refText(202)) {
        return { status: 'needs-decision', wrote: false, verified: false, gap: { code: 'plan-conflict', message: 'B 认证计划冲突' } }
      }
      return undefined
    },
  })

  // Step 1: auth coordination writes A (#201) and fails on B (#202) -> creates hold for auth on A & B.
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, sync.syncIssuePlan),
      reference: refText(200),
      tickets: [
        { reference: refText(201), coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), reason: '认证修改方' }] },
        { reference: refText(202), coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), doNotModify: ['src/auth/session.js'], independentWork: '邮箱界面', reason: '认证使用方' }] },
      ],
    }),
    error => error.code === 'PLAN_SYNC_CONFLICT' && error.writtenPlans.length === 1,
  )
  assert.equal(f.arrangementStore.listCoordinationSyncHolds().length, 1)

  // Step 2: SAME root (#200), SAME tickets (#201, #202), DIFFERENT part (captcha) succeeds.
  // The unresolved auth hold MUST remain active!
  await executeOwnerArrange({
    ...baseDeps(f, sync.syncIssuePlan),
    reference: refText(200),
    tickets: [
      { reference: refText(201), coordination: [{ part: 'src/auth/captcha.js', mode: 'single-writer', writer: refText(201), reason: '验证码修改方' }] },
      { reference: refText(202), coordination: [{ part: 'src/auth/captcha.js', mode: 'single-writer', writer: refText(201), doNotModify: ['src/auth/captcha.js'], independentWork: '邮箱界面', reason: '验证码使用方' }] },
    ],
  })
  const holdsAfterCaptcha = f.arrangementStore.listCoordinationSyncHolds()
  assert.equal(holdsAfterCaptcha.length, 1, 'captcha sync on same root/tickets must NOT clear unresolved auth hold')
  assert.deepEqual(holdsAfterCaptcha[0].parts, ['src/auth/session.js'])

  const makeService = () => createCapacityService({ get: () => undefined }, {
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    store: f.hiveStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
  }, {
    capacity: 4,
    capacityResolveSpace: id => f.hiveStore.getSpace(id),
    capacityResumeOverride: () => null,
    capacitySpaceLifecycle: () => 'active',
    capacityDispatchOverride: async ({ entry }) => ({ sessionId: `s-${entry.number}`, seats: [] }),
  }).capacityService

  const stillBlocked = await makeService().tick()
  assert.equal(stillBlocked.granted.includes(fullKey(201)), false)
  assert.equal(stillBlocked.granted.includes(fullKey(202)), false)
  assert.ok(stillBlocked.skipped.some(item => item.key === fullKey(201) && item.reason === 'coordination-sync-incomplete'))
  assert.ok(stillBlocked.skipped.some(item => item.key === fullKey(202) && item.reason === 'coordination-sync-incomplete'))

  // Step 3: resolve conflict and sync BOTH auth & captcha for BOTH A and B -> hold clears cleanly.
  failAuthB = false
  await executeOwnerArrange({
    ...baseDeps(f, sync.syncIssuePlan),
    reference: refText(200),
    tickets: [
      {
        reference: refText(201),
        coordination: [
          { part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), reason: '认证修改方' },
          { part: 'src/auth/captcha.js', mode: 'single-writer', writer: refText(201), reason: '验证码修改方' },
        ],
      },
      {
        reference: refText(202),
        coordination: [
          { part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), doNotModify: ['src/auth/session.js'], independentWork: '邮箱界面', reason: '认证使用方' },
          { part: 'src/auth/captcha.js', mode: 'single-writer', writer: refText(201), doNotModify: ['src/auth/captcha.js'], independentWork: '邮箱界面', reason: '验证码使用方' },
        ],
      },
    ],
  })
  assert.equal(f.arrangementStore.listCoordinationSyncHolds().length, 0)
  const unblocked = await makeService().tick()
  assert.ok(unblocked.granted.includes(fullKey(201)))
  assert.ok(unblocked.granted.includes(fullKey(202)))
})

test('local revision conflict after remote plan write records sync hold so scheduler cannot dispatch on stale arrangement', async t => {
  const f = createUserModuleFixture(t)
  seedLoginAndAuthExtensions(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`

  let bumpOnce = true
  const sync = createFakePlanSync(f, {
    handler: async args => {
      if (bumpOnce && args.reference === refText(101) && args.record?.category === 'plan_adjustment') {
        // After returning verified? No: simulate concurrent revision bump right as remote write finishes.
        return undefined
      }
      return undefined
    },
  })

  // Seed initial arrangement rev 1 on #100.
  await executeOwnerArrange({
    ...baseDeps(f, sync.syncIssuePlan),
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '初始负责' }],
    }],
  })
  const rev1 = f.arrangementStore.getByRoot(fullKey(100))
  assert.equal(rev1.revision, 1)

  // Wrap arrangementStore.put? Even better: bump revision right inside syncIssuePlan AFTER remote write succeeds!
  const conflictAfterWriteSync = async args => {
    const res = await sync.syncIssuePlan(args)
    if (bumpOnce) {
      bumpOnce = false
      const latest = f.arrangementStore.getByRoot(fullKey(100))
      latest.revision += 1
      latest.note = 'concurrent-bump'
      f.arrangementStore.put(latest, { expectedRevision: 1 })
    }
    return res
  }

  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, conflictAfterWriteSync),
      reference: refText(100),
      adjustments: [{
        reference: refText(101),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), doNotModify: ['src/auth/reset-password.js'], reason: '远端已写但本地修订冲突' }],
      }],
    }),
    error => error.code === 'ARRANGEMENT_REVISION_CONFLICT',
  )

  const holds = f.arrangementStore.listCoordinationSyncHolds()
  assert.equal(holds.length, 1, 'revision conflict after remote write must persist a sync hold')
  assert.equal(holds[0].code, 'ARRANGEMENT_REVISION_CONFLICT')
  assert.deepEqual(holds[0].parts, ['src/auth/session.js'])
  assert.equal(f.arrangementStore.getByRoot(fullKey(100)).revision, 2, 'concurrent arrangement must NOT be overwritten')

  const svc = createCapacityService({ get: () => undefined }, {
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    store: f.hiveStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
  }, {
    capacity: 4,
    capacityResolveSpace: id => f.hiveStore.getSpace(id),
    capacityResumeOverride: () => null,
    capacitySpaceLifecycle: () => 'active',
    capacityDispatchOverride: async ({ entry }) => ({ sessionId: `s-${entry.number}`, seats: [] }),
  }).capacityService

  const blocked = await svc.tick()
  assert.equal(blocked.granted.includes(fullKey(101)), false)
  assert.ok(blocked.skipped.some(item => item.key === fullKey(101) && item.reason === 'coordination-sync-incomplete'))
})
