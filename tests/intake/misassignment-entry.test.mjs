import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { refreshPlanDependencies } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { evaluatePlanConfirmation } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'
import { collectReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { evaluateCreatePermission, evaluateClosePermission, evaluateMigrationPermission } from '../../plugin/dsh-ghost-hive/lib/intake/misassignment.js'
import { issueFor } from '../replan/helpers.mjs'

const A = 'acme-org/service-alpha'
const B = 'acme-org/service-beta'
const C = 'acme-org/service-gamma'
const AF = 'github.com/' + A
const BF = 'github.com/' + B
const CF = 'github.com/' + C

function repoBinding(slug, workspaceId, workspacePath, owner) {
  const [ownerName, repoName] = slug.split('/')
  return {
    workspaceId, workspacePath, repoName, displayName: repoName,
    remote: { name: 'origin', url: 'https://github.com/' + slug + '.git', host: 'github.com', owner: ownerName, repo: repoName },
    account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev' },
    owner,
  }
}

function userTurnAgent(id, cwd, userText = '') {
  return {
    session: {
      id,
      header: { id, cwd },
      readEvents: async () => userText
        ? [{ type: 'turn/start', seq: 1, data: { turn: 1 } }, { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }]
        : [],
    },
  }
}

function ghIssueJson(repoFull, issue) {
  const short = repoFull.replace(/^github\.com\//, '')
  return {
    number: issue.number, title: issue.title, body: issue.body ?? '', state: issue.state ?? 'OPEN',
    stateReason: issue.stateReason ?? null,
    labels: (issue.labels ?? []).map(name => typeof name === 'string' ? { name } : name),
    url: 'https://github.com/' + short + '/issues/' + issue.number,
    author: { login: 'alice' }, createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
    closedAt: issue.closedAt ?? null,
    subIssues: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null } },
    parent: null,
    blockedBy: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null } },
    closedByPullRequestsReferences: [],
  }
}

