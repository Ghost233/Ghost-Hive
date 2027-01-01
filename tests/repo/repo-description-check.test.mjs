import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHarness, sampleNote } from './fixture.mjs'
import { createRepoDescriptionService, readRepoVersion, DEFAULT_REPO_CHECK_INTERVAL_MINUTES } from '../../plugin/dsh-ghost-hive/lib/repo/index.js'

const T0 = Date.parse('2026-12-25T00:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

function clock(start = T0) {
  let current = start
  return { now: () => current, advance(ms) { current += ms; return current }, set(ms) { current = ms } }
}

async function initialize(h, repo, note = sampleNote()) {
  const first = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: repo, fromSessionId: 'session-manager' })
  assert.equal(first.delivered, true)
  h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: note })
  const detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: repo })
  assert.equal(detail.repository.status, 'ready')
  return first.ownerSessionId
}

function promptCalls(h) { return h.calls.filter(c => c.type === 'prompt') }
function outcomeFor(result, repoName) { return result.find(item => item.repoName === repoName || item.repositoryKey === repoName) }

test('未变化零模型：首次生成即绑定请求时确定性版本，同版本到期不唤醒负责人也不创建说明', async () => {
  const c = clock()
  const reads = []
  const h = createHarness({ mode: 'multi', now: c.now, readVersion: (p) => { reads.push(p); return { ok: true, commit: 'commit-a' } } })
  try {
    const first = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(first, 'payments').outcome, 'uninitialized')
    assert.equal(outcomeFor(first, 'web-console').outcome, 'uninitialized')
    assert.equal(outcomeFor(first, 'coordination-hub').outcome, 'coordination-skipped')
    assert.equal(promptCalls(h).length, 0, '未初始化仓库不唤醒')
    assert.equal(h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories.every(r => r.status === 'missing'), true)
    assert.equal(reads.some(p => p.includes('ws-coord')), false, '协调仓版本也不读取')

    await initialize(h, 'payments')
    assert.equal(promptCalls(h).length, 1, '仅手动初始化唤醒一次')
    assert.match(promptCalls(h)[0].request.content[0].text, /commit-a/, '初次生成提示必须告知程序在请求发出时已核对的版本')
    const before = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(before.repository.version, 'commit-a', '有效说明保存时即关联请求时版本，不等到第一次轮询才补基线')
    const baseline = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(baseline, 'payments').outcome, 'current')
    assert.equal(promptCalls(h).length, 1, '首次轮询同版本不唤醒')
    const after = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories.find(r => r.repoName === 'payments')
    assert.equal(after.version, 'commit-a')
    assert.equal(after.summary, before.repository.description.summary)

    c.advance(DAY / 2)
    const early = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(early, 'payments').outcome, 'not-due')
    assert.equal(promptCalls(h).length, 1)
    c.advance(DAY / 2)
    const same = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(same, 'payments').outcome, 'current')
    assert.equal(promptCalls(h).length, 1, '无版本变化不唤醒负责人')
    assert.ok(reads.length >= 2)
  } finally { h.service.dispose(); fs.rmSync(h.root, { recursive: true, force: true }) }
})

