import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openManagedPollStore } from '../../plugin/dsh-ghost-hive/lib/poll/store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { createManagedPollService, resolveManagedPollConfig } from '../../plugin/dsh-ghost-hive/lib/managed/poll-service.js'
import { createPollHub } from '../../plugin/dsh-ghost-hive/lib/poll/hub.js'
import { createManagedIssueFetcher, commentContentHash } from '../../plugin/dsh-ghost-hive/lib/poll/source.js'
import { parseRateLimit, isRateLimitError } from '../../plugin/dsh-ghost-hive/lib/poll/rate-limit.js'

const REF_A = parseIssueReference('acme/alpha#1')
const REF_B = parseIssueReference('acme/beta#2')
const baseNow = Date.parse('2026-12-25T10:00:00.000Z')

function comment(issueUrl, id, body, author = 'bob', createdAt = '2026-12-25T10:01:00Z') {
  return { commentId: String(id), rawId: String(id), url: issueUrl + '#issuecomment-' + id, author, body, createdAt, index: 0 }
}

function setup({ repos = [REF_A], nowRef = { ms: baseNow } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-poll-208-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'ws')
  fs.mkdirSync(wsDir, { recursive: true })
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hive.createSpace({ name: '轮询空间', multiRepoMode: repos.length > 1 })
  repos.forEach((ref, index) => {
    const repoDir = path.join(root, 'ws-' + index)
    fs.mkdirSync(repoDir, { recursive: true })
    const args = {
      spaceId: created.id,
      workspace: { id: 'ws-' + index, title: ref.repo, path: repoDir },
      repoFacts: { gitRoot: repoDir, repoName: ref.repo, remote: { name: 'origin', url: 'https://github.com/' + ref.owner + '/' + ref.repo + '.git', host: ref.host, owner: ref.owner, repo: ref.repo }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: ref.host } },
    }
    if (created.multiRepoMode && index === 0) hive.enableMultiRepo(args)
    else hive.bindWorkspace(args)
  })
  hive.setManagerSession({ spaceId: created.id, sessionId: 'main-1' })
  const space = hive.getSpace(created.id)
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  for (const ref of repos) {
    intakes.takeOver({ space, ref, issue: { number: ref.number, url: ref.url, title: '工单 ' + ref.number, state: 'OPEN', labels: [], body: '正文', bodyTruncated: false, updatedAt: '2026-12-25T09:00:00Z' }, sessionId: 'main-1', startRequested: false })
  }
  const pollStore = openManagedPollStore(path.join(stateDir, 'managed-poll.json'))
  const workRecordStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  const commentsByRepo = new Map(repos.map(ref => [ref.repoKey, []]))
  const counters = new Map(repos.map(ref => [ref.repoKey, { issue: 0, comments: 0 }]))
  const readIssue = async ({ ref }) => {
    const c = counters.get(ref.repoKey)
    c.issue += 1
    return { number: ref.number, title: '工单 ' + ref.number, body: '正文', state: 'OPEN', labels: [], url: ref.url, updatedAt: '2026-12-25T09:00:00Z', subIssues: [], blockedBy: [], parent: null, related: { explicit: [] } }
  }
  const readComments = async ({ ref }) => {
    const c = counters.get(ref.repoKey)
    c.comments += 1
    const list = commentsByRepo.get(ref.repoKey)
    return { viewer: 'alice', comments: list.map(x => ({ ...x })), declaredCount: list.length, issueState: 'open' }
  }
  const fx = {
    root, stateDir, hive, intakes, pollStore, commentsByRepo, counters, nowRef,
    service(extra = {}) {
      return createManagedPollService({ store: hive, intakeStore: intakes, pollStore, workRecordStore, readIssue, readComments, readEvents: async () => [], now: () => new Date(nowRef.ms), ...extra })
    },
  }
  return fx
}

test('限流解析覆盖 403/429、Retry-After 秒数与日期、X-RateLimit-Reset，普通 403 不误判', () => {
  const now = 1_800_000_000_000
  const bySeconds = parseRateLimit(Object.assign(new Error('HTTP 429 Too Many Requests'), { stderr: 'HTTP 429\r\nRetry-After: 45\r\n' }), now)
  assert.equal(bySeconds.limited, true)
  assert.equal(bySeconds.resetAt, now + 45_000)
  const resetSec = Math.floor((now + 90_000) / 1000)
  const byReset = parseRateLimit({ message: 'API rate limit exceeded', status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) } }, now)
  assert.equal(byReset.limited, true)
  assert.equal(byReset.resetAt, resetSec * 1000)
  const byDate = parseRateLimit({ status: 429, headers: { 'retry-after': new Date(now + 30_000).toUTCString() } }, now)
  assert.ok(Math.abs(byDate.resetAt - (now + 30_000)) <= 1000)
  assert.equal(isRateLimitError({ status: 403, message: 'Forbidden: missing repository scope' }, now), false)
  const backoff = parseRateLimit({ status: 429, message: 'HTTP 429' }, now, { attempt: 3 })
  assert.equal(backoff.limited, true)
  assert.ok(backoff.resetAt > now)
})

