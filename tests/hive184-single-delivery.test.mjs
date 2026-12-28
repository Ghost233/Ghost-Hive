// #184 fixed-candidate review #3: standalone formal merge and closing must follow the
// ORIGINAL issue requirement (formal merge / PR / report / publish / deploy) and
// real archived receipts. Real plugin tool entry, isolated local Git, offline gh stub.
import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../plugin/dsh-ghost-hive/lib/release-store.js'
import { openFinalMergeStore } from '../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { openReleaseDeployStore } from '../plugin/dsh-ghost-hive/lib/release-deploy.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openWorkRecordStore } from '../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { startIndependentReview, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { requestFinalPr } from '../plugin/dsh-ghost-hive/lib/release.js'
import { singleOriginalRequirement, singleMergeRequirementCheck, singleDirectPrRequirementCheck } from '../plugin/dsh-ghost-hive/lib/final-merge.js'

const { apply: applyPlugin } = await import('../plugin/dsh-ghost-hive/index.js')
const execFileAsync = promisify(execFile)
const REAL_GIT = (await execFileAsync('sh', ['-c', 'command -v git'])).stdout.trim()

const MAIN = 'session-main'
const REPO = 'github.com/acme-org/service'
const MAIN_KEY = REPO + '#60'
const MAIN_REF = 'acme-org/service#60'
const ISSUE_URL = 'https://github.com/acme-org/service/issues/60'
const TARGET = 'main'
const BRANCH = 'issue/184-single'
const ORIGIN_URL = 'https://github.com/acme-org/service.git'
const NOW = '2026-12-26T00:00:00.000Z'
const DEPLOY_BODY = '完成后需要正式合入并部署到 staging 环境。'
const MERGE_ONLY_BODY = '完成后需要正式合入，不要求发布或部署。'
const PR_ONLY_BODY = '本单仅需 PR，不要求合入；不要求发布或部署。'
const REPORT_ONLY_BODY = '仅需调研报告，无需代码变更，不要求合入或部署。'
const PUBLISH_BODY = '完成后需要正式合入，并需要发布标签为 v1.0.0 的 Release；不要求部署。'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ' 已对照原需求与候选提交核对。' }]))
}

function snapshotPr(entry) {
  return {
    number: entry.number,
    url: entry.url,
    state: entry.merged ? 'closed' : 'open',
    merged: Boolean(entry.merged),
    mergeCommitSha: entry.mergeCommitSha ?? null,
    mergeable: true,
    base: { owner: 'acme-org', repo: 'service' },
    baseRefName: entry.baseRefName,
    head: { owner: 'acme-org', repo: 'service' },
    headRefName: entry.headRefName,
    headSha: entry.headSha,
  }
}

function makePrAdapter({ remote, world }) {
  return {
    async create(request) {
      world.calls.create += 1
      await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      const number = 100 + world.registry.length + 1
      const entry = { number, url: 'https://github.com/acme-org/service/pull/' + number, headRefName: request.head, headSha: request.candidateCommit, baseRefName: request.base, state: 'open', merged: false }
      world.registry.push(entry)
      return { number, url: entry.url }
    },
    async read(request) {
      const found = world.registry.find(item => item.number === request.number) ?? null
      return found ? snapshotPr(found) : null
    },
    async find(request) {
      return world.registry.filter(item => item.headRefName === request.head && item.baseRefName === request.base).map(snapshotPr)
    },
    async pushHead(request) {
      await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      for (const item of world.registry) {
        if (item.headRefName === request.head) { item.headSha = request.candidateCommit; item.merged = false; item.mergeCommitSha = null }
      }
    },
  }
}

