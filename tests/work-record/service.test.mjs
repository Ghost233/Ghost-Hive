import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { makeScene, inputFor, submit, read, readWorkRecords, executeRecordWork, recoverWorkRecords, recoverWorkRecordsAutomatically, REF, REF2, TITLE } from './helpers.mjs'
import { renderWorkRecordResult } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'

test('仅本单当前执行者或当前总管可写；跨单、旧会话、暂停与归档均拒绝且不调用 GitHub', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    await assert.rejects(submit(deps, inputFor(REF), scene.agent('exec-2')), error => error.code === 'WORK_RECORD_ACCESS_DENIED')
    await assert.rejects(submit(deps, inputFor(REF), scene.agent('unknown-session')), error => error.code === 'WORK_RECORD_ACCESS_DENIED')
    await assert.rejects(submit(deps, inputFor(REF, { reference: 'acme/example#999' }), scene.agent('main-1')), error => error.code === 'ISSUE_NOT_MANAGED')
    assert.equal(gh.writes, 0)
    assert.equal(gh.calls.length, 0)
    assert.equal(scene.workStore.list().length, 0, '拒绝的请求不得留下任何状态')

    scene.executions.get(REF.key).sessionId = 'exec-new'
    await assert.rejects(submit(deps, inputFor(REF), scene.agent('exec-1')), error => error.code === 'WORK_RECORD_ACCESS_DENIED')
    const replaced = scene.executions.get(REF.key)
    replaced.sessions.push({ sessionId: 'exec-1', replaces: 'exec-new' })
    const fresh = makeScene()
    try {
      fresh.executions.get(REF.key).sessionId = 'exec-new'
      await assert.rejects(submit(fresh.deps, inputFor(REF), fresh.agent('exec-1')), error => error.code === 'WORK_RECORD_ACCESS_DENIED', '历史会话不是当前执行者')
      fresh.spaces[0].lifecycle = { state: 'paused', since: '2026-12-25T00:00:00Z', reason: '人工暂停' }
      await assert.rejects(submit(fresh.deps, inputFor(REF), fresh.agent('main-1')), error => error.code === 'SPACE_PAUSED')
      fresh.spaces[0].lifecycle.state = 'archived'
      await assert.rejects(submit(fresh.deps, inputFor(REF), fresh.agent('main-1')), error => error.code === 'SPACE_ARCHIVED')
      assert.equal(fresh.gh.writes, 0)
      assert.equal(fresh.workStore.list().length, 0)
    } finally { fresh.cleanup() }
  } finally { scene.cleanup() }
})

test('执行者阶段成果脱敏写回、读回核对，重复提交不重复写入，且同账号人工复制仍归为人工', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    const token = 'ghp_' + 'A'.repeat(24)
    const bearer = 'Bearer abcdefghijklmnop12345678'
    const privateKey = ['-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAA', '-----END OPENSSH PRIVATE KEY-----'].join('\n')
    const originalBody = gh.issues.get(REF.key).body
    const input = inputFor(REF, {
      summary: '采用回执锚点。排障令牌 ' + token + ' 与 ' + bearer + '，数据库 password=hunter2。\n' + privateKey,
      tradeoffs: ['不信任模型自述，令牌 ' + token + ' 已从取舍中脱敏。'],
      verification: [
        { command: 'node --test tests/work-record/service.test.mjs', exitCode: 0, passed: true, result: '全部通过' },
        { command: 'npm test -- --token=' + token, exitCode: 0, passed: true, result: '通过，api_key=should-not-survive' },
      ],
      evidence: [{ label: '日志', url: 'https://alice:' + 'secretpass' + '@example.com/actions/log?token=querysecret&view=1#frag' }],
    })
    const result = await submit(deps, input, scene.agent('exec-1'))
    assert.equal(result.status, 'verified')
    assert.equal(result.verified, true)
    assert.equal(result.reused, false)
    assert.equal(result.wrote, true)
    assert.equal(result.redacted, true)
    assert.equal(gh.writes, 1)
    const written = gh.issues.get(REF.key).comments.at(-1)
    assert.equal(written.author, 'alice')
    assert.equal(result.record.receipt.url, written.url)
    assert.equal(result.record.receipt.authorLogin, 'alice')
    const posted = gh.commentBody(REF.key, written.id)
    assert.equal(posted, result.record.markdown)
    for (const secret of [token, bearer, 'hunter2', 'b3BlbnNzaC1rZXktdjEAAAAA', 'should-not-survive', 'querysecret', 'secretpass', 'frag']) {
      assert.ok(!posted.includes(secret), '敏感内容不得写回：' + secret)
    }
    assert.match(posted, /\[redacted-token\]/)
    assert.match(posted, /\[redacted-private-key\]/)
    assert.match(posted, /\[redacted\]/)
    assert.ok(posted.includes('a'.repeat(40)), '完整提交 SHA 是可追溯版本证据，不能被脱敏规则误伤')
    assert.ok(posted.includes('issue/201-h184-201'))
    assert.ok(posted.includes('node --test tests/work-record/service.test.mjs'))
    assert.ok(posted.includes('npm test -- --token=[redacted'))
    assert.ok(posted.includes('全部通过'))
    assert.ok(posted.includes('通过'))
    assert.ok(posted.includes('https://example.com/actions/log?view=1'))
    assert.ok(posted.includes('不按评论前缀') === false)
    assert.ok(posted.includes('不信任模型自述'))
    assert.ok(posted.includes(TITLE))
    assert.equal(gh.issues.get(REF.key).body, originalBody, 'Issue 正文不得改动')
    assert.equal(gh.calls.filter(call => call.comment).length, 1)

    const again = await submit(deps, input, scene.agent('exec-1'))
    assert.equal(again.status, 'verified')
    assert.equal(again.reused, true)
    assert.equal(again.wrote, false)
    assert.equal(gh.writes, 1, '相同成果重复提交必须幂等')
    assert.equal(gh.issues.get(REF.key).comments.length, 3)

    const copy = gh.addComment(REF.key, { author: 'alice', body: result.record.markdown })
    const readback = await read(deps)
    assert.equal(readback.viewer.login, 'alice')
    assert.equal(readback.issue.reference, 'acme/example#1')
    assert.equal(readback.comments.length, 4)
    const automatic = readback.comments.find(comment => comment.url === written.url)
    assert.equal(automatic.source, 'automatic')
    assert.equal(automatic.sameAccount, true)
    assert.equal(automatic.receiptVerified, true)
    assert.equal(automatic.contentMatches, true)
    assert.equal(automatic.needsVerification, false)
    assert.equal(automatic.recordKey, result.workKey)
    assert.ok(automatic.body.includes('a'.repeat(40)))
    assert.ok(automatic.body.includes(TITLE))
    const humanCopy = readback.comments.find(comment => comment.url === copy.url)
    assert.equal(humanCopy.source, 'human', '同账号复制自动正文没有回执锚点，不得归为自动记录')
    assert.equal(humanCopy.sameAccount, true)
    assert.equal(humanCopy.receiptVerified, false)
    assert.equal(humanCopy.needsVerification, false)
    assert.equal(humanCopy.recordKey, null)
    const manual = readback.comments.find(comment => comment.author.login === 'alice' && comment.source === 'human')
    assert.equal(manual.sameAccount, true)
    assert.ok(manual.body.includes('人工备注'))
    const outsider = readback.comments.find(comment => comment.author.login === 'bob')
    assert.equal(outsider.source, 'human')
    assert.equal(outsider.sameAccount, false)
    assert.equal(readback.records.length, 1)
    assert.equal(readback.records[0].status, 'verified')
    assert.deepEqual(readback.gaps, [])
    assert.equal(gh.issues.get(REF.key).body, originalBody)
  } finally { scene.cleanup() }
})

