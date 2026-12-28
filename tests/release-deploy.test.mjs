// #125 (M8 / #184): publish and deploy are authorized and verified independently.
// Merge authorization (policy, native approval turn or a recorded final-merge
// approval) is never accepted as publish/deploy authorization, and a publish
// permission/approval never authorizes deploy (and vice versa).
// All GitHub/release/deployment side effects run against isolated doubles only.
import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openFinalMergeStore } from '../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openWorkRecordStore } from '../plugin/dsh-ghost-hive/lib/work-record/store.js'
import {
  parseOriginalRequirements,
  evaluateReleaseActionPolicy,
  extractReleaseApproval,
  openReleaseDeployStore,
} from '../plugin/dsh-ghost-hive/lib/release-deploy.js'

const MAIN = 'session-main'
const REPO = 'github.com/acme-org/repo-1'
const MAIN_KEY = REPO + '#10'
const MAIN_REF = 'acme-org/repo-1#10'
const CANDIDATE = 'a'.repeat(40)
const TARGET = 'main'
const ENV = 'production'
const TAG = 'v1.2.0'
const DEFAULT_MAIN_BODY = '## 交付要求\n交付完成后需要发布 Release，标签为 ' + TAG + '，并部署到 ' + ENV + ' 环境。\n'

function turnEvents(sessionId, text, seq = 10) {
  return [
    { type: 'turn/start', seq: seq - 1, time: 1000 + seq - 1, data: { sessionId } },
    { type: 'user/message', seq, time: 1000 + seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
}

function createDoubles() {
  const calls = { readIssue: [], publishRead: [], publish: [], deployRead: [], deploy: [] }
  const publishTarget = { repoKey: REPO, target: TARGET, tag: TAG, branchCommit: CANDIDATE, tagCommit: null, tagExists: false, commit: null, exists: false, releaseId: null, releaseUrl: null, releaseTag: null, isDraft: false }
  const deployTarget = { repoKey: REPO, target: ENV, candidateCommit: 'b'.repeat(40), deploymentId: 'dep-old', url: 'https://deploy.example.invalid/acme-org/repo-1/production/old' }
  const options = { publishBehavior: 'ok', deployBehavior: 'ok', liveBody: null, modelDecision: { publish: 'allow', deploy: 'allow' } }
  const modelCalls = []
  const authorizeReleaseModel = async input => {
    modelCalls.push(input)
    return { decision: options.modelDecision[input.action] ?? 'uncertain' }
  }
  const publish = {
    async readTarget(args) {
      calls.publishRead.push(args)
      return { ...publishTarget }
    },
    async publish(args) {
      calls.publish.push(args)
      if (options.publishBehavior === 'throw') throw new Error('publish double failed')
      if (options.publishBehavior === 'wrong-target') {
        publishTarget.exists = true
        publishTarget.tagExists = true
        publishTarget.tagCommit = args.candidateCommit
        publishTarget.commit = args.candidateCommit
        publishTarget.releaseTag = 'other-tag'
        publishTarget.releaseId = 'rel-wrong'
        publishTarget.releaseUrl = 'https://github.example.invalid/acme-org/repo-1/releases/tag/other'
        return { id: 'rel-wrong', url: publishTarget.releaseUrl, tag: 'other-tag', commit: CANDIDATE }
      }
      if (options.delayPublish) await new Promise(resolve => setTimeout(resolve, 30))
      publishTarget.exists = true
      publishTarget.tagExists = true
      publishTarget.tagCommit = options.publishBehavior === 'moved-tag' ? 'e'.repeat(40) : args.candidateCommit
      publishTarget.commit = args.candidateCommit
      publishTarget.releaseId = 'rel-1'
      publishTarget.releaseTag = args.tag
      publishTarget.releaseUrl = 'https://github.example.invalid/acme-org/repo-1/releases/tag/' + args.tag
      return { id: 'rel-1', url: publishTarget.releaseUrl, tag: args.tag, commit: CANDIDATE }
    },
  }
  const deploy = {
    async readTarget(args) {
      calls.deployRead.push(args)
      return { ...deployTarget }
    },
    async deploy(args) {
      calls.deploy.push(args)
      if (options.deployBehavior === 'throw') throw new Error('deploy double failed')
      if (options.delayDeploy) await new Promise(resolve => setTimeout(resolve, 30))
      if (options.deployBehavior === 'partial') {
        deployTarget.deploymentId = 'dep-partial'
        deployTarget.url = 'https://deploy.example.invalid/acme-org/repo-1/production/partial'
        return { deploymentId: 'dep-partial', environment: args.environment, url: deployTarget.url }
      }
      if (options.deployBehavior === 'wrong-target') {
        deployTarget.candidateCommit = args.candidateCommit
        deployTarget.deploymentId = 'dep-wrong'
        deployTarget.url = 'https://deploy.example.invalid/acme-org/repo-1/staging/wrong'
        return { deploymentId: 'dep-wrong', environment: 'staging', url: deployTarget.url }
      }
      deployTarget.candidateCommit = args.candidateCommit
      deployTarget.deploymentId = 'dep-1'
      deployTarget.url = 'https://deploy.example.invalid/acme-org/repo-1/production/dep-1'
      return { deploymentId: 'dep-1', environment: args.environment, url: deployTarget.url }
    },
  }
  const ghIssue = {
    async readIssue({ repoKey, number }) {
      calls.readIssue.push({ repoKey, number })
      return { number, repoKey, body: options.liveBody ?? mainBody, state: 'OPEN', title: '原单' }
    },
  }
  return { calls, modelCalls, authorizeReleaseModel, publish, deploy, ghIssue, publishTarget, deployTarget, options }
}


const HERE_DIR = path.dirname(fileURLToPath(import.meta.url))
const HOST_MODULES = path.join(process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources', 'node_modules')
const STAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rd-125-plugin-'))
fs.cpSync(path.resolve(HERE_DIR, '../plugin/dsh-ghost-hive'), path.join(STAGE_ROOT, 'plugin'), {
  recursive: true,
  filter: source => path.basename(source) !== 'node_modules',
})
fs.symlinkSync(HOST_MODULES, path.join(STAGE_ROOT, 'node_modules'), 'dir')
const { apply: applyPlugin } = await import(pathToFileURL(path.join(STAGE_ROOT, 'plugin/index.js')).href)
process.on('exit', () => { try { fs.rmSync(STAGE_ROOT, { recursive: true, force: true }) } catch {} })

let mainBody = DEFAULT_MAIN_BODY

function createEnv(t, { policy = null, doubles = null, planItems = null, seed = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rd-125-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const wsDir = path.join(root, 'ws')
  fs.mkdirSync(wsDir, { recursive: true })
  const workspace = { id: 'ws-1', path: wsDir, title: 'ws-1', sessionIds: [MAIN] }
  const workspaceRegistry = {
    get: id => (id === workspace.id ? workspace : undefined),
    list: () => [workspace],
  }
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Project', multiRepoMode: false })
  store.bindWorkspace({
    spaceId: space.id,
    workspace,
    repoFacts: {
      repoName: 'repo-1',
      gitRoot: wsDir,
      remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'repo-1', url: 'https://github.com/acme-org/repo-1.git' },
      account: { login: 'bot' },
      devBranch: { name: 'main' },
    },
    displayName: 'repo-1',
  })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({
    space: store.getSpace(space.id),
    ref: parseIssueReference(MAIN_REF),
    issue: {
      number: 10, title: '原单', bodyExcerpt: mainBody, bodyTruncated: false, state: 'OPEN', labels: [],
      url: 'https://github.com/acme-org/repo-1/issues/10', author: 'owner', updatedAt: '2026-12-01T00:00:00.000Z',
    },
    sessionId: MAIN, startRequested: true, claimMainSession: true,
  })
  {
    const intakeFile = path.join(stateDir, 'intakes.json')
    const doc = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    for (const item of doc.intakes) item.plan = { version: 1, truncated: false, items: planItems ?? [{ key: MAIN_KEY, role: 'root', included: true }] }
    fs.writeFileSync(intakeFile, JSON.stringify(doc, null, 2))
  }
  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  if (policy) policy(policyStore)
const d = doubles ?? createDoubles()
  // merge policy full + an approved merge record bound to the same repo/candidate.
  policyStore.setMode({ scope: 'global' }, 'full', { action: 'merge' })
  const finalMergeStore = openFinalMergeStore(path.join(stateDir, 'final-merges.json'))
  finalMergeStore.approve({
    spaceId: space.id,
    intake: intakeStore.getTakeover({ repoKey: REPO, number: 10 }),
    releaseId: 'rel-1',
    candidate: { commit: CANDIDATE },
    target: { branch: TARGET, head: 'c'.repeat(40), verifiedAt: '2026-12-01T00:00:00.000Z' },
    approvedBy: 'owner',
    instruction: '批准合入 repo=' + REPO + ' target=' + TARGET + ' candidate=' + CANDIDATE,
    source: { kind: 'native-user-turn', sessionId: MAIN, seq: 9, at: '2026-12-01T00:00:00.000Z' },
  })
  let currentEvents = turnEvents(MAIN, '批准合入 repo=' + REPO + ' target=' + TARGET + ' candidate=' + CANDIDATE)
  const agent = {
    session: {
      id: MAIN,
      header: { id: MAIN, cwd: wsDir },
      readEvents: async () => currentEvents,
    },
  }
  if (seed) seed({ stateDir, store, space, intakeStore, finalMergeStore, mainBody })
  const tools = new Map()
  const noop = () => {}
  const disposers = []
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch {} } })
  const stubs = {
    tools: { register: def => tools.set(def.name, def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {},
    jobs: {}, subagents: {},
    commands: { register: noop },
    userQuestions: { ask: async request => ({ answers: [{ id: request.questions[0].id, selected: [] }] }) },
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    workspaceRegistry,
    effect: factory => { const result = factory(); if (typeof result === 'function') disposers.push(result) },
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  applyPlugin(ctx, {
    stateDir,
    startAuthorizationStore: policyStore,
    releaseAdapters: { publish: d.publish, deploy: d.deploy, ghIssue: d.ghIssue, authorizeReleaseModel: d.authorizeReleaseModel },
  })
  function setTurn(text) {
    currentEvents = turnEvents(MAIN, text)
  }
  function endTurn() {
    currentEvents = []
  }
  function tool(name) {
    const found = tools.get(name)
    assert.ok(found, 'missing tool ' + name)
    return found
  }
  let ready
  async function run(name, args) {
    await (ready ??= resumeManagement(tools.get('hive_lifecycle'), MAIN, wsDir))
    try {
      const value = await tool(name).execute(args, { agent })
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error, code: error?.code ?? null, message: error?.message ?? String(error) }
    }
  }
  return { root, stateDir, workspace, workspaceRegistry, store, space, intakeStore, policyStore, finalMergeStore, agent, tools, doubles: d, setTurn, endTurn, run }
}

const publishArgs = overrides => ({ main: MAIN_REF, repo: REPO, target: TARGET, candidate: CANDIDATE, ...overrides })
const deployArgs = overrides => ({ main: MAIN_REF, repo: REPO, target: TARGET, candidate: CANDIDATE, environment: ENV, ...overrides })
const approvePublish = '批准发布 repo=' + REPO + ' target=' + TARGET + ' candidate=' + CANDIDATE
const approveDeploy = '批准部署 repo=' + REPO + ' target=' + TARGET + ' candidate=' + CANDIDATE + ' environment=' + ENV

test('original issue requirements: natural language (no invented fields), negations, meta mentions and existing fence path', () => {
  // Natural prose without Hive-specific directive fields states tag and environment.
  const parsed = parseOriginalRequirements('#10\n交付要求：完成后需要发布 Release（标签：v1.0.0），并部署到 production 环境。\n')
  assert.deepEqual(parsed, { publish: { required: true, target: 'v1.0.0' }, deploy: { required: true, target: 'production' } })
  const simpleNatural = parseOriginalRequirements('完成后需要发布标签为 v1.0.0 的版本，部署至 staging 环境')
  assert.deepEqual(simpleNatural, { publish: { required: true, target: 'v1.0.0' }, deploy: { required: true, target: 'staging' } })
  // Optional plain directive line is still accepted (not required).
  assert.deepEqual(parseOriginalRequirements('发布: v1.0.0\n'), { publish: { required: true, target: 'v1.0.0' }, deploy: { required: false, target: null } })

  // Meta discussion (like #125 itself) never counts as a requirement.
  const meta = parseOriginalRequirements('按原单分别核实发布与部署权限和实际结果，合入不连带放行。\n允许发布也不能代替部署授权。\n禁止任何真实部署或发布。\n仅执行要求且获准的动作，核对真实调用目标，不新增通用部署系统。')
  assert.deepEqual(meta, { publish: { required: false, target: null }, deploy: { required: false, target: null } })

  // Explicit negation overrides a positive directive.
  const negated = parseOriginalRequirements('需要发布标签 v1.0.0\n部署到 production\n禁止发布\n无需部署\n')
  assert.deepEqual(negated, { publish: { required: false, target: null }, deploy: { required: false, target: null } })

  // Fenced examples (with mixed fence markers) reuse the repo's unfencedLines path.
  const fenced = parseOriginalRequirements('```\n发布: v1.0.0\n~~~\n部署: production\n```\n')
  assert.deepEqual(fenced, { publish: { required: false, target: null }, deploy: { required: false, target: null } })
  const tildeFenced = parseOriginalRequirements('~~~\n发布: v1.0.0\n```\n部署: staging\n~~~\n完成后需要发布标签 v2.0.0\n')
  assert.deepEqual(tildeFenced, { publish: { required: true, target: 'v2.0.0' }, deploy: { required: false, target: null } })

  // Conflicting tags / environments are ambiguous and refused.
  assert.throws(() => parseOriginalRequirements('需要发布标签 v1.0.0\n需要发布标签 v2.0.0\n'), error => error.code === 'RELEASE_REQUIREMENT_AMBIGUOUS')
  assert.throws(() => parseOriginalRequirements('部署到 production\n部署到 staging\n'), error => error.code === 'RELEASE_REQUIREMENT_AMBIGUOUS')

  // Required publish without an explicit tag reports target: null (caller fails closed, never guesses branch as tag).
  assert.deepEqual(parseOriginalRequirements('完成后要求发布 Release\n'), { publish: { required: true, target: null }, deploy: { required: false, target: null } })
})

test('policy evaluation has forbidden priority and four modes; merge allowlist never authorizes publish or deploy', () => {
  const base = { repoKey: REPO, issueKey: MAIN_KEY, spaceId: 'space-1' }
  // merge allowlist (repo@branch) does not grant publish/deploy.
  const mergeAllowed = {
    global: { mode: 'manual', actions: { merge: { mode: 'allowlist', allowlist: [REPO + '@main'] } } },
  }
  for (const action of ['publish', 'deploy']) {
    const resolved = evaluateReleaseActionPolicy(mergeAllowed, base, action)
    assert.equal(resolved.mode, 'manual')
    assert.equal(resolved.allowlist.length, 0)
  }
  // publish full does not give deploy anything.
  const publishFull = { global: { mode: 'manual', actions: { publish: { mode: 'full' } } } }
  assert.equal(evaluateReleaseActionPolicy(publishFull, base, 'publish').mode, 'full')
  assert.equal(evaluateReleaseActionPolicy(publishFull, base, 'deploy').mode, 'manual')

  // Explicit forbid wins over every allow layer.
  const forbidden = {
    global: { mode: 'full' },
    repo: { [REPO]: { actions: { deploy: { forbidden: true, mode: 'full' } } } },
  }
  const resolved = evaluateReleaseActionPolicy(forbidden, base, 'deploy')
  assert.equal(resolved.forbidden, true)
  assert.equal(resolved.forbiddenSource, 'repo')
  assert.equal(resolved.effective, 'forbidden')

  // Allowlist requires exact repoKey/issueKey match; nested layers union exact entries.
  const allowPolicy = {
    global: { mode: 'manual', actions: { publish: { mode: 'allowlist', allowlist: [MAIN_KEY] } } },
    repo: { [REPO]: { actions: { publish: { allowlist: [REPO] } } } },
  }
  assert.deepEqual(evaluateReleaseActionPolicy(allowPolicy, base, 'publish').allowlist.sort(), [MAIN_KEY, REPO].sort())
  const otherIssue = { repoKey: 'github.com/acme-org/other', issueKey: 'github.com/acme-org/other#1', spaceId: 'space-1' }
  assert.equal(evaluateReleaseActionPolicy(allowPolicy, otherIssue, 'publish').mode, 'allowlist')
  assert.equal(evaluateReleaseActionPolicy(allowPolicy, otherIssue, 'deploy').mode, 'manual')
})

test('native approval turn parsing is fixed-format and action-specific', () => {
  const turn = { sessionId: MAIN, seq: 10, at: '2026-12-26T00:00:00.000Z', text: '批准合入 repo=' + REPO + ' target=' + TARGET + ' candidate=' + CANDIDATE }
  // merge approval never parses as publish or deploy approval.
  assert.equal(extractReleaseApproval(turn, 'publish', { repoKey: REPO, targetBranch: TARGET }), null)
  assert.equal(extractReleaseApproval(turn, 'deploy', { repoKey: REPO, targetBranch: TARGET, environment: ENV }), null)
  // publish approval never parses as deploy approval (deploy needs explicit environment=).
  const pubTurn = { ...turn, text: approvePublish }
  assert.deepEqual(extractReleaseApproval(pubTurn, 'publish', { repoKey: REPO, targetBranch: TARGET }), { candidateCommit: CANDIDATE })
  assert.equal(extractReleaseApproval(pubTurn, 'deploy', { repoKey: REPO, targetBranch: TARGET, environment: ENV }), null)
  // deploy approval never parses as publish approval.
  const depTurn = { ...turn, text: approveDeploy }
  assert.equal(extractReleaseApproval(depTurn, 'publish', { repoKey: REPO, targetBranch: TARGET }), null)
  assert.deepEqual(extractReleaseApproval(depTurn, 'deploy', { repoKey: REPO, targetBranch: TARGET, environment: ENV }), { candidateCommit: CANDIDATE })
  // wrong repo / target / environment / candidate are format mismatches (not approvals).
  assert.throws(() => extractReleaseApproval({ ...turn, text: '批准发布 repo=github.com/acme-org/other target=main candidate=' + CANDIDATE }, 'publish', { repoKey: REPO, targetBranch: TARGET }), error => error.code === 'RELEASE_APPROVAL_MISMATCH')
  assert.throws(() => extractReleaseApproval({ ...turn, text: '批准发布 repo=' + REPO + ' target=dev candidate=' + CANDIDATE }, 'publish', { repoKey: REPO, targetBranch: TARGET }), error => error.code === 'RELEASE_APPROVAL_MISMATCH')
  assert.throws(() => extractReleaseApproval(depTurn, 'deploy', { repoKey: REPO, targetBranch: TARGET, environment: 'staging' }), error => error.code === 'RELEASE_APPROVAL_MISMATCH')
  // negated or question forms are rejected.
  assert.throws(() => extractReleaseApproval({ ...turn, text: '不' + approvePublish }, 'publish', { repoKey: REPO, targetBranch: TARGET }), error => error.code === 'RELEASE_APPROVAL_NEGATED')
  assert.throws(() => extractReleaseApproval({ ...turn, text: approvePublish + '？' }, 'publish', { repoKey: REPO, targetBranch: TARGET }), error => error.code === 'RELEASE_APPROVAL_FORMAT_INVALID')
  // trailing extra directive is rejected for publish, and deploy requires environment=.
  assert.throws(() => extractReleaseApproval({ ...turn, text: approvePublish + ' 发布到 production' }, 'publish', { repoKey: REPO, targetBranch: TARGET }), error => error.code === 'RELEASE_APPROVAL_FORMAT_INVALID')
  assert.throws(() => extractReleaseApproval({ ...turn, text: '批准部署 repo=' + REPO + ' target=' + TARGET + ' candidate=' + CANDIDATE }, 'deploy', { repoKey: REPO, targetBranch: TARGET, environment: ENV }), error => error.code === 'RELEASE_APPROVAL_FORMAT_INVALID')
})

test('#216 只读核档工具对未合入的独立单展示待补必要记录，不等待关单也不触发远端动作', async t => {
  const env = createEnv(t)
  const result = await env.run('hive_read_delivery_readiness', { main: MAIN_REF })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.value.scope, 'single')
  assert.equal(result.value.reference, MAIN_KEY)
  assert.equal(result.value.ready, false)
  assert.equal(result.value.archive.status, 'awaiting-merge')
  assert.equal(result.value.archive.ready, false)
  assert.equal(result.value.delivery.completed, 0)
  assert.deepEqual(result.value.pending.filter(item => item.kind === 'work-record').map(item => item.node).sort(), ['execution', 'review'])
  assert.equal(result.value.closed, false)
  assert.equal(env.doubles.calls.publish.length, 0)
  assert.equal(env.doubles.calls.deploy.length, 0)
  assert.equal(env.doubles.calls.readIssue.length, 0)
  const rendered = env.tools.get('hive_read_delivery_readiness').output.render({}, result.value)[0].text
  assert.match(rendered, /交付存档核对 · 独立单/)
  assert.match(rendered, /核档不依赖工单关闭/)
  assert.match(rendered, /待补事项/)
})

test('#216 只读核档工具对迭代逐仓分别展示真实交付事实与待补回执/工作记录，不要求主单已关闭', async t => {
  const childKey = REPO + '#11'
  const deliveredSha = 'd'.repeat(40)
  const env = createEnv(t, {
    planItems: [
      { key: MAIN_KEY, role: 'root', included: true },
      { key: childKey, role: 'child', included: true, cancelled: false, repoKey: REPO, number: 11 },
    ],
    seed: ({ stateDir, space }) => {
      const settles = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
      const approved = settles.approve({
        spaceId: space.id, mainKey: REPO, mainNumber: 10, repoKey: REPO, candidateId: 'cand-iteration',
        pr: { number: 77, url: 'https://github.com/acme-org/repo-1/pull/77' },
        approval: { candidateCommit: deliveredSha, targetBranch: TARGET, approvedBy: 'owner', approvedAt: '2026-12-01T00:00:00.000Z', instruction: '批准交付 main=' + MAIN_KEY + ' repo=' + REPO + ' candidate=' + deliveredSha, source: { kind: 'native-user-turn', sessionId: MAIN, seq: 9, at: '2026-12-01T00:00:00.000Z' } },
        target: { branch: TARGET, head: 'e'.repeat(40), verifiedAt: '2026-12-01T00:00:00.000Z' },
      })
      settles.recordReceipt(approved.id, { state: 'confirmed', phase: 'merge', prNumber: 77, prUrl: 'https://github.com/acme-org/repo-1/pull/77', head: deliveredSha, base: 'e'.repeat(40), detail: '隔离替身真实合并回执。' })
    },
  })
  const result = await env.run('hive_read_delivery_readiness', { main: MAIN_REF })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.value.scope, 'iteration')
  assert.equal(result.value.closed, false)
  assert.equal(result.value.archive.ready, false)
  assert.equal(result.value.delivery.completed, 1)
  assert.equal(result.value.delivery.total, 1)
  assert.equal(result.value.completed[0].repoKey, REPO)
  assert.equal(result.value.completed[0].commit, deliveredSha)
  assert.equal(result.value.completed[0].prNumber, 77)
  assert.ok(result.value.pending.some(item => item.kind === 'action-receipt' && item.action === 'merge' && item.repoKey === REPO))
  assert.ok(result.value.pending.some(item => item.kind === 'work-record' && item.reference === childKey))
  assert.equal(env.doubles.calls.publish.length, 0)
  assert.equal(env.doubles.calls.deploy.length, 0)
  assert.equal(env.doubles.calls.readIssue.length, 0)
  const rendered = env.tools.get('hive_read_delivery_readiness').output.render({}, result.value)[0].text
  assert.match(rendered, /交付存档核对 · 迭代逐仓/)
  assert.match(rendered, /真实成功事实/)
  assert.match(rendered, /待补事项/)
})

