import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHarness, sampleNote } from './fixture.mjs'

const refreshedNote = sampleNote({
  summary: '统一支付、退款与分账规则服务，支撑多业务线收款和日终资金核对。',
  responsibilities: '负责支付下单、渠道适配、退款、对账、结算单生成以及新增的分账规则配置。',
  boundaries: '不管理用户账户余额，不承载前端页面、风控决策与营销活动；分账规则仅由支付域维护。',
  contracts: '对外提供 REST 支付与退款 v2 接口；渠道回调需验签并幂等。',
  keyBusiness: '收款、退款、分账规则配置与日终对账是核心业务链路。',
  resources: ['README.md：架构与启动说明', 'docs/openapi.yaml：公共接口契约'],
})

function snapshotDir(dir) {
  const out = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(path.relative(dir, full) + ':' + fs.readFileSync(full, 'utf8'))
    }
  }
  walk(dir)
  return out
}

function rawRecord(h) {
  const doc = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'repo-descriptions.json'), 'utf8'))
  const records = Object.values(doc.records)
  return { doc, records, record: records[0] }
}

test('已有有效说明时可显式刷新：复用同一只读负责人会话，普通请求仍只复用，刷新成功后读到更新边界且不写业务仓、不另存摘要', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const workspaceDir = path.join(h.root, 'ws-main')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# payments fixture\n')
    const workspaceBefore = snapshotDir(workspaceDir)

    const first = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    assert.equal(first.refresh, false)
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    const v1 = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(v1.repository.description.boundaries, sampleNote().boundaries)
    assert.equal(v1.repository.revision, 1)
    const stateNamesBefore = fs.readdirSync(h.stateDir).sort()
    const promptsBefore = h.calls.filter(call => call.type === 'prompt').length
    const createsBefore = h.calls.filter(call => call.type === 'create').length
    const presetsBefore = h.calls.filter(call => call.type === 'preset').length

    const ordinary = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    assert.equal(ordinary.status, 'ready')
    assert.equal(ordinary.reused, true)
    assert.equal(ordinary.refresh, false)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, promptsBefore, '未指定刷新时普通请求不唤醒负责人')

    const refresh = await h.service.requestRepositoryDescription({
      spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', fromLabel: '空间主管', refresh: true,
    })
    assert.equal(refresh.status, 'pending')
    assert.equal(refresh.created, true)
    assert.equal(refresh.duplicate, false)
    assert.equal(refresh.refresh, true)
    assert.equal(refresh.baseRevision, 1)
    assert.notEqual(refresh.requestId, first.requestId)
    assert.equal(refresh.ownerSessionId, first.ownerSessionId, '刷新复用同一负责人只读会话')
    assert.equal(h.calls.filter(call => call.type === 'create').length, createsBefore, '刷新不新建负责人会话')
    assert.equal(h.calls.filter(call => call.type === 'preset').length, presetsBefore, '刷新不重设权限')
    const prompts = h.calls.filter(call => call.type === 'prompt')
    assert.equal(prompts.length, promptsBefore + 1)
    assert.equal(prompts.at(-1).request.sessionId, first.ownerSessionId)
    assert.match(prompts.at(-1).request.content[0].text, /显式刷新/)
    assert.match(prompts.at(-1).request.content[0].text, /只读/)
    assert.match(prompts.at(-1).request.content[0].text, /HIVE-REPO-NOTE/)

    const duplicate = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', refresh: true })
    assert.equal(duplicate.status, 'pending')
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.refresh, true)
    assert.equal(duplicate.requestId, refresh.requestId)
    assert.equal(h.calls.filter(call => call.type === 'prompt').length, promptsBefore + 1, '刷新在途时不重复唤醒负责人')

    const duringMap = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(duringMap.status, 'ready', '刷新在途仍可读取有效版本')
    assert.equal(duringMap.summary, sampleNote().summary)
    assert.equal(duringMap.pending.requestId, refresh.requestId)
    assert.equal(duringMap.pending.refresh, true)
    assert.equal(duringMap.revision, 1)
    const duringDetail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(duringDetail.repository.description.boundaries, sampleNote().boundaries)
    assert.equal(duringDetail.repository.generatedAt, v1.repository.generatedAt)

    h.replyNote(first.ownerSessionId, { requestId: refresh.requestId, description: refreshedNote })
    const afterMap = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(afterMap.status, 'ready')
    assert.equal(afterMap.pending, null)
    assert.equal(afterMap.failure, null)
    assert.equal(afterMap.summary, refreshedNote.summary)
    assert.equal(afterMap.revision, 2)
    assert.notEqual(afterMap.updatedAt, v1.repository.generatedAt)

    const detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(detail.repository.description.boundaries, refreshedNote.boundaries)
    assert.equal(detail.repository.description.responsibilities, refreshedNote.responsibilities)
    assert.equal(detail.repository.description.keyBusiness, refreshedNote.keyBusiness)
    assert.deepEqual(detail.repository.description.resources, refreshedNote.resources)
    assert.equal(detail.repository.generatedAt, afterMap.updatedAt)
    assert.equal(detail.repository.source.requestId, refresh.requestId)
    assert.equal(detail.repository.source.ownerSessionId, first.ownerSessionId)

    const { doc, records, record } = rawRecord(h)
    assert.deepEqual(Object.keys(doc).sort(), ['pending', 'records', 'version'])
    assert.equal(records.length, 1, '唯一记录，不另存摘要副本')
    assert.deepEqual(doc.pending, {})
    assert.equal(record.revision, 2)
    assert.equal(record.description.boundaries, refreshedNote.boundaries)
    assert.equal(record.source.requestId, refresh.requestId)
    assert.equal(record.failure, null)
    assert.deepEqual(fs.readdirSync(h.stateDir).sort(), stateNamesBefore, '刷新只在既有权威存储文件更新，不新增摘要文件')
    assert.deepEqual(snapshotDir(workspaceDir), workspaceBefore, '刷新不写业务仓')
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('显式刷新失败保留有效版原文、版本时间与来源并标明原因，后续刷新成功再清除失败', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const first = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })
    const v1 = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    const beforeRaw = rawRecord(h).record

    const refresh = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', refresh: true })
    h.replyNote(first.ownerSessionId, {
      requestId: refresh.requestId,
      description: sampleNote({ responsibilities: '   ', boundaries: '失败刷新不应写入的新边界' }),
    })

    const map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.status, 'ready', '刷新失败后仍读取有效版本')
    assert.equal(map.summary, sampleNote().summary)
    assert.equal(map.pending, null)
    assert.ok(map.failure)
    assert.match(map.failure.reason, /职责/)
    assert.equal(map.failure.requestId, refresh.requestId)
    assert.equal(map.failure.refresh, true)
    assert.equal(map.failure.preservedRevision, 1)
    assert.equal(typeof map.failure.failedAt, 'string')
    assert.ok(!Number.isNaN(Date.parse(map.failure.failedAt)))
    assert.equal(map.revision, 1)
    assert.equal(map.updatedAt, v1.repository.generatedAt, '失败不改变有效版本时间')

    const detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.deepEqual(detail.repository.description, sampleNote())
    assert.notEqual(detail.repository.description.boundaries, '失败刷新不应写入的新边界')
    assert.equal(detail.repository.generatedAt, v1.repository.generatedAt)
    assert.equal(detail.repository.source.requestId, first.requestId)
    assert.equal(detail.repository.failure.requestId, refresh.requestId)
    assert.match(detail.repository.failure.reason, /职责/)

    const afterRaw = rawRecord(h).record
    assert.equal(afterRaw.updatedAt, beforeRaw.updatedAt)
    assert.equal(afterRaw.revision, beforeRaw.revision)
    assert.equal(afterRaw.description.boundaries, sampleNote().boundaries)
    assert.equal(afterRaw.source.requestId, beforeRaw.source.requestId)
    assert.equal(afterRaw.failure.requestId, refresh.requestId)
    assert.match(afterRaw.failure.reason, /职责/)

    const retry = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', refresh: true })
    assert.equal(retry.status, 'pending')
    assert.equal(retry.created, true)
    assert.equal(retry.refresh, true)
    assert.equal(retry.baseRevision, 1)
    assert.notEqual(retry.requestId, refresh.requestId)
    const retryMap = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(retryMap.status, 'ready')
    assert.equal(retryMap.summary, sampleNote().summary)
    assert.equal(retryMap.pending.requestId, retry.requestId)
    assert.equal(retryMap.failure.requestId, refresh.requestId)

    h.replyNote(first.ownerSessionId, { requestId: retry.requestId, description: refreshedNote })
    const doneMap = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(doneMap.status, 'ready')
    assert.equal(doneMap.summary, refreshedNote.summary)
    assert.equal(doneMap.revision, 2)
    assert.notEqual(doneMap.updatedAt, v1.repository.generatedAt)
    assert.equal(doneMap.failure, null)
    assert.equal(doneMap.pending, null)
    const done = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(done.repository.description.boundaries, refreshedNote.boundaries)
    assert.equal(done.repository.source.requestId, retry.requestId)
    assert.equal(rawRecord(h).record.failure, null)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('旧回执（有效或损坏）不覆盖新刷新结果，也不把新等待中的刷新误标失败', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const first = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })

    const failed = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', refresh: true })
    const broken = sampleNote()
    delete broken.contracts
    h.replyNote(first.ownerSessionId, { requestId: failed.requestId, description: broken })
    let map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.status, 'ready')
    assert.equal(map.failure.requestId, failed.requestId)

    const retry = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', refresh: true })
    assert.equal(map.revision, 1)
    assert.equal(map.pending, null)

    // 迟到的旧有效回执：即使内容是合法说明，也不得写入或结束新等待。
    const staleBody = sampleNote({
      summary: '被旧回执篡改的简介不应覆盖新结果，这是一段用于测试的足够长文本内容。',
      boundaries: '被旧回执篡改的边界',
    })
    h.replyNote(first.ownerSessionId, { requestId: failed.requestId, description: staleBody })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.summary, sampleNote().summary)
    assert.equal(map.revision, 1)
    assert.equal(map.pending.requestId, retry.requestId)
    assert.equal(map.failure.requestId, failed.requestId)
    let detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(detail.repository.description.boundaries, sampleNote().boundaries)

    // 迟到的旧损坏回执带有旧 requestId：不得把新刷新误标失败。
    h.replyNote(first.ownerSessionId, '{not-json ' + JSON.stringify(failed.requestId))
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.status, 'ready')
    assert.equal(map.pending.requestId, retry.requestId, '新刷新仍应等待自己的回执')
    assert.equal(map.failure.requestId, failed.requestId, '旧回执不得替换当前失败记录')
    assert.equal(map.revision, 1)

    // 新刷新成功落地。
    h.replyNote(first.ownerSessionId, { requestId: retry.requestId, description: refreshedNote })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.status, 'ready')
    assert.equal(map.summary, refreshedNote.summary)
    assert.equal(map.revision, 2)
    assert.equal(map.failure, null)
    assert.equal(map.pending, null)
    detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(detail.repository.description.boundaries, refreshedNote.boundaries)

    // 新结果之后到达的旧回执不能覆盖已保存版本。
    h.replyNote(first.ownerSessionId, { requestId: failed.requestId, description: staleBody })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.summary, refreshedNote.summary)
    assert.equal(map.revision, 2)
    assert.equal(map.failure, null)
    assert.equal(map.pending, null)
    detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(detail.repository.description.boundaries, refreshedNote.boundaries)

    // 再次刷新等待期间，收到最早的首次生成回执同样忽略。
    const next = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', refresh: true })
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: staleBody })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.summary, refreshedNote.summary)
    assert.equal(map.revision, 2)
    assert.equal(map.pending.requestId, next.requestId)
    assert.equal(map.failure, null)

    const finalNote = sampleNote({
      summary: '刷新后最新支付服务简介，覆盖退款与分账规则配置及日终对账。',
      boundaries: '最新有效边界：不承载营销活动与风控决策。',
    })
    h.replyNote(first.ownerSessionId, { requestId: next.requestId, description: finalNote })
    map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.summary, finalNote.summary)
    assert.equal(map.revision, 3)
    assert.equal(map.pending, null)
    assert.equal(map.failure, null)
    detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(detail.repository.description.boundaries, finalNote.boundaries)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('新结果已落地后，旧刷新请求的迟到投递失败不会把新版本标成失败', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const first = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: sampleNote() })

    let releasePrompt
    const gate = new Promise(resolve => { releasePrompt = resolve })
    let promptCalls = 0
    const promptsBefore = h.calls.filter(call => call.type === 'prompt').length
    h.ctx.sessionController.prompt = async request => {
      h.calls.push({ type: 'prompt', request })
      promptCalls += 1
      if (promptCalls === 1) return gate
      return { accepted: true }
    }
    const pending = h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker', refresh: true })
    for (let i = 0; i < 50 && h.calls.filter(call => call.type === 'prompt').length <= promptsBefore; i += 1) await new Promise(resolve => setImmediate(resolve))
    const promptRequest = h.calls.filter(call => call.type === 'prompt').at(-1).request
    const liveRequestId = promptRequest.requestId.replace(/^hive:repo-note:/, '')
    h.replyNote(first.ownerSessionId, { requestId: liveRequestId, description: refreshedNote })
    await h.flush()
    releasePrompt({ accepted: false })
    await assert.rejects(pending, error => error && error.code === 'OWNER_DELIVERY_FAILED')

    const map = h.service.listProjectMap({ spaceId: h.spaces.spaceId }).repositories[0]
    assert.equal(map.status, 'ready')
    assert.equal(map.summary, refreshedNote.summary)
    assert.equal(map.revision, 2)
    assert.equal(map.failure, null, '迟到的投递失败不得把已落地的新版本标成失败')
    assert.equal(map.pending, null)
    const detail = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(detail.repository.description.boundaries, refreshedNote.boundaries)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
