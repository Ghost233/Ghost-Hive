import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { buildBoardSnapshot } from '../plugin/dsh-ghost-hive/lib/board.js'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientPath = path.join(rootDir, 'plugin/dsh-ghost-hive/client.js')
const clientSource = fs.readFileSync(clientPath, 'utf8')

function loadFactory() {
  let captured = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load() {} },
      __testCapture(value) { captured = value },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    URL,
    console,
  }
  const anchor = "    return {\n      inject: ['slots', 'layout', 'connection', 'locale'],"
  const code = clientSource.replace(
    anchor,
    '    window.__testCapture({ BoardPage, TaskDetailDrawer, UserTodoSection, PANEL_DICTS, statusBadgeOf, workTextOf })\n' + anchor,
  )
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false),
  })
  let states = []
  let stateIndex = 0
  let refs = []
  let refIndex = 0
  const React = {
    createElement: h,
    Fragment: 'react.fragment',
    useState(init) {
      const i = stateIndex++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = next => { states[i] = typeof next === 'function' ? next(states[i]) : next }
      return [states[i], set]
    },
    useRef(init) {
      const i = refIndex++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect: () => {},
    useId: () => 'id-1',
  }
  let reg = null
  sandbox.window.__ModuleLoader__ = { load(r) { reg = r } }
  vm.runInNewContext(code, sandbox, { filename: clientPath })
  reg.factory(name => (name === 'react' ? React : {}))
  const runWithStates = (initial, fn) => {
    states = initial
    stateIndex = 0
    refs = []
    refIndex = 0
    return { tree: fn(), states }
  }
  return { ...captured, runWithStates }
}

function allBy(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) allBy(item, pred, out); return out }
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) allBy(node.children, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node.children) return node.children.map(textOf).join(' ')
  return ''
}

const KEY = 'github.com/acme-org/service-alpha'
const NOW = Date.parse('2026-12-22T03:00:00.000Z')

function makeBoard() {
  return buildBoardSnapshot({
    spaces: [{ id: 's1', name: '空间一', multiRepoMode: false }],
    intakes: [
      {
        id: 'i-1', spaceId: 's1', spaceName: '空间一', repoKey: KEY, host: 'github.com', owner: 'acme-org', repo: 'service-alpha',
        number: 101, title: '确认发布范围', url: 'https://github.com/acme-org/service-alpha/issues/101', issueState: 'OPEN',
        mainSessionId: 'sess-mgr-1',
        startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 'sess-mgr-1', model: null },
      },
      {
        id: 'i-2', spaceId: 's1', spaceName: '空间一', repoKey: KEY, host: 'github.com', owner: 'acme-org', repo: 'service-alpha',
        number: 102, title: '真机排队验证', url: 'https://github.com/acme-org/service-alpha/issues/102', issueState: 'OPEN',
        startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 'sess-mgr-1', model: null },
        queue: { ready: true, resource: 'device', hold: 'waiting-device', blockers: [] },
      },
      {
        id: 'i-3', spaceId: 's1', spaceName: '空间一', repoKey: KEY, host: 'github.com', owner: 'acme-org', repo: 'service-alpha',
        number: 103, title: '暂缓优化项', url: 'https://github.com/acme-org/service-alpha/issues/103', issueState: 'OPEN',
        hold: { active: true, reason: '等待下周发版' },
        startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 'sess-mgr-1', model: null },
      },
    ],
    executions: [
      {
        id: 'e-1', spaceId: 's1', repoKey: KEY, number: 101, issueKey: `${KEY}#101`,
        status: 'waiting-input', waitReason: '等待确认灰度比例', impact: '当前轮次暂停', recommendation: '定位会话回复原问题',
        sessionId: 'sess-exec-101', sessions: [{ sessionId: 'sess-exec-101', reason: 'initial' }],
        seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-22T02:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0 }],
        deliveries: [{ id: 'd1', status: 'accepted' }],
        manualGate: { active: true, reason: 'stopped', untilSeq: 1, updatedAt: '2026-12-22T02:10:00.000Z' },
        createdAt: '2026-12-22T02:00:00.000Z',
      },
    ],
    reviews: [
      { id: 'rv-101', spaceId: 's1', issueKey: `${KEY}#101`, status: 'changes-requested', rounds: [{ round: 1, verdict: 'request-changes' }] },
    ],
    nowMs: NOW,
  })
}