function makeAdapter({ remote, world, login = 'alice' }) {
  const { registry, issues, events, calls } = world
  return {
    async authenticate() { return { login } },
    async readPr(request) {
      const found = registry.find(item => item.number === request.number) ?? null
      return found ? snapshotPr(found) : null
    },
    async readProtection() { return {} },
    async readCheckConclusions() { return [] },
    async merge(request) {
      calls.merge += 1
      const pr = registry.find(item => item.number === request.number)
      if (!pr || pr.headSha !== request.candidateCommit || pr.merged) throw Object.assign(new Error('fixture: merge rejected'), { code: 'MERGE_REJECTED' })
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive184-merge-'))
      try {
        await execFileAsync('git', ['clone', remote, dir], { maxBuffer: 8 * 1024 * 1024 })
        await execFileAsync('git', ['-C', dir, 'config', 'user.email', 'hive@example.test'])
        await execFileAsync('git', ['-C', dir, 'config', 'user.name', 'Hive Test'])
        await execFileAsync('git', ['-C', dir, 'merge', '--no-ff', '--no-edit', request.candidateCommit], { maxBuffer: 8 * 1024 * 1024 })
        await execFileAsync('git', ['-C', dir, 'push', 'origin', TARGET])
        const mergeCommit = (await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim()
        pr.merged = true
        pr.mergeCommitSha = mergeCommit
        return { merged: true, sha: mergeCommit }
      } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    },
    async closeIssue(request) {
      calls.closeIssue += 1
      const issue = issues.get(request.number)
      const closedAt = new Date().toISOString()
      issue.state = 'closed'
      issue.closedAt = closedAt
      events.push({ id: 'evt-' + events.length, event: 'closed', actor: login, at: closedAt })
      return { number: issue.number, state: 'closed', closedAt }
    },
    async readIssue(request) {
      const found = issues.get(request.number)
      return found ? { ...found } : null
    },
    async readIssueEvents() { return events.map(entry => ({ ...entry })) },
    async readIntegrationState(request) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive184-state-'))
      try {
        await execFileAsync('git', ['init', '--quiet', dir])
        await execFileAsync('git', ['-C', dir, 'fetch', '--quiet', remote, 'refs/heads/' + request.branch], { maxBuffer: 8 * 1024 * 1024 })
        const tip = (await execFileAsync('git', ['-C', dir, 'rev-parse', 'FETCH_HEAD'])).stdout.trim()
        const present = await execFileAsync('git', ['-C', dir, 'cat-file', '-e', request.mergeCommit]).then(() => true, error => error?.code === 1 ? false : Promise.reject(error))
        if (!present) return { tip, containsMerge: false, parents: [], affectedPaths: [], revertedPaths: [], modifiedPaths: [] }
        const containsMerge = await execFileAsync('git', ['-C', dir, 'merge-base', '--is-ancestor', request.mergeCommit, 'FETCH_HEAD']).then(() => true, error => error?.code === 1 ? false : Promise.reject(error))
        const parentsText = (await execFileAsync('git', ['-C', dir, 'rev-parse', request.mergeCommit + '^1', request.mergeCommit + '^2'], { maxBuffer: 64 * 1024 })).stdout.trim()
        const parents = parentsText.split('\n').map(item => item.trim()).filter(Boolean)
        const nameStatus = (await execFileAsync('git', ['-C', dir, 'diff', '-r', '-M', '--name-status', '-z', request.mergeCommit + '^1', request.mergeCommit], { maxBuffer: 64 * 1024 })).stdout
        const tokens = nameStatus.split('\0').filter(token => token !== '')
        const affectedPaths = []
        for (let i = 0; i < tokens.length;) {
          const status = tokens[i]
          if (status.startsWith('R') || status.startsWith('C')) { affectedPaths.push({ path: tokens[i + 2], prevPath: tokens[i + 1], status: status.startsWith('R') ? 'renamed' : 'copied' }); i += 3 }
          else { affectedPaths.push({ path: tokens[i + 1], prevPath: null, status: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified' }); i += 2 }
        }
        const revertedPaths = []
        const modifiedPaths = []
        for (const entry of affectedPaths) {
          const drifted = await execFileAsync('git', ['-C', dir, 'diff', '--quiet', request.mergeCommit, 'FETCH_HEAD', '--', entry.path]).then(() => false, error => error?.code === 1 ? true : Promise.reject(error))
          if (!drifted) continue
          const backToBase = await execFileAsync('git', ['-C', dir, 'diff', '--quiet', request.mergeCommit + '^1', 'FETCH_HEAD', '--', entry.path]).then(() => true, error => error?.code === 1 ? false : Promise.reject(error))
          if (backToBase) revertedPaths.push(entry)
          else modifiedPaths.push(entry)
        }
        return { tip, containsMerge, parents, affectedPaths, revertedPaths, modifiedPaths }
      } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    },
  }
}

function addWorkRecords(stateDir, rows) {
  const store = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  for (const row of rows) store.save(row)
}

function preMergeRecords(spaceId) {
  const make = (workKey, node) => ({
    workKey, spaceId, issueKey: MAIN_KEY, ref: { key: MAIN_KEY, repoKey: REPO }, node, role: node === 'review' ? 'reviewer' : 'executor', kind: node,
    status: 'verified', title: 'fixture', summary: 'fixture', markdown: 'ghost-hive-work-record v1 issue=' + MAIN_KEY + '\n' + node + ' verified',
  })
  return [make('wr-0000000000000001', 'execution'), make('wr-0000000000000002', 'review')]
}

function actionRecord(spaceId, workKey, action, receiptId) {
  return {
    workKey, spaceId, issueKey: MAIN_KEY, ref: { key: MAIN_KEY, repoKey: REPO }, node: 'delivery', action, receiptId,
    status: 'verified', source: { hostAction: { success: true, action, receiptId } },
    markdown: 'ghost-hive-work-record v1 issue=' + MAIN_KEY + '\naction ' + action + ' receipt ' + receiptId,
    title: 'fixture receipt ' + action, summary: 'fixture receipt ' + action,
  }
}

function seedReleaseRecord(stateDir, { action, target, candidateCommit, verified = true, receiptPatch = null }) {
  const store = openReleaseDeployStore(path.join(stateDir, 'release-deploy-records.json'))
  const rec = store.begin({ repoKey: REPO, issueKey: MAIN_KEY, action, target, candidateCommit, approval: { source: 'preset-policy', mode: 'full', policyRevision: 1 } })
  if (verified) {
    const receipt = action === 'publish'
      ? { kind: 'publish', issueKey: MAIN_KEY, repoKey: REPO, tag: target, target, branch: TARGET, candidateCommit, commit: candidateCommit, releaseId: 'rel-1', releaseUrl: 'https://github.example.invalid/releases/tag/' + target, url: 'https://github.example.invalid/releases/tag/' + target, verifiedAt: NOW, ...(receiptPatch ?? {}) }
      : { kind: 'deploy', issueKey: MAIN_KEY, repoKey: REPO, target: TARGET, environment: target, candidateCommit, deploymentId: 'dep-1', url: 'https://deploy.example.invalid/dep-1', verifiedAt: NOW, ...(receiptPatch ?? {}) }
    store.markVerified(rec.id, { approval: rec.approval, receipt })
  }
  return store.list().find(item => item.id === rec.id)
}

async function makeScene(t, options = {}) {
  const { body = DEPLOY_BODY, seedReleases = [], policy = null, staleApproval = false, mutateIntakes = null, noPreMerge = false, skipFinalPr = false } = options
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive184-single-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, '#!/bin/sh\necho "hive184-test: real gh is forbidden in offline tests" >&2\nexit 1\n')
  fs.chmodSync(ghPath, 0o755)
  const remote = path.join(root, 'remote.git')
  const realGit = REAL_GIT
  const gitWrapper = [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    remote|config) exec ' + realGit + ' "$@" ;;',
    '  esac',
    'done',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://' + remote + '.insteadOf" GIT_CONFIG_VALUE_0="' + ORIGIN_URL + '" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null exec ' + realGit + ' "$@"',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(binDir, 'git'), gitWrapper)
  fs.chmodSync(path.join(binDir, 'git'), 0o755)
  const savedEnv = {}
  const envKeys = ['PATH', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR']
  for (const key of envKeys) savedEnv[key] = process.env[key]
  process.env.PATH = binDir + path.delimiter + (process.env.PATH ?? '')
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR']) delete process.env[key]
  for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']) delete process.env[key]
  t.after(() => { for (const key of envKeys) { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key] } })

  await execFileAsync('git', ['init', '--bare', '-b', TARGET, remote], { maxBuffer: 8 * 1024 * 1024 })
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', TARGET])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# h184 single delivery fixture\n')
  await git(repo, ['add', 'README.md'])
  await git(repo, ['commit', '-m', 'initial'])
  await git(repo, ['remote', 'add', 'origin', remote])
  await git(repo, ['push', 'origin', TARGET])
  const worktree = path.join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, TARGET])
  const base = await git(worktree, ['rev-parse', 'HEAD'])
  await git(repo, ['remote', 'set-url', 'origin', ORIGIN_URL])
  fs.writeFileSync(path.join(worktree, 'feature.js'), 'export const delivered = true\n')
  await git(worktree, ['add', 'feature.js'])
  await git(worktree, ['commit', '-m', 'feat: candidate'])
  const candidateSha = await git(worktree, ['rev-parse', 'HEAD'])
  const targetHead = await git(repo, ['rev-parse', TARGET])

  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = store.createSpace({ name: 'Project', multiRepoMode: false })
  const workspace = { id: 'ws-1', path: repo, title: 'ws-1', sessionIds: [MAIN] }
  const workspaceRegistry = { get: id => (id === workspace.id ? workspace : undefined), list: () => [workspace] }
  store.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: { repoName: 'service', gitRoot: repo, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'service', url: ORIGIN_URL }, account: { login: 'alice', status: 'verified' }, devBranch: { name: TARGET } },
    displayName: 'service',
  })
  const space = store.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({
    space, ref: parseIssueReference(MAIN_REF),
    issue: { number: 60, title: '独立单', bodyExcerpt: body, bodyTruncated: false, state: 'OPEN', labels: [], url: ISSUE_URL, author: 'owner', updatedAt: NOW },
    sessionId: MAIN, startRequested: true, claimMainSession: true,
  })
  if (typeof mutateIntakes === 'function') {
    const file = path.join(stateDir, 'intakes.json')
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    mutateIntakes(doc.intakes[0])
    fs.writeFileSync(file, JSON.stringify(doc, null, 2))
  }
  let intake = intakeStore.getTakeover({ repoKey: REPO, number: 60 })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: MAIN_KEY } })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = base
    next.status = 'settled'
    next.sessionId = 'session-executor'
    next.originalSessionId = 'session-executor'
    next.sessions = [{ sessionId: 'session-executor', openedAt: NOW, reason: 'initial', replaces: null, verifiedAt: NOW, workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })

  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const sessionController = { async list() { return { items: [{ sessionId: 'session-executor', parentSessionId: undefined }, { sessionId: 'session-reviewer', parentSessionId: undefined }] } } }
  const started = await startIndependentReview({
    space, intake, executionStore, reviewStore, sessionController, executionId,
    reviewer: { sessionId: 'session-reviewer' },
    requirements: { source: intake.url, title: intake.title, body },
  })
  const nativeRuns = [{ sessionId: 'session-executor', seq: 301, command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktree), head: candidateSha, headBefore: candidateSha, statusBefore: '' }]
  const reviewed = await submitReviewRound({ reviewStore, reviewId: started.record.id, reviewerSessionId: 'session-reviewer', axes: completedAxes(), findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: nativeRuns, skills: ['simplify-design'] })
  assert.equal(reviewed.record.status, 'passed', 'fixture review must pass')

  const releaseStore = openReleaseStore(path.join(stateDir, 'release-prs.json'))
  const world = { registry: [], issues: new Map([[60, { number: 60, state: 'open', title: '独立单', url: ISSUE_URL }]]), events: [], calls: { create: 0, merge: 0, closeIssue: 0 } }
  if (!skipFinalPr) {
    const prResult = await requestFinalPr({
      space, intake, intakeStore, executionStore, reviewStore, releaseStore,
      deliveryAdapter: makePrAdapter({ remote, world }), targetBranch: TARGET, evidenceGate: null, exec: execFileAsync,
    })
    assert.equal(prResult.record.status, 'created', 'fixture final PR must be created')
  }

  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  if (typeof policy === 'function') policy(policyStore)
  const finalMergeStore = openFinalMergeStore(path.join(stateDir, 'final-merges.json'))
  if (staleApproval) {
    const activeRelease = releaseStore.getActiveByIssue(REPO, 60)
    finalMergeStore.approve({
      spaceId: space.id, intake, releaseId: activeRelease.id, candidate: { commit: candidateSha }, target: { branch: TARGET, head: targetHead, verifiedAt: NOW },
      approvedBy: 'alice', instruction: '批准合入 repo=' + REPO + ' target=' + TARGET + ' candidate=' + candidateSha,
      source: { kind: 'native-user-turn', sessionId: MAIN, seq: 900, at: NOW },
    })
  }
  const seededReleases = []
  for (const item of seedReleases) {
    const rec = seedReleaseRecord(stateDir, { action: item.action, target: item.target, candidateCommit: item.candidateCommit ?? candidateSha, verified: item.verified !== false, receiptPatch: item.receiptPatch ?? null })
    seededReleases.push(rec)
  }
  if (!noPreMerge) addWorkRecords(stateDir, preMergeRecords(space.id))

  let turnText = '批准合入 repo=' + REPO + ' target=' + TARGET + ' candidate=' + candidateSha
  const turnEvents = () => [
    { type: 'turn/start', seq: 899, time: 1000 + 899, data: { sessionId: MAIN } },
    { type: 'user/message', seq: 900, time: 1000 + 900, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: turnText }] } },
  ]
  const agent = { session: { id: MAIN, header: { id: MAIN, cwd: repo }, readEvents: async () => turnEvents() } }
  const worldState = world
  const adapter = makeAdapter({ remote, world: worldState })
  const stages = []
  function applyStage() {
    const tools = new Map()
    const noop = () => {}
    const disposers = []
    const stubs = {
      tools: { register: def => tools.set(def.name, def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry, sessionController, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
      commands: { register: noop }, userQuestions: { ask: async request => ({ answers: [{ id: request.questions?.[0]?.id, selected: [] }] }) },
    }
    const ctx = {
      get: name => stubs[name], on: noop, emit: noop, workspaceRegistry,
      effect: factory => { const result = factory(); if (typeof result === 'function') disposers.push(result) },
      reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, cb) => cb(ctx),
    }
    const plugin = applyPlugin(ctx, { stateDir, startAuthorizationStore: policyStore, settleAdapters: { issue: adapter, merge: adapter } })
    stages.push(disposers)
    let ready
    async function run(name, args) {
      await (ready ??= resumeManagement(tools.get('hive_lifecycle'), MAIN, repo))
      try { return { ok: true, value: await tools.get(name).execute(args, { agent }) } }
      catch (error) { return { ok: false, code: error?.code ?? null, message: error?.message ?? String(error), error } }
    }
    return { tools, run, plugin }
  }
  t.after(() => { for (const disposers of stages.reverse()) for (const dispose of [...disposers].reverse()) { try { dispose() } catch {} } })
  const stage1 = applyStage()
  return {
    root, stateDir, remote, repo, worktree, candidateSha, targetHead, space, intakeStore, finalMergeStore, releaseStore, policyStore, world, agent,
    runs: Object.assign({}, world.calls), getIntake: () => intakeStore.getTakeover({ repoKey: REPO, number: 60 }),
    run: stage1.run, tools: stage1.tools, plugin: stage1.plugin, applyStage, seededReleases,
    readFinalMerges: () => openFinalMergeStore(path.join(stateDir, 'final-merges.json')).list(),
    readReleaseDeploys: () => openReleaseDeployStore(path.join(stateDir, 'release-deploy-records.json')).list(),
  }
}

