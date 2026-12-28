// #183 (M8 / #184): manager verifies whole delivery against original requirements
// and real evidence for report / PR / formal merge / publish / deploy; partial or
// unapproved required actions keep the main issue open. All remote effects are local stubs.
import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({ resolve(specifier, context, nextResolve) { if (specifier.startsWith('@deepseek-ai/')) { try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) } } return nextResolve(specifier, context) } })

const { parseDeliveryRequirements } = await import('../plugin/dsh-ghost-hive/lib/delivery-requirements.js')
import { verifyRepoAcceptance, resolveRepoRequirements } from '../plugin/dsh-ghost-hive/lib/main-acceptance.js'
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

test('#183 requirement parser: report, PR and formal merge are separate from publish/deploy', () => {
  assert.equal(parseDeliveryRequirements('完成后需要正式合入并部署到 production 环境。').deliverable, 'merge')
  assert.equal(parseDeliveryRequirements('本单仅需 PR，不要求合入。\n不要求发布或部署。').deliverable, 'pr')
  assert.equal(parseDeliveryRequirements('只提交 PR 即可，无需合入').deliverable, 'pr')
  assert.equal(parseDeliveryRequirements('仅需调研报告，无代码变更，无需 PR。').deliverable, 'report')
  assert.equal(parseDeliveryRequirements('只要求报告，不要求合入或部署。').deliverable, 'report')
  const report = parseDeliveryRequirements('仅报告，不要求发布或部署。')
  assert.equal(report.publish.required, false); assert.equal(report.deploy.required, false)
  const dep = parseDeliveryRequirements('完成后需要正式合入并部署到 production 环境。')
  assert.deepEqual(dep.deploy, { required: true, target: 'production' })
  // Acceptance/meta prose in a real specification must not downgrade a formal merge issue.
  const meta = parseDeliveryRequirements('主管逐项核实原需求。\n只要求报告或 PR 的任务不追加合入或部署条件。\n分别验证仅需报告、PR 和要求正式合入的任务。')
  assert.equal(meta.deliverable, 'merge')
  const metaDeploy = parseDeliveryRequirements('报告、PR、正式合入分别验证。要求部署且仍待批准时不得关闭。')
  assert.equal(metaDeploy.deploy.required, false)
})