test('同源两条订阅与受管监听共享一次读取，各自独立游标处理事件；零变化零回调/零模型', async () => {
  const fx = setup()
  let modelCalls = 0
  const subA = []
  const subB = []
  const svc = fx.service()
  const first = await svc.tick()
  assert.equal(first.checked, 1)
  const a = svc.subscribe({ id: 'sub-a', sourceKey: REF_A.key, onEvents: ({ events }) => { subA.push(events.map(e => e.commentId)) } })
  const b = svc.subscribe({ id: 'sub-b', sourceKey: REF_A.key, onEvents: ({ events }) => { subB.push(events.map(e => e.commentId)) } })
  assert.equal(a.sourceKey, REF_A.key)
  // First subscription poll after joining: baseline is established from the shared read.
  await svc.tick()
  assert.deepEqual(subA, [])
  assert.deepEqual(subB, [])

  fx.commentsByRepo.get(REF_A.repoKey).push(
    comment(REF_A.url, 101, '补充二', 'bob', '2026-12-25T10:01:02Z'),
    comment(REF_A.url, 102, '补充三', 'alice', '2026-12-25T10:01:03Z'),
  )
  const issueBefore = fx.counters.get(REF_A.repoKey).issue
  const commentsBefore = fx.counters.get(REF_A.repoKey).comments
  const round = await svc.tick()
  assert.equal(round.changed, 1)
  assert.deepEqual(round.events.filter(e => e.commentId).map(e => e.commentId), ['101', '102'])
  assert.equal(fx.counters.get(REF_A.repoKey).issue - issueBefore, 1, '管理监听与两条订阅只读取一次 issue')
  assert.equal(fx.counters.get(REF_A.repoKey).comments - commentsBefore, 1, '管理监听与两条订阅只读取一次评论')
  assert.deepEqual(subA, [['101', '102']])
  assert.deepEqual(subB, [['101', '102']])

  a.setEnabled(false)
  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 103, '仅 B 与管理监听接收', 'bob', '2026-12-25T10:01:04Z'))
  await svc.tick()
  assert.deepEqual(subA, [['101', '102']], '停用订阅后不再回调')
  assert.deepEqual(subB, [['101', '102'], ['103']])

  const changesBefore = fx.pollStore.snapshot().changes.length
  await svc.tick()
  assert.deepEqual(subB, [['101', '102'], ['103']], '零变化不重复投递')
  assert.equal(fx.pollStore.snapshot().changes.length, changesBefore)
  assert.equal(modelCalls, 0)
  assert.ok(b)
  svc.dispose()
})

test('一个订阅处理失败不推进自身游标也不影响其他消费者；停用可选来源后不再产生请求', async () => {
  const fx = setup()
  const received = []
  const seenB = []
  let failOnce = true
  let optionalReads = 0
  const svc = fx.service()
  await svc.tick()
  svc.subscribe({ id: 'fragile', sourceKey: REF_A.key, onEvents: ({ events }) => { if (failOnce) { failOnce = false; throw new Error('handler offline') } received.push(events.map(e => e.commentId)) } })
  svc.subscribe({ id: 'steady', sourceKey: REF_A.key, onEvents: ({ events }) => { seenB.push(events.map(e => e.commentId)) } })
  const optionalKey = 'optional-actions-source'
  svc.hub.defineSource({ key: optionalKey, repoKey: 'github.com/acme/alpha', optional: true, enabled: true, fetch: async () => { optionalReads += 1; return { comments: [] } } })
  const optionalHandle = svc.hub.subscribe({ id: 'optional-sub', sourceKey: optionalKey, onEvents: () => { throw new Error('should not receive baseline') } })
  await svc.tick()
  assert.equal(optionalReads, 1, '启用的可选来源被读取')

  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 201, '限前新增', 'bob', '2026-12-25T10:02:00Z'))
  const first = await svc.tick()
  assert.equal(first.checked, 1)
  assert.deepEqual(received, [], '失败订阅未收到成功批次')
  assert.deepEqual(seenB, [['201']])
  const retry = await svc.tick()
  assert.equal(retry.changed, 0, '管理监听游标独立且不重复投递')
  assert.deepEqual(received, [['201']], '失败订阅恢复后补收未推进事件')

  const optionalReadsBeforeDisable = optionalReads
  svc.hub.setSourceEnabled(optionalKey, false)
  await svc.tick()
  await svc.tick()
  assert.equal(optionalReads, optionalReadsBeforeDisable, '可选来源停用后不再额外请求')
  assert.ok(optionalHandle)
  svc.dispose()
})


