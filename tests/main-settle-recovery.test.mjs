import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import {
  approveRepoDelivery, deliverApprovedRepo, settleMainIssue, buildDeliverySummary,
  mainSettleGate, planFingerprintOf, parseRepoDeliveryFields,
} from '../plugin/dsh-ghost-hive/lib/main-settle.js'

const execFileAsync = promisify(execFile)
const gitIdentity = { GIT_AUTHOR_NAME: 'T77', GIT_AUTHOR_EMAIL: 't77@example.test', GIT_COMMITTER_NAME: 'T77', GIT_COMMITTER_EMAIL: 't77@example.test' }
let gitBase = null
let gitServer = null
let currentGitPort = 0
let seqCounter = 0
const sceneRoots = []

async function git(cwd, args, extraEnv = {}) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { env: { ...process.env, ...gitIdentity, GIT_TERMINAL_PROMPT: '0', ...extraEnv }, maxBuffer: 16 * 1024 * 1024 })
  return stdout.trim()
}

test.before(async () => {
  gitBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-t77-git-root-'))
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)) })
  })
  currentGitPort = port
  gitServer = spawn('git', ['daemon', '--verbose', '--export-all', '--base-path=' + gitBase, '--listen=127.0.0.1', '--port=' + port, '--reuseaddr', gitBase], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(() => reject(new Error('git daemon timeout: ' + stderr)), 10000)
    gitServer.stderr.on('data', chunk => { stderr += String(chunk); if (stderr.includes('Ready to rumble')) { clearTimeout(timer); resolve() } })
    gitServer.once('exit', code => { clearTimeout(timer); reject(new Error('git daemon exited ' + code + ': ' + stderr)) })
  })
})

test.after(() => {
  if (gitServer) gitServer.kill('SIGTERM')
  for (const dir of sceneRoots) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  if (gitBase) fs.rmSync(gitBase, { recursive: true, force: true })
})

async function gitRemoteUrl(name, owner = 'ghost233') {
  const rel = owner + '/' + name + '.git'
  const bare = path.join(gitBase, rel)
  fs.mkdirSync(bare, { recursive: true })
  await git(bare, ['init', '--bare'])
  return { bare, url: 'git://127.0.0.1:' + currentGitPort + '/' + rel }
}

