import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createRepoDescriptionService, RepoDescriptionError } from '../../plugin/dsh-ghost-hive/lib/repo/index.js'
import { createHarness, sampleNote } from './fixture.mjs'

function registerManager(h, sessionId = 'session-manager') {
  h.store.setManagerSession({ spaceId: h.spaces.spaceId, sessionId })
  h.workspaces.get('ws-coord').sessionIds.add(sessionId)
}

function managerPrompts(h, sessionId = 'session-manager') {
  return h.calls.filter(c => c.type === 'prompt' && c.request.sessionId === sessionId).map(c => c.request)
}

function ownerPrompts(h, ownerSessionId = null) {
  return h.calls
    .filter(c => c.type === 'prompt' && (ownerSessionId ? c.request.sessionId === ownerSessionId : c.request.sessionId.startsWith('session-owner-')))
    .map(c => c.request)
}

test('ensureForIssue：缺失请求目标仓负责人一次，完成后唤醒现任主管一次；已有说明直接复用且不通知', async () => {
  const h = createHarness({ mode: 'multi' })
  registerManager(h)
  try {
    const first = await h.service.ensureForIssue({
      spaceId: h.spaces.spaceId,
      repository: 'payments',
      fromSessionId: 'session-manager',
      issueKey: 'acme-org/payments#101',
    })
    assert.equal(first.status, 'pending')
    assert.equal(first.created, true)
    assert.equal(first.delivered, true)
    assert.equal(first.issueKey, 'acme-org/payments#101')
    assert.equal(ownerPrompts(h).length, 1)
    assert.equal(managerPrompts(h).length, 0)
    assert.equal(h.store.getSpace(h.spaces.spaceId).businessRepos.find(r => r.workspaceId === 'ws-web').owner.sessionId, null)

    const note = sampleNote()
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: note })
    h.replyNote(first.ownerSessionId, { requestId: first.requestId, description: note })
    await h.flush()

    const notices = managerPrompts(h)
    assert.equal(notices.length, 1)
    assert.equal(notices[0].mode, 'queue')
    assert.ok(notices[0].requestId.startsWith('hive:repo-note-notify:'))
    assert.match(notices[0].content[0].text, /\[HIVE-REPO-NOTE-READY\]/)
    assert.match(notices[0].content[0].text, /acme-org\/payments#101/)
    assert.match(notices[0].content[0].text, /非用户新授权/)

    const reused = await h.service.ensureForIssue({
      spaceId: h.spaces.spaceId,
      repository: 'ws-pay',
      fromSessionId: 'session-manager',
      issueKey: 'acme-org/payments#102',
    })
    assert.equal(reused.status, 'ready')
    assert.equal(reused.reused, true)
    assert.equal(reused.summary, note.summary)
    assert.equal(reused.revision, 1)
    await h.flush()
    assert.equal(ownerPrompts(h).length, 1)
    assert.equal(managerPrompts(h).length, 1)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('ensureForIssue：在途与别名去重合并工单键；主管交接后仅通知现任主管，不误唤醒旧主管', async () => {
  const h = createHarness({ mode: 'multi' })
  registerManager(h, 'session-manager')
  try {
    const [a, b, c] = await Promise.all([
      h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#1' }),
      h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'ws-pay', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#1' }),
      h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'acme-org/payments', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#2' }),
    ])
    assert.equal(a.created, true)
    assert.equal(b.duplicate, true)
    assert.equal(c.duplicate, true)
    assert.equal(a.requestId, b.requestId)
    assert.equal(a.requestId, c.requestId)
    assert.equal(ownerPrompts(h).length, 1)

    // 主管交接：旧主管退休，新主管加入协调工作区并接任。
    h.workspaces.get('ws-coord').sessionIds.add('session-manager-2')
    h.store.replaceManagerSession({ spaceId: h.spaces.spaceId, sessionId: 'session-manager-2', expectedSessionId: 'session-manager' })

    h.replyNote(a.ownerSessionId, { requestId: a.requestId, description: sampleNote() })
    await h.flush()
    assert.equal(managerPrompts(h, 'session-manager').length, 0, '不得误唤醒旧主管')
    const newNotices = managerPrompts(h, 'session-manager-2')
    assert.equal(newNotices.length, 1)
    assert.match(newNotices[0].content[0].text, /acme-org\/payments#1/)
    assert.match(newNotices[0].content[0].text, /acme-org\/payments#2/)

    // 挂接到手动发起的 pending 请求，同样只在完成时通知现任主管一次。
    const manual = await h.service.requestRepositoryDescription({
      spaceId: h.spaces.spaceId,
      repository: 'web-console',
      fromSessionId: 'session-manager',
    })
    const attached = await h.service.ensureForIssue({
      spaceId: h.spaces.spaceId,
      repository: 'ws-web',
      fromSessionId: 'session-manager',
      issueKey: 'acme-org/web-console#9',
    })
    assert.equal(attached.duplicate, true)
    assert.equal(attached.requestId, manual.requestId)
    assert.equal(ownerPrompts(h, manual.ownerSessionId).length, 1)

    h.replyNote(manual.ownerSessionId, { requestId: manual.requestId, description: sampleNote() })
    await h.flush()
    assert.equal(managerPrompts(h, 'session-manager').length, 0)
    assert.equal(managerPrompts(h, 'session-manager-2').length, 2)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('ensureForIssue：重启后保留 pending 通知标记与工单键，暂停或解绑仓库则跳过通知', async () => {
  const h = createHarness({ mode: 'multi' })
  registerManager(h)
  let reopened = null
  try {
    const req1 = await h.service.ensureForIssue({
      spaceId: h.spaces.spaceId,
      repository: 'payments',
      fromSessionId: 'session-manager',
      issueKey: 'acme-org/payments#77',
    })
    h.service.dispose()
    const reopenedStore = openHiveStore(path.join(h.root, 'spaces.json'))
    reopened = createRepoDescriptionService({
      ctx: h.ctx, store: reopenedStore, stateDir: h.stateDir, consult: h.consult,
      authorizeRead: h.authorizeRead,
      assertCoordinator: (id, sessionId) => id === h.spaces.spaceId && sessionId === 'session-manager',
      canAct: () => reopenedStore.getSpace(h.spaces.spaceId) !== null,
    })
    h.replyNote(req1.ownerSessionId, { requestId: req1.requestId, description: sampleNote() })
    await h.flush()
    assert.equal(managerPrompts(h).length, 1)
    assert.match(managerPrompts(h)[0].content[0].text, /acme-org\/payments#77/)

    // 在途期间暂停空间：结算后不得唤醒主管。
    const req2 = await reopened.ensureForIssue({
      spaceId: h.spaces.spaceId,
      repository: 'web-console',
      fromSessionId: 'session-manager',
      issueKey: 'acme-org/web-console#88',
    })
    reopenedStore.setSpaceLifecycle({ spaceId: h.spaces.spaceId, state: 'paused' })
    h.replyNote(req2.ownerSessionId, { requestId: req2.requestId, description: sampleNote() })
    await h.flush()
    assert.equal(managerPrompts(h).length, 1, '暂停空间时不得唤醒主管')

    // 恢复后解绑仓库：在途通知同样跳过。
    reopenedStore.setSpaceLifecycle({ spaceId: h.spaces.spaceId, state: 'active' })
    const req3 = await reopened.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'web-console', fromSessionId: 'session-manager', refresh: true })
    assert.equal(req3.status, 'pending')
    // 直接验证解绑：移除 businessRepos 中的 web-console。
    const rawFile = path.join(h.root, 'spaces.json')
    const rawDoc = JSON.parse(fs.readFileSync(rawFile, 'utf8'))
    rawDoc.spaces[0].businessRepos = rawDoc.spaces[0].businessRepos.filter(r => r.workspaceId !== 'ws-web')
    fs.writeFileSync(rawFile, JSON.stringify(rawDoc, null, 2))
    const unboundStore = openHiveStore(rawFile)
    reopened.dispose()
    reopened = createRepoDescriptionService({
      ctx: h.ctx, store: unboundStore, stateDir: h.stateDir, consult: h.consult,
      authorizeRead: h.authorizeRead,
      assertCoordinator: (id, sessionId) => id === h.spaces.spaceId && sessionId === 'session-manager',
      canAct: () => true,
    })
    h.replyNote(req3.ownerSessionId, { requestId: req3.requestId, description: sampleNote() })
    await h.flush()
    assert.equal(managerPrompts(h).length, 1)
  } finally {
    reopened?.dispose()
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})

test('ensureForIssue：仅限主管调用、投递/建会话/回复失败均抑制自动重试，人工重试成功后恢复复用', async () => {
  const h = createHarness({ mode: 'multi' })
  registerManager(h)
  try {
    const coord = await h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'coordination-hub', fromSessionId: 'session-manager', issueKey: 'acme-org/coordination-hub#1' })
    assert.equal(coord.status, 'skipped')
    await assert.rejects(
      h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-web-dev', issueKey: 'acme-org/payments#1' }),
      error => error instanceof RepoDescriptionError && error.code === 'COORDINATOR_SESSION_REQUIRED',
    )
    await assert.rejects(
      h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-bystander', issueKey: 'acme-org/payments#1' }),
      error => error instanceof RepoDescriptionError && error.code === 'COORDINATOR_SESSION_REQUIRED',
    )
    assert.equal(h.calls.length, 0)

    // 投递失败（并发第二次也被抑制且无多余唤醒通知）。
    const origPrompt = h.ctx.sessionController.prompt
    h.ctx.sessionController.prompt = async request => { h.calls.push({ type: 'prompt', request }); return { accepted: false } }
    const [f1, f2] = await Promise.all([
      h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#11' }),
      h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#12' }),
    ])
    assert.equal(f1.status, 'failed')
    assert.equal(f1.retrySuppressed, false)
    assert.equal(f2.status, 'failed')
    assert.equal(f2.retrySuppressed, true)
    assert.equal(ownerPrompts(h).length, 1)
    assert.equal(managerPrompts(h).length, 0)

    // 人工显式重试触发异步格式错误：通知现任主管失败一次，后续自动调用抑制重试。
    h.ctx.sessionController.prompt = origPrompt
    const manual = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager' })
    const attach = await h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#13' })
    assert.equal(attach.requestId, manual.requestId)
    h.replyNote(manual.ownerSessionId, '{broken-json')
    await h.flush()
    assert.equal(managerPrompts(h).length, 1)
    assert.match(managerPrompts(h)[0].content[0].text, /\[HIVE-REPO-NOTE-FAILED\]/)
    const suppressed = await h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#14' })
    assert.equal(suppressed.retrySuppressed, true)

    // 人工显式重试成功后恢复 ready 复用。
    const manualOk = await h.service.requestRepositoryDescription({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager' })
    h.replyNote(manualOk.ownerSessionId, { requestId: manualOk.requestId, description: sampleNote() })
    await h.flush()
    const ready = await h.service.ensureForIssue({ spaceId: h.spaces.spaceId, repository: 'payments', fromSessionId: 'session-manager', issueKey: 'acme-org/payments#15' })
    assert.equal(ready.status, 'ready')
    assert.equal(ready.reused, true)
  } finally {
    h.service.dispose()
    fs.rmSync(h.root, { recursive: true, force: true })
  }
})
