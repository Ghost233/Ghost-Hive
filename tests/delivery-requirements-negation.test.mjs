// Ghost-Hive #184 follow-up: negation and functional-spec counterexamples for delivery parser.
// Synthetic data only; offline local Git repository, local gh stub and stubbed issue/merge adapters.
import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({ resolve(specifier, context, nextResolve) { if (specifier.startsWith('@deepseek-ai/')) { try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) } } return nextResolve(specifier, context) } })

const { parseDeliveryRequirements } = await import('../plugin/dsh-ghost-hive/lib/delivery-requirements.js')
const { verifyRepoAcceptance, resolveRepoRequirements } = await import('../plugin/dsh-ghost-hive/lib/main-acceptance.js')
const { openHiveStore } = await import('../plugin/dsh-ghost-hive/lib/store.js')
const { openIntakeStore } = await import('../plugin/dsh-ghost-hive/lib/intake-store.js')
const { openFinalCandidateStore } = await import('../plugin/dsh-ghost-hive/lib/final-candidate-store.js')
const { openMainSettleStore } = await import('../plugin/dsh-ghost-hive/lib/main-settle-store.js')
const { openReleaseDeployStore } = await import('../plugin/dsh-ghost-hive/lib/release-deploy.js')
const { openStartAuthorizationStore } = await import('../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js')
const { parseIssueReference } = await import('../plugin/dsh-ghost-hive/lib/github-issue.js')
const { apply: applyPlugin } = await import('../plugin/dsh-ghost-hive/index.js')

const MAIN = 'session-main'
const REPO = 'github.com/acme-org/service'
const MAIN_KEY = REPO + '#60'
const MAIN_REF = 'acme-org/service#60'
const CHILD_KEY = REPO + '#61'
const CANDIDATE = 'a'.repeat(40)
const TARGET = 'dev'
const T1 = 'b'.repeat(40)
const T2 = 'd'.repeat(40)
const NOW = '2026-12-26T00:00:00.000Z'

// Real body of Ghost233/Ghost-Hive#143 (独立调研交付) from original registration.
const ISSUE_143_BODY = [
  '## 父项',
  '',
  'M8 审查、集成与正式交付 #192（统一规格 #184）',
  '',
  '## 要构建什么',
  '',
  '本仓调研以可核实报告交付，无需代码 PR，保留独立的对外发布权限。',
  '',
  '## 验收标准',
  '',
  '- [ ] 本仓原接管会话可交付可核实的调研结果，无需代码 PR。',
  '- [ ] 其他仓不得代交，缺少可核实依据不得宣告完成。',
].join('\n')

test('negation: bare merge negations never become merge-required or explicit merge (zh/en)', () => {
  const phrases = [
    '不要直接合入', '禁止直接合入', '无需直接合入', '不需要直接合入', '不得直接合入', '暂不直接合入',
    '不要直接合并', '不允许直接合入', '无需将代码直接合入', '不要求直接正式合入',
    '不要 直接 合入', '禁止直接合入的任务保持开启', 'Do not merge this PR',
    'Do not merge directly', "Don't merge directly", 'Never merge directly', 'Must not be merged',
    'No direct merge', 'No merge required', 'No need to merge',
  ]
  for (const text of phrases) {
    const r = parseDeliveryRequirements(text)
    assert.equal(r.merge.required, false, text + ' merge.required')
    assert.notEqual(r.deliverable, 'merge', text + ' deliverable')
    assert.notEqual(r.explicitDeliverable, 'merge', text + ' explicitDeliverable')
    assert.equal(r.report.required, false, text + ' does not request a report')
    assert.equal(r.cues.merge, false, text + ' cues.merge')
  }
})