// Build a real local checkout with base branch and candidate head branch, both pushed
// to the bare remote and checkout on headBranch tracking origin/headBranch cleanly.
async function buildCandidateCheckout({ repoName, repoOwner = 'ghost233', targetBranch, headBranch, file = 'module.js' }) {
  const { bare, url } = await gitRemoteUrl(repoName, repoOwner)
  const seed = path.join(path.dirname(bare), 'seed-' + repoName)
  fs.mkdirSync(seed, { recursive: true })
  await git(seed, ['init', '-b', targetBranch])
  fs.writeFileSync(path.join(seed, 'README.md'), '# ' + repoName + '\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'base'])
  await git(seed, ['remote', 'add', 'origin', url])
  await git(seed, ['push', bare, targetBranch])
  const baseCommit = await git(seed, ['rev-parse', 'HEAD'])
  await git(seed, ['checkout', '-b', headBranch])
  fs.writeFileSync(path.join(seed, file), 'export const value = "' + repoName + '-' + headBranch + '"\n')
  await git(seed, ['add', file])
  await git(seed, ['commit', '-m', 'candidate ' + headBranch])
  await git(seed, ['push', '-u', bare, headBranch])
  const headCommit = await git(seed, ['rev-parse', 'HEAD'])
  await git(seed, ['symbolic-ref', 'HEAD', 'refs/heads/' + targetBranch])
  await git(seed, ['push', bare, 'HEAD:refs/heads/' + targetBranch])
  // checkout dir used by adapters (bound workspacePath) + a review worktree dir
  const checkout = path.join(path.dirname(bare), 'checkout-' + repoName)
  await execFileAsync('git', ['clone', '--quiet', url, checkout])
  await git(checkout, ['fetch', 'origin'])
  await git(checkout, ['checkout', '-B', headBranch, '--track', 'origin/' + headBranch])
  await git(checkout, ['config', 'user.name', 'T77'])
  await git(checkout, ['config', 'user.email', 't77@example.test'])
  return { bare, url, seed, checkout, baseCommit, headCommit, headBranch, targetBranch }
}

function issueRef(repoKey, host, owner, repo, number) {
  const url = 'https://github.com/' + owner + '/' + repo + '/issues/' + number
  return { repoKey, host, owner, repo, number, key: repoKey + '#' + number, url }
}

function planItem(ref, role) {
  return { key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number, relation: role, title: 'issue ' + ref.key, state: 'OPEN', url: ref.url, ownerIdentity: null, role, included: true, readiness: null, missing: [], reason: null, dependencies: [], dependenciesMissing: [], executableScope: null }
}

function facts(ref) {
  return { url: ref.url, title: 'issue ' + ref.key, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date().toISOString() }
}

function candidateRecord({ spaceId, mainRef, repoKey, gitInfo, prNumber, childRef, reviewId, changedFiles, executionId }) {
  const now = new Date().toISOString()
  return {
    id: 'fcand-' + repoKey + '-' + mainRef.number + '-' + prNumber,
    spaceId, mainKey: mainRef.repoKey, mainNumber: mainRef.number, repoKey,
    host: gitInfo.host, owner: gitInfo.owner, repo: gitInfo.repo,
    iterationId: 'iter-' + mainRef.number, integrationBranch: 'integ-' + mainRef.number,
    headBranch: gitInfo.headBranch, targetBranch: gitInfo.targetBranch,
    headCommit: gitInfo.headCommit, integrationHead: gitInfo.headCommit,
    targetBaseCommit: gitInfo.baseCommit, targetTip: gitInfo.baseCommit,
    stale: false,
    scene: { kind: 'fixture' },
    sources: [{
      issueKey: childRef.key, number: childRef.number, executionId,
      reviewId, executionPrId: 'epr-' + prNumber, integrationMergeId: 'im-' + prNumber,
      candidateCommit: gitInfo.headCommit, mergeCommit: gitInfo.headCommit, changedFiles,
      checks: { rerun: [], reused: [{ command: 'true' }] },
      review: { round: 1, verdict: 'pass', tests: [{ command: 'node --test' }] }, settled: true,
    }],
    drift: { changed: false, advancedFiles: [], conflicted: false, resolvedCommit: null },
    verification: { reused: [{ command: 'true' }], rerun: [] },
    joint: { expectations: [], complete: true },
    gaps: [], risks: [], complete: true, status: 'prepared',
    pr: { number: prNumber, url: 'https://github.com/' + gitInfo.owner + '/' + gitInfo.repo + '/pull/' + prNumber },
    prReadback: null, history: [], bodySync: 'synced', pendingBody: null, pendingPush: null,
    planFingerprint: 'fixture', lastError: null, attempts: 1, lastWritePhase: null,
    createdAt: now, updatedAt: now,
  }
}

// Scene with a space binding repos A (github.com owner/repo) plus optional extra local sim repos.
async function makeScene({ label, extraRepoNames = [], targetBranch = 't77-target', mainNumber = 700 }) {
  seqCounter += 1
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-t77-scene-'))
  sceneRoots.push(rootDir)
  let spaceId = 'space-' + label + '-' + seqCounter
  const mainSessionId = 'session-main-' + label
  const aRepoName = 'svc-a-' + seqCounter
  const aGit = await buildCandidateCheckout({ repoName: aRepoName, targetBranch, headBranch: 'cand-a-' + label })
  aGit.host = '127.0.0.1'; aGit.owner = 'ghost233'; aGit.repo = aRepoName
  const aRepoKey = '127.0.0.1/ghost233/' + aRepoName
  const mainRef = issueRef(aRepoKey, '127.0.0.1', 'ghost233', aRepoName, mainNumber)
  const childA = issueRef(aRepoKey, '127.0.0.1', 'ghost233', aRepoName, mainNumber + 1000)
  const bindings = [{ repoKey: aRepoKey, host: '127.0.0.1', owner: 'ghost233', repo: aRepoName, login: 'Ghost233', checkout: aGit.checkout, dev: targetBranch }]
  const gitByRepo = { [aRepoKey]: aGit }
  const childRefs = { [aRepoKey]: childA }
  const keys = { A: aRepoKey }
  let idx = 0
  for (const name of extraRepoNames) {
    idx += 1
    const uniqueName = name + '-' + seqCounter
    const g = await buildCandidateCheckout({ repoName: uniqueName, repoOwner: 'hive-sim', targetBranch, headBranch: 'cand-' + name + '-' + label })
    g.host = '127.0.0.1'; g.owner = 'hive-sim'; g.repo = uniqueName
    const repoKey = '127.0.0.1/hive-sim/' + uniqueName
    bindings.push({ repoKey, host: '127.0.0.1', owner: 'hive-sim', repo: uniqueName, login: 'Ghost233', checkout: g.checkout, dev: targetBranch })
    gitByRepo[repoKey] = g
    childRefs[repoKey] = issueRef(repoKey, '127.0.0.1', 'hive-sim', uniqueName, mainNumber + 1000 + idx)
    keys[name] = repoKey
  }
  const hiveStore = openHiveStore(path.join(rootDir, 'state', 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'T77 ' + label, multiRepoMode: true })
  const factsFor = (b) => ({ repoName: b.repo, gitRoot: b.checkout, remote: { name: 'origin', url: b.checkoutRemoteUrl ?? gitByRepo[b.repoKey].url, host: b.host, owner: b.owner, repo: b.repo }, account: { status: 'verified', login: b.login, host: b.host }, devBranch: { name: targetBranch, source: 'local', ref: 'refs/heads/' + targetBranch, remote: null } })
  hiveStore.enableMultiRepo({ spaceId: created.id, workspace: { id: 'ws-a-' + seqCounter, path: gitByRepo[aRepoKey].checkout, title: 'A checkout' }, repoFacts: factsFor(bindings[0]) })
  for (const b of bindings.slice(1)) hiveStore.bindWorkspace({ spaceId: created.id, workspace: { id: 'ws-' + b.repo, path: b.checkout, title: b.repo }, repoFacts: factsFor(b) })
  const space = hiveStore.getSpace(created.id)
  spaceId = space.id
  // use actual space id everywhere
  const items = [planItem(mainRef, 'root'), ...Object.values(childRefs).map(ref => planItem(ref, 'child'))]
  const plan = { version: 1, generatedAt: new Date().toISOString(), scope: { mode: 'all', selected: [], excluded: [] }, items, ignored: [], ignoredTotal: 0 }
  const requirementBody = '完成后需要正式合入，不要求发布或部署。'
  const withBaseline = record => ({ ...record, bodyExcerpt: requirementBody, bodyTruncated: false, baseline: { version: 1, capturedAt: new Date().toISOString(), title: record.title, body: requirementBody, bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] } })
  const rootTakeover = withBaseline({ ...mainRef, spaceId, spaceName: space.name, mainSessionId, title: facts(mainRef).title, url: mainRef.url, issueState: 'OPEN', parentKey: null, takeover: { state: 'taken-over' }, plan })
  const recordsByNumber = new Map([[mainRef.number, rootTakeover]])
  for (const item of items) {
    if (!recordsByNumber.has(item.number)) recordsByNumber.set(item.number, withBaseline({ repoKey: item.repoKey, number: item.number, title: item.title, url: item.url }))
  }
  const intakeStore = {
    listTakeovers: () => [rootTakeover],
    getTakeover: ({ repoKey, number } = {}) => {
      const rec = recordsByNumber.get(Number(number))
      return rec && (!repoKey || rec.repoKey === repoKey) ? rec : undefined
    },
  }
  const stateDir = path.join(rootDir, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const mainSettleStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const candidates = {}
  const executionIds = {}
  let prSeq = 9000 + mainNumber + seqCounter * 100
  for (const binding of bindings) {
    const gitInfo = gitByRepo[binding.repoKey]
    const childRef = childRefs[binding.repoKey]
    const executionId = 'exec-' + mainNumber + '-' + binding.repo + '-' + seqCounter
    executionIds[binding.repoKey] = executionId
    const review = reviewStore.start({
      space, intake: { repoKey: binding.repoKey, number: childRef.number },
      executionId,
      executorSessionId: 'executor-' + binding.repo,
      worktreePath: gitInfo.checkout, branch: gitInfo.headBranch, baseCommit: gitInfo.baseCommit,
      requirements: { source: childRef.url, title: childRef.key, body: 'synthetic requirement body' },
      reviewer: { sessionId: 'reviewer-' + binding.repo }, candidateCommit: gitInfo.headCommit,
    })
    const axes = Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: 'checked ' + key }]))
    reviewStore.submitRound(review.id, {
      reviewerSessionId: 'reviewer-' + binding.repo, axes, findings: [],
      tests: [{ command: 'node --test tests/fixture', exitCode: 0, summary: 'pass', native: { sessionId: 'executor-' + binding.repo, seq: 11, head: gitInfo.headCommit, cwd: gitInfo.checkout } }],
      changedFiles: ['module.js'],
    })
    prSeq += 1
    candidates[binding.repoKey] = candidateRecord({
      spaceId, mainRef, repoKey: binding.repoKey,
      gitInfo: { ...gitInfo, host: binding.host, owner: binding.owner, repo: binding.repo },
      prNumber: prSeq, childRef, reviewId: review.id, changedFiles: ['module.js'], executionId,
    })
  }
  const candidateStore = { list: () => Object.values(candidates).map(c => structuredClone(c)), update(id, mutate) { const entry = Object.values(candidates).find(c => c.id === id); mutate(entry); return entry } }
  // Remote simulator state (per repo) + adapter stubs that count writes and model seals.
  const remote = { pr: {}, issue: { state: 'open', closedAt: null }, events: [], nextEventId: 100, closeCount: 0, closePatchAttempts: 0, mergeCount: 0, unreadablePr: false, unreadableIssue: false, unreadableEvents: false, unreadableIntegration: false, proofOverride: null }
  for (const binding of bindings) {
    const c = candidates[binding.repoKey]
    remote.pr[binding.repoKey] = {
      number: c.pr.number, state: 'open', merged: false, mergeCommitSha: null, mergeable: true,
      head: { owner: binding.owner, repo: binding.repo }, base: { owner: binding.owner, repo: binding.repo },
      headRefName: c.headBranch, baseRefName: c.targetBranch, headSha: c.headCommit,
    }
  }
  remote.issue.url = mainRef.url

  const mergeCountsByRepo = {}
  const mergeAdapter = {
    authenticate: async ({ host } = {}) => ({ login: 'Ghost233' }),
    readPr: async req => {
      const key = bindings.find(b => b.repo === req.repo && b.owner.toLowerCase() === String(req.owner).toLowerCase())?.repoKey ?? aRepoKey
      if (key === aRepoKey && remote.unreadablePr) throw new Error('simulated PR read failure (HTTP 503)')
      return structuredClone(remote.pr[key])
    },
    readProtection: async () => ({ required_status_checks: { strict: false, contexts: [] } }),
    readCheckConclusions: async () => [],
    merge: async req => {
      const key = bindings.find(b => b.repo === req.repo && b.owner.toLowerCase() === String(req.owner).toLowerCase())?.repoKey ?? aRepoKey
      mergeCountsByRepo[key] = (mergeCountsByRepo[key] ?? 0) + 1
      const mCommit = 'c'.repeat(39) + String(Object.values(mergeCountsByRepo).reduce((a, b) => a + b, 0))
      remote.pr[key].state = 'closed'; remote.pr[key].merged = true; remote.pr[key].mergeCommitSha = mCommit
      return { merged: true, sha: mCommit }
    },
  }
  const issueAdapter = {
    closeIssue: async () => {
      remote.closePatchAttempts += 1
      if (remote.issue.state !== 'closed') {
        remote.closeCount += 1
        remote.issue.state = 'closed'; remote.issue.closedAt = new Date().toISOString()
        remote.events.push({ id: String(++remote.nextEventId), event: 'closed', actor: 'Ghost233', at: remote.issue.closedAt })
      }
      return { number: mainNumber, state: 'closed', closedAt: remote.issue.closedAt }
    },
    readIssue: async ({ number } = {}) => { if (remote.unreadableIssue) throw new Error('issue unreadable'); const n = Number(number) || mainNumber; const rec = recordsByNumber.get(n); return { number: n, url: rec?.url ?? mainRef.url, title: rec?.title ?? rootTakeover.title, body: rec?.bodyExcerpt ?? requirementBody, state: n === mainNumber ? remote.issue.state : 'open' } },
    readIssueEvents: async () => { if (remote.unreadableEvents) throw new Error('events unreadable'); return structuredClone(remote.events) }
      ,
    readIntegrationState: async req => {
      if (remote.unreadableIntegration) throw new Error('integration unreadable')
      const repoKey = Object.keys(remote.pr).find(k => remote.pr[k].mergeCommitSha === req.mergeCommit)
      return { containsMerge: true, parents: [req.baseTip, req.candidateCommit], affectedPaths: [{ path: 'module.js' }], revertedPaths: [], modifiedPaths: [] }
    },
  }

  return {
    rootDir, stateDir, space, spaceId, mainSessionId, intake: rootTakeover, intakeStore,
    mainRef, childRefs, bindings, keys, aRepoKey, candidateStore, candidates, reviewStore, mainSettleStore,
    mergeAdapter, issueAdapter, remote, mergeCountsByRepo, gitByRepo,
    approve: (repoKey, candidateCommit, overrides = {}) => approveRepoDelivery({
      space, intake: rootTakeover, intakeStore, repoKey,
      candidateCommit: candidateCommit ?? candidates[repoKey].headCommit,
      candidateStore, mainSettleStore, mergeAdapter,
      userTurn: { sessionId: mainSessionId, seq: 77, at: new Date().toISOString(), text: '批准交付 main=' + mainRef.repoKey + '#' + mainNumber + ' repo=' + repoKey + ' candidate=' + (candidateCommit ?? candidates[repoKey].headCommit) },
      ...overrides,
    }),
    deliver: (repoKey, over = {}) => deliverApprovedRepo({
      space, intake: rootTakeover, intakeStore, repoKey, candidateStore, reviewStore, mainSettleStore, mergeAdapter, issueAdapter, ...over,
    }),
    settle: (over = {}) => settleMainIssue({
      space, intake: rootTakeover, intakeStore, candidateStore, mainSettleStore, mergeAdapter, issueAdapter, ...over,
    }),
  }
}

