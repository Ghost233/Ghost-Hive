import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHarness, sampleNote } from './fixture.mjs'

test('绑定初始化默认关闭零唤醒，显式开启后单仓只生成一次，概览先给职责、详情复用同一版本', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    assert.equal(h.store.getSpace(h.spaces.spaceId).repoDescriptionInitOnBind, false)
    const disabled = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-main' })
    assert.equal(disabled.status, 'skipped')
    assert.equal(disabled.skipped, true)
    assert.equal(disabled.delivered, false)
    assert.equal(h.calls.length, 0, '默认关闭不得创建负责人或投递')

    const enabled = h.store.updateSpace({ spaceId: h.spaces.spaceId, repoDescriptionInitOnBind: true })
    assert.equal(enabled.repoDescriptionInitOnBind, true)
    assert.equal(h.calls.length, 0, '切换开关不得顺带唤醒尚未生成的仓库')
    const first = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-main' })
    assert.equal(first.status, 'pending')
    assert.equal(first.delivered, true)
    assert.equal(first.updated, false, 'pending 仅表示请求已接受，说明尚未更新')
    assert.deepEqual(h.calls.filter(c => c.type === 'create').map(c => c.workspaceId), ['ws-main'])
    const prompt = h.calls.find(c => c.type === 'prompt').request.content[0].text
    assert.match(prompt, /只读要求/)
    assert.match(prompt, /不要修改任何文件/)
    assert.match(prompt, /不是.*HIVE-REPLY|不要把它当作咨询答复/)
    assert.equal(h.calls.filter(c => c.type === 'preset').at(-1).preset, 'read-only')

    const during = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(during.repositories[0].status, 'pending')
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    await h.flush()
    const beforeRepeat = h.calls.length
    const repeated = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-main' })
    assert.equal(repeated.status, 'ready')
    assert.equal(repeated.reused, true)
    assert.equal(repeated.updated, false)
    assert.equal(repeated.delivered, false)
    assert.equal(h.calls.length, beforeRepeat, '重复绑定不得重复创建负责人或投递')

    const map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].summary, sampleNote().summary)
    assert.equal(map.repositories[0].hasDetail, true)
    const detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'ws-main' })
    assert.equal(detail.repository.summary, sampleNote().summary)
    assert.equal(detail.repository.description.responsibilities, sampleNote().responsibilities)
    assert.equal(detail.repository.revision, map.repositories[0].revision)
    const raw = JSON.parse(fs.readFileSync(h.stateDir + '/repo-descriptions.json', 'utf8'))
    assert.equal(Object.keys(raw.records).length, 1, '说明只存一份，不另存第二份简介')
    assert.deepEqual(Object.keys(raw.records), [h.spaces.spaceId + '::github.com/acme-org/service-main'])
    const reopened = h.store.getSpace(h.spaces.spaceId)
    assert.equal(reopened.repoDescriptionInitOnBind, true)
    const onDisk = JSON.parse(fs.readFileSync(h.root + '/spaces.json', 'utf8')).spaces[0]
    assert.equal(onDisk.repoDescriptionInitOnBind, true, '开关随空间持久化')
  } finally { fs.rmSync(h.root, { recursive: true, force: true }) }
})

