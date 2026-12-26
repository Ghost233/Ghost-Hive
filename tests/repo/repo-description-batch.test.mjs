import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHarness, sampleNote } from './fixture.mjs'

const WEB_NOTE = sampleNote({
  summary: '面向运营团队的多租户管理控制台，提供订单查询、权限配置和报表导出。',
  responsibilities: '负责控制台页面、权限配置、报表导出与租户偏好设置。',
  boundaries: '不处理支付资金流，不修改核心交易数据。',
  contracts: '消费核心 REST 接口；向运营提供权限配置与报表导出能力。',
  keyBusiness: '订单查询、权限配置和报表导出。',
  resources: ['README.md：控制台开发与启动说明'],
})

const userTextFor = (...selectors) => `请初始化仓库说明：${selectors.join('、')}。`

test('批量初始化只处理用户选定的多个业务仓：绑定不触发，逐仓可读名称、简介和对应详情', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    assert.equal(h.calls.length, 0, '仅绑定多仓不得创建负责人会话、设置权限或投递')
    const initial = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(initial.repositories.every(item => item.status === 'missing'), true)
    assert.equal(h.calls.length, 0, '只读项目地图也不得触发批量生成')
    assert.equal(h.service.requestRepositoryDescriptions === undefined, false, '需要公开批量初始化入口')

    const batch = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['coordination-hub', 'payments', 'ws-web'],
      userText: userTextFor('coordination-hub', 'payments', 'ws-web'),
      fromSessionId: 'session-manager',
      fromLabel: '空间主管',
    })
    assert.equal(batch.spaceId, h.spaces.spaceId)
    assert.deepEqual(batch.items.map(item => item.repoName), ['payments', 'web-console'])
    assert.deepEqual(batch.skipped.map(item => item.repoName), ['coordination-hub'])
    assert.equal(batch.skipped[0].status, 'skipped')
    assert.ok(batch.items.every(item => item.status === 'pending' && item.created === true && item.delivered === true && item.createdSession === true))
    assert.equal(new Set(batch.items.map(item => item.ownerSessionId)).size, 2)
    assert.equal(h.calls.filter(call => call.type === 'create').length, 2)
    assert.deepEqual(h.calls.filter(call => call.type === 'create').map(call => call.workspaceId).sort(), ['ws-pay', 'ws-web'])
    const prompts = h.calls.filter(call => call.type === 'prompt').map(call => call.request)
    assert.equal(prompts.length, 2)
    assert.ok(prompts.every(request => request.content[0].text.includes('HIVE-REPO-NOTE')))
    const space = h.store.getSpace(h.spaces.spaceId)
    assert.equal(space.coordinationRepo.owner.sessionId, null, '协调仓负责人不得被唤醒')
    assert.ok(space.businessRepos.every(repo => repo.owner.sessionId !== null))

    const paymentRequest = batch.items.find(item => item.repoName === 'payments')
    const webRequest = batch.items.find(item => item.repoName === 'web-console')
    assert.match(prompts.find(request => request.sessionId === paymentRequest.ownerSessionId).content[0].text, /payments/)
    assert.match(prompts.find(request => request.sessionId === webRequest.ownerSessionId).content[0].text, /web-console/)

    const paymentNote = sampleNote()
    h.replyNote(paymentRequest.ownerSessionId, { requestId: paymentRequest.requestId, description: paymentNote })
    h.replyNote(webRequest.ownerSessionId, { requestId: webRequest.requestId, description: WEB_NOTE })

    const overview = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(overview.repositories.find(item => item.repoName === 'payments').summary, paymentNote.summary)
    assert.equal(overview.repositories.find(item => item.repoName === 'web-console').summary, WEB_NOTE.summary)

    const paymentDetail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' })
    assert.equal(paymentDetail.repository.repoName, 'payments')
    assert.equal(paymentDetail.repository.owner.displayName, 'payments 仓库负责人')
    assert.equal(paymentDetail.repository.description.summary, paymentNote.summary)
    assert.equal(paymentDetail.repository.description.keyBusiness, paymentNote.keyBusiness)
    const webDetail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'web-console' })
    assert.equal(webDetail.repository.repoName, 'web-console')
    assert.equal(webDetail.repository.owner.displayName, 'web-console 仓库负责人')
    assert.equal(webDetail.repository.description.summary, WEB_NOTE.summary)
    assert.equal(webDetail.repository.description.keyBusiness, WEB_NOTE.keyBusiness)
    assert.notEqual(paymentDetail.repository.description.keyBusiness, webDetail.repository.description.keyBusiness)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