test('AC1: allowing merge (policy full + approved final-merge record + native 批准合入 turn) grants neither publish nor deploy', async t => {
  const env = createEnv(t)
  const pub = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, false)
  assert.equal(pub.code, 'PUBLISH_APPROVAL_MISSING')
  const dep = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, false)
  assert.equal(dep.code, 'DEPLOY_APPROVAL_MISSING')
  assert.equal(env.doubles.calls.publish.length, 0, 'publish target must never be called without publish authorization')
  assert.equal(env.doubles.calls.deploy.length, 0, 'deploy target must never be called without deploy authorization')
})

test('AC1: publish allowed (policy full) does not authorize deploy; deploy needs its own explicit approval', async t => {
  const env = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'publish' }) })
  // Publish succeeds under publish policy full without any approval text.
  const pub = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, true, pub.message)
  assert.equal(pub.value.state, 'verified')
  assert.equal(pub.value.action, 'publish')
  assert.equal(pub.value.receipt.target, TAG)
  assert.equal(pub.value.receipt.tag, TAG)
  assert.equal(pub.value.receipt.branch, TARGET)
  assert.equal(pub.value.receipt.candidateCommit, CANDIDATE)
  assert.equal(env.doubles.calls.publish.length, 1)
  // #216: the real release success is returned independently of its comment receipt.
  // A receipt failure is surfaced (never swallowed or reported as archived) and
  // does not repeat the already successful release.
  assert.ok(pub.value.archive, 'release result must carry archive readiness')
  assert.equal(pub.value.archive.action, 'release')
  assert.equal(pub.value.archive.ready, pub.value.archive.status === 'verified')
  assert.equal(pub.value.archive.ready, false, 'isolated receipt write is not archived')
  assert.equal(pub.value.archivePending, true)
  assert.ok(pub.value.archive.gap, 'failure must show a补写 gap instead of being swallowed')
  assert.equal(pub.value.receipt.tag, TAG, 'real release success fact remains')

  // Deploy with the same turn text / repo / candidate is still manual and unauthorized.
  const dep = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, false)
  assert.equal(dep.code, 'DEPLOY_APPROVAL_MISSING')
  assert.equal(env.doubles.calls.deploy.length, 0)

  // Also with an explicit publish approval turn (different grant), deploy is not authorized.
  env.setTurn(approvePublish)
  const dep2 = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep2.ok, false)
  assert.equal(dep2.code, 'DEPLOY_APPROVAL_MISSING')
  assert.equal(env.doubles.calls.deploy.length, 0)

  // Supplying the deploy approval turn authorizes only deploy.
  env.setTurn(approveDeploy)
  const dep3 = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep3.ok, true, dep3.message)
  assert.equal(dep3.value.state, 'verified')
  assert.equal(env.doubles.calls.deploy.length, 1)
})