test('BoardPage renders aggregated UserTodoSection with denoised summary and wired actions', async () => {
  const { BoardPage, UserTodoSection, runWithStates } = loadFactory()
  assert.equal(typeof UserTodoSection, 'function', 'UserTodoSection component is defined')
  const board = makeBoard()
  const openedSessions = []
  const discussed = []
  const remoteCalls = []
  const states = [board, null, false, '', '', '', '', false, null, false, new Set(['delivery']), null, '', '', false, '', null, null, null]
  const tree = runWithStates(states, () => BoardPage({
    t: k => k,
    callRemote: async (method, args) => { remoteCalls.push([method, args]); return { ok: true, stopped: true } },
    openSession: id => openedSessions.push(id),
    startConsult: () => {},
    discuss: async row => { discussed.push(row.key); return { ok: true } },
    statusStore: { get: () => null },
    handoffUnclaimed: async () => ({ ok: true }),
  })).tree

  const sectionEl = allBy(tree, n => n.type === UserTodoSection)[0]
  assert.ok(sectionEl, 'BoardPage mounts UserTodoSection')
  const section = UserTodoSection(sectionEl.props)
  assert.equal(section.props?.['data-hive-user-todos'], 'true', 'UserTodoSection renders root marker')
  const sectionText = textOf(section)
  assert.ok(sectionText.includes('#101'), 'todo card shows issue number')
  assert.ok(sectionText.includes('等待确认灰度比例'), 'todo card shows reason')
  assert.ok(sectionText.includes('当前轮次暂停'), 'todo card shows impact')
  assert.ok(sectionText.includes('定位会话回复原问题'), 'todo card shows recommendation')
  assert.ok(!allBy(section, n => n.props?.['data-hive-user-todo'] === `${KEY}#102`).length, 'device-queued item never enters user todos')
  assert.ok(!allBy(section, n => n.props?.['data-hive-user-todo'] === `${KEY}#103`).length, 'deferred item never enters user todos')
  assert.ok(sectionText.includes('todoSuppressedDeviceQueue'), 'suppressed device queue label rendered')
  assert.ok(sectionText.includes('todoSuppressedDeferred'), 'suppressed deferred label rendered')

  const card = allBy(section, n => n.props?.['data-hive-user-todo'] === `${KEY}#101`)[0]
  const locateBtn = allBy(card, n => n.type === 'button' && textOf(n).includes('todoLocateSession'))[0]
  locateBtn.props.onClick()
  assert.deepEqual(openedSessions, ['sess-exec-101'])

  const managerBtn = allBy(card, n => n.type === 'button' && textOf(n).includes('todoToManager'))[0]
  managerBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(discussed, [`${KEY}#101`])

  const reviewBtn = allBy(card, n => n.type === 'button' && textOf(n).includes('todoViewReview'))[0]
  reviewBtn.props.onClick()
  assert.equal(states[8], `${KEY}#101`, 'view review selects the issue drawer')
  assert.equal(states[9], true, 'view review opens the drawer')
  assert.equal(states[10].has('delivery'), false, 'view review expands delivery section')

  const stopBtn = allBy(card, n => n.type === 'button' && textOf(n).includes('actionStop'))[0]
  stopBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(remoteCalls[0][0], 'stopIssue')
  assert.equal(remoteCalls[0][1].number, 101)
})