function approveText(candidateSha) { return '批准合入 repo=' + REPO + ' target=' + TARGET + ' candidate=' + candidateSha }

test('#184 single approval requirement helpers: merge whitelist, PR/report blocked, direct PR blocked, unreadable blocked', () => {
  const intakeOf = body => ({ baseline: { title: '独立单', body, bodyTruncated: false } })
  assert.equal(singleMergeRequirementCheck(intakeOf(MERGE_ONLY_BODY)).allow, true)
  assert.equal(singleMergeRequirementCheck(intakeOf(DEPLOY_BODY)).allow, true)
  const pr = singleMergeRequirementCheck(intakeOf(PR_ONLY_BODY))
  assert.equal(pr.allow, false); assert.equal(pr.reason, 'MERGE_NOT_REQUIRED_BY_REQUIREMENT'); assert.match(pr.gap, /仅要求 PR/)
  const report = singleMergeRequirementCheck(intakeOf(REPORT_ONLY_BODY))
  assert.equal(report.allow, false); assert.equal(report.reason, 'MERGE_NOT_REQUIRED_BY_REQUIREMENT'); assert.match(report.gap, /调研报告/)
  for (const unreadable of [null, { baseline: null }, { baseline: { title: 'x', body: '', bodyTruncated: false } }, { baseline: { title: 'x', body: '正式合入', bodyTruncated: true } }, { bodyExcerpt: '', bodyTruncated: false }]) {
    const check = singleMergeRequirementCheck(unreadable)
    assert.equal(check.allow, false); assert.equal(check.reason, 'ORIGINAL_REQUIREMENT_UNREADABLE')
    assert.equal(singleOriginalRequirement(unreadable).ok, false)
  }
  assert.equal(singleDirectPrRequirementCheck(intakeOf(PR_ONLY_BODY)).allow, true)
  assert.equal(singleDirectPrRequirementCheck(intakeOf(DEPLOY_BODY)).allow, true)
  assert.equal(singleDirectPrRequirementCheck(intakeOf(REPORT_ONLY_BODY)).allow, false)
  assert.equal(singleDirectPrRequirementCheck(intakeOf('无需代码 PR，也不做任何交付。')).allow, false)
  assert.equal(singleDirectPrRequirementCheck({ baseline: { title: 'x', body: '', bodyTruncated: false } }).allow, false)
})