test('明确禁止优先：只挡指定工单或仓库，不影响同空间独立工单；配置畸形时失败关闭', async () => {
  const scene = makeScene()
  try {
    const { gh, deps, spaces } = scene
    const policy = { prohibitions: [{ scope: 'issue', target: 'acme/example#1', action: 'work-comment', reason: '人工明确禁止本单写评论，令牌 ' + 'ghp_' + 'B'.repeat(24) }] }
    const blocked = await executeRecordWork({ ...deps, policy, agent: scene.agent('exec-1'), ...inputFor(REF) })
    assert.equal(blocked.status, 'prohibited')
    assert.equal(blocked.verified, false)
    assert.equal(blocked.gap.code, 'explicit-prohibition')
    assert.equal(gh.writes, 0)
    assert.equal(gh.calls.length, 0, '明确禁止应在任何 GitHub 调用前生效')
    assert.ok(!JSON.stringify(blocked.record).includes('B'.repeat(24)), '禁止原因也不得明文保存令牌')
    const other = await executeRecordWork({ ...deps, policy, agent: scene.agent('exec-2'), ...inputFor(REF2) })
    assert.equal(other.status, 'verified')
    assert.equal(gh.writes, 1)
    assert.equal(gh.commentBody(REF2.key, gh.issues.get(REF2.key).comments.at(-1).id), other.record.markdown)

    const cleared = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(cleared.status, 'verified')
    assert.equal(gh.writes, 2)
    assert.equal(gh.issues.get(REF.key).comments.length, 3)

    const repoPolicy = { prohibitions: [{ scope: 'repo', target: 'github.com/acme/example', action: 'append-work-comment' }] }
    const third = await executeRecordWork({ ...deps, policy: repoPolicy, agent: scene.agent('main-1'), ...inputFor(REF2, { title: '独立第二条记录', summary: '仓库级禁止应当拦住本仓全部工作评论。', tradeoffs: ['等待人工解除禁止。'] }) })
    assert.equal(third.status, 'prohibited')
    assert.equal(gh.writes, 2)

    const before = gh.calls.length
    await assert.rejects(executeRecordWork({ ...deps, policy: { prohibitions: [{ scope: 'mystery', target: 'x' }] }, agent: scene.agent('main-1'), ...inputFor(REF2, { title: '畸形策略', summary: '畸形策略不应被忽略。', tradeoffs: ['必须失败关闭。'] }) }), error => error.code === 'INVALID_WORK_RECORD_POLICY')
    await assert.rejects(executeRecordWork({ ...deps, policy: { prohibition: [] }, agent: scene.agent('main-1'), ...inputFor(REF2, { title: '拼错策略键', summary: '拼错配置不得静默放行。', tradeoffs: ['失败关闭。'] }) }), error => error.code === 'INVALID_WORK_RECORD_POLICY')
    await assert.rejects(executeRecordWork({ ...deps, policy: { prohibitions: [{ scope: 'issue', target: 'acme/example#1', action: 'work-comment', effect: 'allow' }] }, agent: scene.agent('main-1'), ...inputFor(REF2, { title: '未知策略字段', summary: '未知字段不得静默放行。', tradeoffs: ['失败关闭。'] }) }), error => error.code === 'INVALID_WORK_RECORD_POLICY')
    assert.equal(gh.calls.length, before)
    assert.equal(spaces[0].lifecycle.state, 'active')
  } finally { scene.cleanup() }
})

test('仓库权限优先：无写评论权限、归档、锁单只读、禁用 Issue 均不写并显示缺口，权限恢复后只写一次', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.setRepo('acme/example', { permissions: { pull: false, push: false, admin: false } })
    const denied = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(denied.status, 'needs-decision')
    assert.equal(denied.gap.code, 'REPO_PERMISSION_DENIED')
    assert.equal(gh.writes, 0)
    assert.equal(gh.issues.get(REF.key).comments.length, 2)
    assert.match(denied.gap.message, /权限|无权|只读/)

    gh.setRepo('acme/example', { permissions: { pull: true, push: false, admin: false } })
    gh.issues.get(REF.key).locked = true
    const locked = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(locked.status, 'needs-decision')
    assert.equal(locked.gap.code, 'ISSUE_LOCKED')
    assert.equal(gh.writes, 0)

    gh.issues.get(REF.key).locked = false
    gh.setRepo('acme/example', { archived: true })
    const archived = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(archived.status, 'needs-decision')
    assert.equal(archived.gap.code, 'REPO_ARCHIVED')
    assert.equal(gh.writes, 0)

    gh.setRepo('acme/example', { archived: false, has_issues: false })
    const disabled = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(disabled.status, 'needs-decision')
    assert.equal(disabled.gap.code, 'ISSUES_DISABLED')
    assert.equal(gh.writes, 0)

    gh.setRepo('acme/example', { has_issues: true, permissions: { pull: true, push: false, admin: false } })
    const allowed = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(allowed.status, 'verified')
    assert.equal(allowed.wrote, true)
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.length, 3)

    const lockPolicy = await submit(deps, inputFor(REF2), scene.agent('exec-2'))
    assert.equal(lockPolicy.status, 'verified')
  } finally { scene.cleanup() }
})

test('回执丢失但评论已落库：同账号候选只报待核实，不冒充自动记录也不重复写', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.writeModes.push('throw-after-add')
    const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(first.status, 'unverified')
    assert.equal(first.verified, false)
    assert.equal(first.gap.code, 'candidate-unconfirmed')
    assert.equal(first.record.receipt, null)
    assert.equal(gh.writes, 1)
    assert.equal(first.record.candidate.authorLogin, 'alice')
    assert.equal(gh.issues.get(REF.key).comments.length, 3)

    const second = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(second.status, 'unverified')
    assert.equal(second.gap.code, 'candidate-unconfirmed')
    assert.equal(gh.writes, 1, '候选未核实前绝不补写第二条')

    const readback = await read(deps)
    const candidate = readback.comments.find(comment => comment.url === first.record.candidate.url)
    assert.equal(candidate.source, 'unconfirmed')
    assert.equal(candidate.sameAccount, true)
    assert.equal(candidate.receiptVerified, false)
    assert.equal(candidate.needsVerification, true)
    assert.equal(candidate.contentMatches, true)
    assert.equal(candidate.recordKey, first.workKey)
    assert.equal(readback.records[0].status, 'unverified')
    assert.equal(readback.gaps[0].code, 'candidate-unconfirmed')
  } finally { scene.cleanup() }
})