test('BoardPage disables unauthorized continue and keeps honest reason visible', () => {
  const { BoardPage, runWithStates } = loadFactory()
  const board = buildBoardSnapshot({
    spaces: [{ id: 's1', name: '空间一', multiRepoMode: false }],
    intakes: [{
      id: 'i-5', spaceId: 's1', spaceName: '空间一', repoKey: KEY, number: 105, title: '无权限继续', url: 'https://github.com/x',
      issueState: 'OPEN', startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z', sessionId: 's', model: null },
    }],
    executions: [{
      id: 'e-5', spaceId: 's1', repoKey: KEY, number: 105, issueKey: `${KEY}#105`,
      status: 'settled', sessionId: 'sess-105', sessions: [{ sessionId: 'sess-105', reason: 'initial' }],
      manualGate: { active: true, reason: 'stopped', untilSeq: 1, updatedAt: '2026-12-22T02:00:00.000Z' },
      seats: [{ id: 'seat-5', slotId: 'slot-1', status: 'released', acquiredAt: '2026-12-22T01:00:00.000Z', releasedAt: '2026-12-22T02:00:00.000Z', releaseReason: 'stopped', releaseCount: 1 }],
      deliveries: [],
    }],
    canActSpace: () => false,
    nowMs: NOW,
  })
  const states = [board, null, false, '', '', '', '', false, null, false, new Set(), null, '', '', false, '', null, null, null]
  const tree = runWithStates(states, () => BoardPage({
    t: k => k, callRemote: async () => ({}), openSession: () => {}, startConsult: () => {},
    discuss: async () => ({ ok: true }), statusStore: { get: () => null }, handoffUnclaimed: async () => ({ ok: true }),
  })).tree
  const continueBtn = allBy(tree, n => n.type === 'button' && textOf(n).includes('actionContinue'))[0]
  assert.ok(continueBtn, 'continue button renders for stopped issue')
  assert.equal(continueBtn.props.disabled, true, 'continue button disabled when space is paused')
  assert.ok(String(continueBtn.props.title ?? '').includes('暂停'), 'disabled button explains why')
})

test('UserTodoSection displays unrecorded marker instead of fabricating missing impact or advice', () => {
  const { UserTodoSection } = loadFactory()
  const section = UserTodoSection({
    t: k => k,
    todos: [{
      key: `${KEY}#201`, spaceId: 's1', repoKey: KEY, number: 201, status: 'waiting-input', classification: 'user-question',
      issue: { key: `${KEY}#201`, repoKey: KEY, number: 201, title: '无建议字段', url: 'https://github.com/x/201' },
      reason: '等待确认', impact: null, recommendation: null,
      sessionId: 'sess-201', controls: { stop: { allowed: false, reason: '无运行轮次' }, continue: { allowed: false, reason: '无门闩' } },
    }],
    summary: { userTodoCount: 1, suppressedTotal: 0, suppressed: { queued: 0, deviceQueue: 0, internalRework: 0, deferred: 0 } },
    suppressedItems: [], rows: [],
  })
  const text = textOf(section)
  assert.ok(text.includes('等待确认'))
  assert.ok(text.includes('todoNotRecorded'), 'missing impact/recommendation uses honest unrecorded marker')
})