async function setupWorld({ policyForbiddenRepo = null, wrongAuthorization = null, startRequested = true, policyModeFull = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-203-entry-'))
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-203-entry-plugin-'))
  const alpha = repoBinding(A, 'ws-alpha', '/repo/service-alpha', { id: 'owner-alpha', role: 'repo-owner', displayName: 'Alpha 负责人', sessionId: 'alpha-sess' })
  const beta = repoBinding(B, 'ws-beta', '/repo/service-beta', { id: 'owner-beta-current', role: 'repo-owner', displayName: 'Beta 现任负责人', sessionId: 'beta-current-sess' })
  const gamma = repoBinding(C, 'ws-gamma', '/repo/service-gamma', { id: 'owner-gamma', role: 'repo-owner', displayName: 'Gamma 负责人', sessionId: 'gamma-sess' })
  const space = { id: 'space-203', name: '错派核实空间', multiRepoMode: true, coordinationRepo: alpha, businessRepos: [beta, gamma] }
  fs.writeFileSync(path.join(root, 'spaces.json'), JSON.stringify({ version: 1, spaces: [space], removals: {} }))

  const refOf = (slug, number) => parseIssueReference(slug + '#' + number)
  const refs = { root: refOf(A, 100), wrong: refOf(B, 201), normal: refOf(B, 202), other: refOf(C, 205) }
  const issues = new Map([refs.root, refs.wrong, refs.normal, refs.other].map(ref => [ref.key, issueFor(ref)]))

  const item = (ref, extra = {}) => ({
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    role: ref.number === 100 ? 'root' : 'child', relation: ref.number === 100 ? 'root' : 'native', title: '工单 ' + ref.number, state: 'OPEN', url: issueFor(ref).url,
    included: true, readiness: { blockers: [], readyToStart: true }, missing: [], baseBlockers: [],
    dependencies: [], dependenciesMissing: [], dependencyConditions: [], dependencyDetails: [], dependencyBlockers: [], dependencyUnresolved: [],
    artifactRequirements: [], executableScope: 'ready', queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: true, readyAt: '2026-12-25T00:00:00.000Z' },
    requirementRevision: 1, requirementDigest: null,
    authorization: { inUserInstruction: true, registeredIntake: true, registeredStart: true, authorized: true },
    ...extra,
  })
  const seedItems = [item(refs.root), item(refs.wrong, wrongAuthorization ? { authorization: wrongAuthorization } : {}), item(refs.normal), item(refs.other)]
  const planInput = {
    version: 1, spaceId: space.id, planId: 'plan-203', items: seedItems,
    participants: [
      { repoKey: A, owner: alpha.owner, issueKeys: [refs.root.key] },
      { repoKey: B, owner: beta.owner, issueKeys: [refs.wrong.key, refs.normal.key] },
      { repoKey: C, owner: gamma.owner, issueKeys: [refs.other.key] },
    ],
    authorization: { mode: 'user-direct-instruction', currentTurnUserText: true, evidence: [] },
    dispatch: { state: 'ready-for-dispatch', started: startRequested, dispatched: false, requiresUserConfirmation: false, blockedBy: [], executionOrder: [] },
  }
  const initial = await refreshPlanDependencies({ space, plan: planInput, readIssue: async ({ ref }) => structuredClone(issues.get(ref.key) ?? issueFor(ref)) })
  const writer = openIntakeStore(path.join(root, 'intakes.json'))
  writer.takeOverPlan({
    space, rootRef: refs.root, rootIssue: issueFor(refs.root), plan: initial.plan,
    included: seedItems.filter(i => i.key !== refs.root.key).map(i => ({ ref: parseIssueReference(i.url), issue: issueFor(parseIssueReference(i.url)), item: i })),
    sessionId: 'manager-sess', model: null, startRequested, claimMainSession: true,
  })

  const policyFile = path.join(root, 'start-authorization.json')
  if (policyForbiddenRepo || policyModeFull) {
    const policyStore = openStartAuthorizationStore({ filePath: policyFile })
    if (policyForbiddenRepo) policyStore.setForbidden({ scope: 'repo', id: policyForbiddenRepo }, true)
    if (policyModeFull) policyStore.setMode({ scope: 'global' }, 'full')
  }

  const createCalls = []
  const closeCalls = []
  const ghCalls = []
  const behaviors = {
    onView: null, onCreate: null, onClose: null,
    failCreateAfter: false, createInvalidOutput: false, createWrongRepo: false,
    failCloseAfter: false, failCloseBefore: false, closeLeaveOpen: false,
  }
  let createSeq = 300
  let closeSeq = 0
  const fakeExec = async (cmd, args, options = {}) => {
    ghCalls.push({ cmd, args: [...args] })
    if (cmd === 'git') return { code: 1, stdout: '', stderr: '' }
    if (cmd !== 'gh') throw new Error('unexpected command ' + cmd)
    if (args[0] === 'issue' && args[1] === 'view') {
      const num = Number(args[2])
      const repoFull = args[args.indexOf('--repo') + 1]
      const key = repoFull + '#' + num
      if (typeof behaviors.onView === 'function') await behaviors.onView({ key, repoFull, number: num, args })
      const issue = issues.get(key)
      if (!issue) return { code: 1, stdout: '', stderr: 'not found' }
      return { code: 0, stdout: JSON.stringify(ghIssueJson(repoFull, issue)), stderr: '' }
    }
    if (args[0] === 'issue' && args[1] === 'create') {
      const repoFull = args[args.indexOf('--repo') + 1]
      const short = repoFull.replace(/^github\.com\//, '')
      const entry = { repoFull, short, title: args[args.indexOf('--title') + 1], body: args[args.indexOf('--body') + 1] }
      if (typeof behaviors.onCreate === 'function') {
        const overridden = await behaviors.onCreate(entry)
        if (overridden) return overridden
      }
      const n = createSeq + 1
      createSeq = n
      const key = repoFull + '#' + n
      const ref = parseIssueReference(short + '#' + n)
      const issue = { ...issueFor(ref, { title: entry.title || '承接工单', body: entry.body ?? '' }), number: n, url: 'https://github.com/' + short + '/issues/' + n }
      issues.set(key, issue)
      createCalls.push({ ...entry, key, number: n })
      if (behaviors.failCreateAfter) throw new Error('ETIMEDOUT after create')
      if (behaviors.createInvalidOutput) return { code: 0, stdout: 'not-a-url\n', stderr: '' }
      if (behaviors.createWrongRepo) return { code: 0, stdout: 'https://github.com/acme-org/service-beta/issues/999\n', stderr: '' }
      return { code: 0, stdout: 'https://github.com/' + short + '/issues/' + n + '\n', stderr: '' }
    }
    if (args[0] === 'issue' && args[1] === 'close') {
      const num = Number(args[2])
      const repoFull = args[args.indexOf('--repo') + 1]
      const key = repoFull + '#' + num
      closeSeq += 1
      if (typeof behaviors.onClose === 'function') {
        const overridden = await behaviors.onClose({ key, repoFull, number: num })
        if (overridden) return overridden
      }
      if (behaviors.failCloseBefore) throw new Error('gh close exit 1')
      const issue = issues.get(key)
      if (!issue) return { code: 1, stdout: '', stderr: 'not found' }
      issues.set(key, { ...issue, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-26T03:00:00Z' })
      closeCalls.push(key)
      if (behaviors.failCloseAfter) throw new Error('ETIMEDOUT after close')
      if (behaviors.closeLeaveOpen) return { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
    throw new Error('unexpected gh args ' + args.join(' '))
  }

  fs.cpSync(fileURLToPath(new URL('../../plugin/dsh-ghost-hive', import.meta.url)), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')
  const pluginUrl = pathToFileURL(path.join(staged, 'plugin', 'index.js')).href + '?m203=' + encodeURIComponent(root)

  const makeHost = () => {
    const captured = []
    const prompts = []
    const noop = () => {}
    const wsA = { id: 'ws-alpha', path: alpha.workspacePath, title: 'alpha', sessionIds: ['manager-sess'] }
    const wsB = { id: 'ws-beta', path: beta.workspacePath, title: 'beta', sessionIds: ['beta-current-sess'] }
    const wsC = { id: 'ws-gamma', path: gamma.workspacePath, title: 'gamma', sessionIds: ['gamma-sess'] }
    const workspaceRegistry = { get: id => ({ 'ws-alpha': wsA, 'ws-beta': wsB, 'ws-gamma': wsC })[id], list: () => [wsA, wsB, wsC] }
    const agents = { get: id => ['beta-current-sess', 'gamma-sess'].includes(id) ? { sessionId: id, inject: noop } : undefined }
    const stubs = {
      tools: { register: definition => captured.push(definition) },
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry,
      sessionController: {
        prompt: async payload => { prompts.push(structuredClone(payload)); return { accepted: true } },
        list: async () => ({ items: ['manager-sess', 'beta-current-sess', 'gamma-sess'].map(sessionId => ({ sessionId })) }),
      },
      sessions: { get: () => undefined },
      agents, permissionPresets: { set: noop }, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
    }
    const ctx = { ...stubs, get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop }, inject: (_d, cb) => cb(ctx) }
    return { ctx, captured, prompts, wsA }
  }

  const { apply } = await import(pluginUrl)
  let lastHost = null
  const start = async () => {
    const host = makeHost()
    lastHost = host
    apply(host.ctx, { stateDir: root, misassignmentExec: fakeExec })
    await resumeManagement(host.captured.find(d => d.name === 'hive_lifecycle'), 'manager-sess', alpha.workspacePath)
    const tool = host.captured.find(d => d.name === 'hive_reassign_misassignment')
    assert.ok(tool, '真实入口必须注册 hive_reassign_misassignment')
    return { ...host, tool }
  }
  const agentsByRole = {
    manager: (text = '') => userTurnAgent('manager-sess', alpha.workspacePath, text),
    betaOwner: () => userTurnAgent('beta-current-sess', beta.workspacePath),
    gammaOwner: () => userTurnAgent('gamma-sess', gamma.workspacePath),
    intruder: () => userTurnAgent('intruder-sess', alpha.workspacePath),
  }
  const readRoot = () => openIntakeStore(path.join(root, 'intakes.json')).getTakeover(refs.root)
  const readyKeys = () => collectReadyQueue(openIntakeStore(path.join(root, 'intakes.json')).listTakeovers()).map(entry => entry.key)
  const rootDir = root
  const cleanup = () => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(staged, { recursive: true, force: true }) }
  return { refs, issues, agentsByRole, createCalls, closeCalls, ghCalls, behaviors, start, readRoot, readyKeys, cleanup, rootDir, policyFile, get host() { return lastHost }, get wsA() { return lastHost?.wsA } }
}

test('203-A 负责人说明错派原因退回原单：理由绑定原单、原仓扣留不重派、其他就绪任务继续、确认门挡住、重启持久且幂等', async () => {
  const w = await setupWorld()
  try {
    const { tool } = await w.start()
    const wrongReason = '错派退回：本单属于 Gamma 仓同步协议改造，派给 Beta 仓属于错派'
    await assert.rejects(tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '   ' }, { agent: w.agentsByRole.betaOwner() }))
    await assert.rejects(tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: wrongReason }, { agent: w.agentsByRole.gammaOwner() }), /负责人|归属|权限|OWNER|FORBIDDEN/i)
    assert.equal(w.readRoot().plan.misassignmentReturns?.length ?? 0, 0, '越权/空理由不得写入退回记录')

    const first = await tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: wrongReason, targetRepoKey: CF }, { agent: w.agentsByRole.betaOwner() })
    await assert.rejects(tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.normal.key, reason: '试图串改原单理由', requestId: first.returns[0].requestId }, { agent: w.agentsByRole.betaOwner() }), /requestId|对应原单|原单/)
    assert.equal(first.returns.length, 1)
    const rec = first.returns[0]
    assert.equal(rec.issueKey, w.refs.wrong.key)
    assert.equal(rec.reason, wrongReason)
    assert.equal(rec.status, 'pending-verification')
    const reportProof = rec.preWriteProofs.find(proof => proof.stage === 'report-persist')
    assert.ok(reportProof && reportProof.role.verified === true && reportProof.role.role === 'repo-owner' && reportProof.plan.matched === true)
    assert.equal(reportProof.policy.original.forbidden, false)

    let plan = w.readRoot().plan
    const wrongItem = plan.items.find(i => i.key === w.refs.wrong.key)
    assert.equal(wrongItem.misassignmentHold.active, true)
    assert.equal(wrongItem.misassignmentHold.reason, wrongReason)
    assert.equal(wrongItem.queue.ready, false)
    assert.notEqual(wrongItem.executableScope, 'ready')
    assert.ok(wrongItem.baseBlockers.some(b => b.includes(wrongReason) && b.includes(rec.requestId)))
    for (const key of [w.refs.normal.key, w.refs.other.key]) {
      const it = plan.items.find(i => i.key === key)
      assert.equal(it.queue.ready, true, '正常任务 ' + key + ' 保持就绪')
      assert.equal(it.executableScope, 'ready')
    }
    assert.ok(!w.readyKeys().includes(w.refs.wrong.key), '原仓错派单不得进入就绪队列')
    assert.ok(w.readyKeys().includes(w.refs.normal.key) && w.readyKeys().includes(w.refs.other.key), '其他就绪任务继续')
    assert.equal(w.createCalls.length, 0, '退回阶段绝不建单')
    assert.equal(w.closeCalls.length, 0, '退回阶段绝不关单')

    const gate = evaluatePlanConfirmation({ plan })
    const gateWrong = gate.items.find(i => i.issueKey === w.refs.wrong.key)
    assert.equal(gateWrong.state, 'returned', '确认门必须将扣留项标为退回')
    assert.ok(String(gateWrong.reason).includes(wrongReason))
    assert.ok(!gate.dispatchableIssueKeys.includes(w.refs.wrong.key))

    const again = await (await w.start()).tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: wrongReason }, { agent: w.agentsByRole.betaOwner() })
    assert.equal(again.returns[0].requestId, rec.requestId)
    plan = w.readRoot().plan
    assert.equal(plan.misassignmentReturns.length, 1, '重启后重复提交不新增重复退回记录')
    assert.equal(plan.items.find(i => i.key === w.refs.wrong.key).baseBlockers.length, wrongItem.baseBlockers.length, '扣留 blocker 不重复叠加')
  } finally { w.cleanup() }
})