test('#184 review3 standalone merge+deploy staging: real tool merges but never closes while deploy approval is pending', async t => {
  const scene = await makeScene(t, { body: DEPLOY_BODY })
  const approved = await scene.run('hive_approve_final_merge', {})
  assert.equal(approved.ok, true, approved.message)
  const merged = await scene.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(merged.ok, true, merged.message)
  assert.equal(scene.world.calls.merge, 1, 'real formal merge ran once')
  assert.equal(merged.value.merged, true)
  assert.equal(merged.value.closed, false)
  assert.equal(merged.value.held, true)
  assert.match(String(merged.value.reason ?? ''), /deploy-approval-pending/)
  assert.equal(scene.world.calls.closeIssue, 0, 'deploy still pending approval: zero close write')
  assert.equal(scene.world.issues.get(60).state, 'open')
  assert.notEqual(merged.value.record?.status, 'closed')
})

test('#184 review3 standalone deploy verified but archive receipt missing: merge kept, close blocked until archive completes then closes on restart', async t => {
  const scene = await makeScene(t, { body: DEPLOY_BODY, seedReleases: [{ action: 'deploy', target: 'staging' }] })
  const approved = await scene.run('hive_approve_final_merge', {})
  assert.equal(approved.ok, true, approved.message)
  const first = await scene.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(first.ok, true, first.message)
  assert.equal(first.value.merged, true)
  assert.equal(first.value.closed, false, 'verified deploy receipt without archived work record must not close')
  assert.equal(scene.world.calls.closeIssue, 0)
  assert.equal(scene.world.issues.get(60).state, 'open')
  assert.match(String(first.value.reason ?? ''), /DELIVERY_RECEIPT_REQUIRED/)
  const record = scene.readFinalMerges()[0]
  const mergeSha = record.merge?.headAfter
  assert.match(String(mergeSha), /^[0-9a-f]{40}$/)
  const deployRecord = scene.readReleaseDeploys().find(item => item.action === 'deploy')
  assert.ok(deployRecord?.id)
  addWorkRecords(scene.stateDir, [
    actionRecord(scene.space.id, 'wr-0000000000000003', 'merge', record.id + ':' + mergeSha),
    actionRecord(scene.space.id, 'wr-0000000000000004', 'deploy', deployRecord.id + ':' + scene.candidateSha),
  ])
  const stage2 = scene.applyStage()
  const resumed = await stage2.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(resumed.ok, true, resumed.message)
  assert.equal(resumed.value.merged, true)
  assert.equal(resumed.value.closed, true, 'all required receipts verified and archived: close allowed')
  assert.equal(resumed.value.record?.status, 'closed')
  assert.equal(scene.world.calls.closeIssue, 1)
  assert.equal(scene.world.calls.merge, 1, 'no replay of the merge')
  assert.equal(scene.world.issues.get(60).state, 'closed')
  const readiness = await stage2.run('hive_read_delivery_readiness', { main: MAIN_REF, scope: 'single' })
  assert.equal(readiness.ok, true, readiness.message + ' ' + (readiness.code ?? ''))
  assert.equal(readiness.value.ready, true, JSON.stringify(readiness.value))
  assert.equal(readiness.value.closed, true)
  assert.equal(readiness.value.archive.expected, 2, 'merge + deploy action receipts are both archived')
  assert.equal(readiness.value.archive.verified, 2)
  // Stale historical proof: if the deploy archive receipt is no longer verified, the shared archive
  // view (also used by keyReporting.canReportDelivery) must not report this closed issue ready.
  const workFile = path.join(scene.stateDir, 'work-records.json')
  const workDoc = JSON.parse(fs.readFileSync(workFile, 'utf8'))
  workDoc.records = workDoc.records.map(row => row.action === 'deploy' ? { ...row, status: 'deferred' } : row)
  fs.writeFileSync(workFile, JSON.stringify(workDoc, null, 2))
  const staleStage = scene.applyStage()
  const staleReadiness = await staleStage.run('hive_read_delivery_readiness', { main: MAIN_REF, scope: 'single' })
  assert.equal(staleReadiness.ok, true, staleReadiness.message)
  assert.equal(staleReadiness.value.ready, false, 'stale deploy archive must not count as ready proof')
  assert.ok(staleReadiness.value.pending.some(item => item.action === 'deploy' || item.kind === 'release-receipt'), JSON.stringify(staleReadiness.value.pending))
  const staleMerge = await staleStage.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(staleMerge.ok, true, staleMerge.message)
  assert.equal(staleMerge.value.reused === true || staleMerge.value.closed === true, true)
  assert.equal(scene.world.calls.closeIssue, 1, 'already closed issue is not closed twice')
})