test('版本变化只叫负责人一次：未改职责保留原文；职责变化后主管读到更新内容；失败保留并可手动刷新', async () => {
  const c = clock()
  let version = { ok: true, commit: 'v1' }
  const h = createHarness({ mode: 'multi', now: c.now, readVersion: () => version })
  try {
    const ownerId = await initialize(h, 'payments')
    await h.service.tickRepoChecks()
    assert.equal(promptCalls(h).length, 1)
    version = { ok: true, commit: 'v2' }
    c.advance(DAY)
    const queued = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(queued, 'payments').outcome, 'queued')
    assert.equal(promptCalls(h).length, 2, '只有版本变动才发出一次判断请求')
    const request = promptCalls(h)[1].request
    const text = request.content[0].text
    assert.match(text, /v1/)
    assert.match(text, /v2/)
    assert.match(text, /unchanged/)
    assert.match(text, /职责/)
    const mapPending = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories.find(r => r.repoName === 'payments')
    assert.equal(mapPending.version, 'v1')
    assert.equal(mapPending.summary, sampleNote().summary)

    c.advance(60_000)
    const requestId = text.match(/repo-note-[A-Za-z0-9_-]+/)[0]
    h.replyNote(ownerId, { requestId, unchanged: true })
    await h.flush()
    const kept = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(kept.repository.description.summary, sampleNote().summary)
    assert.equal(kept.repository.description.boundaries, sampleNote().boundaries)
    assert.equal(kept.repository.version, 'v2')
    assert.equal(kept.repository.revision, 1, '保留原文不制造新版本')
    assert.equal(kept.repository.failure, null)
    assert.equal(promptCalls(h).length, 2)
    const sameAfterReply = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(sameAfterReply, 'payments').outcome, 'current')
    assert.equal(promptCalls(h).length, 2, '负责人确认保留后同版本不再次唤醒')

    version = { ok: true, commit: 'v3' }
    c.advance(DAY)
    await h.service.tickRepoChecks()
    assert.equal(promptCalls(h).length, 3)
    const changed = { ...sampleNote(), summary: '负责结算与资金清分，新增多币种清分职责。', responsibilities: '负责支付、退款、对账、多币种清分与结算。' }
    h.replyNote(ownerId, { requestId: promptCalls(h)[2].request.content[0].text.match(/repo-note-[A-Za-z0-9_-]+/)[0], description: changed })
    await h.flush()
    const updated = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(updated.repository.description.summary, changed.summary)
    assert.equal(updated.repository.description.responsibilities, changed.responsibilities)
    assert.equal(updated.repository.version, 'v3')
    assert.equal(updated.repository.revision, 2)

    version = { ok: true, commit: 'v4' }
    c.advance(DAY)
    await h.service.tickRepoChecks()
    assert.equal(promptCalls(h).length, 4)
    h.replyNote(ownerId, { requestId: promptCalls(h)[3].request.content[0].text.match(/repo-note-[A-Za-z0-9_-]+/)[0], unchanged: true })
    await h.flush()
    const stillUpdated = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(stillUpdated.repository.description.summary, changed.summary, '后续保留原文保留的是已更新版本')
    assert.equal(stillUpdated.repository.version, 'v4')
    assert.equal(stillUpdated.repository.revision, 2)

    version = { ok: true, commit: 'v5' }
    c.advance(DAY)
    await h.service.tickRepoChecks()
    assert.equal(promptCalls(h).length, 5)
    h.replyNote(ownerId, 'not-json')
    await h.flush()
    const failed = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(failed.repository.description.summary, changed.summary)
    assert.equal(failed.repository.version, 'v4', '核对失败不推进版本')
    assert.equal(failed.repository.failure.kind, 'version-check')
    assert.match(failed.repository.failure.reason, /仓库说明/)
    assert.equal(failed.repository.status, 'ready')

    c.advance(1000)
    const notDueAfterFailure = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(notDueAfterFailure, 'payments').outcome, 'not-due', '失败后等待间隔再重试')

    version = { ok: false, reason: 'git 仓库不可读' }
    c.advance(DAY)
    const readFailed = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(readFailed, 'payments').outcome, 'failed')
    assert.equal(promptCalls(h).length, 5, '读版本失败不唤醒负责人')
    const afterReadFailed = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(afterReadFailed.repository.description.summary, changed.summary)
    assert.match(afterReadFailed.repository.failure.reason, /git 仓库不可读/)

    version = { ok: true, commit: 'v5' }
    c.advance(DAY)
    await h.service.tickRepoChecks()
    assert.equal(promptCalls(h).length, 6, '失败后仍按新版本重试')

    const manual = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', refresh: true })
    assert.equal(manual.delivered, true)
    assert.equal(manual.refresh, true)
    assert.equal(manual.duplicate, true, '已有版本核对在途时手动刷新并入同一在途请求，防重复唤醒')
    const refreshed = { ...changed, boundaries: '不管理用户账户余额与风控，新增不承担跨境合规申报。' }
    h.replyNote(ownerId, { requestId: manual.requestId, description: refreshed })
    await h.flush()
    const final = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(final.repository.description.boundaries, refreshed.boundaries)
    assert.equal(final.repository.failure, null)
    assert.equal(final.repository.version, 'v5')
  } finally { h.service.dispose(); fs.rmSync(h.root, { recursive: true, force: true }) }
})