test('negation: merge negation narrows to PR or report only when PR/report is positively required', () => {
  for (const text of ['不要直接合入，只需提交 PR', '无需直接合入，仅需 PR，不要求发布或部署。', 'Do not merge directly; submit a PR only.', 'PR only; do not merge directly.', 'Open a pull request without merging.']) {
    const r = parseDeliveryRequirements(text)
    assert.equal(r.deliverable, 'pr', text)
    assert.equal(r.explicitDeliverable, 'pr', text)
    assert.equal(r.pr.required, true, text)
    assert.equal(r.merge.required, false, text)
  }
  for (const text of ['禁止直接合入，只需交付调研报告', '不要直接合入，交付调研报告。', '无需 PR，也不要直接合入，交付调研报告']) {
    const r = parseDeliveryRequirements(text)
    assert.equal(r.deliverable, 'report', text)
    assert.equal(r.report.required, true, text)
    assert.equal(r.merge.required, false, text)
    assert.equal(r.pr.required, false, text)
  }
})

test('negation: negation is bounded and never hides a separate explicit formal merge clause', () => {
  for (const text of [
    '文档只需 PR，服务必须正式合入。',
    '本单无需代码变更，但完成后必须正式合入。',
    '无需代码变更；仍需正式合入目标分支。',
    '本单无需代码 PR，完成后需要正式合入。',
    '不要直接合入 dev，但完成后必须正式合入 release',
    'Do not merge directly into dev; the change must be merged into release after review.',
    'The issue must be merged into main after CI passes.',
    'Formal merge is required.',
    'Must be formally merged.',
  ]) {
    const r = parseDeliveryRequirements(text)
    assert.equal(r.merge.required, true, text)
    assert.equal(r.deliverable, 'merge', text)
  }
  // Fenced code examples are still excluded.
  assert.equal(parseDeliveryRequirements('```\n不要直接合入\n```\n完成后必须正式合入。').deliverable, 'merge')
  assert.equal(parseDeliveryRequirements('```\n完成后必须正式合入\n```\n仅需调研报告，不要求合入。').deliverable, 'report')
})

test('a feature specification about research reports does not itself request a report', () => {
  const r = parseDeliveryRequirements(ISSUE_143_BODY)
  assert.equal(r.report.required, false)
  assert.equal(r.explicitDeliverable, null)
  assert.equal(r.pr.required, false)
  assert.equal(r.merge.required, false)
  assert.equal(parseDeliveryRequirements('向已接管的无代码调研工单交付可核对的报告和证据。').report.required, true)
  assert.equal(parseDeliveryRequirements('Deliver a research report only; no code PR is required.').report.required, true)
  assert.equal(parseDeliveryRequirements('Deliver a research report only; no code PR is required.').pr.required, false)
})

test('functional spec: 无需代码 PR alone neither triggers report-only nor defaults to merge approval', () => {
  for (const text of [
    '功能规格：本功能支持本地预览，无需代码 PR。',
    '本功能无需代码 PR 即可本地体验。',
    '## 功能描述\n用户无需代码 PR 即可查看报表和导出报告。',
    'This feature runs locally without a code PR; no code PR is required.',
  ]) {
    const r = parseDeliveryRequirements(text)
    assert.equal(r.cues.noCode, false, text + ' noCode')
    assert.equal(r.report.required, false, text + ' report.required')
    assert.equal(r.merge.required, false, text + ' merge.required')
    assert.equal(r.pr.required, false, text + ' pr.required')
    assert.notEqual(r.deliverable, 'report', text + ' deliverable')
    assert.notEqual(r.deliverable, 'merge', text + ' deliverable')
    assert.equal(r.explicitDeliverable, null, text + ' explicitDeliverable')
  }
  // Plain unspecified implementation prose keeps its pre-existing default level.
  const plain = parseDeliveryRequirements('实现并交付计划功能。')
  assert.equal(plain.deliverable, 'merge')
  assert.equal(plain.explicitDeliverable, null)
})

