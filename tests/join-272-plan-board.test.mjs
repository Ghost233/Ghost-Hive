import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { openWorkRecordStore } from '../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { openParticipationStore } from '../plugin/dsh-ghost-hive/lib/participation.js'
import { handoverIssueExecution, recoverIssueFromTicket, HandoverError } from '../plugin/dsh-ghost-hive/lib/handover/index.js'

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

const OWNER = 'acme'
const REPO = 'alpha'
const REPO_KEY = `github.com/${OWNER}/${REPO}`
const ISSUE_NUMBER = 272
const ISSUE_KEY = `${REPO_KEY}#${ISSUE_NUMBER}`
const NOW = '2026-12-29T06:00:00.000Z'

function isolatedEnv(root) {
  const home = path.join(root, 'home')
  const xdg = path.join(root, 'xdg')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(xdg, { recursive: true })
  const env = { ...process.env }
  delete env.GH_CONFIG_DIR
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  delete env.GIT_CONFIG
  env.HOME = home
  env.XDG_CONFIG_HOME = xdg
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_AUTHOR_NAME = 'Hive Test'
  env.GIT_AUTHOR_EMAIL = 'hive-test@example.invalid'
  env.GIT_COMMITTER_NAME = 'Hive Test'
  env.GIT_COMMITTER_EMAIL = 'hive-test@example.invalid'
  return env
}

function git(cwd, args, env) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeAxes(note) {
  return Object.fromEntries(REVIEW_AXES.map(axis => [axis, { checked: true, evidence: note }]))
}

function makeFinding(id, summary, priorFindingId = undefined) {
  return {
    id,
    category: 'requirement-omission',
    summary,
    evidence: `核对确认：${summary}`,
    location: 'impl.js:1',
    ...(priorFindingId ? { priorFindingId } : {}),
  }
}

function makePlanRecord({ workKey = 'wr-2720000000000001', spaceId = 'sp-a', issueKey = ISSUE_KEY, status = 'deferred', receiptUrl = null, baselineUrl = null, updatedAt = NOW }) {
  const [repoKey, numStr] = issueKey.split('#')
  const [, owner, repo] = repoKey.split('/')
  const number = Number(numStr)
  return {
    workKey,
    issueKey,
    spaceId,
    ref: { host: 'github.com', owner, repo, number, repoKey, key: issueKey, url: `https://github.com/${owner}/${repo}/issues/${number}` },
    role: 'execution',
    kind: 'plan',
    node: 'plan',
    title: `执行计划 · ${owner}/${repo}#${number}`,
    summary: '维护工单唯一执行计划评论',
    nextSteps: [],
    blockers: [],
    evidence: [],
    status,
    baseline: baselineUrl ? { comment: { id: '100', url: baselineUrl } } : null,
    receipt: receiptUrl ? { commentId: '101', url: receiptUrl } : null,
    markdown: `### 执行计划\n<!-- ghost-hive-issue-plan v1 issue=${issueKey} -->\n`,
    createdAt: NOW,
    updatedAt,
  }
}

function makeWorkRecord({ workKey, spaceId = 'sp-a', issueKey = ISSUE_KEY, role = 'execution', kind = 'note', node = 'execution', status = 'verified', title = '普通记录', summary = '普通内容', receiptUrl = null, baselineUrl = null, evidence = [], binding = null, nextSteps = [], updatedAt = NOW }) {
  const [repoKey, numStr] = issueKey.split('#')
  const [, owner, repo] = repoKey.split('/')
  const number = Number(numStr)
  return {
    workKey,
    issueKey,
    spaceId,
    ref: { host: 'github.com', owner, repo, number, repoKey, key: issueKey, url: `https://github.com/${owner}/${repo}/issues/${number}` },
    role,
    kind,
    node,
    title,
    summary,
    nextSteps,
    blockers: [],
    evidence,
    source: binding ? { role, sessionId: 'sess-src', binding } : { role, sessionId: 'sess-src', binding: { type: 'execution', spaceId, executionId: 'ex-1' } },
    status,
    baseline: baselineUrl ? { comment: { id: '900', url: baselineUrl } } : null,
    receipt: receiptUrl ? { commentId: '901', url: receiptUrl } : null,
    markdown: `### ${title}\n\n${summary}\n<!-- ghost-hive-work-record v1 issue=${issueKey} key=${workKey} content=${'a'.repeat(64)} -->\n`,
    createdAt: NOW,
    updatedAt,
  }
}

