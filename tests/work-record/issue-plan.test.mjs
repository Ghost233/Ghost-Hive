import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PLAN_STATES,
  prepareIssuePlan,
  parseIssuePlan,
  isUnmarkedPlanComment,
  parsePlanMarker,
  locatePlanComment,
  computeParentStatus,
  computeReadySteps,
  preparePlanWorkRecord,
  readIssuePlan,
  syncIssuePlan,
  parseWorkMarker,
} from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'

const REF = {
  host: 'github.com',
  owner: 'acme',
  repo: 'example',
  number: 250,
  repoKey: 'github.com/acme/example',
  key: 'github.com/acme/example#250',
  url: 'https://github.com/acme/example/issues/250',
}

function makeFakeGh({ initialComments = [], body = '原始需求正文：验收标准不变。', failPostReceipt = false, dropPostOnce = false } = {}) {
  let nextId = 100
  let postCount = 0
  let patchCount = 0
  let bodyEditCount = 0
  let droppedOnce = false
  const comments = initialComments.map(c => ({ ...c }))
  const calls = []

  const exec = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args] })
    if (cmd === 'git') return { stdout: '', stderr: '' }
    const joined = args.join(' ')
    if (args[0] === 'api' && args.includes('user')) {
      return { stdout: 'alice\n', stderr: '' }
    }
    if (args[0] === 'api' && args.includes('GET') && args[args.length - 1] === 'repos/acme/example/issues/250') {
      return {
        stdout: JSON.stringify({
          number: 250,
          html_url: REF.url,
          state: 'open',
          title: 'Hive #249 · T01',
          body,
          locked: false,
          comments: comments.length,
        }),
        stderr: '',
      }
    }
    if (args[0] === 'api' && args.includes('GET') && args[args.length - 1].includes('/comments')) {
      return { stdout: JSON.stringify([comments]), stderr: '' }
    }
    if (args[0] === 'issue' && args[1] === 'edit') {
      bodyEditCount += 1
      throw new Error('UNEXPECTED_ISSUE_BODY_EDIT: ' + joined)
    }
    if (args[0] === 'api' && args.includes('PATCH') && args.some(a => /\/issues\/250$/.test(a))) {
      bodyEditCount += 1
      throw new Error('UNEXPECTED_ISSUE_BODY_PATCH: ' + joined)
    }
    if (args[0] === 'issue' && args[1] === 'comment') {
      const fs = await import('node:fs')
      const idx = args.indexOf('--body-file')
      const md = idx >= 0 ? fs.readFileSync(args[idx + 1], 'utf8') : ''
      postCount += 1
      const id = nextId++
      const comment = {
        id,
        html_url: REF.url + '#issuecomment-' + id,
        user: { login: 'alice' },
        body: md,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }
      comments.push(comment)
      if (dropPostOnce && !droppedOnce) {
        droppedOnce = true
        const err = new Error('network reset after write')
        err.code = 1
        throw err
      }
      if (failPostReceipt) {
        return { stdout: 'ok\n', stderr: '' }
      }
      return { stdout: comment.html_url + '\n', stderr: '' }
    }
    if (args[0] === 'api' && args.includes('PATCH')) {
      const fs = await import('node:fs')
      const pathArg = args.find(a => /\/issues\/comments\/\d+$/.test(a))
      const commentId = Number(pathArg.split('/').pop())
      const inputIdx = args.indexOf('--input')
      const payload = JSON.parse(fs.readFileSync(args[inputIdx + 1], 'utf8'))
      const target = comments.find(c => c.id === commentId)
      if (!target) {
        const err = new Error('comment not found: ' + commentId)
        err.code = 1
        throw err
      }
      patchCount += 1
      target.body = payload.body
      target.updated_at = new Date().toISOString()
      return { stdout: JSON.stringify(target), stderr: '' }
    }
    throw new Error('Unhandled fake gh call: ' + cmd + ' ' + joined)
  }

  return {
    exec,
    comments,
    calls,
    get postCount() { return postCount },
    get patchCount() { return patchCount },
    get bodyEditCount() { return bodyEditCount },
  }
}

