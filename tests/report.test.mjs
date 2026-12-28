// Unit tests for Ghost-Hive T52a: on-demand single-space work reports
// (Q80, Q83) - real-record statistics, strict space/time isolation, and a
// model summary that degrades without ever switching models.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSpaceReport, summarizeReport, buildReportPrompt, normalizeReportRange, REPORT_NOTICE, authorizeReportCaller, generateSpaceReport, ReportAccessError } from '../plugin/dsh-ghost-hive/lib/report.js'

const ALPHA_KEY = 'github.com/acme-org/service-alpha'
const BETA_KEY = 'github.com/acme-org/service-beta'
const SELECTION = { provider: 'hive-dispatch-mock', model: 'mock-b' }

const SPACES = [
  { id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false },
  { id: 'space-beta', name: 'Beta 空间', multiRepoMode: false },
]

function intake({ repoKey = ALPHA_KEY, number = 40, spaceId = 'space-alpha', activity = [], closed = false, closedAt = null } = {}) {
  return {
    id: `intake-${spaceId}-${number}`,
    spaceId,
    spaceName: spaceId === 'space-alpha' ? 'Alpha 空间' : 'Beta 空间',
    mainSessionId: `session-main-${spaceId}`,
    repoKey, host: 'github.com', owner: 'acme-org', repo: repoKey.split('/').pop(), number,
    url: `https://github.com/acme-org/x/issues/${number}`,
    title: `工单 ${number} @ ${spaceId}`,
    issueState: closed ? 'CLOSED' : 'OPEN',
    issueUpdatedAt: closedAt, issueClosedAt: closedAt, parentKey: null, bodyExcerpt: '正文',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T01:00:00.000Z', sessionId: `session-main-${spaceId}`, model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T02:00:00.000Z', sessionId: `session-main-${spaceId}`, model: null },
    activity,
    createdAt: '2026-12-21T01:00:00.000Z',
    updatedAt: '2026-12-21T03:00:00.000Z',
  }
}

function execution({ repoKey = ALPHA_KEY, number = 40, spaceId = 'space-alpha' } = {}) {
  return {
    id: `execution-${spaceId}-${number}`,
    spaceId, repoKey, number, issueKey: `${repoKey}#${number}`,
    sessionId: 'session-exec-alpha', status: 'settled',
    sessions: [
      { sessionId: 'session-exec-alpha', openedAt: '2026-12-21T04:30:00.000Z', reason: 'initial', replaces: null },
      { sessionId: 'session-exec-alpha-2', openedAt: '2026-12-21T08:30:00.000Z', reason: 'unrecoverable', replaces: 'session-exec-alpha' },
    ],
    compaction: { count: 1 },
    seats: [
      { id: 'seat-1', slotId: 'slot-1', status: 'held', deliveryId: 'delivery-1', acquiredAt: '2026-12-21T05:00:00.000Z', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null },
      { id: 'seat-2', slotId: 'slot-2', status: 'released', deliveryId: 'delivery-2', acquiredAt: '2026-12-21T08:30:00.000Z', releasedAt: '2026-12-21T09:00:00.000Z', releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 1, evidence: null },
    ],
    deliveries: [
      { id: 'delivery-1', sessionId: 'session-exec-alpha', requestedAt: '2026-12-21T05:00:10.000Z', acceptedAt: '2026-12-21T05:00:20.000Z', status: 'observed', endKind: 'completed', error: null },
      { id: 'delivery-2', sessionId: 'session-exec-alpha', requestedAt: '2026-12-21T06:00:00.000Z', acceptedAt: null, status: 'rejected', endKind: null, error: 'rejected' },
      { id: 'delivery-3', sessionId: 'session-exec-alpha', requestedAt: '2026-12-21T07:00:00.000Z', acceptedAt: null, status: 'unknown', endKind: null, error: 'unknown' },
    ],
  }
}