function turnEvents(sessionId, text, seq = 10) {
  return [
    { type: 'turn/start', seq: seq - 1, time: 1000 + seq - 1, data: { sessionId } },
    { type: 'user/message', seq, time: 1000 + seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
}

function makeEnv(t, { bodies = {}, extraChildren = [], childDeliveries = null, mutateIntakes = null, beforePlugin = null, candidate = null, delivered = null, deployRecord = null, researchState = 'posted', prState = 'open', ownerSession = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-183-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir, { recursive: true })
  const wsDir = path.join(root, 'ws'); fs.mkdirSync(wsDir, { recursive: true })
  const workspace = { id: 'ws-1', path: wsDir, title: 'ws-1', sessionIds: ownerSession ? [MAIN, ownerSession] : [MAIN] }
  const workspaceRegistry = { get: id => (id === workspace.id ? workspace : undefined), list: () => [workspace] }
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Project', multiRepoMode: false })
  store.bindWorkspace({ spaceId: space.id, workspace, repoFacts: { repoName: 'service', gitRoot: wsDir, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'service', url: 'https://github.com/acme-org/service.git' }, account: { login: 'bot', status: 'verified' }, devBranch: { name: TARGET } }, displayName: 'service' })
  if (ownerSession) store.setOwnerSession({ spaceId: space.id, sessionId: ownerSession, workspaceId: workspace.id })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const mainIssue = { number: 60, title: '主单', bodyExcerpt: bodies.main ?? '完成后正式交付。', bodyTruncated: false, state: 'OPEN', labels: [], url: 'https://github.com/acme-org/service/issues/60', author: 'owner', updatedAt: NOW }
  intakeStore.takeOver({ space: store.getSpace(space.id), ref: parseIssueReference(MAIN_REF), issue: mainIssue, sessionId: MAIN, startRequested: true, claimMainSession: true })
  {
    const file = path.join(stateDir, 'intakes.json')
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    const main = doc.intakes[0]
    main.plan = { version: 1, truncated: false, items: [{ key: MAIN_KEY, role: 'root', included: true, cancelled: false, repoKey: REPO }, { key: CHILD_KEY, role: 'child', included: true, cancelled: false, repoKey: REPO, number: 61, title: '子单' }] }
    const childBody = bodies.child ?? bodies.main ?? '完成后正式交付。'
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
      headCommit: CANDIDATE, integrationHead: CANDIDATE, targetBaseCommit: T1, targetTip: T1, scene: { kind: 'fixture' },
      sources: [{ issueKey: CHILD_KEY, number: 61, executionId: 'exec-61', reviewId: 'review-61', executionPrId: 'execpr-61', integrationMergeId: 'merge-61', candidateCommit: CANDIDATE, mergeCommit: CANDIDATE, changedFiles: ['module.js'], checks: { rerun: [], reused: [{ command: 'true' }] }, review: { round: 1, verdict: 'pass', tests: [{ command: 'true' }] }, settled: true }],
      drift: { changed: false, advancedFiles: [], conflicted: false, resolvedCommit: null }, verification: { reused: [{ command: 'true' }], rerun: [] }, joint: { expectations: [], complete: true }, gaps: [], risks: [], complete: true, status: 'prepared',
      pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, prReadback: null, history: [], bodySync: 'synced', pendingBody: null, pendingPush: null, planFingerprint: 'fixture', lastError: null, attempts: 1, lastWritePhase: null,
    })
  }
  const mainStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  if (delivered) {
    const rec = mainStore.approve({ spaceId: space.id, mainKey: REPO, mainNumber: 60, repoKey: REPO, candidateId: 'final-candidate-1', pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, approval: { candidateCommit: CANDIDATE, targetBranch: TARGET, approvedBy: 'bot', approvedAt: NOW, instruction: '批准交付', source: { kind: 'native-user-turn', sessionId: MAIN, seq: 9, at: NOW } }, target: { branch: TARGET, head: T1, verifiedAt: NOW } })
    mainStore.recordReceipt(rec.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: T2, base: T1, detail: 'proved' })
  }
  const rdStore = openReleaseDeployStore(path.join(stateDir, 'release-deploy-records.json'))
  if (deployRecord) {
    const action = deployRecord.action ?? 'deploy'
    const target = deployRecord.target ?? (action === 'publish' ? 'v1.0.0' : 'production')
    const key = { repoKey: REPO, issueKey: MAIN_KEY, action, target, candidateCommit: deployRecord.candidate ?? CANDIDATE }
    const rec = rdStore.begin({ ...key, approval: deployRecord.approval ?? { source: 'preset-policy', mode: 'full', policyRevision: 1 } })
    if (deployRecord.status === 'verified') rdStore.markVerified(rec.id, { approval: rec.approval, receipt: action === 'publish'
      ? { kind: 'publish', issueKey: CHILD_KEY, repoKey: REPO, tag: target, target, branch: TARGET, candidateCommit: deployRecord.candidate ?? CANDIDATE, commit: deployRecord.candidate ?? CANDIDATE, releaseId: 'rel-1', releaseUrl: 'https://github.example.invalid/releases/tag/' + target, url: 'https://github.example.invalid/releases/tag/' + target, verifiedAt: NOW }
      : { kind: 'deploy', issueKey: CHILD_KEY, repoKey: REPO, target: TARGET, environment: target, candidateCommit: deployRecord.candidate ?? CANDIDATE, deploymentId: 'dep-1', url: 'https://deploy.example.invalid/dep-1', verifiedAt: NOW } })
    else rdStore.markUncertain(rec.id, { code: 'DEPLOY_OUTCOME_UNCERTAIN', detail: 'pending' })
    if (deployRecord.recordPatch || deployRecord.receiptPatch) {
      const rdFile = path.join(stateDir, 'release-deploy-records.json')
      const rows = JSON.parse(fs.readFileSync(rdFile, 'utf8')).map(row => row.id === rec.id ? { ...row, ...(deployRecord.recordPatch ?? {}), receipt: row.receipt ? { ...row.receipt, ...(deployRecord.receiptPatch ?? {}) } : row.receipt } : row)
      fs.writeFileSync(rdFile, JSON.stringify(rows, null, 2))
    }
  }
  const workFile = path.join(stateDir, 'work-records.json')
  if (delivered || deployRecord?.status === 'verified') {
    const records = []
    const add = (action, receiptId, issueKey = CHILD_KEY) => records.push({ workKey: 'wr-' + String(records.length + 1).padStart(16, '0'), issueKey, spaceId: space.id, ref: { key: issueKey, repoKey: REPO }, node: 'delivery', action, receiptId, status: 'verified', source: { hostAction: { success: true, action, receiptId } }, markdown: 'ghost-hive-work-record v1 issue=' + issueKey })
    if (delivered) { const rec = mainStore.list()[0]; add('merge', rec.id + ':' + T2, MAIN_KEY) }
    if (deployRecord?.status === 'verified') { const r = rdStore.list()[0]; add(r.action === 'publish' ? 'release' : 'deploy', r.id + ':' + (deployRecord.candidate ?? CANDIDATE)) }
    fs.writeFileSync(workFile, JSON.stringify({ version: 1, records }, null, 2))
  }
  const calls = { merge: 0, close: 0, readPr: 0, issueReads: [] }
  const live = bodies
  for (const extra of extraChildren) if (live[extra.number] === undefined) live[extra.number] = extra.body ?? '完成后需要正式合入，不要求发布或部署。'
  const liveOverrides = { main: {}, children: {} }
  const issueAdapter = {
    authenticate: async () => ({ login: 'bot' }),
    readIntegrationState: async () => ({ containsMerge: true, parents: [T1, CANDIDATE], affectedPaths: [{ path: 'module.js' }], revertedPaths: [], modifiedPaths: [] }),
    readIssue: async ({ number }) => {
      calls.issueReads.push(number)
      const body = number === 60 ? (live.main ?? live.child) : (live[number] ?? live.child)
      const title = number === 60 ? '主单' : (extraChildren.find(item => item.number === number)?.title ?? '子单')
      return { number, url: 'https://github.com/acme-org/service/issues/' + number, title, body: body ?? null, state: number === 60 ? (closed.opened ? 'open' : currentState.state) : 'open', ...(number === 60 ? liveOverrides.main : (liveOverrides.children[number] ?? {})) }
    },
    readIssueEvents: async () => currentState.events,
    closeIssue: async () => { calls.close += 1; currentState.state = 'closed'; currentState.events = [{ id: '11', event: 'closed', actor: 'bot', at: NOW }]; return { number: 60, state: 'closed', closedAt: NOW } },
  }
  const closed = { opened: false }
  const currentState = { state: 'open', events: [] }
  const mergeAdapter = {
    authenticate: async () => ({ login: 'bot' }),
    readPr: async () => { calls.readPr += 1; return { number: 1000, state: prState, merged: false, mergeable: true, base: { owner: 'acme-org', repo: 'service' }, head: { owner: 'acme-org', repo: 'service' }, baseRefName: TARGET, headRefName: 'dev-final', headSha: CANDIDATE } },
    readProtection: async () => ({}), readCheckConclusions: async () => [],
    merge: async () => { calls.merge += 1; return { merged: true, sha: T2 } },
  }
  if (typeof beforePlugin === 'function') beforePlugin(openIntakeStore(path.join(stateDir, 'intakes.json')), store.getSpace(space.id))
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
  return { stateDir, store, space, intakeStore, candidateStore, policyStore, mainStore, rdStore, calls, currentState, live, liveOverrides, run, setTurn: text => { events = turnEvents(MAIN, text) } }
}