function turnEvents(sessionId, text, seq = 10) {
  return [
    { type: 'turn/start', seq: seq - 1, time: 1000 + seq - 1, data: { sessionId } },
    { type: 'user/message', seq, time: 1000 + seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
}

function makeEnv(t, { bodies = {}, extraChildren = [], childDeliveries = null, mutateIntakes = null, candidate = null, delivered = null, researchState = 'not-posted', prState = 'open', ownerSession = null, crossRepo = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-184-parser-'))
  const prevPath = process.env.PATH
  const prevHome = process.env.HOME
  const prevGhConfig = process.env.GH_CONFIG_DIR
  const prevGhToken = process.env.GH_TOKEN
  t.after(() => {
    process.env.PATH = prevPath
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevGhConfig === undefined) delete process.env.GH_CONFIG_DIR; else process.env.GH_CONFIG_DIR = prevGhConfig
    if (prevGhToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = prevGhToken
    fs.rmSync(root, { recursive: true, force: true })
  })
  const homeDir = path.join(root, 'home'); const binDir = path.join(root, 'bin')
  fs.mkdirSync(homeDir, { recursive: true }); fs.mkdirSync(binDir, { recursive: true })
  // Local gh stub fails loudly if anything attempts an unstubbed network/auth call.
  fs.writeFileSync(path.join(binDir, 'gh'), '#!/bin/sh\necho "offline gh stub invoked: $*" >> "' + path.join(root, 'gh-calls.log') + '"\nexit 1\n', { mode: 0o755 })
  process.env.PATH = binDir + path.delimiter + prevPath
  process.env.HOME = homeDir
  process.env.GH_CONFIG_DIR = path.join(homeDir, '.config', 'gh')
  delete process.env.GH_TOKEN

  const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir, { recursive: true })
  const wsDir = path.join(root, 'ws'); fs.mkdirSync(wsDir, { recursive: true })
  // Offline local Git fixture with real branches and commits (no remote fetch/push).
  const git = args => execFileSync('git', args, { cwd: wsDir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(homeDir, 'gitconfig'), GIT_TERMINAL_PROMPT: '0' } }).trim()
  git(['init', '-q', '-b', TARGET])
  git(['config', 'user.name', 'Offline Fixture'])
  git(['config', 'user.email', 'fixture@example.invalid'])
  fs.writeFileSync(path.join(wsDir, 'module.js'), 'export const v = 1\n')
  git(['add', 'module.js']); git(['commit', '-q', '-m', 'base'])
  const baseSha = git(['rev-parse', 'HEAD'])
  git(['checkout', '-q', '-b', 'dev-final'])
  fs.writeFileSync(path.join(wsDir, 'module.js'), 'export const v = 2\n')
  git(['add', 'module.js']); git(['commit', '-q', '-m', 'candidate'])
  const localHead = git(['rev-parse', 'HEAD'])
  assert.notEqual(localHead, baseSha)
  git(['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'])

  const workspace = { id: 'ws-1', path: wsDir, title: 'ws-1', sessionIds: ownerSession ? [MAIN, ownerSession] : [MAIN] }
  const workspaceRegistry = { get: id => (id === workspace.id ? workspace : undefined), list: () => [workspace] }
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Project', multiRepoMode: crossRepo })
  store.bindWorkspace({ spaceId: space.id, workspace, repoFacts: { repoName: 'service', gitRoot: wsDir, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'service', url: 'https://github.com/acme-org/service.git' }, account: { login: 'bot', status: 'verified' }, devBranch: { name: TARGET } }, displayName: 'service' })
  if (ownerSession) store.setOwnerSession({ spaceId: space.id, sessionId: ownerSession, workspaceId: workspace.id })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const mainBody = bodies.main ?? '完成后需要正式合入，不要求部署。'
  const mainIssue = { number: 60, title: '主单', bodyExcerpt: mainBody, bodyTruncated: false, state: 'OPEN', labels: [], url: 'https://github.com/acme-org/service/issues/60', author: 'owner', updatedAt: NOW }
  intakeStore.takeOver({ space: store.getSpace(space.id), ref: parseIssueReference(MAIN_REF), issue: mainIssue, sessionId: MAIN, startRequested: true, claimMainSession: true })
  {
    const file = path.join(stateDir, 'intakes.json')
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    const main = doc.intakes[0]
    main.plan = { version: 1, truncated: false, items: [{ key: MAIN_KEY, role: 'root', included: true, cancelled: false, repoKey: REPO }, { key: CHILD_KEY, role: 'child', included: true, cancelled: false, repoKey: REPO, number: 61, title: '子单' }] }
    const childBody = bodies.child ?? mainBody
    const defaultPosted = (number, commentId = 1) => ({ id: 'research-' + number + '-' + commentId, digest: String(commentId).padStart(64, '0'), deliveredAt: NOW, sessionId: MAIN, model: null, markdown: '## 调研交付 ' + commentId, findings: [], pendingDecisions: [], remote: { state: 'posted', commentUrl: 'https://github.com/acme-org/service/issues/' + number + '#issuecomment-' + commentId, commentId } })
    const child = { ...structuredClone(main), id: 'intake-child-61', number: 61, url: 'https://github.com/acme-org/service/issues/61', title: '子单', bodyExcerpt: childBody, baseline: { ...structuredClone(main.baseline), title: '子单', body: childBody, bodyTruncated: false }, role: 'child', parentKey: MAIN_KEY, directParentKey: MAIN_KEY, plan: undefined, researchDeliveries: undefined }
    if (childDeliveries !== null) child.researchDeliveries = childDeliveries
    else if (researchState) child.researchDeliveries = [{ ...defaultPosted(61), remote: researchState === 'posted' ? { state: 'posted', commentUrl: 'https://github.com/acme-org/service/issues/61#issuecomment-1', commentId: 1 } : { state: researchState } }]
    doc.intakes.push(child)
    for (const extra of extraChildren) {
      const extraBody = extra.body ?? '完成后需要正式合入，不要求发布或部署。'
      main.plan.items.push({ key: REPO + '#' + extra.number, role: 'child', included: true, cancelled: false, repoKey: REPO, number: extra.number, title: extra.title ?? ('子单' + extra.number) })
      doc.intakes.push({ ...structuredClone(main), id: 'intake-child-' + extra.number, number: extra.number, url: 'https://github.com/acme-org/service/issues/' + extra.number, title: extra.title ?? ('子单' + extra.number), bodyExcerpt: extraBody, baseline: { ...structuredClone(main.baseline), title: extra.title ?? ('子单' + extra.number), body: extraBody, bodyTruncated: false }, role: 'child', parentKey: MAIN_KEY, directParentKey: MAIN_KEY, plan: undefined, researchDeliveries: extra.researchDeliveries })
    }
    if (typeof mutateIntakes === 'function') mutateIntakes(doc)
    fs.writeFileSync(file, JSON.stringify(doc, null, 2))
  }
  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  const candidateStore = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))
  if (candidate !== null) {
    candidateStore.register({
      spaceId: space.id, mainKey: REPO, mainNumber: 60, repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service',
      iterationId: 'iteration-fixture', integrationBranch: 'dev-acme--org-service-60', headBranch: 'dev-final', targetBranch: TARGET,
      headCommit: localHead, integrationHead: localHead, targetBaseCommit: baseSha, targetTip: baseSha, scene: { kind: 'fixture' },
      sources: [{ issueKey: CHILD_KEY, number: 61, executionId: 'exec-61', reviewId: 'review-61', executionPrId: 'execpr-61', integrationMergeId: 'merge-61', candidateCommit: localHead, mergeCommit: localHead, changedFiles: ['module.js'], checks: { rerun: [], reused: [{ command: 'true' }] }, review: { round: 1, verdict: 'pass', tests: [{ command: 'true' }] }, settled: true }],
      drift: { changed: false, advancedFiles: [], conflicted: false, resolvedCommit: null }, verification: { reused: [{ command: 'true' }], rerun: [] }, joint: { expectations: [], complete: true }, gaps: [], risks: [], complete: true, status: 'prepared',
      pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, prReadback: null, history: [], bodySync: 'synced', pendingBody: null, pendingPush: null, planFingerprint: 'fixture', lastError: null, attempts: 1, lastWritePhase: null,
    })
  }
  const mainStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  if (delivered) {
    const rec = mainStore.approve({ spaceId: space.id, mainKey: REPO, mainNumber: 60, repoKey: REPO, candidateId: 'final-candidate-1', pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, approval: { candidateCommit: localHead, targetBranch: TARGET, approvedBy: 'bot', approvedAt: NOW, instruction: '批准交付', source: { kind: 'native-user-turn', sessionId: MAIN, seq: 9, at: NOW } }, target: { branch: TARGET, head: baseSha, verifiedAt: NOW } })
    mainStore.recordReceipt(rec.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: T2, base: baseSha, detail: 'proved' })
  }
  const rdStore = openReleaseDeployStore(path.join(stateDir, 'release-deploy-records.json'))

  const calls = { merge: 0, close: 0, readPr: 0 }
  const live = bodies
  const currentState = { state: 'open', events: [] }
  const issueAdapter = {
    authenticate: async () => ({ login: 'bot' }),
    readIntegrationState: async () => ({ containsMerge: true, parents: [baseSha, localHead], affectedPaths: [{ path: 'module.js' }], revertedPaths: [], modifiedPaths: [] }),
    readIssue: async ({ number }) => {
      const body = number === 60 ? (live.main ?? live.child) : (live[number] ?? live.child)
      const title = number === 60 ? '主单' : '子单'
      return { number, url: 'https://github.com/acme-org/service/issues/' + number, title, body: body ?? null, state: number === 60 ? currentState.state : 'open' }
    },
    readIssueEvents: async () => currentState.events,
    closeIssue: async () => { calls.close += 1; currentState.state = 'closed'; currentState.events = [{ id: '11', event: 'closed', actor: 'bot', at: NOW }]; return { number: 60, state: 'closed', closedAt: NOW } },
  }
  const mergeAdapter = {
    authenticate: async () => ({ login: 'bot' }),
    readPr: async () => { calls.readPr += 1; return { number: 1000, state: prState, merged: false, mergeable: true, base: { owner: 'acme-org', repo: 'service' }, head: { owner: 'acme-org', repo: 'service' }, baseRefName: TARGET, headRefName: 'dev-final', headSha: localHead } },
    readProtection: async () => ({}), readCheckConclusions: async () => [],
    merge: async () => { calls.merge += 1; return { merged: true, sha: localHead } },
  }
  const tools = new Map(); const noop = () => {}; const disposers = []
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch {} } })
  const sessionController = { state: async () => ({ running: false }) }
  const stubs = { tools: { register: def => tools.set(def.name, def) }, logger: { info: noop, warn: noop, error: noop, debug: noop }, workspaceRegistry, sessionController, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: { ask: async () => ({ answers: [] }) } }
  const ctx = { get: name => stubs[name], on: noop, emit: noop, workspaceRegistry, effect: factory => { const result = factory(); if (typeof result === 'function') disposers.push(result) }, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_d, cb) => cb(ctx) }
  applyPlugin(ctx, { stateDir, startAuthorizationStore: policyStore, settleAdapters: { issue: issueAdapter, merge: mergeAdapter } })
  let events = turnEvents(MAIN, '核实整体交付并关单')
  const agent = { session: { id: MAIN, header: { id: MAIN, cwd: wsDir }, readEvents: async () => events } }
  let ready
  async function run(name, args, sessionId = null) {
    await (ready ??= resumeManagement(tools.get('hive_lifecycle'), MAIN, wsDir))
    try {
      const who = sessionId ? { id: sessionId, session: { id: sessionId, header: { id: sessionId, cwd: wsDir }, readEvents: async () => events } } : agent
      return { ok: true, value: await tools.get(name).execute(args, { agent: who, signal: new AbortController().signal }) }
    } catch (error) { return { ok: false, code: error?.code ?? null, message: error?.message ?? String(error), error } }
  }
  return { root, wsDir, stateDir, store, space, live, intakeStore, candidateStore, policyStore, mainStore, rdStore, calls, run }
}