test('多仓绑定初始化只唤醒目标业务仓，协调仓始终跳过，另一业务仓保持未初始化', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    assert.equal(h.store.getSpace(h.spaces.spaceId).repoDescriptionInitOnBind, false)
    const offCoord = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-coord' })
    assert.equal(offCoord.skipped, true)
    assert.equal(h.calls.length, 0)
    h.store.updateSpace({ spaceId: h.spaces.spaceId, repoDescriptionInitOnBind: true })
    const coord = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-coord' })
    assert.equal(coord.status, 'skipped')
    assert.equal(coord.skipped, true)
    assert.match(coord.reason, /协调仓/)
    assert.equal(h.calls.length, 0, '协调仓即使开启也绝不可唤醒')

    const pay = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-pay' })
    assert.equal(pay.status, 'pending')
    assert.equal(pay.delivered, true)
    assert.equal(pay.updated, false, 'pending 投递不得误报说明已更新')
    assert.deepEqual(h.calls.filter(c => c.type === 'create').map(c => c.workspaceId), ['ws-pay'])
    const payPrompt = h.calls.find(c => c.type === 'prompt').request.content[0].text
    assert.match(payPrompt, /payments/)
    assert.doesNotMatch(payPrompt, /web-console|coordination-hub/)
    let space = h.store.getSpace(h.spaces.spaceId)
    assert.equal(space.businessRepos.find(r => r.workspaceId === 'ws-web').owner.sessionId, null)
    assert.equal(space.coordinationRepo.owner.sessionId, null)
    const during = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(during.repositories.find(r => r.repoName === 'web-console').status, 'missing')
    h.replyNote(pay.ownerSessionId, { requestId: pay.requestId, description: sampleNote() })
    await h.flush()
    const payDetail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(payDetail.repository.summary, sampleNote().summary)
    const count = h.calls.length
    const payAgain = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-pay' })
    assert.equal(payAgain.reused, true)
    assert.equal(payAgain.updated, false)
    assert.equal(h.calls.length, count)
    // 只有显式触发另一目标仓时才产生它自己的负责人。
    const web = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-web' })
    assert.equal(web.delivered, true)
    assert.deepEqual(h.calls.filter(c => c.type === 'create').map(c => c.workspaceId), ['ws-pay', 'ws-web'])
    assert.equal(h.calls.find(c => c.type === 'prompt' && c.request.sessionId === web.ownerSessionId).request.content[0].text.includes('web-console'), true)
    space = h.store.getSpace(h.spaces.spaceId)
    assert.equal(space.coordinationRepo.owner.sessionId, null, '协调仓始终无负责人会话')
  } finally { fs.rmSync(h.root, { recursive: true, force: true }) }
})

test('绑定初始化负责人不可用或投递失败不丢绑定配置，记录未更新原因且不写业务仓', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    h.store.updateSpace({ spaceId: h.spaces.spaceId, repoDescriptionInitOnBind: true })
    let writes = 0
    h.ctx.sessionController.prompt = async () => { writes += 1; throw new Error('负责人模型离线') }
    const failed = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-main' })
    assert.equal(writes, 1)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.updated, false)
    assert.equal(failed.delivered, false)
    assert.match(failed.reason, /负责人模型离线/)
    assert.ok(failed.failure?.failedAt)
    assert.equal(failed.failure.preservedRevision, null, '没有有效版本时不伪造可保留版本')
    const space = h.store.getSpace(h.spaces.spaceId)
    assert.equal(space.repoDescriptionInitOnBind, true)
    assert.equal(space.repo.workspaceId, 'ws-main', '初始化失败不得撤销已提交绑定')
    assert.equal(h.calls.filter(c => c.type === 'preset').at(-1).preset, 'read-only', '业务仓只通过只读会话接触')
    const map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'failed')
    assert.equal(map.repositories[0].summary, null)
    assert.match(map.repositories[0].failure.reason, /负责人模型离线/)
    assert.equal(writes, 1, '读取未更新状态不重试也不唤醒')
    assert.deepEqual(fs.readdirSync(h.root).sort(), ['spaces.json', 'state'], '除 Hive 状态外不创建业务仓内容或侧车文件')
  } finally { fs.rmSync(h.root, { recursive: true, force: true }) }
})

test('关闭外部记忆时绑定初始化仍工作：负责人只读且无需 OpenViking 适配器', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    assert.equal(h.consult.memoryOverview, undefined)
    h.store.updateSpace({ spaceId: h.spaces.spaceId, repoDescriptionInitOnBind: true })
    const started = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-main' })
    assert.equal(started.status, 'pending')
    h.replyNote(started.ownerSessionId, { requestId: started.requestId, description: sampleNote() })
    await h.flush()
    const detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'ws-main' })
    assert.equal(detail.repository.description.keyBusiness, sampleNote().keyBusiness)
    assert.equal(h.calls.some(c => c.type === 'preset' && c.preset !== 'read-only'), false)
    assert.equal(h.service.memoryOverview().descriptionStore, 'local')
  } finally { fs.rmSync(h.root, { recursive: true, force: true }) }
})