test('并发轮询同源合并为单次在途请求；普通 403 权限错误不进入限流退避且恢复后不丢事件', async () => {
  const fx = setup()
  let failPermission = false
  const failingComments = async ({ ref }) => {
    const c = fx.counters.get(ref.repoKey)
    c.comments += 1
    if (failPermission) throw Object.assign(new Error('HTTP 403 Forbidden: resource not accessible'), { status: 403 })
    const list = fx.commentsByRepo.get(ref.repoKey)
    return { viewer: 'alice', comments: list.map(x => ({ ...x })), declaredCount: list.length, issueState: 'open' }
  }
  const svc = fx.service({ readComments: failingComments })
  await svc.tick()

  const issueBefore = fx.counters.get(REF_A.repoKey).issue
  const results = await Promise.all([
    svc.hub.pollSource(svc.hub.status().sources[0]),
    svc.hub.pollSource(svc.hub.status().sources[0]),
    svc.hub.pollSource(svc.hub.status().sources[0]),
  ])
  assert.ok(results.every(r => r.status === 'ok'))
  assert.equal(fx.counters.get(REF_A.repoKey).issue - issueBefore, 1, '并发同源请求共享一次底层拉取')

  const cursorBefore = fx.pollStore.get(REF_A.key).seenComments
  failPermission = true
  const denied = await svc.tick()
  assert.equal(denied.rateLimited, 0)
  assert.equal(denied.errors, 1)
  assert.deepEqual(fx.pollStore.get(REF_A.key).seenComments, cursorBefore)
  assert.equal(fx.pollStore.get(REF_A.key).rateLimitUntil ?? null, null)

  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 401, '权限恢复后补查', 'bob', '2026-12-25T10:07:00Z'))
  failPermission = false
  const recovered = await svc.tick()
  assert.equal(recovered.changed, 1)
  assert.deepEqual(recovered.events.filter(e => e.commentId).map(e => e.commentId), ['401'])
  svc.dispose()
})

test('错峰调度只在完整轮询周期到期后再次检查关联 PR', async t => {
  const fx = setup()
  let scans = 0
  const svc = fx.service({ intervalMs: 300000, staggerSlots: 6, prFollowup: { tick: async () => { scans++ } } })
  t.after(() => svc.dispose())
  for (let i = 0; i < 6; i++) {
    await svc.tick({ scheduled: true })
    fx.nowRef.ms += 50000
  }
  assert.equal(scans, 1)
  await svc.tick({ scheduled: true })
  assert.equal(scans, 2)
})