test('BoardPage displays document checklist vs runtime status, participant summary, and PR link', () => {
  const { BoardPage, runWithStates } = loadFactory()
  const board = buildBoardSnapshot({
    intakes: [{
      id: 'i-273', spaceId: 's1', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
      number: 273, title: '看板按工单展示', url: 'https://github.com/acme/alpha/issues/273', issueState: 'OPEN',
      bodyExcerpt: '## 验收标准\n- [x] A\n- [ ] B\n',
      plan: { generatedAt: '2026-12-22T01:00:00.000Z', items: [{ key: `${KEY}#273`, included: true, executableScope: 'ready' }] },
    }],
    executions: [{
      id: 'e-273', spaceId: 's1', repoKey: KEY, number: 273, issueKey: `${KEY}#273`,
      status: 'active', sessionId: 'sess-exec', sessions: [{ sessionId: 'sess-exec', reason: 'initial' }],
      seats: [{ id: 'seat-273', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-22T01:00:00.000Z' }],
      deliveries: [],
    }],
    sessionStates: new Map([['sess-exec', { status: 'running', model: 'm-exec' }], ['sess-part', { status: 'idle', model: 'm-part' }]]),
    participations: [{
      issueKey: `${KEY}#273`, spaceId: 's1', primaryExecutorSessionId: 'sess-exec',
      assignments: [
        { assignmentId: 'pa-1', kind: 'participant', sessionId: 'sess-part', label: '验收', stepIds: ['s1'], status: 'assigned', delivery: { status: 'delivered' }, lastReport: null },
        { assignmentId: 'pa-2', kind: 'temporary_helper', sessionId: null, label: '临时助手', stepIds: ['s2'], status: 'assigned', delivery: { status: 'lead-managed' }, lastReport: null },
      ],
    }],
    executionPrs: [{ id: 'epr-1', spaceId: 's1', issueKey: `${KEY}#273`, status: 'created', candidateCommit: '1'.repeat(40), verification: { number: 301, url: 'https://github.com/acme/alpha/pull/301' } }],
    nowMs: NOW,
  })
  const states = [board, null, false, '', '', '', '', false, null, false, new Set(), null, '', '', false, '', null, null, null]
  const tree = runWithStates(states, () => BoardPage({
    t: k => k, callRemote: async () => ({}), openSession: () => {}, startConsult: () => {},
    discuss: async () => ({ ok: true }), statusStore: { get: () => null }, handoffUnclaimed: async () => ({ ok: true }),
  })).tree
  const text = textOf(tree)
  assert.ok(text.includes('1/2'), 'shows checklist count')
  assert.ok(text.includes('docNotCompletion'), 'explicitly notes doc checklist does not mean completion')
  assert.ok(text.includes('participantsFormal'), 'shows formal participant count label')
  const prLink = allBy(tree, n => n.type === 'a' && n.props.href === 'https://github.com/acme/alpha/pull/301')[0]
  assert.ok(prLink, 'renders direct PR link on board row')
})

test('TaskDetailDrawer renders runtime vs document split, direct links, participation, review findings and nextSteps', () => {
  const { TaskDetailDrawer, runWithStates } = loadFactory()
  const detail = {
    generatedAt: '2026-12-29T05:00:00.000Z',
    key: `${KEY}#273`,
    spaceId: 's1',
    repoKey: KEY,
    number: 273,
    title: '看板详情验证',
    url: 'https://github.com/acme/alpha/issues/273',
    issueState: 'OPEN',
    labels: ['enhancement'],
    runtimeState: { issueState: 'OPEN', seat: 'held', sessionStatus: 'running', sessionId: 'sess-exec', branch: 'issue/273', worktreePath: '/tmp/wt' },
    requirement: { excerpt: '需求摘录', truncated: false },
    checklist: { items: [{ text: '项 A', checked: true }, { text: '项 B', checked: false }], truncated: false, checkedCount: 1, totalCount: 2, source: 'document-declaration', representsCompletion: false },
    plan: {
      generatedAt: '2026-12-29T04:00:00.000Z', scope: 'single', truncated: false,
      items: [{ key: `${KEY}#273`, number: 273, title: '主项', included: true, executableScope: 'ready', blockers: [] }],
      originalPlan: { issueUrl: 'https://github.com/acme/alpha/issues/273', commentUrl: 'https://github.com/acme/alpha/issues/273#issuecomment-12', source: 'saved-plan-snapshot', representsCompletion: false },
    },
    blockers: { hasEvidence: true, items: [{ text: '等待设备', kind: 'blocker' }] },
    queue: { manualPriority: 0, ready: true, rank: 1, partition: 'dispatchable' },
    workspace: { branch: 'issue/273', worktreePath: '/tmp/wt', baseCommit: 'abc', sessionId: 'sess-exec' },
    delivery: { pr: '执行 PR #301 · created · 候选 111111111111', tests: '0/1 通过', review: '审查 fix-requested' },
    deliveryEvidence: {
      executionPr: { id: 'epr-1', number: 301, url: 'https://github.com/acme/alpha/pull/301', status: 'created', branch: 'issue/273', candidateCommit: '1'.repeat(40) },
      review: { id: 'rv-1', status: 'fix-requested', verdict: 'fail', currentCandidate: '1'.repeat(40), findingsCount: 2, roundsCount: 1, lastRound: { round: 1, verdict: 'fail', candidateCommit: '1'.repeat(40), tests: [{ command: 'node --test', exitCode: 1 }] } },
      integration: null, finalPr: { id: 'fp-1', status: 'prepared', number: 302, url: 'javascript:alert(1)', headCommit: '2'.repeat(40) }, mainDelivery: null, closeAttribution: null,
    },
    participation: {
      primaryExecutor: { sessionId: 'sess-exec', transferred: false, changedSinceAssignment: false },
      formalTotal: 1, temporaryHelpers: 1, missingStepIds: ['s2'], allAssignedStepsReported: false,
      assignments: [
        { assignmentId: 'pa-1', kind: 'participant', sessionId: 'sess-part', label: '前端验收', stepIds: ['s1'], apps: ['web'], contextMode: 'isolated', status: 'reported', deliveryStatus: 'delivered', sessionStatus: 'idle', model: 'm-part', summary: '已完成核对', commentUrl: 'https://github.com/acme/alpha/issues/273#issuecomment-55' },
        { assignmentId: 'pa-2', kind: 'temporary_helper', sessionId: null, label: '检索助手', stepIds: ['s2'], apps: [], contextMode: 'isolated', status: 'assigned', deliveryStatus: 'lead-managed', sessionStatus: null, model: null, summary: null, commentUrl: null },
      ],
    },
    workRecords: [
      { workKey: 'wr-1', kind: 'note', node: 'execution', isPlan: false, status: 'verified', title: '普通工作记录', summary: '非计划评论', reason: null, evidence: [], receiptUrl: 'https://github.com/acme/alpha/issues/273#issuecomment-88', planCommentUrl: null, updatedAt: '2026-12-29T05:00:00.000Z' },
    ],
    nextSteps: [{ text: '补齐真机回报', source: 'work-record', detail: 'wr-1' }],
    flow: [],
    collaborators: { live: true, entries: [{ sessionId: 'sess-part', roles: ['participant'], status: 'idle', model: 'm-part' }] },
    parent: null, children: [], consult: null,
    countBasis: { checklist: '仅统计接管保存的正文勾选项，不代表业务完成度。' },
  }
  const opened = []
  const tree = runWithStates([detail, null, '', '0', false, null, 0], () => TaskDetailDrawer({
    t: k => k, callRemote: async () => detail, openSession: id => opened.push(id), startConsult: () => {},
    issueKey: `${KEY}#273`, row: { key: `${KEY}#273`, number: 273, title: '看板详情验证', status: 'running' },
    open: true, closedSections: new Set(), onToggleSection: () => {}, onClose: () => {}, onOpenIssue: () => {},
  })).tree
  const text = textOf(tree)
  assert.ok(text.includes('runtimeVsDocHeading'), 'shows runtime vs document split')
  assert.ok(text.includes('1/2'), 'shows document checklist count')
  assert.ok(text.includes('前端验收') && text.includes('检索助手'), 'shows formal participant and temporary helper')
  assert.ok(text.includes('补齐真机回报'), 'shows next steps')
  assert.ok(text.includes('wr-1') || text.includes('普通工作记录'), 'shows work record sync status')
  const anchors = allBy(tree, n => n.type === 'a')
  assert.ok(anchors.some(a => a.props.href === 'https://github.com/acme/alpha/issues/273#issuecomment-12'), 'links to original plan comment')
  const ordinaryAnchor = anchors.find(a => a.props.href === 'https://github.com/acme/alpha/issues/273#issuecomment-88')
  assert.ok(ordinaryAnchor, 'ordinary work record keeps its own link')
  assert.equal(textOf(ordinaryAnchor), 'openWorkRecordComment', 'ordinary work record link must not be labeled as original plan')
  assert.ok(anchors.some(a => a.props.href === 'https://github.com/acme/alpha/pull/301'), 'links to execution PR')
  assert.ok(!anchors.some(a => String(a.props.href ?? '').startsWith('javascript:')), 'rejects non-http(s) URLs')
  const openPartBtn = allBy(tree, n => n.type === 'button' && String(n.props['aria-label'] ?? '').includes('sess-part'))[0]
  assert.ok(openPartBtn, 'participant row provides keyboard-accessible locate session button')
  openPartBtn.props.onClick()
  assert.deepEqual(opened, ['sess-part'])
})
test('board labels distinguish interruption, review and dependency from delivery in both locales', () => {
  const { PANEL_DICTS, statusBadgeOf, workTextOf } = loadFactory()
  for (const locale of ['zh', 'en']) {
    const t = key => PANEL_DICTS[locale][key]
    for (const status of ['settled', 'stopped', 'aborted', 'waiting-dependency']) {
      const badge = statusBadgeOf({ status }, t)
      assert.ok(textOf(badge))
      assert.doesNotMatch(badge.props.className, /badge-ok/)
      assert.doesNotMatch(textOf(badge), /完成|delivered/i)
    }
    for (const code of ['settled', 'stopped', 'aborted', 'awaiting-resubmission', 'fix-requested', 'in-review', 'passed', 'adjudication-required']) {
      const work = workTextOf({ currentWork: { code } }, t)
      assert.ok(work)
      assert.doesNotMatch(work, /已交付|delivered/i)
    }
    assert.match(workTextOf({ currentWork: { code: 'waiting-dependency', after: KEY + '#32' } }, t), /service-alpha#32/)
  }
})