test('real entry: bare merge-negation child is not approved or merged by owner/manager tools', async t => {
  for (const body of ['实现功能，但不要直接合入。', '禁止直接合入。', '无需直接合入。', '本功能无需代码 PR 即可预览。']) {
    const env = makeEnv(t, { bodies: { main: '主单统一验收。', child: body }, candidate: true, researchState: 'not-posted', ownerSession: 'owner-session' })
    env.policyStore.setMode({ scope: 'global' }, 'full', { action: 'merge' })
    const reader = { readIssue: async ({ number }) => ({ number, url: 'https://github.com/acme-org/service/issues/' + number, title: number === 60 ? '主单' : '子单', body: number === 60 ? env.live.main : body }) }
    const diskIntake = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
    const trustedMain = diskIntake.getTakeover({ repoKey: REPO, number: 60 })
    const resolved = await resolveRepoRequirements({ space: env.store.getSpace(env.space.id), trusted: trustedMain, repoKey: REPO, intakeStore: diskIntake, issueReader: reader })
    assert.equal(resolved.unreadable ?? false, false, body + ': must be readable ' + JSON.stringify(resolved))
    assert.notEqual(resolved.deliverable, 'merge', body + ': resolveRepoRequirements must not resolve merge for negated merge')
    assert.equal(resolved.reason, 'requirement-ambiguous')
    const readiness = await env.run('hive_read_delivery_readiness', { main: MAIN_REF })
    assert.equal(readiness.ok, true, readiness.message)
    assert.equal(readiness.value.ready, false)
    assert.equal(readiness.value.reason, 'REQUIREMENT_AMBIGUOUS')
    const accepted = await verifyRepoAcceptance({ space: env.store.getSpace(env.space.id), trusted: trustedMain, repoKey: REPO, mainKey: MAIN_KEY, intakeStore: diskIntake, candidateStore: env.candidateStore, mainSettleStore: env.mainStore, issueReader: reader, issueAdapter: null, mergeAdapter: null })
    assert.notEqual(accepted.status, 'delivered')
    const settle = await env.run('hive_settle_main_issue', { main: MAIN_REF })
    assert.equal(settle.ok, true, settle.message)
    assert.equal(settle.value.closed, false, body + ' must not close')
    assert.equal(env.calls.merge, 0); assert.equal(env.calls.close, 0)
    const handoff = await env.run('hive_organize_repo_delivery', { main: MAIN_REF }, 'owner-session')
    assert.equal(handoff.ok, true, handoff.message)
    assert.equal(env.mainStore.list().filter(row => row.status === 'approved' || row.status === 'delivered').length, 0, body + ': zero merge approvals')
    assert.equal(env.calls.merge, 0, body + ': zero merges')
  }
})

