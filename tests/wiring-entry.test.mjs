import { waitForReconciliation } from './resume-management.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../plugin/dsh-ghost-hive/index.js'

// Boots the real plugin entry against a minimal host context so every tool is
// validated by the real defineTool contract, and returns the registered tools.
function boot(include) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { include, register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {},
    sessionController: {},
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: noop,
    reflect: { provide: noop },
    [Context.services]: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-entry-'))
  apply(ctx, { stateDir })
  const tool = name => captured.find(item => item.name === name)
  const sizes = () => Object.fromEntries(fs.readdirSync(stateDir).filter(file => fs.statSync(path.join(stateDir, file)).isFile()).map(file => [file, fs.statSync(path.join(stateDir, file)).size]))
  return { captured, tool, stateDir, sizes }
}

test('role changes refresh defaults and optional groups replace each other', async t => {
  const { captured, stateDir } = boot()
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const { createHiveCatalog } = await import('../plugin/dsh-ghost-hive/lib/tool-catalog.js')
  let source, role
  const catalog = createHiveCatalog({ include(s) { source = s } }, () => role)
  captured.forEach(catalog.register)
  catalog.install()
  const agent = { id: 'test' }
  for (const [next, name] of Object.entries({ manager: 'plan_iteration', 'main-issue-session': 'read_issue_discussion', owner: 'owner_arrange_tasks', execution: 'register_wait', review: 'submit_review_round', arbitration: 'submit_adjudication' })) {
    role = next
    const count = { manager: 6, 'main-issue-session': 6, owner: 6, execution: 6, review: 5, arbitration: 4 }[role]
    if (role === 'review') {
      const picker = source.get('hive_tools', agent)
      assert.match(picker.description, /Read work records: records/)
      await picker.execute({ group: 'records' }, { agent })
      assert.ok(source.get('hive_read_work_records', agent))
      assert.ok(source.get('hive_submit_review_round', agent))
      await picker.execute({ group: 'default' }, { agent })
    }
    assert.equal(source.getAll(agent).length, count)
    const picker = source.get('hive_tools', agent)
    for (const group of picker.parameters.properties.group.enum) {
      await picker.execute({ group }, { agent })
      assert.ok(source.getAll(agent).length <= 12, `${role}/${group}`)
    }
    await picker.execute({ group: 'default' }, { agent })
    if (role === 'review') for (const other of ['start_issue_review', 'resubmit_review', 'submit_adjudication']) assert.equal(source.get('hive_' + other, agent), undefined)
    if (role === 'main-issue-session') {
      assert.equal(source.get('hive_adjust_inflight_scope', agent), undefined)
      await picker.execute({ group: 'coordination' }, { agent })
      assert.ok(source.get('hive_adjust_inflight_scope', agent))
      assert.ok(source.getAll(agent).length <= 12, 'main-issue-session/coordination')
      await picker.execute({ group: 'default' }, { agent })
    }
    assert.ok(source.get('hive_' + name, agent))
  }
  assert.equal(source.get('hive_submit_review_round', agent), undefined)
  const choose = source.get('hive_tools', agent)
  await choose.execute({ group: 'assignments' }, { agent })
  assert.ok(source.get('hive_executor_split_issue', agent))
  await choose.execute({ group: 'settings' }, { agent })
  assert.equal(source.get('hive_executor_split_issue', agent), undefined)
  assert.ok(source.get('hive_list_models', agent))
  await choose.execute({ group: 'space' }, { agent })
  assert.equal(source.get('hive_list_models', agent), undefined)
  assert.ok(source.get('hive_submit_adjudication', agent))
})

test('scoped Hive catalog keeps original definitions, isolates choices and exposes every group', async t => {
  let tools
  const { stateDir } = boot(source => { tools = source })
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  assert.ok(tools)
  const a = { session: { id: 'a' } }, b = { session: { id: 'b' } }
  const list = agent => tools.getAll(agent).map(tool => tool.name)
  const initial = list(a)
  assert.deepEqual(initial, ['hive_list_spaces', 'hive_tools'])
  assert.equal(tools.get('hive_submit_review_round', a), undefined)
  const choose = tools.get('hive_tools', a)
  const names = new Set(initial)
  for (const group of choose.parameters.properties.group.enum) {
    const result = await choose.execute({ group }, { agent: a })
    assert.deepEqual(list(a), result.tools)
    assert.deepEqual(list(b), initial)
    for (const name of list(a)) {
      assert.equal(tools.get(name, a), tools.get(name))
      names.add(name)
    }
  }
  assert.deepEqual([...names].sort(), list().sort())
  await assert.rejects(choose.execute({ group: 'constructor' }, { agent: a }))
  await choose.execute({ group: 'default' }, { agent: a })
  assert.deepEqual(list(a), initial)
})