test('AC1: deploy allowed does not authorize publish; manual native approvals are verified from the real event stream', async t => {
  const env = createEnv(t)
  env.setTurn(approveDeploy)
  const dep = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, true, dep.message)
  assert.equal(dep.value.state, 'verified')
  const pub = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, false)
  assert.equal(pub.code, 'PUBLISH_APPROVAL_MISSING')
  assert.equal(env.doubles.calls.publish.length, 0)

  // Publish approval in the current native turn authorizes publish.
  env.setTurn(approvePublish)
  const pub2 = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub2.ok, true, pub2.message)
  assert.equal(pub2.value.state, 'verified')
  assert.equal(pub2.value.approval.source, 'native-user-turn')
  assert.equal(pub2.value.approval.sessionId, MAIN)
  assert.equal(env.doubles.calls.publish.length, 1)
})

test('approval must come from current native turn, exact repo/target/candidate/environment; no real call on mismatch, negation or ended turn', async t => {
  const env = createEnv(t)
  const cases = [
    ['wrong repo', '批准发布 repo=github.com/acme-org/other target=' + TARGET + ' candidate=' + CANDIDATE, 'RELEASE_APPROVAL_MISMATCH'],
    ['wrong target', '批准发布 repo=' + REPO + ' target=dev candidate=' + CANDIDATE, 'RELEASE_APPROVAL_MISMATCH'],
    ['wrong candidate', '批准发布 repo=' + REPO + ' target=' + TARGET + ' candidate=' + 'b'.repeat(40), 'RELEASE_APPROVAL_MISMATCH'],
    ['negated', '不' + approvePublish, 'RELEASE_APPROVAL_NEGATED'],
    ['question', approvePublish + '？', 'RELEASE_APPROVAL_FORMAT_INVALID'],
    ['deploy directive on publish', approveDeploy, 'PUBLISH_APPROVAL_MISSING'],
  ]
  for (const [label, text, code] of cases) {
    env.setTurn(text)
    const r = await env.run('hive_publish_release', publishArgs())
    assert.equal(r.ok, false, label)
    assert.equal(r.code, code, label)
  }
  // ended / old turn: no user message in current turn.
  env.endTurn()
  const ended = await env.run('hive_publish_release', publishArgs())
  assert.equal(ended.ok, false)
  assert.equal(ended.code, 'PUBLISH_APPROVAL_MISSING')

  // deploy environment mismatch
  env.setTurn(approveDeploy)
  const wrongEnv = await env.run('hive_deploy_release', deployArgs({ environment: 'staging' }))
  assert.equal(wrongEnv.ok, false)
  assert.equal(env.doubles.calls.publish.length, 0)
  assert.equal(env.doubles.calls.deploy.length, 0)
})