// Helper: simulate crash after remote merge succeeded but BEFORE merge receipt saved.
// The write seal (pendingWrite) is on disk; reopen store from disk like a fresh process.
async function crashAfterRemoteMerge(s, repoKey) {
  const rec = s.mainSettleStore.getActiveByRepo({ spaceId: s.spaceId, mainKey: s.mainRef.repoKey, mainNumber: s.mainRef.number, repoKey })
  assert.ok(rec && rec.status === 'approved')
  const base = rec.target.head
  s.mainSettleStore.markPendingWrite(rec.id, { phase: 'merge', candidateCommit: rec.approval.candidateCommit, base, prNumber: rec.pr.number })
  // Remote merge actually landed (separate simulated remote write counter).
  const mergeSha = 'd'.repeat(38) + '01'
  const pr = s.remote.pr[repoKey]
  pr.state = 'closed'; pr.merged = true; pr.mergeCommitSha = mergeSha
  s.remoteMergeCommits = s.remoteMergeCommits ?? {}
  s.remoteMergeCommits[repoKey] = mergeSha
  const reloaded = openMainSettleStore(path.join(s.stateDir, 'main-settles.json'))
  const diskRecord = reloaded.getById(rec.id)
  assert.equal(diskRecord.status, 'approved')
  assert.equal(diskRecord.pendingWrite.phase, 'merge')
  assert.equal(diskRecord.delivery, null)
  assert.equal(s.remote.issue.state, 'open')
  return { reloaded, mergeSha, base }
}