test('写入确实失败：先读回确认未落库，再提交仅在连续核实缺席后补写一次', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.writeModes.push('throw-before-add')
    const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(first.status, 'unverified')
    assert.equal(first.gap.code, 'write-failed-confirmed-absent')
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.length, 2)

    const second = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(second.status, 'verified')
    assert.equal(second.verified, true)
    assert.equal(second.wrote, true)
    assert.equal(gh.writes, 2)
    assert.equal(gh.issues.get(REF.key).comments.length, 3)
    const autoComments = gh.issues.get(REF.key).comments.filter(comment => comment.body === second.record.markdown)
    assert.equal(autoComments.length, 1, '核实缺席后的补写只能产生一条评论')
  } finally { scene.cleanup() }
})

test('有回执但即时读回失败：保留收据与待核实状态，后续提交仅核对恢复，不重复写', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.writeModes.push('after-add-read-fail')
    const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(first.status, 'unverified')
    assert.equal(first.gap.code, 'receipt-unconfirmed')
    assert.ok(first.record.receipt.url.includes('#issuecomment-'))
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.length, 3)

    const second = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(second.status, 'verified')
    assert.equal(second.verified, true)
    assert.equal(second.reused, true)
    assert.equal(second.wrote, false)
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.length, 3)
  } finally { scene.cleanup() }
})

test('回执对应评论被修改或删除时读回可识别，提交不重写；GitHub 预检故障只暂存待写入', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    const result = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(result.status, 'verified')
    const id = result.record.receipt.commentId
    const original = gh.commentBody(REF.key, id)
    gh.setCommentBody(REF.key, id, original + '\n人工改动了自动记录。')
    const altered = await read(deps)
    const edited = altered.comments.find(comment => comment.url === result.record.receipt.url)
    assert.equal(edited.source, 'automatic-edited')
    assert.equal(edited.receiptVerified, false)
    assert.equal(edited.needsVerification, true)
    assert.equal(edited.contentMatches, false)
    assert.equal(altered.records[0].status, 'unverified')
    assert.ok(altered.gaps.some(gap => gap.code === 'receipt-comment-altered'))
    const retry = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(retry.status, 'unverified')
    assert.equal(retry.gap.code, 'receipt-comment-altered')
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.length, 3)
    gh.setCommentBody(REF.key, id, original)

    const issue = gh.issues.get(REF.key)
    const removed = issue.comments.splice(issue.comments.findIndex(comment => comment.id === id), 1)[0]
    const deleted = await read(deps)
    assert.equal(deleted.records[0].status, 'unverified')
    assert.ok(deleted.gaps.some(gap => gap.code === 'receipt-comment-missing'))
    const afterDelete = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(afterDelete.status, 'unverified')
    assert.equal(afterDelete.gap.code, 'receipt-comment-missing')
    assert.equal(gh.writes, 1, '回执对应评论被删除也不得自动重写')
    issue.comments.push(removed)

    const secondInput = inputFor(REF2, { title: '预检故障后的恢复', summary: 'GitHub 不可用时暂存，恢复后只写一次。', tradeoffs: ['先暂存，不盲写。'] })
    gh.fail.viewer = 1
    const deferred = await submit(deps, secondInput, scene.agent('exec-2'))
    assert.equal(deferred.status, 'deferred')
    assert.equal(deferred.gap.code, 'github-unavailable')
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF2.key).comments.length, 0)
    const recovered = await submit(deps, secondInput, scene.agent('exec-2'))
    assert.equal(recovered.status, 'verified')
    assert.equal(recovered.wrote, true)
    assert.equal(gh.writes, 2)
    assert.equal(gh.issues.get(REF2.key).comments.length, 1)
  } finally { scene.cleanup() }
})

test('跨空间读回同样拒绝；子代理或侧会话不得写回；输入不完整时不调用 GitHub', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    await assert.rejects(read(deps, scene.agent('exec-2'), REF.key), error => error.code === 'WORK_RECORD_ACCESS_DENIED')
    await assert.rejects(read(deps, { session: { id: 'exec-1', header: { cwd: '/tmp/x', origin: 'subagent' } } }, REF.key), error => error.code === 'WORK_RECORD_SESSION_REQUIRED')
    await assert.rejects(submit(deps, inputFor(REF), { session: { id: 'exec-1', header: { cwd: '/tmp/x', parentSession: 'main-1' } } }), error => error.code === 'WORK_RECORD_SESSION_REQUIRED')
    await assert.rejects(submit(deps, inputFor(REF, { tradeoffs: [] }), scene.agent('exec-1')), error => error.code === 'INCOMPLETE_WORK_RECORD')
    await assert.rejects(submit(deps, inputFor(REF, { version: { commit: 'not-a-sha' } }), scene.agent('exec-1')), error => error.code === 'INVALID_WORK_RECORD')
    await assert.rejects(submit(deps, inputFor(REF, { evidence: [{ label: 'bad', url: 'file:///etc/passwd' }] }), scene.agent('exec-1')), error => error.code === 'INVALID_WORK_RECORD')
    assert.equal(gh.calls.length, 0)
    assert.equal(scene.workStore.list().length, 0)
  } finally { scene.cleanup() }
})

test('执行授权门：仅接管未开工、人工停止、授权撤销/暂缓对所有角色拒绝；执行终止与席位释放仅拒绝执行者', async () => {
  const cases = [
    ['仅接管未开工', s => { s.intakes[0].startIntent.requested = false }, 'WORK_RECORD_NOT_STARTED', 'both'],
    ['人工停止', s => { s.executions.get(REF.key).manualGate = { active: true, reason: 'stopped' } }, 'WORK_RECORD_MANUALLY_STOPPED', 'both'],
    ['整单 hold 撤销', s => { s.intakes[0].hold = { active: true, code: 'scope-revoked', reason: '授权撤销' } }, 'WORK_RECORD_AUTHORIZATION_REVOKED', 'both'],
    ['队列 hold 撤销', s => { s.intakes[0].queue = { hold: 'scope-revoked' } }, 'WORK_RECORD_AUTHORIZATION_REVOKED', 'both'],
    ['执行已终止', s => { s.executions.get(REF.key).status = 'settled' }, 'WORK_RECORD_EXECUTION_INACTIVE', 'executor'],
    ['席位已释放', s => { s.executions.get(REF.key).seats[0].status = 'released' }, 'WORK_RECORD_EXECUTION_INACTIVE', 'executor'],
  ]
  for (const [name, mutate, code, scope] of cases) {
    for (const identity of ['exec-1', 'main-1']) {
      if (scope === 'executor' && identity !== 'exec-1') continue
      const scene = makeScene()
      try {
        mutate(scene)
        await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent(identity)), error => error.code === code, name + ' / ' + identity)
        assert.equal(scene.gh.calls.length, 0, name + ' 不得触达 GitHub')
        assert.equal(scene.gh.writes, 0)
        assert.equal(scene.workStore.list().length, 0)
      } finally { scene.cleanup() }
    }
  }
})