test('#183 real tool entry: report-only closes only after a posted report; draft keeps main open', async t => {
  const draftEnv = makeEnv(t, { bodies: { child: '仅需调研报告，无需代码变更，不要求合入或部署。' }, researchState: 'not-posted' })
  const draft = await draftEnv.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(draft.ok, true, draft.message)
  assert.equal(draft.value.settled, false); assert.equal(draft.value.closed, false)
  assert.ok(draft.value.remaining.includes(REPO)); assert.equal(draftEnv.calls.close, 0)
  const env = makeEnv(t, { bodies: { child: '仅需调研报告，无需代码变更，不要求合入或部署。' }, researchState: 'posted' })
  const settled = await env.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(settled.ok, true, settled.message)
  assert.equal(settled.value.settled, true); assert.equal(settled.value.closed, true)
  assert.equal(env.calls.close, 1); assert.equal(env.calls.merge, 0)
})

test('#183 real tool entry: PR-only verifies the real PR and closes without formal merge; unreadable/mismatched PR stays open', async t => {
  const env = makeEnv(t, { bodies: { child: '本单仅需 PR，不要求合入；不要求发布或部署。' }, candidate: true })
  // mismatch: adapter returns wrong head -> keep open, zero close/merge
  const original = env.calls
  const bad = makeEnv(t, { bodies: { child: '本单仅需 PR，不要求合入；不要求发布或部署。' }, candidate: true, prState: 'closed' })
  const blocked = await bad.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(blocked.ok, true, blocked.message)
  assert.equal(blocked.value.settled, false); assert.equal(blocked.value.closed, false); assert.equal(bad.calls.close, 0); assert.equal(bad.calls.merge, 0)
  const settled = await env.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(settled.ok, true, settled.message)
  assert.equal(settled.value.settled, true); assert.equal(settled.value.closed, true)
  assert.equal(env.calls.close, 1); assert.equal(env.calls.merge, 0); assert.equal(original.merge, 0)
})