test('T77-U01 merged-but-unclosed crash before receipt save recovers read-only without re-merge, then stays done', async () => {
  const s = await makeScene({ label: 'u01', targetBranch: 't77-u01' })
  const approved = await s.approve(s.aRepoKey)
  assert.equal(approved.record.approval.candidateCommit, s.candidates[s.aRepoKey].headCommit)
  const { reloaded, mergeSha } = await crashAfterRemoteMerge(s, s.aRepoKey)
  let mergeWrites = 0
  const countingMerge = { ...s.mergeAdapter, merge: async () => { mergeWrites += 1; throw new Error('must not merge') } }
  const rec = await deliverApprovedRepo({
    space: s.space, intake: s.intake, intakeStore: s.intakeStore, repoKey: s.aRepoKey,
    candidateStore: s.candidateStore, reviewStore: s.reviewStore, mainSettleStore: reloaded,
    mergeAdapter: countingMerge, issueAdapter: s.issueAdapter,
  })
  assert.equal(rec.delivered, true)
  assert.equal(rec.held, false)
  assert.equal(mergeWrites, 0)
  assert.equal(reloaded.getById(rec.record.id).status, 'delivered')
  assert.equal(reloaded.getById(rec.record.id).pendingWrite, null)
  assert.equal(reloaded.getById(rec.record.id).delivery.headAfter, mergeSha)
  assert.equal(s.remote.issue.state, 'open', 'merge recovery alone does not close main issue')

  const second = await deliverApprovedRepo({
    space: s.space, intake: s.intake, intakeStore: s.intakeStore, repoKey: s.aRepoKey,
    candidateStore: s.candidateStore, reviewStore: s.reviewStore, mainSettleStore: reloaded,
    mergeAdapter: countingMerge, issueAdapter: s.issueAdapter,
  })
  assert.equal(second.reused, true)
  assert.equal(mergeWrites, 0)
  assert.equal(mainSettleGate(reloaded.getById(rec.record.id)).mergeAuthorized, false)
})