test('默认每天一次且时间可调：全局与单仓停用立即生效，人工刷新不被定时停用拦截，重启沿用配置与基线', async () => {
  const c = clock()
  let reads = 0
  let version = 'v1'
  const readVersion = () => { reads += 1; return { ok: true, commit: version } }
  const h = createHarness({ mode: 'multi', now: c.now, readVersion })
  try {
    const status = h.service.repoCheckStatus({ spaceId: h.spaces.spaceId })
    assert.equal(status.enabled, true)
    assert.equal(status.intervalMinutes, DEFAULT_REPO_CHECK_INTERVAL_MINUTES)
    assert.equal(DEFAULT_REPO_CHECK_INTERVAL_MINUTES, 1440)
    assert.equal(status.default.intervalMinutes, 1440)
    await initialize(h, 'payments')
    assert.equal(reads, 1, '初次生成请求发出时只读取一次确定性版本')
    await h.service.tickRepoChecks()
    assert.equal(reads, 2, '初次生成后的首轮轮询必须再读一次 Git 核对，不因未到间隔跳过')

    const configured = h.service.configureRepoChecks({ spaceId: h.spaces.spaceId, intervalMinutes: 5 })
    assert.equal(configured.intervalMinutes, 5)
    assert.equal(configured.enabled, true)
    version = 'v2'
    c.advance(4 * 60_000)
    const early = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(early, 'payments').outcome, 'not-due')
    assert.equal(reads, 2)
    c.advance(60_000)
    const due = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(due, 'payments').outcome, 'queued')
    assert.equal(reads, 3)
    assert.equal(promptCalls(h).length, 2)
    h.replyNote(promptCalls(h)[1].request.sessionId, { requestId: promptCalls(h)[1].request.content[0].text.match(/repo-note-[A-Za-z0-9_-]+/)[0], description: sampleNote() })
    await h.flush()

    h.service.configureRepoChecks({ spaceId: h.spaces.spaceId, enabled: false })
    version = 'v3'
    c.advance(DAY)
    const disabled = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(disabled, 'payments').outcome, 'disabled')
    assert.equal(reads, 3)
    assert.equal(promptCalls(h).length, 2)
    const manualWhileDisabled = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', refresh: true })
    assert.equal(manualWhileDisabled.delivered, true, '停用仅停定时检查，不拦手动刷新')
    h.replyNote(manualWhileDisabled.ownerSessionId, { requestId: manualWhileDisabled.requestId, description: { ...sampleNote(), keyBusiness: '手动刷新后的关键业务。' } })
    await h.flush()
    const manualRecord = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(manualRecord.repository.description.keyBusiness, '手动刷新后的关键业务。')

    h.service.configureRepoChecks({ spaceId: h.spaces.spaceId, enabled: true, intervalMinutes: 10 })
    assert.equal(h.service.repoCheckStatus({ spaceId: h.spaces.spaceId }).intervalMinutes, 10)
    const settingsFile = path.join(h.stateDir, 'repo-description-checks.json')
    const persisted = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    assert.equal(persisted.spaces[h.spaces.spaceId].intervalMinutes, 10)
    assert.equal(persisted.spaces[h.spaces.spaceId].enabled, true)

    h.service.dispose()
    const restarted = createRepoDescriptionService({ ctx: h.ctx, store: h.store, stateDir: h.stateDir, consult: h.consult, authorizeRead: h.authorizeRead, canAct: () => true, assertCoordinator: (id, sid) => id === h.spaces.spaceId && sid === 'session-manager', now: c.now, readVersion })
    try {
      assert.equal(restarted.repoCheckStatus({ spaceId: h.spaces.spaceId }).intervalMinutes, 10)
      assert.equal(restarted.repoCheckStatus({ spaceId: h.spaces.spaceId }).enabled, true)
      const beforeRestartPrompt = h.calls.filter(x => x.type === 'create').length
      c.advance(9 * 60_000)
      const restartEarly = await restarted.tickRepoChecks()
      assert.equal(outcomeFor(restartEarly, 'payments').outcome, 'not-due')
      c.advance(60_000)
      const restartDue = await restarted.tickRepoChecks()
      assert.equal(outcomeFor(restartDue, 'payments').outcome, 'current', '重启后仍记住上一轮手动刷新时间与版本基线，不重复唤醒负责人')
      assert.equal(h.calls.filter(x => x.type === 'create').length, beforeRestartPrompt)
    } finally { restarted.dispose() }

    h.service.configureRepoChecks({ enabled: false })
    const globalOff = h.service.repoCheckStatus({ spaceId: h.spaces.spaceId })
    assert.equal(globalOff.enabled, true, '单仓显式配置优先于全局默认')
    const otherSpace = h.store.createSpace({ name: 'Other' })
    assert.equal(h.service.repoCheckStatus({ spaceId: otherSpace.id }).enabled, false)
    h.service.configureRepoChecks({ enabled: true, intervalMinutes: 120 })
    assert.equal(h.service.repoCheckStatus({ spaceId: otherSpace.id }).intervalMinutes, 120)
    assert.equal(h.service.repoCheckStatus({ spaceId: h.spaces.spaceId }).intervalMinutes, 10, '单仓覆盖不被全局默认改写')
  } finally { h.service.dispose(); fs.rmSync(h.root, { recursive: true, force: true }) }
})

