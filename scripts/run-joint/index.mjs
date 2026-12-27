#!/usr/bin/env node
// Isolated end-to-end check for #182: per-repository joint verification handback
// through the REAL plugin entry (apply -> hive_register_joint / hive_record_joint_evidence),
// real persisted stores, and #180 owner authority + manager-idle rules. No network, no real issue writes.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openFinalCandidateStore } from '../../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import { evaluateJointCoverage, jointDeliveryBlocker } from '../../plugin/dsh-ghost-hive/lib/joint/evaluate.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES || '/Applications/Ghost DSH Station.app/Contents/Resources'

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/joint'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') result.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') result.keepTemp = true
    else if (argv[i] === '--help' || argv[i] === '-h') result.help = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return result
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('usage: node scripts/run-joint/index.mjs [--out dir] [--keep-temp]\n'); return }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-joint-e2e-'))
  const stateDir = path.join(temp, 'state')
  const checkout = path.join(temp, 'service')
  fs.mkdirSync(stateDir, { recursive: true }); fs.mkdirSync(checkout, { recursive: true })
  const repoKey = 'github.com/acme-org/service'
  const mainKey = repoKey
  const mainNumber = 100
  const ref = 'acme-org/service#100'
  const COMMIT = 'a'.repeat(40)
  const OTHER = 'b'.repeat(40)
  const checks = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); return Boolean(pass) }
  const record = value => { fs.mkdirSync(args.out, { recursive: true }); fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify(value, null, 2) + '\n') }
  let createdLink = false
  let removeTemp = !args.keepTemp
  const evidenceOnDisk = spaceId => {
    const source = openJointSource({ agreementsFile: path.join(stateDir, 'joint-agreements.json'), evidenceFile: path.join(stateDir, 'joint-evidence.json') })
    return source.listAgreements({ spaceId, mainKey, mainNumber }).map(agreement => ({ agreement, evidence: source.listEvidence({ spaceId, mainKey, mainNumber, agreementId: agreement.id }) }))
  }
  try {
    // Real persisted stores, seeded before plugin activation.
    const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
    const spaceId = hive.createSpace({ name: 'Joint 单仓隔离空间' }).id
    const workspace = { id: 'ws-service', title: 'service', path: checkout, sessionIds: ['owner-session-1', 'manager-session-1'] }
    const workspaceRegistry = { list: () => [workspace], get: id => (id === workspace.id ? workspace : undefined) }
    hive.bindWorkspace({
      spaceId, workspace: { id: workspace.id, title: workspace.title, path: workspace.path },
      repoFacts: {
        gitRoot: checkout, repoName: 'service',
        remote: { name: 'origin', url: 'https://' + repoKey + '.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      },
    })
    hive.setManagerSession({ spaceId, sessionId: 'manager-session-1' })
    hive.setOwnerSession({ spaceId, sessionId: 'owner-session-1', workspaceId: 'ws-service' })
    const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
    const rootRef = { host: 'github.com', owner: 'acme-org', repo: 'service', number: mainNumber, repoKey, key: mainKey + '#' + mainNumber, url: 'https://github.com/acme-org/service/issues/100' }
    const plan = { version: 1, generatedAt: '2026-12-25T00:00:00.000Z', items: [
      { key: rootRef.key, repoKey, number: mainNumber, role: 'root', summary: true, parentKey: null, iterationKey: rootRef.key, included: true, title: '联验主单', executableScope: 'summary', queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } },
    ] }
    intakeStore.takeOverPlan({
      space: hive.getSpace(spaceId), rootRef, plan, sessionId: 'manager-session-1', startRequested: true, model: null, included: [],
      rootIssue: { url: rootRef.url, title: '联验主单', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-25T00:00:00.000Z' },
    })
    const candidateStore = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))
    candidateStore.register({
      spaceId, mainKey, mainNumber, repoKey, host: 'github.com', owner: 'acme-org', repo: 'service',
      iterationId: 'iteration-joint-check', integrationBranch: 'hive/iteration-joint-check', headBranch: 'issue/100', targetBranch: 'dev',
      headCommit: COMMIT, integrationHead: COMMIT, stale: false, scene: { kind: 'verification-fixture' },
      targetBaseCommit: COMMIT, targetTip: COMMIT,
      sources: [{ issueKey: repoKey + '#101', number: 101, executionId: 'exec-101', reviewId: 'review-101', executionPrId: 'exec-pr-101', integrationMergeId: 'merge-101', candidateCommit: COMMIT, mergeCommit: COMMIT, changedFiles: ['service.js'], checks: { rerun: [], reused: [] }, review: { round: 1, verdict: 'pass', tests: [] }, settled: true }],
      drift: { changed: false, advancedFiles: [], conflicted: false, resolvedCommit: null },
      verification: { reused: [], rerun: [] }, joint: { expectations: [], complete: true }, gaps: [], risks: [], complete: true,
      status: 'prepared', pr: { number: 1001, url: 'https://github.com/acme-org/service/pull/1001' }, attempts: 0, lastWritePhase: null, bodySync: 'synced', pendingPush: null, pendingBody: null, planFingerprint: '', lastError: null, prReadback: null,
    })
    const link = path.join(PLUGIN, 'node_modules')
    if (!fs.existsSync(link)) { fs.symlinkSync(path.join(RESOURCES, 'node_modules'), link, 'dir'); createdLink = true }
    const { apply } = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href)
    const captured = []
    const noop = () => {}
    const state = { running: false }
    const sessionController = {
      async state({ sessionId }) { return sessionId === 'manager-session-1' ? { sessionId, ...state } : { sessionId, running: false } },
      async list() { return { items: [] } },
    }
    const stubs = {
      tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry, sessionController, sessions: { get: () => undefined }, agents: { get: () => undefined },
      permissionPresets: {}, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
    }
    const ctx = { get: name => stubs[name], workspaceRegistry, sessionController, on: noop, emit: noop, effect: noop, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx) }
    apply(ctx, { stateDir })
    const tool = name => captured.find(item => item.name === name)
    const register = tool('hive_register_joint')
    const recordTool = tool('hive_record_joint_evidence')
    const declareNoJoint = tool('hive_declare_no_joint')
    const execAs = (sessionId, extra = {}) => ({ agent: { id: sessionId, session: { id: sessionId, header: { cwd: checkout, origin: 'main' } }, ...extra }, signal: new AbortController().signal })
    const expectCode = async (fn, code) => { try { await fn(); return { code: null } } catch (error) { return { code: error?.code ?? 'NO_ERROR', message: String(error?.message ?? error) } } }
    check('J01', '真实插件入口登记联验工具并复用负责人权限', Boolean(register && recordTool && tool('hive_organize_owner_integration')), { tools: captured.length, register: Boolean(register), record: Boolean(recordTool) })
    const pre = await register.execute({ main: ref, jointId: 'J1', summary: '下单合入前联验', repos: [repoKey], phase: 'pre-merge' }, execAs('manager-session-1'))
    const post = await register.execute({ main: ref, jointId: 'J2', summary: '交付后观察联验', repos: [repoKey], phase: 'post-delivery' }, execAs('manager-session-1'))
    const unknown = await register.execute({ main: ref, jointId: 'J3', summary: '适用性待核实联验', repos: [repoKey], phase: 'unknown' }, execAs('manager-session-1'))
    const ownerRegister = await expectCode(() => register.execute({ main: ref, jointId: 'J4', repos: [repoKey], phase: 'pre-merge' }, execAs('owner-session-1')), 'MAIN_SESSION_MISMATCH')
    check('J02', '主管登记前置/后置/待核实联验场景；负责人不能代为主管登记', pre.agreement.phase === 'pre-merge' && post.agreement.phase === 'post-delivery' && unknown.agreement.phase === 'unknown' && unknown.agreement.id !== pre.agreement.id && ownerRegister.code === 'MAIN_SESSION_MISMATCH', { pre: pre.agreement.phase, post: post.agreement.phase, unknownPhase: unknown.agreement.phase, ownerRegister })
    state.running = true
    const busy = await expectCode(() => recordTool.execute({ main: ref, jointId: 'J1', repo: repoKey, command: 'node scripts/joint-check.mjs', exitCode: 0, commit: COMMIT, summary: 'actual' }, execAs('owner-session-1')), 'MANAGER_NOT_IDLE')
    state.running = false
    const stranger = await expectCode(() => recordTool.execute({ main: ref, jointId: 'J1', repo: repoKey, command: 'node scripts/joint-check.mjs', exitCode: 0, commit: COMMIT }, execAs('attacker-session')), 'CALLER_NOT_AUTHORIZED')
    const wrongCommit = await expectCode(() => recordTool.execute({ main: ref, jointId: 'J1', repo: repoKey, command: 'node scripts/joint-check.mjs', exitCode: 0, commit: OTHER }, execAs('owner-session-1')), 'CANDIDATE_MISMATCH')
    const wrongRepo = await expectCode(() => recordTool.execute({ main: ref, jointId: 'J1', repo: 'github.com/acme-org/other', command: 'node scripts/joint-check.mjs', exitCode: 0, commit: COMMIT }, execAs('owner-session-1')), 'OWNER_REPO_MISMATCH')
    check('J03', '主管运行中、无关会话、非当前候选版本、跨仓回交均在零证据前拒绝', busy.code === 'MANAGER_NOT_IDLE' && stranger.code === 'CALLER_NOT_AUTHORIZED' && wrongCommit.code === 'CANDIDATE_MISMATCH' && wrongRepo.code === 'OWNER_REPO_MISMATCH' && evidenceOnDisk(spaceId).every(row => row.evidence.length === 0), { busy: busy.code, stranger: stranger.code, wrongCommit: wrongCommit.code, wrongRepo: wrongRepo.code })
    const preBack = await recordTool.execute({ main: ref, jointId: 'J1', repo: repoKey, command: 'node scripts/joint-check.mjs', exitCode: 0, commit: COMMIT, summary: 'actual pre-merge pass' }, execAs('owner-session-1'))
    const postBack = await recordTool.execute({ main: ref, jointId: 'J2', repo: repoKey, command: 'node scripts/joint-post-check.mjs', exitCode: 0, commit: COMMIT, summary: 'actual post-delivery pass' }, execAs('owner-session-1'))
    const unknownBack = await recordTool.execute({ main: ref, jointId: 'J3', repo: repoKey, command: 'node scripts/joint-pending-check.mjs', exitCode: 0, commit: COMMIT, summary: 'actual result, applicability pending' }, execAs('owner-session-1'))
    const persisted = evidenceOnDisk(spaceId)
    check('J04', '主管空闲时现任负责人回交本仓当前候选实际结果并按场景记录时机', preBack.handback.role === 'repo-owner' && preBack.handback.actorSessionId === 'owner-session-1' && preBack.handback.managerState === 'idle' && preBack.handback.candidateBound === true && preBack.handback.phase === 'pre-merge' && postBack.handback.phase === 'post-delivery' && unknownBack.handback.phase === 'unknown' && persisted.length === 3 && persisted.every(row => row.evidence.length === 1 && row.evidence[0].commit === COMMIT && row.evidence[0].exitCode === 0), { pre: preBack.handback, postPhase: postBack.handback.phase, unknownPhase: unknownBack.handback.phase, persisted: persisted.map(row => ({ id: row.agreement.jointId, phase: row.agreement.phase, count: row.evidence.length, commit: row.evidence[0]?.commit })) })
    const reopenCandidate = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))
    const reopenJoint = openJointSource({ agreementsFile: path.join(stateDir, 'joint-agreements.json'), evidenceFile: path.join(stateDir, 'joint-evidence.json') })
    const coverage = await evaluateJointCoverage({ jointSource: reopenJoint, candidateStore: reopenCandidate, spaceId, mainKey, mainNumber, repoKey, headCommit: COMMIT, planRepoKeys: new Set([repoKey]), expectedCommits: { [repoKey]: COMMIT } })
    const byId = Object.fromEntries(coverage.expectations.map(item => [item.id, item]))
    check('J05', '从磁盘重读证据时按仓与候选核对：前置/后置计当前候选，待核实不静默放行', byId.J1.verified === true && byId.J1.phase === 'pre-merge' && byId.J2.verified === true && byId.J2.phase === 'post-delivery' && byId.J3.phase === 'unknown' && byId.J3.verified === false && coverage.complete === false && typeof jointDeliveryBlocker(coverage) === 'string', { blocker: jointDeliveryBlocker(coverage), expectations: coverage.expectations.map(item => ({ id: item.id, phase: item.phase, verified: item.verified })) })
    const probe = await expectCode(() => recordTool.execute({ main: ref, jointId: 'J1', repo: repoKey, command: 'node scripts/joint-check.mjs', exitCode: 0, commit: COMMIT, exchangeRef: 'exchange-missing' }, execAs('attacker-session')), 'CALLER_NOT_AUTHORIZED')
    check('J06', '未授权调用者在核对 exchangeRef 前被拒绝，不泄露空间内 exchangeId 是否存在', probe.code === 'CALLER_NOT_AUTHORIZED' && !String(probe.message ?? '').includes('不属于该空间'), { probe })
    const beforeLifecycle = evidenceOnDisk(spaceId)
    const lifecycleExec = text => ({ agent: { id: 'manager-session-1', session: { id: 'manager-session-1', header: { cwd: checkout, origin: 'main' }, readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }] } }, signal: new AbortController().signal })
    await tool('hive_pause_space').execute({ spaceId, reason: 'isolated joint gate check' }, lifecycleExec('暂停空间 ' + spaceId))
    const pausedRegister = await expectCode(() => register.execute({ main: ref, jointId: 'J4', summary: '不应写入', repos: [repoKey], phase: 'pre-merge' }, execAs('manager-session-1')), 'SPACE_NOT_ACTIVE')
    const pausedRecord = await expectCode(() => recordTool.execute({ main: ref, jointId: 'J1', repo: repoKey, command: 'node paused.mjs', exitCode: 0, commit: COMMIT }, execAs('owner-session-1')), 'SPACE_NOT_ACTIVE')
    const pausedDeclare = await expectCode(() => declareNoJoint.execute({ main: ref, reason: 'paused must not write' }, execAs('manager-session-1')), 'SPACE_NOT_ACTIVE')
    const afterPaused = evidenceOnDisk(spaceId)
    check('J07', '暂停空间时登记、回交、无需联验声明均零写入拒绝', pausedRegister.code === 'SPACE_NOT_ACTIVE' && pausedRecord.code === 'SPACE_NOT_ACTIVE' && pausedDeclare.code === 'SPACE_NOT_ACTIVE' && JSON.stringify(afterPaused) === JSON.stringify(beforeLifecycle), { pausedRegister, pausedRecord, pausedDeclare })
    await tool('hive_resume_space').execute({ spaceId }, lifecycleExec('恢复空间 ' + spaceId))
    openLifecycleGate(path.join(stateDir, 'lifecycle.json')).beginDisable({ reason: 'isolated joint disabled gate check' })
    const disabledRecord = await expectCode(() => recordTool.execute({ main: ref, jointId: 'J1', repo: repoKey, command: 'node disabled.mjs', exitCode: 0, commit: COMMIT }, execAs('owner-session-1')), 'SPACE_NOT_ACTIVE')
    const disabledRegister = await expectCode(() => register.execute({ main: ref, jointId: 'J4', summary: '不应写入', repos: [repoKey], phase: 'pre-merge' }, execAs('manager-session-1')), 'SPACE_NOT_ACTIVE')
    check('J08', 'Hive 停用且空间恢复活跃时联验工具仍零写入拒绝', disabledRecord.code === 'SPACE_NOT_ACTIVE' && disabledRegister.code === 'SPACE_NOT_ACTIVE' && JSON.stringify(evidenceOnDisk(spaceId)) === JSON.stringify(beforeLifecycle), { disabledRecord, disabledRegister })
    const report = { issue: 182, checkedAt: new Date().toISOString(), passed: checks.every(item => item.pass), checks }
    record(report)
    for (const item of checks) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
    if (!report.passed) process.exitCode = 1
  } finally {
    if (createdLink) { try { fs.unlinkSync(path.join(PLUGIN, 'node_modules')) } catch {} }
    if (removeTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exitCode = 1 })