test('203-B 同仓交现任负责人：默认 manual 策略仅未禁止不等于允许，需用户回合明确迁移指令；主管可核实、不建单不关单、幂等投递', async () => {
  const w = await setupWorld()
  try {
    const reported = await (await w.start()).tool.execute({ reference: w.refs.wrong.key, action: 'report', issueKey: w.refs.wrong.key, reason: '误派给了已离任的旧负责人会话，应由现任负责人处理' }, { agent: w.agentsByRole.betaOwner() })
    const requestId = reported.returns[0].requestId
    const manager = await w.start()
    await assert.rejects(manager.tool.execute({ reference: w.refs.root.key, action: 'reassign', requestId, resolution: { verified: true, inScope: true, reason: '主管核实' } }, { agent: w.agentsByRole.betaOwner() }))
    assert.equal(w.readRoot().plan.misassignmentReturns[0].status, 'pending-verification', '非主管核实不得生效')

    // 反例：默认 manual 策略未禁止，但没有当前用户回合的迁移/重新分配指令，不能推定允许。
    const noInstruction = await manager.tool.execute({ reference: w.refs.root.key, action: 'reassign', requestId, resolution: { verified: true, inScope: true, targetRepoKey: BF, reason: '核实为负责人会话错配，交 Beta 现任负责人原范围执行' } }, { agent: w.agentsByRole.manager('') })
    assert.equal(noInstruction.returns[0].status, 'awaiting-user')
    assert.equal(noInstruction.returns[0].userDecision.kind, 'migrate-authorization-required')
    assert.equal(noInstruction.returns[0].permissions.migrate.allowed, false)
    assert.match(noInstruction.returns[0].permissions.migrate.reason, /未禁止|manual|明确指令/)
    assert.equal(w.readRoot().plan.items.find(i => i.key === w.refs.wrong.key).misassignmentHold.active, true)
    assert.equal(w.createCalls.length, 0)
    assert.equal(w.closeCalls.length, 0)

    const userText = '请核实错派后把 acme-org/service-beta#201 在本仓内重新分配给现任负责人'
    const done = await manager.tool.execute({ reference: w.refs.root.key, action: 'reassign', requestId, resolution: { verified: true, inScope: true, targetRepoKey: BF, reason: '核实为负责人会话错配，交 Beta 现任负责人原范围执行' } }, { agent: w.agentsByRole.manager(userText) })
    assert.equal(done.returns[0].status, 'reassigned')
    assert.equal(done.returns[0].permissions.migrate.allowed, true)
    assert.equal(w.createCalls.length, 0, '同仓接手无需建新单')
    assert.equal(w.closeCalls.length, 0, '同仓接手无需关闭原单')
    const item = w.readRoot().plan.items.find(i => i.key === w.refs.wrong.key)
    assert.equal(item.misassignmentHold.active, false)
    assert.equal(item.ownerId, 'owner-beta-current')
    assert.ok(manager.prompts.some(p => p.sessionId === 'beta-current-sess' && JSON.stringify(p).includes(w.refs.wrong.key)), '正确负责人实际收到接手通知')
    const promptCount = manager.prompts.length
    const proofs = done.returns[0].preWriteProofs
    assert.ok(proofs.some(p => p.stage === 'migrate-persist' && p.role.verified === true && p.plan.matched === true && p.policy.target.mode === 'manual'))
    assert.ok(proofs.some(p => p.stage === 'final-persist' && p.role.verified === true && p.plan.matched === true && p.policy.target.forbidden === false))

    const repeat = await manager.tool.execute({ reference: w.refs.root.key, action: 'reassign', requestId, resolution: { verified: true, inScope: true, targetRepoKey: B, reason: '核实为负责人会话错配，交 Beta 现任负责人原范围执行' } }, { agent: w.agentsByRole.manager(userText) })
    assert.equal(repeat.returns[0].status, 'reassigned')
    assert.equal(manager.prompts.length, promptCount, '重复核实不重复投递接手')
    assert.equal(w.createCalls.length, 0)
  } finally { w.cleanup() }
})

test('203-C 跨仓迁移建单与关闭各自核权：有建单权无关闭权时真实目标仓适配器建单、原单不关且原仓不重复执行，重启与重试不重复建单', async () => {
  const w = await setupWorld()
  try {
    const host = await w.start()
    const reported = await host.tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '该需求属于 Gamma 同步协议，Beta 无对应模块', targetRepoKey: CF }, { agent: w.agentsByRole.betaOwner() })
    const requestId = reported.returns[0].requestId

    const userText = '请核实错派后将错派单迁移至 github.com/acme-org/service-gamma，并在 github.com/acme-org/service-gamma 创建正式工单承接原任务，原单保持扣留不要关闭 github.com/acme-org/service-beta#201'
    const done = await host.tool.execute({
      reference: w.refs.root.key, action: 'reassign', requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '主管核实确属 Gamma 范围，在原需求范围内迁往 Gamma' },
      createIssue: true, closeOriginal: true,
    }, { agent: w.agentsByRole.manager(userText) })

    const rec = done.returns[0]
    assert.equal(rec.status, 'reassigned')
    assert.equal(rec.permissions.migrate.allowed, true)
    assert.equal(rec.permissions.create.allowed, true)
    assert.equal(rec.permissions.close.allowed, false, '关闭权限必须独立核权，不得借用迁移/建单授权')
    assert.equal(w.createCalls.length, 1)
    assert.equal(w.createCalls[0].repoFull, CF, '真实建单适配器必须把工单建在目标仓')
    const createGhCall = w.ghCalls.find(call => call.cmd === 'gh' && call.args[0] === 'issue' && call.args[1] === 'create')
    assert.ok(createGhCall && createGhCall.args[createGhCall.args.indexOf('--repo') + 1] === CF)
    assert.equal(w.closeCalls.length, 0, '无关闭授权时绝不调用关单')
    assert.equal(w.issues.get(w.refs.wrong.key).state, 'OPEN', '原 GitHub 单保持未关闭')

    const plan = w.readRoot().plan
    const oldItem = plan.items.find(i => i.key === w.refs.wrong.key)
    assert.equal(oldItem.misassignmentHold.active, true, '原仓错派项保持扣留防止重复执行')
    assert.equal(oldItem.queue.ready, false)
    assert.notEqual(oldItem.executableScope, 'ready')
    assert.ok(!w.readyKeys().includes(w.refs.wrong.key), '原仓错派单不在就绪队列')

    const newKey = rec.targetIssueKey
    assert.ok(newKey && newKey !== w.refs.wrong.key && newKey.startsWith(CF + '#'))
    const newItem = plan.items.find(i => i.key === newKey)
    assert.ok(newItem, '新承接工单进入计划项')
    assert.equal(newItem.repoKey, CF)
    assert.equal(newItem.ownerId, 'owner-gamma')
    assert.equal(newItem.queue.ready, true, '正确仓承接项正常就绪')
    assert.ok(w.readyKeys().includes(newKey), '正确仓承接项进入就绪队列')
    assert.ok(host.prompts.some(p => p.sessionId === 'gamma-sess' && JSON.stringify(p).includes(newKey)), '目标仓现任负责人实际收到接手通知')
    assert.equal(w.readyKeys().includes(w.refs.normal.key) && w.readyKeys().includes(w.refs.other.key), true, '其他正常任务继续就绪')

    await (await w.start()).tool.execute({
      reference: w.refs.root.key, action: 'reassign', requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '主管核实确属 Gamma 范围，在原需求范围内迁往 Gamma' },
      createIssue: true, closeOriginal: true,
    }, { agent: w.agentsByRole.manager(userText) })
    assert.equal(w.createCalls.length, 1, '重启重试绝不重复建单')
    assert.equal(w.closeCalls.length, 0)
  } finally { w.cleanup() }
})

