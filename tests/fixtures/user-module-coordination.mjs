// Reusable user-module same-repo coordination fixture (#330 and downstream P0 phases).
// Builds a real temp Git repository and real worktrees with persisted Hive stores;
// never touches daily instances, Home Repo state, or real GitHub remotes.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { prepareIssuePlan, planSyncWorkKey } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'

export const DEFAULT_USER_MODULE_REPO = Object.freeze({
  host: 'github.com',
  owner: 'acme-org',
  repo: 'user-service',
  repoKey: 'github.com/acme-org/user-service',
  remoteUrl: 'https://github.com/acme-org/user-service.git',
  devBranch: 'dev',
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function makeIssue(repo, number, title, body = '保持原工单范围与验收。') {
  const ref = parseIssueReference(`${repo.owner}/${repo.repo}#${number}`)
  return {
    ref,
    issue: {
      key: ref.key,
      repoKey: ref.repoKey,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      title,
      body,
      bodyExcerpt: body,
      bodyTruncated: false,
      state: 'OPEN',
      stateReason: null,
      labels: ['ready-for-agent'],
      url: ref.url,
      author: 'fixture',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      parent: null,
      subIssues: [],
      subIssuesTotal: 0,
      subIssuesTruncated: false,
      blockedBy: [],
      blockedByTotal: 0,
      blockedByTruncated: false,
      relationHistoryComplete: true,
      relationEvents: [],
      related: { explicit: [], plain: [] },
    },
  }
}

export function makePlanItem(repo, rootNumber, number, title, extra = {}) {
  const ref = parseIssueReference(`${repo.owner}/${repo.repo}#${number}`)
  const rootKey = `${repo.repoKey}#${rootNumber}`
  return {
    key: ref.key,
    repoKey: ref.repoKey,
    owner: ref.owner,
    repo: ref.repo,
    number,
    title,
    state: 'OPEN',
    url: ref.url,
    iterationKey: rootKey,
    requirementRevision: 1,
    requirementDigest: null,
    relation: extra.role === 'summary' ? 'summary' : 'native',
    role: extra.role ?? 'child',
    summary: extra.summary === true,
    included: true,
    cancelled: false,
    parentKey: extra.role === 'root' ? null : rootKey,
    dependencies: extra.dependencies ?? [],
    dependenciesMissing: [],
    dependencyDetails: [],
    dependencyBlockers: [],
    readiness: { readyToStart: extra.ready !== false, blockers: [] },
    executableScope: extra.summary ? 'summary' : 'ready',
    queue: { manualPriority: 0, ready: extra.summary !== true, readyAt: '2026-12-25T00:00:00.000Z' },
  }
}

export function makeAgent(id, cwd) {
  return {
    session: { id, header: { id, cwd } },
    model: { current: () => ({ provider: 'mock', model: 'mock-1' }) },
  }
}

export function savePlanBaseline({ workRecordStore, spaceId, repo, number, planInput, status = 'verified', sessionId = 'session-owner-1' }) {
  const ref = parseIssueReference(`${repo.owner}/${repo.repo}#${number}`)
  const prepared = prepareIssuePlan(ref, planInput)
  const workKey = planSyncWorkKey(spaceId, ref.key)
  const now = '2026-12-25T01:00:00.000Z'
  const baseline = status === 'verified'
    ? {
      comment: { rawId: `comment-${number}`, url: `${ref.url}#issuecomment-${number}`, author: 'hive-owner', digest: prepared.digest },
      plan: {
        issueKey: ref.key,
        goal: prepared.goal,
        explicitOrder: prepared.explicitOrder,
        note: prepared.note,
        steps: prepared.steps,
        markdown: prepared.markdown,
        digest: prepared.digest,
      },
      updatedAt: now,
    }
    : null
  return workRecordStore.save({
    workKey,
    issueKey: ref.key,
    ref: { host: ref.host, owner: ref.owner, repo: ref.repo, number: ref.number, repoKey: ref.repoKey, key: ref.key, url: ref.url },
    spaceId,
    role: 'owner',
    kind: 'plan',
    node: 'plan',
    source: { role: 'owner', sessionId, binding: { type: 'owner', spaceId, repoKey: ref.repoKey, ownerId: 'owner-user-service' } },
    action: null,
    receiptId: null,
    title: `执行计划 · ${ref.owner}/${ref.repo}#${ref.number}`,
    summary: prepared.goal ?? '维护工单唯一执行计划评论',
    tradeoffs: [],
    version: null,
    verification: [],
    evidence: [],
    nextSteps: [],
    blockers: [],
    markdown: prepared.markdown,
    digest: prepared.digest,
    contentDigest: null,
    redacted: prepared.redacted === true,
    origin: { role: 'owner', sessionId },
    baseline,
    pendingPlan: status === 'verified' ? null : { digest: prepared.digest, markdown: prepared.markdown },
    conflict: null,
    candidates: [],
    targetOperation: null,
    targetCommentId: null,
    preWriteRemoteDigest: null,
    expectedDigest: null,
    status,
    gap: null,
    receipt: null,
    candidate: null,
    absenceChecks: 0,
    baselineCommentIds: [],
    pendingWrite: false,
    attempts: [],
    createdAt: now,
    updatedAt: now,
    createdBy: sessionId,
    verifiedAt: status === 'verified' ? now : null,
    verifiedBySession: status === 'verified' ? sessionId : null,
    unavailableSince: null,
  })
}

export function createUserModuleFixture(t, { repo = DEFAULT_USER_MODULE_REPO } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-user-module-'))
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }))
  const stateDir = path.join(rootDir, 'state')
  const repoPath = path.join(rootDir, 'repos', repo.repo)
  const worktreesDir = path.join(rootDir, 'worktrees')
  fs.mkdirSync(path.join(repoPath, 'src', 'auth'), { recursive: true })
  fs.mkdirSync(worktreesDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })

  // Real Git repo with shared user-module auth logic.
  git(repoPath, ['init', '-b', repo.devBranch])
  git(repoPath, ['config', 'user.email', 'fixture@example.com'])
  git(repoPath, ['config', 'user.name', 'Hive Fixture'])
  fs.writeFileSync(path.join(repoPath, 'src', 'auth', 'session.js'), 'export function createSession(userId) { return { userId } }\n')
  fs.writeFileSync(path.join(repoPath, 'src', 'auth', 'login.js'), 'export function login() { return true }\n')
  fs.writeFileSync(path.join(repoPath, 'src', 'auth', 'reset-password.js'), 'export function resetPassword() { return true }\n')
  fs.writeFileSync(path.join(repoPath, 'src', 'auth', 'bind-email.js'), 'export function bindEmail() { return true }\n')
  git(repoPath, ['add', '.'])
  git(repoPath, ['commit', '-m', 'init user module'])
  git(repoPath, ['remote', 'add', 'origin', repo.remoteUrl])
  const baseCommit = git(repoPath, ['rev-parse', 'HEAD'])
  const repoIdentity = fs.realpathSync(path.join(repoPath, '.git'))

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'UserService', multiRepoMode: false })
  const sessionIds = [
    'session-manager-a',
    'session-manager-b',
    'session-owner-1',
    'session-exec-login',
    'session-exec-reset',
    'session-exec-email',
    'session-exec-standalone',
    'session-stranger',
  ]
  const workspace = { id: 'ws-user-service', path: repoPath, title: repo.repo, sessionIds }
  const workspaceRegistry = {
    get: id => id === workspace.id ? { ...workspace, sessionIds: [...workspace.sessionIds] } : undefined,
    list: () => [{ ...workspace, sessionIds: [...workspace.sessionIds] }],
  }
  hiveStore.bindWorkspace({
    spaceId: created.id,
    workspace,
    repoFacts: {
      remote: { name: 'origin', url: repo.remoteUrl, host: repo.host, owner: repo.owner, repo: repo.repo },
      account: { status: 'verified', login: 'fixture-bot', host: repo.host },
      devBranch: { name: repo.devBranch, source: 'local', ref: `refs/heads/${repo.devBranch}`, remote: null },
      repoName: repo.repo,
      gitRoot: repoPath,
    },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: 'session-owner-1' })
  const space = hiveStore.getSpace(created.id)

  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const arrangementStore = openOwnerArrangementStore(path.join(stateDir, 'owner-arrangements.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const workRecordStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))

  function createTicketWorktree({ number, branch, files = {}, commitFiles = {} }) {
    const wtPath = path.join(worktreesDir, `issue-${number}`)
    git(repoPath, ['worktree', 'add', '-b', branch, wtPath, baseCommit])
    for (const [rel, content] of Object.entries(commitFiles)) {
      const target = path.join(wtPath, rel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content)
    }
    if (Object.keys(commitFiles).length > 0) {
      git(wtPath, ['add', '.'])
      git(wtPath, ['commit', '-m', `issue #${number} commit`])
    }
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(wtPath, rel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content)
    }
    const wtRecord = worktreeStore.register({
      spaceId: space.id,
      repoKey: repo.repoKey,
      number,
      path: fs.realpathSync(wtPath),
      repoIdentity,
      branch,
      baseRef: repo.devBranch,
      baseCommit,
      status: 'ready',
      initialization: { status: 'done' },
    })
    return { wtPath: fs.realpathSync(wtPath), wtRecord }
  }

  function registerRunningExecution({ number, sessionId, worktreePath, branch, worktreeId = null, status = 'active' }) {
    const ref = parseIssueReference(`${repo.owner}/${repo.repo}#${number}`)
    const intake = intakeStore.getTakeover(ref)
    const { record } = executionStore.acquireSeat({
      space,
      intake,
      slot: { status: 'granted', slotId: `slot-${number}`, spaceId: space.id, issueKey: ref.key },
    })
    return executionStore.update(record.id, target => {
      target.worktreeId = worktreeId
      target.worktreePath = worktreePath
      target.branch = branch
      target.baseCommit = baseCommit
      target.sessionId = sessionId
      target.originalSessionId = sessionId
      target.sessions = [{ sessionId, replaces: null, reason: 'initial', at: '2026-12-25T01:00:00.000Z' }]
      target.status = status
    })
  }

  function takeoverMainPlan({ mainNumber, mainTitle, children, sessionId = 'session-manager-a' }) {
    const root = makeIssue(repo, mainNumber, mainTitle)
    const items = [makePlanItem(repo, mainNumber, mainNumber, mainTitle, { role: 'root', summary: true })]
    const included = []
    for (const child of children) {
      const entry = makeIssue(repo, child.number, child.title, child.body)
      const item = makePlanItem(repo, mainNumber, child.number, child.title, child.extra)
      items.push(item)
      included.push({ ref: entry.ref, issue: entry.issue, item })
    }
    return intakeStore.takeOverPlan({
      space,
      rootRef: root.ref,
      rootIssue: root.issue,
      plan: { version: 1, items },
      included,
      sessionId,
      startRequested: true,
    })
  }

  function takeoverStandalone({ number, title, body = '独立单需求正文（仅负责人可见摘要，不应泄漏原文）。', sessionId = 'session-owner-1' }) {
    const entry = makeIssue(repo, number, title, body)
    return intakeStore.takeOver({
      space,
      ref: entry.ref,
      issue: entry.issue,
      sessionId,
      startRequested: true,
      claimMainSession: false,
      standalone: {
        version: 1,
        kind: 'business-repo-standalone',
        repoKey: repo.repoKey,
        workspaceId: workspace.id,
        ownerId: space.repo.owner.id,
        ownerSessionId: 'session-owner-1',
        managerRole: 'repo-owner',
        initiatedBy: { kind: 'repo-owner', sessionId, workspaceId: workspace.id, ownerId: space.repo.owner.id },
      },
    })
  }

  return {
    rootDir,
    stateDir,
    repo,
    repoPath,
    repoIdentity,
    baseCommit,
    worktreesDir,
    workspace,
    workspaceRegistry,
    hiveStore,
    space,
    intakeStore,
    arrangementStore,
    executionStore,
    worktreeStore,
    workRecordStore,
    git,
    createTicketWorktree,
    registerRunningExecution,
    takeoverMainPlan,
    takeoverStandalone,
    savePlan: opts => savePlanBaseline({ workRecordStore, spaceId: space.id, repo, ...opts }),
    ownerAgent: () => makeAgent('session-owner-1', repoPath),
    strangerAgent: () => makeAgent('session-stranger', repoPath),
    agent: makeAgent,
  }
}