test('#184 review3 standalone merge-only never gains deploy conditions; close waits for merge receipt archive then resumes', async t => {
  const scene = await makeScene(t, { body: MERGE_ONLY_BODY })
  const approved = await scene.run('hive_approve_final_merge', {})
  assert.equal(approved.ok, true, approved.message)
  const first = await scene.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(first.ok, true, first.message)
  assert.equal(first.value.merged, true)
  assert.equal(first.value.closed, false)
  assert.match(String(first.value.reason ?? ''), /DELIVERY_RECEIPT_REQUIRED/)
  assert.equal(scene.world.calls.closeIssue, 0)
  const record = scene.readFinalMerges()[0]
  addWorkRecords(scene.stateDir, [actionRecord(scene.space.id, 'wr-0000000000000005', 'merge', record.id + ':' + record.merge.headAfter)])
  const resumed = await scene.applyStage().run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(resumed.ok, true, resumed.message)
  assert.equal(resumed.value.closed, true)
  assert.equal(scene.world.calls.closeIssue, 1)
})

test('#184 review3 required publish waits for its own approved verified archived receipt', async t => {
  const pending = await makeScene(t, { body: PUBLISH_BODY })
  assert.equal((await pending.run('hive_approve_final_merge', {})).ok, true)
  const blocked = await pending.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(blocked.ok, true, blocked.message)
  assert.equal(blocked.value.merged, true)
  assert.equal(blocked.value.closed, false)
  assert.match(String(blocked.value.reason ?? ''), /publish-approval-pending/)
  assert.equal(pending.world.calls.closeIssue, 0)
})