test('并发批量选择同一仓库时串行处理：只创建一个负责人和一条说明请求，重复调用复用同请求', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    const [left, right] = await Promise.all([
      h.service.requestRepositoryDescriptions({ spaceId: h.spaces.spaceId, repositories: ['payments'], userText: userTextFor('payments'), fromSessionId: 'session-manager' }),
      h.service.requestRepositoryDescriptions({ spaceId: h.spaces.spaceId, repositories: ['payments'], userText: userTextFor('payments'), fromSessionId: 'session-manager' }),
    ])
    const items = [left.items[0], right.items[0]]
    assert.deepEqual(items.map(item => item.status), ['pending', 'pending'])
    assert.equal(items.filter(item => item.created === true).length, 1)
    assert.equal(items.filter(item => item.duplicate === true && item.created === false).length, 1)
    assert.equal(items[0].requestId, items[1].requestId)
    assert.equal(items[0].ownerSessionId, items[1].ownerSessionId)
    assert.equal(h.calls.filter(call => call.type === 'create').length, 1)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 1)
    h.replyNote(items[0].ownerSessionId, { requestId: items[0].requestId, description: sampleNote() })
    assert.equal(h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments' }).repository.description.summary, sampleNote().summary)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('单仓空间绑定后同样不自动生成；显式选择唯一仓库才初始化并可读取详情', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const initial = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(initial.repositories.length, 1)
    assert.equal(initial.repositories[0].repoName, 'service-main')
    assert.equal(initial.repositories[0].status, 'missing')
    assert.equal(h.calls.length, 0, '单仓绑定后仅读取地图不得唤醒负责人')

    const result = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['ws-main'],
      userText: userTextFor('ws-main'),
      fromSessionId: 'session-asker',
      fromLabel: '绑定工作区主会话',
    })
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].repoName, 'service-main')
    assert.equal(result.items[0].status, 'pending')
    assert.equal(result.items[0].createdSession, true)
    assert.deepEqual(h.calls.filter(call => call.type === 'create').map(call => call.workspaceId), ['ws-main'])
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 1)
    h.replyNote(result.items[0].ownerSessionId, { requestId: result.items[0].requestId, description: sampleNote() })
    const detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main' })
    assert.equal(detail.repository.repoName, 'service-main')
    assert.equal(detail.repository.description.summary, sampleNote().summary)

    const before = h.calls.length
    const repeat = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['service-main'],
      userText: userTextFor('service-main'),
      fromSessionId: 'session-asker',
    })
    assert.equal(repeat.items[0].status, 'ready')
    assert.equal(repeat.items[0].reused, true)
    assert.equal(h.calls.length, before)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})


