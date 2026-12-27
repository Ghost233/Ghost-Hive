import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTaskDetail } from '../plugin/dsh-ghost-hive/lib/task-detail.js'
import { extractAcceptanceChecklist } from '../plugin/dsh-ghost-hive/lib/acceptance-list.js'

const NOW = Date.parse('2026-12-22T03:00:00.000Z')
const ALPHA = 'github.com/acme-org/service-alpha'
const BETA = 'github.com/acme-org/service-beta'

function spaceOf(overrides = {}) {
  return {
    id: 'space-a',
    name: 'Alpha 空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-alpha',
      workspacePath: '/tmp/ws/alpha',
      repoName: 'service-alpha',
      displayName: 'Alpha 仓库',
      remote: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      owner: { id: 'owner-1', displayName: '负责人甲', sessionId: null },
    },
    ...overrides,
  }
}

function intake(overrides = {}) {
  return {
    id: 'intake-1',
    spaceId: 'space-a',
    spaceName: 'Alpha 空间',
    repoKey: ALPHA,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service-alpha',
    number: 18,
    url: `https://github.com/acme-org/service-alpha/issues/18`,
    title: '示例工单',
    issueState: 'OPEN',
    labels: [{ name: 'ready' }],
    bodyExcerpt: '## 要构建什么\n做一件事。',
    bodyTruncated: false,
    queue: { ready: false, readyAt: null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    mainSessionId: 'session-main',
    parentKey: null,
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: 'session-main', model: { model: 'manager-model' } },
    startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
    activity: [{ type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: 'session-main' }],
    ...overrides,
  }
}

function execution(overrides = {}) {
  return {
    id: 'execution-1',
    spaceId: 'space-a',
    repoKey: ALPHA,
    number: 18,
    issueKey: `${ALPHA}#18`,
    status: 'active',
    sessionId: 'session-exec-2',
    branch: 'hive/18-work',
    worktreePath: '/tmp/ws/.worktree/18',
    baseCommit: 'abc123',
    sessions: [
      { sessionId: 'session-exec-1', openedAt: '2026-12-22T01:30:00.000Z', reason: 'initial', replaces: null, workspaceId: 'ws-exec' },
      { sessionId: 'session-exec-2', openedAt: '2026-12-22T02:00:00.000Z', reason: 'user-requested', replaces: 'session-exec-1', workspaceId: 'ws-exec' },
    ],
    seats: [],
    deliveries: [],
    ...overrides,
  }
}

test('no intake record yields no detail instead of fabricated content', () => {
  assert.equal(buildTaskDetail({ record: null }), null)
})

test('checklist extraction reuses the #25 line grammar: checkbox states recorded, fenced code ignored', () => {
  const body = ['## 验收标准', '- [ ] 真实证据展示', '- [x] 已完成项', '* [X] 星号项', '', '\u0060\u0060\u0060', '- [ ] 代码块里不算', '\u0060\u0060\u0060', '- 普通列表项不算'].join('\n')
  assert.deepEqual(extractAcceptanceChecklist(body), [
    { text: '真实证据展示', checked: false },
    { text: '已完成项', checked: true },
    { text: '星号项', checked: true },
  ])
  assert.deepEqual(extractAcceptanceChecklist('没有清单'), [])
  assert.deepEqual(extractAcceptanceChecklist('## 调研待办\n- [x] 收集资料'), [])
  assert.deepEqual(extractAcceptanceChecklist('## 验收标准\n- [ ] 保留验收项\n## 计划\n- [ ] 排除普通待办'), [
    { text: '保留验收项', checked: false },
  ])
  assert.deepEqual(extractAcceptanceChecklist(null), [])
})

test('a plain takeover renders requirement, checklist from the body, plan unknown and 未接入 delivery entries', () => {
  const record = intake({
    bodyExcerpt: ['## 要构建什么', '看板行内展示。', '', '## 验收标准', '- [ ] 真实证据展示', '- [x] 基础渲染'].join('\n'),
  })
  const detail = buildTaskDetail({ spaces: [spaceOf()], record, intakes: [record], executions: [], nowMs: NOW })
  assert.deepEqual(detail.checklist, {
    items: [{ text: '真实证据展示', checked: false }, { text: '基础渲染', checked: true }],
    truncated: false,
  })
  assert.equal(detail.plan, null)
})

test('a truncated body marks the checklist as possibly incomplete', () => {
  const record = intake({ bodyExcerpt: '## 验收标准\n- [ ] 第一项', bodyTruncated: true })
  const detail = buildTaskDetail({ spaces: [spaceOf()], record, intakes: [record], executions: [], nowMs: NOW })
  assert.equal(detail.checklist.truncated, true)
})

