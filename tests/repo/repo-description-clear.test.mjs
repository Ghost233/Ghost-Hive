import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createClearDataHandler, CONFIRM_CLEAR_LABEL } from '../../plugin/dsh-ghost-hive/lib/clear-data.js'
import { createHarness, sampleNote } from './fixture.mjs'

function clearHandler(h) {
  const userQuestions = {
    ask: async request => ({ answers: [{ id: request.questions[0].id, selected: [CONFIRM_CLEAR_LABEL] }] }),
  }
  return createClearDataHandler({
    store: h.store, consult: h.consult, repoDescriptions: h.service, stateDir: h.stateDir, userQuestions,
  })
}

function readRepoFile(h) {
  const file = h.service.memoryOverview().path
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('已接入清除：仓库说明内存与持久记录清空，清除后迟到的负责人回复不会回灌', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const requested = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(requested.ownerSessionId, { requestId: requested.requestId, description: sampleNote() })
    await h.flush()
    const before = readRepoFile(h)
    assert.equal(Object.keys(before.records).length, 1)
    assert.equal(Object.keys(before.pending).length, 0)

    const result = await clearHandler(h)({ rawInput: '', agent: { id: 'human-session' }, signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /仓库说明/)
    const after = readRepoFile(h)
    assert.deepEqual(after.records, {})
    assert.deepEqual(after.pending, {})

    // 清除前已创建的负责人会话迟到提交旧 requestId，不得把说明写回。
    h.replyNote(requested.ownerSessionId, { requestId: requested.requestId, description: sampleNote() })
    await h.flush()
    const late = readRepoFile(h)
    assert.deepEqual(late.records, {})
    assert.deepEqual(late.pending, {})
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('清除期间在途的说明投递不会在清除后写回 pending 或失败记录', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    let releasePrompt
    const gate = new Promise(resolve => { releasePrompt = resolve })
    h.ctx.sessionController.prompt = async request => {
      h.calls.push({ type: 'prompt', request })
      return gate
    }
    const pending = h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    for (let i = 0; i < 40 && !h.calls.some(call => call.type === 'prompt'); i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.calls.some(call => call.type === 'prompt'), true)
    const inflight = readRepoFile(h)
    assert.equal(Object.keys(inflight.pending).length, 1)

    const result = await clearHandler(h)({ rawInput: '', agent: { id: 'human-session' }, signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    assert.deepEqual(readRepoFile(h).pending, {})
    assert.deepEqual(readRepoFile(h).records, {})

    releasePrompt({ accepted: true })
    await assert.rejects(pending, error => error && error.code === 'CLEARED')
    await h.flush()
    const final = readRepoFile(h)
    assert.deepEqual(final.records, {})
    assert.deepEqual(final.pending, {})
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