test('支持树形七态、只勾完成项、保留取消原因与拆分链接，并校验父项汇总', () => {
  assert.deepEqual(Object.keys(PLAN_STATES), [
    'pending',
    'in_progress',
    'blocked',
    'failed',
    'completed',
    'cancelled',
    'split',
  ])

  const plan = prepareIssuePlan(REF, {
    goal: '落地唯一计划评论',
    explicitOrder: ['S2', 'S1'],
    steps: [
      {
        id: 'S1',
        title: '实现计划模块',
        status: 'in_progress',
        dependsOn: ['S2'],
        children: [
          { id: 'S1.1', title: '完成格式校验', status: '完成' },
          { id: 'S1.2', title: '等待接口确认', status: '阻塞', blocker: '等待评审结论' },
          { id: 'S1.3', title: '旧版兼容层', status: '取消', reason: '规格禁止旧版兼容层' },
          { id: 'S1.4', title: '独立适配', status: '已拆分', link: 'acme/example#251' },
          { id: 'S1.5', title: '首次失败测试', status: '失败', reason: '断言未通过' },
          { id: 'S1.6', title: '补充文档', status: '待执行' },
        ],
      },
      { id: 'S2', title: '调研现有模块', status: 'completed' },
    ],
  })

  // Checkbox rule: ONLY [完成] may use - [x]
  const lines = plan.markdown.split('\n')
  const checked = lines.filter(l => /^\s*- \[x\] /.test(l))
  assert.ok(checked.length >= 2, 'should have checked completed items')
  for (const line of checked) {
    assert.match(line, /\[完成\]/, 'checked line must ONLY be completed: ' + line)
  }
  for (const label of ['待执行', '进行中', '阻塞', '失败', '取消', '已拆分']) {
    const matches = lines.filter(l => l.includes('[' + label + ']'))
    assert.ok(matches.length >= 1, 'missing state ' + label)
    for (const line of matches) {
      assert.match(line, /^\s*- \[ \] /, 'non-completed state must stay unchecked: ' + line)
    }
  }
  assert.match(plan.markdown, /规格禁止旧版兼容层/)
  assert.match(plan.markdown, /acme\/example#251/)
  assert.match(plan.markdown, /指定顺序.*S2.*S1/)
  assert.match(plan.markdown, /<!-- ghost-hive-issue-plan v1 issue=github\.com\/acme\/example#250 -->\n$/)

  // Round-trip parse
  const parsed = parseIssuePlan(plan.markdown, REF.key)
  assert.equal(parsed.valid, true)
  assert.equal(parsed.checkboxMismatches.length, 0)
  assert.deepEqual(parsed.explicitOrder, ['S2', 'S1'])
  assert.equal(parsed.steps[0].id, 'S1')
  assert.equal(parsed.steps[0].children.length, 6)
  assert.equal(parsed.steps[0].children.find(c => c.id === 'S1.3').reason, '规格禁止旧版兼容层')
  assert.equal(parsed.steps[0].children.find(c => c.id === 'S1.4').link, 'acme/example#251')

  // Parent completion rejected if effective child is unfinished
  assert.throws(
    () => prepareIssuePlan(REF, {
      steps: [{
        id: 'P1',
        title: '父步骤',
        status: 'completed',
        children: [
          { id: 'P1.1', title: '子步骤', status: 'pending' },
        ],
      }],
    }),
    err => err.code === 'PLAN_INVALID_ROLLUP'
  )

  // Parent rollup ignores cancelled children
  assert.equal(computeParentStatus([
    { status: 'completed' },
    { status: 'cancelled' },
  ]), 'completed')
  assert.equal(computeParentStatus([
    { status: 'cancelled' },
  ]), 'cancelled')
  assert.equal(computeParentStatus([
    { status: 'completed' },
    { status: 'pending' },
  ]), 'in_progress')

  // Cancelled requires reason; split requires public link or owner/repo#N
  assert.throws(
    () => prepareIssuePlan(REF, { steps: [{ id: 'C1', title: '取消项', status: 'cancelled' }] }),
    err => err.code === 'PLAN_REASON_REQUIRED'
  )
  assert.throws(
    () => prepareIssuePlan(REF, { steps: [{ id: 'SP1', title: '拆分项', status: 'split' }] }),
    err => err.code === 'PLAN_LINK_REQUIRED'
  )
  assert.throws(
    () => prepareIssuePlan(REF, { steps: [{ id: 'SP2', title: '本地链接', status: 'split', link: 'file:///tmp/x' }] }),
    err => err.code === 'PLAN_LINK_INVALID'
  )
})

test('真实依赖与指定顺序决定可执行步骤，而非编号大小，且拒绝循环依赖', () => {
  assert.throws(
    () => prepareIssuePlan(REF, {
      steps: [
        { id: 'S1', title: 'A', status: 'pending', dependsOn: ['S2'] },
        { id: 'S2', title: 'B', status: 'pending', dependsOn: ['S1'] },
      ],
    }),
    err => err.code === 'PLAN_DEPENDENCY_CYCLE'
  )

  const plan = prepareIssuePlan(REF, {
    explicitOrder: ['S10', 'S2'],
    steps: [
      { id: 'S1', title: '依赖 S2', status: 'pending', dependsOn: ['S2'] },
      { id: 'S2', title: '无依赖后执行', status: 'pending' },
      { id: 'S10', title: '指定优先', status: 'pending' },
      { id: 'S3', title: '依赖取消项不自动解锁', status: 'pending', dependsOn: ['S4'] },
      { id: 'S4', title: '已取消前置', status: 'cancelled', reason: '放弃旧方案' },
    ],
  })
  const ready = computeReadySteps(plan)
  assert.deepEqual(ready.map(s => s.id), ['S10', 'S2'])
})

test('首次调查不改正文也不写评论；重复接手只更新同一条计划评论；多条歧义先核对', async () => {
  const gh = makeFakeGh()
  const baseOpts = { exec: gh.exec, env: {}, repoPath: '/tmp/fake-repo', reference: 'acme/example#250' }

  // 1) investigate mode: strictly read-only, zero writes, zero issue body edits
  const inv = await syncIssuePlan({ ...baseOpts, mode: 'investigate' })
  assert.equal(inv.status, 'none')
  assert.equal(inv.wrote, false)
  assert.equal(gh.bodyEditCount, 0)
  assert.equal(gh.postCount, 0)
  assert.equal(gh.patchCount, 0)

  // 2) First sync creates ONE plan comment and reads back
  const first = await syncIssuePlan({
    ...baseOpts,
    plan: {
      goal: '建立计划',
      steps: [{ id: 'S1', title: '首步调查', status: 'in_progress' }],
    },
  })
  assert.equal(first.status, 'created')
  assert.equal(first.wrote, true)
  assert.equal(first.verified, true)
  assert.equal(gh.bodyEditCount, 0)
  assert.equal(gh.postCount, 1)
  assert.equal(gh.patchCount, 0)
  const createdUrl = first.comment.url

  // 3) Second takeover updates the SAME comment ID/URL (PATCH, not POST)
  const second = await syncIssuePlan({
    ...baseOpts,
    expectedCommentDigest: first.comment.digest,
    plan: {
      goal: '建立计划',
      steps: [{ id: 'S1', title: '首步调查', status: 'completed' }],
    },
  })
  assert.equal(second.status, 'updated')
  assert.equal(second.wrote, true)
  assert.equal(second.verified, true)
  assert.equal(second.comment.url, createdUrl)
  assert.equal(gh.postCount, 1)
  assert.equal(gh.patchCount, 1)
  assert.equal(gh.bodyEditCount, 0)

  // 4) Stale expectedCommentDigest detects concurrent external edit -> conflict, no overwrite
  gh.comments[0].body = gh.comments[0].body.replace('首步调查', '外部更新后的首步调查')
  const conflict = await syncIssuePlan({
    ...baseOpts,
    expectedCommentDigest: second.comment.digest,
    plan: {
      goal: '建立计划',
      steps: [{ id: 'S1', title: '覆盖尝试', status: 'in_progress' }],
    },
  })
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.wrote, false)
  assert.equal(gh.patchCount, 1)
  assert.match(gh.comments[0].body, /外部更新后的首步调查/)

  // 5) Ambiguous plan comments (2 markers) -> refuse to write, require reconciliation
  const other = prepareIssuePlan(REF, { steps: [{ id: 'X1', title: '另一份计划', status: 'pending' }] })
  gh.comments.push({
    id: 999,
    html_url: REF.url + '#issuecomment-999',
    user: { login: 'alice' },
    body: other.markdown,
  })
  const located = locatePlanComment(gh.comments.map(c => ({ rawId: c.id, url: c.html_url, author: c.user.login, body: c.body })), REF)
  assert.equal(located.status, 'ambiguous')
  assert.equal(located.candidates.length, 2)

  const ambig = await syncIssuePlan({
    ...baseOpts,
    plan: { steps: [{ id: 'S1', title: '不应写入', status: 'pending' }] },
  })
  assert.equal(ambig.status, 'ambiguous')
  assert.equal(ambig.wrote, false)
  assert.equal(gh.postCount, 1)
  assert.equal(gh.patchCount, 1)
  assert.equal(gh.bodyEditCount, 0)
})

test('调整原因、关键成果与阻塞变化脱敏追加且兼容 work-record 标记；普通命令流水拒入档', async () => {
  // Reject command noise
  assert.throws(
    () => preparePlanWorkRecord(REF, {
      category: 'outcome',
      title: '测试命令输出',
      summary: '$ npm test\n$ git status\n% ls -la\nPASS foo\nPASS bar',
    }),
    err => err.code === 'PLAN_RECORD_NOISE_REJECTED'
  )
  assert.throws(
    () => preparePlanWorkRecord(REF, {
      category: 'plan_adjustment',
      title: '调整顺序',
      summary: '只调整了顺序，没写原因',
    }),
    err => err.code === 'PLAN_REASON_REQUIRED'
  )

  // Redact secrets & local-only paths, keep valid public evidence
  const prepared = preparePlanWorkRecord(REF, {
    category: 'blocker_change',
    title: '真机验证暂缓',
    summary: 'token=ghp_123456789012345678901234567890123456 位于 /Users/alice/secret/log.txt 与 file:///Volumes/disk/tmp.log',
    blocker: '测试手机占用中',
    unblockCondition: '当前会话释放设备',
    evidence: [
      { label: 'PR 记录', url: 'https://github.com/acme/example/pull/12?token=abc123' },
    ],
  })
  assert.equal(prepared.redacted, true)
  assert.doesNotMatch(prepared.markdown, /ghp_123456789012345678901234567890123456/)
  assert.doesNotMatch(prepared.markdown, /\/Users\/alice\/secret/)
  assert.doesNotMatch(prepared.markdown, /file:\/\/\/Volumes/)
  assert.doesNotMatch(prepared.markdown, /token=abc123/)
  assert.match(prepared.markdown, /https:\/\/github\.com\/acme\/example\/pull\/12/)
  const marker = parseWorkMarker(prepared.markdown, REF.key)
  assert.equal(marker?.valid, true)

  // End-to-end sync plan + append adjustment record, and retry does not duplicate record
  const gh = makeFakeGh()
  const baseOpts = { exec: gh.exec, env: {}, repoPath: '/tmp/fake-repo', reference: 'acme/example#250' }
  const recordInput = {
    category: 'plan_adjustment',
    title: '先做只读调研再写PATCH',
    reason: '发现现有 github.js 已有读回校验，仅缺少 comment PATCH',
    summary: '复用 readIssueSnapshot 与 postIssueComment，新增 updateIssueComment',
  }
  const first = await syncIssuePlan({
    ...baseOpts,
    plan: { steps: [{ id: 'S1', title: '补充 PATCH', status: 'in_progress' }] },
    record: recordInput,
  })
  assert.equal(first.status, 'created')
  assert.equal(first.record.status, 'created')
  assert.equal(first.record.verified, true)
  assert.equal(gh.postCount, 2) // 1 plan comment + 1 work record comment

  const retry = await syncIssuePlan({
    ...baseOpts,
    plan: { steps: [{ id: 'S1', title: '补充 PATCH', status: 'in_progress' }] },
    record: recordInput,
  })
  assert.equal(retry.status, 'unchanged', 'identical plan must not rewrite')
  assert.equal(retry.wrote, false)
  assert.equal(retry.verified, true)
  assert.equal(retry.record.status, 'reused')
  assert.equal(gh.postCount, 2, 'must not append duplicate work record')
  assert.equal(gh.patchCount, 0, 'identical plan must not PATCH')

  // Reject noise BEFORE writing plan or record
  await assert.rejects(
    () => syncIssuePlan({
      ...baseOpts,
      plan: { steps: [{ id: 'S1', title: '不应生效', status: 'completed' }] },
      record: { category: 'outcome', title: '流水', summary: '$ echo 1\n$ echo 2\n$ echo 3' },
    }),
    err => err.code === 'PLAN_RECORD_NOISE_REJECTED'
  )
  assert.equal(gh.postCount, 2)
  assert.equal(gh.patchCount, 0)

  // readIssuePlan returns parsed plan without writes
  const read = await readIssuePlan(baseOpts)
  assert.equal(read.status, 'unique')
  assert.equal(read.plan.steps[0].id, 'S1')
})

test('创建计划评论写入成功但回执丢失时，通过读回核实而不重复新建', async () => {
  const gh = makeFakeGh({ dropPostOnce: true })
  const res = await syncIssuePlan({
    exec: gh.exec,
    env: {},
    repoPath: '/tmp/fake-repo',
    reference: 'acme/example#250',
    plan: { goal: '回执丢失恢复', steps: [{ id: 'S1', title: '创建计划', status: 'in_progress' }] },
  })
  assert.equal(res.status, 'created')
  assert.equal(res.wrote, true)
  assert.equal(res.verified, true)
  assert.equal(gh.postCount, 1)
  assert.equal(gh.bodyEditCount, 0)
})

test('无标记但明显是人工执行计划的评论先核对；普通讨论与工作记录不误判', () => {
  assert.equal(isUnmarkedPlanComment('### 执行计划\n- [ ] 调查\n- [x] 验证'), true)
  assert.equal(isUnmarkedPlanComment('## Implementation Plan\n1. Read code\n2. Patch'), true)
  assert.equal(isUnmarkedPlanComment('- [ ] `S1` [阻塞] 等待设备\n- [x] `S2` [完成] 已调研'), true)
  assert.equal(isUnmarkedPlanComment('人工备注：同账号手写。'), false)
  assert.equal(isUnmarkedPlanComment('### 阶段成果\n- 完成接口\n<!-- ghost-hive-work-record v1 issue=github.com/acme/example#250 key=wr-0123456789abcdef content=' + '0'.repeat(64) + ' -->'), false)

  const located = locatePlanComment([
    { rawId: 10, url: REF.url + '#issuecomment-10', author: 'bob', body: '### 实施计划\n- [ ] 先核实依赖' },
  ], REF)
  assert.equal(located.status, 'ambiguous')
  assert.equal(located.candidates.length, 1)
  assert.equal(located.candidates[0].reason, 'unmarked-plan-comment')
})

test('同一评论含多个计划标记（重复、跨单、损坏、转义或同行粘连）不得单凭合法尾标采信，读回与同步返回歧义且零写入', async () => {
  const validTail = '<!-- ghost-hive-issue-plan v1 issue=' + REF.key + ' -->'
  const foreignMarker = '<!-- ghost-hive-issue-plan v1 issue=github.com/other/repo#99 -->'
  const escapedMarker = '&lt;!-- ghost-hive-issue-plan v1 issue=' + REF.key + ' --&gt;'
  const malformedMarker = '<!-- ghost-hive-issue-plan broken -->'

  const cases = [
    {
      name: 'double',
      body: ['### 执行计划', '- [ ] `S1` [待执行] 步骤一', validTail, '', '- [x] `S1` [完成] 步骤一', validTail].join('\n'),
    },
    {
      name: 'mixed',
      body: ['### 执行计划', '- [ ] `S1` [待执行] 步骤一', foreignMarker, '', '- [ ] `S1` [进行中] 步骤一', validTail].join('\n'),
    },
    {
      name: 'escaped-plus-tail',
      body: ['### 执行计划', escapedMarker, '- [ ] `S1` [待执行] 步骤一', validTail].join('\n'),
    },
    {
      name: 'malformed-plus-tail',
      body: ['### 执行计划', malformedMarker, '- [ ] `S1` [待执行] 步骤一', validTail].join('\n'),
    },
    {
      name: 'same-line-glued',
      body: ['### 执行计划', '- [ ] `S1` [待执行] 步骤一', foreignMarker + validTail].join('\n'),
    },
  ]

  for (const item of cases) {
    const marker = parsePlanMarker(item.body, REF.key)
    assert.equal(Boolean(marker?.valid), false, item.name + ': parsePlanMarker must reject multiple markers')
    const parsed = parseIssuePlan(item.body, REF.key)
    assert.equal(parsed.valid, false, item.name + ': parseIssuePlan must reject multiple markers')

    const located = locatePlanComment([
      { rawId: 501, url: REF.url + '#issuecomment-501', author: 'alice', body: item.body },
    ], REF)
    assert.equal(located.status, 'ambiguous', item.name + ': locatePlanComment must return ambiguous')
    assert.equal(located.comment, null, item.name + ': ambiguous result must not expose a chosen comment')
    assert.equal(located.candidates.length, 1, item.name + ': must list the ambiguous comment candidate')
    assert.equal(located.candidates[0].url, REF.url + '#issuecomment-501')

    const gh = makeFakeGh({
      initialComments: [{
        id: 501,
        html_url: REF.url + '#issuecomment-501',
        user: { login: 'alice' },
        body: item.body,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }],
    })
    const opts = { exec: gh.exec, env: {}, repoPath: '/tmp/fake-repo', reference: 'acme/example#250' }

    const read = await readIssuePlan(opts)
    assert.equal(read.status, 'ambiguous', item.name + ': readIssuePlan must return ambiguous')
    assert.equal(read.comment, null)
    assert.equal(read.plan, null)
    assert.equal(read.candidates.length, 1)

    const synced = await syncIssuePlan({
      ...opts,
      action: 'sync',
      plan: { steps: [{ id: 'S1', title: '不应写入', status: 'completed' }] },
    })
    assert.equal(synced.status, 'ambiguous', item.name + ': syncIssuePlan must return ambiguous')
    assert.equal(synced.wrote, false)
    assert.equal(synced.verified, false)
    assert.equal(synced.candidates.length, 1)
    assert.equal(gh.postCount, 0, item.name + ': must not POST a new plan comment')
    assert.equal(gh.patchCount, 0, item.name + ': must not PATCH the ambiguous comment')
    assert.equal(gh.bodyEditCount, 0, item.name + ': must not edit issue body')
  }

  // Regression: single valid trailing marker with CRLF/trailing newlines, plain text mention, and work-record marker
  const singleBody = [
    '### 执行计划',
    '',
    '说明：协议标记名为 ghost-hive-issue-plan v1，不含 HTML 注释前缀。',
    '- [x] `S1` [完成] 已核对',
    validTail,
    '',
  ].join('\r\n')
  assert.equal(parsePlanMarker(singleBody, REF.key)?.valid, true)
  assert.equal(parseIssuePlan(singleBody, REF.key).valid, true)
  const uniqueLocated = locatePlanComment([
    { rawId: 601, url: REF.url + '#issuecomment-601', author: 'alice', body: singleBody },
    { rawId: 602, url: REF.url + '#issuecomment-602', author: 'alice', body: '### 阶段成果\n说明\n<!-- ghost-hive-work-record v1 issue=' + REF.key + ' key=wr-0123456789abcdef content=' + '0'.repeat(64) + ' -->' },
  ], REF)
  assert.equal(uniqueLocated.status, 'unique')
  assert.equal(uniqueLocated.candidates.length, 0)
})

test('解析器检测人工把非完成态误勾为 [x] 的不一致', () => {
  const md = [
    '### 执行计划',
    '',
    '- [x] `S1` [阻塞] 等待设备',
    '<!-- ghost-hive-issue-plan v1 issue=github.com/acme/example#250 -->',
  ].join('\n')
  const parsed = parseIssuePlan(md, REF.key)
  assert.equal(parsed.valid, false)
  assert.equal(parsed.checkboxMismatches.length, 1)
  assert.equal(parsed.checkboxMismatches[0].id, 'S1')
})
