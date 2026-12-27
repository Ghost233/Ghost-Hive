import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHarness, sampleNote } from './fixture.mjs'

test('长度与字段不合格的负责人回复不会覆盖为有效说明，失败原因可读且可重新按需生成', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const requested = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    const longSummary = '这是一个超过六十字的简介用于验证系统不会把明显超出______'.repeat(6)
    h.replyNote(requested.ownerSessionId, { requestId: requested.requestId, description: sampleNote({ summary: longSummary }) })
    let map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'failed')
    assert.equal(map.repositories[0].summary, null)
    assert.match(map.repositories[0].failure.reason, /简介/)

    const oversized = sampleNote({ summary: '集中处理支付渠道接入、交易退款与日终对账的后端服务。', responsibilities: '职'.repeat(260), boundaries: '边'.repeat(140), contracts: '约'.repeat(80), keyBusiness: '业'.repeat(60) })
    const retry = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    assert.equal(retry.created, true)
    assert.notEqual(retry.requestId, requested.requestId)
    h.replyNote(requested.ownerSessionId, { requestId: retry.requestId, description: oversized })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'failed')
    assert.match(map.repositories[0].failure.reason, /500/)

    const missing = { ...sampleNote() }
    delete missing.contracts
    const retry2 = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(requested.ownerSessionId, { requestId: retry2.requestId, description: missing })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'failed')
    assert.match(map.repositories[0].failure.reason, /公共契约/)

    const retry3 = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(requested.ownerSessionId, { requestId: retry3.requestId, description: sampleNote() })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'ready')
    assert.equal(map.repositories[0].failure, null)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('非当前负责人会话的回复被忽略；格式损坏的回复标记失败而不是永久卡在生成中', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const requested = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    // 非负责人会话即使伪造 requestId 也不会写入。
    h.replyNote('session-asker', { requestId: requested.requestId, description: sampleNote() })
    let map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'pending')

    h.replyNote(requested.ownerSessionId, '{not-json')
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'failed')
    assert.match(map.repositories[0].failure.reason, /解析|格式/)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('普通修复式追问不重写已有说明：已有有效说明后再次请求仅复用，不唤醒负责人', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const first = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    const promptsBefore = h.calls.filter(c => c.type === 'prompt').length
    const reused = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    assert.equal(reused.status, 'ready')
    assert.equal(reused.reused, true)
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, promptsBefore)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
test('暂停或归档的空间拒绝生成且不创建负责人会话，但已有项目地图仍可读取', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const first = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    h.store.setSpaceLifecycle({ spaceId: h.spaces.spaceId, state: 'paused' })
    const before = h.calls.length
    await assert.rejects(
      h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' }),
      error => error.code === 'SPACE_NOT_ACTIVE',
    )
    assert.equal(h.calls.length, before, '暂停空间不得新建会话或投递')
    const map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].summary, sampleNote().summary)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