test('#183 real tool entry: required deploy still awaiting approval keeps main open; verified deploy receipt permits close', async t => {
  const pending = makeEnv(t, { bodies: { child: '完成后需要正式合入并部署到 production 环境。' }, candidate: true, delivered: true })
  const blocked = await pending.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(blocked.ok, true, blocked.message)
  assert.equal(blocked.value.settled, false); assert.equal(blocked.value.closed, false); assert.equal(pending.calls.close, 0)
  assert.ok(blocked.value.remaining.includes(REPO)); assert.match(String(blocked.value.remainingReasons?.[REPO] ?? ''), /deploy-approval-pending/)
  const ok = makeEnv(t, { bodies: { child: '完成后需要正式合入并部署到 production 环境。' }, candidate: true, delivered: true, deployRecord: { status: 'verified' } })
  const settled = await ok.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(settled.ok, true, settled.message)
  assert.equal(settled.value.settled, true); assert.equal(settled.value.closed, true); assert.equal(ok.calls.close, 1)
})
test('#183 real tool entry: required publish awaits its own verified receipt and closes with it', async t => {
  const body = { child: '完成后需要正式合入，并需要发布标签为 v1.0.0 的 Release；不要求部署。' }
  const pending = makeEnv(t, { bodies: body, candidate: true, delivered: true })
  const blocked = await pending.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(blocked.ok, true, blocked.message)
  assert.equal(blocked.value.settled, false); assert.equal(blocked.value.closed, false); assert.equal(pending.calls.close, 0)
  assert.match(String(blocked.value.remainingReasons?.[REPO] ?? ''), /publish-approval-pending/)
  const ok = makeEnv(t, { bodies: body, candidate: true, delivered: true, deployRecord: { status: 'verified', action: 'publish', target: 'v1.0.0' } })
  const settled = await ok.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(settled.ok, true, settled.message)
  assert.equal(settled.value.settled, true); assert.equal(settled.value.closed, true); assert.equal(ok.calls.close, 1)
})

test('#183 owner and manager real tool entry: owner only hands off report/PR, manager accepts and closes once without replay', async t => {
  for (const [label, body, options] of [
    ['report', '仅需调研报告，无需代码变更，不要求合入或发布部署。', { researchState: 'posted' }],
    ['pr', '本单仅需 PR，不要求合入；不要求发布或部署。', { candidate: true }],
  ]) {
    const env = makeEnv(t, { bodies: { child: body }, ownerSession: 'owner-session', ...options })
    const handoff = await env.run('hive_organize_repo_delivery', { main: MAIN_REF }, 'owner-session')
    assert.equal(handoff.ok, true, label + ': ' + handoff.message)
    assert.equal(handoff.value.report.closed, false); assert.equal(handoff.value.report.overallStatus, 'awaiting-manager-acceptance', label)
    assert.equal(handoff.value.report.awaitingManagerAcceptance, true, label)
    assert.equal(handoff.value.report.handoff?.to, 'manager')
    assert.equal(env.calls.close, 0); assert.equal(env.calls.merge, 0)
    const accepted = await env.run('hive_organize_repo_delivery', { main: MAIN_REF })
    assert.equal(accepted.ok, true, label + ': ' + accepted.message)
    assert.equal(accepted.value.report.closed, true, label); assert.equal(accepted.value.report.overallStatus, 'manager-acceptance', label)
    assert.equal(accepted.value.report.managerAcceptanceReady, true, label)
    assert.equal(env.calls.close, 1); assert.equal(env.calls.merge, 0)
    const repeat = await env.run('hive_organize_repo_delivery', { main: MAIN_REF })
    assert.equal(repeat.ok, true, label + ': ' + repeat.message)
    assert.equal(repeat.value.report.closed, true); assert.equal(env.calls.close, 1)
  }
})

test('#183 original baseline governs over weakened live body at both settle and manager-acceptance entries', async t => {
  for (const weakened of ['仅需调研报告，无需代码变更，不要求合入或部署。', '本单仅需 PR，不要求合入，不要求发布或部署。']) {
    const bodies = { child: '完成后需要正式合入，不要求发布或部署。' }
    const env = makeEnv(t, { bodies, candidate: true, researchState: 'posted' })
    bodies.child = weakened
    const settled = await env.run('hive_settle_main_issue', { main: MAIN_REF })
    assert.equal(settled.ok, true, settled.message)
    assert.equal(settled.value.settled, false); assert.equal(settled.value.closed, false)
    assert.equal(env.calls.close, 0); assert.equal(env.calls.merge, 0)
    const manager = await env.run('hive_organize_repo_delivery', { main: MAIN_REF })
    assert.equal(manager.ok, true, manager.message)
    assert.equal(manager.value.report.closed, false)
    assert.equal(env.calls.close, 0)
  }
  // Baseline governs in both directions: original PR-only scope is satisfied by verified PR alone.
  const prOriginal = { child: '本单仅需 PR，不要求合入；不要求发布或部署。' }
  const prEnv = makeEnv(t, { bodies: prOriginal, candidate: true })
  prOriginal.child = '文档只需 PR，服务必须正式合入，并部署到生产环境。'
  const prSettled = await prEnv.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(prSettled.ok, true, prSettled.message)
  assert.equal(prSettled.value.settled, true); assert.equal(prSettled.value.closed, true)
  assert.equal(prEnv.calls.close, 1); assert.equal(prEnv.calls.merge, 0)
})