test('provider/model and tool arguments can never substitute for a native user approval', async t => {
  const env = createEnv(t)
  env.setTurn('请协助处理交付')
  const r = await env.run('hive_publish_release', publishArgs({ approvedBy: 'model', approval: approvePublish, userTurn: { text: approvePublish } }))
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PUBLISH_APPROVAL_MISSING')
  assert.equal(env.doubles.calls.publish.length, 0)
})

test('forbidden wins over native approval and full policy; zero side effects', async t => {
  const env = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full')
      store.setForbidden({ scope: 'repo', id: REPO }, true, { action: 'publish' })
      store.setForbidden({ scope: 'task', id: MAIN_KEY }, true, { action: 'deploy' })
    },
  })
  env.setTurn(approvePublish)
  const pub = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, false)
  assert.equal(pub.code, 'PUBLISH_FORBIDDEN_BY_POLICY')
  env.setTurn(approveDeploy)
  const dep = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, false)
  assert.equal(dep.code, 'DEPLOY_FORBIDDEN_BY_POLICY')
  assert.equal(env.doubles.calls.publish.length, 0)
  assert.equal(env.doubles.calls.deploy.length, 0)
})

test('allowlist mode requires exact repo/task match for that action; first-class repo binding required', async t => {
  const env = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'allowlist', { action: 'publish' })
      store.addAllow({ scope: 'task', id: MAIN_KEY }, MAIN_KEY, { action: 'publish' })
    },
  })
  env.setTurn(approvePublish)
  const ok = await env.run('hive_publish_release', publishArgs())
  assert.equal(ok.ok, true, ok.message)
  assert.equal(ok.value.state, 'verified')

  // deploy has no allowlist entry anywhere -> falls back to manual native approval; a publish turn never approves deploy.
  env.setTurn(approvePublish)
  const dep = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, false)
  assert.equal(dep.code, 'DEPLOY_APPROVAL_MISSING', dep.message)

  // repo outside space bindings is refused.
  const callsBefore = env.doubles.calls.publish.length
  const outside = await env.run('hive_publish_release', publishArgs({ repo: 'github.com/acme-org/other' }))
  assert.equal(outside.ok, false)
  assert.equal(outside.code, 'RELEASE_ISSUE_REPO_MISMATCH')
  assert.equal(env.doubles.calls.publish.length, callsBefore)
})

