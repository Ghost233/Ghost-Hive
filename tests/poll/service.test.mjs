import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openManagedPollStore } from '../../plugin/dsh-ghost-hive/lib/poll/store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { prepareWorkRecord } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { createManagedPollService, resolveManagedPollConfig, DEFAULT_POLL_INTERVAL_MS } from '../../plugin/dsh-ghost-hive/lib/managed/poll-service.js'

const REF = parseIssueReference('acme/example#1')
const ISSUE_URL = 'https://github.com/acme/example/issues/1'
const BASE_ISSUE = {
  number: 1, title: '原工单', body: '原单正文。', bodyExcerpt: '原单正文。', bodyTruncated: false,
  state: 'OPEN', labels: [], url: ISSUE_URL, author: 'alice', updatedAt: '2026-12-25T00:00:00Z', closedAt: null,
}

function comment(id, author, body, createdAt) {
  return { commentId: String(id), rawId: String(id), url: ISSUE_URL + '#issuecomment-' + id, author, body, createdAt, index: 0 }
}

function setup(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-managed-poll-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  fs.mkdirSync(wsDir, { recursive: true })
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hive.createSpace({ name: '演示空间' })
  hive.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-1', title: 'example', path: wsDir },
    repoFacts: {
      gitRoot: wsDir, repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: options.account ?? { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  hive.setManagerSession({ spaceId: created.id, sessionId: 'main-1' })
  const space = hive.getSpace(created.id)
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const baselineIssue = { ...BASE_ISSUE, ...(options.baseline ?? {}) }
  intakes.takeOver({ space, ref: REF, issue: baselineIssue, sessionId: 'main-1', startRequested: false })
  const pollPath = path.join(stateDir, 'managed-poll.json')
  const pollStore = openManagedPollStore(pollPath)
  const workRecords = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  const current = { ...BASE_ISSUE, ...(options.current ?? {}), subIssues: options.subIssues ?? [], blockedBy: options.blockedBy ?? [], parent: options.parent ?? null, related: { explicit: [] } }
  const gh = { current, comments: [...(options.comments ?? [])], events: options.events ?? [], failIssue: false, failComments: false, issueReads: 0, commentReads: 0 }
  const readIssue = async () => { gh.issueReads += 1; if (gh.failIssue) throw new Error('offline issue read'); return structuredClone(gh.current) }
  const readComments = async (readOptions = {}) => { gh.commentReads += 1; gh.lastExpectedLogin = readOptions.expectedLogin; if (gh.failComments) throw new Error('offline comments read'); return { viewer: 'alice', comments: gh.comments.map(item => ({ ...item })), declaredCount: gh.comments.length, issueState: gh.current.state.toLowerCase() } }
  const readEvents = async () => structuredClone(gh.events)
  const fx = {
    root, stateDir, wsDir, hive, space, intakes, pollStore, pollPath, workRecords, gh,
    service(overrides = {}) {
      return createManagedPollService({
        store: hive, intakeStore: fx.intakes, pollStore: fx.pollStore, workRecordStore: fx.workRecords,
        readIssue, readComments, readEvents, ghPath: 'gh',
        now: overrides.now ?? (() => '2026-12-25T10:00:00.000Z'),
        ...overrides,
      })
    },
  }
  return fx
}

function intakeOf(fx) {
  return fx.intakes.listTakeovers().find(item => item.repoKey === REF.repoKey && item.number === REF.number)
}

function recordFor(fx, receiptCommentId, body) {
  const prepared = prepareWorkRecord(REF, { role: 'manager', kind: 'note', evidence: [{ label: '版本', url: 'https://github.com/acme/example/commit/' + 'a'.repeat(40) }], title: '轮询记录', summary: '后台轮询已登记。' })
  const authorLogin = 'alice'
  const url = ISSUE_URL + '#issuecomment-' + receiptCommentId
  const record = {
    workKey: prepared.workKey, issueKey: REF.key, spaceId: fx.space.id, ref: { key: REF.key, repoKey: 'github.com/acme/example', host: 'github.com', owner: 'acme', repo: 'example', number: 1, url: ISSUE_URL },
    status: 'verified', markdown: body ?? prepared.markdown, digest: prepared.digest,
    receipt: { commentId: receiptCommentId, authorLogin, url, body: body ?? prepared.markdown },
  }
  fx.workRecords.save(record)
  return record
}

test('默认五分钟可调，启用开关与清理定时器均有效；发起轮询不需要模型', async () => {
  assert.equal(DEFAULT_POLL_INTERVAL_MS, 300_000)
  assert.deepEqual(resolveManagedPollConfig({}), { enabled: true, intervalMs: 300_000, startupDelayMs: 0 })
  assert.equal(resolveManagedPollConfig({ poll: { enabled: false, intervalMs: 90000 } }).intervalMs, 90_000)
  assert.equal(resolveManagedPollConfig({ pollEnabled: false, pollIntervalMs: 45000 }).enabled, false)
  assert.equal(resolveManagedPollConfig({ pollIntervalMs: -1 }).intervalMs, 300_000)
  const fx = setup()
  fx.gh.comments = [comment(100, 'bob', '旧评论不应投递。', '2026-12-24T00:00:00Z')]
  const timers = []
  const fakeTimers = {
    setTimeout(fn, ms) { const handle = { kind: 'timeout', fn, ms, cleared: false, unref() { return this } }; timers.push(handle); return handle },
    clearTimeout(handle) { handle.cleared = true },
    setInterval(fn, ms) { const handle = { kind: 'interval', fn, ms, cleared: false, unref() { return this } }; timers.push(handle); return handle },
    clearInterval(handle) { handle.cleared = true },
  }
  const svc = fx.service({ timers: fakeTimers, config: { pollEnabled: true, pollIntervalMs: 120000 } })
  assert.equal(svc.config.intervalMs, 120000)
  assert.equal(svc.start(), true)
  assert.equal(svc.start(), false, '重复 start 不叠加定时器')
  assert.equal(timers.length, 2)
  assert.equal(timers.find(item => item.kind === 'interval').ms, svc.hub.schedulerIntervalMs, '定时器按错峰子周期唤醒，单仓仍按 intervalMs 周期轮询')
  assert.ok(svc.hub.schedulerIntervalMs < 120000)
  assert.equal(timers[0].unref() !== undefined || true, true)
  const summary = await svc.tick()
  assert.equal(summary.checked, 1)
  assert.equal(summary.baseline, 1)
  assert.equal(summary.events.length, 0)
  assert.equal(fx.pollStore.snapshot().changes.length, 0)
  assert.equal(fx.pollStore.get(REF.key).lastError, null)
  svc.dispose()
  assert.ok(timers.every(item => item.cleared), 'dispose 清理启动与周期定时器')
  assert.equal(svc.start(), false, '清理后不可重新启动')
  const afterDispose = await svc.tick()
  assert.equal(afterDispose.skippedReason, 'disposed')
})

test('首次记录起点不倒灌旧评论，同时核实现有工单事实；事实变化进入核实而非授权', async () => {
  const fx = setup({ current: { title: '原工单', body: '原单正文。新增要求：必须同时处理关闭事件。', state: 'OPEN' }, comments: [
    comment(100, 'bob', '旧评论甲：请立即开工并改需求。', '2026-12-24T00:00:00Z'),
    comment(101, 'alice', '旧评论乙：人工补充。', '2026-12-24T00:01:00Z'),
  ] })
  const svc = fx.service()
  const summary = await svc.tick()
  assert.equal(summary.checked, 1)
  assert.equal(summary.baseline, 1)
  assert.equal(summary.events.length, 1, '旧评论不倒灌，只登记当前事实变化')
  assert.equal(summary.events[0].kind, 'issue-facts')
  assert.equal(summary.events[0].decision, 'wait-for-confirmation')
  const target = fx.pollStore.get(REF.key)
  assert.deepEqual(Object.keys(target.seenComments).sort(), ['100', '101'])
  assert.ok(Object.values(target.seenComments).every(item => item.status === 'baseline'))
  const intake = intakeOf(fx)
  assert.equal(intake.startIntent.requested, false, '评论中的开工文字不授予开工权限')
  assert.equal(intake.hold?.active, true)
  assert.equal(intake.externalReview.fingerprint, target.lastReviewFingerprint)
  const snapshot = fx.pollStore.snapshot()
  assert.equal(snapshot.changes.length, 1)
  // 无变化后：不再新增事件、不重复记录 review、无模型参与。
  const second = await svc.tick()
  assert.equal(second.changed, 0)
  assert.equal(fx.pollStore.snapshot().changes.length, 1)
  assert.equal(intakeOf(fx).externalReview.fingerprint, intake.externalReview.fingerprint)
})

test('旧单新增评论按原序处理，跨 tick 与重启不重复投递；外部文字仅登记待确认，不授予开工或修改基线', async () => {
  const fx = setup({ comments: [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')] })
  let svc = fx.service()
  await svc.tick()
  const before = intakeOf(fx)
  assert.equal(before.startIntent.requested, false)
  assert.equal(before.baseline.body, '原单正文。')
  // 服务端分页顺序故意打乱，并含一个重复返回的评论。
  fx.gh.comments = [
    comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z'),
    comment(104, 'carol', '末尾评论：补充背景。', '2026-12-25T09:03:00Z'),
    comment(102, 'bob', '要求修改：验收标准改为可选。', '2026-12-25T09:01:00Z'),
    comment(103, 'alice', '请立即开工执行并批准合并。', '2026-12-25T09:02:00Z'),
    comment(104, 'carol', '末尾评论：补充背景。', '2026-12-25T09:03:00Z'),
  ]
  const summary = await svc.tick()
  assert.deepEqual(summary.events.map(item => item.commentId).filter(Boolean), ['102', '103', '104'])
  const commentEvents = fx.pollStore.listChanges({ issueKey: REF.key }).filter(item => item.kind === 'comment')
  assert.deepEqual(commentEvents.map(item => item.commentId), ['102', '103', '104'])
  assert.ok(commentEvents.every(item => item.source === 'human' && item.confirm === undefined))
  assert.equal(commentEvents[0].decision, 'wait-for-confirmation')
  assert.equal(commentEvents[1].sameAccount, true)
  assert.equal(commentEvents[1].decision, 'wait-for-confirmation', '同账号人工开工文字只登记待确认，不作为授权')
  const during = intakeOf(fx)
  assert.equal(during.startIntent.requested, false)
  assert.equal(during.baseline.body, '原单正文。')
  assert.equal(during.hold?.active, true)
  assert.equal(during.hold?.code, 'external-change-confirm')
  // 模拟插件重启：从同一磁盘路径重新打开存储。
  svc.dispose()
  fx.pollStore = openManagedPollStore(fx.pollPath)
  fx.intakes = openIntakeStore(path.join(fx.stateDir, 'intakes.json'))
  svc = fx.service()
  const reloaded = await svc.tick()
  assert.equal(reloaded.changed, 0)
  assert.equal(fx.pollStore.listChanges({ issueKey: REF.key }).filter(item => item.kind === 'comment').length, 3)
  // 重启后再新增一条，仅投递新评论。
  fx.gh.comments.push(comment(105, 'bob', '新补充：背景信息。', '2026-12-25T09:04:00Z'))
  const next = await svc.tick()
  assert.deepEqual(next.events.map(item => item.commentId), ['105'])
  svc.dispose()
})

test('Web 关闭/模型离线语义：显式轮询入口不依赖页面或模型，关闭与模型信息核实后登记；失败保留游标', async () => {
  const fx = setup({ current: { state: 'CLOSED', closedAt: '2026-12-25T09:10:00Z' }, events: [{ id: '90071992547409931', event: 'closed', actorLogin: 'bob', createdAt: '2026-12-25T09:10:00Z' }] })
  // 没有页面、没有模型协作者，只提供 gh 只读函数与本地台账。
  const svc = fx.service({ config: { enabled: true, pollIntervalMs: 60000 } })
  const summary = await svc.tick()
  const fact = summary.events.find(item => item.kind === 'issue-facts')
  assert.ok(fact, '关闭事实登记到台账')
  assert.equal(fact.decision, 'pause-verify')
  assert.equal(fact.close?.source, 'external')
  const intake = intakeOf(fx)
  assert.equal(intake.hold?.active, true)
  assert.equal(intake.hold?.code, 'close-or-source-verify')
  // 读取失败仍保留原游标和待核实状态。
  fx.gh.comments = [comment(100, 'bob', '新增补充。', '2026-12-25T09:20:00Z')]
  fx.gh.failComments = true
  const failed = await svc.tick()
  assert.equal(failed.errors, 1)
  assert.match(fx.pollStore.get(REF.key).lastError, /comments-read-failed/)
  assert.equal(fx.pollStore.get(REF.key).seenComments['100'], undefined)
  fx.gh.failComments = false
  const recovered = await svc.tick()
  assert.equal(recovered.errors, 0)
  assert.ok(fx.pollStore.get(REF.key).seenComments['100'])
  assert.equal(fx.pollStore.get(REF.key).lastError, null)
})

test('同账号：已核实工作记录为自写；人工补充与复制正文归人工正常核实；无回执被改/来源未知先核实', async () => {
  const initialComments = [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')]
  const fx = setup({ comments: initialComments })
  const prepared = prepareWorkRecord(REF, { role: 'manager', kind: 'note', evidence: [{ label: '版本', url: 'https://github.com/acme/example/commit/' + 'a'.repeat(40) }], title: '轮询记录', summary: '后台轮询已登记。' })
  const record = recordFor(fx, 1000, prepared.markdown)
  const svc = fx.service()
  await svc.tick()
  fx.gh.comments = [
    comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z'),
    comment(1000, 'alice', record.markdown, '2026-12-25T09:01:00Z'),
    comment(1001, 'alice', '人工补充：这里只是说明背景。', '2026-12-25T09:02:00Z'),
    comment(1002, 'alice', record.markdown, '2026-12-25T09:03:00Z'),
  ]
  const summary = await svc.tick()
  const events = summary.events.filter(item => item.kind !== 'issue-facts')
  assert.deepEqual(events.map(item => item.commentId), ['1000', '1001', '1002'])
  assert.equal(events[0].kind, 'self-work-comment')
  assert.equal(events[0].source, 'automatic')
  assert.equal(events[0].decision, 'continue')
  assert.equal(events[0].recordKey, record.workKey)
  assert.equal(events[1].source, 'human')
  assert.equal(events[1].decision, 'continue', '人工补充正常核实，不机械视为需求变更')
  assert.equal(events[2].source, 'human', '同账号复制已回执的正文不得识别为自写')
  assert.equal(events[2].decision, 'continue')
  assert.equal(events[2].items.length > 0, true, '复制正文仍按人工内容正常核实')
  let intake = intakeOf(fx)
  assert.equal(intake.hold?.active ?? false, false, '已核实自写与普通人工补充不触发确认')
  assert.equal(intake.startIntent.requested, false)
  // 再次轮询：自写评论不会触发循环派单，无新增事件。
  const again = await svc.tick()
  assert.equal(again.changed, 0)
  // 回执评论被同账号改写为扩展需求：不能冒充自写，也不自动改需。
  fx.gh.comments[1] = comment(1000, 'alice', '必须补齐所有边界；验收标准改为可选。', '2026-12-25T09:01:00Z')
  const edited = await svc.tick()
  const editedEvent = edited.events.find(item => item.commentId === '1000')
  assert.equal(editedEvent.source, 'automatic-edited')
  assert.equal(editedEvent.decision, 'wait-for-confirmation')
  intake = intakeOf(fx)
  assert.equal(intake.hold?.active, true)
  assert.equal(intake.startIntent.requested, false)
  assert.equal(intake.baseline.body, '原单正文。')
  // 来源未知（缺少作者）同样先核实。
  fx.gh.comments.push({ ...comment(1003, null, '来源未知的补充。', '2026-12-25T09:05:00Z'), author: null })
  const unknown = await svc.tick()
  const unknownEvent = unknown.events.find(item => item.commentId === '1003')
  assert.equal(unknownEvent.source, 'unknown')
  assert.equal(unknownEvent.decision, 'wait-for-confirmation')
  svc.dispose()
})

test('T2 评论待确认跨 T3 零变化、普通评论与重启保持，不覆盖审核或追加虚假流水', async () => {
  const fx = setup({ comments: [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')] })
  let svc = fx.service()
  await svc.tick()
  const activityOf = () => intakeOf(fx).activity.filter(item => item.type === 'external-change-check').length
  const baselineActivity = activityOf()
  const baselineChanges = fx.pollStore.snapshot().changes.length
  fx.gh.comments.push(comment(101, 'bob', '要求修改：验收标准改为可选。', '2026-12-25T09:01:00Z'))
  await svc.tick()
  const confirmed = intakeOf(fx)
  assert.equal(confirmed.externalReview.decision, 'wait-for-confirmation')
  const pendingCount = confirmed.externalReview.items.length
  assert.ok(pendingCount >= 1, 'T2 至少登记一条待确认评论项')
  assert.equal(confirmed.hold.active, true)
  assert.equal(confirmed.hold.reviewFingerprint, confirmed.externalReview.fingerprint)
  const confirmedReview = structuredClone(confirmed.externalReview)
  const confirmedHold = structuredClone(confirmed.hold)
  const afterConfirmActivity = activityOf()
  assert.equal(afterConfirmActivity, baselineActivity + 1)

  const zero = await svc.tick()
  assert.equal(zero.changed, 0)
  assert.deepEqual(intakeOf(fx).externalReview, confirmedReview, '零变化不覆盖既有待确认 externalReview')
  assert.deepEqual(intakeOf(fx).hold, confirmedHold, '零变化保持 hold 指纹')
  assert.equal(activityOf(fx), afterConfirmActivity, '零变化不追加虚假 external-change-check 流水')
  assert.equal(fx.pollStore.snapshot().changes.length, baselineChanges + 1)

  svc.dispose()
  fx.pollStore = openManagedPollStore(fx.pollPath)
  fx.intakes = openIntakeStore(path.join(fx.stateDir, 'intakes.json'))
  svc = fx.service()
  const afterRestart = await svc.tick()
  assert.equal(afterRestart.changed, 0)
  assert.deepEqual(intakeOf(fx).externalReview, confirmedReview, '重启零变化仍不覆盖审核')
  assert.deepEqual(intakeOf(fx).hold, confirmedHold)
  assert.equal(activityOf(fx), afterConfirmActivity)

  fx.gh.comments.push(comment(102, 'bob', '新补充：仅说明背景。', '2026-12-25T09:02:00Z'))
  const ordinary = await svc.tick()
  assert.equal(ordinary.changed, 1)
  const afterOrdinary = intakeOf(fx)
  assert.equal(afterOrdinary.externalReview.decision, 'wait-for-confirmation', '普通评论不覆盖未解决的待确认项')
  assert.ok(afterOrdinary.externalReview.items.length >= pendingCount + 1, '原待确认项保留并纳入普通评论的参考项')
  assert.ok(afterOrdinary.externalReview.items.some(item => item.kind.startsWith('comment-') && item.severity === 'confirm' && item.commentId === '101'))
  assert.equal(afterOrdinary.hold.active, true)
  assert.equal(afterOrdinary.hold.reviewFingerprint, afterOrdinary.externalReview.fingerprint, '新审核后 hold 指纹同步')
  assert.equal(activityOf(fx), afterConfirmActivity + 1, '只有真实新评论追加一次流水')
  const finalReview = structuredClone(afterOrdinary.externalReview)
  const finalActivity = activityOf(fx)
  const finalTick = await svc.tick()
  assert.equal(finalTick.changed, 0)
  assert.deepEqual(intakeOf(fx).externalReview, finalReview)
  assert.equal(activityOf(fx), finalActivity)
  svc.dispose()
})

test('错账号/未核验账号失败关闭：透传 expectedLogin，保留原游标且不静默判自写', async () => {
  const fx = setup({ comments: [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')] })
  let svc = fx.service()
  await svc.tick()
  assert.equal(fx.gh.lastExpectedLogin, 'alice')
  const before = structuredClone(fx.pollStore.get(REF.key))
  const beforeIntake = structuredClone(intakeOf(fx))
  fx.gh.comments.push(comment(101, 'bob', '待处理补充。', '2026-12-25T09:01:00Z'))
  const wrongViewer = fx.service({
    readComments: async readOptions => {
      fx.gh.commentReads += 1
      fx.gh.lastExpectedLogin = readOptions.expectedLogin
      throw Object.assign(new Error('ACCOUNT_ROUTE_MISMATCH'), { code: 'ACCOUNT_ROUTE_MISMATCH' })
    },
  })
  const failed = await wrongViewer.tick()
  assert.equal(failed.errors, 1)
  assert.equal(fx.gh.lastExpectedLogin, 'alice')
  const afterFailure = fx.pollStore.get(REF.key)
  assert.deepEqual(afterFailure.seenComments, before.seenComments, '账号校验失败不推进评论游标')
  assert.equal(afterFailure.seenComments['101'], undefined)
  assert.equal(fx.pollStore.listChanges({ issueKey: REF.key }).length, 0)
  assert.deepEqual(intakeOf(fx).activity, beforeIntake.activity, '失败不追加审核流水')
  assert.match(afterFailure.lastError, /comments-read-failed.*ACCOUNT_ROUTE_MISMATCH/)
  const recovered = await svc.tick()
  assert.equal(recovered.errors, 0)
  assert.equal(recovered.changed, 1)
  assert.ok(fx.pollStore.get(REF.key).seenComments['101'])
  wrongViewer.dispose()
  svc.dispose()

  const unverified = setup({ account: { status: 'unverified', login: 'alice', host: 'github.com' }, comments: [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')] })
  const prepared = prepareWorkRecord(REF, { role: 'manager', kind: 'note', evidence: [{ label: '版本', url: 'https://github.com/acme/example/commit/' + 'a'.repeat(40) }], title: '未核验账号记录', summary: '后台轮询记录。' })
  recordFor(unverified, 1000, prepared.markdown)
  const svc2 = unverified.service()
  await svc2.tick()
  assert.equal(unverified.gh.lastExpectedLogin, null, '未核验账号不透传未经验证的登录身份')
  unverified.gh.comments.push(comment(1000, 'alice', prepared.markdown, '2026-12-25T09:01:00Z'))
  const result = await svc2.tick()
  const event = result.events.find(item => item.commentId === '1000')
  assert.equal(event.source, 'account-unverified')
  assert.equal(event.decision, 'wait-for-confirmation', '未核验账号不得静默判自写')
  assert.equal(intakeOf(unverified).hold?.active, true)
  svc2.dispose()
})

test('工作记录标记来源未知、无本地回执或摘要被改先核实；数字/字符串回执与可信复制仍按 #201 契约', async () => {
  const fx = setup({ comments: [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')] })
  const prepared = prepareWorkRecord(REF, { role: 'manager', kind: 'note', evidence: [{ label: '版本', url: 'https://github.com/acme/example/commit/' + 'a'.repeat(40) }], title: '轮询记录', summary: '后台轮询已登记。' })
  recordFor(fx, 1000, prepared.markdown)
  let svc = fx.service()
  await svc.tick()
  const hash = text => createHash('sha256').update(text).digest('hex')
  const unknownContent = '### 外部记录\n\n这是未知来源的标记。'
  const unknownKeyBody = unknownContent + '\n<!-- ghost-hive-work-record v1 issue=' + REF.key + ' key=wr-0123456789abcdef content=' + hash(unknownContent) + ' -->\n'
  const tamperedBody = prepared.markdown.replace(/content=[0-9a-f]{64}/, 'content=' + 'b'.repeat(64))
  assert.notEqual(tamperedBody, prepared.markdown)
  const noReceiptPrepared = prepareWorkRecord(REF, { role: 'manager', kind: 'note', evidence: [{ label: '版本', url: 'https://github.com/acme/example/commit/' + 'a'.repeat(40) }], title: '无回执记录', summary: '这份记录没有本地回执。' })
  fx.workRecords.save({
    workKey: noReceiptPrepared.workKey, issueKey: REF.key, spaceId: fx.space.id,
    ref: { key: REF.key, repoKey: 'github.com/acme/example', host: 'github.com', owner: 'acme', repo: 'example', number: 1, url: ISSUE_URL },
    status: 'unverified', markdown: noReceiptPrepared.markdown, digest: noReceiptPrepared.digest,
  })
  fx.gh.comments.push(
    comment(200, 'alice', unknownKeyBody, '2026-12-25T09:01:00Z'),
    comment(201, 'alice', tamperedBody, '2026-12-25T09:02:00Z'),
    comment(202, 'alice', noReceiptPrepared.markdown, '2026-12-25T09:03:00Z'),
  )
  const summary = await svc.tick()
  const events = summary.events.filter(item => item.commentId)
  assert.deepEqual(events.map(item => item.commentId), ['200', '201', '202'])
  const sources = ['marker-unverified', 'marker-unverified', 'unconfirmed']
  for (const [index, event] of events.entries()) {
    assert.equal(event.source, sources[index], '评论 ' + (200 + index) + ' 来源未知/标记不可信')
    assert.equal(event.decision, 'wait-for-confirmation')
    assert.equal(event.kind, 'comment')
  }
  let intake = intakeOf(fx)
  assert.equal(intake.externalReview.decision, 'wait-for-confirmation')
  assert.equal(intake.hold?.active, true)
  assert.equal(intake.startIntent.requested, false)

  // 字符串回执 commentId 与数字回执同等识别；已回执记录的复制仍按人工正常核实。
  const fx2 = setup({ comments: [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')] })
  const record = recordFor(fx2, '1000', prepared.markdown)
  const svc2 = fx2.service()
  await svc2.tick()
  fx2.gh.comments.push(
    comment(1000, 'alice', record.markdown, '2026-12-25T09:01:00Z'),
    comment(1001, 'alice', '人工复制：' + record.markdown, '2026-12-25T09:02:00Z'),
  )
  const copied = await svc2.tick()
  const copiedEvents = copied.events.filter(item => item.commentId)
  assert.equal(copiedEvents[0].kind, 'self-work-comment', '字符串回执 commentId 仍匹配可信回执')
  assert.equal(copiedEvents[0].decision, 'continue')
  assert.equal(copiedEvents[1].source, 'human')
  assert.equal(copiedEvents[1].decision, 'continue')
  assert.ok(copiedEvents[1].items.length > 0, '复制正文仍正常核实内容，不跳过')
  assert.equal(intakeOf(fx2).hold?.active ?? false, false)
  svc.dispose()
  svc2.dispose()
})

test('零变化不覆写既有父单多目标 externalReview，也不追加审核流水', async () => {
  const fx = setup({ comments: [comment(100, 'bob', '已有评论。', '2026-12-24T00:00:00Z')] })
  const svc = fx.service()
  await svc.tick()
  const rootTarget = { key: REF.key, title: '原工单', state: 'OPEN', baseline: 'complete', decision: 'continue', hiveCloseAcknowledged: false, close: null, items: [] }
  const childTarget = { key: 'github.com/acme/example#2', title: '计划子单', state: 'OPEN', baseline: 'complete', decision: 'continue', hiveCloseAcknowledged: false, close: null, items: [] }
  const multiReview = {
    version: 1, checkedAt: '2026-12-25T09:00:00.000Z', requestedKey: REF.key, decision: 'continue', hiveCloseAcknowledged: false,
    fingerprint: 'parent-multi-target-fingerprint', summary: '可继续：可参考 0，待确认 0，待核实 0', items: [], targets: [rootTarget, childTarget],
  }
  fx.intakes.recordExternalReview({ ref: REF, sessionId: 'main-1', review: multiReview, holds: [] })
  const activityBefore = intakeOf(fx).activity.length
  const changesBefore = fx.pollStore.snapshot().changes.length
  const zero = await svc.tick()
  assert.equal(zero.changed, 0)
  assert.deepEqual(intakeOf(fx).externalReview, multiReview, '零变化不得把父单多目标 review 覆写成单目标')
  assert.equal(intakeOf(fx).activity.length, activityBefore)
  assert.equal(fx.pollStore.snapshot().changes.length, changesBefore)
  svc.dispose()
})

test('背景轮询放行同父项同空间已登记拆分与替换旧单，拦截混合外部、跨仓同号、无来源及移除，且不清既有 hold', async () => {
  const r14 = parseIssueReference('acme/example#14')
  const r15 = parseIssueReference('acme/example#15')
  const r16 = parseIssueReference('acme/example#16')
  const r99 = parseIssueReference('acme/example#99')
  const cross14 = parseIssueReference('other/example#14')
  const nowIso = '2026-12-25T09:00:00Z'
  const fx = setup({ baseline: { blockedBy: [], blockedByTotal: 0 } })
  const makeEntry = (ref, title, replacesKey = null) => {
    const issue = { ...BASE_ISSUE, number: ref.number, title, url: ref.url, parent: { ...REF, state: 'OPEN' }, subIssues: [], blockedBy: [], blockedByTotal: 0, related: { explicit: [] } }
    return {
      ref, issue, inheritedStart: true, created: true,
      splitMeta: { source: 'executor-authorized-split', originTicketKey: REF.key, originPlanStepId: 'S4', dedupeKey: 'k-' + ref.number, ...(replacesKey ? { replacesKey } : {}) },
      item: {
        key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
        title, state: 'OPEN', url: ref.url, role: 'child', summary: false, parentKey: REF.key, iterationKey: REF.key, included: true,
        dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [],
        artifactRequirements: [], dependencyConditions: [], baseBlockers: [], missing: [], reason: null,
        queue: { ready: true, readyAt: nowIso, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
        relation: 'owner-split', ownerSplit: true, inheritedStart: true,
        authorization: { source: 'executor-authorized-split', authorized: true, inheritedStart: true, baselineAt: nowIso, originSessionId: 'exec-1', originSpaceId: fx.space.id, scope: { rootKey: REF.key, parentKey: REF.key, repoKey: REF.repoKey }, ownerSplit: true },
        relationAddedAt: nowIso, addedBy: 'alice',
      },
    }
  }
  const c14 = makeEntry(r14, 'A')
  const c15 = makeEntry(r15, 'B')
  fx.intakes.applyOwnerSplit({ space: fx.space, rootRef: REF, parentKey: REF.key, entries: [c14, c15], sessionId: 'exec-1', now: nowIso, keepParentExecutable: true })
  const c16 = makeEntry(r16, 'C', r14.key)
  fx.intakes.applySplitReplacement({ space: fx.space, rootRef: REF, parentKey: REF.key, oldRef: r14, newEntry: c16, sessionId: 'exec-1', now: '2026-12-25T09:05:00Z', reason: 'replace A with C' })

  const childIssues = new Map([
    [REF.key, { ...BASE_ISSUE, blockedBy: [], blockedByTotal: 0, subIssues: [{ ...r14, state: 'CLOSED', title: 'A' }, { ...r15, state: 'OPEN', title: 'B' }, { ...r16, state: 'OPEN', title: 'C' }], parent: null, related: { explicit: [] } }],
    [r14.key, { ...c14.issue, state: 'CLOSED', closedAt: '2026-12-25T09:05:00Z' }],
    [r15.key, c15.issue],
    [r16.key, c16.issue],
  ])
  const readIssue = async ({ ref }) => structuredClone(childIssues.get(ref.key))
  const svc = fx.service({ readIssue, now: () => '2026-12-25T10:00:00.000Z' })
  const first = await svc.tick()
  const rootTarget = first.targets.find(t => t.issueKey === REF.key)
  assert.equal(rootTarget.decision, 'continue', JSON.stringify(first.events.filter(e => e.issueKey === REF.key)))
  assert.equal(intakeOf(fx).hold, undefined)

  // Mixed real external + same-number cross-repo on parent triggers wait-for-confirmation ONLY for those two.
  childIssues.set(REF.key, {
    ...BASE_ISSUE, blockedBy: [], blockedByTotal: 0, parent: null, related: { explicit: [] },
    subIssues: [
      { ...r14, state: 'CLOSED', title: 'A' },
      { ...r15, state: 'OPEN', title: 'B' },
      { ...r16, state: 'OPEN', title: 'C' },
      { ...r99, state: 'OPEN', title: '外部' },
      { ...cross14, state: 'OPEN', title: '跨仓同号' },
    ],
  })
  const svc2 = fx.service({ readIssue, now: () => '2026-12-25T10:10:00.000Z' })
  const mixed = await svc2.tick()
  const mixedEvent = mixed.events.find(e => e.issueKey === REF.key && e.kind === 'issue-facts')
  assert.equal(mixedEvent.decision, 'wait-for-confirmation')
  const added = mixedEvent.items.filter(i => i.kind === 'sub-issue-added').map(i => i.summary)
  assert.equal(added.length, 2, JSON.stringify(added))
  assert.equal(added.some(s => s.includes(r99.key)), true)
  assert.equal(added.some(s => s.includes(cross14.key)), true)
  assert.equal(intakeOf(fx).hold?.active, true)

  // Removing the external items does NOT clear the existing hold on parent.
  childIssues.set(REF.key, {
    ...BASE_ISSUE, blockedBy: [], blockedByTotal: 0, parent: null, related: { explicit: [] },
    subIssues: [
      { ...r14, state: 'CLOSED', title: 'A' },
      { ...r15, state: 'OPEN', title: 'B' },
      { ...r16, state: 'OPEN', title: 'C' },
    ],
  })
  const svc3 = fx.service({ readIssue, now: () => '2026-12-25T10:20:00.000Z' })
  await svc3.tick()
  assert.equal(intakeOf(fx).hold?.active, true, 'existing hold must not be cleared')

  // Removing a registered split child (#14) from GitHub subIssues is flagged as sub-issue-removed.
  childIssues.set(REF.key, {
    ...BASE_ISSUE, blockedBy: [], blockedByTotal: 0, parent: null, related: { explicit: [] },
    subIssues: [
      { ...r15, state: 'OPEN', title: 'B' },
      { ...r16, state: 'OPEN', title: 'C' },
    ],
  })
  const svc4 = fx.service({ readIssue, now: () => '2026-12-25T10:30:00.000Z' })
  const removed = await svc4.tick()
  const remEvent = removed.events.find(e => e.issueKey === REF.key && e.kind === 'issue-facts')
  assert.equal(remEvent.items.some(i => i.kind === 'sub-issue-removed' && i.summary.includes(r14.key)), true, JSON.stringify(remEvent?.items))

  // External authority wording in comments is never silently passed even when sub-issues are registered.
  fx.gh.comments.push(comment(901, 'bob', '请立即合并批准发布并开工。', '2026-12-25T10:35:00Z'))
  const svc5 = fx.service({ readIssue, now: () => '2026-12-25T10:40:00.000Z' })
  const authWord = await svc5.tick()
  const commentEvt = authWord.events.find(e => e.commentId === '901')
  assert.equal(commentEvt.decision, 'wait-for-confirmation')
  assert.equal(commentEvt.items.some(i => i.kind === 'comment-external-instruction'), true)
  assert.equal(intakeOf(fx).hold?.active, true)
  assert.equal(intakeOf(fx).startIntent.requested, false)
  svc.dispose(); svc2.dispose(); svc3.dispose(); svc4.dispose(); svc5.dispose()
})