test('仓库路由核对：调用方工作区、执行工作树、绑定账号与 API 仓库身份不符均安全拒绝', async () => {
  {
    const scene = makeScene()
    try {
      await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent('main-1', scene.worktreePath)), error => error.code === 'WORK_RECORD_ROUTE_MISMATCH')
      await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent('exec-1', scene.workspacePath)), error => error.code === 'WORK_RECORD_ROUTE_MISMATCH')
      assert.equal(scene.gh.calls.length, 0)
      assert.equal(scene.workStore.list().length, 0)
    } finally { scene.cleanup() }
  }
  {
    const scene = makeScene()
    try {
      scene.gh.viewer = 'bob'
      await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent('exec-1')), error => error.code === 'WORK_RECORD_ACCOUNT_MISMATCH')
      assert.equal(scene.gh.writes, 0)
      assert.equal(scene.workStore.list().length, 0)
    } finally { scene.cleanup() }
  }
  {
    const scene = makeScene()
    try {
      scene.gh.repos['acme/example'].full_name = 'other/renamed'
      await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent('exec-1')), error => error.code === 'WORK_RECORD_ROUTE_MISMATCH')
      assert.equal(scene.gh.writes, 0)
    } finally { scene.cleanup() }
  }
})

test('REST 分页完整读取：跨页评论仍能核对回执，截断时拒绝误判缺席并补写', async () => {
  {
    const scene = makeScene()
    try {
      for (let i = 0; i < 120; i++) scene.gh.addComment(REF2.key, { author: 'bob', body: '历史讨论 ' + i })
      const result = await submit(scene.deps, inputFor(REF2), scene.agent('exec-2'))
      assert.equal(result.status, 'verified')
      assert.equal(result.wrote, true)
      assert.equal(scene.gh.writes, 1)
      assert.ok(scene.gh.commentsReads >= 1)
    } finally { scene.cleanup() }
  }
  {
    const scene = makeScene()
    try {
      for (let i = 0; i < 120; i++) scene.gh.addComment(REF.key, { author: 'bob', body: '历史讨论 ' + i })
      scene.gh.writeModes.push('throw-before-add')
      const first = await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(first.status, 'unverified')
      assert.equal(first.gap.code, 'write-failed-confirmed-absent')
      assert.equal(scene.gh.writes, 1)
      scene.gh.truncateComments = true
      const second = await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
      assert.notEqual(second.status, 'verified')
      assert.equal(second.wrote, false)
      assert.equal(scene.gh.writes, 1, '列表截断不得当成缺席后补写')
    } finally { scene.cleanup() }
  }
})

test('读后写前复核：预检后发生人工停止或权限撤销，不再写入评论', async () => {
  {
    const scene = makeScene()
    try {
      scene.gh.onIssueRead = count => {
        if (count === 1) scene.executions.get(REF.key).manualGate = { active: true, reason: 'stopped', updatedAt: '2026-12-25T00:10:00Z' }
      }
      await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent('exec-1')), error => error.code === 'WORK_RECORD_MANUALLY_STOPPED')
      assert.equal(scene.gh.writes, 0)
      assert.equal(scene.gh.issues.get(REF.key).comments.length, 2)
    } finally { scene.cleanup() }
  }
  {
    const scene = makeScene()
    try {
      scene.gh.onRepoRead = count => {
        if (count === 1) scene.gh.setRepo('acme/example', { permissions: { pull: false, push: false, admin: false } })
      }
      const denied = await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(denied.status, 'needs-decision')
      assert.equal(denied.gap.code, 'REPO_PERMISSION_DENIED')
      assert.equal(denied.wrote, false)
      assert.equal(scene.gh.writes, 0)
      assert.equal(scene.gh.issues.get(REF.key).comments.length, 2)
    } finally { scene.cleanup() }
  }
})

test('未知写入在最后一次写前快照才出现：不得覆盖原基线或第二次 POST，同账号正文仍待核实', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.writeModes.push('throw-before-add')
    const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(first.status, 'unverified')
    assert.equal(first.gap.code, 'write-failed-confirmed-absent')
    assert.equal(gh.writes, 1)
    const when = gh.issueReads + 2
    let copied = null
    gh.onIssueRead = (count, key) => {
      if (count === when) copied = gh.addComment(key, { author: gh.viewer, body: first.record.markdown })
    }
    const next = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(next.status, 'unverified')
    assert.equal(next.verified, false)
    assert.equal(next.wrote, false)
    assert.equal(next.gap.code, 'candidate-unconfirmed')
    assert.equal(gh.writes, 1, '最后写前读回发现候选后绝不能发生第二次 POST')
    assert.equal(gh.issues.get(REF.key).comments.filter(comment => comment.body === first.record.markdown).length, 1)
    assert.equal(next.record.candidate.url, copied.url)
    assert.equal(next.record.pendingWrite, true)
    const readback = await read(deps)
    const candidate = readback.comments.find(comment => comment.url === copied.url)
    assert.equal(candidate.source, 'unconfirmed', '同账号复制正文没有可信回执，不能按内容认定为自动记录')
    assert.equal(candidate.sameAccount, true)
    assert.equal(candidate.receiptVerified, false)
    assert.equal(candidate.needsVerification, true)
    assert.equal(readback.records[0].status, 'unverified')
    assert.ok(readback.gaps.some(gap => gap.code === 'candidate-unconfirmed'))
    // Even if the observed candidate later disappears, a stored unknown-write candidate stays pending until verified.
    gh.issues.get(REF.key).comments = gh.issues.get(REF.key).comments.filter(comment => comment.url !== copied.url)
    const again = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(again.status, 'unverified')
    assert.equal(again.gap.code, 'candidate-unconfirmed')
    assert.equal(gh.writes, 1, '已观察到的同账号候选不得因暂时不可见而自动重写')
  } finally { scene.cleanup() }
})