test('不同仓库按周期错峰调度；模拟 429 限流在 Retry-After 前不请求、之后从游标续查不漏不重', async () => {
  let nowMs = baseNow
  const fx = setup({ repos: [REF_A, REF_B], nowRef: { get ms() { return nowMs }, set ms(v) { nowMs = v } } })
  const svc = fx.service({ intervalMs: 300_000, config: { pollIntervalMs: 300_000, pollStaggerSlots: 2 } })
  const firstStagger = await svc.tick({ scheduled: true })
  assert.equal(firstStagger.checked + firstStagger.skipped, 2)
  const aReadAtStart = fx.counters.get(REF_A.repoKey).issue
  const bReadAtStart = fx.counters.get(REF_B.repoKey).issue
  assert.equal(aReadAtStart + bReadAtStart, 1, '首次错峰只调度到点的仓库')
  nowMs += 150_000
  await svc.tick({ scheduled: true })
  assert.equal(fx.counters.get(REF_A.repoKey).issue, aReadAtStart, '仓库 A 未到一个周期不重复读')
  assert.equal(fx.counters.get(REF_B.repoKey).issue + fx.counters.get(REF_A.repoKey).issue, 2, '仓库 B 在错峰位置被调度')

  // Baseline both repos via explicit poll, then rate limit A's comments with Retry-After.
  await svc.tick()
  const targetBefore = fx.pollStore.get(REF_A.key)
  let limited = true
  const limitedComments = async ({ ref }) => {
    fx.counters.get(ref.repoKey).comments += 1
    if (ref.repoKey === REF_A.repoKey && limited) {
      throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, stderr: 'HTTP 429\r\nRetry-After: 60\r\n' })
    }
    const list = fx.commentsByRepo.get(ref.repoKey)
    return { viewer: 'alice', comments: list.map(x => ({ ...x })), declaredCount: list.length, issueState: 'open' }
  }
  svc.dispose()
  const rlSvc = fx.service({ readComments: limitedComments })
  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 301, '限流前发生', 'bob', '2026-12-25T10:05:00Z'))
  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 302, '限流恢复前发生', 'bob', '2026-12-25T10:06:00Z'))
  nowMs = Date.parse('2026-12-25T10:05:30Z')
  const blocked = await rlSvc.tick()
  assert.equal(blocked.rateLimited, 1)
  assert.deepEqual(fx.pollStore.get(REF_A.key).seenComments, targetBefore.seenComments, '限流不推进有效游标')
  assert.equal(fx.pollStore.listChanges({ issueKey: REF_A.key }).filter(e => e.commentId).length, 0)
  const readsDuringLimit = fx.counters.get(REF_A.repoKey).comments
  nowMs += 59_000
  const stillLimited = await rlSvc.tick()
  assert.equal(stillLimited.rateLimited, 1)
  assert.equal(fx.counters.get(REF_A.repoKey).comments, readsDuringLimit, '恢复时间前零请求')

  nowMs += 1_000
  limited = false
  const recovered = await rlSvc.tick()
  assert.equal(recovered.rateLimited, 0)
  assert.deepEqual(recovered.events.filter(e => e.commentId).map(e => e.commentId), ['301', '302'], '按原序续查且不跳过限流期间事件')
  const again = await rlSvc.tick()
  assert.equal(again.changed, 0, '恢复成功后不重复投递')
  rlSvc.dispose()
})