test('203-D 策略禁止迁移时迁移硬拒绝且不建单不关单；超权/无法判断/业务取舍/缺可信范围依据交用户且不修改范围', async () => {
  const w = await setupWorld({ policyForbiddenRepo: CF })
  try {
    const host = await w.start()
    const r1 = await host.tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '派错仓', targetRepoKey: C }, { agent: w.agentsByRole.betaOwner() })
    const forbidden = await host.tool.execute({
      reference: w.refs.root.key, action: 'reassign', requestId: r1.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '尝试迁往被策略禁止的仓' },
      createIssue: true, closeOriginal: true,
    }, { agent: w.agentsByRole.manager('请将错派单迁移至 github.com/acme-org/service-gamma，并在 github.com/acme-org/service-gamma 创建工单，并关闭 github.com/acme-org/service-beta#201') })
    assert.equal(forbidden.returns[0].status, 'denied-permission')
    assert.equal(forbidden.returns[0].permissions.migrate.allowed, false)
    assert.equal(forbidden.returns[0].permissions.migrate.code, 'MISASSIGNMENT_MIGRATE_FORBIDDEN')
    assert.equal(w.createCalls.length, 0, '目标仓被禁止时迁移不建单')
    assert.equal(w.closeCalls.length, 0, '目标仓被禁止时不连带关原单')
    assert.equal(w.issues.get(w.refs.wrong.key).state, 'OPEN')
  } finally { w.cleanup() }

  const w2 = await setupWorld({ policyModeFull: true })
  try {
    const host = await w2.start()
    const r = await host.tool.execute({ reference: w2.refs.root.key, action: 'report', issueKey: w2.refs.wrong.key, reason: '派错仓，疑似涉及跨仓业务取舍', targetRepoKey: C }, { agent: w2.agentsByRole.betaOwner() })
    const beforeItems = w2.readRoot().plan.items.map(i => i.key).sort()
    const cases = [
      { verified: true, inScope: false, reason: '需要新增未立项的支付子系统范围' },
      { verified: true, uncertain: true, reason: '代码耦合边界不清，无法判断是否属于原范围' },
      { verified: true, businessTradeoff: true, reason: '两种协议方案取舍影响对外承诺，需用户拍板' },
      { verified: true, targetRepoKey: 'acme-org/unbound-repo', reason: '目标仓未在空间绑定' },
    ]
    for (const resolution of cases) {
      const out = await host.tool.execute({
        reference: w2.refs.root.key, action: 'reassign', requestId: r.returns[0].requestId,
        resolution, createIssue: true, closeOriginal: true,
      }, { agent: w2.agentsByRole.manager('请将错派单迁移至 github.com/acme-org/service-gamma，并在 github.com/acme-org/service-gamma 创建工单，并关闭 github.com/acme-org/service-beta#201') })
      assert.equal(out.returns[0].status, 'awaiting-user', JSON.stringify(resolution))
      assert.ok(out.userDecisions.some(d => d.requestId === r.returns[0].requestId))
    }
    assert.equal(w2.createCalls.length, 0)
    assert.equal(w2.closeCalls.length, 0)
    assert.deepEqual(w2.readRoot().plan.items.map(i => i.key).sort(), beforeItems, '交用户场景绝不擅自增删或改范围项')
    assert.equal(w2.readRoot().plan.items.find(i => i.key === w2.refs.wrong.key).misassignmentHold.active, true)
    assert.ok(w2.readyKeys().includes(w2.refs.normal.key))
  } finally { w2.cleanup() }

  // 迁移必须有两可信范围依据：原单不属于原计划授权范围（外部追加未授权）时，即使策略 full 也交用户，不迁移。
  const w3 = await setupWorld({ policyModeFull: true, wrongAuthorization: { inUserInstruction: false, registeredIntake: false, registeredStart: false, authorized: false, source: 'external-append' } })
  try {
    const host = await w3.start()
    const r = await host.tool.execute({ reference: w3.refs.root.key, action: 'report', issueKey: w3.refs.wrong.key, reason: '疑似错派但原单授权来源不明', targetRepoKey: C }, { agent: w3.agentsByRole.betaOwner() })
    const beforeItems = w3.readRoot().plan.items.map(i => i.key).sort()
    const out = await host.tool.execute({
      reference: w3.refs.root.key, action: 'reassign', requestId: r.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '尝试迁往 Gamma' }, createIssue: true, closeOriginal: true,
    }, { agent: w3.agentsByRole.manager('请将错派单迁移至 github.com/acme-org/service-gamma，并在 github.com/acme-org/service-gamma 创建工单，并关闭 github.com/acme-org/service-beta#201') })
    assert.equal(out.returns[0].status, 'awaiting-user')
    assert.equal(out.returns[0].userDecision.kind, 'migrate-scope-basis-untrusted')
    assert.equal(out.returns[0].permissions.migrate.allowed, false)
    assert.equal(out.returns[0].permissions.migrate.code, 'MISASSIGNMENT_MIGRATE_SCOPE_UNTRUSTED')
    assert.match(out.returns[0].permissions.migrate.reason, /可信范围依据/)
    assert.equal(w3.createCalls.length, 0)
    assert.equal(w3.closeCalls.length, 0)
    assert.deepEqual(w3.readRoot().plan.items.map(i => i.key).sort(), beforeItems, '缺可信范围依据不得增删或修改范围项')
  } finally { w3.cleanup() }
})


test('203-E 主管核实非错派时撤销退回扣留并恢复原单，已 active 执行不重复派发', async () => {
  const w = await setupWorld()
  try {
    const host = await w.start()
    const r = await host.tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '负责人误以为越界，申请退回' }, { agent: w.agentsByRole.betaOwner() })
    assert.equal(w.readRoot().plan.items.find(i => i.key === w.refs.wrong.key).queue.ready, false)
    const out = await host.tool.execute({
      reference: w.refs.root.key, action: 'reassign', requestId: r.returns[0].requestId,
      resolution: { verified: false, reason: '主管对照原单验收标准核实仍属 Beta 本仓职责，退回理由不成立' },
    }, { agent: w.agentsByRole.manager() })
    assert.equal(out.returns[0].status, 'not-misassigned')
    const item = w.readRoot().plan.items.find(i => i.key === w.refs.wrong.key)
    assert.equal(item.misassignmentHold.active, false)
    assert.equal(item.queue.ready, true, '撤销退回后原单恢复就绪')
    assert.ok(w.readyKeys().includes(w.refs.wrong.key))
    assert.equal(w.createCalls.length, 0)
    assert.equal(w.closeCalls.length, 0)
    assert.ok(out.returns[0].preWriteProofs.some(p => p.stage === 'not-misassigned-persist' && p.role.verified === true && p.plan.matched === true))
  } finally { w.cleanup() }
})

test('203-F 已确认单报退回后确认门仍拦截扣留项，且原仓已有 active 执行时登记防重不重复派单', async () => {
  const w = await setupWorld()
  try {
    const execStore = openExecutionStore(path.join(w.rootDir, 'executions.json'))
    const space = { id: 'space-203', name: '错派核实空间' }
    execStore.acquireSeat({ space, intake: { repoKey: BF, number: 201, role: 'child' }, slot: { status: 'granted', slotId: 'slot-active-201', issueKey: w.refs.wrong.key, spaceId: space.id } })
    const rawExec = JSON.parse(fs.readFileSync(path.join(w.rootDir, 'executions.json'), 'utf8'))
    rawExec.executions.find(e => e.issueKey === w.refs.wrong.key).status = 'active'
    fs.writeFileSync(path.join(w.rootDir, 'executions.json'), JSON.stringify(rawExec))
    // Startup reconciliation also reads the active issue outside the misassignment adapter.
    const originalPath = process.env.PATH
    fs.writeFileSync(path.join(w.rootDir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    process.env.PATH = w.rootDir + path.delimiter + originalPath
    const host = await w.start().finally(() => { process.env.PATH = originalPath })
    const reason = '跨仓错派，原仓虽已开始错误尝试但不得重复派单'
    const reported = await host.tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason }, { agent: w.agentsByRole.betaOwner() })
    assert.ok(reported.returns[0].duplicateExecutionAvoided.includes(w.refs.wrong.key))
    assert.equal(reported.returns[0].issueKey, w.refs.wrong.key)

    const plan = w.readRoot().plan
    plan.authorization = { mode: 'manual' }
    plan.dispatch = { started: true }
    const acceptance = {
      repos: [{
        repoKey: BF, status: 'accepted',
        items: [
          { issueKey: w.refs.wrong.key, accepted: true, result: 'accepted' },
          { issueKey: w.refs.normal.key, accepted: true, result: 'accepted' },
        ],
      }],
    }
    const gate = evaluatePlanConfirmation({ plan, acceptance })
    const held = gate.items.find(i => i.issueKey === w.refs.wrong.key)
    assert.equal(held.state, 'returned', '即使先前回执 accepted，错派扣留期间也不得视为 confirmed')
    assert.ok(held.reason.includes(reason))
    assert.ok(!gate.dispatchableIssueKeys.includes(w.refs.wrong.key))
    assert.ok(!w.readyKeys().includes(w.refs.wrong.key))
  } finally { w.cleanup() }
})