test('T77-U02 sealed merge with no reliable remote result stays pending-verification and never re-sends merge', async () => {
  const s = await makeScene({ label: 'u02', targetBranch: 't77-u02' })
  await s.approve(s.aRepoKey)
  const { reloaded } = await crashAfterRemoteMerge(s, s.aRepoKey)
  // Remote PR is NOT merged (merge never landed or branch reset); seal must remain and zero merge.
  s.remote.pr[s.aRepoKey].merged = false; s.remote.pr[s.aRepoKey].mergeCommitSha = null; s.remote.pr[s.aRepoKey].state = 'open'
  let mergeWrites = 0
  const countingMerge = { ...s.mergeAdapter, merge: async () => { mergeWrites += 1; return { merged: true, sha: 'e'.repeat(40) } } }
  const args = { space: s.space, intake: s.intake, intakeStore: s.intakeStore, repoKey: s.aRepoKey, candidateStore: s.candidateStore, reviewStore: s.reviewStore, mainSettleStore: reloaded, mergeAdapter: countingMerge, issueAdapter: s.issueAdapter }
  const first = await deliverApprovedRepo(args)
  assert.equal(first.delivered, false)
  assert.equal(first.held, true)
  assert.equal(first.reason, 'MERGE_UNCONFIRMED')
  assert.equal(reloaded.getById(first.record.id).pendingWrite?.phase, 'merge')
  // Repeated manual checks still never write.
  const again = await deliverApprovedRepo(args)
  assert.equal(again.held, true)
  assert.equal(mergeWrites, 0)
  // Even if remote is later merged by someone else with matching proof, read-only recovery closes the gap with 0 merge writes.
  const msha = 'e'.repeat(39) + '2'
  s.remote.pr[s.aRepoKey].merged = true; s.remote.pr[s.aRepoKey].mergeCommitSha = msha; s.remote.pr[s.aRepoKey].state = 'closed'
  const recovered = await deliverApprovedRepo(args)
  assert.equal(recovered.delivered, true)
  assert.equal(mergeWrites, 0)
})