test('未知写入遇权限缺口或网络故障后仍保留待核实，恢复后先核对候选且不重复写', async () => {
  {
    const scene = makeScene()
    try {
      const { gh, deps } = scene
      gh.writeModes.push('throw-before-add')
      const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(first.status, 'unverified')
      gh.setRepo('acme/example', { permissions: { pull: false, push: false, admin: false } })
      const blocked = await submit(deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(blocked.status, 'needs-decision')
      assert.equal(blocked.gap.code, 'REPO_PERMISSION_DENIED')
      assert.equal(blocked.record.pendingWrite, true, '权限缺口不能抹掉未知写入事实')
      assert.equal(gh.writes, 1)
      gh.setRepo('acme/example', { permissions: { pull: true, push: true, admin: false } })
      const copy = gh.addComment(REF.key, { author: gh.viewer, body: first.record.markdown })
      const retry = await submit(deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(retry.status, 'unverified')
      assert.equal(retry.gap.code, 'candidate-unconfirmed')
      assert.equal(retry.record.candidate.url, copy.url)
      assert.equal(gh.writes, 1, '权限恢复后也要先核对未知写入候选')
      assert.equal(gh.issues.get(REF.key).comments.filter(comment => comment.body === first.record.markdown).length, 1)
    } finally { scene.cleanup() }
  }
  {
    const scene = makeScene()
    try {
      const { gh, deps } = scene
      gh.writeModes.push('throw-before-add')
      const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(first.status, 'unverified')
      gh.fail.issueApi = 1
      const unavailable = await submit(deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(unavailable.status, 'unverified')
      assert.equal(unavailable.gap.code, 'github-unavailable')
      assert.equal(unavailable.record.pendingWrite, true, '网络故障不能把未知写入改成可直接补写的 deferred')
      assert.equal(gh.writes, 1)
      const copy = gh.addComment(REF.key, { author: gh.viewer, body: first.record.markdown })
      const retry = await submit(deps, inputFor(REF), scene.agent('exec-1'))
      assert.equal(retry.status, 'unverified')
      assert.equal(retry.gap.code, 'candidate-unconfirmed')
      assert.equal(retry.record.candidate.url, copy.url)
      assert.equal(gh.writes, 1, '网络恢复后也要先核对未知写入候选')
    } finally { scene.cleanup() }
  }
})

test('断网期间独立工单各自暂存待写，恢复后先核对远端再按原记录各补写一次', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.fail.viewer = 50
    const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    const second = await submit(deps, inputFor(REF2), scene.agent('exec-2'))
    assert.equal(first.status, 'deferred')
    assert.equal(second.status, 'deferred', '独立工单不得因另一单断网待写而被锁死')
    assert.equal(first.verified, false)
    assert.equal(second.verified, false)
    assert.equal(gh.writes, 0)
    assert.equal(gh.issues.get(REF.key).comments.length, 2)
    assert.equal(gh.issues.get(REF2.key).comments.length, 0)
    assert.equal(scene.workStore.list().length, 2)

    gh.fail.viewer = 0
    const recovered = await recoverWorkRecords({ ...deps, agent: scene.agent('main-1') })
    assert.equal(recovered.summary.total, 2)
    assert.equal(recovered.summary.verified, 2)
    assert.equal(recovered.summary.wrote, 2)
    assert.equal(recovered.summary.unverified, 0)
    assert.equal(recovered.results.length, 2)
    assert.ok(recovered.results.every(item => item.verified === true && item.wrote === true))
    assert.deepEqual(recovered.pending, [])
    assert.equal(gh.writes, 2)
    assert.equal(gh.issues.get(REF.key).comments.length, 3)
    assert.equal(gh.issues.get(REF2.key).comments.length, 1)
    assert.equal(gh.issues.get(REF.key).comments[0].body, '人工备注：同账号手写。', '恢复补写不得改动或误删远端已有评论')
    assert.equal(gh.commentBody(REF.key, gh.issues.get(REF.key).comments.at(-1).id), first.record.markdown)
    assert.equal(gh.commentBody(REF2.key, gh.issues.get(REF2.key).comments.at(-1).id), second.record.markdown)

    const again = await recoverWorkRecords({ ...deps, agent: scene.agent('main-1') })
    assert.equal(again.summary.total, 0)
    assert.equal(gh.writes, 2, '已核实记录恢复时不得重放写入')
  } finally { scene.cleanup() }
})

test('恢复时比对远端：丢了回执与从未写入各出现一次，未核实不报成功', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    const lostInput = inputFor(REF, { title: '已写但丢回执', summary: '远端已有候选评论，缺少可信回执。', tradeoffs: ['未核实前不报成功。'] })
    const unsentInput = inputFor(REF2, { title: '从未写入', summary: '断网时完全未发送，恢复后只补写一次。', tradeoffs: ['先暂存再补写。'] })
    gh.fail.viewer = 2
    assert.equal((await submit(deps, lostInput, scene.agent('exec-1'))).status, 'deferred')
    assert.equal((await submit(deps, unsentInput, scene.agent('exec-2'))).status, 'deferred')
    assert.equal(gh.writes, 0)

    gh.writeModes.push('no-url-after-add')
    const recovered = await recoverWorkRecords({ ...deps, agent: scene.agent('main-1') })
    const lost = recovered.results.find(item => item.record.issueKey === REF.key)
    const unsent = recovered.results.find(item => item.record.issueKey === REF2.key)
    assert.equal(lost.status, 'unverified')
    assert.equal(lost.verified, false)
    assert.equal(lost.gap.code, 'candidate-unconfirmed')
    assert.equal(lost.record.receipt, null)
    assert.equal(lost.record.candidate.authorLogin, 'alice')
    assert.equal(unsent.status, 'verified')
    assert.equal(unsent.verified, true)
    assert.equal(unsent.wrote, true)
    assert.equal(gh.writes, 2)
    assert.equal(gh.issues.get(REF.key).comments.filter(comment => comment.body === lost.record.markdown).length, 1)
    assert.equal(gh.issues.get(REF2.key).comments.filter(comment => comment.body === unsent.record.markdown).length, 1)

    const again = await recoverWorkRecords({ ...deps, agent: scene.agent('main-1') })
    assert.equal(again.results.length, 1)
    assert.equal(again.results[0].status, 'unverified')
    assert.equal(again.results[0].verified, false)
    assert.equal(again.results[0].gap.code, 'candidate-unconfirmed')
    assert.equal(again.results[0].record.candidate.url, lost.record.candidate.url)
    assert.equal(gh.writes, 2, '候选未核实前绝不补写第二条，已核实记录也不重放')
    assert.equal(gh.issues.get(REF.key).comments.filter(comment => comment.body === lost.record.markdown).length, 1)
    assert.equal(gh.issues.get(REF2.key).comments.length, 1)
    const readback = await read(deps)
    const candidate = readback.comments.find(comment => comment.url === lost.record.candidate.url)
    assert.equal(candidate.source, 'unconfirmed')
    assert.equal(candidate.sameAccount, true)
    assert.equal(candidate.receiptVerified, false)
    assert.equal(candidate.needsVerification, true)
  } finally { scene.cleanup() }
})