test('203-G 建单与关单双授权均满足时真实适配器各执行一次并 readIssue 复核关单，重启重试不再建不关；既有目标单可免建单复用', async () => {
  const w = await setupWorld()
  try {
    const reported = await (await w.start()).tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '确实属于 Gamma 范围', targetRepoKey: CF }, { agent: w.agentsByRole.betaOwner() })
    const requestId = reported.returns[0].requestId
    const userText = '请核实后将错派单迁移至 github.com/acme-org/service-gamma，并在 github.com/acme-org/service-gamma 创建工单承接，并关闭 github.com/acme-org/service-beta#201'
    const args = {
      reference: w.refs.root.key, action: 'reassign', requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: CF, reason: '核实迁往 Gamma 并清理错派单' },
      createIssue: true, closeOriginal: true,
    }
    const done = await (await w.start()).tool.execute(args, { agent: w.agentsByRole.manager(userText) })
    assert.equal(done.returns[0].status, 'reassigned')
    assert.equal(done.returns[0].permissions.create.allowed, true)
    assert.equal(done.returns[0].permissions.close.allowed, true)
    assert.equal(w.createCalls.length, 1)
    assert.deepEqual(w.closeCalls, [w.refs.wrong.key])
    assert.equal(w.issues.get(w.refs.wrong.key).state, 'CLOSED')
    const closeGhCall = w.ghCalls.find(call => call.cmd === 'gh' && call.args[0] === 'issue' && call.args[1] === 'close')
    assert.ok(closeGhCall && closeGhCall.args[closeGhCall.args.indexOf('--repo') + 1] === BF, '关单必须作用于原仓')
    const oldItem = w.readRoot().plan.items.find(i => i.key === w.refs.wrong.key)
    assert.equal(oldItem.state, 'CLOSED')
    assert.equal(oldItem.misassignmentHold.active, true, '原仓原项仍保留防重扣留记录')
    assert.ok(!w.readyKeys().includes(w.refs.wrong.key))
    assert.ok(done.returns[0].preWriteProofs.some(p => p.stage === 'before-close' && p.policy.close.allowed === true && p.policy.original.forbidden === false && p.role.verified === true && p.plan.matched === true))
    assert.ok(done.returns[0].preWriteProofs.some(p => p.stage === 'final-persist'))

    await (await w.start()).tool.execute(args, { agent: w.agentsByRole.manager(userText) })
    assert.equal(w.createCalls.length, 1, '重启后同 requestId 不重复建单')
    assert.equal(w.closeCalls.length, 1, '重启后同 requestId 不重复关单')
  } finally { w.cleanup() }

  const w2 = await setupWorld()
  try {
    const existingRef = parseIssueReference(C + '#309')
    w2.issues.set(existingRef.key, issueFor(existingRef, { title: 'Gamma 既有正确承接单' }))
    const reported = await (await w2.start()).tool.execute({ reference: w2.refs.root.key, action: 'report', issueKey: w2.refs.wrong.key, reason: '错派 Beta，Gamma 已有承接单' }, { agent: w2.agentsByRole.betaOwner() })
    const out = await (await w2.start()).tool.execute({
      reference: w2.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: CF, existingTargetKey: existingRef.key, reason: '直接复用 Gamma 既有正确单承接' },
      createIssue: true,
    }, { agent: w2.agentsByRole.manager('请将错派单迁移至 github.com/acme-org/service-gamma，复用既有工单') })
    assert.equal(out.returns[0].status, 'reassigned', '复用既有目标单无需新建 GitHub 工单')
    assert.equal(w2.createCalls.length, 0)
    assert.equal(out.returns[0].targetIssueKey, existingRef.key)
    const childRecord = openIntakeStore(path.join(w2.rootDir, 'intakes.json')).getTakeover(existingRef)
    assert.ok(childRecord && childRecord.parentKey === w2.refs.root.key, '承接项已建立接管子记录供就绪队列读取')
    assert.equal(childRecord.issueState, 'OPEN')
    assert.ok(w2.readyKeys().includes(existingRef.key))
  } finally { w2.cleanup() }
})

test('203-H 严格授权解析反例：精确动作+仓库+完整引用，后缀/同号异仓/否定/转述/条件/裸编号/已完成均不授权', () => {
  const create = (text, repoKey = CF) => evaluateCreatePermission({ text, targetRepo: null, targetRepoKey: repoKey, policyForbidden: false })
  assert.equal(create('请在 github.com/acme-org/service-gamma 创建正式工单').allowed, true)
  assert.equal(create('请在 acme-org/service-gamma 创建工单').allowed, true)
  assert.equal(create('请在 https://github.com/acme-org/service-gamma 创建工单').allowed, true)
  for (const bad of [
    '请在 acme-org/service-gamma.dev 创建工单',
    '如果通过检查，请在 acme-org/service-gamma 创建工单',
    '负责人说，请在 acme-org/service-gamma 创建工单',
    '请在 acme-org/service-gamma 创建分支',
    '请在 service-gamma 创建工单',
    '请在 other/service-gamma 创建工单',
    '请在 acme-org/service-gamma-extra 创建工单',
    '请在 other/acme-org/service-gamma 创建工单',
    '请不要在 github.com/acme-org/service-gamma 创建工单',
    '禁止在 github.com/acme-org/service-gamma 创建工单',
    '暂缓在 github.com/acme-org/service-gamma 创建工单',
    '主管说请在 github.com/acme-org/service-gamma 创建工单',
    '他说在 github.com/acme-org/service-gamma 创建工单',
    '“请在 github.com/acme-org/service-gamma 创建工单”',
    '是否在 github.com/acme-org/service-gamma 创建工单？',
    '如果在 github.com/acme-org/service-gamma 创建工单',
    '考虑在 github.com/acme-org/service-gamma 创建工单',
    '已经在 github.com/acme-org/service-gamma 创建工单',
    '请在 github.com/acme-org/service-gamma 创建过工单',
    '请在 other/repo#201 创建工单',
  ]) assert.equal(create(bad).allowed, false, '建单反例不应授权：' + bad)

  const close101 = (text) => evaluateClosePermission({ text, itemKey: 'github.com/acme-org/service-beta#101', number: 101, itemRepoKey: BF, policyForbidden: false })
  assert.equal(close101('请关闭 github.com/acme-org/service-beta#101').allowed, true)
  assert.equal(close101('关闭 acme-org/service-beta#101').allowed, true)
  assert.equal(close101('关闭 https://github.com/acme-org/service-beta/issues/101').allowed, true)
  for (const bad of [
    '关闭 acme-org/service-beta#101abc',
    '请别关闭 acme-org/service-beta#101',
    '如果审核通过，关闭 acme-org/service-beta#101',
    '关闭 acme-org/service-beta#101 的通知',
    '关闭 other/repo#101',
    '关闭 github.com/other/repo#101',
    '关闭 other/acme-org/service-beta#101',
    '关闭 other-org/service-beta#101',
    '关闭 acme-org/service-beta-extra#101',
    '关闭 acme-org/service-beta#1010',
    '关闭 beta#101',
    '关闭 #101',
    '关闭 101',
    '不要关闭 github.com/acme-org/service-beta#101',
    '原单保持未关闭 github.com/acme-org/service-beta#101',
    '禁止关闭 github.com/acme-org/service-beta#101',
    '主管说关闭 github.com/acme-org/service-beta#101',
    '他说关闭 github.com/acme-org/service-beta#101',
    '“关闭 github.com/acme-org/service-beta#101”',
    '如果关闭 github.com/acme-org/service-beta#101',
    '是否关闭 github.com/acme-org/service-beta#101？',
    '已关闭 github.com/acme-org/service-beta#101',
    '关闭 other/repo#101 和 github.com/acme-org/service-beta#101',
  ]) assert.equal(close101(bad).allowed, false, '关单反例不应授权：' + bad)

  const migration = (text, opts = {}) => evaluateMigrationPermission({ text, targetRepo: null, targetRepoKey: CF, policyForbidden: false, policyMode: opts.mode ?? 'manual', policyAutoAllowed: opts.auto ?? false })
  assert.equal(migration('', { mode: 'manual' }).allowed, false, '未禁止不等于允许：manual 无指令必须拒绝')
  assert.equal(migration('', { mode: 'allowlist' }).allowed, false)
  assert.equal(migration('', { mode: 'manual', auto: true }).allowed, true)
  assert.equal(evaluateMigrationPermission({ text: '请将错派单迁移至 github.com/acme-org/service-gamma', targetRepo: null, targetRepoKey: CF, policyForbidden: true, policyMode: 'full', policyAutoAllowed: true }).allowed, false, '禁止优先')
  assert.equal(migration('请将错派单迁移至 github.com/acme-org/service-gamma').allowed, true)
  for (const bad of [
    '从 acme-org/service-gamma 迁移至 other/repo',
    '请将错派单迁移至 acme-org/service-gamma.dev',
    '请将错派单迁移至 service-gamma',
    '请将错派单迁移至 other/service-gamma',
    '请不要将错派单迁移至 github.com/acme-org/service-gamma',
    '主管说将错派单迁移至 github.com/acme-org/service-gamma',
    '如果将错派单迁移至 github.com/acme-org/service-gamma',
    '讨论将错派单迁移至 github.com/acme-org/service-gamma',
  ]) assert.equal(migration(bad).allowed, false, '迁移反例不应授权：' + bad)
})