test('real entry: functional-spec 无需代码 PR child under explicit PR main closes via PR without report or merge', async t => {
  const childSpec = '## 功能描述\n本功能无需代码 PR 即可本地预览和导出报告。'
  const env = makeEnv(t, {
    bodies: { main: '主单明确仅需 PR，不要求合入；不要求发布或部署。', child: childSpec },
    candidate: true, researchState: null,
  })
  const diskIntake = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
  const resolved = await resolveRepoRequirements({ space: env.store.getSpace(env.space.id), trusted: diskIntake.getTakeover({ repoKey: REPO, number: 60 }), repoKey: REPO, intakeStore: diskIntake, issueReader: { readIssue: async ({ number }) => ({ number, url: 'https://github.com/acme-org/service/issues/' + number, title: number === 60 ? '主单' : '子单', body: number === 60 ? env.live.main : childSpec }) } })
  assert.equal(resolved.deliverable, 'pr', JSON.stringify(resolved))
  const settled = await env.run('hive_settle_main_issue', { main: MAIN_REF })
  const readiness = await env.run('hive_read_delivery_readiness', { main: MAIN_REF })
  assert.equal(readiness.value.completed[0]?.action, 'pr')
  assert.equal(settled.ok, true, settled.message)
  assert.equal(settled.value.settled, true, JSON.stringify(settled.value))
  assert.equal(settled.value.closed, true)
  assert.equal(env.calls.merge, 0)
  assert.equal(env.calls.close, 1)
})