test('明确禁止、永久无权或长期不可用集中转用户待决，保留缺口和完成事实，其他独立工作继续', async () => {
  {
    const scene = makeScene()
    try {
      const { gh, deps } = scene
      const policy = { prohibitions: [{ scope: 'issue', target: 'acme/example#1', action: 'work-comment', reason: '人工明确禁止本单评论。' }] }
      const blockedInput = inputFor(REF, { title: '明确禁止的成果', summary: '已完成分析但明确禁止写回。', tradeoffs: ['保留成果事实，不写评论。'] })
      const blocked = await executeRecordWork({ ...deps, policy, agent: scene.agent('exec-1'), ...blockedInput })
      assert.equal(blocked.status, 'prohibited')
      const otherInput = inputFor(REF2, { title: '独立正常成果', summary: '明确禁止不影响同空间其他工单。', tradeoffs: ['独立完成并写回。'] })
      const other = await executeRecordWork({ ...deps, policy, agent: scene.agent('exec-2'), ...otherInput })
      assert.equal(other.status, 'verified')
      assert.equal(gh.writes, 1)

      const recovery = await recoverWorkRecords({ ...deps, policy, agent: scene.agent('main-1') })
      assert.deepEqual(recovery.results, [], '已转待决的明确禁止记录不自动重试或调用 GitHub')
      assert.equal(recovery.pending.length, 1)
      const pending = recovery.pending[0]
      assert.equal(pending.issueKey, REF.key)
      assert.equal(pending.recordKey, blocked.workKey)
      assert.equal(pending.status, 'prohibited')
      assert.equal(pending.gap.code, 'explicit-prohibition')
      assert.equal(pending.title, blockedInput.title)
      assert.equal(pending.completed.summary, blockedInput.summary)
      assert.deepEqual(pending.completed.tradeoffs, blockedInput.tradeoffs)
      assert.deepEqual(pending.completed.verification, blockedInput.verification)
      assert.equal(recovery.summary.pending, 1)
      assert.equal(gh.writes, 1, '集中待决不改变其他工单已核实结果，也不重放写入')
      assert.equal(scene.workStore.list({ issueKey: REF2.key })[0].status, 'verified')
    } finally { scene.cleanup() }
  }
  {
    const scene = makeScene()
    try {
      const { gh, deps } = scene
      gh.setRepo('acme/example', { permissions: { pull: false, push: false, admin: false } })
      const deniedInput = inputFor(REF, { title: '永久无权的成果', summary: '仓库只读，不能写回评论。', tradeoffs: ['记录已完成事实并转用户处理权限。'] })
      const denied = await submit(deps, deniedInput, scene.agent('exec-1'))
      assert.equal(denied.status, 'needs-decision')
      assert.equal(denied.gap.code, 'REPO_PERMISSION_DENIED')
      const callsAfterSubmit = gh.calls.length
      const recovery = await recoverWorkRecords({ ...deps, agent: scene.agent('main-1') })
      assert.deepEqual(recovery.results, [])
      assert.equal(recovery.pending.length, 1)
      assert.equal(recovery.pending[0].gap.code, 'REPO_PERMISSION_DENIED')
      assert.equal(recovery.pending[0].title, deniedInput.title)
      assert.equal(recovery.pending[0].completed.summary, deniedInput.summary)
      assert.equal(gh.calls.length, callsAfterSubmit, '权限待决不自动轮询重写')
      assert.equal(gh.writes, 0)
      const rendered = renderWorkRecordResult(recovery)
      assert.match(rendered, /用户待决/)
      assert.match(rendered, /永久无权的成果/)
      assert.match(rendered, /仓库只读，不能写回评论/)
    } finally { scene.cleanup() }
  }
  {
    const scene = makeScene()
    try {
      const { gh, deps } = scene
      const input = inputFor(REF, { title: '长期不可用期间的成果', summary: 'GitHub 持续不可用，先保留完整成果并转待决。', tradeoffs: ['持续失败后不无限自动重试。'] })
      gh.fail.viewer = 100
      const first = await submit(deps, input, scene.agent('exec-1'))
      assert.equal(first.status, 'deferred')
      assert.equal(first.gap.code, 'github-unavailable')
      await new Promise(resolve => setTimeout(resolve, 35))
      const escalated = await recoverWorkRecords({ ...deps, workRecordUnavailableAfterMs: 10, agent: scene.agent('main-1') })
      assert.equal(escalated.results.length, 1)
      assert.equal(escalated.results[0].status, 'needs-decision')
      assert.equal(escalated.results[0].verified, false)
      assert.equal(escalated.results[0].gap.code, 'github-unavailable-long')
      assert.equal(escalated.pending.length, 1)
      assert.equal(escalated.pending[0].title, input.title)
      assert.equal(escalated.pending[0].completed.summary, input.summary)
      assert.deepEqual(escalated.pending[0].completed.tradeoffs, input.tradeoffs)
      assert.equal(gh.writes, 0)

      gh.fail.viewer = 0
      const callsAfterEscalation = gh.calls.length
      const waiting = await recoverWorkRecords({ ...deps, workRecordUnavailableAfterMs: 10, agent: scene.agent('main-1') })
      assert.deepEqual(waiting.results, [], '转用户待决后不自动探测或补写')
      assert.equal(waiting.pending.length, 1)
      assert.equal(waiting.pending[0].gap.code, 'github-unavailable-long')
      assert.equal(gh.calls.length, callsAfterEscalation)
      assert.equal(gh.writes, 0)

      const retried = await submit(deps, input, scene.agent('exec-1'))
      assert.equal(retried.status, 'verified')
      assert.equal(retried.wrote, true)
      assert.equal(gh.writes, 1, '用户重新提交后才补写一次')
      assert.equal(gh.issues.get(REF.key).comments.filter(comment => comment.body === retried.record.markdown).length, 1)
    } finally { scene.cleanup() }
  }
})

test('Host 自动恢复逐项隔离：人工停止或撤权项不阻塞其他已授权单，无待写和新禁止均零外部请求', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.fail.viewer = 2
    const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    const second = await submit(deps, inputFor(REF2), scene.agent('exec-2'))
    assert.equal(first.status, 'deferred')
    assert.equal(second.status, 'deferred')
    scene.executions.get(REF.key).manualGate = { active: true, reason: '人工停止' }
    const auto = await recoverWorkRecordsAutomatically(deps)
    assert.equal(auto.results.length, 1)
    assert.equal(auto.results[0].record.issueKey, REF2.key)
    assert.equal(auto.results[0].status, 'verified')
    assert.equal(auto.results[0].wrote, true)
    assert.equal(auto.results[0].record.verifiedBySession, null)
    assert.equal(auto.results[0].record.attempts[0].actor, 'host-auto')
    assert.deepEqual(auto.skipped.map(item => [item.issueKey, item.code]), [[REF.key, 'WORK_RECORD_MANUALLY_STOPPED']])
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.length, 2)
    assert.equal(gh.issues.get(REF2.key).comments.length, 1)
    const callsAfterAuthorized = gh.calls.length
    const again = await recoverWorkRecordsAutomatically(deps)
    assert.equal(again.results.length, 0)
    assert.equal(again.skipped[0].code, 'WORK_RECORD_MANUALLY_STOPPED')
    assert.equal(gh.calls.length, callsAfterAuthorized, '受阻项不发外部请求，已核实项也不重放')
    assert.equal(gh.writes, 1)
  } finally { scene.cleanup() }
  {
    const empty = makeScene()
    try {
      const idle = await recoverWorkRecordsAutomatically(empty.deps)
      assert.deepEqual(idle.results, [])
      assert.equal(empty.gh.calls.length, 0, '没有待写记录时自动路径零外部请求')
    } finally { empty.cleanup() }
  }
  {
    const prohibitedScene = makeScene()
    try {
      prohibitedScene.gh.fail.viewer = 1
      const deferred = await submit(prohibitedScene.deps, inputFor(REF), prohibitedScene.agent('exec-1'))
      assert.equal(deferred.status, 'deferred')
      const callsBefore = prohibitedScene.gh.calls.length
      const policy = { prohibitions: [{ scope: 'issue', target: 'acme/example#1', action: 'work-comment', reason: '后来增加的明确禁止。' }] }
      const blocked = await recoverWorkRecordsAutomatically({ ...prohibitedScene.deps, policy })
      assert.equal(prohibitedScene.gh.calls.length, callsBefore, '新禁止在自动恢复读取 GitHub 前生效')
      assert.equal(prohibitedScene.gh.writes, 0)
      assert.equal(blocked.pending.length, 1)
      assert.equal(blocked.pending[0].gap.code, 'explicit-prohibition')
      assert.equal(prohibitedScene.workStore.get(REF.key, deferred.workKey).status, 'prohibited')
    } finally { prohibitedScene.cleanup() }
  }
})