test('#183 parser never lets no-code or document-only PR wording override explicit formal merge', () => {
  for (const text of [
    '文档只需 PR，服务必须正式合入。',
    '本单无需代码变更，但完成后必须正式合入。',
    '无需代码变更；仍需正式合入目标分支。',
  ]) {
    const parsed = parseDeliveryRequirements(text)
    assert.equal(parsed.deliverable, 'merge', text)
    assert.equal(parsed.merge.required, true, text)
  }
  assert.equal(parseDeliveryRequirements('文档只需 PR，无需代码变更，不要求合入。').deliverable, 'pr')
  assert.equal(parseDeliveryRequirements('无需代码变更，只需交付调研报告。').deliverable, 'report')
  assert.equal(parseDeliveryRequirements('无需代码变更').deliverable, 'report')
})

test('#183 missing/truncated baseline or mismatched remote issue identity never counts as verified original requirement', async t => {
  for (const mode of ['corrupt-null-baseline', 'corrupt-missing-body', 'empty-body', 'truncated', 'legacy-truncated-no-original']) {
    const runCase = () => makeEnv(t, {
      bodies: { child: '完成后需要正式合入，不要求发布或部署。' },
      candidate: true, delivered: true,
      mutateIntakes: doc => {
        const row = doc.intakes.find(item => item.number === 61)
        if (mode === 'corrupt-null-baseline') row.baseline = null
        if (mode === 'corrupt-missing-body') delete row.baseline.body
        if (mode === 'empty-body') row.baseline.body = ''
        if (mode === 'truncated') row.baseline.bodyTruncated = true
        if (mode === 'legacy-truncated-no-original') { delete row.baseline; row.bodyTruncated = true; row.bodyExcerpt = '' }
      },
    })
    if (mode.startsWith('corrupt-')) { assert.throws(runCase, /invalid intake baseline/, mode); continue }
    const env = runCase()
    const result = await env.run('hive_settle_main_issue', { main: MAIN_REF })
    assert.equal(result.ok, true, mode + ': ' + result.message)
    assert.equal(result.value.settled, false, mode); assert.equal(result.value.closed, false, mode)
    assert.equal(env.calls.close, 0, mode)
  }
  for (const override of [{ url: 'https://github.com/acme-org/service/issues/999' }, { isPullRequest: true }, { title: '被替换的另一张工单' }]) {
    const env = makeEnv(t, { bodies: { child: '仅需调研报告，无需代码变更，不要求合入或部署。' }, researchState: 'posted' })
    env.liveOverrides.children[61] = { ...override }
    const result = await env.run('hive_settle_main_issue', { main: MAIN_REF })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.value.settled, false); assert.equal(result.value.closed, false)
    assert.equal(env.calls.close, 0)
  }
})

test('#183 newer pending/unverified report or mismatched comment link cannot borrow an older posted receipt', async t => {
  const posted = (commentId) => ({ id: 'r-' + commentId, digest: String(commentId).padStart(64, '0'), deliveredAt: NOW, sessionId: MAIN, model: null, markdown: '报告 ' + commentId, findings: [], pendingDecisions: [], remote: { state: 'posted', commentUrl: 'https://github.com/acme-org/service/issues/61#issuecomment-' + commentId, commentId } })
  const body = { child: '仅需调研报告，无需代码变更，不要求合入或发布部署。' }
  const cases = [
    ['newer-unverified', [posted(1), { ...posted(2), remote: { state: 'unverified', reason: '评论回执未核实', attemptedAt: NOW, attemptedCommentUrl: 'https://github.com/acme-org/service/issues/61#issuecomment-2' } }], false],
    ['newer-not-posted', [posted(1), { ...posted(2), remote: { state: 'not-posted' } }], false],
    ['wrong-issue-comment', [posted(1), { ...posted(2), remote: { state: 'posted', commentUrl: 'https://github.com/acme-org/service/issues/60#issuecomment-2', commentId: 2 } }], false],
    ['anchor-mismatch', [posted(1), { ...posted(2), remote: { state: 'posted', commentUrl: 'https://github.com/acme-org/service/issues/61#issuecomment-999', commentId: 2 } }], false],
    ['latest-posted-exact', [posted(1), posted(2)], true],
  ]
  for (const [label, childDeliveries, expectedClose] of cases) {
    const env = makeEnv(t, { bodies: body, childDeliveries })
    const result = await env.run('hive_settle_main_issue', { main: MAIN_REF })
    assert.equal(result.ok, true, label + ': ' + result.message)
    assert.equal(result.value.closed, expectedClose, label + ': ' + JSON.stringify(result.value.remainingReasons))
    assert.equal(env.calls.close, expectedClose ? 1 : 0, label)
    assert.equal(env.calls.merge, 0, label)
  }
})