test('T77-U03 sealed merge whose integration proof fails stays pending and keeps the seal', async () => {
  const s = await makeScene({ label: 'u03', targetBranch: 't77-u03' })
  await s.approve(s.aRepoKey)
  const { reloaded } = await crashAfterRemoteMerge(s, s.aRepoKey)
  const badIssueAdapter = {
    ...s.issueAdapter,
    readIntegrationState: async req => ({ containsMerge: true, parents: [req.candidateCommit, req.baseTip], affectedPaths: [{ path: 'module.js' }], revertedPaths: [], modifiedPaths: [] }),
  }
  const res = await deliverApprovedRepo({ space: s.space, intake: s.intake, intakeStore: s.intakeStore, repoKey: s.aRepoKey, candidateStore: s.candidateStore, reviewStore: s.reviewStore, mainSettleStore: reloaded, mergeAdapter: s.mergeAdapter, issueAdapter: badIssueAdapter })
  assert.equal(res.delivered, false)
  assert.equal(res.held, true)
  assert.equal(res.reason, 'MERGE_PARENTS_MISMATCH')
  assert.equal(reloaded.getById(res.record.id).status, 'approved')
  assert.ok(reloaded.getById(res.record.id).pendingWrite)
  assert.equal(s.remote.issue.state, 'open')
})

test('T77-U04 partial approval: only A approved, B has no record and zero writes, main issue stays open', async () => {
  const s = await makeScene({ label: 'u04', extraRepoNames: ['b-untouched'], targetBranch: 't77-u04' })
  const bKey = s.keys['b-untouched']
  await s.approve(s.aRepoKey)
  const aRes = await s.deliver(s.aRepoKey)
  assert.equal(aRes.delivered, true)
  assert.equal(s.mergeCountsByRepo[s.aRepoKey], 1)

  await assert.rejects(() => s.deliver(bKey), err => err.code === 'APPROVAL_REQUIRED')
  assert.equal(s.mergeCountsByRepo[bKey] ?? 0, 0)

  const settled = await s.settle()
  assert.equal(settled.settled, false)
  assert.equal(settled.closed, false)
  assert.deepEqual(settled.remaining, [bKey])
  assert.equal(settled.remainingReasons[bKey], 'awaiting-approval')
  assert.equal(settled.summary.status, 'partial')
  assert.equal(settled.summary.mainClose, null)
  assert.equal(s.remote.closePatchAttempts, 0)
  assert.equal(s.remote.issue.state, 'open')
  assert.equal(s.mainSettleStore.getActiveByRepo({ spaceId: s.spaceId, mainKey: s.mainRef.repoKey, mainNumber: s.mainRef.number, repoKey: bKey }), undefined)
})

for (const phase of ['merge-seal', 'close-main-seal']) {
  test('#216 写前检查期间出现待补记录 ' + phase, async () => {
    const s = await makeScene({ label: phase, targetBranch: 'archive-' + phase })
    await s.approve(s.aRepoKey)
    let ready = true
    const assertPreWrite = async step => { if (step.phase === phase) ready = false }
    const check = () => ({ allow: ready, reason: 'ARCHIVE_CHANGED' })
    const delivery = await s.deliver(s.aRepoKey, { beforeMerge: check, assertPreWrite })
    const closing = phase === 'close-main-seal'
    const blocked = closing ? await s.settle({ beforeClose: check, assertPreWrite }) : delivery
    assert.equal(ready, false)
    assert.equal(blocked.reason, 'ARCHIVE_CHANGED')
    assert.equal(s.mergeCountsByRepo[s.aRepoKey] ?? 0, closing ? 1 : 0)
    assert.equal(s.remote.closePatchAttempts, 0)
  })
}

test('T77-U05 full-scope delivered close succeeds once; settled re-run verifies read-only and never re-closes', async () => {
  const s = await makeScene({ label: 'u05', targetBranch: 't77-u05' })
  await s.approve(s.aRepoKey)
  const d = await s.deliver(s.aRepoKey)
  assert.equal(d.delivered, true)
  assert.equal(s.remote.issue.state, 'open', 'merged not yet closed contrast scene')
  const first = await s.settle()
  assert.equal(first.settled, true)
  assert.equal(first.closed, true)
  assert.equal(s.remote.closePatchAttempts, 1)
  assert.equal(s.remote.issue.state, 'closed')
  const second = await s.settle()
  assert.equal(second.settled, true)
  assert.equal(second.reused, true)
  assert.equal(s.remote.closePatchAttempts, 1)
})