const WIRED = [
  'hive_start_issue_review', 'hive_submit_review_round', 'hive_request_review_fix', 'hive_resubmit_review',
  'hive_start_adjudication', 'hive_submit_adjudication', 'hive_request_direct_final_pr', 'hive_create_execution_pr',
  'hive_approve_final_merge', 'hive_merge_approved_final',
  'hive_merge_execution_pr', 'hive_settle_integration_merge', 'hive_decide_merge_conflict', 'hive_resolve_merge_conflict',
  'hive_register_joint', 'hive_record_joint_evidence', 'hive_declare_no_joint', 'hive_execute_downstream_rework',
  'hive_complete_incremental_repair',
  'hive_assemble_final_candidate', 'hive_approve_main_delivery', 'hive_deliver_main_delivery', 'hive_settle_main_issue',
  'hive_deliver_research', 'hive_preview_main_cleanup', 'hive_decide_merge_conflict', 'hive_read_delivery_readiness',
]

test('正式入口在真实 defineTool 契约下加载并登记全部工具', () => {
  const { captured } = boot()
  const names = captured.map(item => item.name)
  assert.equal(new Set(names).size, names.length, '工具名不得重复')
  for (const name of WIRED) assert.ok(names.includes(name), `缺少工具 ${name}`)
})

test('records 分组不重复包含 recover_work_records，且 recovery 分组仍可发现', async t => {
  let tools
  const { stateDir } = boot(source => { tools = source })
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const manager = { session: { id: 'mgr-1' } }
  const choose = tools.get('hive_tools', manager)
  const recordsRes = await choose.execute({ group: 'records' }, { agent: manager })
  assert.ok(!recordsRes.tools.includes('hive_recover_work_records'), 'records 组不得重复包含 hive_recover_work_records')
  assert.ok(recordsRes.tools.includes('hive_read_issue_plan'))
  assert.ok(recordsRes.tools.includes('hive_sync_issue_plan'))
  assert.ok(recordsRes.tools.length <= 12, 'manager/records 须不超过 12 个工具')
  const recoveryRes = await choose.execute({ group: 'recovery' }, { agent: manager })
  assert.ok(recoveryRes.tools.includes('hive_recover_work_records'), 'recovery 组须可发现 hive_recover_work_records')
  assert.ok(choose.description.includes('recovery'), 'hive_tools 描述须提示 recovery 组')
  const discRes = await choose.execute({ group: 'discussion' }, { agent: manager })
  for (const name of ['hive_list_repo_active_issues', 'hive_read_issue_discussion', 'hive_post_issue_discussion']) {
    assert.ok(discRes.tools.includes(name), `discussion 组须可发现 ${name}`)
  }
  assert.ok(choose.description.includes('discussion'), 'hive_tools 描述须提示 discussion 组')
})

test('前置联验回执区分登记与重组，候选展示未解决缺口', () => {
  const { tool } = boot()
  const record = { repoKey: 'github.com/acme/app', status: 'prepared', headCommit: 'a'.repeat(40), pr: { number: 73 }, complete: false, gaps: ['联调未核实'] }
  const candidate = () => tool('hive_assemble_final_candidate').output.render({}, { record })[0].text
  assert.match(candidate(), /候选不完整.*联调未核实/)
  record.complete = true
  assert.match(candidate(), /候选不完整/)
  record.gaps = []
  assert.doesNotMatch(candidate(), /候选不完整/)
  const evidence = { jointId: 'link', repoKey: record.repoKey, exitCode: 0, commit: record.headCommit }
  const joint = (phase, candidateBound) => tool('hive_record_joint_evidence').output.render({}, { evidence, handback: { role: 'owner', phase, candidateBound } })[0].text
  assert.match(joint('pre-merge', true), /主管.*hive_assemble_final_candidate.*提交/)
  assert.doesNotMatch(joint('pre-merge', false), /hive_assemble_final_candidate/)
  assert.doesNotMatch(joint('post-delivery', true), /hive_assemble_final_candidate/)
  evidence.exitCode = 1
  assert.doesNotMatch(joint('pre-merge', true), /hive_assemble_final_candidate/)
})