test('手动恢复逐项隔离：撤权项抛错后仍继续恢复其他已授权工单', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.fail.viewer = 2
    const first = await submit(deps, inputFor(REF), scene.agent('exec-1'))
    const second = await submit(deps, inputFor(REF2), scene.agent('exec-2'))
    assert.equal(first.status, 'deferred')
    assert.equal(second.status, 'deferred')
    scene.intakes[0].hold = { active: true, code: 'scope-revoked', reason: '人工撤权' }
    const recovered = await recoverWorkRecords({ ...deps, agent: scene.agent('main-1') })
    assert.equal(recovered.results.length, 1)
    assert.equal(recovered.results[0].record.issueKey, REF2.key)
    assert.equal(recovered.results[0].status, 'verified')
    assert.deepEqual(recovered.skipped.map(item => [item.issueKey, item.code]), [[REF.key, 'WORK_RECORD_AUTHORIZATION_REVOKED']])
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.length, 2)
    assert.equal(gh.issues.get(REF2.key).comments.length, 1)
  } finally { scene.cleanup() }
})

test('断网暂存后正常 settled/released：Host 验证原记录来源续传一次，旧执行者不能直接写', async () => {
  const scene = makeScene()
  try {
    const { gh, deps } = scene
    gh.fail.viewer = 1
    const input = inputFor(REF, { title: '停稳后补写', summary: '断网暂存后正常停稳，原记录仍应自动续传。', tradeoffs: ['验证持久来源后再写。'] })
    const first = await submit(deps, input, scene.agent('exec-1'))
    assert.equal(first.status, 'deferred')
    const origin = scene.workStore.get(REF.key, first.workKey).origin
    assert.equal(origin.kind, 'executor')
    assert.equal(origin.sessionId, 'exec-1')
    assert.equal(origin.executionId, 'exec-1')
    assert.equal(origin.issueKey, REF.key)
    assert.equal(origin.worktreePath, scene.worktreePath)

    const execution = scene.executions.get(REF.key)
    execution.status = 'settled'
    Object.assign(execution.seats.at(-1), { status: 'released', releaseCount: 1, releasedAt: '2026-12-25T09:00:00Z', releaseReason: 'normal-settle' })

    await assert.rejects(submit(deps, input, scene.agent('exec-1')), error => error.code === 'WORK_RECORD_EXECUTION_INACTIVE', '旧执行者不能在停稳后直接写回')
    assert.equal(gh.writes, 0)
    assert.equal(scene.workStore.get(REF.key, first.workKey).status, 'deferred')

    gh.fail.viewer = 0
    const auto = await recoverWorkRecordsAutomatically(deps)
    assert.equal(auto.results.length, 1)
    assert.equal(auto.results[0].status, 'verified')
    assert.equal(auto.results[0].wrote, true)
    assert.equal(auto.results[0].record.attempts[0].actor, 'host-auto')
    assert.equal(auto.results[0].record.attempts[0].sessionId, null)
    assert.equal(auto.results[0].record.verifiedBySession, null)
    assert.equal(gh.writes, 1)
    assert.equal(gh.issues.get(REF.key).comments.filter(comment => comment.body === first.record.markdown).length, 1)

    const again = await recoverWorkRecordsAutomatically(deps)
    assert.equal(again.results.length, 0)
    assert.equal(gh.writes, 1, '已核实记录重启或再次触发不重放')
  } finally { scene.cleanup() }
})

test('停稳后续传逐项核对来源、转交、路由与账号；不能再授权则持久待决而非永久静默', async () => {
  const setup = async mutate => {
    const scene = makeScene()
    scene.gh.fail.viewer = 1
    const result = await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(result.status, 'deferred')
    const execution = scene.executions.get(REF.key)
    execution.status = 'settled'
    Object.assign(execution.seats.at(-1), { status: 'released', releaseCount: 1, releasedAt: '2026-12-25T09:00:00Z', releaseReason: 'normal-settle' })
    scene.gh.fail.viewer = 0
    mutate?.(scene, result, execution)
    return { scene, result }
  }
  {
    const { scene, result } = await setup((s, r) => {
      const record = s.workStore.get(REF.key, r.workKey)
      delete record.origin
      s.workStore.save(record)
    })
    try {
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(scene.gh.writes, 0, '缺少原始授权来源的停稳记录不得补写')
      assert.equal(auto.skipped[0].code, 'WORK_RECORD_CONTINUATION_UNAUTHORIZED')
      assert.equal(auto.pending.length, 1)
      assert.equal(auto.pending[0].gap.code, 'recovery-authorization-gap')
      assert.equal(auto.pending[0].gap.reasonCode, 'WORK_RECORD_CONTINUATION_UNAUTHORIZED')
      assert.equal(auto.pending[0].title, TITLE)
      assert.equal(scene.workStore.get(REF.key, result.workKey).status, 'needs-decision')
      const calls = scene.gh.calls.length
      const again = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(again.results.length, 0)
      assert.equal(again.skipped.length, 0)
      assert.equal(again.pending.length, 1, '待决缺口持续可见且不再轮询')
      assert.equal(scene.gh.calls.length, calls)
    } finally { scene.cleanup() }
  }
  {
    const { scene, result } = await setup((s, _r, execution) => {
      execution.sessionId = 'exec-new'
      execution.sessions.push({ sessionId: 'exec-new', replaces: 'exec-1', reason: 'transferred' })
    })
    try {
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(scene.gh.writes, 0, '转交后的旧记录不能借自动续传绕过当前执行者')
      assert.equal(auto.skipped[0].code, 'WORK_RECORD_CONTINUATION_UNAUTHORIZED')
      assert.equal(auto.pending[0].gap.code, 'recovery-authorization-gap')
      assert.equal(auto.pending[0].gap.reasonCode, 'WORK_RECORD_CONTINUATION_UNAUTHORIZED')
      assert.equal(scene.workStore.get(REF.key, result.workKey).status, 'needs-decision')
      await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent('exec-1')), error => error.code === 'WORK_RECORD_ACCESS_DENIED')
      assert.equal(scene.gh.writes, 0)
    } finally { scene.cleanup() }
  }
  {
    const { scene } = await setup(s => fs.rmSync(s.worktreePath, { recursive: true, force: true }))
    try {
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(scene.gh.writes, 0, '登记路由不存在时不得补写')
      assert.equal(auto.skipped[0].code, 'WORK_RECORD_ROUTE_MISMATCH')
      assert.equal(auto.pending[0].gap.reasonCode, 'WORK_RECORD_ROUTE_MISMATCH')
      assert.equal(auto.pending[0].gap.code, 'recovery-authorization-gap')
    } finally { scene.cleanup() }
  }
  {
    const { scene } = await setup(s => { s.gh.viewer = 'bob' })
    try {
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(scene.gh.writes, 0, '当前 GitHub 账号与绑定账号不符时不得补写')
      assert.equal(auto.skipped[0].code, 'WORK_RECORD_ACCOUNT_MISMATCH')
      assert.equal(auto.pending[0].gap.reasonCode, 'WORK_RECORD_ACCOUNT_MISMATCH')
      assert.equal(auto.pending[0].gap.code, 'recovery-authorization-gap')
    } finally { scene.cleanup() }
  }
  {
    const { scene } = await setup((s, _r, execution) => { execution.manualGate = { active: true, reason: '人工停止' } })
    try {
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(scene.gh.writes, 0)
      assert.equal(auto.skipped[0].code, 'WORK_RECORD_MANUALLY_STOPPED')
      assert.equal(scene.workStore.list()[0].status, 'deferred', '人工停止保留原暂存状态，解除后仍可续传')
    } finally { scene.cleanup() }
  }
  {
    const { scene } = await setup(s => { s.intakes[0].hold = { active: true, code: 'scope-revoked', reason: '撤权' } })
    try {
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(scene.gh.writes, 0)
      assert.equal(auto.skipped[0].code, 'WORK_RECORD_AUTHORIZATION_REVOKED')
      assert.equal(scene.workStore.list()[0].status, 'deferred')
    } finally { scene.cleanup() }
  }
})