test('master-child conflict: cross-repo untargeted main report-only vs PR-only child fails closed ambiguous', async t => {
  const OTHER = 'github.com/acme-org/worker'
  const mainBody = '只需交付调研报告，不要求合入。'
  const childBody = '子单仅需 PR，不要求合入。'
  const env = makeEnv(t, {
    bodies: { main: mainBody, child: childBody },
    candidate: true, researchState: 'posted',
    mutateIntakes: doc => {
      const main = doc.intakes[0]
      main.plan.items.push({ key: OTHER + '#71', role: 'child', included: true, cancelled: false, repoKey: OTHER, number: 71, title: 'worker 子单' })
      const workerBody = '子单仅需 PR，不要求合入。'
      doc.intakes.push({ ...structuredClone(main), id: 'intake-worker-71', number: 71, repoKey: OTHER, owner: 'acme-org', repo: 'worker', url: 'https://github.com/acme-org/worker/issues/71', title: 'worker 子单', bodyExcerpt: workerBody, baseline: { ...structuredClone(main.baseline), title: 'worker 子单', body: workerBody, bodyTruncated: false }, role: 'child', parentKey: MAIN_KEY, directParentKey: MAIN_KEY, plan: undefined })
    },
  })
  const wPath = path.join(env.root, 'ws-worker')
  fs.mkdirSync(wPath, { recursive: true })
  const baseSpace = env.store.getSpace(env.space.id)
  const workerRepo = { workspaceId: 'ws-worker', workspacePath: wPath, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'worker', url: 'https://github.com/acme-org/worker.git' }, account: { login: 'bot', status: 'verified' }, devBranch: { name: TARGET } }
  const crossSpace = { ...baseSpace, multiRepoMode: true, coordinationRepo: baseSpace.repo, businessRepos: [workerRepo] }
  const freshIntake = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
  const issueReader = { readIssue: async ({ number }) => ({ number, url: (number === 71 ? 'https://github.com/acme-org/worker/issues/' + number : 'https://github.com/acme-org/service/issues/' + number), title: number === 60 ? '主单' : (number === 71 ? 'worker 子单' : '子单'), body: number === 60 ? mainBody : childBody }) }
  const trusted = freshIntake.getTakeover({ repoKey: REPO, number: 60 })
  const resolved = await resolveRepoRequirements({ space: crossSpace, trusted, repoKey: REPO, intakeStore: freshIntake, issueReader })
  assert.ok(resolved.invalid || resolved.unreadable, 'cross-repo main report-only conflicting with PR-only child must fail closed: ' + JSON.stringify(resolved))
  assert.equal(resolved.reason, 'requirement-ambiguous')
  const accepted = await verifyRepoAcceptance({ space: crossSpace, trusted, repoKey: REPO, mainKey: MAIN_KEY, intakeStore: freshIntake, candidateStore: env.candidateStore, mainSettleStore: env.mainStore, issueReader, issueAdapter: null, mergeAdapter: null })
  assert.equal(accepted.status, 'pending')
  assert.equal(env.mainStore.list().length, 0)
})

