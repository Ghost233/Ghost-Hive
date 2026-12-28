import test from 'node:test'
import assert from 'node:assert/strict'
import { resumeManagement } from '../resume-management.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const OWNER = 'acme'
const REPO = 'fixture-repo'
function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Hive Test', GIT_AUTHOR_EMAIL: 'hive@example.invalid', GIT_COMMITTER_NAME: 'Hive Test', GIT_COMMITTER_EMAIL: 'hive@example.invalid' } }).trim()
}
async function waitFor(check, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { const value = check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 25)) }
  throw new Error('timed out waiting for ' + label)
}

test('real plugin entry auto-delivers the settled first candidate without waking manager or owner', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-auto-review-host-'))
  const stateDir = path.join(root, 'state')
  const repoDir = path.join(root, 'repo')
  const repo2Dir = path.join(root, 'repo-child')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(repoDir, { recursive: true }); fs.mkdirSync(bin)
  const ghScript = ['#!/usr/bin/env node', 'if (process.argv[2] !== "issue" || process.argv[3] !== "view") process.exit(1)', 'const n = process.argv[4]', 'const body = n === "3" ? "Original iteration requirements for #3" : (n === "2" ? "Original iteration root requirements" : "Original requirements must reach the reviewer verbatim.")', 'process.stdout.write(JSON.stringify({ number: Number(n), title: n === "3" || n === "2" ? "Iteration review fixture " + n : "Auto review fixture", body, state: "OPEN", labels: [], url: `https://github.com/acme/fixture-repo/issues/${n}`, author: { login: "owner" }, updatedAt: "2026-12-21T00:00:00Z", closedAt: null, subIssues: [], parent: null, blockedBy: [] }))', ''].join('\n')
  fs.writeFileSync(path.join(bin, 'gh'), ghScript); fs.chmodSync(path.join(bin, 'gh'), 0o755)
  const old = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.PATH = bin + path.delimiter + old.PATH
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'; process.env.GIT_CONFIG_NOSYSTEM = '1'
  git(repoDir, ['init', '-b', 'dev'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n'); git(repoDir, ['add', '.']); git(repoDir, ['commit', '-m', 'base'])
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD'])
  git(repoDir, ['checkout', '-b', 'issue/auto'])
  fs.writeFileSync(path.join(repoDir, 'candidate.txt'), 'first candidate\n'); git(repoDir, ['add', '.']); git(repoDir, ['commit', '-m', 'first candidate'])
  const candidateCommit = git(repoDir, ['rev-parse', 'HEAD'])
  const prompts = []; const permissions = []; const disposers = []; const created = []
  const rows = new Map(['session-main', 'session-owner', 'session-executor', 'session-executor-child'].map(sessionId => [sessionId, { sessionId, cwd: sessionId === 'session-executor-child' ? repo2Dir : repoDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }]))
  const liveSessions = new Map()
  const workspaces = []
  const sessionController = {
    async list() { return { items: [...rows.values()].map(row => ({ ...row })) } },
    async state({ sessionId }) { return { running: rows.get(sessionId)?.running === true, active: true, queue: [], pendingInput: [] } },
    async create({ workspaceId }) { const target = workspaces.find(item => item.id === workspaceId); assert.ok(target, 'known creation workspace'); const sessionId = created.length === 0 ? 'session-reviewer-auto' : 'session-reviewer-auto-' + (created.length + 1); rows.set(sessionId, { sessionId, cwd: target.path, parentSessionId: null, running: false, agentAvailable: true, blank: false }); liveSessions.set(sessionId, { id: sessionId, cwd: target.path }); created.push(sessionId); return { sessionId } },
    async rename() {},
    async prompt(request) {
      prompts.push(request)
      const row = rows.get(request.sessionId)
      if (!row) throw new Error('unknown session ' + request.sessionId)
      return { accepted: true }
    },
    async events() { return { records: [], hasMore: false } },
  }
  const workspace = { id: 'workspace-fixture', path: repoDir, title: 'Fixture repo', sessionIds: ['session-main'] }
  workspaces.push(workspace)
  const workspaceRegistry = { get(id) { return workspaces.find(item => item.id === id) }, list() { return [...workspaces] }, environments: { mainDirectory() { return repoDir } } }
  const noop = () => {}
  let lifecycleTool
  const stubs = { tools: { register: tool => { if (tool.name === 'hive_lifecycle') lifecycleTool = tool } }, commands: { register: noop }, userQuestions: {}, logger: { info: noop, warn: noop, error: noop, debug: noop }, workspaceRegistry, sessionController, sessions: liveSessions, agents: {}, jobs: {}, subagents: {}, llm: { listProviders: () => [], listModels: async () => [] } }
  const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) }, reflect: { provide: noop }, inject: (_deps, callback) => callback(ctx), tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, permissionPresets: { set(live, preset) { permissions.push({ sessionId: live.id, preset }) } } }
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch {} } process.env.PATH = old.PATH; for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key] } fs.rmSync(root, { recursive: true, force: true }) })
  apply(ctx, { stateDir, workspaceRegistry, capacityDispatchOverride: async () => ({}) })
  const host = getHostEntry('dsh-ghost-hive')
  let space = host.store.createSpace({ name: 'Auto review apply fixture' })
  host.store.bindWorkspace({ spaceId: space.id, workspace: { id: workspace.id, path: repoDir, title: workspace.title }, repoFacts: { repoName: REPO, remote: { host: 'github.com', owner: OWNER, repo: REPO, url: `https://github.com/${OWNER}/${REPO}` }, account: { status: 'verified', login: 'owner' }, devBranch: { name: 'dev' } } })
  space = host.store.getSpace(space.id)
  host.store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: workspace.id })
  const ref = parseIssueReference(`${OWNER}/${REPO}#1`)
  const intake = { number: 1, title: 'Auto review fixture', body: 'Original requirements must reach the reviewer verbatim.', state: 'OPEN', labels: [], url: `https://github.com/${OWNER}/${REPO}/issues/1`, author: { login: 'owner' }, updatedAt: '2026-12-21T00:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [] }
  const rootItem = { key: ref.key, role: 'root', title: intake.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  host.intakeStore.takeOverPlan({ space, rootRef: ref, rootIssue: intake, plan: { version: 1, items: [rootItem], ignored: [], ignoredTotal: 0 }, included: [{ item: rootItem, ref, issue: intake }], sessionId: 'session-main', startRequested: true })
  await resumeManagement(lifecycleTool, 'session-main', repoDir)
  const { record } = host.executionStore.acquireSeat({ space, intake: host.intakeStore.getTakeover(ref), slot: { status: 'granted', slotId: 'slot-1', issueKey: ref.key, spaceId: space.id, resources: [] } })
  host.executionStore.update(record.id, next => {
    next.worktreeId = 'wt-1'; next.worktreePath = repoDir; next.branch = 'issue/auto'; next.baseCommit = baseCommit
    next.originalSessionId = 'session-executor'; next.sessionId = 'session-executor'; next.status = 'dispatched'
    next.sessions.push({ sessionId: 'session-executor', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: workspace.id })
    next.deliveries.push({ id: 'delivery-1', sessionId: 'session-executor', requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null })
    next.seats.at(-1).deliveryId = 'delivery-1'
  })
  host.executionStore.releaseSeat(record.id, { reason: 'settled:latest-root-turn-ended+no-background-activity+native-quiescence' })
  assert.equal(host.autoReviewCoordinator.hasPendingCandidate(record), true, 'the review owns this candidate before another capacity tick')
  const review = await waitFor(() => { const found = host.reviewStore.list().find(item => item.executionId === record.id); return found?.briefings?.some(item => item.outcome === 'accepted' || item.outcome === 'observed') ? found : null }, 'auto-started review with confirmed briefing')
  assert.equal(created.length, 1)
  assert.equal(review.status, 'in-review')
  assert.equal(review.reviewer.sessionId, 'session-reviewer-auto')
  assert.equal(review.executorSessionId, 'session-executor')
  assert.equal(review.currentCandidate.commit, candidateCommit)
  assert.equal(review.baseCommit, baseCommit)
  assert.equal(review.branch, 'issue/auto')
  assert.equal(review.requirements.body, intake.body)
  assert.equal(review.requirements.source, intake.url)
  assert.deepEqual(permissions, [{ sessionId: 'session-reviewer-auto', preset: 'read-only' }])
  assert.deepEqual(prompts.map(item => item.sessionId), ['session-reviewer-auto'])
  assert.match(prompts[0].content.map(part => part.text ?? '').join('\n'), /原始需求/)
  assert.equal(prompts.some(item => ['session-main', 'session-owner', 'session-executor'].includes(item.sessionId)), false)
  const entries = () => host.hiveRemote.capacity().settings.review.entries
  assert.equal(entries().filter(entry => entry.auto === true).length, 1)
  const running = entries().find(entry => entry.auto === true)
  assert.equal(running.status, 'running')
  assert.equal(running.candidate.commit, candidateCommit)
  assert.equal(running.startReceipt.briefing.outcome, 'accepted')
  assert.equal(host.hiveRemote.capacity().settings.review.occupied, 1)
  assert.deepEqual(host.hiveRemote.capacity().settings.review.waitingDetail, [])
  const repeated = await host.autoReviewCoordinator.noteSettled(record.id)
  assert.equal(repeated.status, 'already-reviewed')
  assert.equal(host.reviewStore.list().length, 1)
  assert.equal(prompts.length, 1)
  assert.equal(entries().filter(entry => entry.auto === true).length, 1)

  // Second isolated scene: an iteration child ticket under a fresh space.
  git(repoDir, ['worktree', 'add', '-b', 'issue/auto-child', repo2Dir, baseCommit])
  fs.writeFileSync(path.join(repo2Dir, 'child-candidate.txt'), 'iteration child candidate\n')
  git(repo2Dir, ['add', '.'])
  git(repo2Dir, ['commit', '-m', 'iteration child candidate'])
  const childCandidate = git(repo2Dir, ['rev-parse', 'HEAD'])
  const childWorkspace = { id: 'workspace-fixture-child', path: repo2Dir, title: 'Fixture child repo', sessionIds: [] }
  workspaces.push(childWorkspace)
  let childSpace = host.store.createSpace({ name: 'Iteration child auto review fixture' })
  host.store.bindWorkspace({ spaceId: childSpace.id, workspace: { id: childWorkspace.id, path: repo2Dir, title: childWorkspace.title }, repoFacts: { repoName: REPO, remote: { host: 'github.com', owner: OWNER, repo: REPO, url: `https://github.com/${OWNER}/${REPO}` }, account: { status: 'verified', login: 'owner' }, devBranch: { name: 'dev' } } })
  childSpace = host.store.getSpace(childSpace.id)
  host.store.setOwnerSession({ spaceId: childSpace.id, sessionId: 'session-owner', workspaceId: childWorkspace.id })
  const rootRef = parseIssueReference(`${OWNER}/${REPO}#2`)
  const childRef = parseIssueReference(`${OWNER}/${REPO}#3`)
  const issueFor = n => ({ number: n, title: 'Iteration review fixture ' + n, body: 'Original iteration requirements for #' + n, state: 'OPEN', labels: [], url: `https://github.com/${OWNER}/${REPO}/issues/${n}`, author: { login: 'owner' }, updatedAt: '2026-12-21T00:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [] })
  const rootIssue = issueFor(2); const childIssue = issueFor(3)
  const rootPlanItem = { key: rootRef.key, role: 'root', title: rootIssue.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  const childPlanItem = { key: childRef.key, role: 'child', title: childIssue.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  host.intakeStore.takeOverPlan({ space: childSpace, rootRef, rootIssue, plan: { version: 1, items: [rootPlanItem, childPlanItem], ignored: [], ignoredTotal: 0 }, included: [{ item: rootPlanItem, ref: rootRef, issue: rootIssue }, { item: childPlanItem, ref: childRef, issue: childIssue }], sessionId: 'session-main', startRequested: true })
  const childIntake = host.intakeStore.getTakeover(childRef)
  assert.equal(childIntake.parentKey, rootRef.key)
  const { record: childExec } = host.executionStore.acquireSeat({ space: childSpace, intake: childIntake, slot: { status: 'granted', slotId: 'slot-child', issueKey: childRef.key, spaceId: childSpace.id, resources: [] } })
  host.executionStore.update(childExec.id, next => {
    next.worktreeId = 'wt-child'; next.worktreePath = repo2Dir; next.branch = 'issue/auto-child'; next.baseCommit = baseCommit
    next.originalSessionId = 'session-executor-child'; next.sessionId = 'session-executor-child'; next.status = 'dispatched'
    next.sessions.push({ sessionId: 'session-executor-child', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: childWorkspace.id })
    next.deliveries.push({ id: 'child-delivery-1', sessionId: 'session-executor-child', requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null })
    next.seats.at(-1).deliveryId = 'child-delivery-1'
  })
  host.executionStore.releaseSeat(childExec.id, { reason: 'settled:latest-root-turn-ended+no-background-activity+native-quiescence' })
  const childReview = await waitFor(() => { const found = host.reviewStore.list().find(item => item.executionId === childExec.id); return found?.briefings?.some(item => item.outcome === 'accepted' || item.outcome === 'observed') ? found : null }, 'auto-started iteration child review with confirmed briefing')
  assert.equal(created.length, 2)
  assert.equal(childReview.status, 'in-review')
  assert.equal(childReview.reviewer.sessionId, 'session-reviewer-auto-2')
  assert.equal(childReview.executorSessionId, 'session-executor-child')
  assert.equal(childReview.currentCandidate.commit, childCandidate)
  assert.equal(childReview.baseCommit, baseCommit)
  assert.equal(childReview.branch, 'issue/auto-child')
  assert.equal(childReview.requirements.source, childIssue.url)
  assert.equal(childReview.requirements.body, childIssue.body)
  assert.deepEqual(permissions, [{ sessionId: 'session-reviewer-auto', preset: 'read-only' }, { sessionId: 'session-reviewer-auto-2', preset: 'read-only' }])
  assert.deepEqual(prompts.map(item => item.sessionId), ['session-reviewer-auto', 'session-reviewer-auto-2'])
  assert.match(prompts[1].content.map(part => part.text ?? '').join('\n'), /Original iteration requirements for #3/)
  assert.equal(prompts.some(item => ['session-main', 'session-owner', 'session-executor', 'session-executor-child'].includes(item.sessionId)), false)
  assert.equal(entries().filter(entry => entry.auto === true && entry.status === 'running').length, 2)
  assert.equal(host.hiveRemote.capacity().settings.review.occupied, 2)
})