test('自动恢复拒绝取消范围、无效接管与根计划排除：转可见待决且不阻塞独立工单', async () => {
  const cases = [
    ['范围取消', s => { s.intakes[0].scope = { state: 'cancelled', cancelledAt: '2026-12-25T09:00:00Z', reason: '用户取消当前迭代范围' } }, 'WORK_RECORD_SCOPE_CANCELLED'],
    ['接管失效', s => { s.intakes[0].takeover = { state: 'cancelled', takenOverAt: '2026-12-25T00:00:00Z' } }, 'WORK_RECORD_TAKEOVER_INVALID'],
    ['根计划排除', s => {
      s.intakes[0].parentKey = REF.repoKey + '#99'
      s.intakes.push({ spaceId: 'space-1', repoKey: REF.repoKey, number: 99, issueKey: REF.repoKey + '#99', mainSessionId: 'main-1', startIntent: { requested: true }, scope: { state: 'active' }, plan: { items: [{ key: REF.key, included: false, cancelled: false }] } })
    }, 'WORK_RECORD_SCOPE_EXCLUDED'],
  ]
  for (const [name, mutate, code] of cases) {
    const scene = makeScene()
    try {
      scene.gh.fail.viewer = 2
      const blocked = await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
      const independent = await submit(scene.deps, inputFor(REF2), scene.agent('exec-2'))
      assert.equal(blocked.status, 'deferred', name)
      assert.equal(independent.status, 'deferred', name)
      mutate(scene)
      scene.gh.fail.viewer = 0
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.deepEqual(auto.skipped.map(item => [item.issueKey, item.code]), [[REF.key, code]], name)
      assert.equal(auto.results.length, 1, name)
      assert.equal(auto.results[0].record.issueKey, REF2.key, name)
      assert.equal(auto.results[0].status, 'verified', name)
      assert.equal(scene.gh.writes, 1, name + '：不得补写被取消/排除/失效接管的工单')
      assert.equal(scene.gh.issues.get(REF.key).comments.length, 2, name)
      assert.equal(scene.gh.issues.get(REF2.key).comments.length, 1, name)
      const pendingRecord = scene.workStore.get(REF.key, blocked.workKey)
      assert.equal(pendingRecord.status, 'needs-decision', name)
      assert.equal(pendingRecord.gap.code, 'recovery-authorization-gap', name)
      assert.equal(pendingRecord.gap.reasonCode, code, name)
      assert.equal(auto.pending.length, 1, name)
      assert.equal(auto.pending[0].issueKey, REF.key, name)
      assert.equal(auto.pending[0].gap.reasonCode, code, name)
      assert.equal(auto.pending[0].completed.summary, blocked.record.summary, name)
      const callsAfterAuthorized = scene.gh.calls.length
      const again = await recoverWorkRecordsAutomatically(scene.deps)
      assert.deepEqual(again.results, [], name)
      assert.deepEqual(again.skipped, [], name)
      assert.equal(again.pending.length, 1, name + '：待决缺口持续可见')
      assert.equal(scene.gh.calls.length, callsAfterAuthorized, name + '：待决不再轮询 GitHub')
    } finally { scene.cleanup() }
  }
})

test('正常停稳之外的终态 failed/released/aborted 绝不自动补写，转待决且独立工单继续', async () => {
  for (const status of ['failed', 'released', 'aborted']) {
    const scene = makeScene()
    try {
      scene.gh.fail.viewer = 2
      const blocked = await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
      const independent = await submit(scene.deps, inputFor(REF2), scene.agent('exec-2'))
      assert.equal(blocked.status, 'deferred', status)
      assert.equal(independent.status, 'deferred', status)
      const execution = scene.executions.get(REF.key)
      execution.status = status
      Object.assign(execution.seats.at(-1), { status: 'released', releaseCount: 1, releasedAt: '2026-12-25T09:00:00Z', releaseReason: 'abnormal-terminal' })
      scene.gh.fail.viewer = 0
      const auto = await recoverWorkRecordsAutomatically(scene.deps)
      assert.deepEqual(auto.skipped.map(item => [item.issueKey, item.code]), [[REF.key, 'WORK_RECORD_EXECUTION_NOT_SETTLED']], status)
      assert.equal(auto.results.length, 1, status)
      assert.equal(auto.results[0].record.issueKey, REF2.key, status)
      assert.equal(auto.results[0].status, 'verified', status)
      assert.equal(scene.gh.writes, 1, status + '：非正常终态不得自动补写')
      assert.equal(scene.gh.issues.get(REF.key).comments.length, 2, status)
      const pendingRecord = scene.workStore.get(REF.key, blocked.workKey)
      assert.equal(pendingRecord.status, 'needs-decision', status)
      assert.equal(pendingRecord.gap.code, 'recovery-authorization-gap', status)
      assert.equal(pendingRecord.gap.reasonCode, 'WORK_RECORD_EXECUTION_NOT_SETTLED', status)
      assert.equal(auto.pending[0].issueKey, REF.key, status)
      assert.equal(auto.pending[0].completed.summary, blocked.record.summary, status)
      const callsAfterAuthorized = scene.gh.calls.length
      const again = await recoverWorkRecordsAutomatically(scene.deps)
      assert.equal(scene.gh.calls.length, callsAfterAuthorized, status + '：待决后不再外部请求')
      assert.equal(again.pending.length, 1, status)
      assert.equal(scene.gh.writes, 1, status)
    } finally { scene.cleanup() }
  }
})