test('AC2: only actions explicitly required by the original issue body are executed (publish-only vs deploy-only vs neither)', async t => {
  t.after(() => { mainBody = DEFAULT_MAIN_BODY })
  // publish-only original issue
  mainBody = '完成后需要发布标签为 ' + TAG + ' 的 Release。\n'
  const env1 = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'full', { action: 'deploy' })
    },
  })
  let pub = await env1.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, true, pub.message)
  let dep = await env1.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, false)
  assert.equal(dep.code, 'DEPLOY_NOT_REQUIRED_BY_ISSUE')
  assert.equal(env1.doubles.calls.deploy.length, 0)
  // publish target requested by caller must match the original requirement target.
  pub = await env1.run('hive_publish_release', publishArgs({ target: 'release' }))
  assert.equal(pub.ok, false)
  assert.equal(pub.code, 'RELEASE_TARGET_MISMATCH')
  pub = await env1.run('hive_publish_release', publishArgs({ tag: 'v9.9.9' }))
  assert.equal(pub.ok, false)
  assert.equal(pub.code, 'RELEASE_TARGET_MISMATCH')
  assert.equal(env1.doubles.calls.publish.length, 1)

  // deploy-only original issue
  mainBody = '验收后部署到 ' + ENV + ' 环境。\n'
  const env2 = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'full', { action: 'deploy' })
    },
  })
  pub = await env2.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, false)
  assert.equal(pub.code, 'PUBLISH_NOT_REQUIRED_BY_ISSUE')
  assert.equal(env2.doubles.calls.publish.length, 0)
  dep = await env2.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, true, dep.message)
  assert.equal(dep.value.state, 'verified')
  // deploy environment requested must match original requirement and bound target.
  dep = await env2.run('hive_deploy_release', deployArgs({ environment: 'staging' }))
  assert.equal(dep.ok, false)
  assert.equal(env2.doubles.calls.deploy.length, 1)

  // original issue with no directive: neither action runs even under full policy.
  mainBody = '仅报告与 PR，不要求发布或部署。\n'
  const env3 = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'full', { action: 'deploy' })
    },
  })
  assert.equal((await env3.run('hive_publish_release', publishArgs())).code, 'PUBLISH_NOT_REQUIRED_BY_ISSUE')
  assert.equal((await env3.run('hive_deploy_release', deployArgs())).code, 'DEPLOY_NOT_REQUIRED_BY_ISSUE')
  assert.equal(env3.doubles.calls.publish.length + env3.doubles.calls.deploy.length, 0)
})

test('AC2: real call target is verified before and after the write; tampered target evidence refuses with zero calls', async t => {
  // publish target already points at a different commit -> refuse before any write.
  const env = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'publish' }) })
  env.doubles.publishTarget.tagExists = true
  env.doubles.publishTarget.tagCommit = 'd'.repeat(40)
  env.doubles.publishTarget.commit = 'd'.repeat(40)
  const pre = await env.run('hive_publish_release', publishArgs())
  assert.equal(pre.ok, false)
  assert.equal(pre.code, 'RELEASE_TARGET_MISMATCH')
  assert.equal(env.doubles.calls.publish.length, 0)

  // adapter returns a receipt for a different target -> never confirmed.
  env.doubles.publishTarget.tagExists = false
  env.doubles.publishTarget.tagCommit = null
  env.doubles.publishTarget.commit = CANDIDATE
  env.doubles.options.publishBehavior = 'wrong-target'
  const wrong = await env.run('hive_publish_release', publishArgs())
  assert.equal(wrong.ok, false)
  assert.equal(wrong.code, 'RELEASE_TARGET_MISMATCH')
  assert.equal(wrong.value, undefined)
  // readback of a release at the wrong target is never marked verified.
  assert.notEqual(wrong.code, 'PUBLISH_RECEIPT_UNVERIFIED')

  // adapter throws -> uncertain, zero retry, recorded as uncertain.
  const env2 = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'publish' }) })
  env2.doubles.options.publishBehavior = 'throw'
  const thrown = await env2.run('hive_publish_release', publishArgs())
  assert.equal(thrown.ok, false)
  assert.equal(thrown.code, 'PUBLISH_OUTCOME_UNCERTAIN')
  assert.equal(env2.doubles.calls.publish.length, 1)
  // uncertain never auto-replays.
  env2.doubles.options.publishBehavior = 'ok'
  const replay = await env2.run('hive_publish_release', publishArgs())
  assert.equal(replay.ok, false)
  assert.equal(replay.code, 'RELEASE_OUTCOME_UNCERTAIN')
  assert.equal(env2.doubles.calls.publish.length, 1)

  // deploy readback never reached -> uncertain, not verified.
  const env3 = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'deploy' }) })
  env3.doubles.options.deployBehavior = 'partial'
  const partial = await env3.run('hive_deploy_release', deployArgs())
  assert.equal(partial.ok, false)
  assert.equal(partial.code, 'DEPLOY_RECEIPT_UNVERIFIED')
  assert.equal(env3.doubles.calls.deploy.length, 1)
})