test('#184 review3 forbidden deploy policy blocks close even with a previously verified deploy receipt', async t => {
  const scene = await makeScene(t, { body: DEPLOY_BODY, seedReleases: [{ action: 'deploy', target: 'staging' }], policy: store => store.setForbidden({ scope: 'task', id: MAIN_KEY }, true, { action: 'deploy' }) })
  assert.equal((await scene.run('hive_approve_final_merge', {})).ok, true)
  const result = await scene.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.value.merged, true)
  assert.equal(result.value.closed, false)
  assert.match(String(result.value.reason ?? ''), /deploy-forbidden-by-policy/)
  assert.equal(scene.world.calls.closeIssue, 0)
})

test('#184 review3 PR-only standalone: approve refuses and a pre-existing stale approval still cannot merge or close', async t => {
  const fresh = await makeScene(t, { body: PR_ONLY_BODY })
  const blockedApprove = await fresh.run('hive_approve_final_merge', {})
  assert.equal(blockedApprove.ok, false)
  assert.equal(blockedApprove.code, 'MERGE_NOT_REQUIRED_BY_REQUIREMENT')
  assert.match(blockedApprove.message, /仅要求 PR/)
  assert.equal(fresh.readFinalMerges().length, 0)
  assert.equal(fresh.world.calls.merge, 0)
  assert.equal(fresh.world.calls.closeIssue, 0)
  const stale = await makeScene(t, { body: PR_ONLY_BODY, staleApproval: true })
  assert.equal(stale.readFinalMerges().length, 1)
  const blockedMerge = await stale.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(blockedMerge.ok, false)
  assert.equal(blockedMerge.code, 'MERGE_NOT_REQUIRED_BY_REQUIREMENT')
  assert.match(blockedMerge.message, /仅要求 PR/)
  assert.equal(stale.world.calls.merge, 0, 'PR-only issue never formally merged')
  assert.equal(stale.world.calls.closeIssue, 0)
  assert.equal(stale.world.issues.get(60).state, 'open')
})

