import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const OWNER = 'acme'
const REPO = 'fixture-repo'
const REPO_KEY = `github.com/${OWNER}/${REPO}`
const AXES = Object.fromEntries(['requirements','scope','acceptance-evidence','standards','duplicate-implementation','regression'].map(k => [k, { checked: true, evidence: 'checked in isolated fixture' }]))

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Hive Test', GIT_AUTHOR_EMAIL: 'hive@example.invalid', GIT_COMMITTER_NAME: 'Hive Test', GIT_COMMITTER_EMAIL: 'hive@example.invalid' } }).trim()
}

function issueOf(number, title) {
  return { number, title, body: 'Acceptance criteria for review fixture ' + number, state: 'OPEN', labels: [], url: `https://github.com/${OWNER}/${REPO}/issues/${number}`, author: { login: 'owner' }, updatedAt: '2026-12-21T00:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [] }
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-capacity-apply-'))
  const stateDir = path.join(root, 'state')
  const repoDir = path.join(root, 'repo')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(bin)
  const ghScript = ['#!/usr/bin/env node', 'const n = process.argv[4]', 'if (process.argv[2] !== "issue" || process.argv[3] !== "view") process.exit(1)', 'const body = n === "1" ? "Fixture requirements body" : "Acceptance criteria for review fixture " + n', 'process.stdout.write(JSON.stringify({ number: Number(n), title: n === "1" ? "Real entry fixture" : "Second review fixture " + n, body, state: "OPEN", labels: [], url: `https://github.com/acme/fixture-repo/issues/${n}`, author: { login: "owner" }, updatedAt: "2026-12-21T00:00:00Z", closedAt: null, subIssues: [], parent: null, blockedBy: [] }))', ''].join('\n')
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
  const sessions = new Map(['session-main', 'session-executor', 'session-executor-2', 'session-reviewer', 'session-reviewer-2', 'session-adjudicator'].map(id => [id, { cwd: repoDir, events: [] }]))
  const prompts = []
  const sessionController = {
    async prompt(request) {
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
    async list() { return { items: [...sessions.entries()].map(([sessionId, row]) => ({ sessionId, cwd: row.cwd, parentSessionId: null, running: false, agentAvailable: true, blank: false })) } },
    async state({ sessionId }) { const row = sessions.get(sessionId); return { running: false, active: true, queue: [], pendingInput: [], cursor: row?.events.length ?? 0 } },
  }
  const workspace = { id: 'workspace-fixture', path: repoDir, title: 'Fixture repo', sessionIds: ['session-main'] }
  const workspaceRegistry = { get(id) { return id === workspace.id ? workspace : undefined }, list() { return [workspace] }, environments: { mainDirectory() { return repoDir } } }
  const noop = () => {}
  const captured = []
  const stubs = {
    tools: { register: def => captured.push(def) }, commands: { register: noop }, userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, sessionController, sessions: { get: noop }, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    reflect: { provide: noop }, inject: (_deps, callback) => callback(ctx), tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
  }
  apply(ctx, { stateDir, workspaceRegistry, capacityDispatchOverride: async () => ({}) })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch {} } process.env.PATH = oldPath; if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal; if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = oldGitSystem; fs.rmSync(root, { recursive: true, force: true }) })
  const host = getHostEntry('dsh-ghost-hive')
  let space = host.store.createSpace({ name: 'Apply fixture' })
  host.store.bindWorkspace({ spaceId: space.id, workspace: { id: workspace.id, path: repoDir, title: workspace.title }, repoFacts: { repoName: REPO, remote: { host: 'github.com', owner: OWNER, repo: REPO, url: `https://github.com/${OWNER}/${REPO}` }, account: { status: 'verified', login: 'owner' }, devBranch: { name: 'dev' } } })
  space = host.store.getSpace(space.id)
  const agent = id => ({ id, session: { id, header: { cwd: repoDir } } })
  const manager = agent('session-main')
  const ref = parseIssueReference(`${OWNER}/${REPO}#1`)
  const intake = issueOf(1, 'Real entry fixture')
  const rootItem = { key: ref.key, role: 'root', title: intake.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  host.intakeStore.takeOverPlan({ space, rootRef: ref, rootIssue: intake, plan: { version: 1, items: [rootItem], ignored: [], ignoredTotal: 0 }, included: [{ item: rootItem, ref, issue: intake }], sessionId: 'session-main', startRequested: true })
  function seedExecution(number, sessionId) {
    const issueRef = parseIssueReference(`${OWNER}/${REPO}#${number}`)
    const slot = { status: 'granted', slotId: `slot-${number}`, issueKey: issueRef.key, spaceId: space.id, resources: [] }
    const { record } = host.executionStore.acquireSeat({ space, intake: host.intakeStore.getTakeover(issueRef), slot })
    host.executionStore.update(record.id, next => {
      next.worktreeId = 'wt-' + number; next.worktreePath = repoDir; next.branch = 'dev'; next.baseCommit = baseCommit;
      next.originalSessionId = sessionId; next.sessionId = sessionId; next.status = 'dispatched';
      next.sessions.push({ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: workspace.id })
      const deliveryId = 'delivery-' + number
      next.deliveries.push({ id: deliveryId, sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return host.executionStore.releaseSeat(record.id, { reason: 'fixture-settled' }).record
  }
  seedExecution(1, 'session-executor')
  const tool = name => captured.find(def => def.name === name)
  return { root, stateDir, repoDir, host, ctx, manager, agent, space, ref, seedExecution, prompts, sessions, disposers, tool, captured }
}

test('real apply and hiveRemote expose both global pools defaulting to 4 and 2 with persistent review controls', async (t) => {
  const fx = makeFixture(t)
  const remote = fx.host.hiveRemote
  const initial = remote.capacity().settings
  assert.equal(initial.defaultCapacity, 4)
  assert.equal(initial.defaultReviewCapacity, 2)
  assert.equal(initial.review.defaultCapacity, 2)
  assert.equal(initial.review.capacity, 2)
  assert.equal(initial.review.occupied, 0)
  const changed = (await remote.setReviewCapacityDefault(3)).settings
  assert.equal(changed.review.defaultCapacity, 3)
  assert.equal(changed.review.capacity, 3)
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'capacity.json'), 'utf8')).defaultReviewCapacity, 3)
  const temporary = (await remote.setReviewCapacityOverride(1)).settings
  assert.equal(temporary.review.capacity, 1)
  assert.equal(temporary.review.overrideCapacity, 1)
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'capacity.json'), 'utf8')).overrideReviewCapacity ?? null, null)
  const cleared = (await remote.setReviewCapacityOverride(null)).settings
  assert.equal(cleared.review.capacity, 3)
  assert.equal(cleared.review.overrideCapacity, null)
})