const DAY_MS = 24 * 60 * 60 * 1000

test('跨功能：绑定初始化沿用请求时真实 Git HEAD，pending 不算已更新，未变不唤醒，后续提交才触发核对', async () => {
  let current = Date.parse('2026-12-25T00:00:00.000Z')
  const now = () => current
  const h = createHarness({ mode: 'single', now })
  try {
    const dir = path.join(h.root, 'ws-main')
    fs.mkdirSync(dir, { recursive: true })
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    git('init', '-q')
    const commit = message => git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-q', '--allow-empty', '-m', message)
    commit('binding head')
    const headA = git('rev-parse', 'HEAD').trim()
    assert.match(headA, /^[0-9a-f]{40}$/)
    h.store.updateSpace({ spaceId: h.spaces.spaceId, repoDescriptionInitOnBind: true })

    const first = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-main' })
    assert.equal(first.status, 'pending')
    assert.equal(first.delivered, true)
    assert.equal(first.updated, false, '已投递只代表回合已接受，不代表说明已落库')
    const prompts = () => h.calls.filter(call => call.type === 'prompt')
    assert.equal(prompts().length, 1)
    assert.ok(prompts()[0].request.content[0].text.includes(headA), '绑定初始化请求发出时沿用真实 HEAD')
    const pendingMap = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(pendingMap.status, 'pending')
    assert.equal(pendingMap.summary, null)
    assert.equal(pendingMap.revision, 0)

    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    await h.flush()
    const saved = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'ws-main' }).repository
    assert.equal(saved.summary, sampleNote().summary)
    assert.equal(saved.revision, 1)
    assert.equal(saved.version, headA, '有效说明绑定的是请求时捕获的真实 HEAD')

    const sameImmediately = await h.service.tickRepoChecks()
    assert.equal(sameImmediately[0].outcome, 'current')
    assert.equal(prompts().length, 1, '同 HEAD 首次核对不重复唤醒')
    current += DAY_MS + 1
    const sameNextDay = await h.service.tickRepoChecks()
    assert.equal(sameNextDay[0].outcome, 'current')
    assert.equal(prompts().length, 1, '到期但 HEAD 未变仍不唤醒')

    commit('later change')
    const headB = git('rev-parse', 'HEAD').trim()
    assert.notEqual(headB, headA)
    current += DAY_MS + 1
    const changed = await h.service.tickRepoChecks()
    assert.equal(changed[0].outcome, 'queued')
    assert.equal(changed[0].fromVersion, headA)
    assert.equal(changed[0].toVersion, headB)
    assert.equal(prompts().length, 2, '只有真实 HEAD 变化才唤醒负责人核对一次')
    const checkPrompt = prompts()[1].request.content[0].text
    assert.ok(checkPrompt.includes(headA) && checkPrompt.includes(headB))
    const beforeDuplicate = prompts().length
    const inFlight = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-main' })
    assert.equal(inFlight.status, 'ready', '已有有效说明时只读复用，即使后台核对在途')
    assert.equal(inFlight.reused, true)
    assert.equal(inFlight.updated, false, '核对 pending 时再次绑定也不得误报已更新')
    assert.equal(inFlight.delivered, false)
    assert.equal(prompts().length, beforeDuplicate, 'pending 核对不因绑定重复唤醒或覆盖')
    const recordDuring = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'ws-main' }).repository
    assert.equal(recordDuring.version, headA, '负责人回复前不推进已核实版本')
    assert.equal(recordDuring.description.keyBusiness, sampleNote().keyBusiness)

    const requestId = checkPrompt.match(/repo-note-[A-Za-z0-9_-]+/)[0]
    h.replyNote(first.ownerSessionId, { requestId, unchanged: true })
    await h.flush()
    const kept = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'ws-main' }).repository
    assert.equal(kept.version, headB, '职责未变时沿用原文并确认新 HEAD')
    assert.equal(kept.revision, 1)
    const settled = await h.service.tickRepoChecks()
    assert.equal(settled[0].outcome, 'current')
    assert.equal(prompts().length, 2)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('跨功能：绑定初始化后显式批量仍受用户选择授权，检查开关独立，清理使 pending 说明与迟到回复失效', async () => {
  const h = createHarness({ mode: 'multi', readVersion: () => ({ ok: true, commit: 'v1' }) })
  try {
    h.store.updateSpace({ spaceId: h.spaces.spaceId, repoDescriptionInitOnBind: true })
    const bound = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-pay' })
    assert.equal(bound.status, 'pending')
    assert.equal(bound.updated, false)
    h.replyNote(bound.ownerSessionId, { requestId: bound.requestId, description: sampleNote() })
    await h.flush()
    const pay = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' }).repository
    assert.equal(pay.version, 'v1')
    assert.equal(pay.revision, 1)
    const createsBefore = h.calls.filter(call => call.type === 'create').length
    const promptsBefore = h.calls.filter(call => call.type === 'prompt').length

    // #133 批量仍只处理当前用户明确选中的仓库；已初始化的绑定仓不复用为额外唤醒。
    const batch = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId, repositories: ['payments', 'web-console'], fromSessionId: 'session-manager',
      userText: '请只初始化 web-console 的仓库说明。',
    })
    assert.deepEqual(batch.items.map(item => item.repoName), ['web-console'])
    assert.deepEqual(batch.outsideScope.map(item => item.repoName), ['payments'])
    assert.equal(batch.items[0].status, 'pending')
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, promptsBefore + 1, '只为新选中的业务仓唤醒一次')
    assert.equal(h.calls.filter(call => call.type === 'create').length, createsBefore + 1)
    await assert.rejects(h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId, repositories: ['payments', 'web-console'], fromSessionId: 'session-manager',
      userText: '先讨论是否要初始化仓库说明，暂不执行。',
    }), error => /USER_/.test(error.code ?? ''))
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, promptsBefore + 1, '未获用户选择的批量不唤醒任何负责人')

    // #174 检查配置可独立停用；#142 绑定开关不被改写，已就绪绑定仓只复用。
    const offChecks = h.service.configureRepoChecks({ spaceId: h.spaces.spaceId, enabled: false })
    assert.equal(offChecks.enabled, false)
    assert.equal(h.service.repoCheckStatus({ spaceId: h.spaces.spaceId }).enabled, false)
    assert.equal(h.store.getSpace(h.spaces.spaceId).repoDescriptionInitOnBind, true)
    const reused = await h.service.initializeRepositoryDescriptionOnBind({ spaceId: h.spaces.spaceId, workspaceId: 'ws-pay' })
    assert.equal(reused.status, 'ready')
    assert.equal(reused.updated, false)
    assert.equal(reused.delivered, false)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, promptsBefore + 1)

    // 清理仍覆盖唯一说明存储和在途请求；绑定/检查配置保留且可重新开启。
    h.service.clearAll()
    const cleared = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(cleared.repositories.find(item => item.repoName === 'payments').status, 'missing')
    assert.equal(cleared.repositories.find(item => item.repoName === 'payments').summary, null)
    assert.equal(cleared.repositories.find(item => item.repoName === 'web-console').status, 'missing')
    const web = batch.items[0]
    h.replyNote(web.ownerSessionId, { requestId: web.requestId, description: sampleNote({ summary: '清理后迟到回复不应写回任何说明。' }) })
    await h.flush()
    const afterLate = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(afterLate.repositories.find(item => item.repoName === 'web-console').status, 'missing')
    assert.equal(afterLate.repositories.find(item => item.repoName === 'web-console').summary, null)
    assert.equal(h.store.getSpace(h.spaces.spaceId).repoDescriptionInitOnBind, true)
    h.service.configureRepoChecks({ spaceId: h.spaces.spaceId, enabled: true, intervalMinutes: 30 })
    assert.equal(h.service.repoCheckStatus({ spaceId: h.spaces.spaceId }).intervalMinutes, 30)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