test('T77-U06 closed-but-receipt-saved crash (closeSealAt + mainCloseAttempt, no settled) recovers attribution with zero close', async () => {
  const s = await makeScene({ label: 'u06', targetBranch: 't77-u06' })
  await s.approve(s.aRepoKey)
  await s.deliver(s.aRepoKey)
  const before = await s.settle()
  assert.equal(before.settled, true)
  // Construct exact crash image: attempt persisted, mainClose & settled NOT persisted.
  const closedAt = s.remote.issue.closedAt
  const sealSummary = {
    ...s.mainSettleStore.getSummary({ spaceId: s.spaceId, mainKey: s.mainRef.repoKey, mainNumber: s.mainRef.number }),
    status: 'partial', mainClose: null,
    closeWatermark: '1', closeSealAt: closedAt,
    mainCloseAttempt: { number: s.mainRef.number, state: 'closed', closedAt, responseAt: closedAt },
  }
  // Ensure event stream has the watermark event id '1' and close event latest.
  const closeEvent = s.remote.events.find(e => e.event === 'closed')
  s.remote.events = [{ id: '1', event: 'labeled', actor: 'Ghost233', at: new Date(Date.parse(closedAt) - 60000).toISOString() }, closeEvent]
  sealSummary.closeWatermark = '1'
  const st = s.mainSettleStore
  st.saveSummary(sealSummary)
  let closeCalls = 0
  const noCloseIssue = { ...s.issueAdapter, closeIssue: async () => { closeCalls += 1; throw new Error('must not close again') } }
  const res = await s.settle({ mainSettleStore: st, issueAdapter: noCloseIssue })
  assert.equal(res.settled, true)
  assert.equal(res.closed, true)
  assert.equal(closeCalls, 0)
  assert.equal(s.mainSettleStore.getSummary({ spaceId: s.spaceId, mainKey: s.mainRef.repoKey, mainNumber: s.mainRef.number }).status, 'settled')
})

