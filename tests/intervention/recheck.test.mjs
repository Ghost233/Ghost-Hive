import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { createInterventionService } from '../../plugin/dsh-ghost-hive/lib/intervention/recheck.js'

const execFileAsync = promisify(execFile)
const OWNER = 'acme'
const REPO_A_KEY = 'github.com/acme/api'
const REPO_B_KEY = 'github.com/acme/web'
const REF_A = { repoKey: REPO_A_KEY, host: 'github.com', owner: 'acme', repo: 'api', number: 10, key: REPO_A_KEY + '#10' }
const REF_B = { repoKey: REPO_B_KEY, host: 'github.com', owner: 'acme', repo: 'web', number: 20, key: REPO_B_KEY + '#20' }

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, '-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

async function initRepo(dir, branch) {
  fs.mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-b', 'main'])
  fs.writeFileSync(path.join(dir, 'src.txt'), 'POST /v1/orders amount:int\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'base'])
  const base = await git(dir, ['rev-parse', 'HEAD'])
  await git(dir, ['checkout', '-b', branch])
  fs.writeFileSync(path.join(dir, 'api.js'), 'export const amountType = "int"\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'define order api'])
  const candidate = await git(dir, ['rev-parse', 'HEAD'])
  return { dir, base, candidate }
}

const BODY_BASE = [
  '## 要构建什么',
  '接口 POST /v1/orders 接收 amount:int 字段。',
  '## 验收标准',
  '- [x] 已完成基础接口定义',
  '- [ ] 完成接口联调',
  '- [ ] 补充测试',
].join('\n')

function makeIssue(ref, body) {
  return { title: '订单接口 ' + ref.number, body, bodyExcerpt: body, bodyTruncated: false, state: 'OPEN', labels: [], updatedAt: '2026-12-26T01:00:00Z', url: 'https://github.com/' + ref.owner + '/' + ref.repo + '/issues/' + ref.number }
}

function repoBinding(workspaceId, workspacePath, name, ownerId, sessionId) {
  return {
    workspaceId, workspacePath, repoName: name, displayName: name,
    remote: { name: 'origin', url: 'https://github.com/acme/' + name + '.git', host: 'github.com', owner: OWNER, repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName: name + ' 负责人', sessionId },
  }
}

async function setup(t, { multiRepo = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-148-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const gA = await initRepo(path.join(root, 'repo-a'), 'issue/10-feature')
  const gB = await initRepo(path.join(root, 'repo-b'), 'issue/20-web')
  const repoA = repoBinding('ws-a', gA.dir, 'api', 'owner-a', 'session-owner-a')
  const repoB = repoBinding('ws-b', gB.dir, 'web', 'owner-b', 'session-owner-b')
  const space = multiRepo
    ? { id: 'space-148', name: '148 双仓空间', multiRepoMode: true, coordinationRepo: repoA, businessRepos: [repoB], managerSessionId: 'session-manager' }
    : { id: 'space-148', name: '148 单仓空间', multiRepoMode: false, repo: repoA, managerSessionId: 'session-manager' }
  const store = { getSpace: id => (id === space.id ? space : null), listSpaces: () => [space] }
  const intakeFile = path.join(root, 'state', 'intakes.json')
  const execFilePath = path.join(root, 'state', 'executions.json')
  let intakeStore = openIntakeStore(intakeFile)
  const executionStore = openExecutionStore(execFilePath)
  const review = { currentCandidate: { commit: gA.candidate, round: 1 }, branch: 'issue/10-feature', baseCommit: gA.base, status: 'in-progress', manualChanges: [] }
  const reviewStore = { getLatestByIssue: (rk, n) => (rk === REPO_A_KEY && n === 10 ? structuredClone(review) : undefined) }

  const workspaceMembers = new Map([
    ['ws-a', new Set(['session-owner-a', 'session-manager'])],
    ['ws-b', new Set(['session-owner-b'])],
  ])
  const workspacePaths = new Map([['ws-a', gA.dir], ['ws-b', gB.dir]])
  const events = new Map([['session-owner-a', []], ['session-owner-b', []], ['session-manager', []]])
  const calls = []
  let seq = 0
  let promptHook = null
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const m = workspaceMembers.get(id); return m ? { id, title: id, path: workspacePaths.get(id), sessionIds: [...m] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async prompt(request) {
        calls.push(structuredClone(request))
        if (promptHook) {
          const custom = await promptHook(request)
          if (custom !== undefined) return custom
        }
        const list = events.get(request.sessionId) ?? []
        events.set(request.sessionId, list)
        list.push({ seq: ++seq, type: 'user/message', data: { source: { rpcId: request.requestId }, content: request.content } })
        return { accepted: true }
      },
    },
    sessions: { get(sessionId) { const list = events.get(sessionId); return list ? { id: sessionId, snapshotEvents: () => list } : undefined } },
    on() {},
  }
  const exchange = createExchangeService({ ctx, store, stateDir: path.join(root, 'exchange'), executionStore, intakeStore })
  const currentIssues = {
    [REF_A.key]: makeIssue(REF_A, BODY_BASE),
    [REF_B.key]: makeIssue(REF_B, '## 验收标准\n- [ ] Web 页面'),
  }
  intakeStore.takeOver({ space, ref: REF_A, issue: currentIssues[REF_A.key], sessionId: 'session-manager', startRequested: true, claimMainSession: true })
  intakeStore.takeOver({ space, ref: REF_B, issue: currentIssues[REF_B.key], sessionId: 'session-manager', claimMainSession: false })
  if (multiRepo) intakeStore.refreshPlan({ ref: REF_A, sessionId: 'session-manager', plan: { version: 1, items: [{ key: REF_B.key, repoKey: REPO_B_KEY, included: true, role: 'child' }] } })
  const slot = { slotId: 'slot-a-1', issueKey: REF_A.key, spaceId: space.id, status: 'granted' }
  const acquired = executionStore.acquireSeat({ space, intake: intakeStore.getTakeover(REF_A), slot })
  executionStore.update(acquired.record.id, record => {
    record.worktreePath = gA.dir
    record.branch = 'issue/10-feature'
    record.baseCommit = gA.base
  })
  const gate = { canAct: () => true }
  const readIssue = async ({ ref }) => structuredClone(currentIssues[ref.repoKey + '#' + ref.number] ?? makeIssue(REF_A, BODY_BASE))
  const makeService = () => createInterventionService({ ctx, store, intakeStore, executionStore, reviewStore, lifecycle: gate, exchange, readIssue })
  const service = makeService()
  const setIssueA = body => { currentIssues[REF_A.key] = { ...currentIssues[REF_A.key], body, bodyExcerpt: body, updatedAt: '2026-12-26T02:00:00Z' } }
  return { root, space, store, intakeFile, get intakeStore() { return intakeStore }, reloadIntakes: () => { intakeStore = openIntakeStore(intakeFile) }, executionStore, reviewStore, ctx, exchange, service, makeService, calls, events, gate, gA, gB, setIssueA, setPromptHook: fn => { promptHook = fn } }
}

test('records user manual commit, uncommitted file and edited body, then judges valid results, invalidated candidate, remaining acceptance and blockers', async t => {
  const f = await setup(t)
  // User directly commits on top of the reviewed candidate, edits an uncommitted file, and edits the issue body.
  fs.writeFileSync(path.join(f.gA.dir, 'api.js'), 'export const amountType = "string"\n')
  await git(f.gA.dir, ['add', 'api.js'])
  await git(f.gA.dir, ['commit', '-m', 'user changes amount to string'])
  const userHead = await git(f.gA.dir, ['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(f.gA.dir, 'user-notes.md'), 'manual scratch')
  f.setIssueA([
    '## 要构建什么',
    '接口 POST /v1/orders 接收 amount:string 字段。',
    '## 验收标准',
    '- [x] 已完成基础接口定义',
    '- [ ] 按 string 类型完成接口联调',
    '- [ ] 补充测试',
    '- [ ] 更新接口文档',
  ].join('\n'))

  const result = await f.service.recheck({ reference: 'acme/api#10' })
  assert.equal(result.changed, true)
  const check = result.check
  assert.equal(check.issueKey, REF_A.key)
  assert.equal(check.repoKey, REPO_A_KEY)
  assert.equal(check.scene.headCommit, userHead)
  assert.equal(check.scene.branch, 'issue/10-feature')
  assert.ok(check.changes.manualCommits.some(c => c.commit === userHead), 'records actual user commit')
  assert.ok(check.changes.uncommitted.some(u => u.path === 'user-notes.md'), 'records uncommitted user file')
  assert.equal(check.changes.bodyChanged, true)
  assert.ok(check.judgement.validResults.some(v => String(v).includes(userHead)), 'manual commit kept as valid result on intact branch')
  assert.ok(check.judgement.validResults.some(v => String(v).includes('已完成基础接口定义')), 'checked acceptance preserved')
  assert.ok(check.judgement.invalidatedCandidates.some(c => c.commit === f.gA.candidate), 'old reviewed candidate superseded by new user HEAD')
  assert.deepEqual(check.judgement.remainingAcceptance, ['按 string 类型完成接口联调', '补充测试', '更新接口文档'])
  assert.deepEqual(check.judgement.blockers, [])
  assert.equal(check.judgement.verdict, 'reverify-candidate')

  // Persisted across fresh store reloads.
  f.reloadIntakes()
  const persisted = f.intakeStore.getTakeover(REF_A).interventionChecks
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].fingerprint, check.fingerprint)
  assert.ok(f.intakeStore.getTakeover(REF_A).activity.some(a => a.type === 'intervention-recheck'))
  // Stored inside existing intake records: clear-data's intakeStore.clearAll() clears them without a separate ledger.
  f.intakeStore.clearAll()
  assert.equal(f.intakeStore.getTakeover(REF_A), undefined)
  assert.equal(f.intakeStore.listTakeovers().length, 0)
})

test('review rework #1: getTakeover receives {repoKey, number} objects and formatSummary resolves the intake', async t => {
  const f = await setup(t)
  const direct = await f.service.recheck({ spaceId: f.space.id, repoKey: REPO_A_KEY, number: 10, userNote: 'direct coordinates' })
  assert.equal(direct.check.issueKey, REF_A.key)
  const summary = f.service.formatSummary(direct)
  assert.match(summary, /acme\/api#10/)
  assert.doesNotMatch(summary, /（\/#10）|（\/#\d+）/)
})

test('review rework #3: title-only edits produce afterTitle and distinct fingerprints; contract edit with unchanged HEAD yields reverify-candidate', async t => {
  const f = await setup(t, { multiRepo: false })
  let titleNow = '订单接口 10（用户改标题）'
  const svc1 = createInterventionService({
    ctx: f.ctx, store: f.store, intakeStore: f.intakeStore, executionStore: f.executionStore, reviewStore: f.reviewStore, lifecycle: f.gate, exchange: f.exchange,
    readIssue: async () => ({ ...makeIssue(REF_A, BODY_BASE), title: titleNow }),
  })
  const r1 = await svc1.recheck({ reference: 'acme/api#10' })
  assert.equal(r1.changes?.titleChanged ?? r1.check.changes.titleChanged, true)
  assert.equal(r1.check.changes.afterTitle, titleNow)
  assert.equal(r1.check.changes.bodyChanged, false)
  titleNow = '订单接口 10（再次改标题）'
  const r2 = await svc1.recheck({ reference: 'acme/api#10' })
  assert.equal(r2.changed, true, 'second title edit must produce a fresh fingerprint and persist')
  assert.notEqual(r2.check.fingerprint, r1.check.fingerprint)

  const rContract = await f.service.recheck({
    reference: 'acme/api#10',
    issue: makeIssue(REF_A, BODY_BASE.replace('amount:int', 'amount:string')),
  })
  assert.equal(rContract.judgement.candidateCommit, f.gA.candidate)
  assert.equal(rContract.judgement.invalidatedCandidates.length, 1, 'contract edit on unchanged HEAD invalidates the candidate once')
  assert.equal(rContract.judgement.verdict, 'reverify-candidate', 'verdict must be computed AFTER contract invalidation')
  assert.deepEqual(rContract.judgement.blockers, [])
})

test('review rework #2: reference parser supports owner/repo#N, host/owner/repo#N and GitHub URL without cross-host collision', async t => {
  const f = await setup(t)
  const corpRemote = { name: 'origin', url: 'https://git.corp.example/acme/api.git', host: 'git.corp.example', owner: 'acme', repo: 'api' }
  const corpRepo = { ...repoBinding('ws-corp', f.gB.dir, 'corp-api', 'owner-corp', 'session-owner-corp'), remote: corpRemote }
  f.space.businessRepos.push(corpRepo)
  const corpRef = { repoKey: 'git.corp.example/acme/api', host: 'git.corp.example', owner: 'acme', repo: 'api', number: 10, key: 'git.corp.example/acme/api#10' }
  f.intakeStore.takeOver({ space: f.space, ref: corpRef, issue: makeIssue(corpRef, BODY_BASE), sessionId: 'session-manager', claimMainSession: false })
  const svc = createInterventionService({
    ctx: f.ctx, store: f.store, intakeStore: f.intakeStore, executionStore: f.executionStore, reviewStore: f.reviewStore, lifecycle: f.gate, exchange: f.exchange,
    readIssue: async ({ ref }) => makeIssue({ number: ref.number, owner: ref.owner, repo: ref.repo }, BODY_BASE),
  })
  const corpRes = await svc.recheck({ reference: 'git.corp.example/acme/api#10' })
  assert.equal(corpRes.check.issueKey, corpRef.key)
  assert.equal(f.intakeStore.getTakeover({ repoKey: REPO_A_KEY, number: 10 }).interventionChecks?.length ?? 0, 0, 'host-qualified ref must not hit github.com issue')
  const ghRes = await svc.recheck({ reference: 'https://github.com/acme/api/issues/10' })
  assert.equal(ghRes.check.issueKey, REF_A.key)
  assert.equal(f.intakeStore.getTakeover({ repoKey: corpRef.repoKey, number: 10 }).interventionChecks.length, 1, 'URL must not touch corp host issue')
  const shortRes = await svc.recheck({ reference: 'acme/api#10' })
  assert.equal(shortRes.check.issueKey, REF_A.key)
  await assert.rejects(svc.recheck({ reference: 'not-a-ref' }), error => error?.code === 'INVALID_REFERENCE')
})

test('review rework #4: relatedBusinessRepos filters only space.businessRepos (excludes coordinationRepo and source) and reads plan from getTakeover', async t => {
  const f = await setup(t)
  const repoC = repoBinding('ws-b', f.gB.dir, 'billing', 'owner-c', 'session-owner-c')
  repoC.remote = { name: 'origin', url: 'https://github.com/acme/billing.git', host: 'github.com', owner: OWNER, repo: 'billing' }
  const REPO_C_KEY = 'github.com/acme/billing'
  const coordRepo = { ...repoBinding('ws-coord', f.gA.dir, 'coord-home', 'owner-coord', 'session-owner-coord'), remote: { name: 'origin', url: 'https://github.com/acme/coord-home.git', host: 'github.com', owner: OWNER, repo: 'coord-home' } }
  const COORD_KEY = 'github.com/acme/coord-home'
  const webRepo = repoBinding('ws-b', f.gB.dir, 'web', 'owner-b', 'session-owner-b')
  const apiRepo = repoBinding('ws-a', f.gA.dir, 'api', 'owner-a', 'session-owner-a')
  f.space.coordinationRepo = coordRepo
  f.space.businessRepos = [apiRepo, webRepo, repoC]
  f.intakeStore.refreshPlan({ ref: REF_A, sessionId: 'session-manager', plan: { version: 1, items: [
    { key: REF_A.key, repoKey: REPO_A_KEY, included: true, role: 'child' },
    { key: REF_B.key, repoKey: REPO_B_KEY, included: false, role: 'child' },
    { key: REPO_C_KEY + '#21', repoKey: REPO_C_KEY, included: true, role: 'child' },
  ] } })
  const contractBody = BODY_BASE.replace('amount:int', 'amount:string')
  const withPlan = await f.service.recheck({ reference: 'acme/api#10', issue: makeIssue(REF_A, contractBody) })
  assert.deepEqual(withPlan.notifications.owners.map(o => o.repoKey), [REPO_C_KEY], 'plan via getTakeover narrows to billing only, excluding coordinationRepo/web/self')

  f.intakeStore.refreshPlan({ ref: REF_A, sessionId: 'session-manager', plan: { version: 1, items: [] } })
  const fallback = await f.service.recheck({ reference: 'acme/api#10', issue: makeIssue(REF_A, contractBody.replace('补充测试', '补充契约测试')) })
  assert.deepEqual(fallback.notifications.owners, [], 'missing scope cannot authorize a space-wide broadcast')
  assert.ok(!fallback.notifications.owners.some(o => o.repoKey === COORD_KEY))
})

test('review rework #4: manager delivery uses ctx.get(sessionController/sessions) and refuses manager not in main bound workspace', async t => {
  const f = await setup(t)
  const baseSessionController = f.ctx.sessionController
  const baseSessions = f.ctx.sessions
  let managerInMainWs = true
  const cordisRegistry = {
    get(id) {
      const ws = f.ctx.workspaceRegistry.get(id)
      if (!ws) return undefined
      if (id === 'ws-a' && !managerInMainWs) return { ...ws, sessionIds: ws.sessionIds.filter(s => s !== 'session-manager') }
      return ws
    },
    list() { return [...cordisRegistryIds()].map(id => this.get(id)).filter(Boolean) },
  }
  function cordisRegistryIds() { return ['ws-a', 'ws-b'] }
  const cordisCtx = {
    logger: f.ctx.logger,
    on() {},
    get(name) {
      if (name === 'sessionController') return baseSessionController
      if (name === 'sessions') return baseSessions
      if (name === 'workspaceRegistry') return cordisRegistry
      return undefined
    },
  }
  const svc = createInterventionService({ ctx: cordisCtx, store: f.store, intakeStore: f.intakeStore, executionStore: f.executionStore, reviewStore: f.reviewStore, lifecycle: f.gate, exchange: f.exchange, readIssue: async () => makeIssue(REF_A, BODY_BASE.replace('amount:int', 'amount:string')) })
  const sent = await svc.recheck({ reference: 'acme/api#10' })
  assert.equal(sent.notifications.manager?.delivered, true, 'Cordis ctx.get(sessionController) transport must be used: ' + JSON.stringify(sent.notifications.manager))
  assert.equal(sent.notifications.manager?.status, 'delivered')

  // Manager moves out of the main/coordination bound workspace (ws-a): refuse to prompt it.
  managerInMainWs = false
  const promptsBefore = f.calls.filter(c => c.sessionId === 'session-manager').length
  const moved = await svc.recheck({ reference: 'acme/api#10', issue: makeIssue(REF_A, BODY_BASE.replace('amount:int', 'amount:number')) })
  assert.equal(moved.notifications.manager?.delivered, false)
  assert.equal(f.calls.filter(c => c.sessionId === 'session-manager').length, promptsBefore, 'no prompt sent to a manager outside main bound workspace')
})

test('unchanged scene is idempotent; a further user commit creates a new observation', async t => {
  const f = await setup(t)
  const first = await f.service.recheck({ reference: 'acme/api#10' })
  const second = await f.service.recheck({ reference: 'acme/api#10' })
  assert.equal(second.changed, false)
  assert.equal(second.check.fingerprint, first.check.fingerprint)
  assert.equal(f.intakeStore.getTakeover(REF_A).interventionChecks.length, 1)

  fs.appendFileSync(path.join(f.gA.dir, 'api.js'), 'export const extra = 1\n')
  await git(f.gA.dir, ['add', 'api.js'])
  await git(f.gA.dir, ['commit', '-m', 'another user edit'])
  const third = await f.service.recheck({ reference: 'acme/api#10' })
  assert.equal(third.changed, true)
  assert.notEqual(third.check.fingerprint, first.check.fingerprint)
  assert.equal(f.intakeStore.getTakeover(REF_A).interventionChecks.length, 2)
})

test('cross-repo contract change notifies related business owner and space manager with full identifiers, idempotently', async t => {
  const f = await setup(t)
  f.setIssueA(BODY_BASE.replace('amount:int', 'amount:string（金额改为字符串，接口契约变更）'))
  const result = await f.service.recheck({ reference: 'acme/api#10', userNote: '用户把订单金额接口字段改为 string' })
  assert.equal(result.check.contractChange.changed, true)
  assert.equal(f.intakeStore.getTakeover(REF_A).activity.findLast(item => item.type === 'intervention-recheck').detail.contractChanged, true)
  const ownerCalls = f.calls.filter(c => c.sessionId === 'session-owner-b')
  assert.equal(ownerCalls.length, 1, 'related business repo owner notified once')
  assert.ok(ownerCalls[0].content[0].text.includes('acme/api#10'), 'carries owner/repo#N ticket')
  assert.ok(ownerCalls[0].content[0].text.includes(REPO_A_KEY), 'carries full repoKey')
  assert.ok(ownerCalls[0].content[0].text.includes('contract-change'), 'exchange kind is contract-change')
  const managerCalls = f.calls.filter(c => c.sessionId === 'session-manager')
  assert.equal(managerCalls.length, 1, 'space manager notified once')
  assert.ok(managerCalls[0].content[0].text.startsWith('[HIVE-INTERVENTION-CONTRACT]'))
  assert.ok(managerCalls[0].content[0].text.includes('github.com/acme/api'))
  assert.ok(managerCalls[0].content[0].text.includes('acme/api#10'))
  const receipts = result.check.notifications
  assert.equal(receipts.owners.length, 1)
  assert.equal(receipts.owners[0].delivered, true)
  assert.equal(receipts.manager.delivered, true)

  // Re-run same scene on a fresh service/store handle: no duplicate prompts.
  const before = f.calls.length
  f.reloadIntakes()
  const again = await f.makeService().recheck({ reference: 'acme/api#10' })
  assert.equal(again.changed, false)
  assert.equal(f.calls.length, before, 'no duplicate delivery on repeat or restart')
})

test('non-contract body edit and single-repo space do not emit cross-repo contract notifications', async t => {
  const f = await setup(t)
  f.setIssueA(BODY_BASE + '\n补充说明：参考内部 wiki 页面排版。')
  const r1 = await f.service.recheck({ reference: 'acme/api#10' })
  assert.equal(r1.check.changes.bodyChanged, true)
  assert.equal(r1.check.contractChange.changed, false)
  assert.equal(f.calls.filter(c => c.sessionId === 'session-owner-b').length, 0)
  assert.equal(f.calls.filter(c => c.sessionId === 'session-manager').length, 0)

  const single = await setup(t, { multiRepo: false })
  single.setIssueA(BODY_BASE.replace('amount:int', 'amount:string 接口契约'))
  const r2 = await single.service.recheck({ reference: 'acme/api#10' })
  assert.equal(r2.check.contractChange.changed, true)
  assert.equal(single.calls.filter(c => c.sessionId === 'session-owner-b').length, 0)
  assert.equal(single.calls.filter(c => c.sessionId === 'session-manager').length, 0, 'no cross-repo notification in single-repo space')
})

test('pause during owner notification prevents the subsequent manager prompt', async t => {
  const f = await setup(t)
  f.setIssueA(BODY_BASE.replace('amount:int', 'amount:string'))
  f.setPromptHook(async request => { if (request.sessionId === 'session-owner-b') f.gate.canAct = () => false })
  await assert.rejects(f.service.recheck({ reference: 'acme/api#10' }), { code: 'LIFECYCLE_GATE_CLOSED' })
  assert.deepEqual(f.calls.map(call => call.sessionId), ['session-owner-b'])
})

test('transient owner delivery failure retries with deterministic exchangeId without EXCHANGE_CONFLICT or duplicate manager send', async t => {
  const f = await setup(t)
  let failOwner = true
  f.setPromptHook(async request => {
    if (failOwner && request.sessionId === 'session-owner-b') return { accepted: false }
    return undefined
  })
  f.setIssueA(BODY_BASE.replace('amount:int', 'amount:string 接口字段调整'))
  const first = await f.service.recheck({ reference: 'acme/api#10' })
  assert.equal(first.check.notifications.owners[0].delivered, false)
  const managerSends = f.calls.filter(c => c.sessionId === 'session-manager').length
  assert.equal(managerSends, 1)

  failOwner = false
  const second = await f.service.recheck({ reference: 'acme/api#10' })
  assert.equal(second.changed, false)
  assert.equal(second.check.notifications.owners[0].delivered, true, 'retry delivers previously failed owner notice')
  assert.equal(f.calls.filter(c => c.sessionId === 'session-manager').length, managerSends, 'manager not re-sent once confirmed')
  assert.equal(f.calls.filter(c => c.sessionId === 'session-owner-b').length, 2, 'owner retried exactly once more')
})

for (const state of ['paused', 'archived']) {
  test('space lifecycle ' + state + ' blocks recheck with zero writes and zero notifications', async t => {
    const f = await setup(t)
    f.space.lifecycle = { state, since: '2026-12-26T00:00:00Z', reason: 'test gate' }
    f.setIssueA(BODY_BASE.replace('amount:int', 'amount:string 接口'))
    await assert.rejects(() => f.service.recheck({ reference: 'acme/api#10' }), err => err.code === 'SPACE_NOT_ACTIVE')
    assert.equal(f.intakeStore.getTakeover(REF_A).interventionChecks, undefined)
    assert.equal(f.intakeStore.getTakeover(REF_A).activity.some(a => a.type === 'intervention-recheck'), false)
    assert.equal(f.calls.length, 0)
  })
}

test('Hive lifecycle gate closed blocks recheck with zero writes and zero notifications', async t => {
  const f = await setup(t)
  f.gate.canAct = () => false
  await assert.rejects(() => f.service.recheck({ reference: 'acme/api#10' }), err => err.code === 'LIFECYCLE_GATE_CLOSED')
  assert.equal(f.intakeStore.getTakeover(REF_A).interventionChecks, undefined)
  assert.equal(f.calls.length, 0)
})

test('branch mismatch and manual stop gate surface as blockers and invalidate the prior candidate', async t => {
  const f = await setup(t)
  await git(f.gA.dir, ['checkout', '-b', 'user/manual-branch'])
  const rec = f.executionStore.list().find(r => r.repoKey === REPO_A_KEY && r.number === 10)
  f.executionStore.update(rec.id, r => { r.manualGate = { active: true, reason: 'stopped', updatedAt: new Date().toISOString() } })
  const result = await f.service.recheck({ reference: 'acme/api#10' })
  assert.equal(result.check.judgement.verdict, 'blocked')
  assert.ok(result.check.judgement.blockers.length > 0)
  assert.ok(result.check.judgement.invalidatedCandidates.some(c => c.commit === f.gA.candidate))
  assert.ok(result.check.judgement.blockers.some(b => b.includes('人工停止') || b.includes('分支')))
})