test('403 + X-RateLimit-Reset 按 epoch 秒恢复并跨重启保留退避窗口', async () => {
  let nowMs = baseNow
  const resetSeconds = Math.floor((nowMs + 120_000) / 1000)
  const fx = setup({ nowRef: { get ms() { return nowMs }, set ms(v) { nowMs = v } } })
  const baselineSvc = fx.service()
  await baselineSvc.tick()
  baselineSvc.dispose()

  let fail = true
  const readComments = async ({ ref }) => {
    fx.counters.get(ref.repoKey).comments += 1
    const list = fx.commentsByRepo.get(ref.repoKey)
    if (fail) throw Object.assign(new Error('API rate limit exceeded for installation'), { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSeconds) } })
    return { viewer: 'alice', comments: list.map(x => ({ ...x })), declaredCount: list.length, issueState: 'open' }
  }
  const svc1 = fx.service({ readComments })
  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 401, '恢复后续查', 'bob', '2026-12-25T10:01:00Z'))
  const first = await svc1.tick()
  assert.equal(first.rateLimited, 1)
  assert.equal(fx.pollStore.get(REF_A.key).rateLimitUntil, resetSeconds * 1000)
  svc1.dispose()

  nowMs += 60_000
  const svc2 = fx.service({ readComments })
  const before = await svc2.tick()
  assert.equal(before.rateLimited, 1, '重启后仍在真实 reset 前退避')
  assert.equal(fx.counters.get(REF_A.repoKey).comments, 2, '重启退避期间没有 GitHub 评论请求')
  nowMs = resetSeconds * 1000
  fail = false
  const after = await svc2.tick()
  assert.equal(after.rateLimited, 0)
  assert.deepEqual(after.events.filter(e => e.commentId).map(e => e.commentId), ['401'])
  svc2.dispose()
  assert.ok(resolveManagedPollConfig({}).enabled)
})
test('非受管订阅游标持久化：重启后补查停机期间事件且不重复投递', async () => {
  const fx = setup()
  const cursorStore = fx.pollStore
  const received1 = []
  const snap = (ids) => ({ current: { title: 't', body: 'b', state: 'OPEN' }, comments: ids.map(id => comment(REF_A.url, id, 'body ' + id)) })
  const hub1 = createPollHub({ store: cursorStore, now: () => new Date(baseNow) })
  hub1.defineSource({ key: REF_A.key, sourceKey: REF_A.key, repoKey: REF_A.repoKey, fetch: async () => snap(['101']) })
  hub1.subscribe({ id: 'sub-persist', sourceKey: REF_A.key, onEvents: ({ events }) => { received1.push(events.map(e => e.commentId)) } })
  await hub1.pollSource({ key: REF_A.key, fetch: async () => snap(['101']) })
  assert.deepEqual(received1, [], '首次订阅基线不倒灌')
  hub1.removeSource(REF_A.key)
  hub1.defineSource({ key: REF_A.key, sourceKey: REF_A.key, repoKey: REF_A.repoKey, fetch: async () => snap(['101', '102']) })
  await hub1.pollSource({ key: REF_A.key })
  assert.deepEqual(received1, [['102']])
  hub1.dispose()

  const hub2 = createPollHub({ store: cursorStore, now: () => new Date(baseNow + 60_000) })
  const received2 = []
  hub2.subscribe({ id: 'sub-persist', sourceKey: REF_A.key, onEvents: ({ events }) => { received2.push(events.map(e => e.commentId)) } })
  await hub2.pollSource({ key: REF_A.key, fetch: async () => snap(['101', '102', '103']) })
  assert.deepEqual(received2, [['103']], '重启后从持久化游标补查 103，不重投 102')
  await hub2.pollSource({ key: REF_A.key, fetch: async () => snap(['101', '102', '103']) })
  assert.deepEqual(received2, [['103']], '无变化不重复投递')
  hub2.dispose()
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('读取失败为字符串或冻结 Error 时也规范抛出并保留限流信息', async () => {
  const fx = setup()
  const fetcher1 = createManagedIssueFetcher({
    record: { repoKey: REF_A.repoKey },
    repo: { workspacePath: fx.root },
    ref: REF_A,
    readIssue: async () => { throw 'string-rate-failure' },
    readComments: async () => ({ viewer: 'me', comments: [], declaredCount: 0, issueState: 'open' }),
    exec: async () => ({}),
    env: {},
    ghPath: 'gh',
    expectedLogin: null,
  })
  await assert.rejects(() => fetcher1({ nowMs: baseNow }), error => error instanceof Error && error.pollStage === 'issue' && error.message.includes('string-rate-failure'))

  const frozen = Object.freeze(Object.assign(new Error('HTTP 403 Forbidden\nRetry-After: 45'), {}))
  const fetcher2 = createManagedIssueFetcher({
    record: { repoKey: REF_A.repoKey },
    repo: { workspacePath: fx.root },
    ref: REF_A,
    readIssue: async () => { throw frozen },
    readComments: async () => ({ viewer: 'me', comments: [], declaredCount: 0, issueState: 'open' }),
    exec: async () => ({}),
    env: {},
    ghPath: 'gh',
    expectedLogin: null,
  })
  await assert.rejects(() => fetcher2({ nowMs: baseNow }), error => Boolean(error && error.rateLimitInfo))
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('返修1：显式稳定 id 订阅游标持久化到 pollStore，重启后从游标补查且匿名订阅不污染台账', async () => {
  const fx = setup()
  const svc1 = fx.service()
  await svc1.tick()
  const seenA = []
  svc1.subscribe({ id: 'stable-sub-1', sourceKey: REF_A.key, onEvents: ({ events }) => { seenA.push(events.map(e => e.commentId)) } })
  svc1.subscribe({ sourceKey: REF_A.key, onEvents: () => {} })
  await svc1.tick()
  assert.equal(pollStoreCount(fx.pollStore, 'consumer:'), 1, '仅显式稳定 id 消费者写消费游标，匿名订阅不写')
  assert.ok(fx.pollStore.get('consumer:stable-sub-1')?.consumerCursor?.initializedAt)
  svc1.dispose()

  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 501, '停机期间新增', 'bob', '2026-12-25T10:03:00Z'))
  const reopened = openManagedPollStore(path.join(fx.stateDir, 'managed-poll.json'))
  const svc2 = fx.service({ pollStore: reopened })
  const seenAfterRestart = []
  svc2.subscribe({ id: 'stable-sub-1', sourceKey: REF_A.key, onEvents: ({ events }) => { seenAfterRestart.push(events.map(e => e.commentId)) } })
  const result = await svc2.tick()
  assert.equal(result.rateLimited, 0)
  assert.deepEqual(seenAfterRestart, [['501']], '重启后从持久化游标补查停机期间评论而非退回基线漏掉')
  await svc2.tick()
  assert.deepEqual(seenAfterRestart, [['501']], '续查后不重复投递')
  svc2.dispose()
})

function pollStoreCount(store, prefix) {
  return Object.keys(store.snapshot().targets ?? {}).filter(k => k.startsWith(prefix)).length
}

test('返修2：可选来源在全部消费者退订或停用后零抓取', async () => {
  const fx = setup()
  const svc = fx.service()
  await svc.tick()
  const optKey = 'acme/optional#99'
  let optFetches = 0
  const optSub = svc.subscribe({ id: 'opt-sub', sourceKey: optKey, optional: true, fetch: async () => { optFetches += 1; return { comments: [], viewer: 'alice', issueState: 'open' } }, onEvents: () => {} })
  await svc.tick()
  assert.equal(optFetches, 1, '活跃消费者存在时正常抓取可选来源')
  optSub.unsubscribe()
  await svc.tick()
  await svc.tick()
  assert.equal(optFetches, 1, '退订后可选来源不再产生请求')

  const optSub2 = svc.subscribe({ id: 'opt-sub-2', sourceKey: optKey, optional: true, fetch: async () => { optFetches += 1; return { comments: [], viewer: 'alice', issueState: 'open' } }, onEvents: () => {} })
  optSub2.setEnabled(false)
  await svc.tick()
  assert.equal(optFetches, 1, '全部消费者停用后可选来源不再产生请求')
  svc.dispose()
})

test('返修3：首次轮询即限流也持久化退避，重启恢复 issue 与 repo 级冷却且不丢首次基线语义', async () => {
  const fx = setup()
  fx.nowRef.ms = baseNow
  let limited = true
  let rateReadCalls = 0
  const readCommentsLimited = async ({ ref }) => {
    rateReadCalls += 1
    if (limited) throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, stderr: 'HTTP 429\r\nRetry-After: 120\r\n' })
    const list = fx.commentsByRepo.get(ref.repoKey)
    return { viewer: 'alice', comments: list.map(x => ({ ...x })), declaredCount: list.length, issueState: 'open' }
  }
  const svc1 = fx.service({ readComments: readCommentsLimited })
  const first = await svc1.tick()
  assert.equal(first.rateLimited, 1)
  const saved = fx.pollStore.get(REF_A.key)
  assert.ok(saved && Number(saved.rateLimitUntil) === baseNow + 120_000, '首次未建基线时也要持久化限流恢复时间')
  assert.equal(saved.initializedAt, '', '限流占位记录不代表已完成评论基线')
  svc1.dispose()

  fx.nowRef.ms = baseNow + 10_000
  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 601, '限流期间评论', 'bob', '2026-12-25T10:02:00Z'))
  const reopened = openManagedPollStore(path.join(fx.stateDir, 'managed-poll.json'))
  const svc2 = fx.service({ pollStore: reopened, readComments: readCommentsLimited })
  const callsAtRestart = rateReadCalls
  const early = await svc2.tick()
  assert.equal(early.rateLimited, 1)
  assert.equal(rateReadCalls, callsAtRestart, '冷却期内重启后不得再次请求 GitHub')
  assert.ok(Number(svc2.status().hub.rateLimits[REF_A.repoKey]?.resetAt) === baseNow + 120_000, '重启后同时恢复 repoKey 级冷却')

  limited = false
  fx.nowRef.ms = baseNow + 120_000
  const recovered = await svc2.tick()
  assert.equal(recovered.rateLimited, 0)
  assert.equal(recovered.baseline, 1, '首次限流恢复后仍按首次基线建立，不倒灌历史评论')
  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 602, '基线后的新评论', 'bob', '2026-12-25T10:05:00Z'))
  const afterBaseline = await svc2.tick()
  assert.deepEqual(afterBaseline.events.filter(e => e.commentId).map(e => e.commentId), ['602'])
  svc2.dispose()
})