test('#183 mixed report/merge scope honors real adjustScope cancellation without adding merge/deploy to report-only', async t => {
  const preEnv = makeEnv(t, { bodies: { child: '仅需调研报告，无需代码变更，不要求合入或发布部署。' }, extraChildren: [{ number: 62, title: '合入子单', body: '完成后需要正式合入，不要求发布或部署。' }], researchState: 'posted' })
  const before = await preEnv.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(before.ok, true, before.message)
  assert.equal(before.value.settled, false); assert.equal(preEnv.calls.close, 0)
  const env = makeEnv(t, {
    bodies: { child: '仅需调研报告，无需代码变更，不要求合入或发布部署。' },
    extraChildren: [{ number: 62, title: '合入子单', body: '完成后需要正式合入，不要求发布或部署。' }],
    researchState: 'posted',
  })
  env.setTurn('acme-org/service#60 取消 #62')
  const adjusted = await env.run('hive_adjust_inflight_scope', { reference: MAIN_REF })
  assert.equal(adjusted.ok, true, adjusted.message)
  assert.equal(adjusted.value.adjustments[0].changed, true)
  const after = await env.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(after.ok, true, after.message)
  assert.equal(after.value.settled, true, JSON.stringify(after.value)); assert.equal(after.value.closed, true)
  assert.equal(env.calls.close, 1); assert.equal(env.calls.merge, 0)
})

test('#183 applicable joint verification must be verified against the pinned candidate before close', async t => {
  const env = makeEnv(t, { bodies: { child: '完成后需要正式合入，不要求发布或部署。' }, candidate: true, delivered: true })
  const registered = await env.run('hive_register_joint', { main: MAIN_REF, jointId: 'J1', summary: '集成联验', repos: [REPO] })
  assert.equal(registered.ok, true, registered.message)
  const pending = await env.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(pending.ok, true, pending.message)
  assert.equal(pending.value.settled, false); assert.equal(pending.value.closed, false)
  assert.match(String(pending.value.remainingReasons?.[REPO] ?? ''), /joint-/)
  assert.equal(env.calls.close, 0)
  const stale = await env.run('hive_record_joint_evidence', { main: MAIN_REF, jointId: 'J1', repo: REPO, command: 'node --test', exitCode: 0, commit: 'f'.repeat(40) })
  assert.equal(stale.ok, true, stale.message)
  const staleClose = await env.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(staleClose.ok, true, staleClose.message)
  assert.equal(staleClose.value.closed, false); assert.equal(env.calls.close, 0)
  const evidence = await env.run('hive_record_joint_evidence', { main: MAIN_REF, jointId: 'J1', repo: REPO, command: 'node --test', exitCode: 0, commit: CANDIDATE })
  assert.equal(evidence.ok, true, evidence.message)
  const settled = await env.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(settled.ok, true, settled.message)
  assert.equal(settled.value.settled, true); assert.equal(settled.value.closed, true)
  assert.equal(env.calls.close, 1); assert.equal(env.calls.merge, 0)
})
test('#183 gap1: owner-delivery must do zero approval and zero write when original requirement unreadable, invalid, ambiguous or identity mismatch', async t => {
  for (const [label, opts, afterSetup] of [
    ['truncated', { mutateIntakes: doc => { doc.intakes.find(r => r.number === 61).baseline.bodyTruncated = true } }, null],
    ['empty-body', { mutateIntakes: doc => { doc.intakes.find(r => r.number === 61).baseline.body = '' } }, null],
    ['main-truncated', { mutateIntakes: doc => { doc.intakes.find(r => r.number === 60).baseline.bodyTruncated = true } }, null],
    ['ambiguous-target', { bodies: { main: '主单要求部署到 production 环境。', child: '子单要求部署到 staging 环境。' } }, null],
    ['identity', {}, env => { env.liveOverrides.children[61] = { title: '远端身份已换工单' } }],
  ]) {
    const env = makeEnv(t, { bodies: { child: '完成后需要正式合入，不要求发布或部署。', ...(opts.bodies ?? {}) }, candidate: true, mutateIntakes: opts.mutateIntakes ?? null })
    env.policyStore.setMode({ scope: 'global' }, 'full', { action: 'merge' })
    if (afterSetup) afterSetup(env)
    const res = await env.run('hive_organize_repo_delivery', { main: MAIN_REF })
    assert.equal(res.ok, true, label + ': ' + res.message)
    const entry = res.value.report.perRepo?.find(row => row.repoKey === REPO)
    assert.equal(entry?.delivered, false, label)
    assert.equal(entry?.status, 'rejected', label)
    assert.match(String(entry?.code ?? ''), /^REQUIREMENT_(UNREADABLE|INVALID|AMBIGUOUS)$/, label + ' code=' + String(entry?.code))
    assert.equal(env.mainStore.list().filter(row => row.status === 'approved' || row.status === 'delivered').length, 0, label + ' must write zero approvals')
    assert.equal(env.calls.merge, 0, label + ' must write zero merges')
    assert.equal(env.calls.close, 0, label + ' must write zero closes')
  }
})