test('a plain takeover without body renders honest unknowns and 未接入 delivery entries', () => {
  const detail = buildTaskDetail({ spaces: [spaceOf()], record: intake(), intakes: [intake()], executions: [], nowMs: NOW })
  assert.equal(detail.key, `${ALPHA}#18`)
  assert.deepEqual(detail.requirement, { excerpt: '## 要构建什么\n做一件事。', truncated: false })
  assert.equal(detail.checklist, null)
  assert.equal(detail.plan, null)
  assert.equal(detail.blockers.hasEvidence, true)
  assert.deepEqual(detail.blockers.items, [])
  assert.equal(detail.workspace, null)
  assert.deepEqual(detail.delivery, { pr: null, tests: null, review: null })
  assert.equal(detail.flow.length, 1)
  assert.equal(detail.flow[0].type, 'takeover')
  assert.deepEqual(detail.consult, {
    spaceId: 'space-a', spaceName: 'Alpha 空间', repoKey: ALPHA, displayName: 'Alpha 仓库',
    workspaceId: 'ws-alpha', workspacePath: '/tmp/ws/alpha', ownerId: 'owner-1', ownerSessionId: null,
  })
  const members = detail.collaborators.entries
  assert.equal(members.length, 1)
  assert.equal(members[0].role, 'manager')
  assert.equal(members[0].sessionId, 'session-main')
  assert.equal(members[0].status, null)
  assert.equal(detail.collaborators.live, false)
})

test('execution lineage lists real sessions with live status, current marker and dedupe', () => {
  const detail = buildTaskDetail({
    spaces: [spaceOf()],
    record: intake(),
    intakes: [intake()],
    executions: [execution()],
    sessionStates: new Map([
      ['session-main', { status: 'idle', model: 'manager-m' }],
      ['session-exec-1', { status: 'idle', model: 'old-m' }],
      ['session-exec-2', { status: 'running', model: 'exec-m' }],
    ]),
    nowMs: NOW,
  })
  assert.equal(detail.workspace.branch, 'hive/18-work')
  assert.equal(detail.workspace.worktreePath, '/tmp/ws/.worktree/18')
  assert.equal(detail.workspace.workspaceId, 'ws-exec')
  const byId = new Map(detail.collaborators.entries.map(entry => [entry.sessionId, entry]))
  assert.equal(detail.collaborators.entries.length, 3)
  assert.equal(byId.get('session-main').role, 'manager')
  assert.equal(byId.get('session-main').model, 'manager-m')
  assert.equal(byId.get('session-exec-1').reason, 'initial')
  assert.equal(byId.get('session-exec-2').current, true)
  assert.equal(byId.get('session-exec-2').status, 'running')
  assert.equal(byId.get('session-exec-2').model, 'exec-m')
  assert.equal(detail.collaborators.live, true)
})

test('blockers keep their registered kind: hold, gap and dependency are never flattened into a fake empty state', () => {
  const record = intake({
    queue: { ready: false, readyAt: null, blockers: ['GitHub 账号尚未通过只读认证实时核实'], manualPriority: 0, unlockCount: 0, resume: false, hold: 'external-blocked' },
    plan: {
      version: 1,
      items: [
        { key: ALPHA + '#18', repoKey: ALPHA, number: 18, title: '示例工单', role: 'root', included: true, executableScope: 'takeover-blocked', missing: ['等待产物 v2'], dependencies: [BETA + '#7'], readiness: { readyToStart: false } },
        { key: ALPHA + '#99', repoKey: ALPHA, number: 99, title: '缺口单', role: 'gap', included: false, missing: ['目标仓未绑定到当前空间，无法核对负责人、账号与工单正文'] },
      ],
    },
  })
  const detail = buildTaskDetail({ spaces: [spaceOf()], record, intakes: [record], executions: [], nowMs: NOW })
  assert.deepEqual(detail.blockers.items, [
    { text: '已暂缓：external-blocked', kind: 'hold' },
    { text: 'GitHub 账号尚未通过只读认证实时核实', kind: 'blocker' },
    { text: '等待产物 v2', kind: 'dependency' },
    { text: '目标仓未绑定到当前空间，无法核对负责人、账号与工单正文', kind: 'gap' },
  ])
  // 没有任何阻塞证据时如实未知，而不是「无已知阻塞」。
  const bare = intake()
  delete bare.queue
  const bareDetail = buildTaskDetail({ spaces: [spaceOf()], record: bare, intakes: [bare], executions: [], nowMs: NOW })
  assert.equal(bareDetail.blockers.hasEvidence, false)
})

