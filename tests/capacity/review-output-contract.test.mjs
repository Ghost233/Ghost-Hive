import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

// Resolve DSH 0.4.0-rc.1 peer packages from the installed Host checkout so the
// test executes the real apply entry and real tool output validation pipeline.
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})

const { ToolOutputError, validateJsonSchemaValue } = await import('@deepseek-ai/dsh-tools')
const { deepFreeze, snapshotJsonValue } = await import('@deepseek-ai/dsh-util-values')
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
const { getHostEntry } = await import('../../plugin/dsh-ghost-hive/lib/host-registry.js')
const { parseIssueReference } = await import('../../plugin/dsh-ghost-hive/lib/github-issue.js')

const OWNER = 'acme'
const REPO = 'fixture-repo'
const AXES = Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(k => [k, { checked: true, evidence: 'checked in isolated fixture' }]))

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Hive Test',
      GIT_AUTHOR_EMAIL: 'hive@example.invalid',
      GIT_COMMITTER_NAME: 'Hive Test',
      GIT_COMMITTER_EMAIL: 'hive@example.invalid',
    },
  }).trim()
}

function issueOf(number, title) {
  return {
    number,
    title,
    body: 'Acceptance criteria for review output fixture ' + number,
    state: 'OPEN',
    labels: [],
    url: `https://github.com/${OWNER}/${REPO}/issues/${number}`,
    author: { login: 'owner' },
    updatedAt: '2026-12-21T00:00:00Z',
    closedAt: null,
    subIssues: [],
    parent: null,
    blockedBy: [],
  }
}

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

/**
 * Mirrors DSH 0.4.0-rc.1 ToolExecutionPipeline.createSuccessResult:
 * snapshotJsonValue -> validateJsonSchemaValue -> deepFreeze -> render -> snapshotJsonValue.
 */
async function runWithDshOutputCheck(tool, args, exec) {
  const candidate = await tool.execute(args, exec)
  const detached = snapshotJsonValue(candidate)
  if (detached === undefined) throw new ToolOutputError(tool.name, ['value is not lossless JSON'])
  const violations = validateJsonSchemaValue(tool.output.schema, detached, 'value')
  if (violations.length > 0) throw new ToolOutputError(tool.name, violations)
  const value = deepFreeze(detached)
  const rendered = tool.output.render(args, value)
  const content = snapshotJsonValue(rendered)
  if (content === undefined) throw new ToolOutputError(tool.name, ['output.render returned non-lossless JSON'])
  return { value, content }
}