test('#183 gap2: single-repo main original obligations combine with child requirements (deploy union, explicit PR over unspecified child)', async t => {
  const deployEnv = makeEnv(t, { bodies: { main: '主单要求正式合入并部署到 production 环境。', child: '子单完成后需要正式合入，不要求部署。' }, candidate: true, delivered: true })
  const blocked = await deployEnv.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(blocked.ok, true, blocked.message)
  assert.equal(blocked.value.settled, false); assert.equal(blocked.value.closed, false)
  assert.equal(deployEnv.calls.close, 0); assert.equal(deployEnv.calls.merge, 0)
  assert.match(String(blocked.value.remainingReasons?.[REPO] ?? ''), /deploy-/, JSON.stringify(blocked.value.remainingReasons))

  const prEnv = makeEnv(t, { bodies: { main: '主单明确仅需 PR，不要求合入；不要求发布或部署。', child: '实现并交付计划功能。' }, candidate: true })
  const prSettled = await prEnv.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(prSettled.ok, true, prSettled.message)
  assert.equal(prSettled.value.settled, true, JSON.stringify(prSettled.value)); assert.equal(prSettled.value.closed, true)
  assert.equal(prEnv.calls.close, 1); assert.equal(prEnv.calls.merge, 0)
})

test('#183 gap2b: cross-repo main obligations require determinable target repo and never lend ambiguous target authorization', async t => {
  const OTHER = 'github.com/acme-org/worker'
  const build = mainText => {
    const env = makeEnv(t, {
      bodies: { main: mainText, child: '子单仅需 PR，不要求合入。' },
      mutateIntakes: doc => {
        const main = doc.intakes[0]
        main.plan.items.push({ key: OTHER + '#71', role: 'child', included: true, cancelled: false, repoKey: OTHER, number: 71, title: 'worker 子单' })
        const workerBody = '实现 worker 仓功能。'
        doc.intakes.push({ ...structuredClone(main), id: 'intake-worker-71', number: 71, repoKey: OTHER, owner: 'acme-org', repo: 'worker', url: 'https://github.com/acme-org/worker/issues/71', title: 'worker 子单', bodyExcerpt: workerBody, baseline: { ...structuredClone(main.baseline), title: 'worker 子单', body: workerBody, bodyTruncated: false }, role: 'child', parentKey: MAIN_KEY, directParentKey: MAIN_KEY, plan: undefined })
      },
    })
    const wPath = path.join(env.stateDir, 'ws-worker')
    fs.mkdirSync(wPath, { recursive: true })
    const baseSpace = env.store.getSpace(env.space.id)
    const workerRepo = { workspaceId: 'ws-worker', workspacePath: wPath, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'worker', url: 'https://github.com/acme-org/worker.git' }, account: { login: 'bot', status: 'verified' }, devBranch: { name: TARGET } }
    const crossSpace = { ...baseSpace, multiRepoMode: true, coordinationRepo: baseSpace.repo, businessRepos: [workerRepo] }
    const freshIntake = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
    const issueReader = { readIssue: async ({ number }) => {
      const rec = freshIntake.getTakeover({ repoKey: number === 71 ? OTHER : REPO, number })
      return { number: rec.number, url: rec.url, title: rec.title, body: rec.baseline.body }
    } }
    const trusted = freshIntake.getTakeover({ repoKey: REPO, number: 60 })
    return { env, freshIntake, space: crossSpace, trusted, issueReader }
  }
  const ambiguous = build('所有业务仓完成后必须正式合入并部署到 production 环境。')
  const ambRes = await resolveRepoRequirements({ space: ambiguous.space, trusted: ambiguous.trusted, repoKey: REPO, intakeStore: ambiguous.freshIntake, issueReader: ambiguous.issueReader })
  assert.ok(ambRes.unreadable || ambRes.invalid, 'cross-repo main explicit obligation with undetermined target must not be silently accepted or ignored: ' + JSON.stringify(ambRes))
  assert.match(String(ambRes.reason ?? ''), /^requirement-/)

  const targeted = build('acme-org/worker 仓必须正式合入并部署到 production 环境；acme-org/service 仓仅需 PR，不要求合入。')
  const forService = await resolveRepoRequirements({ space: targeted.space, trusted: targeted.trusted, repoKey: REPO, intakeStore: targeted.freshIntake, issueReader: targeted.issueReader })
  assert.ok(!forService.unreadable && !forService.invalid, JSON.stringify(forService))
  assert.equal(forService.deliverable, 'pr'); assert.equal(forService.deploy.required, false)
  const forWorker = await resolveRepoRequirements({ space: targeted.space, trusted: targeted.trusted, repoKey: OTHER, intakeStore: targeted.freshIntake, issueReader: targeted.issueReader })
  assert.ok(!forWorker.unreadable && !forWorker.invalid, JSON.stringify(forWorker))
  assert.equal(forWorker.deliverable, 'merge'); assert.equal(forWorker.deploy.required, true); assert.equal(forWorker.deploy.target, 'production')
})