test('parent and child relations resolve by full repo key inside the trusted space, keeping same-number issues apart', () => {
  const parent = intake({
    id: 'intake-30', number: 30, title: '父单', url: `https://github.com/acme-org/service-alpha/issues/30`,
    bodyExcerpt: '', plan: {
      version: 1, generatedAt: '2026-12-22T01:00:00.000Z',
      items: [
        { key: `${ALPHA}#30`, repoKey: ALPHA, number: 30, title: '父单', role: 'root', included: true, executableScope: 'ready', readiness: { readyToStart: true } },
        { key: `${ALPHA}#31`, repoKey: ALPHA, number: 31, title: '子单', role: 'child', included: true, executableScope: 'takeover-blocked', missing: ['等待产物'], readiness: { readyToStart: false } },
      ],
    },
  })
  const child = intake({ id: 'intake-31', number: 31, title: '子单', parentKey: `${ALPHA}#30`, bodyExcerpt: '子单正文' })
  const betaSameNumber = intake({
    id: 'intake-b30', spaceId: 'space-b', spaceName: 'Beta 空间', repoKey: BETA, repo: 'service-beta',
    number: 30, title: '同号异仓单', url: 'https://github.com/acme-org/service-beta/issues/30', bodyExcerpt: '', parentKey: null,
  })
  const intakes = [parent, child, betaSameNumber]
  const foreignChild = intake({ id: 'intake-f31', spaceId: 'space-other', spaceName: '别的空间', number: 31, title: '外空间同名子单', parentKey: ALPHA + '#30', bodyExcerpt: '' })
  const allIntakes = [...intakes, foreignChild]
  const parentDetail = buildTaskDetail({ spaces: [spaceOf()], record: parent, intakes: allIntakes, executions: [], nowMs: NOW })
  assert.equal(parentDetail.parent, null)
  // 可信空间限定：别的空间里同键旧记录不进入关联工单。
  assert.deepEqual(parentDetail.children.map(item => item.key), [`${ALPHA}#31`])
  assert.equal(parentDetail.plan.items.length, 2)
  assert.equal(parentDetail.plan.items[1].blockers.join(''), '等待产物')
  assert.deepEqual(parentDetail.blockers.items, [{ text: '等待产物', kind: 'blocker' }])
  // 父单正文没有勾选项 → 验收清单为空；执行计划独立呈现。
  assert.equal(parentDetail.checklist, null)
  const childDetail = buildTaskDetail({ spaces: [spaceOf()], record: child, intakes, executions: [], nowMs: NOW })
  assert.equal(childDetail.parent.key, `${ALPHA}#30`)
  const childMembers = childDetail.collaborators.entries
  const shared = childMembers.find(entry => entry.sessionId === 'session-main')
  assert.deepEqual(shared.roles, ['manager', 'parent'])
  assert.equal(shared.issueKey, `${ALPHA}#30`)
  const betaDetail = buildTaskDetail({
    spaces: [spaceOf({ id: 'space-b', name: 'Beta 空间', repo: { workspaceId: 'ws-beta', workspacePath: '/tmp/ws/beta', repoName: 'service-beta', displayName: 'Beta 仓库', remote: { host: 'github.com', owner: 'acme-org', repo: 'service-beta' }, owner: { id: 'owner-2', displayName: '负责人乙', sessionId: 'session-owner-b' } } })],
    record: betaSameNumber, intakes, executions: [], nowMs: NOW,
  })
  // 同号跨仓：beta#30 不挂到 alpha 的父单下，咨询目标落在 beta 工作区与负责人。
  assert.equal(betaDetail.parent, null)
  assert.deepEqual(betaDetail.children, [])
  assert.equal(betaDetail.title, '同号异仓单')
  assert.equal(betaDetail.consult.workspaceId, 'ws-beta')
  assert.equal(betaDetail.consult.ownerSessionId, 'session-owner-b')
})

test('progress-query flow entries keep their recheck summary and unknown liveness stays null', () => {
  const record = intake({
    activity: [
      { type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: 'session-main' },
      { type: 'start-requested', at: '2026-12-22T01:30:00.000Z', sessionId: 'session-main' },
      { type: 'progress-query', at: '2026-12-22T02:00:00.000Z', sessionId: 'session-main', recheck: { checked: 2, ready: 1, waiting: 1, unknown: 0 } },
    ],
  })
  const detail = buildTaskDetail({ spaces: [spaceOf()], record, intakes: [record], executions: [], sessionStates: new Map(), nowMs: NOW })
  assert.deepEqual(detail.flow.map(entry => entry.type), ['takeover', 'start-requested', 'progress-query'])
  assert.deepEqual(detail.flow[2].recheck, { checked: 2, ready: 1, waiting: 1, unknown: 0 })
  assert.equal(detail.collaborators.entries[0].status, null)
})

test('native child sessions under the current execution session list as real members with their live state', () => {
  const detail = buildTaskDetail({
    spaces: [spaceOf()],
    record: intake(),
    intakes: [intake()],
    executions: [execution()],
    sessionStates: new Map([
      ['session-exec-2', { status: 'running', model: 'exec-m' }],
      ['session-child-1', { status: 'running', model: 'child-m' }],
    ]),
    nativeChildren: [{ sessionId: 'session-child-1', running: true, origin: 'side' }],
    nowMs: NOW,
  })
  const child = detail.collaborators.entries.find(entry => entry.sessionId === 'session-child-1')
  assert.equal(child.role, 'native-child')
  assert.deepEqual(child.roles, ['native-child'])
  assert.equal(child.running, true)
  assert.equal(child.status, 'running')
  assert.equal(child.model, 'child-m')
  // 执行会话谱系在前、原生子会话按优先级排后，且共享总管不会被当成子会话。
  const roles = detail.collaborators.entries.map(entry => entry.roles[0])
  assert.deepEqual(roles, ['manager', 'execution', 'execution', 'native-child'])
})
