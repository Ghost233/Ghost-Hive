import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHarness, sampleNote } from './fixture.mjs'
import { REPO_NOTE_MARKER } from '../../plugin/dsh-ghost-hive/lib/owner/repo-note.js'

function replyConsult(h, ownerSessionId, consultId, answer) {
  const text = 'HIVE-REPLY ' + JSON.stringify({ consultId, answer })
  h.emit(ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } })
}

test('并发首次咨询与说明只创建一个负责人会话；说明不新增咨询 pending，两类回复各自生效不串线', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const [consulted, described] = await Promise.all([
      h.consult.submitConsultation({ spaceId: h.spaces.spaceId, question: '这个仓的部署方式是什么？', fromSessionId: 'session-asker' }),
      h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', fromLabel: '主管' }),
    ])
    assert.equal(consulted.accepted, true)
    assert.equal(described.status, 'pending')
    assert.equal(h.calls.filter(c => c.type === 'create').length, 1, '并发首建只能创建一个负责人会话')
    assert.equal(h.calls.filter(c => c.type === 'create')[0].workspaceId, 'ws-main')
    assert.equal(h.calls.filter(c => c.type === 'preset').length, 1)
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, 2)
    const ownerSessionId = h.store.getSpace(h.spaces.spaceId).repo.owner.sessionId
    assert.equal(consulted.ownerSessionId, ownerSessionId)
    assert.equal(described.ownerSessionId, ownerSessionId)
    assert.equal(described.createdSession === true || consulted.createdSession === true, true)
    const ownerPrompts = h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === ownerSessionId)
    assert.equal(ownerPrompts.length, 2)
    assert.ok(ownerPrompts.some(c => /HIVE-CONSULT-REQUEST/.test(c.request.content[0].text)))
    assert.ok(ownerPrompts.some(c => /HIVE-REPO-NOTE/.test(c.request.content[0].text)))

    const statusBefore = h.consult.getStatus(h.spaces.spaceId)
    assert.equal(statusBefore.consults.length, 1, '说明请求不得产生咨询记录')
    assert.equal(statusBefore.consults[0].consultId, consulted.consultId)
    assert.equal(statusBefore.consults[0].status, 'delivered-to-owner')
    assert.equal(statusBefore.replies.length, 0)

    // 负责人只输出说明：说明保存成功，但咨询仍然等待答复。
    h.replyNote(ownerSessionId, { requestId: described.requestId, description: sampleNote() })
    await h.flush()
    const map = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(map.repositories[0].status, 'ready')
    const statusAfterNote = h.consult.getStatus(h.spaces.spaceId)
    assert.equal(statusAfterNote.consults.length, 1)
    assert.equal(statusAfterNote.consults[0].status, 'delivered-to-owner')
    assert.equal(statusAfterNote.replies.length, 0)

    // 负责人只输出咨询答复：咨询路由回来源会话，库内说明保持原样。
    replyConsult(h, ownerSessionId, consulted.consultId, '使用 origin/dev 直接部署。')
    await h.flush()
    const statusAfterReply = h.consult.getStatus(h.spaces.spaceId)
    assert.equal(statusAfterReply.replies.length, 1)
    assert.equal(statusAfterReply.replies[0].answer, '使用 origin/dev 直接部署。')
    assert.equal(statusAfterReply.replies[0].routed, true)
    assert.equal(statusAfterReply.consults[0].status, 'answered')
    const routed = h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-asker')
    assert.equal(routed.length, 1)
    assert.match(routed[0].request.content[0].text, /HIVE-CONSULT-REPLY/)
    const expanded = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(expanded.repository.description.summary, sampleNote().summary)
    assert.ok(expanded.repository.source.requestId.startsWith('repo-note-'))
    assert.equal(expanded.repository.source.promptRequestId, `hive:repo-note:${expanded.repository.source.requestId}`)
    assert.notEqual(expanded.repository.source.requestId, consulted.consultId)
    assert.equal(statusAfterReply.consults.length, 1)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('仅按需生成说明也不产生任何咨询 pending 或回复路由；随后咨询复用同一负责人会话', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const described = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    assert.equal(described.status, 'pending')
    const status = h.consult.getStatus(h.spaces.spaceId)
    assert.equal(status.consults.length, 0)
    assert.equal(status.replies.length, 0)
    assert.equal(status.pendingCount, 0)
    assert.equal(status.ownerSessionId, described.ownerSessionId)
    h.replyNote(described.ownerSessionId, { requestId: described.requestId, description: sampleNote() })
    await h.flush()
    assert.equal(h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === 'session-asker').length, 0, '说明回复不得路由到来源会话')
    assert.equal(h.consult.getStatus(h.spaces.spaceId).consults.length, 0)

    const consulted = await h.consult.submitConsultation({ spaceId: h.spaces.spaceId, question: '复核边界。', fromSessionId: 'session-asker' })
    assert.equal(consulted.createdSession, false)
    assert.equal(consulted.ownerSessionId, described.ownerSessionId)
    assert.equal(h.calls.filter(c => c.type === 'create').length, 1, '后续咨询复用说明已创建的负责人会话')
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