function setupJointHandoverWorld(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-272-plan-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = isolatedEnv(root)
  const repoDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt-272')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })

  git(repoDir, ['init', '-b', 'main'], env)
  fs.writeFileSync(path.join(repoDir, 'impl.js'), 'export const step = 0\n')
  git(repoDir, ['add', '.'], env)
  git(repoDir, ['commit', '-m', 'init'], env)
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD'], env)
  git(repoDir, ['remote', 'add', 'origin', `https://github.com/${OWNER}/${REPO}.git`], env)
  git(repoDir, ['worktree', 'add', '-b', 'task/272-join', wtDir, baseCommit], env)

  const commit = step => {
    fs.writeFileSync(path.join(wtDir, 'impl.js'), `export const step = ${step}\n`)
    git(wtDir, ['add', '.'], env)
    git(wtDir, ['commit', '-m', `fix: step ${step}`], env)
    return git(wtDir, ['rev-parse', 'HEAD'], env)
  }
  const c1 = commit(1)
  const c2 = commit(2)
  const c3 = commit(3)
  const c4 = commit(4)

  const commonDir = git(wtDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], env)
  const realWt = fs.realpathSync(wtDir)

  const space = {
    id: 'sp-a',
    name: 'Alpha Space',
    multiRepoMode: false,
    lifecycle: 'active',
    repo: { workspaceId: 'ws-main', workspacePath: fs.realpathSync(repoDir), repoName: REPO, remote: { url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO } },
  }
  const intake = {
    id: 'intake-272',
    spaceId: 'sp-a',
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: OWNER,
    repo: REPO,
    number: ISSUE_NUMBER,
    title: '待同步计划与仲裁升级联合验证',
    url: `https://github.com/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}`,
    issueState: 'OPEN',
    mainSessionId: 'main-1',
    takeover: { takenOverAt: NOW, sessionId: 'main-1' },
  }

  const execFile = path.join(stateDir, 'executions.json')
  const executionRecord = {
    id: 'ex-272',
    spaceId: 'sp-a',
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: OWNER,
    repo: REPO,
    number: ISSUE_NUMBER,
    issueKey: ISSUE_KEY,
    dispatchId: 'disp-272',
    worktreeId: 'wt-272',
    worktreePath: realWt,
    branch: 'task/272-join',
    baseCommit,
    status: 'active',
    originalSessionId: 'exec-1',
    sessionId: 'exec-1',
    sessions: [{ sessionId: 'exec-1', workspaceId: 'ws-exec', openedAt: NOW, replaces: null, reason: 'initial' }],
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: NOW, deliveryId: 'd-init', releasedAt: null, releaseReason: null, releaseCount: 0 }],
    model: { selection: { provider: 'fixture', model: 'initial-model' } },
    deliveries: [{ id: 'd-init', sessionId: 'exec-1', status: 'accepted', userSeq: 1, endSeq: 2, endKind: 'completed' }],
    compaction: { count: 0 },
    testRuns: [],
    handovers: [],
  }
  fs.writeFileSync(execFile, JSON.stringify({ version: 1, executions: [executionRecord] }, null, 2))

  const stoppedReview = {
    id: 'rv-stopped',
    spaceId: 'sp-a',
    repoKey: REPO_KEY,
    number: ISSUE_NUMBER,
    issueKey: ISSUE_KEY,
    executionId: 'ex-272',
    worktreePath: realWt,
    branch: 'task/272-join',
    baseCommit,
    executorSessionId: 'exec-1',
    activeExecutorSessionId: 'exec-1',
    requirements: { source: intake.url, title: intake.title, body: '处理空输入' },
    reviewer: { sessionId: 'reviewer-1' },
    status: 'adjudication-required',
    mergeAuthorized: false,
    currentCandidate: { commit: c3, round: 3, submittedAt: NOW, ownerSessionId: 'exec-1' },
    rounds: [c1, c2, c3].map((sha, i) => ({
      round: i + 1,
      verdict: 'fail',
      candidateCommit: sha,
      reviewerSessionId: 'reviewer-1',
      executorSessionId: 'exec-1',
      reviewedAt: NOW,
      changedFiles: ['impl.js'],
      skills: [],
      axes: makeAxes(`round-${i + 1}`),
      findings: [makeFinding(`f-r${i + 1}`, '空输入崩溃')],
      tests: [{ command: 'node --test', exitCode: 1, summary: 'fail', native: { sessionId: 'exec-1', seq: i + 1, head: sha, cwd: realWt } }],
      fixAttempts: [],
      fixRequest: null,
    })),
  }
  const followReview = {
    id: 'rv-follow',
    spaceId: 'sp-a',
    repoKey: REPO_KEY,
    number: ISSUE_NUMBER,
    issueKey: ISSUE_KEY,
    executionId: 'ex-272',
    worktreePath: realWt,
    branch: 'task/272-join',
    baseCommit,
    executorSessionId: 'exec-1',
    activeExecutorSessionId: 'exec-1',
    requirements: { source: intake.url, title: intake.title, body: '处理空输入' },
    reviewer: { sessionId: 'reviewer-2' },
    status: 'fix-requested',
    mergeAuthorized: false,
    currentCandidate: { commit: c4, round: 1, submittedAt: NOW, ownerSessionId: 'exec-1' },
    rounds: [{
      round: 1,
      verdict: 'fail',
      candidateCommit: c4,
      reviewerSessionId: 'reviewer-2',
      executorSessionId: 'exec-1',
      reviewedAt: NOW,
      changedFiles: ['impl.js'],
      skills: [],
      axes: makeAxes('targeted'),
      findings: [makeFinding('f-still', '空输入崩溃', 'f-r3')],
      tests: [{ command: 'node --test', exitCode: 1, summary: 'still fail', native: { sessionId: 'exec-1', seq: 4, head: c4, cwd: realWt } }],
      fixAttempts: [],
      fixRequest: null,
    }],
  }
  const revFile = path.join(stateDir, 'reviews.json')
  fs.writeFileSync(revFile, JSON.stringify({ version: 1, reviews: [stoppedReview, followReview] }, null, 2))

  const adjFile = path.join(stateDir, 'adjudications.json')
  const adjudication = {
    id: 'adj-272',
    spaceId: 'sp-a',
    repoKey: REPO_KEY,
    number: ISSUE_NUMBER,
    issueKey: ISSUE_KEY,
    reviewId: 'rv-stopped',
    executionId: 'ex-272',
    executorSessionId: 'exec-1',
    reviewerSessionId: 'reviewer-1',
    adjudicator: { sessionId: 'arbiter-1' },
    status: 'returned',
    conclusion: 'missed-fix',
    releaseAuthorized: false,
    mergeAuthorized: false,
    items: [{
      round: 3,
      findingId: 'f-r3',
      summary: '空输入崩溃',
      basis: '原单明确要求处理空输入，候选 c3 未覆盖',
      established: true,
      requiredInIssue: true,
      blocking: true,
    }],
    evidence: '对照原单与三轮审查，空输入崩溃属实。',
    returnAttempts: [{ deliveryId: 'targeted-return', sessionId: 'exec-1', outcome: 'accepted', at: NOW, detail: null }],
    delivery: { deliveryId: 'targeted-return', sessionId: 'exec-1', outcome: 'accepted', at: NOW },
    routedTo: null,
    handoff: null,
    createdAt: NOW,
    updatedAt: NOW,
  }
  fs.writeFileSync(adjFile, JSON.stringify({ version: 1, adjudications: [adjudication] }, null, 2))

  const executionStore = openExecutionStore(execFile)
  const reviewStore = openReviewStore(revFile)
  const adjudicationStore = openAdjudicationStore(adjFile)
  const workStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  const worktreeStore = {
    getById: () => ({ id: 'wt-272', path: realWt, repoIdentity: commonDir, branch: 'task/272-join', baseCommit }),
    getByIssue: () => ({ id: 'wt-272', path: realWt, repoIdentity: commonDir, branch: 'task/272-join', baseCommit }),
  }

  const sessions = [
    { sessionId: 'exec-1', cwd: realWt, parentSessionId: null },
    { sessionId: 'exec-2', cwd: realWt, parentSessionId: null },
    { sessionId: 'reviewer-1', cwd: realWt, parentSessionId: null },
    { sessionId: 'reviewer-1-child', cwd: realWt, parentSessionId: 'reviewer-1' },
    { sessionId: 'reviewer-2', cwd: realWt, parentSessionId: null },
    { sessionId: 'arbiter-1', cwd: realWt, parentSessionId: null },
    { sessionId: 'arbiter-1-child', cwd: realWt, parentSessionId: 'arbiter-1' },
  ]
  const prompts = []
  const modelCalls = []
  const sessionController = {
    async list() { return { items: sessions } },
    async state({ sessionId }) { return { sessionId, running: false, pendingInput: [], queue: [] } },
    async events({ address }) {
      const sid = address.sessionId
      if (sid === 'exec-1') {
        return {
          items: [
            { seq: 1, type: 'user/message', data: { source: { rpcId: 'd-init' }, content: [{ type: 'text', text: `[HIVE-DISPATCH issue=${ISSUE_KEY}]` }] } },
            { seq: 2, type: 'turn/end', data: { turn: 1, reason: 'completed' } },
          ],
        }
      }
      return { items: [] }
    },
    async prompt({ requestId, sessionId, content }) {
      prompts.push({ requestId, sessionId, text: content.map(p => p.text).join('\n') })
      return { accepted: true }
    },
    async resolveAgent(sessionId) {
      return {
        agent: {
          model: {
            select(selection) { modelCalls.push({ sessionId, selection }) },
          },
        },
      }
    },
  }
  const execWorkspace = { id: 'ws-exec', title: 'wt-272', path: realWt, sessionIds: sessions.map(s => s.sessionId) }
  const workspaceRegistry = {
    get: id => (id === 'ws-exec' ? execWorkspace : null),
    list: () => [execWorkspace],
    create: async () => execWorkspace,
    attachSession: async () => execWorkspace,
  }

  return {
    root, env, repoDir, wtDir: realWt, c3, c4, space, intake,
    executionStore, reviewStore, adjudicationStore, workStore, worktreeStore,
    sessionController, workspaceRegistry, prompts, modelCalls,
  }
}

