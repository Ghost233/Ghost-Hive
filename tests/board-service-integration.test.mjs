import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { openParticipationStore } from '../plugin/dsh-ghost-hive/lib/participation.js'
import { openWorkRecordStore } from '../plugin/dsh-ghost-hive/lib/work-record/store.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch {
        return nextResolve(specifier, { ...context, parentURL: hostAnchor })
      }
    }
    return nextResolve(specifier, context)
  },
})
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

const KEY = 'github.com/acme/alpha'
const ISSUE_KEY = `${KEY}#273`
const NOW_ISO = '2026-12-29T05:00:00.000Z'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hive-board-273-'))
}

function makeWorkRecord({ workKey, spaceId, issueKey = ISSUE_KEY, status = 'verified', title = '阶段记录', summary = '已完成调查', nextSteps = [], blockers = [], receiptUrl = null }) {
  const prefix = `### ${title}\n\n${summary}`
  const markdown = `${prefix}\n<!-- ghost-hive-work-record v1 issue=${issueKey} key=${workKey} content=${'a'.repeat(64)} -->\n`
  return {
    workKey,
    issueKey,
    spaceId,
    ref: { host: 'github.com', owner: 'acme', repo: 'alpha', number: 273, repoKey: KEY, key: issueKey, url: `https://github.com/acme/alpha/issues/273` },
    role: 'executor',
    kind: 'progress',
    title,
    summary,
    nextSteps,
    blockers,
    evidence: receiptUrl ? [{ label: '原始计划评论', url: receiptUrl }] : [],
    status,
    receipt: receiptUrl ? { commentId: '100', url: receiptUrl } : null,
    markdown,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  }
}

function makeServiceFixture({ tmpDir, visibleSpaces, intakes, executions, reviews = [], executionPrs = [], participationStore, workRecordStore, agentsMap, capacityService = null, exclusiveResourceStore = null }) {
  const store = {
    listSpaces: () => visibleSpaces,
    getSpace: id => visibleSpaces.find(s => s.id === id) ?? null,
    findBinding: () => null,
  }
  const intakeStore = { listTakeovers: () => intakes }
  const executionStore = { list: () => executions }
  const reviewStore = { list: () => reviews }
  const executionPrStore = { list: () => executionPrs }
  const workspaceRegistry = { list: () => [{ id: 'ws-a', title: 'Alpha', sessionIds: ['sess-main-a'] }] }
  const ctx = {
    reflect: { provide: () => {}, set: () => {} },
    root: { scope: { dispose: () => {} } },
    scope: { effect: fn => fn?.() },
    provide: () => {},
    on: () => {},
    effect: () => () => {},
    get(name) {
      if (name === 'agents') {
        return {
          list: () => [...agentsMap.values()],
          get: id => agentsMap.get(id) ?? null,
        }
      }
      if (name === 'sessionController') {
        return { list: async () => ({ items: [] }) }
      }
      return null
    },
  }
  return new HiveRemoteService(ctx, {
    store,
    workspaceRegistry,
    intakeStore,
    executionStore,
    reviewStore,
    executionPrStore,
    participationStore,
    exclusiveResourceStore,
    workRecordStore,
    capacityService,
    canActSpace: id => id === 'sp-a',
  })
}