test('real tools drive initial review, three re-reviews, adjudication, failed retry, and paused-space admission through the apply reviewPool', async (t) => {
  const fx = makeFixture(t)
  await resumeManagement(fx.tool('hive_lifecycle'), fx.manager.id, fx.repoDir)
  const remote = fx.host.hiveRemote
  await remote.setReviewCapacityDefault(2)
  assert.ok(fx.captured.length > 0)
  const run = (name, args, agent) => fx.tool(name).execute(args, { agent })
  const entries = () => remote.capacity().settings.review.entries
  const issueRef = number => parseIssueReference(`${OWNER}/${REPO}#${number}`)
  const reviewKey = number => 'review:' + issueRef(number).key

  // One real initial review starts through the production tool and pool.
  await remote.setReviewCapacityOverride(1)
  const started = await run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer' }, fx.manager)
  const reviewId = started.record.id
  assert.equal(started.queued, undefined)
  assert.equal(entries().find(entry => entry.workKey === reviewKey(1)).status, 'running')
  assert.equal(remote.capacity().settings.review.occupied, 1)
  assert.equal(started.briefing.outcome, 'accepted')

  // Fill the only review slot with #1, then queue #2 while its space is active.
  const ref2 = issueRef(2)
  fx.host.intakeStore.takeOver({ space: fx.space, ref: ref2, issue: issueOf(2, 'Second review fixture'), sessionId: 'session-main', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 }, plan: { version: 1, items: [{ key: ref2.key, role: 'root', included: true, executableScope: 'ready' }] } })
  const execution2 = fx.seedExecution(2, 'session-executor-2')
  const queued = await run('hive_start_issue_review', { reference: `${OWNER}/${REPO}#2`, reviewer: 'session-reviewer-2' }, fx.manager)
  assert.equal(queued.queued, true)
  assert.equal(entries().find(entry => entry.workKey === reviewKey(2)).status, 'queued')
  assert.equal(fx.host.reviewStore.getByExecution(execution2.id), undefined)
  const beforePausePrompts = fx.prompts.filter(item => item.sessionId === 'session-reviewer-2').length

  // Raising capacity must not start queued work in a paused space; it stays queued.
  fx.host.store.setSpaceLifecycle({ spaceId: fx.space.id, state: 'paused', reason: 'fixture pause' })
  await remote.setReviewCapacityOverride(null)
  assert.equal(remote.capacity().settings.review.capacity, 2)
  assert.equal(entries().find(entry => entry.workKey === reviewKey(2)).status, 'queued')
  assert.equal(fx.host.reviewStore.getByExecution(execution2.id), undefined)
  assert.equal(fx.prompts.filter(item => item.sessionId === 'session-reviewer-2').length, beforePausePrompts)
  assert.equal(entries().some(entry => entry.status === 'start-failed'), false)

  // Resuming the space and ticking starts it; settling #2 leaves only #1 occupied.
  fx.host.store.setSpaceLifecycle({ spaceId: fx.space.id, state: 'active' })
  await remote.setReviewCapacityOverride(2)
  assert.equal(entries().find(entry => entry.workKey === reviewKey(2)).status, 'running')
  const secondReview = fx.host.reviewStore.getByExecution(execution2.id)
  assert.ok(secondReview)
  const failedSecond = await run('hive_submit_review_round', { reviewId: secondReview.id, axes: AXES, findings: [{ category: 'other', summary: 'not fixed', evidence: 'fixture finding' }], tests: [] }, { id: 'session-reviewer-2' })
  assert.equal(failedSecond.released, true)
  assert.equal(remote.capacity().settings.review.occupied, 1)
  await remote.setReviewCapacityOverride(null)

  const findings = [{ category: 'other', summary: 'not fixed', evidence: 'fixture finding' }]
  const submitFail = () => run('hive_submit_review_round', { reviewId, axes: AXES, findings, tests: [] }, { id: 'session-reviewer' })
  const finishFix = result => {
    assert.equal(result.autoFix.receipt, 'accepted')
    assert.equal(fx.prompts.filter(item => item.requestId === result.autoFix.deliveryId).length, 1)
    fx.host.executionStore.releaseSeat(result.record.executionId, { reason: 'fixture repair completed', evidence: { deliveryId: result.autoFix.deliveryId } })
  }
  const commitCandidate = label => {
    fs.writeFileSync(path.join(fx.repoDir, label + '.txt'), label + '\n')
    git(fx.repoDir, ['add', '.'])
    git(fx.repoDir, ['commit', '-m', label])
  }

  // Initial round fails and settles its pool slot with the real verdict.
  const round1 = await submitFail()
  assert.equal(round1.verdict, 'fail')
  assert.equal(round1.released, true)
  assert.equal(entries().find(entry => entry.workKey === reviewKey(1) && entry.status === 'settled').outcome, 'fail')
  assert.equal(remote.capacity().settings.review.occupied, 0)
  finishFix(round1)

  // Failed start attempt: dirty worktree makes the real pool callback fail.
  fs.writeFileSync(path.join(fx.repoDir, 'dirty-untracked.txt'), 'dirty\n')
  await assert.rejects(run('hive_resubmit_review', { reviewId }, { id: 'session-executor' }), /工作树|dirty|未提交|clean|观测/i)
  assert.equal(entries().filter(entry => entry.workKey === reviewKey(1)).at(-1).status, 'start-failed')
  fs.rmSync(path.join(fx.repoDir, 'dirty-untracked.txt'))
  commitCandidate('fix-2')
  // Same-key retry must report the NEW running entry, not the stale failed one.
  const re2 = await run('hive_resubmit_review', { reviewId }, { id: 'session-executor' })
  assert.equal(re2.queued, undefined)
  assert.equal(re2.round, 2)
  assert.equal(re2.briefing.outcome, 'accepted')
  assert.equal(entries().filter(entry => entry.workKey === reviewKey(1)).at(-1).status, 'running')
  assert.equal(remote.capacity().settings.review.occupied, 1)

  // Re-review rounds 2 and 3 fail, each settles and releases before the next starts.
  const round2 = await submitFail()
  assert.equal(round2.verdict, 'fail')
  assert.equal(round2.released, true)
  finishFix(round2)
  commitCandidate('fix-3')
  const re3 = await run('hive_resubmit_review', { reviewId }, { id: 'session-executor' })
  assert.equal(re3.round, 3)
  const round3 = await submitFail()
  assert.equal(round3.released, true)
  finishFix(round3)
  commitCandidate('fix-4')
  const re4 = await run('hive_resubmit_review', { reviewId }, { id: 'session-executor' })
  assert.equal(re4.round, 4)
  const round4 = await submitFail()
  assert.equal(round4.released, true)
  assert.equal(round4.verdict, 'fail')
  assert.equal(round4.adjudication.required, true)
  assert.equal(round4.record.status, 'adjudication-required')
  assert.equal(remote.capacity().settings.review.occupied, 0)

  // Real adjudication tool starts through the same combined pool, then settles it.
  const adjudicated = await run('hive_start_adjudication', { reference: `${OWNER}/${REPO}#1`, reviewId, adjudicator: 'session-adjudicator' }, fx.manager)
  assert.ok(adjudicated.record)
  assert.equal(entries().findLast(entry => entry.workKey === 'adjudication:' + issueRef(1).key).status, 'running')
  assert.equal(remote.capacity().settings.review.occupied, 1)
  const submitted = await run('hive_submit_adjudication', { adjudicationId: adjudicated.record.id, conclusion: 'undecidable', items: [{ round: 1, summary: 'Review loop did not converge', basis: 'Four recorded failed rounds in fixture' }], evidence: 'Insufficient evidence in fixture; hand back to the user.' }, { id: 'session-adjudicator' })
  assert.equal(submitted.record.conclusion, 'undecidable')
  assert.equal(submitted.releaseAuthorized, false)
  assert.equal(submitted.mergeAuthorized, false)
  assert.equal(entries().findLast(entry => entry.workKey === 'adjudication:' + issueRef(1).key).status, 'settled')
  assert.equal(remote.capacity().settings.review.occupied, 0)
  assert.equal(remote.capacity().settings.review.waiting.length, 0)
  assert.ok(fx.prompts.filter(item => item.sessionId === 'session-reviewer').length >= 4)
})