const FIXTURE = {
  spaces: SPACES,
  intakes: [
    intake({ activity: [
      { type: 'takeover', at: '2026-12-21T01:00:00.000Z' },
      { type: 'start-requested', at: '2026-12-21T02:00:00.000Z' },
      { type: 'progress-query', at: '2026-12-21T03:00:00.000Z' },
    ], closed: true, closedAt: '2026-12-21T04:00:00.000Z' }),
    // Same space, but its only activity is before the range (and one undated entry).
    intake({ number: 41, activity: [{ type: 'takeover', at: '2026-12-20T23:00:00.000Z' }, { type: 'progress-query', at: '' }] }),
    // Same issue number in ANOTHER space: must never enter the alpha report.
    intake({ repoKey: BETA_KEY, number: 40, spaceId: 'space-beta', activity: [{ type: 'progress-query', at: '2026-12-21T03:30:00.000Z' }] }),
  ],
  executions: [
    execution(),
    execution({ repoKey: BETA_KEY, number: 40, spaceId: 'space-beta' }),
  ],
}

const RANGE = { from: '2026-12-21T01:30:00.000Z', to: '2026-12-21T08:00:00.000Z' }

test('statistics come from real intake and native receipt events, bounded by the explicit range', () => {
  const report = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  assert.equal(report.space.id, 'space-alpha')
  assert.equal(report.range.endExclusive, true)
  assert.equal(report.totals.issues, 2)
  assert.equal(report.totals.issuesInRange, 1)
  assert.equal(report.totals.issuesWithoutActivity, 1)
  assert.equal(report.totals.closedIssues, 1)
  assert.equal(report.totals.startRequested, 1)
  // start-requested, progress-query, issue-closed, seat-held, delivery-observed,
  // delivery-rejected, delivery-unknown. Takeover (01:00) and the released seat
  // (09:00) are outside the range.
  assert.equal(report.totals.events, 7)
  assert.deepEqual(report.totals.lanes, { activity: 1, action: 2, major: 3, delivery: 1, system: 0 })
  assert.deepEqual(report.totals.deliveries, { accepted: 0, observed: 1, rejected: 1, unknown: 1 })
  assert.deepEqual(report.totals.seats, { held: 1, released: 0, duplicateReleases: 0 })
  assert.equal(report.issues.length, 1)
  const row = report.issues[0]
  assert.equal(row.issueKey, ALPHA_KEY + '#40')
  assert.equal(row.sessions, 2)
  assert.equal(row.compactions, 1)
  assert.equal(row.firstEventAt, '2026-12-21T02:00:00.000Z')
  assert.equal(row.lastEventAt, '2026-12-21T07:00:00.000Z')
  assert.equal(report.source.undatedEvents, 1)
})

test('another space is excluded and counted, never mixed into the selected report', () => {
  const alpha = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  assert.ok(alpha.issues.every(row => row.issueKey.startsWith(ALPHA_KEY + '#')))
  assert.ok(!JSON.stringify(alpha).includes('space-beta'))
  assert.deepEqual(alpha.source.excluded, { intakes: 1, executions: 1 })
  const beta = buildSpaceReport({ ...FIXTURE, spaceId: 'space-beta', ...RANGE })
  assert.ok(beta.issues.every(row => row.issueKey.startsWith(BETA_KEY + '#')))
  assert.equal(beta.totals.events, 5)
  assert.ok(!JSON.stringify(beta).includes('space-alpha'))
})

test('the range end is exclusive and an open range includes earlier and later events', () => {
  const boundary = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', from: '2026-12-21T01:30:00.000Z', to: '2026-12-21T05:00:00.000Z' })
  assert.equal(boundary.issues[0].lastEventAt, '2026-12-21T04:00:00.000Z')
  assert.equal(boundary.totals.seats.held, 0)
  const open = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha' })
  assert.equal(open.totals.seats.released, 1)
  assert.equal(open.totals.seats.duplicateReleases, 1)
  assert.ok(open.totals.events > boundary.totals.events)
})

