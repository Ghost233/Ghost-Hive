import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createRepoDescriptionService, RepoDescriptionError } from '../../plugin/dsh-ghost-hive/lib/repo/index.js'
import { createHarness, sampleNote } from './fixture.mjs'

test('单仓：项目地图先展示真实仓库名和未生成状态且不唤醒负责人；按需生成后仅唤醒目标负责人并持久化可读说明', async () => {
  const h = createHarness({ mode: 'single' })
  try {
    const before = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(before.multiRepoMode, false)
    assert.equal(before.repositories.length, 1)
    const item = before.repositories[0]
    assert.equal(item.repoName, 'service-main')
    assert.equal(item.owner.displayName, 'service-main 仓库负责人')
    assert.equal(item.status, 'missing')
    assert.equal(item.summary, null)
    assert.equal(h.calls.length, 0, '只读地图不得创建会话、设置权限或投递消息')
    assert.equal(h.store.getSpace(h.spaces.spaceId).repo.owner.sessionId, null)
    assert.throws(() => h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId }), error => error instanceof RepoDescriptionError && error.code === 'DESCRIPTION_MISSING')

    const requested = await h.service.requestRepositoryDescription({
      spaceId: h.spaces.spaceId,
      repository: 'service-main',
      fromSessionId: 'session-asker',
      fromLabel: '主管',
    })
    assert.equal(requested.status, 'pending')
    assert.equal(requested.created, true)
    assert.equal(requested.delivered, true)
    assert.equal(requested.createdSession, true)
    assert.equal(h.calls.filter(c => c.type === 'create').length, 1)
    const ownerSessionId = h.store.getSpace(h.spaces.spaceId).repo.owner.sessionId
    assert.equal(requested.ownerSessionId, ownerSessionId)
    assert.deepEqual(h.calls.find(c => c.type === 'preset'), { type: 'preset', sessionId: ownerSessionId, preset: 'read-only' })
    const prompt = h.calls.filter(c => c.type === 'prompt').map(c => c.request)
    assert.equal(prompt.length, 1)
    assert.equal(prompt[0].sessionId, ownerSessionId)
    assert.match(prompt[0].content[0].text, /HIVE-REPO-NOTE/)
    assert.match(prompt[0].content[0].text, /30[～~-]50|30 至 50|30到50/)
    assert.match(prompt[0].content[0].text, /500/)
    assert.match(prompt[0].content[0].text, /service-main/)

    const pendingMap = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(pendingMap.repositories[0].status, 'pending')
    assert.equal(pendingMap.repositories[0].summary, null)

    // 同一仓库再次请求按需生成时复用已有负责人会话与待答请求，不重复唤醒。
    const duplicate = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'ws-main', fromSessionId: 'session-asker' })
    assert.equal(duplicate.status, 'pending')
    assert.equal(duplicate.duplicate, true)
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, 1)

    const note = sampleNote()
    h.replyNote(ownerSessionId, { requestId: requested.requestId, spaceId: h.spaces.spaceId, workspaceId: 'ws-main', description: note })
    const after = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(after.repositories[0].status, 'ready')
    assert.equal(after.repositories[0].summary, note.summary)
    assert.equal(after.repositories[0].hasDetail, true)

    const expanded = h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId })
    assert.equal(expanded.repository.repoName, 'service-main')
    assert.equal(expanded.repository.owner.displayName, 'service-main 仓库负责人')
    assert.equal(expanded.repository.owner.id, h.store.getSpace(h.spaces.spaceId).repo.owner.id)
    assert.equal(expanded.repository.description.responsibilities, note.responsibilities)
    assert.equal(expanded.repository.description.boundaries, note.boundaries)
    assert.equal(expanded.repository.description.contracts, note.contracts)
    assert.equal(expanded.repository.description.keyBusiness, note.keyBusiness)
    assert.deepEqual(expanded.repository.description.resources, note.resources)
    assert.equal(expanded.repository.entryPoints.workspacePath, path.join(h.root, 'ws-main'))
    assert.equal(expanded.repository.entryPoints.devBranch, 'origin/dev')
    assert.deepEqual(expanded.repository.entryPoints.resources, note.resources)
    const sectionLength = [...[note.responsibilities, note.boundaries, note.contracts, note.keyBusiness].join('')].length
    assert.ok(sectionLength <= 500)

    const again = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', fromSessionId: 'session-asker' })
    assert.equal(again.status, 'ready')
    assert.equal(again.reused, true)
    assert.equal(again.created, false)
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, 1, '已有说明不再唤醒负责人')

    // 外部记忆关闭且服务重启后仍可读取同一份说明。
    const reopenedStore = openHiveStore(path.join(h.root, 'spaces.json'))
    const reopened = createRepoDescriptionService({
      ctx: h.ctx, store: reopenedStore, stateDir: h.stateDir, consult: null, authorizeRead: h.authorizeRead,
    })
    const reopenedMap = reopened.listProjectMap({ spaceId: h.spaces.spaceId, agent: h.readerAgent })
    assert.equal(reopenedMap.repositories[0].summary, note.summary)
    const reopenedDetail = reopened.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'service-main', agent: h.readerAgent })
    assert.equal(reopenedDetail.repository.description.keyBusiness, note.keyBusiness)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('多仓：绑定多个业务仓不唤醒负责人，地图跳过协调仓，只为指定业务仓生成', async () => {
  const h = createHarness({ mode: 'multi' })
  try {
    const spaceBefore = h.store.getSpace(h.spaces.spaceId)
    assert.equal(spaceBefore.multiRepoMode, true)
    assert.equal(spaceBefore.businessRepos.length, 2)
    assert.equal(h.calls.length, 0, '绑定与初始读取不应唤醒任何负责人')
    assert.equal(spaceBefore.businessRepos.every(repo => repo.owner.sessionId === null), true)
    assert.equal(spaceBefore.coordinationRepo.owner.sessionId, null)

    const overview = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(overview.multiRepoMode, true)
    assert.equal(overview.coordination.repoName, 'coordination-hub')
    assert.equal(overview.coordination.skipped, true)
    assert.deepEqual(overview.repositories.map(repo => repo.repoName), ['payments', 'web-console'])
    assert.ok(overview.repositories.every(repo => repo.status === 'missing'))
    assert.equal(h.calls.length, 0)

    await assert.rejects(
      h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'coordination-hub', fromSessionId: 'session-manager' }),
      error => error instanceof RepoDescriptionError && error.code === 'COORDINATION_REPO_SKIPPED',
    )
    assert.equal(h.calls.length, 0, '协调仓不得唤醒负责人')
    assert.throws(
      () => h.service.readRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'coordination-hub' }),
      error => error instanceof RepoDescriptionError && error.code === 'COORDINATION_REPO_SKIPPED',
    )

    await assert.rejects(
      h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-bystander' }),
      error => error.code === 'COORDINATOR_SESSION_REQUIRED' || error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )
    assert.equal(h.calls.length, 0, '未授权来源不得创建负责人或投递')

    const requested = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', fromLabel: '空间主管' })
    assert.equal(requested.status, 'pending')
    assert.equal(requested.repoName, 'payments')
    const spaceAfter = h.store.getSpace(h.spaces.spaceId)
    assert.match(spaceAfter.businessRepos.find(repo => repo.workspaceId === 'ws-pay').owner.sessionId, /^session-/)
    assert.equal(spaceAfter.businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, null)
    assert.equal(spaceAfter.coordinationRepo.owner.sessionId, null)
    assert.equal(h.calls.filter(c => c.type === 'create').length, 1)
    assert.deepEqual(h.calls.find(c => c.type === 'create'), { type: 'create', workspaceId: 'ws-pay' })
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, 1)
    assert.equal(h.calls.find(c => c.type === 'prompt').request.sessionId, spaceAfter.businessRepos.find(repo => repo.workspaceId === 'ws-pay').owner.sessionId)

    const mid = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(mid.repositories.find(repo => repo.repoName === 'payments').status, 'pending')
    assert.equal(mid.repositories.find(repo => repo.repoName === 'web-console').status, 'missing')

    const note = sampleNote()
    h.replyNote(requested.ownerSessionId, { requestId: requested.requestId, description: note })
    const done = h.service.listProjectMap({ spaceId: h.spaces.spaceId })
    assert.equal(done.repositories.find(repo => repo.repoName === 'payments').status, 'ready')
    assert.equal(done.repositories.find(repo => repo.repoName === 'payments').summary, note.summary)
    assert.equal(done.repositories.find(repo => repo.repoName === 'web-console').status, 'missing')
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, 1)

    const web = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'web-console', fromSessionId: 'session-manager' })
    assert.equal(web.status, 'pending')
    assert.equal(web.createdSession, true)
    assert.equal(h.store.getSpace(h.spaces.spaceId).businessRepos.find(repo => repo.workspaceId === 'ws-web').owner.sessionId, web.ownerSessionId)
    assert.equal(h.calls.filter(c => c.type === 'prompt').length, 2)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