test('T77-U07 closed remotely but receipt lost before mainCloseAttempt persisted -> stays pending-verification, zero re-close', async () => {
  const s = await makeScene({ label: 'u07', targetBranch: 't77-u07' })
  await s.approve(s.aRepoKey)
  await s.deliver(s.aRepoKey)
  // Simulate crash after remote close succeeded before closeIssue returned: seal saved, attempt null.
  const closedAt = new Date().toISOString()
  s.remote.issue.state = 'closed'; s.remote.issue.closedAt = closedAt
  s.remote.events.push({ id: '500', event: 'closed', actor: 'Ghost233', at: closedAt })
  s.remote.closePatchAttempts = 1 // the original lost-response close PATCH happened remotely
  const prior = s.mainSettleStore.getSummary({ spaceId: s.spaceId, mainKey: s.mainRef.repoKey, mainNumber: s.mainRef.number }) ?? {
    id: 'main-summary-u07', spaceId: s.spaceId, mainKey: s.mainRef.repoKey, mainNumber: s.mainRef.number,
    repos: [], remaining: [], mainClose: null, mainCloseAttempt: null, receipts: [], generatedAt: closedAt,
  }
  s.mainSettleStore.saveSummary({
    ...prior, status: 'partial', mainClose: null, mainCloseAttempt: null,
    closeSealAt: new Date().toISOString(), closeWatermark: '1', planFingerprint: planFingerprintOf(s.intake),
    receipts: [...(prior.receipts ?? [])],
  })
  s.remote.events = [{ id: '1', event: 'labeled', actor: 'Ghost233', at: new Date(Date.parse(closedAt) - 60000).toISOString() }, ...s.remote.events]

  const first = await s.settle().then(() => null, err => err)
  assert.equal(first?.code, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(s.remote.closePatchAttempts, 1, 'no second close PATCH')
  let saved = s.mainSettleStore.getSummary({ spaceId: s.spaceId, mainKey: s.mainRef.repoKey, mainNumber: s.mainRef.number })
  assert.notEqual(saved.status, 'settled')
  assert.equal(saved.mainClose, null)
  assert.equal(saved.mainCloseAttempt, null)
  assert.equal(saved.receipts.at(-1).state, 'pending')

  const second = await s.settle().then(() => null, err => err)
  assert.equal(second?.code, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(s.remote.closePatchAttempts, 1)

  // If remote reads OPEN under an orphan close seal, result is also unknown (CLOSE_UNCONFIRMED), never re-sent.
  s.remote.issue.state = 'open'
  const third = await s.settle().then(() => null, err => err)
  assert.equal(third?.code, 'CLOSE_UNCONFIRMED')
  assert.equal(s.remote.closePatchAttempts, 1)
})

test('T77-U08 candidate change or stale flag refuses reuse of old approval and keeps main open', async () => {
  const s = await makeScene({ label: 'u08', targetBranch: 't77-u08' })
  await s.approve(s.aRepoKey)
  const oldSha = s.candidates[s.aRepoKey].headCommit
  const newSha = 'f'.repeat(40)
  s.candidateStore.update(s.candidates[s.aRepoKey].id, c => { c.headCommit = newSha })
  await assert.rejects(() => s.deliver(s.aRepoKey), err => err.code === 'CANDIDATE_MOVED_SINCE_APPROVAL')
  assert.equal(s.mergeCountsByRepo[s.aRepoKey] ?? 0, 0)
  // Re-issuing the OLD approval command against the changed candidate is refused.
  await assert.rejects(() => s.approve(s.aRepoKey, oldSha), err => err.code === 'APPROVAL_CANDIDATE_MISMATCH')
  const summary = buildDeliverySummary({ space: s.space, intake: s.intake, trusted: s.intake, candidateStore: s.candidateStore, mainSettleStore: s.mainSettleStore })
  assert.equal(summary.repos[0].status, 'candidate-mismatch')
  const st = await s.settle()
  assert.equal(st.settled, false)
  assert.equal(st.remainingReasons[s.aRepoKey], 'not-delivered')
  assert.equal(s.remote.closePatchAttempts, 0)

  // Stale candidate flag blocks even a fresh approval for the new SHA.
  s.candidateStore.update(s.candidates[s.aRepoKey].id, c => { c.stale = true })
  await assert.rejects(() => s.approve(s.aRepoKey, newSha), err => err.code === 'CANDIDATE_NOT_USABLE')
})

test('T77-U09 indeterminate repo A does not block another approved repo C from continuing; recovery fills only missing pieces', async () => {

  const s = await makeScene({ label: 'u09', extraRepoNames: ['c-other'], targetBranch: 't77-u09' })
  const cKey = s.keys['c-other']
  await s.approve(s.aRepoKey)
  await s.approve(cKey)

  s.remote.unreadablePr = true
  const aHeld = await s.deliver(s.aRepoKey)
  assert.equal(aHeld.held, true)
  assert.equal(aHeld.reason, 'PR_STATE_UNKNOWN')
  assert.equal(s.mergeCountsByRepo[s.aRepoKey] ?? 0, 0)

  // C is independently approved and its remote is readable: C continues and merges.
  const cDone = await s.deliver(cKey)
  assert.equal(cDone.delivered, true)
  assert.equal(s.mergeCountsByRepo[cKey], 1)

  const partial = await s.settle()
  assert.equal(partial.settled, false)
  assert.deepEqual(partial.remaining, [s.aRepoKey])
  assert.equal(partial.remainingReasons[s.aRepoKey], 'not-delivered')
  assert.equal(s.remote.issue.state, 'open')
  assert.equal(s.remote.closePatchAttempts, 0)

  // A becomes readable again and merges; C is already done and not re-merged; main closes once.
  s.remote.unreadablePr = false
  const aDone = await s.deliver(s.aRepoKey)
  assert.equal(aDone.delivered, true)
  assert.equal(s.mergeCountsByRepo[s.aRepoKey], 1)
  const full = await s.settle()
  assert.equal(full.settled, true)
  assert.equal(full.closed, true)
  assert.equal(s.mergeCountsByRepo[cKey], 1)
  assert.equal(s.remote.closePatchAttempts, 1)
})


test('T77-U10 revoked scope blocks old approval and approval parser rejects negation/questions/trailing text', async () => {
  const sha = 'a'.repeat(40)
  const text = '批准交付 main=github.com/ghost233/svc#60 repo=github.com/ghost233/svc candidate=' + sha
  assert.deepEqual(parseRepoDeliveryFields(text), { mainKey: 'github.com/ghost233/svc', mainNumber: 60, repo: 'github.com/ghost233/svc', candidateCommit: sha })
  for (const bad of ['批准 ' + text.slice(5), '不要合入：' + text, text + ' ？', text + ' 顺便处理别的']) {
    assert.throws(() => parseRepoDeliveryFields(bad))
  }
  const s = await makeScene({ label: 'u10', extraRepoNames: ['b-revoked'], targetBranch: 't77-u10' })
  const bKey = s.keys['b-revoked']
  await s.approve(bKey)
  // Revoke B from trusted plan child items (cancelled=true).
  const trusted = s.intakeStore.getTakeover({ repoKey: s.mainRef.repoKey, number: s.mainRef.number })
  const item = trusted.plan.items.find(i => i.repoKey === bKey && i.role === 'child')
  item.cancelled = true
  await assert.rejects(() => s.deliver(bKey), err => err.code === 'APPROVAL_SCOPE_REVOKED')
  assert.equal(s.mergeCountsByRepo[bKey] ?? 0, 0)
});

test('T77-U11 candidate changing AFTER delivery never authorizes closing main or merging the new SHA', async () => {
  const s = await makeScene({ label: 'u11', targetBranch: 't77-u11' })
  await s.approve(s.aRepoKey)
  assert.equal((await s.deliver(s.aRepoKey)).delivered, true)
  assert.equal(s.mergeCountsByRepo[s.aRepoKey], 1)
  s.candidates[s.aRepoKey].headCommit = '9'.repeat(40)
  const reuse = await s.deliver(s.aRepoKey)
  assert.equal(reuse.reused, true)
  assert.equal(s.mergeCountsByRepo[s.aRepoKey], 1, 'delivered record never merges the moved candidate')
  const st = await s.settle()
  assert.equal(st.settled, false)
  assert.equal(st.remainingReasons[s.aRepoKey], 'candidate-moved')
  assert.equal(s.remote.issue.state, 'open')
  assert.equal(s.remote.closePatchAttempts, 0)
})