test('success records real receipts per action independently; an already-verified action is never replayed', async t => {
  const env = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'full', { action: 'deploy' })
    },
  })
  const pub = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, true, pub.message)
  assert.equal(pub.value.receipt.releaseId, 'rel-1')
  assert.equal(pub.value.receipt.commit, CANDIDATE)
  assert.equal(pub.value.receipt.url, env.doubles.publishTarget.releaseUrl)
  assert.equal(pub.value.receipt.issueKey, MAIN_KEY)

  // replaying the same operation never calls the publish target again.
  const replay = await env.run('hive_publish_release', publishArgs())
  assert.equal(replay.ok, true)
  assert.equal(replay.value.state, 'verified')
  assert.equal(replay.value.replayed, true)
  assert.equal(env.doubles.calls.publish.length, 1)

  // deploy has its own boundary: publish receipt does not mark deploy done.
  const pubAgainForDeploy = await env.run('hive_deploy_release', deployArgs())
  assert.equal(pubAgainForDeploy.ok, true, pubAgainForDeploy.message)
  assert.equal(pubAgainForDeploy.value.receipt.deploymentId, 'dep-1')
  assert.equal(pubAgainForDeploy.value.receipt.environment, ENV)
  assert.equal(pubAgainForDeploy.value.receipt.candidateCommit, CANDIDATE)
  assert.equal(pubAgainForDeploy.value.receipt.issueKey, MAIN_KEY)
  assert.equal(env.doubles.calls.deploy.length, 1)
  const depReplay = await env.run('hive_deploy_release', deployArgs())
  assert.equal(depReplay.ok, true)
  assert.equal(depReplay.value.replayed, true)
  assert.equal(env.doubles.calls.deploy.length, 1)

  // persisted store survives reopen and lists both independent verified receipts.
  const store = openReleaseDeployStore(path.join(env.stateDir, 'release-deploy-records.json'))
  const summaries = store.list()
  assert.equal(summaries.length, 2)
  assert.ok(summaries.some(item => item.action === 'publish' && item.status === 'verified' && item.receipt.releaseId === 'rel-1'))
  assert.ok(summaries.some(item => item.action === 'deploy' && item.status === 'verified' && item.receipt.deploymentId === 'dep-1'))
})

for (const change of ['policy', 'membership', 'credential-route']) {
  test(`publish rejects a stale model approval after ${change} changes during the final read`, async t => {
    const env = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'model', { action: 'publish' }) })
    const readTarget = env.doubles.publish.readTarget
    if (change === 'credential-route') {
      env.doubles.publish.prepareWrite = async () => {
        env.workspace.sessionIds.length = 0
        return env.doubles.publish
      }
    } else {
      env.doubles.publish.readTarget = async args => {
        if (change === 'policy') env.policyStore.setMode({ scope: 'global' }, 'manual', { action: 'publish' })
        else env.workspace.sessionIds.length = 0
        return readTarget(args)
      }
    }
    const result = await env.run('hive_publish_release', publishArgs())
    assert.equal(env.doubles.modelCalls.length, 1)
    assert.equal(result.ok, false)
    assert.equal(env.doubles.calls.publish.length, 0)
  })
}

test('write-time policy tightening is re-evaluated after the last await: zero write when forbidden; mode change never unlocks an already denied action', async t => {
  const env = createEnv(t)
  env.setTurn(approvePublish)
  // A target read that tightens the policy before the final synchronous check.
  const originalRead = env.doubles.publish.readTarget
  env.doubles.publish.readTarget = async args => {
    env.policyStore.setForbidden({ scope: 'global' }, true, { action: 'publish' })
    return originalRead(args)
  }
  const tightened = await env.run('hive_publish_release', publishArgs())
  assert.equal(tightened.ok, false)
  assert.equal(tightened.code, 'PUBLISH_FORBIDDEN_BY_POLICY')
  assert.equal(env.doubles.calls.publish.length, 0)
})

test('release store: separate actions, no cross-action replay, corrupt/uncertain records stay closed', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rd-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const filePath = path.join(dir, 'release-deploy-records.json')
  const store = openReleaseDeployStore(filePath)
  const record = store.begin({ repoKey: REPO, issueKey: MAIN_KEY, action: 'publish', target: TARGET, candidateCommit: CANDIDATE })
  assert.equal(record.status, 'pending')
  assert.equal(store.findVerified({ repoKey: REPO, issueKey: MAIN_KEY, action: 'deploy', target: ENV, candidateCommit: CANDIDATE }), null)
  const pending = store.findByOperation({ repoKey: REPO, issueKey: MAIN_KEY, action: 'publish', target: TARGET, candidateCommit: CANDIDATE })
  assert.equal(pending.status, 'pending')
  // a pending (unverified) record never auto-replays.
  assert.throws(() => store.begin({ repoKey: REPO, issueKey: MAIN_KEY, action: 'publish', target: TARGET, candidateCommit: CANDIDATE }), error => error.code === 'RELEASE_OUTCOME_UNCERTAIN')
  store.markUncertain(pending.id, { code: 'PUBLISH_OUTCOME_UNCERTAIN', detail: 'network timeout' })
  const after = store.findByOperation({ repoKey: REPO, issueKey: MAIN_KEY, action: 'publish', target: TARGET, candidateCommit: CANDIDATE })
  assert.equal(after.status, 'uncertain')
})

test('failed publish does not block an authorized deploy for the same candidate; neither is marked verified without a real receipt', async t => {
  const env = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'full', { action: 'deploy' })
    },
  })
  env.doubles.options.publishBehavior = 'throw'
  const pubFail = await env.run('hive_publish_release', publishArgs())
  assert.equal(pubFail.ok, false)
  assert.equal(pubFail.code, 'PUBLISH_OUTCOME_UNCERTAIN')
  const dep = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, true, dep.message)
  assert.equal(dep.value.state, 'verified')
  // publish still uncertain, never verified.
  const store = openReleaseDeployStore(path.join(env.stateDir, 'release-deploy-records.json'))
  assert.equal(store.findVerified({ repoKey: REPO, issueKey: MAIN_KEY, action: 'publish', target: TARGET, candidateCommit: CANDIDATE }), null)
  assert.ok(store.findVerified({ repoKey: REPO, issueKey: MAIN_KEY, action: 'deploy', target: ENV, candidateCommit: CANDIDATE }))
})