test('203-I 工具级反例：关闭同号异仓不放行原单、目标仓后缀不授权建单、关闭权限检查原仓策略而非目标仓', async () => {
  const w = await setupWorld({ policyModeFull: true })
  try {
    const host = await w.start()
    const reported = await host.tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '错派至 Beta，应迁往 Gamma', targetRepoKey: CF }, { agent: w.agentsByRole.betaOwner() })
    const userText = '请关闭 other/repo#201，并在 github.com/acme-org/service-gamma 创建工单，将错派单迁移至 github.com/acme-org/service-gamma'
    const out = await host.tool.execute({
      reference: w.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma，保留原单' },
      createIssue: true, closeOriginal: true,
    }, { agent: w.agentsByRole.manager(userText) })
    const rec = out.returns[0]
    assert.equal(rec.status, 'reassigned')
    assert.equal(rec.permissions.migrate.allowed, true)
    assert.equal(rec.permissions.create.allowed, true)
    assert.equal(rec.permissions.close.allowed, false, '关闭 other/repo#201 不得放行同号的 Beta 原单')
    assert.equal(rec.permissions.close.code, 'MISASSIGNMENT_CLOSE_AUTHORIZATION_REQUIRED')
    assert.equal(w.createCalls.length, 1)
    assert.equal(w.createCalls[0].repoFull, CF)
    assert.equal(w.closeCalls.length, 0)
    assert.equal(w.issues.get(w.refs.wrong.key).state, 'OPEN')
  } finally { w.cleanup() }

  const w2 = await setupWorld({ policyModeFull: true })
  try {
    const host = await w2.start()
    const reported = await host.tool.execute({ reference: w2.refs.root.key, action: 'report', issueKey: w2.refs.wrong.key, reason: '错派 Beta', targetRepoKey: CF }, { agent: w2.agentsByRole.betaOwner() })
    const beforeItems = w2.readRoot().plan.items.map(i => i.key).sort()
    const userText = '请将错派单迁移至 github.com/acme-org/service-gamma，并在 other/service-gamma 创建工单'
    const out = await host.tool.execute({
      reference: w2.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma' },
      createIssue: true, closeOriginal: false,
    }, { agent: w2.agentsByRole.manager(userText) })
    assert.equal(out.returns[0].status, 'partial-permission')
    assert.equal(out.returns[0].permissions.migrate.allowed, true)
    assert.equal(out.returns[0].permissions.create.allowed, false, '目标仓后缀 other/service-gamma 不能授权在 acme-org/service-gamma 建单')
    assert.equal(out.returns[0].permissions.create.code, 'MISASSIGNMENT_CREATE_AUTHORIZATION_REQUIRED')
    assert.equal(w2.createCalls.length, 0)
    assert.deepEqual(w2.readRoot().plan.items.map(i => i.key).sort(), beforeItems)
    assert.equal(w2.readRoot().plan.items.find(i => i.key === w2.refs.wrong.key).misassignmentHold.active, true)
  } finally { w2.cleanup() }

  const w3 = await setupWorld({ policyModeFull: true })
  try {
    const host = await w3.start()
    const reported = await host.tool.execute({ reference: w3.refs.root.key, action: 'report', issueKey: w3.refs.wrong.key, reason: '错派 Beta，迁往 Gamma', targetRepoKey: CF }, { agent: w3.agentsByRole.betaOwner() })
    openStartAuthorizationStore({ filePath: w3.policyFile }).setForbidden({ scope: 'repo', id: BF }, true)
    const userText = '请将错派单迁移至 github.com/acme-org/service-gamma，并在 github.com/acme-org/service-gamma 创建工单，并关闭 github.com/acme-org/service-beta#201'
    const out = await host.tool.execute({
      reference: w3.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma' },
      createIssue: true, closeOriginal: true,
    }, { agent: w3.agentsByRole.manager(userText) })
    const rec = out.returns[0]
    assert.equal(rec.status, 'reassigned')
    assert.equal(rec.permissions.migrate.allowed, true)
    assert.equal(rec.permissions.create.allowed, true)
    assert.equal(rec.permissions.close.allowed, false, '原仓 Beta 禁止关闭时不得因目标仓 Gamma 允许而放行')
    assert.equal(rec.permissions.close.code, 'MISASSIGNMENT_CLOSE_FORBIDDEN')
    assert.equal(w3.createCalls.length, 1)
    assert.equal(w3.closeCalls.length, 0)
    assert.equal(w3.issues.get(w3.refs.wrong.key).state, 'OPEN')
    assert.equal(rec.operations.find(op => op.operation === 'close').status, 'denied')
  } finally { w3.cleanup() }
})