test('批量初始化在唤醒前校验完整选择与调用来源：越权、空选择或非法项整批拒绝，合法本仓来源按需初始化', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    const request = (repositories, fromSessionId) => h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories,
      userText: Array.isArray(repositories) ? userTextFor(...repositories) : '',
      fromSessionId,
    })
    // 业务仓成员只能为本仓发起；夹带其他仓时整批拒绝，不能先唤醒本仓再失败。
    await assert.rejects(request(['payments', 'web-console'], 'session-pay-dev'), error => error.code === 'SOURCE_WORKSPACE_MISMATCH')
    await assert.rejects(request(['payments'], ''), error => error.code === 'INVALID_SOURCE')
    await assert.rejects(request(['payments'], undefined), error => error.code === 'INVALID_SOURCE')
    await assert.rejects(request([], 'session-manager'), error => error.code === 'REPOSITORIES_REQUIRED')
    await assert.rejects(request('payments', 'session-manager'), error => error.code === 'REPOSITORIES_REQUIRED')
    await assert.rejects(request(['payments', null], 'session-manager'), error => error.code === 'INVALID_REPOSITORY_SELECTOR')
    await assert.rejects(request(['payments', '   '], 'session-manager'), error => error.code === 'INVALID_REPOSITORY_SELECTOR')
    assert.equal(h.calls.length, 0, '整批拒绝不得创建会话、设置权限或投递')
    let space = h.store.getSpace(h.spaces.spaceId)
    assert.ok(space.businessRepos.every(repo => repo.owner.sessionId === null))

    // 合法业务仓成员仅初始化本仓：无需主管身份，但只能覆盖其绑定工作区对应的仓库。
    const allowed = await request(['ws-pay'], 'session-pay-dev')
    assert.equal(allowed.items.length, 1)
    assert.equal(allowed.items[0].repoName, 'payments')
    assert.equal(allowed.items[0].status, 'pending')
    assert.equal(allowed.items[0].delivered, true)
    assert.deepEqual(h.calls.filter(call => call.type === 'create').map(call => call.workspaceId), ['ws-pay'])
    assert.deepEqual(h.calls.filter(call => call.type === 'prompt').map(call => call.request.sessionId), [allowed.items[0].ownerSessionId])
    space = h.store.getSpace(h.spaces.spaceId)
    assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, null)
    assert.equal(space.coordinationRepo.owner.sessionId, null)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})


test('批量初始化部分失败不影响已成功仓；失败项保留真实负责人且重试只补该仓', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    const originalPrompt = h.ctx.sessionController.prompt
    h.ctx.sessionController.prompt = async function (request) {
      if (request.content?.[0]?.text?.includes('web-console')) throw new Error('临时投递故障')
      return originalPrompt.call(this, request)
    }
    const partial = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['payments', 'web-console'],
      userText: userTextFor('payments', 'web-console'),
      fromSessionId: 'session-manager',
    })
    assert.deepEqual(partial.items.map(item => item.status), ['pending', 'failed'])
    const paid = partial.items[0]
    const failed = partial.items[1]
    assert.equal(paid.delivered, true)
    assert.equal(paid.createdSession, true)
    assert.equal(failed.repoName, 'web-console')
    assert.equal(failed.error.code, 'OWNER_DELIVERY_FAILED')
    assert.match(failed.error.message, /临时投递故障/)
    assert.equal(failed.delivered, false)
    assert.equal(failed.requestId, null)
    assert.equal(failed.createdSession, true, '已创建失败仓的负责人会话需如实报告')
    assert.notEqual(failed.ownerSessionId, null, '部分失败项仍应能定位其负责人会话')
    assert.notEqual(failed.ownerSessionId, paid.ownerSessionId)
    let space = h.store.getSpace(h.spaces.spaceId)
    const failedOwner = space.businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId
    assert.equal(failedOwner, failed.ownerSessionId)

    // 负责人会话已存在：恢复投递后重试失败仓，保留现场、不新建会话，也不重复处理已 pending 的 payments。
    h.ctx.sessionController.prompt = originalPrompt
    const promptsBeforeRetry = h.calls.filter(call => call.type === 'prompt').length
    const createsBeforeRetry = h.calls.filter(call => call.type === 'create').length
    const retried = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['payments', 'web-console'],
      userText: userTextFor('payments', 'web-console'),
      fromSessionId: 'session-manager',
    })
    assert.deepEqual(retried.items.map(item => item.status), ['pending', 'pending'])
    assert.equal(retried.items[0].duplicate, true)
    assert.equal(retried.items[1].created, true, '失败后重试成功才标记说明已创建')
    assert.equal(retried.items[1].createdSession, false, '重试复用同一负责人会话')
    assert.equal(retried.items[1].ownerSessionId, failed.ownerSessionId)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, promptsBeforeRetry + 1)
    assert.equal(h.calls.filter(call => call.type === 'create').length, createsBeforeRetry)
    assert.equal(h.calls.filter(call => call.type === 'create').length, 2)

    h.replyNote(paid.ownerSessionId, { requestId: paid.requestId, description: sampleNote() })
    const webRequest = retried.items[1]
    h.replyNote(webRequest.ownerSessionId, { requestId: webRequest.requestId, description: WEB_NOTE })
    space = h.store.getSpace(h.spaces.spaceId)
    const map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories.find(item => item.repoName === 'payments').summary, sampleNote().summary)
    assert.equal(map.repositories.find(item => item.repoName === 'web-console').summary, WEB_NOTE.summary)
    assert.equal(space.businessRepos.every(repo => repo.owner.sessionId !== null), true)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})