test('unsynced plan blocks post-adjudication model-upgrade handover and non-read-only recovery without blocking read-only investigation', async t => {
  const w = setupJointHandoverWorld(t)
  // Save a deferred (unsynced) real #251 plan record.
  w.workStore.save(makePlanRecord({ status: 'deferred' }))

  let modelLookupCount = 0
  const upgradedModel = async () => {
    modelLookupCount += 1
    return { selection: { provider: 'fixture', model: 'upgraded-model' }, source: 'global' }
  }

  // 1) Direct formal handover (owner-transfer with adjudicationId + upgraded model) MUST be blocked before model upgrade or prompt delivery.
  await assert.rejects(
    () => handoverIssueExecution({
      space: w.space,
      intake: w.intake,
      executionStore: w.executionStore,
      reviewStore: w.reviewStore,
      adjudicationStore: w.adjudicationStore,
      worktreeStore: w.worktreeStore,
      workStore: w.workStore,
      sessionController: w.sessionController,
      workspaceRegistry: w.workspaceRegistry,
      kind: 'owner-transfer',
      adjudicationId: 'adj-272',
      targetSessionId: 'exec-2',
      modelForRole: upgradedModel,
      reason: '仲裁后模型升级转交',
    }),
    err => err instanceof HandoverError && err.code === 'HANDOVER_SYNC_REQUIRED',
  )
  assert.equal(modelLookupCount, 0, 'must not resolve/upgrade model before plan sync gate passes')
  assert.equal(w.modelCalls.length, 0, 'must not switch target model when plan sync is pending')
  assert.equal(w.prompts.length, 0, 'must not prompt successor when plan sync is pending')
  assert.equal(w.executionStore.getById('ex-272').sessionId, 'exec-1')
  assert.equal(w.reviewStore.getById('rv-follow').executorSessionId, 'exec-1')

  // Fake gh CLI for recoverIssueFromTicket (isolated env, zero network).
  const ghState = {
    issue: {
      number: ISSUE_NUMBER, title: w.intake.title, body: '处理空输入', state: 'open', locked: false,
      html_url: w.intake.url, updated_at: NOW, user: { login: 'dev' }, labels: [], comments: 0,
    },
    comments: [],
  }
  const fakeExec = async (cmd, args) => {
    if (cmd !== 'gh') throw new Error(`unexpected command: ${cmd}`)
    const endpoint = args.find(a => typeof a === 'string' && a.startsWith('repos/')) ?? ''
    if (args[0] === 'issue' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: ISSUE_NUMBER,
          title: w.intake.title,
          body: '处理空输入',
          state: 'OPEN',
          url: w.intake.url,
          updatedAt: NOW,
          labels: [],
        }),
        stderr: '',
      }
    }
    if (args.includes('user')) return { stdout: args.includes('--jq') ? 'dev\n' : JSON.stringify({ login: 'dev' }), stderr: '' }
    if (endpoint.includes('/comments')) return { stdout: JSON.stringify(args.includes('--slurp') ? [ghState.comments] : ghState.comments), stderr: '' }
    if (endpoint.includes('/pulls')) return { stdout: JSON.stringify(args.includes('--slurp') ? [[]] : []), stderr: '' }
    if (endpoint.includes(`/issues/${ISSUE_NUMBER}`)) return { stdout: JSON.stringify(ghState.issue), stderr: '' }
    return { stdout: JSON.stringify([]), stderr: '' }
  }
  const recoveryOpts = {
    ref: { host: 'github.com', owner: OWNER, repo: REPO, number: ISSUE_NUMBER, repoKey: REPO_KEY, key: ISSUE_KEY, url: w.intake.url },
    space: w.space,
    repo: w.space.repo,
    intake: w.intake,
    executionStore: w.executionStore,
    reviewStore: w.reviewStore,
    adjudicationStore: w.adjudicationStore,
    worktreeStore: w.worktreeStore,
    workStore: w.workStore,
    sessionController: w.sessionController,
    workspaceRegistry: w.workspaceRegistry,
    targetSessionId: 'exec-2',
    modelForRole: upgradedModel,
    exec: fakeExec,
    env: w.env,
    ghPath: 'gh',
  }

  // 2) Read-only investigation MUST succeed despite the pending plan record.
  const readOnly = await recoverIssueFromTicket({ ...recoveryOpts, readOnly: true })
  assert.equal(readOnly.mode, 'read-only')
  assert.equal(readOnly.handover, null)
  assert.equal(readOnly.execution.sessionId, 'exec-1')

  // 3) Non-read-only recovery MUST be blocked by the pending plan record.
  await assert.rejects(
    () => recoverIssueFromTicket({ ...recoveryOpts, readOnly: false }),
    err => err instanceof HandoverError && err.code === 'HANDOVER_SYNC_REQUIRED',
  )
  assert.equal(w.prompts.length, 0)
  assert.equal(w.executionStore.getById('ex-272').sessionId, 'exec-1')

  // 4) Once the plan record is verified, original role independence and one-time missed-fix boundaries remain enforced.
  w.workStore.save(makePlanRecord({ status: 'verified', receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}#issuecomment-101` }))

  for (const [targetSessionId, expectedCode] of [
    ['arbiter-1', 'HANDOVER_ADJUDICATION_CONFLICT'],
    ['arbiter-1-child', 'HANDOVER_ADJUDICATION_CONFLICT'],
    ['reviewer-1', 'HANDOVER_REVIEW_CONFLICT'],
    ['reviewer-1-child', 'HANDOVER_REVIEW_CONFLICT'],
    ['reviewer-2', 'HANDOVER_REVIEW_CONFLICT'],
  ]) {
    await assert.rejects(
      () => handoverIssueExecution({
        space: w.space, intake: w.intake, executionStore: w.executionStore, reviewStore: w.reviewStore,
        adjudicationStore: w.adjudicationStore, worktreeStore: w.worktreeStore, workStore: w.workStore,
        sessionController: w.sessionController, workspaceRegistry: w.workspaceRegistry,
        kind: 'owner-transfer', adjudicationId: 'adj-272', targetSessionId, modelForRole: upgradedModel,
      }),
      err => err instanceof HandoverError && err.code === expectedCode,
    )
  }

  // Wrong adjudicationId still rejected.
  await assert.rejects(
    () => handoverIssueExecution({
      space: w.space, intake: w.intake, executionStore: w.executionStore, reviewStore: w.reviewStore,
      adjudicationStore: w.adjudicationStore, worktreeStore: w.worktreeStore, workStore: w.workStore,
      sessionController: w.sessionController, workspaceRegistry: w.workspaceRegistry,
      kind: 'owner-transfer', adjudicationId: 'adj-nonexistent', targetSessionId: 'exec-2', modelForRole: upgradedModel,
    }),
    err => err instanceof HandoverError && err.code === 'ADJUDICATION_REPAIR_NOT_FAILED',
  )

  // Same model (no upgrade) still rejected.
  await assert.rejects(
    () => handoverIssueExecution({
      space: w.space, intake: w.intake, executionStore: w.executionStore, reviewStore: w.reviewStore,
      adjudicationStore: w.adjudicationStore, worktreeStore: w.worktreeStore, workStore: w.workStore,
      sessionController: w.sessionController, workspaceRegistry: w.workspaceRegistry,
      kind: 'owner-transfer', adjudicationId: 'adj-272', targetSessionId: 'exec-2',
      modelForRole: async () => ({ selection: { provider: 'fixture', model: 'initial-model' }, source: 'global' }),
    }),
    err => err instanceof HandoverError && err.code === 'ADJUDICATION_REPAIR_MODEL_REQUIRED',
  )
  assert.equal(w.executionStore.getById('ex-272').sessionId, 'exec-1')

  // Independent successor + upgraded model succeeds after plan sync.
  const moved = await handoverIssueExecution({
    space: w.space, intake: w.intake, executionStore: w.executionStore, reviewStore: w.reviewStore,
    adjudicationStore: w.adjudicationStore, worktreeStore: w.worktreeStore, workStore: w.workStore,
    sessionController: w.sessionController, workspaceRegistry: w.workspaceRegistry,
    kind: 'owner-transfer', adjudicationId: 'adj-272', targetSessionId: 'exec-2',
    modelForRole: upgradedModel, reason: '计划同步后升级模型转交',
  })
  assert.equal(moved.execution.sessionId, 'exec-2')
  assert.equal(moved.handover.adjudicationId, 'adj-272')
  assert.equal(moved.handover.latestConfig.model.selection.model, 'upgraded-model')
  const updatedFollow = w.reviewStore.getById('rv-follow')
  assert.equal(updatedFollow.executorSessionId, 'exec-2')
  assert.equal(updatedFollow.executorTransfers.at(-1).toSessionId, 'exec-2')
  assert.equal(updatedFollow.rounds.at(-1).fixRequest.deliveryId, moved.handover.deliveryId)
  assert.equal(updatedFollow.rounds.at(-1).fixRequest.sessionId, 'exec-2')
  assert.equal(updatedFollow.rounds.at(-1).fixAttempts.at(-1).deliveryId, moved.handover.deliveryId)
  assert.equal(w.reviewStore.getById('rv-stopped').rounds.length, 3)
  assert.ok(w.prompts.at(-1).text.includes('adj-272'))
  assert.ok(w.prompts.at(-1).text.includes(w.c3))
  assert.ok(w.prompts.at(-1).text.includes(w.c4))
})