test('original issue body is re-read live for each execution; body edits changing/removing the requirement are honoured', async t => {
  const env = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'full', { action: 'deploy' })
    },
  })
  env.doubles.options.liveBody = '仅报告，不要求发布或部署。\n'
  const pub = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, false)
  assert.equal(pub.code, 'PUBLISH_NOT_REQUIRED_BY_ISSUE')
  assert.equal(env.doubles.calls.publish.length, 0)
  // live body now requires publish to a different target -> mismatch with requested target.
  env.doubles.options.liveBody = '发布: release\n'
  const mismatch = await env.run('hive_publish_release', publishArgs())
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, 'RELEASE_TARGET_MISMATCH')
  assert.equal(env.doubles.calls.publish.length, 0)
  // non-main session is refused before anything else.
  const outsider = await env.run('hive_publish_release', publishArgs({ main: 'acme-org/repo-1#999' }))
  assert.equal(outsider.ok, false)
})


test('model mode: each action is judged independently by the model authorizer; publish model allow never approves deploy', async t => {
  const env = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'model', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'manual', { action: 'deploy' })
    },
  })
  // model returns allow for publish only; deploy manual has no approval -> missing
  env.doubles.options.modelDecision = { publish: 'allow', deploy: 'deny' }
  const pub = await env.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, true, pub.message)
  assert.equal(pub.value.approval.mode, 'model')
  assert.equal(env.doubles.modelCalls.length, 1)
  assert.equal(env.doubles.modelCalls[0].action, 'publish')

  const dep = await env.run('hive_deploy_release', deployArgs())
  assert.equal(dep.ok, false)
  assert.equal(dep.code, 'DEPLOY_APPROVAL_MISSING')
  assert.equal(env.doubles.calls.deploy.length, 0)

  // model deny for publish forbids execution with zero writes
  const env2 = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'model', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'model', { action: 'deploy' })
    },
  })
  env2.doubles.options.modelDecision = { publish: 'deny', deploy: 'uncertain' }
  const pubDeny = await env2.run('hive_publish_release', publishArgs())
  assert.equal(pubDeny.ok, false)
  assert.equal(pubDeny.code, 'PUBLISH_DENIED_BY_MODEL')
  const depUncertain = await env2.run('hive_deploy_release', deployArgs())
  assert.equal(depUncertain.ok, false)
  assert.equal(depUncertain.code, 'DEPLOY_MODEL_UNCERTAIN')
  assert.equal(env2.doubles.calls.publish.length + env2.doubles.calls.deploy.length, 0)
  // model allow for deploy does run deploy
  env2.doubles.options.modelDecision = { deploy: 'allow' }
  const depAllow = await env2.run('hive_deploy_release', deployArgs())
  assert.equal(depAllow.ok, true, depAllow.message)
})

test('manual native approval candidate must equal requested candidate SHA; mismatch writes zero times', async t => {
  const env = createEnv(t)
  env.setTurn('批准发布 repo=' + REPO + ' target=' + TARGET + ' candidate=' + 'f'.repeat(40))
  const r = await env.run('hive_publish_release', publishArgs())
  assert.equal(r.ok, false)
  assert.equal(r.code, 'RELEASE_APPROVAL_MISMATCH')
  assert.equal(env.doubles.calls.publish.length, 0)
})

test('publish never guesses branch name as tag: original issue without explicit tag fails closed with zero writes', async t => {
  const env = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'publish' }) })
  env.doubles.options.liveBody = '交付完成后要求发布 Release。\n'
  const r1 = await env.run('hive_publish_release', publishArgs())
  assert.equal(r1.ok, false)
  assert.equal(r1.code, 'PUBLISH_TAG_UNRESOLVED')
  const r2 = await env.run('hive_publish_release', publishArgs({ tag: 'main' }))
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'PUBLISH_TAG_UNRESOLVED')
  assert.equal(env.doubles.calls.publish.length, 0)
})

test('publish verifies the tag real commit after write; tag pointing elsewhere after write is never confirmed', async t => {
  const env = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'publish' }) })
  const okRun = await env.run('hive_publish_release', publishArgs())
  assert.equal(okRun.ok, true, okRun.message)
  assert.equal(okRun.value.receipt.tag, TAG)
  assert.equal(okRun.value.receipt.branch, TARGET)
  assert.equal(okRun.value.receipt.commit, CANDIDATE)

  // Separate repo/issue or fresh env with moved tag after publish:
  const env2 = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'publish' }) })
  env2.doubles.options.publishBehavior = 'moved-tag'
  const moved = await env2.run('hive_publish_release', publishArgs())
  assert.equal(moved.ok, false)
  assert.equal(moved.code, 'PUBLISH_RECEIPT_UNVERIFIED')
  const store = openReleaseDeployStore(path.join(env2.stateDir, 'release-deploy-records.json'))
  assert.equal(store.findVerified({ repoKey: REPO, issueKey: MAIN_KEY, action: 'publish', target: TAG, candidateCommit: CANDIDATE }), null)
  assert.ok(store.list().some(r => r.action === 'publish' && r.status === 'uncertain'))
})

test('concurrent identical publish and deploy calls coalesce into a single external write', async t => {
  const env = createEnv(t, {
    policy: store => {
      store.setMode({ scope: 'global' }, 'full', { action: 'publish' })
      store.setMode({ scope: 'global' }, 'full', { action: 'deploy' })
    },
    options: { delayPublish: true, delayDeploy: true },
  })
  const [p1, p2] = await Promise.all([
    env.run('hive_publish_release', publishArgs()),
    env.run('hive_publish_release', publishArgs()),
  ])
  assert.equal(p1.ok, true, p1.message)
  assert.equal(p2.ok, true, p2.message)
  assert.equal(env.doubles.calls.publish.length, 1, 'concurrent publishes must only write once')

  const [d1, d2] = await Promise.all([
    env.run('hive_deploy_release', deployArgs()),
    env.run('hive_deploy_release', deployArgs()),
  ])
  assert.equal(d1.ok, true, d1.message)
  assert.equal(d2.ok, true, d2.message)
  assert.equal(env.doubles.calls.deploy.length, 1, 'concurrent deploys must only write once')

  const store = openReleaseDeployStore(path.join(env.stateDir, 'release-deploy-records.json'))
  assert.equal(store.list().length, 2)
})