test('版本读取来自真实 Git HEAD（只读确定性命令），无提交或非仓库返回明确失败原因', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-repo-ver-'))
  try {
    assert.equal((await readRepoVersion(path.join(root, 'missing'))).ok, false)
    const repo = path.join(root, 'repo')
    fs.mkdirSync(repo)
    execFileSync('git', ['init', '-q'], { cwd: repo })
    assert.equal((await readRepoVersion(repo)).ok, false, '无提交不算有效版本')
    execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'one'], { cwd: repo })
    const one = await readRepoVersion(repo)
    assert.equal(one.ok, true)
    assert.match(one.commit, /^[0-9a-f]{40}$/)
    assert.equal(typeof one.branch, 'string')
    execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'two'], { cwd: repo })
    const two = await readRepoVersion(repo)
    assert.notEqual(two.commit, one.commit)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
test('真实 Git 临时仓：初次生成绑定请求发出时 HEAD；生成后首次轮询前的新提交被检测并只唤醒一次', async () => {
  for (const early of [false, true]) {
    const c = clock()
    const h = createHarness({ mode: 'multi', now: c.now })
    try {
      const dir = path.join(h.root, 'ws-pay')
      fs.mkdirSync(dir, { recursive: true })
      const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      git('init', '-q')
      const commit = message => git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', message)
      commit('first')
      const firstHead = git('rev-parse', 'HEAD').trim()
      const ownerId = await initialize(h, 'payments')
      const firstPrompt = promptCalls(h)[0].request.content[0].text
      assert.ok(firstPrompt.includes(firstHead), '初次生成请求发出时即包含已核对的 HEAD')
      const ready = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
      assert.equal(ready.repository.version, firstHead, '有效说明只关联请求时读到的版本')

      if (early) {
        commit('before-first-check')
        const secondHead = git('rev-parse', 'HEAD').trim()
        assert.notEqual(secondHead, firstHead)
        const firstScan = await h.service.tickRepoChecks()
        assert.equal(outcomeFor(firstScan, 'payments').outcome, 'queued', early)
        assert.equal(promptCalls(h).length, 2, '早期新提交在首次轮询即触发一次核对')
        const checkPrompt = promptCalls(h)[1].request.content[0].text
        assert.ok(checkPrompt.includes(firstHead) && checkPrompt.includes(secondHead))
        assert.equal(h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' }).repository.version, firstHead, '回复前不提前推进版本')
        c.advance(DAY + 1)
        const pendingScan = await h.service.tickRepoChecks()
        assert.equal(outcomeFor(pendingScan, 'payments').outcome, 'checking', '在途核对不重复唤醒')
        assert.equal(promptCalls(h).length, 2)
        const requestId = checkPrompt.match(/repo-note-[A-Za-z0-9_-]+/)[0]
        h.replyNote(ownerId, { requestId, unchanged: true })
        await h.flush()
        const kept = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
        assert.equal(kept.repository.version, secondHead)
        assert.equal(kept.repository.revision, 1)
        assert.equal(kept.repository.failure, null)
        const settled = await h.service.tickRepoChecks()
        assert.equal(outcomeFor(settled, 'payments').outcome, 'current')
        assert.equal(promptCalls(h).length, 2)
      } else {
        const firstScan = await h.service.tickRepoChecks()
        assert.equal(outcomeFor(firstScan, 'payments').outcome, 'current')
        assert.equal(promptCalls(h).length, 1, '无变化不唤醒')
        c.advance(DAY + 1)
        const secondScan = await h.service.tickRepoChecks()
        assert.equal(outcomeFor(secondScan, 'payments').outcome, 'current')
        assert.equal(promptCalls(h).length, 1)
        commit('later')
        c.advance(DAY + 1)
        const changedScan = await h.service.tickRepoChecks()
        assert.equal(outcomeFor(changedScan, 'payments').outcome, 'queued')
        assert.equal(promptCalls(h).length, 2)
      }
    } finally {
      h.service.dispose()
      fs.rmSync(h.root, { recursive: true, force: true })
    }
  }
})
test('手动刷新有效说明绑定请求发出时版本：回复到达前 HEAD 前进不被当作已核实，下个周期仍触发核对', async () => {
  const c = clock()
  let version = { ok: true, commit: 'v1' }
  const h = createHarness({ mode: 'multi', now: c.now, readVersion: () => version })
  try {
    const ownerId = await initialize(h, 'payments')
    assert.equal(h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' }).repository.version, 'v1')
    version = { ok: true, commit: 'v2' }
    const manual = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', refresh: true })
    assert.equal(manual.delivered, true)
    assert.match(promptCalls(h)[1].request.content[0].text, /v2/, '刷新请求发出时包含已核对的 HEAD')
    version = { ok: true, commit: 'v3' }
    const refreshed = { ...sampleNote(), boundaries: '手动刷新请求发出后新增边界；回复前 HEAD 已前进但未被当作已核实。' }
    h.replyNote(ownerId, { requestId: manual.requestId, description: refreshed })
    await h.flush()
    const record = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(record.repository.description.boundaries, refreshed.boundaries)
    assert.equal(record.repository.revision, 2)
    assert.equal(record.repository.version, 'v2', '手动刷新只关联请求时读到的版本，而非回复时 v3')
    assert.equal(record.repository.failure, null)

    const immediate = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(immediate, 'payments').outcome, 'current', '刷新成功后的正常间隔重新计时且无变化不唤醒')
    assert.equal(promptCalls(h).length, 2)
    c.advance(DAY)
    const due = await h.service.tickRepoChecks()
    assert.equal(outcomeFor(due, 'payments').outcome, 'queued', 'v2 到 v3 的变化在下个周期被检测')
    assert.equal(promptCalls(h).length, 3)
    const checkPrompt = promptCalls(h)[2].request.content[0].text
    assert.match(checkPrompt, /v2/)
    assert.match(checkPrompt, /v3/)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