test('#184 review3 report-only standalone: approve refuses, stale approval cannot merge, direct PR tool refuses', async t => {
  const fresh = await makeScene(t, { body: REPORT_ONLY_BODY })
  const blockedApprove = await fresh.run('hive_approve_final_merge', {})
  assert.equal(blockedApprove.ok, false)
  assert.equal(blockedApprove.code, 'MERGE_NOT_REQUIRED_BY_REQUIREMENT')
  assert.match(blockedApprove.message, /调研报告/)
  assert.equal(fresh.readFinalMerges().length, 0)
  const stale = await makeScene(t, { body: REPORT_ONLY_BODY, staleApproval: true })
  const blockedMerge = await stale.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(blockedMerge.ok, false)
  assert.equal(blockedMerge.code, 'MERGE_NOT_REQUIRED_BY_REQUIREMENT')
  assert.equal(stale.world.calls.merge, 0)
  assert.equal(stale.world.calls.closeIssue, 0)
  const createsBefore = fresh.world.calls.create
  const direct = await fresh.run('hive_request_direct_final_pr', { main: MAIN_REF })
  assert.equal(direct.ok, false)
  assert.equal(direct.code, 'DIRECT_PR_NOT_REQUIRED_BY_REQUIREMENT')
  assert.match(direct.message, /调研报告/)
  assert.equal(fresh.world.calls.create, createsBefore, 'no PR creation for report-only issue')
})