test('203-J 写前重新核实当前角色、计划和策略：中途撤回角色/并发改计划/策略变更时外部写零调用', async () => {
  // 建单前撤回主管角色。
  const w = await setupWorld({ policyModeFull: true })
  try {
    const host = await w.start()
    const reported = await host.tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '错派至 Beta', targetRepoKey: CF }, { agent: w.agentsByRole.betaOwner() })
    let armed = true
    w.behaviors.onView = async ({ key }) => {
      if (armed && key === w.refs.wrong.key) { armed = false; w.wsA.sessionIds.length = 0 }
    }
    await assert.rejects(host.tool.execute({
      reference: w.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma' }, createIssue: true,
    }, { agent: w.agentsByRole.manager('请在 github.com/acme-org/service-gamma 创建工单承接') }), /SPACE_ACCESS|FORBIDDEN|MAIN_SESSION|权限|会话/)
    assert.equal(w.createCalls.length, 0, '角色撤回后写前复核失败，绝不调用外部建单')
    assert.equal(w.closeCalls.length, 0)
    assert.equal(w.readRoot().plan.misassignmentReturns[0].status, 'pending-verification', '写前复核失败不写入意图')
    assert.ok(!w.readRoot().plan.items.some(i => i.repoKey === CF && i.key.startsWith(CF + '#3')))
  } finally { w.cleanup() }

  // 建单前计划被并发修改。
  const w2 = await setupWorld({ policyModeFull: true })
  try {
    const host = await w2.start()
    const reported = await host.tool.execute({ reference: w2.refs.root.key, action: 'report', issueKey: w2.refs.wrong.key, reason: '错派至 Beta', targetRepoKey: CF }, { agent: w2.agentsByRole.betaOwner() })
    let armed = true
    w2.behaviors.onView = async ({ key }) => {
      if (armed && key === w2.refs.wrong.key) {
        armed = false
        await host.tool.execute({ reference: w2.refs.root.key, action: 'report', issueKey: w2.refs.normal.key, reason: '并发退回正常单' }, { agent: w2.agentsByRole.betaOwner() })
      }
    }
    await assert.rejects(host.tool.execute({
      reference: w2.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma' }, createIssue: true,
    }, { agent: w2.agentsByRole.manager('请在 github.com/acme-org/service-gamma 创建工单承接') }), /MISASSIGNMENT_PLAN_CONFLICT|计划已变化/)
    assert.equal(w2.createCalls.length, 0, '计划并发变更后写前复核失败，绝不调用外部建单')
    assert.equal(w2.closeCalls.length, 0)
    const plan = w2.readRoot().plan
    assert.equal(plan.misassignmentReturns.length, 2, '并发报告被保留')
    assert.ok(plan.misassignmentReturns.some(r => r.issueKey === w2.refs.normal.key), '并发修改未被覆盖')
    assert.equal(plan.items.find(i => i.key === w2.refs.normal.key).misassignmentHold.active, true)
    assert.equal(plan.items.find(i => i.key === w2.refs.wrong.key).misassignmentHold.active, true)
  } finally { w2.cleanup() }

  // 建单前策略追加禁止。
  const w3 = await setupWorld()
  try {
    const host = await w3.start()
    const reported = await host.tool.execute({ reference: w3.refs.root.key, action: 'report', issueKey: w3.refs.wrong.key, reason: '错派至 Beta', targetRepoKey: CF }, { agent: w3.agentsByRole.betaOwner() })
    let armed = true
    w3.behaviors.onView = async ({ key }) => {
      if (armed && key === w3.refs.wrong.key) {
        armed = false
        openStartAuthorizationStore({ filePath: w3.policyFile }).setForbidden({ scope: 'repo', id: CF }, true)
      }
    }
    await assert.rejects(host.tool.execute({
      reference: w3.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma' }, createIssue: true,
    }, { agent: w3.agentsByRole.manager('请将错派单迁移至 github.com/acme-org/service-gamma，并在 github.com/acme-org/service-gamma 创建工单承接') }), /MISASSIGNMENT_MIGRATE_FORBIDDEN|写前复核/)
    assert.equal(w3.createCalls.length, 0, '策略追加禁止后写前复核失败，绝不调用外部建单')
    assert.equal(w3.closeCalls.length, 0)
    assert.equal(w3.readRoot().plan.misassignmentReturns[0].status, 'pending-verification')
  } finally { w3.cleanup() }

  // 关单前策略追加原仓禁止：已完成的迁移保留，但关单零调用并标 denied。
  const w4 = await setupWorld({ policyModeFull: true })
  try {
    const existingRef = parseIssueReference(C + '#309')
    w4.issues.set(existingRef.key, issueFor(existingRef, { title: 'Gamma 既有承接单' }))
    const host = await w4.start()
    const reported = await host.tool.execute({ reference: w4.refs.root.key, action: 'report', issueKey: w4.refs.wrong.key, reason: '错派 Beta，Gamma 已有承接单', targetRepoKey: CF }, { agent: w4.agentsByRole.betaOwner() })
    let armed = true
    w4.behaviors.onView = async ({ key }) => {
      if (armed && key === w4.refs.wrong.key) {
        armed = false
        openStartAuthorizationStore({ filePath: w4.policyFile }).setForbidden({ scope: 'repo', id: BF }, true)
      }
    }
    const out = await host.tool.execute({
      reference: w4.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, existingTargetKey: existingRef.key, reason: '复用 Gamma 承接单并关闭原单' },
      closeOriginal: true,
    }, { agent: w4.agentsByRole.manager('并关闭 github.com/acme-org/service-beta#201') })
    const rec = out.returns[0]
    assert.equal(rec.status, 'reassigned')
    assert.equal(w4.closeCalls.length, 0, '关单前策略复核发现原仓禁止，零外部关闭调用')
    assert.equal(w4.issues.get(w4.refs.wrong.key).state, 'OPEN')
    assert.equal(rec.operations.find(op => op.operation === 'close').status, 'denied')
    assert.equal(rec.operations.find(op => op.operation === 'close').code, 'MISASSIGNMENT_CLOSE_FORBIDDEN')
    const closeProof = rec.preWriteProofs.find(p => p.stage === 'before-close')
    assert.ok(closeProof && closeProof.policy.original.forbidden === true && closeProof.role.verified === true && closeProof.plan.matched === true)
  } finally { w4.cleanup() }

  // 关单前撤回主管角色。
  const w5 = await setupWorld({ policyModeFull: true })
  try {
    const existingRef = parseIssueReference(C + '#309')
    w5.issues.set(existingRef.key, issueFor(existingRef, { title: 'Gamma 既有承接单' }))
    const host = await w5.start()
    const reported = await host.tool.execute({ reference: w5.refs.root.key, action: 'report', issueKey: w5.refs.wrong.key, reason: '错派 Beta', targetRepoKey: CF }, { agent: w5.agentsByRole.betaOwner() })
    let armed = true
    w5.behaviors.onView = async ({ key }) => {
      if (armed && key === w5.refs.wrong.key) { armed = false; w5.wsA.sessionIds.length = 0 }
    }
    await assert.rejects(host.tool.execute({
      reference: w5.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, existingTargetKey: existingRef.key, reason: '复用 Gamma 承接单并关闭原单' },
      closeOriginal: true,
    }, { agent: w5.agentsByRole.manager('并关闭 github.com/acme-org/service-beta#201') }), /SPACE_ACCESS|FORBIDDEN|MAIN_SESSION|权限|会话/)
    assert.equal(w5.closeCalls.length, 0, '角色撤回后关单前写前复核失败，零外部关闭调用')
    assert.equal(w5.issues.get(w5.refs.wrong.key).state, 'OPEN')
  } finally { w5.cleanup() }

  // 关单前并发改动计划。
  const w6 = await setupWorld({ policyModeFull: true })
  try {
    const existingRef = parseIssueReference(C + '#309')
    w6.issues.set(existingRef.key, issueFor(existingRef, { title: 'Gamma 既有承接单' }))
    const host = await w6.start()
    const reported = await host.tool.execute({ reference: w6.refs.root.key, action: 'report', issueKey: w6.refs.wrong.key, reason: '错派 Beta', targetRepoKey: CF }, { agent: w6.agentsByRole.betaOwner() })
    let armed = true
    w6.behaviors.onView = async ({ key }) => {
      if (armed && key === w6.refs.wrong.key) {
        armed = false
        await host.tool.execute({ reference: w6.refs.root.key, action: 'report', issueKey: w6.refs.normal.key, reason: '关闭前并发退回正常单' }, { agent: w6.agentsByRole.betaOwner() })
      }
    }
    await assert.rejects(host.tool.execute({
      reference: w6.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, existingTargetKey: existingRef.key, reason: '复用 Gamma 承接单并关闭原单' },
      closeOriginal: true,
    }, { agent: w6.agentsByRole.manager('并关闭 github.com/acme-org/service-beta#201') }), /MISASSIGNMENT_PLAN_CONFLICT|计划已变化/)
    assert.equal(w6.closeCalls.length, 0, '计划并发变更后关单前写前复核失败，零外部关闭调用')
    assert.equal(w6.issues.get(w6.refs.wrong.key).state, 'OPEN')
    assert.ok(w6.readRoot().plan.misassignmentReturns.some(r => r.issueKey === w6.refs.normal.key), '并发修改未被覆盖')
  } finally { w6.cleanup() }
})