test('unknown spaces and invalid ranges are rejected instead of producing an empty report', () => {
  assert.throws(() => buildSpaceReport({ ...FIXTURE, spaceId: 'space-missing' }), /空间不存在/)
  assert.throws(() => buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', from: 'not-a-time' }), /时间范围无效/)
  assert.throws(() => buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', from: '2026-12-22T00:00:00Z', to: '2026-12-21T00:00:00Z' }), /起始时间晚于结束时间/)
  assert.equal(normalizeReportRange({}).label, '不限 → 不限')
})

function makeLlm({ text = 'REPORT-OK：本阶段交付稳定。', error = null, finish = null } = {}) {
  const calls = []
  return {
    calls,
    async *stream(request) {
      calls.push(request)
      if (error) throw error
      if (finish) { yield { type: 'finish', reason: finish }; return }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

const userPrompt = call => call.messages.map(message => message.content.map(part => part.text ?? '').join('')).join('\n')

test('report summary uses the saved patrol effort', async () => {
  const stats = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  const llm = makeLlm()
  await summarizeReport({ stats, llm, selection: { ...SELECTION, reasoningEffort: 'high' } })
  assert.equal(llm.calls[0].reasoningEffort, 'high')
})

test('the summary uses exactly the explicit local selection and a single-space prompt', async () => {
  const stats = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  const llm = makeLlm()
  const result = await summarizeReport({ stats, llm, selection: SELECTION })
  assert.equal(result.status, 'online')
  assert.equal(result.summary, 'REPORT-OK：本阶段交付稳定。')
  assert.equal(result.notice, null)
  assert.equal(result.retryable, false)
  assert.deepEqual(result.model, SELECTION)
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, SELECTION.provider)
  assert.equal(llm.calls[0].model, SELECTION.model)
  assert.doesNotMatch(llm.calls[0].system, /Qwen4/i)
  const prompt = userPrompt(llm.calls[0])
  assert.match(prompt, /\[HIVE-REPORT space=space-alpha/)
  assert.ok(!prompt.includes('space-beta'))
})

test('a missing model or selection is unavailable with the exact notice, without throwing', async () => {
  const stats = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  for (const options of [{ llm: null, selection: SELECTION }, { llm: makeLlm(), selection: null }, { llm: makeLlm(), selection: { provider: 'p' } }]) {
    const result = await summarizeReport({ stats, ...options })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.summary, null)
    assert.equal(result.notice, '报告模型不可用，当前仅显示基础统计')
    assert.equal(result.notice, REPORT_NOTICE)
    assert.equal(result.retryable, true)
    assert.equal(options.llm?.calls.length ?? 0, 0)
  }
})

test('a failed summary keeps the statistics, hides the raw provider body and retries on the same model only', async () => {
  const stats = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  const snapshot = structuredClone(stats)
  const llm = makeLlm({ error: Object.assign(new Error('raw provider body sentinel'), { code: 'HTTP_500', status: 500 }) })
  const first = await summarizeReport({ stats, llm, selection: SELECTION })
  assert.equal(first.status, 'unavailable')
  assert.equal(first.notice, REPORT_NOTICE)
  assert.equal(first.error.code, 'HTTP_500')
  assert.ok(!JSON.stringify(first).includes('raw provider body sentinel'))
  const second = await summarizeReport({ stats, llm, selection: SELECTION })
  assert.equal(second.status, 'unavailable')
  assert.deepEqual(stats, snapshot)
  assert.equal(llm.calls.length, 2)
  assert.ok(llm.calls.every(call => call.provider === SELECTION.provider && call.model === SELECTION.model))
})

test('a stream-level failure or empty answer is unavailable, never a silent success', async () => {
  const stats = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  const streamError = await summarizeReport({ stats, llm: makeLlm({ finish: { kind: 'error', failure: { code: 'RATE_LIMIT' } } }), selection: SELECTION })
  assert.equal(streamError.status, 'unavailable')
  assert.equal(streamError.error.code, 'RATE_LIMIT')
  const empty = await summarizeReport({ stats, llm: makeLlm({ text: '' }), selection: SELECTION })
  assert.equal(empty.status, 'unavailable')
  assert.equal(empty.error.code, 'invalid-response')
})


// ---- caller authorization (reuses #19/#27 identity rules) --------------------

const ACCESS_SPACES = [
  { id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId: 'ws-alpha', workspacePath: '/repo/alpha' } },
  { id: 'space-beta', name: 'Beta 空间', multiRepoMode: false, repo: null },
]
const ACCESS_REGISTRY = { get: id => (id === 'ws-alpha' ? { id: 'ws-alpha', path: '/repo/alpha', sessionIds: ['session-member', 'session-main'] } : undefined) }
const agentFixture = (sessionId, { cwd = '/repo/alpha', parentSession = null, origin = 'user', delegationDepth = 0 } = {}) => ({
  session: { id: sessionId, header: { cwd, parentSession, origin, delegationDepth } },
})
const authorize = (overrides = {}) => authorizeReportCaller({ spaceId: 'space-alpha', agent: agentFixture('session-member'), spaces: ACCESS_SPACES, workspaceRegistry: ACCESS_REGISTRY, intakes: [], executions: [], ...overrides })

test('a native workspace member of the selected space is authorized', () => {
  const access = authorize()
  assert.equal(access.space.id, 'space-alpha')
  assert.equal(access.via, 'workspace')
  assert.equal(access.workspaceId, 'ws-alpha')
})

test('a workspace member whose cwd is outside the bound workspace is refused', () => {
  assert.throws(() => authorize({ agent: agentFixture('session-member', { cwd: '/repo/elsewhere' }) }), error => error instanceof ReportAccessError && error.code === 'SPACE_ACCESS_DENIED')
  assert.throws(() => authorize({ agent: agentFixture('session-member', { cwd: null }) }), error => error.code === 'SPACE_ACCESS_DENIED')
})

test('a subagent or side session is refused even when its workspace contains the session', () => {
  assert.throws(() => authorize({ agent: agentFixture('session-member', { parentSession: 'session-main' }) }), error => error.code === 'MAIN_SESSION_REQUIRED')
  assert.throws(() => authorize({ agent: agentFixture('session-member', { origin: 'subagent' }) }), error => error.code === 'MAIN_SESSION_REQUIRED')
})

test('the recorded space main session and a registered execution session are authorized without workspace cwd', () => {
  const main = authorize({ agent: agentFixture('session-main', { cwd: '/somewhere/else' }), intakes: [{ spaceId: 'space-alpha', mainSessionId: 'session-main' }] })
  assert.equal(main.via, 'main-session')
  const execution = authorize({ agent: agentFixture('session-exec', { cwd: '/worktrees/issue-69' }), executions: [{ spaceId: 'space-alpha', issueKey: ALPHA_KEY + '#40', sessionId: 'session-exec', sessions: [{ sessionId: 'session-exec' }] }] })
  assert.equal(execution.via, 'execution')
  assert.equal(execution.issueKey, ALPHA_KEY + '#40')
})

test('a guessed other space id is denied before any statistics are built or a model is called', async () => {
  assert.throws(() => authorize({ spaceId: 'space-beta' }), error => error.code === 'SPACE_ACCESS_DENIED')
  assert.throws(() => authorize({ spaceId: 'space-missing' }), error => error.code === 'SPACE_NOT_FOUND')
  const calls = { built: 0, summarized: 0 }
  await assert.rejects(generateSpaceReport({
    spaceId: 'space-beta',
    agent: agentFixture('session-member'),
    spaces: ACCESS_SPACES,
    workspaceRegistry: ACCESS_REGISTRY,
    buildStats: () => { calls.built += 1; return {} },
    summarize: async () => { calls.summarized += 1; return {} },
  }), error => error.code === 'SPACE_ACCESS_DENIED')
  assert.deepEqual(calls, { built: 0, summarized: 0 })
})

test('an authorized call builds statistics for only that space and reuses one explicit model', async () => {
  const seen = []
  const result = await generateSpaceReport({
    spaceId: 'space-alpha',
    agent: agentFixture('session-member'),
    spaces: ACCESS_SPACES,
    workspaceRegistry: ACCESS_REGISTRY,
    llm: makeLlm(),
    selection: SELECTION,
    buildStats: input => { seen.push(input.spaces.map(space => space.id)); return { space: input.spaces[0] } },
    summarize: async ({ stats, selection }) => ({ status: 'online', stats, model: selection, summary: 'ok' }),
  })
  assert.deepEqual(seen, [['space-alpha']])
  assert.equal(result.access.via, 'workspace')
  assert.deepEqual(result.summary.model, SELECTION)
})

test('the prompt is bounded even for a large report', () => {
  const stats = buildSpaceReport({ ...FIXTURE, spaceId: 'space-alpha', ...RANGE })
  stats.issues = Array.from({ length: 100 }, (_, index) => ({ ...stats.issues[0], issueKey: ALPHA_KEY + '#' + index, title: 'x'.repeat(200) }))
  assert.ok(buildReportPrompt(stats, 2000).length <= 2000)
})