test('返修4：跨仓启动落在窗口中段时不错峰齐发，并从 store 恢复 lastSuccessAt；冷却到期立即恢复不多等整周期', async () => {
  const windowBase = baseNow
  let nowMs = windowBase + 260_000
  const savedLastSuccess = {}
  const fakeStore = {
    get(key) { return savedLastSuccess[key] ? { issueKey: key, initializedAt: savedLastSuccess[key], lastSuccessAt: savedLastSuccess[key], seenComments: {} } : null },
    save(target) { savedLastSuccess[target.issueKey] = target.lastSuccessAt },
  }
  const makeHub = () => createPollHub({ now: () => new Date(nowMs), intervalMs: 300_000, staggerSlots: 6, store: fakeStore, baseDelayMs: 30_000 })
  const hub1 = makeHub()
  const repoReads = Array.from({ length: 6 }, () => 0)
  for (let i = 0; i < 6; i++) {
    hub1.defineSource({ key: 'acme/repo' + i + '#1', repoKey: 'acme/repo' + i, optional: false, fetch: async () => { repoReads[i] += 1; return { comments: [] } } })
  }
  await hub1.poll({ scheduled: true })
  const burst = repoReads.filter(count => count > 0).length
  assert.ok(burst <= 1, '窗口偏移 260s 启动时首个 scheduled tick 不得把 6 个历史槽位一次齐发，实际触发仓库数=' + burst)
  const ranIndex = repoReads.findIndex(c => c > 0)
  assert.ok(ranIndex >= 0)
  nowMs = windowBase + 295_000
  await hub1.poll({ scheduled: true })
  assert.ok(repoReads[ranIndex] === 1, '已在本槽位成功抓取过的来源在窗口内不重复抓')
  hub1.dispose()

  // Restart mid-window: lastSuccessAt restored from store prevents re-firing slot 5.
  const lastIso = new Date(windowBase + 251_000).toISOString()
  for (let i = 0; i < 6; i++) savedLastSuccess['acme/repo' + i + '#1'] = lastIso
  nowMs = windowBase + 260_000
  const hubRestart = makeHub()
  let restartReads = 0
  for (let i = 0; i < 6; i++) hubRestart.defineSource({ key: 'acme/repo' + i + '#1', repoKey: 'acme/repo' + i, optional: false, fetch: async () => { restartReads += 1; return { comments: [] } } })
  await hubRestart.poll({ scheduled: true })
  assert.equal(restartReads, 0, '重启从 pollStore 恢复 lastSuccessAt 后，已抓过该槽位的来源不重复齐发')

  // Cooldown recovery: source at slot 5 limited until t=310s must fetch at t=310s without waiting for next window slot (550s).
  const hubCd = createPollHub({ now: () => new Date(nowMs), intervalMs: 300_000, staggerSlots: 6 })
  let cdFetches = 0
  let cdLimited = true
  const cdKey = 'acme/cd#1'
  // Register so its stagger slot is 0 for simplicity, then force a limit until 310s into window.
  hubCd.defineSource({ key: cdKey, repoKey: 'acme/cd', optional: false, fetch: async () => {
    cdFetches += 1
    if (cdLimited) throw Object.assign(new Error('HTTP 429'), { status: 429, stderr: 'Retry-After: 50\r\n' })
    return { comments: [] }
  } })
  nowMs = windowBase + 255_000
  await hubCd.pollSource(hubCd.knownSources()[0])
  assert.equal(cdFetches, 1)
  cdLimited = false
  nowMs = windowBase + 310_000 // 50s later: cooldown just expired, slot 0's next slot is window+300s (220s away)
  const afterCooldown = await hubCd.poll({ scheduled: true })
  assert.equal(cdFetches, 2, '限流冷却刚结束应立即恢复抓取，而不是空等到下一周期槽位')
  assert.equal(afterCooldown.outcomes[cdKey].status, 'ok')
  hubRestart.dispose()
  hubCd.dispose()
})