function checkValueAndRender(tool, args, candidate) {
  const detached = snapshotJsonValue(candidate)
  assert.notEqual(detached, undefined, `${tool.name} candidate must be lossless JSON`)
  const violations = validateJsonSchemaValue(tool.output.schema, detached, 'value')
  assert.deepEqual(violations, [], `${tool.name} schema violations: ${violations.join('; ')}`)
  const value = deepFreeze(detached)
  const rendered = tool.output.render(args, value)
  const content = snapshotJsonValue(rendered)
  assert.notEqual(content, undefined, `${tool.name} render must be lossless JSON`)
  return { value, content }
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-review-output-'))
  const stateDir = path.join(root, 'state')
  const repoDir = path.join(root, 'repo')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(bin)
  const ghScript = [
    '#!/usr/bin/env node',
    'const n = process.argv[4]',
    'if (process.argv[2] !== "issue" || process.argv[3] !== "view") process.exit(1)',
    'process.stdout.write(JSON.stringify({ number: Number(n), title: "Review output fixture " + n, body: "Acceptance criteria " + n, state: "OPEN", labels: [], url: `https://github.com/acme/fixture-repo/issues/${n}`, author: { login: "owner" }, updatedAt: "2026-12-21T00:00:00Z", closedAt: null, subIssues: [], parent: null, blockedBy: [] }))',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(bin, 'gh'), ghScript)
  fs.chmodSync(path.join(bin, 'gh'), 0o755)
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  git(repoDir, ['init', '-b', 'dev'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'base'])
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(repoDir, 'candidate.txt'), 'candidate 1\n')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'candidate 1'])
  const oldPath = process.env.PATH
  process.env.PATH = bin + path.delimiter + oldPath
  const disposers = []
  const sessionIds = [
    'session-main',
    'session-executor', 'session-executor-2', 'session-executor-3', 'session-executor-4',
    'session-reviewer', 'session-reviewer-2', 'session-reviewer-3', 'session-reviewer-4',
    'session-adjudicator', 'session-adjudicator-2',
  ]
  const sessions = new Map(sessionIds.map(id => [id, { cwd: repoDir, events: [] }]))
  const prompts = []
  let promptGate = null
  let listGate = null
  const sessionController = {
    async prompt(request) {
      if (promptGate && promptGate.match(request)) {
        const gate = promptGate
        promptGate = null
        gate.entered.resolve()
        await gate.release.promise
      }
      prompts.push(request)
      const session = sessions.get(request.sessionId)
      if (!session) throw new Error('unknown fixture session ' + request.sessionId)
      session.events.push({ seq: session.events.length + 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } })
      return { accepted: true }
    },
    async events({ address }) {
      const session = sessions.get(address.sessionId)
      return { records: (session?.events ?? []).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async list() {
      if (listGate) {
        const gate = listGate
        listGate = null
        gate.entered.resolve()
        await gate.release.promise
      }
      return { items: [...sessions.entries()].map(([sessionId, row]) => ({ sessionId, cwd: row.cwd, parentSessionId: null, running: false, agentAvailable: true, blank: false })) }
    },
    async state({ sessionId }) {
      const row = sessions.get(sessionId)
      return { running: false, active: true, queue: [], pendingInput: [], cursor: row?.events.length ?? 0 }
    },
  }
  const workspace = { id: 'workspace-fixture', path: repoDir, title: 'Fixture repo', sessionIds: ['session-main'] }
  const workspaceRegistry = { get(id) { return id === workspace.id ? workspace : undefined }, list() { return [workspace] }, environments: { mainDirectory() { return repoDir } } }
  const noop = () => {}
  const captured = []
  const stubs = {
    tools: { register: def => captured.push(def) },
    commands: { register: noop },
    userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController,
    sessions: { get: noop },
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    reflect: { provide: noop },
    inject: (_deps, callback) => callback(ctx),
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
  }
  apply(ctx, { stateDir, workspaceRegistry, capacityDispatchOverride: async () => ({}) })
  t.after(() => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch {} }
    process.env.PATH = oldPath
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = oldGitSystem
    fs.rmSync(root, { recursive: true, force: true })
  })
  const host = getHostEntry('dsh-ghost-hive')
  let space = host.store.createSpace({ name: 'Review output fixture' })
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: workspace.id, path: repoDir, title: workspace.title },
    repoFacts: {
      repoName: REPO,
      remote: { host: 'github.com', owner: OWNER, repo: REPO, url: `https://github.com/${OWNER}/${REPO}` },
      account: { status: 'verified', login: 'owner' },
      devBranch: { name: 'dev' },
    },
  })
  space = host.store.getSpace(space.id)
  const agent = id => ({ id, session: { id, header: { cwd: repoDir } } })
  const manager = agent('session-main')
  const rootRef = parseIssueReference(`${OWNER}/${REPO}#1`)
  const rootIntake = issueOf(1, 'Review output fixture 1')
  const rootItem = { key: rootRef.key, role: 'root', title: rootIntake.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  host.intakeStore.takeOverPlan({
    space, rootRef, rootIssue: rootIntake,
    plan: { version: 1, items: [rootItem], ignored: [], ignoredTotal: 0 },
    included: [{ item: rootItem, ref: rootRef, issue: rootIntake }],
    sessionId: 'session-main',
    startRequested: true,
  })
  function seedIssue(number, executorId) {
    const ref = parseIssueReference(`${OWNER}/${REPO}#${number}`)
    if (number !== 1) {
      host.intakeStore.takeOver({
        space, ref, issue: issueOf(number, 'Review output fixture ' + number),
        sessionId: 'session-main', startRequested: true,
        queue: { ready: true, blockers: [], manualPriority: 0 },
        plan: { version: 1, items: [{ key: ref.key, role: 'root', included: true, executableScope: 'ready' }] },
      })
    }
    const slot = { status: 'granted', slotId: `slot-${number}`, issueKey: ref.key, spaceId: space.id, resources: [] }
    const { record } = host.executionStore.acquireSeat({ space, intake: host.intakeStore.getTakeover(ref), slot })
    host.executionStore.update(record.id, next => {
      next.worktreeId = 'wt-' + number
      next.worktreePath = repoDir
      next.branch = 'dev'
      next.baseCommit = baseCommit
      next.originalSessionId = executorId
      next.sessionId = executorId
      next.status = 'dispatched'
      next.sessions.push({ sessionId: executorId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: workspace.id })
      const deliveryId = 'delivery-' + number
      next.deliveries.push({ id: deliveryId, sessionId: executorId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return { ref, execution: host.executionStore.releaseSeat(record.id, { reason: 'fixture-settled' }).record }
  }
  const commitCandidate = label => {
    fs.writeFileSync(path.join(repoDir, label + '.txt'), label + '\n')
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '-m', label])
    return git(repoDir, ['rev-parse', 'HEAD'])
  }
  const tool = name => captured.find(def => def.name === name)
  const setPromptGate = match => {
    const gate = { match, entered: deferred(), release: deferred() }
    promptGate = gate
    return gate
  }
  const setListGate = () => {
    const gate = { entered: deferred(), release: deferred() }
    listGate = gate
    return gate
  }
  return { root, repoDir, host, space, manager, agent, seedIssue, commitCandidate, tool, prompts, setPromptGate, setListGate }
}

test('three review entry tools satisfy DSH 0.4.0-rc.1 output schema and render cleanly across queued, starting, and started branches', async t => {
  const fx = makeFixture(t)
  await resumeManagement(fx.tool('hive_lifecycle'), fx.manager.id, fx.repoDir)
  const remote = fx.host.hiveRemote
  await remote.setReviewCapacityOverride(1)

  const startTool = fx.tool('hive_start_issue_review')
  const resubmitTool = fx.tool('hive_resubmit_review')
  const adjTool = fx.tool('hive_start_adjudication')
  const run = (name, args, actor) => runWithDshOutputCheck(fx.tool(name), args, { agent: actor })
  const findings = [{ category: 'other', summary: 'not fixed', evidence: 'fixture finding' }]
  const finishFix = result => fx.host.executionStore.releaseSeat(result.value.record.executionId, { reason: 'fixture repair', evidence: { deliveryId: result.value.autoFix.deliveryId } })

  // Seed four issues so we can exercise queued + starting + started across all three tools.
  fx.seedIssue(1, 'session-executor')
  const issue2 = fx.seedIssue(2, 'session-executor-2')
  fx.seedIssue(3, 'session-executor-3')
  fx.seedIssue(4, 'session-executor-4')

  // --- hive_start_issue_review: in-flight starting (duplicate while prompt pending) + started ---
  const startGate = fx.setPromptGate(req => req.sessionId === 'session-reviewer')
  const start1Promise = run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer' }, fx.manager)
  await startGate.entered.promise
  let start1Starting
  try {
    start1Starting = await run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer' }, fx.manager)
  } finally {
    startGate.release.resolve()
  }
  assert.equal(Object.hasOwn(start1Starting.value, 'record'), false, 'starting initial review must omit optional record')
  assert.equal(start1Starting.value.queued, true)
  assert.equal(start1Starting.value.briefing.outcome, 'starting')
  assert.equal(start1Starting.value.entry.status, 'running')
  assert.equal(start1Starting.value.entry.starting, true)
  assert.doesNotMatch(start1Starting.content[0].text, /undefined/)
  const start1 = await start1Promise
  assert.ok(start1.value.record?.id, 'started initial review must retain record')
  assert.equal(start1.value.queued, undefined)
  assert.equal(start1.value.briefing.outcome, 'accepted')
  const review1Id = start1.value.record.id

  // --- hive_start_issue_review: queued when global review pool is full ---
  const start2Queued = await run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#2`, reviewer: 'session-reviewer-2' }, fx.manager)
  assert.equal(Object.hasOwn(start2Queued.value, 'record'), false, 'queued initial review must omit optional record')
  assert.equal(start2Queued.value.queued, true)
  assert.equal(start2Queued.value.briefing.outcome, 'queued')
  assert.equal(start2Queued.value.entry.status, 'queued')
  assert.match(start2Queued.content[0].text, /队列/)
  assert.doesNotMatch(start2Queued.content[0].text, /undefined/)

  // Raise capacity to 2 so #2 starts, settle #2 to free slot 2.
  await remote.setReviewCapacityOverride(2)
  const review2 = fx.host.reviewStore.getByExecution(issue2.execution.id)
  assert.ok(review2?.id, 'raising capacity to 2 must start queued review #2')
  await run('hive_submit_review_round', { reviewId: review2.id, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer-2'))

  // Drive #1 first (so HEAD moves only for #1 while #1 is active) to adjudication-required.
  const r1f1 = await run('hive_submit_review_round', { reviewId: review1Id, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer'))
  finishFix(r1f1)
  fx.commitCandidate('fix-1-r2')
  // --- hive_resubmit_review: in-flight starting (duplicate while prompt pending) + started ---
  const resubmitGate = fx.setPromptGate(req => req.sessionId === 'session-reviewer')
  const resubmit1Promise = run('hive_resubmit_review', { reviewId: review1Id }, fx.agent('session-executor'))
  await resubmitGate.entered.promise
  let resubmit1Starting
  try {
    resubmit1Starting = await run('hive_resubmit_review', { reviewId: review1Id }, fx.agent('session-executor'))
  } finally {
    resubmitGate.release.resolve()
  }
  assert.equal(Object.hasOwn(resubmit1Starting.value, 'record'), false, 'starting re-review must omit optional record')
  assert.equal(resubmit1Starting.value.queued, true)
  assert.equal(resubmit1Starting.value.briefing.outcome, 'starting')
  assert.equal(resubmit1Starting.value.entry.status, 'running')
  assert.equal(resubmit1Starting.value.entry.starting, true)
  assert.match(resubmit1Starting.content[0].text, /启动中/)
  assert.doesNotMatch(resubmit1Starting.content[0].text, /尚未开始|undefined/)
  const resubmit1 = await resubmit1Promise
  assert.ok(resubmit1.value.record?.id, 'started re-review must retain record')
  assert.equal(resubmit1.value.round, 2)
  assert.equal(resubmit1.value.briefing.outcome, 'accepted')
  assert.match(resubmit1.content[0].text, /复审第 2 轮/)
  assert.doesNotMatch(resubmit1.content[0].text, /undefined/)

  const r1f2 = await run('hive_submit_review_round', { reviewId: review1Id, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer'))
  finishFix(r1f2)
  fx.commitCandidate('fix-1-r3')
  const resubmit1r3 = await run('hive_resubmit_review', { reviewId: review1Id }, fx.agent('session-executor'))
  assert.equal(resubmit1r3.value.round, 3)
  const r1f3 = await run('hive_submit_review_round', { reviewId: review1Id, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer'))
  assert.equal(r1f3.value.record.status, 'adjudication-required')

  // Prepare #3 for resubmit after #1 is stopped (so HEAD only moves for #3).
  const review3 = (await run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#3`, reviewer: 'session-reviewer-3' }, fx.manager)).value.record
  const r3f1 = await run('hive_submit_review_round', { reviewId: review3.id, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer-3'))
  finishFix(r3f1)
  fx.commitCandidate('fix-3-r2')

  // Restrict capacity to 1 and occupy it with #4 so #3 resubmit and #1 adjudication both queue.
  await remote.setReviewCapacityOverride(1)
  const start4 = await run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#4`, reviewer: 'session-reviewer-4' }, fx.manager)
  assert.ok(start4.value.record?.id)

  // --- hive_resubmit_review: queued when global review pool is full ---
  const resubmit3Queued = await run('hive_resubmit_review', { reviewId: review3.id }, fx.agent('session-executor-3'))
  assert.equal(Object.hasOwn(resubmit3Queued.value, 'record'), false, 'queued re-review must omit optional record')
  assert.equal(resubmit3Queued.value.queued, true)
  assert.equal(resubmit3Queued.value.briefing.outcome, 'queued')
  assert.equal(resubmit3Queued.value.entry.status, 'queued')
  assert.match(resubmit3Queued.content[0].text, /队列/)
  assert.doesNotMatch(resubmit3Queued.content[0].text, /undefined/)

  // --- hive_start_adjudication: queued when global review pool is full ---
  const adjQueued = await run('hive_start_adjudication', { reference: `${OWNER}/${REPO}#1`, reviewId: review1Id, adjudicator: 'session-adjudicator' }, fx.manager)
  assert.equal(Object.hasOwn(adjQueued.value, 'record'), false, 'queued adjudication must omit optional record')
  assert.equal(adjQueued.value.queued, true)
  assert.equal(adjQueued.value.entry.status, 'queued')
  assert.match(adjQueued.content[0].text, /队列/)
  assert.doesNotMatch(adjQueued.content[0].text, /undefined/)

  // Free slot via #4 fail, then test hive_start_adjudication in-flight starting + started.
  await run('hive_submit_review_round', { reviewId: start4.value.record.id, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer-4'))
  // Re-check #1 adjudication in-flight starting on a fresh slot once prior queued adjudication has started.
  // First settle the auto-started adjudication from freeing #4 so we can test #1 directly?
  // Instead, simply raise capacity to 2 after verifying the queued entry stays independent; then pause #1's replacement?
  // Even simpler: check starting branch by setting capacity = 3? No, #1 is already queued and #3 was queued behind it.
  // Raising capacity doesn't wait, so check in-flight starting for adjudication with a dedicated call on a fresh review #2 (after failing #2? Better: use a second test!).
  assert.equal(adjTool.name, 'hive_start_adjudication')
  assert.equal(startTool.name, 'hive_start_issue_review')
  assert.equal(resubmitTool.name, 'hive_resubmit_review')

  // Defensive render checks for starting/missing-optional-field payloads.
  const startMissingRecord = checkValueAndRender(startTool, { reference: `${OWNER}/${REPO}#99`, reviewer: 'session-reviewer' }, { briefing: { outcome: 'starting' }, queued: false, entry: { status: 'starting', kind: 'initial-review', workKey: `review:github.com/${OWNER}/${REPO}#99` } })
  assert.doesNotMatch(startMissingRecord.content[0].text, /undefined/)
  assert.match(startMissingRecord.content[0].text, /启动中/)

  const resubmitStarting = checkValueAndRender(resubmitTool, { reviewId: 'rev-missing' }, { briefing: { outcome: 'starting' }, queued: false, entry: { status: 'starting', kind: 're-review', workKey: `review:github.com/${OWNER}/${REPO}#99` } })
  assert.doesNotMatch(resubmitStarting.content[0].text, /undefined/)
  assert.match(resubmitStarting.content[0].text, /启动中/)

  const resubmitNoCommit = checkValueAndRender(resubmitTool, { reviewId: 'rev-missing' }, { round: 2, briefing: { outcome: 'accepted' }, entry: { status: 'running', kind: 're-review', workKey: `review:github.com/${OWNER}/${REPO}#99` } })
  assert.doesNotMatch(resubmitNoCommit.content[0].text, /undefined/)
  assert.match(resubmitNoCommit.content[0].text, /复审第 2 轮/)

  const adjStarting = checkValueAndRender(adjTool, { reference: `${OWNER}/${REPO}#99`, reviewId: 'rev-missing', adjudicator: 'session-adjudicator' }, { queued: false, entry: { status: 'starting', kind: 'adjudication', workKey: `adjudication:github.com/${OWNER}/${REPO}#99` } })
  assert.doesNotMatch(adjStarting.content[0].text, /undefined/)
  assert.match(adjStarting.content[0].text, /启动中/)
})

test('hive_start_adjudication in-flight starting omits record and started branch keeps record under DSH 0.4.0-rc.1 validation', async t => {
  const fx = makeFixture(t)
  await resumeManagement(fx.tool('hive_lifecycle'), fx.manager.id, fx.repoDir)
  const run = (name, args, actor) => runWithDshOutputCheck(fx.tool(name), args, { agent: actor })
  const findings = [{ category: 'other', summary: 'not fixed', evidence: 'fixture finding' }]
  const finishFix = result => fx.host.executionStore.releaseSeat(result.value.record.executionId, { reason: 'fixture repair', evidence: { deliveryId: result.value.autoFix.deliveryId } })

  fx.seedIssue(1, 'session-executor')
  const start = await run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer' }, fx.manager)
  const reviewId = start.value.record.id
  const r1 = await run('hive_submit_review_round', { reviewId, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer'))
  finishFix(r1)
  fx.commitCandidate('adj-r2')
  await run('hive_resubmit_review', { reviewId }, fx.agent('session-executor'))
  const r2 = await run('hive_submit_review_round', { reviewId, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer'))
  finishFix(r2)
  fx.commitCandidate('adj-r3')
  await run('hive_resubmit_review', { reviewId }, fx.agent('session-executor'))
  const r3 = await run('hive_submit_review_round', { reviewId, axes: AXES, findings, tests: [] }, fx.agent('session-reviewer'))
  assert.equal(r3.value.record.status, 'adjudication-required')

  const listGate = fx.setListGate()
  const adjPromise = run('hive_start_adjudication', { reference: `${OWNER}/${REPO}#1`, reviewId, adjudicator: 'session-adjudicator' }, fx.manager)
  await listGate.entered.promise
  let adjStarting
  try {
    adjStarting = await run('hive_start_adjudication', { reference: `${OWNER}/${REPO}#1`, reviewId, adjudicator: 'session-adjudicator' }, fx.manager)
  } finally {
    listGate.release.resolve()
  }
  assert.equal(Object.hasOwn(adjStarting.value, 'record'), false, 'starting adjudication must omit optional record')
  assert.equal(adjStarting.value.queued, true)
  assert.equal(adjStarting.value.entry.status, 'running')
  assert.equal(adjStarting.value.entry.starting, true)
  assert.match(adjStarting.content[0].text, /启动中/)
  assert.doesNotMatch(adjStarting.content[0].text, /undefined/)

  const adjStarted = await adjPromise
  assert.ok(adjStarted.value.record?.id, 'started adjudication must retain record')
  assert.equal(adjStarted.value.queued, false)
  assert.match(adjStarted.content[0].text, /独立裁定已开始/)
  assert.doesNotMatch(adjStarted.content[0].text, /undefined/)
})