test('203-K 外部建单/关单回执不明不重复写：超时/无效输出/关单失败不重试外部写，关单已生效时仅只读回读对账', async () => {
  // 建单超时（目标仓实际已创建）：回执不明，重试不重复建单。
  const w = await setupWorld({ policyModeFull: true })
  try {
    w.behaviors.failCreateAfter = true
    const host = await w.start()
    const reported = await host.tool.execute({ reference: w.refs.root.key, action: 'report', issueKey: w.refs.wrong.key, reason: '错派 Beta', targetRepoKey: CF }, { agent: w.agentsByRole.betaOwner() })
    const userText = '请在 github.com/acme-org/service-gamma 创建工单承接'
    const args = {
      reference: w.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma' }, createIssue: true, closeOriginal: false,
    }
    const first = await host.tool.execute(args, { agent: w.agentsByRole.manager(userText) })
    assert.equal(first.returns[0].status, 'awaiting-user')
    assert.equal(first.returns[0].userDecision.kind, 'create-receipt-unknown')
    assert.equal(first.returns[0].externalWrites.create.status, 'receipt-unknown')
    assert.equal(w.createCalls.length, 1)
    assert.equal(w.closeCalls.length, 0)
    assert.equal(w.readyKeys().some(k => k.startsWith(CF + '#3')), false, '回执不明承接单不进入就绪队列')
    assert.equal(w.readRoot().plan.items.find(i => i.key === w.refs.wrong.key).misassignmentHold.active, true)

    w.behaviors.failCreateAfter = false
    const second = await host.tool.execute(args, { agent: w.agentsByRole.manager(userText) })
    assert.equal(second.returns[0].status, 'awaiting-user')
    assert.equal(second.returns[0].userDecision.kind, 'create-receipt-unknown')
    assert.equal(w.createCalls.length, 1, '回执不明后重试绝不重复调用外部建单')
    assert.equal(w.issues.size, 5, '目标仓仅存在一张新单，无重复工单')
  } finally { w.cleanup() }

  // 建单返回无效引用（gh 已执行）：同样不重复写。
  const w2 = await setupWorld({ policyModeFull: true })
  try {
    w2.behaviors.createInvalidOutput = true
    const host = await w2.start()
    const reported = await host.tool.execute({ reference: w2.refs.root.key, action: 'report', issueKey: w2.refs.wrong.key, reason: '错派 Beta', targetRepoKey: CF }, { agent: w2.agentsByRole.betaOwner() })
    const args = {
      reference: w2.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, reason: '核实迁往 Gamma' }, createIssue: true,
    }
    const first = await host.tool.execute(args, { agent: w2.agentsByRole.manager('请在 github.com/acme-org/service-gamma 创建工单承接') })
    assert.equal(first.returns[0].status, 'awaiting-user')
    assert.equal(first.returns[0].userDecision.kind, 'create-receipt-unknown')
    assert.equal(w2.createCalls.length, 1)
    w2.behaviors.createInvalidOutput = false
    const second = await host.tool.execute(args, { agent: w2.agentsByRole.manager('请在 github.com/acme-org/service-gamma 创建工单承接') })
    assert.equal(second.returns[0].userDecision.kind, 'create-receipt-unknown')
    assert.equal(w2.createCalls.length, 1, '无效建单回执后重试绝不重复调用')
  } finally { w2.cleanup() }

  // 关单失败（gh 退出码非 0，状态仍 OPEN）：回执不明，重试不再调用关单。
  const w3 = await setupWorld({ policyModeFull: true })
  try {
    const existingRef = parseIssueReference(C + '#309')
    w3.issues.set(existingRef.key, issueFor(existingRef, { title: 'Gamma 既有承接单' }))
    w3.behaviors.failCloseBefore = true
    const host = await w3.start()
    const reported = await host.tool.execute({ reference: w3.refs.root.key, action: 'report', issueKey: w3.refs.wrong.key, reason: '错派 Beta', targetRepoKey: CF }, { agent: w3.agentsByRole.betaOwner() })
    const args = {
      reference: w3.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, existingTargetKey: existingRef.key, reason: '复用 Gamma 承接单并关闭原单' },
      closeOriginal: true,
    }
    const closeAttempts = () => w3.ghCalls.filter(call => call.cmd === 'gh' && call.args[0] === 'issue' && call.args[1] === 'close').length
    const first = await host.tool.execute(args, { agent: w3.agentsByRole.manager('并关闭 github.com/acme-org/service-beta#201') })
    assert.equal(first.returns[0].status, 'awaiting-user')
    assert.equal(first.returns[0].userDecision.kind, 'close-receipt-unknown')
    assert.equal(first.returns[0].externalWrites.close.status, 'receipt-unknown')
    assert.equal(closeAttempts(), 1)
    assert.equal(w3.issues.get(w3.refs.wrong.key).state, 'OPEN')
    assert.ok(w3.readyKeys().includes(existingRef.key), '迁移承接项已保留并进入就绪队列')

    w3.behaviors.failCloseBefore = false
    const second = await host.tool.execute(args, { agent: w3.agentsByRole.manager('并关闭 github.com/acme-org/service-beta#201') })
    assert.equal(second.returns[0].status, 'awaiting-user')
    assert.equal(second.returns[0].userDecision.kind, 'close-receipt-unknown')
    assert.equal(closeAttempts(), 1, '回执不明后重试绝不重复调用外部关单')
  } finally { w3.cleanup() }

  // 关单实际已生效但回执行不明：重试仅只读回读对账，记为已关闭且不再调用关单。
  const w4 = await setupWorld({ policyModeFull: true })
  try {
    const existingRef = parseIssueReference(C + '#309')
    w4.issues.set(existingRef.key, issueFor(existingRef, { title: 'Gamma 既有承接单' }))
    w4.behaviors.failCloseAfter = true
    const host = await w4.start()
    const reported = await host.tool.execute({ reference: w4.refs.root.key, action: 'report', issueKey: w4.refs.wrong.key, reason: '错派 Beta', targetRepoKey: CF }, { agent: w4.agentsByRole.betaOwner() })
    const args = {
      reference: w4.refs.root.key, action: 'reassign', requestId: reported.returns[0].requestId,
      resolution: { verified: true, inScope: true, targetRepoKey: C, existingTargetKey: existingRef.key, reason: '复用 Gamma 承接单并关闭原单' },
      closeOriginal: true,
    }
    const closeAttempts = () => w4.ghCalls.filter(call => call.cmd === 'gh' && call.args[0] === 'issue' && call.args[1] === 'close').length
    const first = await host.tool.execute(args, { agent: w4.agentsByRole.manager('并关闭 github.com/acme-org/service-beta#201') })
    assert.equal(first.returns[0].status, 'awaiting-user')
    assert.equal(first.returns[0].userDecision.kind, 'close-receipt-unknown')
    assert.equal(closeAttempts(), 1)
    assert.equal(w4.issues.get(w4.refs.wrong.key).state, 'CLOSED')

    w4.behaviors.failCloseAfter = false
    const second = await host.tool.execute(args, { agent: w4.agentsByRole.manager('并关闭 github.com/acme-org/service-beta#201') })
    assert.equal(second.returns[0].status, 'reassigned')
    assert.equal(second.returns[0].externalWrites.close.status, 'confirmed-reconciled')
    const closeOp = second.returns[0].operations.find(op => op.operation === 'close')
    assert.equal(closeOp.status, 'applied')
    assert.equal(closeOp.reconciled, true)
    assert.equal(closeAttempts(), 1, '只读回读对账不重复调用关单')
    assert.equal(w4.readRoot().plan.items.find(i => i.key === w4.refs.wrong.key).state, 'CLOSED')
    assert.ok(w4.readyKeys().includes(existingRef.key))
  } finally { w4.cleanup() }
})