test('HiveRemoteService routes real plan and independent review records into taskDetail while ordinary records never impersonate a plan', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-board-svc-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const participationStore = openParticipationStore(path.join(root, 'participations.json'))
  const workRecordStore = openWorkRecordStore(path.join(root, 'work-records.json'))

  const planIssueKey = `${REPO_KEY}#273`
  const noPlanIssueKey = `${REPO_KEY}#274`

  // Real #251 plan record (kind: plan, node: plan, ghost-hive-issue-plan marker).
  workRecordStore.save(makePlanRecord({
    workKey: 'wr-2730000000000001',
    spaceId: 'sp-a',
    issueKey: planIssueKey,
    status: 'verified',
    receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1001`,
    updatedAt: '2026-12-29T05:00:00.000Z',
  }))
  // Real #270 independent review record (kind: review, node: review, role: reviewer).
  workRecordStore.save(makeWorkRecord({
    workKey: 'wr-2730000000000002',
    spaceId: 'sp-a',
    issueKey: planIssueKey,
    role: 'reviewer',
    kind: 'review',
    node: 'review',
    title: '独立审查 · rv-273 第 1 轮',
    summary: '发现 1 项阻塞问题',
    receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1002`,
    binding: { type: 'review', reviewId: 'rv-273', round: 1, candidateCommit: '1'.repeat(40), verdict: 'fail' },
    updatedAt: '2026-12-29T05:10:00.000Z',
  }))
  // Real #270 arbitration record (kind: arbitration, node: review, role: arbiter).
  workRecordStore.save(makeWorkRecord({
    workKey: 'wr-2730000000000003',
    spaceId: 'sp-a',
    issueKey: planIssueKey,
    role: 'arbiter',
    kind: 'arbitration',
    node: 'review',
    title: '独立仲裁 · adj-273',
    summary: '裁定漏修',
    receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1003`,
    binding: { type: 'arbitration', adjudicationId: 'adj-273', reviewId: 'rv-273', conclusion: 'missed-fix' },
    updatedAt: '2026-12-29T05:20:00.000Z',
  }))
  // Newer ordinary record with tempting baseline/evidence must NOT impersonate a plan.
  workRecordStore.save(makeWorkRecord({
    workKey: 'wr-2730000000000004',
    spaceId: 'sp-a',
    issueKey: planIssueKey,
    role: 'execution',
    kind: 'note',
    node: 'execution',
    title: '普通执行计划说明',
    summary: '普通评论',
    receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1999`,
    baselineUrl: `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1998`,
    evidence: [{ label: '原始计划评论', url: `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1997` }],
    updatedAt: '2026-12-29T05:30:00.000Z',
  }))
  // Cross-space plan record must NEVER leak into sp-a.
  workRecordStore.save(makePlanRecord({
    workKey: 'wr-2730000000000099',
    spaceId: 'sp-hidden',
    issueKey: planIssueKey,
    status: 'verified',
    receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-9999`,
    updatedAt: '2026-12-29T05:59:00.000Z',
  }))

  // Second issue with ONLY ordinary + review records (no plan record).
  workRecordStore.save(makeWorkRecord({
    workKey: 'wr-2740000000000001',
    spaceId: 'sp-a',
    issueKey: noPlanIssueKey,
    role: 'reviewer',
    kind: 'review',
    node: 'review',
    title: '独立审查 · rv-274 第 1 轮',
    summary: '通过',
    receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/274#issuecomment-2001`,
    binding: { type: 'review', reviewId: 'rv-274', round: 1, candidateCommit: '2'.repeat(40), verdict: 'pass' },
    updatedAt: '2026-12-29T05:00:00.000Z',
  }))
  workRecordStore.save(makeWorkRecord({
    workKey: 'wr-2740000000000002',
    spaceId: 'sp-a',
    issueKey: noPlanIssueKey,
    role: 'execution',
    kind: 'note',
    node: 'execution',
    title: '普通说明',
    summary: '并非计划',
    receiptUrl: `https://github.com/${OWNER}/${REPO}/issues/274#issuecomment-2002`,
    baselineUrl: `https://github.com/${OWNER}/${REPO}/issues/274#issuecomment-2003`,
    updatedAt: '2026-12-29T05:10:00.000Z',
  }))

  const visibleSpaces = [{ id: 'sp-a', name: 'Alpha Space', multiRepoMode: false, repo: { workspaceId: 'ws-a', repoName: REPO } }]
  const intakes = [
    {
      id: 'i-273', spaceId: 'sp-a', spaceName: 'Alpha Space', repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO,
      number: 273, title: '计划与审查详情联动', url: `https://github.com/${OWNER}/${REPO}/issues/273`, issueState: 'OPEN',
      mainSessionId: 'sess-main-a',
      plan: { generatedAt: NOW, scope: 'single', items: [{ key: planIssueKey, repoKey: REPO_KEY, number: 273, title: '273', included: true, executableScope: 'ready' }] },
      takeover: { takenOverAt: NOW, sessionId: 'sess-main-a' },
    },
    {
      id: 'i-274', spaceId: 'sp-a', spaceName: 'Alpha Space', repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO,
      number: 274, title: '无计划工单', url: `https://github.com/${OWNER}/${REPO}/issues/274`, issueState: 'OPEN',
      mainSessionId: 'sess-main-a',
      plan: { generatedAt: NOW, scope: 'single', items: [{ key: noPlanIssueKey, repoKey: REPO_KEY, number: 274, title: '274', included: true, executableScope: 'ready' }] },
      takeover: { takenOverAt: NOW, sessionId: 'sess-main-a' },
    },
  ]
  const reviews = [
    { id: 'rv-273', spaceId: 'sp-a', issueKey: planIssueKey, status: 'changes-requested', currentCandidate: { commit: '1'.repeat(40) }, rounds: [{ round: 1, verdict: 'fail', candidateCommit: '1'.repeat(40), findings: [{ id: 'f1', summary: '阻塞项' }], tests: [{ command: 'node --test', exitCode: 1 }] }] },
    { id: 'rv-hidden', spaceId: 'sp-hidden', issueKey: planIssueKey, status: 'passed', currentCandidate: { commit: '9'.repeat(40) }, rounds: [{ round: 1, verdict: 'pass', candidateCommit: '9'.repeat(40), findings: [], tests: [] }] },
  ]
  const ctx = {
    reflect: { provide: () => {}, set: () => {} },
    root: { scope: { dispose: () => {} } },
    scope: { effect: fn => fn?.() },
    provide: () => {},
    on: () => {},
    effect: () => () => {},
    get: name => name === 'agents' ? { list: () => [], get: () => null } : (name === 'sessionController' ? { list: async () => ({ items: [] }) } : null),
  }
  const service = new HiveRemoteService(ctx, {
    store: { listSpaces: () => visibleSpaces, getSpace: id => visibleSpaces.find(s => s.id === id) ?? null, findBinding: () => null },
    workspaceRegistry: { list: () => [{ id: 'ws-a', title: 'Alpha', sessionIds: ['sess-main-a'] }] },
    intakeStore: { listTakeovers: () => intakes },
    executionStore: { list: () => [] },
    reviewStore: { list: () => reviews },
    executionPrStore: { list: () => [] },
    participationStore,
    workRecordStore,
    canActSpace: id => id === 'sp-a',
  })

  const detail273 = await service.taskDetail(REPO_KEY, 273)
  assert.equal(detail273.plan.originalPlan.commentUrl, `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1001`, 'must use real plan record URL, never ordinary/review/arbitration/hidden-space records')
  assert.equal(detail273.workRecords.length, 4, 'plan + review + arbitration + ordinary records reach taskDetail, hidden space excluded')
  const byKey = new Map(detail273.workRecords.map(item => [item.workKey, item]))
  assert.equal(byKey.get('wr-2730000000000001').isPlan, true)
  assert.equal(byKey.get('wr-2730000000000001').planCommentUrl, `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1001`)
  for (const [k, url] of [
    ['wr-2730000000000002', `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1002`],
    ['wr-2730000000000003', `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1003`],
    ['wr-2730000000000004', `https://github.com/${OWNER}/${REPO}/issues/273#issuecomment-1999`],
  ]) {
    assert.equal(byKey.get(k).isPlan, false, `${k} must not impersonate a plan`)
    assert.equal(byKey.get(k).planCommentUrl, null, `${k} must not populate planCommentUrl`)
    assert.equal(byKey.get(k).receiptUrl, url, `${k} receiptUrl must still surface in taskDetail`)
  }
  assert.equal(detail273.deliveryEvidence.review.id, 'rv-273')
  assert.equal(detail273.deliveryEvidence.review.verdict, 'fail')
  assert.equal(detail273.deliveryEvidence.review.roundsCount, 1)
  assert.ok(!JSON.stringify(detail273).includes('9999'))
  assert.ok(!JSON.stringify(detail273).includes('rv-hidden'))

  const detail274 = await service.taskDetail(REPO_KEY, 274)
  assert.equal(detail274.plan.originalPlan.commentUrl, null, 'issue without real plan record keeps commentUrl null')
  assert.equal(detail274.workRecords.every(item => item.isPlan === false && item.planCommentUrl === null), true)

  const board = service.board()
  assert.equal(board.rows.length, 2)
  assert.ok(!JSON.stringify(board).includes('rv-hidden'))
})