test('research fixture with 交付可核对的报告 plus 无需代码 PR stays genuine report-only', () => {
  const body = '向已接管的无代码调研工单交付可核对的报告和证据。\n- [ ] 无需代码 PR、集成分支或代码审查。'
  const r = parseDeliveryRequirements(body)
  assert.equal(r.deliverable, 'report')
  assert.equal(r.report.required, true)
  assert.equal(r.merge.required, false)
})

test('conflicting parent and child merge directives require confirmation', async t => {
  const mainBody = '完成后需要正式合入，不要求发布或部署。'
  const childBody = '实现功能，但禁止直接合入 dev。'
  const env = makeEnv(t, { bodies: { main: mainBody, child: childBody }, candidate: true })
  const freshIntake = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
  const trusted = freshIntake.getTakeover({ repoKey: REPO, number: 60 })
  const issueReader = { readIssue: async ({ number }) => ({ number, url: 'https://github.com/acme-org/service/issues/' + number, title: number === 60 ? '主单' : '子单', body: number === 60 ? mainBody : childBody }) }
  const resolved = await resolveRepoRequirements({ space: env.store.getSpace(env.space.id), trusted, repoKey: REPO, intakeStore: freshIntake, issueReader })
  assert.equal(resolved.reason, 'requirement-ambiguous', JSON.stringify(resolved))
})