test('#184 review3 missing or unreadable original baseline fails closed for direct PR, approve, merge and close', async t => {
  for (const mode of ['empty', 'truncated']) {
    const mutateIntakes = row => {
      if (mode === 'empty') row.baseline.body = ''
      if (mode === 'truncated') row.baseline.bodyTruncated = true
    }
    const scene = await makeScene(t, { body: DEPLOY_BODY, mutateIntakes, staleApproval: true })
    const direct = await scene.run('hive_request_direct_final_pr', { main: MAIN_REF })
    assert.equal(direct.ok, false, mode)
    assert.equal(direct.code, 'ORIGINAL_REQUIREMENT_UNREADABLE', mode)
    const approve = await scene.run('hive_approve_final_merge', {})
    assert.equal(approve.ok, false, mode)
    assert.equal(approve.code, 'ORIGINAL_REQUIREMENT_UNREADABLE', mode)
    const merge = await scene.run('hive_merge_approved_final', { main: MAIN_REF })
    assert.equal(merge.ok, false, mode)
    assert.equal(merge.code, 'ORIGINAL_REQUIREMENT_UNREADABLE', mode)
    assert.equal(scene.world.calls.merge, 0, mode)
    assert.equal(scene.world.calls.closeIssue, 0, mode)
    assert.equal(scene.world.issues.get(60).state, 'open', mode)
  }
})

test('#184 review3 merge policy forbidden is not bypassed: real merge tool refuses with zero write', async t => {
  const scene = await makeScene(t, { body: MERGE_ONLY_BODY, staleApproval: true, policy: store => store.setForbidden({ scope: 'task', id: MAIN_KEY }, true, { action: 'merge' }) })
  const result = await scene.run('hive_merge_approved_final', { main: MAIN_REF })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'MERGE_FORBIDDEN_BY_POLICY')
  assert.equal(scene.world.calls.merge, 0)
  assert.equal(scene.world.calls.closeIssue, 0)
  assert.equal(scene.world.issues.get(60).state, 'open')
})