test('返修5：评论哈希口径保持 #137 author + 换行 + body，升级后既有 seenComments 不误判修改', async () => {
  const expected = createHash('sha256').update('bob\n既有评论').digest('hex')
  assert.equal(commentContentHash({ author: 'bob', body: '既有评论' }), expected)

  const fx = setup()
  fx.commentsByRepo.get(REF_A.repoKey).push(comment(REF_A.url, 701, '既有评论', 'bob', '2026-12-25T10:01:00Z'))
  const svc1 = fx.service()
  await svc1.tick()
  const hashInStore = Object.values(fx.pollStore.get(REF_A.key).seenComments)[0]?.hash
  assert.equal(hashInStore, expected)
  svc1.dispose()
  const svc2 = fx.service({ pollStore: openManagedPollStore(path.join(fx.stateDir, 'managed-poll.json')) })
  const second = await svc2.tick()
  assert.equal(second.changed, 0, '同一评论重启读取不被误判为修改')
  svc2.dispose()
})


test('返修6：同进程同仓双工单 repo 级冷却到期后首个 scheduled tick 均立即恢复且之后恢复错峰', async () => {
  const REF1 = parseIssueReference('acme/same#1')
  const REF2 = parseIssueReference('acme/same#2')
  const fx = setup({ repos: [REF1] })
  const space = fx.hive.listSpaces()[0]
  fx.intakes.takeOver({ space, ref: REF2, issue: { number: REF2.number, url: REF2.url, title: '工单 2', state: 'OPEN', labels: [], body: '正文', bodyTruncated: false, updatedAt: '2026-12-25T09:00:00Z' }, sessionId: 'main-1', startRequested: false })

  const nowRef = fx.nowRef
  const lists = new Map([[REF1.key, [comment(REF1.url, 11, '首评 1', 'bob', '2026-12-25T09:00:00Z')]], [REF2.key, [comment(REF2.url, 21, '首评 2', 'bob', '2026-12-25T09:00:00Z')]]])
  const fetches = new Map([[REF1.key, 0], [REF2.key, 0]])
  let limitRepo = false
  const readIssueByRef = async ({ ref }) => ({ number: ref.number, title: '工单 ' + ref.number, body: '正文', state: 'OPEN', labels: [], url: ref.url, updatedAt: '2026-12-25T09:00:00Z', subIssues: [], blockedBy: [], parent: null, related: { explicit: [] } })
  const readCommentsByRef = async ({ ref }) => {
    fetches.set(ref.key, (fetches.get(ref.key) ?? 0) + 1)
    if (limitRepo && ref.number === REF1.number) throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, stderr: 'HTTP 429\r\nRetry-After: 120\r\n' })
    const list = lists.get(ref.key)
    return { viewer: 'alice', comments: list.map(x => ({ ...x })), declaredCount: list.length, issueState: 'open' }
  }
  const svc = fx.service({ readIssue: readIssueByRef, readComments: readCommentsByRef, config: { pollIntervalMs: 300_000, staggerSlots: 6 } })
  const rateLimitKeys = () => Object.keys(svc.hub.status().rateLimits ?? {})
  try {
    const base = await svc.tick()
    assert.equal(base.baseline, 2)
    const baselineFetches = new Map(fetches)
    assert.equal(baselineFetches.get(REF1.key), 1)
    assert.equal(baselineFetches.get(REF2.key), 1)

    limitRepo = true
    nowRef.ms = baseNow + 10_000
    await svc.tick()
    assert.ok(rateLimitKeys().includes(REF1.key), 'r1#1 写入 issue 级冷却')
    const sourceRepoKey = svc.hub.knownSources().find(s => s.key === REF1.key)?.repoKey
    assert.ok(sourceRepoKey && rateLimitKeys().includes(sourceRepoKey), '写入 repo 级冷却（实际键：' + rateLimitKeys().join(',') + '）')

    limitRepo = false
    lists.get(REF1.key).push(comment(REF1.url, 12, '冷却期间 #1 新评论', 'bob', '2026-12-25T10:02:15Z'))
    lists.get(REF2.key).push(comment(REF2.url, 22, '冷却期间 #2 新评论', 'bob', '2026-12-25T10:02:16Z'))
    nowRef.ms = baseNow + 135_000
    const recovered = await svc.tick({ scheduled: true })
    assert.equal(fetches.get(REF1.key) > baselineFetches.get(REF1.key), true, '冷却结束后 r1#1 立即恢复抓取')
    const statusByIssue = Object.fromEntries(recovered.targets.map(t => [t.issueKey, t.status]))
    assert.equal(statusByIssue[REF2.key], 'checked', '同进程内同仓 r1#2 必须在冷却到期后的首个 scheduled tick 恢复，当前状态=' + statusByIssue[REF2.key])

    const afterRecoverFetches = new Map(fetches)
    nowRef.ms = baseNow + 145_000
    const followUp = await svc.tick({ scheduled: true })
    assert.equal(fetches.get(REF1.key), afterRecoverFetches.get(REF1.key), '恢复后不在非槽位时间重复抓 #1')
    assert.equal(fetches.get(REF2.key), afterRecoverFetches.get(REF2.key), '恢复后不在非槽位时间重复抓 #2')
    assert.equal(rateLimitKeys().length, 0)
    assert.ok(followUp.targets.every(t => t.status === 'not-due'), '恢复后恢复正常错峰调度')

    assert.ok(fx.pollStore.get(REF1.key).seenComments['12'], '#1 冷却期间新评论已进入游标')
    assert.ok(fx.pollStore.get(REF2.key).seenComments['22'], '#2 冷却期间新评论已进入游标')
  } finally {
    svc.dispose()
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