test('HiveRemoteService board and taskDetail connect real participation, work-record, PR and review stores with strict space isolation', async () => {
  const tmpDir = makeTmpDir()
  try {
    const participationStore = openParticipationStore(path.join(tmpDir, 'participations.json'))
    const workRecordStore = openWorkRecordStore(path.join(tmpDir, 'work-records.json'))

    // Space A (visible) participation with one formal participant, one dispatch-unknown participant, one temporary helper.
    participationStore.saveIssue({
      issueKey: ISSUE_KEY,
      repoKey: KEY,
      number: 273,
      spaceId: 'sp-a',
      primaryExecutorSessionId: 'sess-exec-a',
      updatedAt: NOW_ISO,
      assignments: [
        {
          assignmentId: 'pa-0000000000000001',
          sessionId: 'sess-part-a',
          workspaceId: 'ws-a',
          summaryOwnerSessionId: null,
          label: '前端验收',
          kind: 'participant',
          stepIds: ['s1'],
          apps: ['web'],
          contextMode: 'isolated',
          continuityReason: null,
          assignedBySessionId: 'sess-exec-a',
          assignedByRole: 'executor',
          assignedAt: NOW_ISO,
          status: 'reported',
          delivery: { requestId: 'req-1', status: 'delivered', deliveredAt: NOW_ISO, confirmedBy: 'prompt-accepted', userSeq: 1, error: null },
          receipts: { secretReceipt: { payloadDigest: 'must-not-leak' } },
          lastReport: {
            reportedBySessionId: 'sess-part-a',
            reportedByKind: 'participant',
            reportedAt: NOW_ISO,
            receiptId: 'rcpt-1',
            steps: [{ id: 's1', status: 'completed', note: 'done' }],
            summary: '已完成看板核对',
            evidence: [{ label: 'PR', url: 'https://github.com/acme/alpha/pull/301' }],
            commentDigest: 'd1',
            commentUrl: 'https://github.com/acme/alpha/issues/273#issuecomment-501',
          },
        },
        {
          assignmentId: 'pa-0000000000000002',
          sessionId: 'sess-part-unknown',
          workspaceId: 'ws-a',
          summaryOwnerSessionId: null,
          label: '真机验证',
          kind: 'participant',
          stepIds: ['s2'],
          apps: ['ios'],
          contextMode: 'isolated',
          continuityReason: null,
          assignedBySessionId: 'sess-exec-a',
          assignedByRole: 'executor',
          assignedAt: NOW_ISO,
          status: 'dispatch-unknown',
          delivery: { requestId: 'req-2', status: 'delivery-unknown', deliveredAt: null, confirmedBy: null, userSeq: null, error: 'timeout' },
          receipts: {},
          lastReport: null,
        },
        {
          assignmentId: 'pa-0000000000000003',
          sessionId: null,
          workspaceId: null,
          summaryOwnerSessionId: 'sess-exec-a',
          label: '检索助手',
          kind: 'temporary_helper',
          stepIds: ['s3'],
          apps: [],
          contextMode: 'isolated',
          continuityReason: null,
          assignedBySessionId: 'sess-exec-a',
          assignedByRole: 'executor',
          assignedAt: NOW_ISO,
          status: 'assigned',
          delivery: { requestId: null, status: 'lead-managed', deliveredAt: NOW_ISO, confirmedBy: 'lead-summary', userSeq: null, error: null },
          receipts: {},
          lastReport: null,
        },
      ],
    })

    // Work records: one in sp-a (visible), one in sp-hidden (must never leak).
    workRecordStore.save(makeWorkRecord({
      workKey: 'wr-0000000000000001',
      spaceId: 'sp-a',
      status: 'verified',
      title: '计划与下一步',
      summary: '已完成看板接入准备',
      nextSteps: ['等待真机验证回报'],
      blockers: ['真机尚未释放'],
      receiptUrl: 'https://github.com/acme/alpha/issues/273#issuecomment-500',
    }))
    workRecordStore.save(makeWorkRecord({
      workKey: 'wr-0000000000000002',
      spaceId: 'sp-hidden',
      status: 'deferred',
      title: '隐藏空间记录',
      summary: '不能泄露给 sp-a',
      nextSteps: ['HIDDEN_NEXT_STEP'],
    }))

    const visibleSpaces = [{ id: 'sp-a', name: 'Alpha Space', multiRepoMode: false, repo: { workspaceId: 'ws-a', repoName: 'alpha' } }]
    const intakes = [
      {
        id: 'i-a', spaceId: 'sp-a', spaceName: 'Alpha Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 273, title: '看板按工单展示', url: 'https://github.com/acme/alpha/issues/273', issueState: 'OPEN',
        mainSessionId: 'sess-main-a',
        bodyExcerpt: '## 验收标准\n- [x] 第一项\n- [ ] 第二项\n',
        plan: { generatedAt: NOW_ISO, scope: 'single', items: [{ key: ISSUE_KEY, repoKey: KEY, number: 273, title: '看板按工单展示', included: true, executableScope: 'ready' }] },
        queue: { ready: true, blockers: [] },
        takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-a' },
        activity: [{ type: 'takeover', at: NOW_ISO, sessionId: 'sess-main-a' }],
      },
      {
        id: 'i-hidden', spaceId: 'sp-hidden', spaceName: 'Hidden Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 273, title: '隐藏同号单', url: 'https://github.com/acme/alpha/issues/273', issueState: 'OPEN',
        mainSessionId: 'sess-main-hidden',
      },
      {
        id: 'i-hidden-only', spaceId: 'sp-hidden', spaceName: 'Hidden Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 999, title: '仅隐藏空间可见', url: 'https://github.com/acme/alpha/issues/999', issueState: 'OPEN',
        mainSessionId: 'sess-main-hidden',
      },
    ]
    const executions = [
      {
        id: 'e-hidden', spaceId: 'sp-hidden', repoKey: KEY, number: 273, issueKey: ISSUE_KEY,
        status: 'active', branch: 'hidden/branch', worktreePath: '/tmp/hidden',
        sessionId: 'sess-exec-hidden', sessions: [{ sessionId: 'sess-exec-hidden', reason: 'initial' }],
        seats: [{ id: 's-h', status: 'held', acquiredAt: NOW_ISO }],
      },
      {
        id: 'e-a', spaceId: 'sp-a', repoKey: KEY, number: 273, issueKey: ISSUE_KEY,
        status: 'active', branch: 'issue/273', worktreePath: '/tmp/wt-273',
        sessionId: 'sess-exec-a', sessions: [{ sessionId: 'sess-exec-a', reason: 'initial' }],
        seats: [{ id: 's-a', status: 'held', acquiredAt: NOW_ISO }],
      },
    ]
    const executionPrs = [
      { id: 'epr-a', spaceId: 'sp-a', issueKey: ISSUE_KEY, status: 'created', branch: 'issue/273', candidateCommit: '1'.repeat(40), reviewId: 'rv-a', verification: { number: 301, url: 'https://github.com/acme/alpha/pull/301', headSha: '1'.repeat(40) } },
      { id: 'epr-hidden', spaceId: 'sp-hidden', issueKey: ISSUE_KEY, status: 'created', branch: 'hidden/branch', candidateCommit: '9'.repeat(40), verification: { number: 999, url: 'https://github.com/acme/alpha/pull/999', headSha: '9'.repeat(40) } },
    ]
    const reviews = [
      { id: 'rv-a', spaceId: 'sp-a', issueKey: ISSUE_KEY, status: 'changes-requested', currentCandidate: { commit: '1'.repeat(40) }, rounds: [{ round: 1, verdict: 'fail', candidateCommit: '1'.repeat(40), findings: [{ id: 'f1', summary: '缺少口径说明' }], tests: [{ command: 'node --test', exitCode: 1, summary: 'fail' }] }] },
      { id: 'rv-hidden', spaceId: 'sp-hidden', issueKey: ISSUE_KEY, status: 'passed', currentCandidate: { commit: '9'.repeat(40) }, rounds: [{ round: 1, verdict: 'pass', candidateCommit: '9'.repeat(40), findings: [], tests: [{ command: 'ok', exitCode: 0 }] }] },
    ]
    const agentsMap = new Map([
      ['sess-exec-a', { status: 'running', model: { current: () => ({ model: 'model-exec' }) } }],
      ['sess-part-a', { status: 'idle', model: { current: () => ({ model: 'model-part' }) } }],
    ])

    const service = makeServiceFixture({ tmpDir, visibleSpaces, intakes, executions, reviews, executionPrs, participationStore, workRecordStore, agentsMap })

    // 1. board()
    const board = service.board()
    assert.equal(board.rows.length, 1, 'hidden space intakes must not appear on board')
    const row = board.rows[0]
    assert.equal(row.spaceId, 'sp-a')
    assert.equal(row.participation.formalTotal, 2, 'formal participants exclude temporary helper')
    assert.equal(row.participation.temporaryHelpers, 1)
    assert.equal(row.participation.dispatchUnknown, 1)
    assert.equal(row.participation.reported, 1)
    assert.equal(row.participation.participants.find(p => p.sessionId === 'sess-part-a')?.model, 'model-part', 'live participant model wired from agents')
    assert.equal(row.participation.participants.find(p => p.sessionId === 'sess-part-a')?.sessionStatus, 'idle')
    assert.equal(row.document.checklist.checkedCount, 1)
    assert.equal(row.document.checklist.totalCount, 2)
    assert.equal(row.document.checklist.representsCompletion, false)
    assert.equal(row.delivery.prNumber, 301)
    assert.equal(row.delivery.reviewVerdict, 'fail')
    assert.ok(board.countBasis.checklist.includes('不代表业务完成度'))

    // 2. taskDetail() for visible issue picks sp-a ONLY (not hidden execution placed earlier in array!)
    const detail = await service.taskDetail(KEY, 273)
    assert.equal(detail.spaceId, 'sp-a')
    assert.equal(detail.workspace.branch, 'issue/273', 'must scope execution by spaceId, never pick hidden space first')
    assert.equal(detail.runtimeState.seat, 'held')
    assert.equal(detail.runtimeState.sessionStatus, 'running')
    assert.equal(detail.document.checklist.checkedCount, 1)
    assert.equal(detail.document.checklist.totalCount, 2)
    assert.equal(detail.document.checklist.representsCompletion, false)
    assert.equal(detail.plan.originalPlan.commentUrl, 'https://github.com/acme/alpha/issues/273#issuecomment-501')
    assert.equal(detail.participation.formalTotal, 2)
    assert.equal(detail.participation.temporaryHelpers, 1)
    assert.ok(detail.participation.missingStepIds.includes('s2'))
    assert.ok(!JSON.stringify(detail).includes('must-not-leak'), 'raw receipts must never be exposed')
    assert.ok(!JSON.stringify(detail).includes('HIDDEN_NEXT_STEP'), 'hidden space work records must never leak')
    assert.ok(!JSON.stringify(detail).includes('hidden/branch'), 'hidden space execution must never leak')
    assert.ok(detail.nextSteps.some(s => s.text === '等待真机验证回报' && s.source === 'work-record'))
    assert.ok(detail.collaborators.entries.some(e => e.sessionId === 'sess-part-a' && e.roles.includes('participant')))
    assert.ok(!detail.collaborators.entries.some(e => e.sessionId === 'sess-exec-hidden'))

    // 3. taskDetail() refuses issue belonging only to hidden space
    await assert.rejects(() => service.taskDetail(KEY, 999), /尚未被 Hive 接管|不可见|无权/)

    // 4. taskDetail() refuses unscoped execution (missing spaceId) and keeps plan comment scoped to sp-a
    const unscopedIssueKey = `${KEY}#274`
    const unscopedIntakes = [
      {
        id: 'i-274', spaceId: 'sp-a', spaceName: 'Alpha Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 274, title: '无空间归属执行记录', url: 'https://github.com/acme/alpha/issues/274', issueState: 'OPEN',
        mainSessionId: 'sess-main-a',
        plan: { generatedAt: NOW_ISO, scope: 'single', items: [{ key: unscopedIssueKey, repoKey: KEY, number: 274, title: '274', included: true, executableScope: 'ready' }] },
        takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-a' },
      },
    ]
    const unscopedExecutions = [
      {
        id: 'e-unscoped', spaceId: null, repoKey: KEY, number: 274, issueKey: unscopedIssueKey,
        status: 'active', branch: 'leak/branch', worktreePath: '/tmp/leak',
        sessionId: 'sess-leak', sessions: [{ sessionId: 'sess-leak', reason: 'initial' }],
        seats: [{ id: 's-l', status: 'held', acquiredAt: NOW_ISO }],
      },
    ]
    workRecordStore.save({
      ...makeWorkRecord({
        workKey: 'wr-0000000000000010',
        spaceId: 'sp-a',
        issueKey: unscopedIssueKey,
        status: 'verified',
        title: '普通记录',
        summary: '普通评论',
        receiptUrl: 'https://github.com/acme/alpha/issues/274#issuecomment-700',
      }),
      ref: { host: 'github.com', owner: 'acme', repo: 'alpha', number: 274, repoKey: KEY, key: unscopedIssueKey, url: 'https://github.com/acme/alpha/issues/274' },
      kind: 'note',
      node: 'execution',
    })
    const unscopedService = makeServiceFixture({
      tmpDir, visibleSpaces, intakes: unscopedIntakes, executions: unscopedExecutions,
      reviews: [], executionPrs: [], participationStore, workRecordStore, agentsMap,
    })
    const unscopedDetail = await unscopedService.taskDetail(KEY, 274)
    assert.equal(unscopedDetail.workspace, null, 'unscoped execution without spaceId must never be exposed')
    assert.equal(unscopedDetail.runtimeState.branch, null)
    assert.equal(unscopedDetail.runtimeState.sessionId, null)
    assert.equal(unscopedDetail.plan.originalPlan.commentUrl, null, 'ordinary work record comment must not become originalPlan.commentUrl')
    assert.equal(unscopedDetail.plan.originalPlan.issueUrl, 'https://github.com/acme/alpha/issues/274')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('HiveRemoteService taskDetail prefers visible space on same key, resolves verifiable archived space alone, and refuses other hidden spaces', async () => {
  const tmpDir = makeTmpDir()
  try {
    const participationStore = openParticipationStore(path.join(tmpDir, 'participations.json'))
    const workRecordStore = openWorkRecordStore(path.join(tmpDir, 'work-records.json'))
    const visibleSpace = { id: 'sp-a', name: 'Alpha Space', multiRepoMode: false, lifecycle: { state: 'active', since: NOW_ISO, reason: null } }
    const archivedSpace = { id: 'sp-arch', name: 'Archived Space', multiRepoMode: false, lifecycle: { state: 'archived', since: NOW_ISO, reason: 'done' } }
    const hiddenUnverified = { id: 'sp-hidden-active', name: 'Hidden Active', multiRepoMode: false, lifecycle: { state: 'active', since: NOW_ISO, reason: null } }
    const allSpaces = [visibleSpace, archivedSpace, hiddenUnverified]
    const store = {
      listSpaces: ({ includeArchived = false } = {}) => includeArchived ? allSpaces : [visibleSpace],
      getSpace: id => allSpaces.find(s => s.id === id) ?? null,
      findBinding: () => null,
    }
    const intakes = [
      {
        id: 'i-arch-dup', spaceId: 'sp-arch', spaceName: 'Archived Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 273, title: 'ARCHIVED_DUP_TITLE', url: 'https://github.com/acme/alpha/issues/273', issueState: 'OPEN',
        mainSessionId: 'sess-main-arch', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-arch' },
      },
      {
        id: 'i-vis-dup', spaceId: 'sp-a', spaceName: 'Alpha Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 273, title: 'VISIBLE_TITLE', url: 'https://github.com/acme/alpha/issues/273', issueState: 'OPEN',
        mainSessionId: 'sess-main-a', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-a' },
      },
      {
        id: 'i-arch-only', spaceId: 'sp-arch', spaceName: 'Archived Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 275, title: 'ARCHIVED_ONLY_TITLE', url: 'https://github.com/acme/alpha/issues/275', issueState: 'OPEN',
        mainSessionId: 'sess-main-arch', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-arch' },
      },
      {
        id: 'i-hidden-unverified', spaceId: 'sp-hidden-active', spaceName: 'Hidden Active', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 276, title: 'HIDDEN_UNVERIFIED_TITLE', url: 'https://github.com/acme/alpha/issues/276', issueState: 'OPEN',
        mainSessionId: 'sess-main-h', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-h' },
      },
      {
        id: 'i-hidden-missing', spaceId: 'sp-ghost', spaceName: 'Ghost', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 999, title: 'GHOST_TITLE', url: 'https://github.com/acme/alpha/issues/999', issueState: 'OPEN',
        mainSessionId: 'sess-main-g', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-g' },
      },
    ]
    const executions = [
      { id: 'e-arch-dup', spaceId: 'sp-arch', repoKey: KEY, number: 273, issueKey: ISSUE_KEY, status: 'active', branch: 'arch/dup', sessionId: 'sess-exec-arch-dup', sessions: [{ sessionId: 'sess-exec-arch-dup', reason: 'initial' }], seats: [{ id: 's-1', status: 'held', acquiredAt: NOW_ISO }] },
      { id: 'e-vis-dup', spaceId: 'sp-a', repoKey: KEY, number: 273, issueKey: ISSUE_KEY, status: 'active', branch: 'vis/273', sessionId: 'sess-exec-vis', sessions: [{ sessionId: 'sess-exec-vis', reason: 'initial' }], seats: [{ id: 's-2', status: 'held', acquiredAt: NOW_ISO }] },
      { id: 'e-arch-only', spaceId: 'sp-arch', repoKey: KEY, number: 275, issueKey: `${KEY}#275`, status: 'settled', branch: 'arch/275', sessionId: 'sess-exec-arch-only', sessions: [{ sessionId: 'sess-exec-arch-only', reason: 'initial' }], seats: [{ id: 's-3', status: 'released', acquiredAt: NOW_ISO, releasedAt: NOW_ISO }] },
    ]
    workRecordStore.save(makeWorkRecord({ workKey: 'wr-0000000000000021', spaceId: 'sp-a', status: 'verified', title: '可见记录', summary: 'VISIBLE_WR' }))
    workRecordStore.save(makeWorkRecord({ workKey: 'wr-0000000000000022', spaceId: 'sp-arch', status: 'verified', title: '归档记录', summary: 'ARCHIVED_WR' }))

    const ctx = {
      reflect: { provide: () => {}, set: () => {} },
      root: { scope: { dispose: () => {} } },
      scope: { effect: fn => fn?.() },
      provide: () => {}, on: () => {}, effect: () => () => {},
      get: name => name === 'sessionController' ? { list: async () => ({ items: [] }) } : null,
    }
    const service = new HiveRemoteService(ctx, {
      store,
      workspaceRegistry: { list: () => [] },
      intakeStore: { listTakeovers: () => intakes },
      executionStore: { list: () => executions },
      participationStore,
      workRecordStore,
    })

    // Same key exists in both sp-a (visible) and sp-arch (archived) -> visible wins without cross-space stitching.
    const dupDetail = await service.taskDetail(KEY, 273)
    assert.equal(dupDetail.spaceId, 'sp-a')
    assert.equal(dupDetail.title, 'VISIBLE_TITLE')
    assert.equal(dupDetail.workspace.branch, 'vis/273')
    assert.doesNotMatch(JSON.stringify(dupDetail), /ARCHIVED_DUP_TITLE|arch\/dup|ARCHIVED_WR|sess-exec-arch-dup/)

    // Verifiable archived-only key still resolves cleanly and stays scoped to sp-arch.
    const archDetail = await service.taskDetail(KEY, 275)
    assert.equal(archDetail.spaceId, 'sp-arch')
    assert.equal(archDetail.title, 'ARCHIVED_ONLY_TITLE')
    assert.equal(archDetail.workspace.branch, 'arch/275')
    assert.doesNotMatch(JSON.stringify(archDetail), /"sp-a"|VISIBLE_TITLE|VISIBLE_WR|sess-exec-vis/)

    // Non-archived hidden space and unverified/missing space remain rejected.
    await assert.rejects(() => service.taskDetail(KEY, 276), /尚未被 Hive 接管|不可见|无权/)
    await assert.rejects(() => service.taskDetail(KEY, 999), /尚未被 Hive 接管|不可见|无权/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('HiveRemoteService board and inbox handle capacity snapshot failure without losing participant/device holds or leaking hidden spaces', async () => {
  const tmpDir = makeTmpDir()
  try {
    const participationStore = openParticipationStore(path.join(tmpDir, 'participations.json'))
    const workRecordStore = openWorkRecordStore(path.join(tmpDir, 'work-records.json'))
    const hiddenKey = 'github.com/acme/hidden#99'
    const visibleSpaces = [{ id: 'sp-a', name: 'Alpha Space', multiRepoMode: false }]
    const intakes = [
      {
        id: 'i-a', spaceId: 'sp-a', spaceName: 'Alpha Space', repoKey: KEY, host: 'github.com', owner: 'acme', repo: 'alpha',
        number: 273, title: '可见工单', url: 'https://github.com/acme/alpha/issues/273', issueState: 'OPEN',
        mainSessionId: 'sess-main-a', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-a' },
      },
      {
        id: 'i-h', spaceId: 'sp-hidden', spaceName: 'Hidden Space', repoKey: 'github.com/acme/hidden', host: 'github.com', owner: 'acme', repo: 'hidden',
        number: 99, title: 'SECRET_TITLE', url: 'https://github.com/acme/hidden/issues/99', issueState: 'OPEN',
        mainSessionId: 'sess-main-h', takeover: { takenOverAt: NOW_ISO, sessionId: 'sess-main-h' },
      },
    ]
    const executions = [
      {
        id: 'e-a', spaceId: 'sp-a', repoKey: KEY, number: 273, issueKey: ISSUE_KEY,
        status: 'active', sessionId: 'sess-shared', sessions: [{ sessionId: 'sess-shared', reason: 'initial' }],
        seats: [{ id: 's-a', status: 'held', acquiredAt: NOW_ISO }],
      },
    ]
    participationStore.saveIssue({
      issueKey: ISSUE_KEY, repoKey: KEY, number: 273, spaceId: 'sp-a', primaryExecutorSessionId: 'sess-shared', updatedAt: NOW_ISO,
      assignments: [
        { assignmentId: 'pa-0000000000000011', sessionId: 'sess-shared', label: '共享', kind: 'participant', contextMode: 'isolated', stepIds: ['s1'], status: 'assigned', delivery: { status: 'delivered' }, receipts: {} },
      ],
    })
    participationStore.saveIssue({
      issueKey: hiddenKey, repoKey: 'github.com/acme/hidden', number: 99, spaceId: 'sp-hidden', primaryExecutorSessionId: 'sess-exec-h', updatedAt: NOW_ISO,
      assignments: [
        { assignmentId: 'pa-0000000000000012', sessionId: 'sess-hidden-part', label: 'HIDDEN_ACT', kind: 'participant', contextMode: 'isolated', stepIds: ['s1'], status: 'assigned', delivery: { status: 'delivered' }, receipts: {} },
        { assignmentId: 'pa-0000000000000013', sessionId: 'sess-hidden-dev', label: 'HIDDEN_DEV', kind: 'participant', contextMode: 'isolated', stepIds: ['s2'], status: 'reported', delivery: { status: 'delivered' }, receipts: {} },
      ],
    })
    const brokenCap = {
      backfill: { snapshot() { throw new Error('snapshot boom') } },
      resources: {},
    }
    const resourceStore = {
      listActive: () => [
        { status: 'held', holdState: 'manual-hold', spaceId: 'sp-hidden', issueKey: hiddenKey, sessionId: 'sess-hidden-dev', ownerKind: 'participant', assignmentId: 'pa-0000000000000013', resourceIds: ['ios:secret-phone'] },
      ],
    }
    const agentsMap = new Map()

    // 1) Snapshot throws, resource store readable -> exact globally deduplicated count (3), zero hidden detail leakage.
    const withResources = makeServiceFixture({ tmpDir, visibleSpaces, intakes, executions, participationStore, workRecordStore, agentsMap, capacityService: brokenCap, exclusiveResourceStore: resourceStore })
    const b1 = withResources.board()
    assert.equal(b1.metrics.occupancy.source, 'seats')
    assert.equal(b1.metrics.occupancy.occupied, 3)
    assert.equal(b1.metrics.occupancy.capacity, null)
    assert.equal(b1.rows.length, 1)
    assert.doesNotMatch(JSON.stringify(b1), /sp-hidden|SECRET_TITLE|HIDDEN_ACT|HIDDEN_DEV|sess-hidden|secret-phone/)
    const inbox1 = withResources.inbox()
    assert.ok(inbox1.events.every(e => e.waiting === null))

    // 2) Snapshot throws and exclusiveResourceStore absent while resources enabled -> fail closed to unknown (never show reported device holder as free).
    const withoutResources = makeServiceFixture({ tmpDir, visibleSpaces, intakes, executions, participationStore, workRecordStore, agentsMap, capacityService: brokenCap })
    const b2 = withoutResources.board()
    assert.equal(b2.metrics.occupancy.source, 'unknown')
    assert.equal(b2.metrics.occupancy.occupied, null)
    assert.doesNotMatch(JSON.stringify(b2), /sp-hidden|SECRET_TITLE|HIDDEN_ACT|HIDDEN_DEV|sess-hidden|secret-phone/)

    // 3) Snapshot throws and resource store throws -> unknown.
    const badResources = makeServiceFixture({ tmpDir, visibleSpaces, intakes, executions, participationStore, workRecordStore, agentsMap, capacityService: brokenCap, exclusiveResourceStore: { listActive() { throw new Error('res boom') } } })
    const b3 = badResources.board()
    assert.equal(b3.metrics.occupancy.source, 'unknown')
    assert.equal(b3.metrics.occupancy.occupied, null)

    // 4) Snapshot throws and participationStore throws -> unknown.
    const badPart = makeServiceFixture({ tmpDir, visibleSpaces, intakes, executions, participationStore: { listIssues() { throw new Error('part boom') } }, workRecordStore, agentsMap, capacityService: brokenCap, exclusiveResourceStore: resourceStore })
    const b4 = badPart.board()
    assert.equal(b4.metrics.occupancy.source, 'unknown')
    assert.equal(b4.metrics.occupancy.occupied, null)

    // 5) Healthy snapshot keeps priority over fallback.
    const healthyCap = { backfill: { snapshot: () => ({ capacity: 6, occupied: 4, paused: false }) }, resources: {} }
    const healthy = makeServiceFixture({ tmpDir, visibleSpaces, intakes, executions, participationStore, workRecordStore, agentsMap, capacityService: healthyCap })
    const b5 = healthy.board()
    assert.deepEqual(b5.metrics.occupancy, { occupied: 4, capacity: 6, paused: false, source: 'capacity' })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