test('#183 gap3: release receipt branch/issue/repo and policy reqKey + missing policy fail closed', async t => {
  const deployWrongBranch = makeEnv(t, { bodies: { child: '完成后需要正式合入并部署到 production 环境。' }, candidate: true, delivered: true, deployRecord: { status: 'verified', target: 'production', receiptPatch: { target: 'release-main' } } })
  const missing = makeEnv(t, { bodies: { child: '完成后需要正式合入并部署到 production 环境。' }, candidate: true, delivered: true, deployRecord: { status: 'verified', receiptPatch: { verifiedAt: null } } })
  const invalid = await missing.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(missing.calls.close, 0)
  assert.equal(invalid.value?.reason, 'DELIVERY_RECEIPT_REQUIRED')
  assert.equal(invalid.value.readiness.pending[0].action, 'deploy')
  const b1 = await deployWrongBranch.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(b1.ok, true, b1.message); assert.equal(b1.value.closed, false); assert.equal(deployWrongBranch.calls.close, 0)

  const publishWrongBranch = makeEnv(t, { bodies: { child: '完成后需要正式合入，并需要发布标签为 v1.0.0 的 Release；不要求部署。' }, candidate: true, delivered: true, deployRecord: { status: 'verified', action: 'publish', target: 'v1.0.0', receiptPatch: { branch: 'release-old' } } })
  const b2 = await publishWrongBranch.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(b2.ok, true, b2.message); assert.equal(b2.value.closed, false); assert.equal(publishWrongBranch.calls.close, 0)

  const taskForbid = makeEnv(t, { bodies: { child: '完成后需要正式合入并部署到 production 环境。' }, candidate: true, delivered: true, deployRecord: { status: 'verified', target: 'production' } })
  taskForbid.policyStore.setForbidden({ scope: 'task', id: CHILD_KEY }, true, { action: 'deploy' })
  const b3 = await taskForbid.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(b3.ok, true, b3.message); assert.equal(b3.value.closed, false); assert.equal(taskForbid.calls.close, 0)
  assert.match(String(b3.value.remainingReasons?.[REPO] ?? ''), /deploy-forbidden/, String(b3.value.remainingReasons?.[REPO]))

  const noPolicy = makeEnv(t, { bodies: { child: '完成后需要正式合入并部署到 production 环境。' }, candidate: true, delivered: true, deployRecord: { status: 'verified', target: 'production' } })
  const trusted = noPolicy.intakeStore.getTakeover({ repoKey: REPO, number: 60 })
  const direct = await verifyRepoAcceptance({
    space: noPolicy.space, trusted, repoKey: REPO, mainKey: REPO, intakeStore: noPolicy.intakeStore,
    candidateStore: noPolicy.candidateStore, mainSettleStore: noPolicy.mainStore, releaseDeployStore: noPolicy.rdStore,
    policyStore: null, issueReader: { readIssue: async ({ number }) => ({ number, url: 'https://github.com/acme-org/service/issues/' + number, title: number === 60 ? '主单' : '子单' }) },
    mergeAdapter: { readPr: async () => ({ number: 1000, state: 'open', merged: false, base: { owner: 'acme-org', repo: 'service' }, head: { owner: 'acme-org', repo: 'service' }, baseRefName: TARGET, headRefName: 'dev-final', headSha: CANDIDATE }) },
  })
  assert.notEqual(direct.status, 'delivered', 'verified receipt without policyStore must not pass: ' + JSON.stringify(direct))
})

test('#183 gap4: parser handles Chinese label boundaries and acceptance-criteria prefix without swallowing real obligation', () => {
  assert.equal(parseDeliveryRequirements('交付类型：报告').deliverable, 'report')
  assert.equal(parseDeliveryRequirements('交付类型：报告（仅交付结论）。').deliverable, 'report')
  assert.equal(parseDeliveryRequirements('交付类型：正式合入').deliverable, 'merge')
  assert.equal(parseDeliveryRequirements('交付类型：合入').deliverable, 'merge')
  const m = parseDeliveryRequirements('验收标准：必须正式合入')
  assert.equal(m.deliverable, 'merge'); assert.equal(m.merge.required, true); assert.equal(m.explicitDeliverable, 'merge')
  assert.equal(parseDeliveryRequirements('验收标准：本单仅需 PR，不要求合入。').deliverable, 'pr')
  const pureMeta = parseDeliveryRequirements('## 验收标准\n只要求报告或 PR 的任务不追加合入或部署条件。')
  assert.equal(pureMeta.explicitDeliverable ?? null, null)
})