test('批量初始化重复选择、部分选择与重复提交：每仓最多唤醒一次，已完成或被选外的仓库不被重做', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    // 同一个仓库在一次批量里用三种写法重复出现，也只选择一次。
    const first = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['payments', 'payments', 'ws-pay', 'acme-org/payments'],
      userText: userTextFor('payments', 'payments', 'ws-pay', 'acme-org/payments'),
      fromSessionId: 'session-manager',
    })
    assert.equal(first.items.length, 1)
    assert.equal(first.items[0].repoName, 'payments')
    assert.equal(first.items[0].created, true)
    assert.equal(h.calls.filter(call => call.type === 'create').length, 1)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 1)
    let space = h.store.getSpace(h.spaces.spaceId)
    assert.equal(space.businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, null, '未被选中的仓库不得初始化')
    const paySessionId = first.items[0].ownerSessionId
    const payRequestId = first.items[0].requestId

    // 已生成中的 payments 与新选择的 web-console 一起提交：前者只复用，后者才创建和投递。
    const second = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['payments', 'web-console'],
      userText: userTextFor('payments', 'web-console'),
      fromSessionId: 'session-manager',
    })
    assert.deepEqual(second.items.map(item => item.status), ['pending', 'pending'])
    assert.equal(second.items[0].duplicate, true)
    assert.equal(second.items[0].created, false)
    assert.equal(second.items[0].requestId, payRequestId)
    assert.equal(second.items[1].created, true)
    assert.equal(h.calls.filter(call => call.type === 'create').length, 2)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, 2)
    space = h.store.getSpace(h.spaces.spaceId)
    assert.ok(space.businessRepos.every(repo => repo.owner.sessionId !== null))
    assert.equal(h.calls.find(call => call.type === 'prompt' && call.request.sessionId === paySessionId).request.requestId, 'hive:repo-note:' + payRequestId)

    // 两个不同负责人各交回各的说明；错配 requestId 的回复不能串仓。
    const webRequest = second.items[1]
    h.replyNote(webRequest.ownerSessionId, { requestId: payRequestId, description: WEB_NOTE })
    assert.equal(h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories.find(item => item.repoName === 'web-console').status, 'pending')
    h.replyNote(paySessionId, { requestId: payRequestId, description: sampleNote() })
    h.replyNote(webRequest.ownerSessionId, { requestId: webRequest.requestId, description: WEB_NOTE })

    // 已经有效或仍在处理中的说明再次提交批量，不创建会话也不投递。
    const before = h.calls.length
    const settled = await h.service.requestRepositoryDescriptions({
      spaceId: h.spaces.spaceId,
      repositories: ['ws-pay', 'web-console'],
      userText: userTextFor('ws-pay', 'web-console'),
      fromSessionId: 'session-manager',
    })
    assert.ok(settled.items.every(item => item.status === 'ready' && item.reused === true && item.created === false && item.delivered === false && item.requestId === null))
    assert.equal(h.calls.length, before, '重复批量提交不得再创建、修改权限或投递')
    const overview = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(overview.repositories.find(item => item.repoName === 'payments').summary, sampleNote().summary)
    assert.equal(overview.repositories.find(item => item.repoName === 'web-console').summary, WEB_NOTE.summary)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