test('#216 真实注册核档工具复用主管与工作区权限，拒绝外部会话、跨空间调用和迭代 scope 降级', async t => {
  const env = createEnv(t, {
    planItems: [
      { key: MAIN_KEY, role: 'root', included: true },
      { key: REPO + '#11', role: 'child', included: true, cancelled: false, repoKey: REPO, number: 11 },
    ],
  })
  const tool = env.tools.get('hive_read_delivery_readiness')
  const call = async (args, agent) => { try { return { ok: true, value: await tool.execute(args, { agent }) } } catch (error) { return { ok: false, code: error.code ?? null, message: error.message } } }
  const manager = await call({ main: MAIN_REF }, env.agent)
  assert.equal(manager.ok, true, manager.message); assert.equal(manager.value.scope, 'iteration')
  const downgrade = await call({ main: MAIN_REF, scope: 'single' }, env.agent)
  assert.equal(downgrade.ok, false); assert.equal(downgrade.code, 'DELIVERY_READINESS_SCOPE_DOWNGRADE')
  const memberAgent = { session: { id: 'workspace-member', header: { id: 'workspace-member', cwd: env.workspace.path } } }
  env.workspace.sessionIds.push('workspace-member')
  const member = await call({ main: MAIN_REF }, memberAgent)
  assert.equal(member.ok, true, member.message); assert.equal(member.value.scope, 'iteration')
  const outsider = await call({ main: MAIN_REF }, { session: { id: 'other-space-manager', header: { id: 'other-space-manager', cwd: '/tmp' } } })
  assert.equal(outsider.ok, false); assert.equal(outsider.code, 'SPACE_ACCESS_DENIED')
  const subagent = await call({ main: MAIN_REF }, { session: { id: 'sub', header: { id: 'sub', cwd: env.workspace.path, origin: 'subagent', parentSession: MAIN } } })
  assert.equal(subagent.ok, false); assert.equal(subagent.code, 'MAIN_SESSION_REQUIRED')
  // A direct issue reference cannot be redirected to another space: only the bound issue's own space is looked up.
  const missing = await call({ main: 'acme-org/other#1' }, env.agent)
  assert.equal(missing.ok, false)
})

test('#216 真实注册核档工具按空间隔离必要记录：旧空间已核实记录不能掩盖本空间当前待补', async t => {
  const seed = ({ stateDir, space }) => {
    const store = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
    const make = (workKey, spaceId, node, status) => ({ workKey, spaceId, issueKey: MAIN_KEY, ref: { key: MAIN_KEY, repoKey: REPO }, node, role: node === 'review' ? 'reviewer' : 'executor', kind: node, status, title: 'fixture', summary: 'fixture', markdown: 'ghost-hive-work-record v1 issue=' + MAIN_KEY + '\n' + status, gap: status === 'verified' ? null : { code: 'github-unavailable', message: '当前空间必要评论待写。' }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' })
    store.save(make('wr-1111111111111111', 'space-old', 'execution', 'verified'))
    store.save(make('wr-2222222222222222', 'space-old', 'review', 'verified'))
    store.save(make('wr-3333333333333333', space.id, 'execution', 'deferred'))
    store.save(make('wr-4444444444444444', space.id, 'review', 'verified'))
  }
  const env = createEnv(t, { seed })
  const result = await env.run('hive_read_delivery_readiness', { main: MAIN_REF, scope: 'single' })
  assert.equal(result.ok, true, result.message)
  const pending = result.value.pending.filter(item => item.kind === 'work-record')
  assert.deepEqual(pending.map(item => [item.node, item.status]), [['execution', 'deferred']])
  assert.match(pending[0].gap, /待写/)
  assert.equal(result.value.preMerge.ready, false)
})
test('end-to-end via real tool entry with the REAL gh release adapter against isolated fake gh executable', async t => {
  const { createGhReleasePublishAdapter } = await import('../plugin/dsh-ghost-hive/lib/release-deploy-adapters.js')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gh-e2e-125-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const ghPath = path.join(dir, 'gh')
  const statePath = path.join(dir, 'state.json')
  const logPath = path.join(dir, 'calls.log')
  fs.writeFileSync(ghPath, "#!/usr/bin/env node\nimport fs from 'node:fs'\nconst argv = process.argv.slice(2)\nconst state = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'))\nfs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(argv) + '\\n')\nconst flags = {}; const pos = []\nconst VAL = new Set([\"--repo\", \"--json\", \"--target\", \"--title\", \"--notes\", \"--hostname\"])\nfor (let i = 0; i < argv.length; i++) { if (VAL.has(argv[i])) flags[argv[i]] = argv[++i]; else if (argv[i].startsWith(\"-\")) flags[argv[i]] = true; else pos.push(argv[i]) }\nfunction save() { fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(state)) }\nif (pos[0] === 'api') {\n  const ep = pos[1]; const m = /^repos\\/([^/]+)\\/([^/]+)\\/git\\/ref\\/(heads|tags)\\/(.+)$/.exec(ep);\n  if (!m) { process.stderr.write('Not Found HTTP 404'); process.exit(1) }\n  const repoKey = flags['--hostname'] + '/' + m[1] + '/' + m[2]; const r = state.repos[repoKey];\n  if (!r) { process.stderr.write('Not Found HTTP 404'); process.exit(1) }\n  const name = decodeURIComponent(m[4]);\n  if (m[3] === 'heads') { process.stdout.write(JSON.stringify({ object: { type: 'commit', sha: r.branches[name] } })) }\n  else { const tg = r.tags[name]; if (!tg) { process.stderr.write('HTTP 404 Not Found'); process.exit(1) } process.stdout.write(JSON.stringify({ object: { type: 'commit', sha: tg } })) }\n  process.exit(0)\n}\nif (pos[0] === 'release' && pos[1] === 'view') {\n  const repo = state.repos[flags['--repo']]; const rel = repo.releases[pos[2]];\n  if (!rel) { process.stderr.write('release not found'); process.exit(1) }\n  process.stdout.write(JSON.stringify(rel)); process.exit(0)\n}\nif (pos[0] === 'release' && pos[1] === 'create') {\n  const tg = pos[2]; if (!tg) { process.stderr.write('tag required'); process.exit(1) }\n  const repo = state.repos[flags['--repo']];\n  repo.tags[tg] = flags['--target'];\n  const id = 701; const url = 'https://example.invalid/releases/' + tg;\n  repo.releases[tg] = { databaseId: id, url, tagName: tg, isDraft: false, targetCommitish: 'main' };\n  save(); process.stdout.write(url + '\\n'); process.exit(0)\n}\nprocess.exit(1)" + '\n', { mode: 0o755 })
  fs.chmodSync(ghPath, 0o755)
  fs.writeFileSync(logPath, '')
  fs.writeFileSync(statePath, JSON.stringify({ repos: { [REPO]: { defaultBranch: TARGET, branches: { [TARGET]: CANDIDATE }, tags: {}, releases: {} } } }))
  const envVars = { ...process.env, FAKE_GH_STATE: statePath, FAKE_GH_LOG: logPath }
  const d = createDoubles()
  d.publish = createGhReleasePublishAdapter({ exec: execFileAsync, ghPath, env: envVars })
  const envObj = createEnv(t, { policy: store => store.setMode({ scope: 'global' }, 'full', { action: 'publish' }), doubles: d })
  const pub = await envObj.run('hive_publish_release', publishArgs())
  assert.equal(pub.ok, true, pub.code + ' ' + JSON.stringify(pub))
  assert.equal(pub.value.state, 'verified')
  assert.equal(pub.value.receipt.tag, TAG)
  assert.equal(pub.value.receipt.commit, CANDIDATE)
  const after = JSON.parse(fs.readFileSync(statePath, 'utf8')).repos[REPO]
  assert.equal(after.tags[TAG], CANDIDATE, 'tag ref must point to candidate commit')
  assert.equal(after.releases[TAG].tagName, TAG)
  const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const createCall = calls.find(c => c[0] === 'release' && c[1] === 'create')
  assert.equal(createCall[2], TAG, 'release created with tag, not branch')
  for (const c of calls.filter(c => c[0] === 'api')) {
    assert.ok(c[1].startsWith('repos/acme-org/repo-1/'), 'api endpoint must be owner/repo without host: ' + c[1])
  }
})