test('执行 PR 返回受审提交、真实编号和 CI 记录，避免把 created 当作编号', () => {
  const { tool } = boot()
  const record = { status: 'created', repoKey: 'github.com/acme/app', candidateCommit: 'a'.repeat(40), pr: { number: 73, url: 'https://github.com/acme/app/pull/73' } }
  const ci = { state: 'observed', candidateSha: record.candidateCommit, prNumber: 73, checks: [{ name: 'ci/source', status: 'failure', observedAt: '2026-12-26T06:00:00.000Z' }] }
  const text = tool('hive_create_execution_pr').output.render({}, { record, ci })[0].text
  assert.ok(text.includes(record.pr.url))
  assert.ok(text.includes(record.candidateCommit))
  assert.match(text, /PR #73.*ci\/source failure/)
  assert.doesNotMatch(tool('hive_create_execution_pr').output.render({}, { record })[0].text, /success/)
})

test('集成合入结果给出子单结算需要的登记编号与实际提交', () => {
  const { tool } = boot()
  const record = { id: 'integration-merge-123', repoKey: 'github.com/acme/app', status: 'merged', merge: { commit: 'b'.repeat(40) } }
  const message = tool('hive_merge_execution_pr').output.render({}, { record })[0].text
  assert.ok(message.includes('mergeId=' + record.id))
  assert.ok(message.includes(record.merge.commit))
  assert.ok(message.includes('hive_settle_integration_merge'))
  assert.match(tool('hive_merge_execution_pr').output.render({}, { record, localAdvanced: false })[0].text, /本地临时集成分支未同步/)
  assert.doesNotMatch(message, /未同步/)
  const pending = tool('hive_merge_execution_pr').output.render({}, { record: { ...record, status: 'pending' } })[0].text
  assert.doesNotMatch(pending, /hive_settle_integration_merge/)
  assert.doesNotMatch(tool('hive_merge_execution_pr').output.render({}, { record, archivePending: true })[0].text, /hive_settle_integration_merge/)
})

test('每个工具都有可调用的形态与说明', () => {
  const { captured } = boot()
  for (const item of captured) {
    assert.match(item.name, /^hive_[a-z0-9_]+$/)
    assert.equal(typeof item.description, 'string')
    assert.ok(item.description.length > 0)
    assert.equal(typeof item.execute, 'function')
    assert.equal(typeof item.parameters, 'object')
    assert.equal(typeof item.output, 'object')
  }
})

test('未知编号的操作失败关闭且不写状态', async () => {
  const { tool, sizes } = boot()
  await waitForReconciliation(tool('hive_lifecycle'))
  const before = sizes()
  const exec = { agent: { id: 'session-probe' } }
  await assert.rejects(tool('hive_submit_review_round').execute({ reviewId: 'review-missing', axes: {}, findings: [], tests: [] }, exec))
  await assert.rejects(tool('hive_request_review_fix').execute({ reviewId: 'review-missing', deliveryId: 'fix-missing' }, exec))
  await assert.rejects(tool('hive_decide_merge_conflict').execute({ conflictId: 'conflict-missing', decision: 'user-decision', note: 'n' }, exec))
  await assert.rejects(tool('hive_complete_incremental_repair').execute({ main: 'acme/example#1', id: 'rework-missing', evidence: [{ id: 'ev-1' }] }, exec))
  await assert.rejects(tool('hive_record_joint_evidence').execute({ main: 'acme/example#1', jointId: 'J1', repo: 'github.com/acme/example', command: 'true', exitCode: 0, commit: 'a'.repeat(40), exchangeRef: 'exchange-missing' }, exec))
  assert.deepEqual(sizes(), before, '失败的操作不得写入任何状态文件')
})