test('master-child conflict: cross-repo untargeted main bare merge-negation vs child formal merge fails closed ambiguous', async t => {
  const OTHER = 'github.com/acme-org/worker'
  const mainBody = '所有业务仓不要直接合入 dev 分支。'
  const childBody = '子单完成后需要正式合入，不要求发布或部署。'
  const workerBody = 'worker 子单完成后需要正式合入。'
  const env = makeEnv(t, {
    bodies: { main: mainBody, child: childBody },
    candidate: true,
    mutateIntakes: doc => {
      const main = doc.intakes[0]
      main.plan.items.push({ key: OTHER + '#71', role: 'child', included: true, cancelled: false, repoKey: OTHER, number: 71, title: 'worker 子单' })
      doc.intakes.push({ ...structuredClone(main), id: 'intake-worker-71', number: 71, repoKey: OTHER, owner: 'acme-org', repo: 'worker', url: 'https://github.com/acme-org/worker/issues/71', title: 'worker 子单', bodyExcerpt: workerBody, baseline: { ...structuredClone(main.baseline), title: 'worker 子单', body: workerBody, bodyTruncated: false }, role: 'child', parentKey: MAIN_KEY, directParentKey: MAIN_KEY, plan: undefined })
    },
  })
  const wPath = path.join(env.root, 'ws-worker')
  fs.mkdirSync(wPath, { recursive: true })
  const baseSpace = env.store.getSpace(env.space.id)
  const workerRepo = { workspaceId: 'ws-worker', workspacePath: wPath, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'worker', url: 'https://github.com/acme-org/worker.git' }, account: { login: 'bot', status: 'verified' }, devBranch: { name: TARGET } }
  const crossSpace = { ...baseSpace, multiRepoMode: true, coordinationRepo: baseSpace.repo, businessRepos: [workerRepo] }
  const freshIntake = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
  const issueReader = { readIssue: async ({ number }) => ({ number, url: (number === 71 ? 'https://github.com/acme-org/worker/issues/' + number : 'https://github.com/acme-org/service/issues/' + number), title: number === 60 ? '主单' : (number === 71 ? 'worker 子单' : '子单'), body: number === 60 ? mainBody : (number === 71 ? workerBody : childBody) }) }
  const trusted = freshIntake.getTakeover({ repoKey: REPO, number: 60 })
  const resolved = await resolveRepoRequirements({ space: crossSpace, trusted, repoKey: REPO, intakeStore: freshIntake, issueReader })
  assert.equal(resolved.reason, 'requirement-ambiguous', JSON.stringify(resolved))
  assert.equal(resolved.invalid, true)
  const accepted = await verifyRepoAcceptance({ space: crossSpace, trusted, repoKey: REPO, mainKey: MAIN_KEY, intakeStore: freshIntake, candidateStore: env.candidateStore, mainSettleStore: env.mainStore, issueReader, issueAdapter: null, mergeAdapter: null })
  assert.notEqual(accepted.status, 'delivered')
  assert.equal(env.mainStore.list().length, 0)
  assert.equal(env.calls.merge, 0)
})
