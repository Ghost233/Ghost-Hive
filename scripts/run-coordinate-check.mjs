#!/usr/bin/env node
// Isolated planner demo for Ghost-Hive #33 (T27 · multi-repo negotiation and plan handoff).
// Real Hive store, real Git repositories and the real coordination module; only the
// GitHub issue reads and the native workspace registry are deterministic fixtures.
// No Host, model or owner session is started: the demo proves that planning wakes
// at most one handoff per involved repository and never dispatches per issue.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { executeCoordinateIteration, validateOwnerReceipt, businessChangeId, itemContentHash } from '../plugin/dsh-ghost-hive/lib/coordinate.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COORD = 'acme-org/hive-coord'
const SERVICE = 'acme-org/service-alpha'
const UNUSED = 'acme-org/unused-tool'

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence-coordinate'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
}

function makeRepo(dir, fullName) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Fixture Author'])
  git(dir, ['config', 'user.email', 'author@example.invalid'])
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${fullName} fixture\n`)
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-qm', 'fixture'])
  git(dir, ['remote', 'add', 'origin', `https://github.com/${fullName}.git`])
  git(dir, ['update-ref', 'refs/remotes/origin/dev', 'HEAD'])
  return { dir, head: git(dir, ['rev-parse', 'HEAD']) }
}

function repoFacts(dir, fullName) {
  const [owner, name] = fullName.split('/')
  return {
    repoName: name,
    gitRoot: dir,
    remote: { name: 'origin', url: `https://github.com/${fullName}.git`, host: 'github.com', owner, repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
  }
}

function issue(fullName, number, overrides = {}) {
  return {
    number,
    title: overrides.title ?? `夹具工单 #${number}`,
    bodyExcerpt: overrides.bodyExcerpt ?? '',
    bodyTruncated: false,
    state: overrides.state ?? 'OPEN',
    labels: overrides.labels ?? [],
    url: `https://github.com/${fullName}/issues/${number}`,
    blockedBy: overrides.blockedBy ?? [],
    blockedByTotal: overrides.blockedBy?.length ?? 0,
    blockedByTruncated: false,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
  }
}

function dep(fullName, number) {
  return { host: 'github.com', owner: fullName.split('/')[0], repo: fullName.split('/')[1], number, key: `github.com/${fullName}#${number}`, repoKey: `github.com/${fullName}`, url: `https://github.com/${fullName}/issues/${number}`, title: '前置夹具' }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-coordinate-'))
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(args.out, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let exitCode = 0
  let evidence
  try {
    const coord = makeRepo(path.join(temp, 'repos/hive-coord'), COORD)
    const service = makeRepo(path.join(temp, 'repos/service-alpha'), SERVICE)
    const unused = makeRepo(path.join(temp, 'repos/unused-tool'), UNUSED)
    const stateDir = path.join(temp, 'hive-state')
    const store = openHiveStore(path.join(stateDir, 'spaces.json'))
    const created = store.createSpace({ name: '迭代协调演示空间', multiRepoMode: true })
    store.enableMultiRepo({
      spaceId: created.id,
      workspace: { id: 'ws-coord', path: coord.dir, title: 'hive-coord' },
      repoFacts: repoFacts(coord.dir, COORD),
    })
    store.bindWorkspace({
      spaceId: created.id,
      workspace: { id: 'ws-service', path: service.dir, title: 'service-alpha' },
      repoFacts: repoFacts(service.dir, SERVICE),
    })
    const space = store.getSpace(created.id)
    const coordOwner = space.coordinationRepo.owner
    const serviceOwner = space.businessRepos[0].owner

    const fixtures = new Map([
      [`github.com/${COORD}#101`, issue(COORD, 101, { title: '结算接口扩展', bodyExcerpt: ['业务变更: 结算接口增加退款字段', '互斥资源: db-migration', '涉及文件: src/api.ts'].join('\n'), blockedBy: [dep(SERVICE, 201)] })],
      [`github.com/${COORD}#102`, issue(COORD, 102, { title: '队列实现替换', labels: ['major-technical'], bodyExcerpt: '涉及文件: src/api.ts' })],
      [`github.com/${SERVICE}#201`, issue(SERVICE, 201, { title: '数据迁移脚本', bodyExcerpt: ['互斥资源: db-migration', '涉及文件: src/migration.ts'].join('\n') })],
      [`github.com/${SERVICE}#202`, issue(SERVICE, 202, { title: '端口调整', bodyExcerpt: '互斥资源: port-8080' })],
      [`github.com/${UNUSED}#301`, issue(UNUSED, 301, { title: '未绑定仓库的工单' })],
    ])
    const references = [`${COORD}#101`, `${COORD}#102`, `${SERVICE}#201`, `${SERVICE}#202`, `${UNUSED}#301`, `${COORD}#101`]
    const reads = []
    const readIssue = async ({ ref }) => {
      reads.push(ref.key)
      const found = fixtures.get(ref.key)
      if (!found) throw new Error(`unexpected read: ${ref.key}`)
      return structuredClone(found)
    }
    const registryRows = [
      { id: 'ws-coord', path: coord.dir, title: 'hive-coord', sessionIds: ['session-main'] },
      { id: 'ws-service', path: service.dir, title: 'service-alpha', sessionIds: ['session-main'] },
    ]
    const workspaceRegistry = { get: id => registryRows.find(row => row.id === id), list: () => registryRows }
    const makeAgent = text => ({
      session: {
        id: 'session-main',
        header: { id: 'session-main', cwd: coord.dir },
        readEvents: async () => text
          ? [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
            { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
          ]
          : [],
      },
      model: { current: () => ({ provider: 'fixture', model: 'fixture-model' }) },
    })
    const namedRefs = [`${COORD}#101`, `${COORD}#102`, `${SERVICE}#201`, `${SERVICE}#202`]
    const discussionText = '这批工单风险大吗？先讨论一下'
    const coord101Issue = issue(COORD, 101, { title: '结算接口扩展', bodyExcerpt: ['业务变更: 结算接口增加退款字段', '互斥资源: db-migration', '涉及文件: src/api.ts'].join('\n'), blockedBy: [dep(SERVICE, 201)] })
    const changeId1 = businessChangeId(`github.com/${COORD}#101`, 1, itemContentHash(coord101Issue))
    const startText = `制定迭代计划：${namedRefs.join(' ')}，并开工，协商，确认业务变更 ${changeId1}`
    const waitText = `制定迭代计划：${namedRefs.join(' ')}，协商，确认业务变更 ${changeId1}`
    const registeredText = '重新制定这批迭代计划'
    const consultCalls = []
    const fakeConsult = { submitConsultation: async input => { consultCalls.push(input); return { accepted: true, delivered: true, duplicate: consultCalls.filter(item => item.consultId === input.consultId).length > 1, consultId: input.consultId, ownerSessionId: `owner-session:${input.repository}` } } }
    const registeredIntake = {
      spaceId: space.id, repoKey: `github.com/${COORD}`, number: 101,
      mainSessionId: 'session-main',
      startIntent: { requested: true, requestedAt: runId, sessionId: 'session-main' },
    }
    const intakeStore = { listTakeovers: () => [registeredIntake] }
    const common = (text, refs = references) => ({ listSpaces: () => store.listSpaces(), workspaceRegistry, agent: makeAgent(text), spaceId: space.id, references: refs, readIssue })

    check('C01', 'Two repositories are really bound in the isolated Hive store and every owner session is still null',
      space.multiRepoMode && space.businessRepos.length === 1 && coordOwner.sessionId === null && serviceOwner.sessionId === null,
      { coordinationRepo: space.coordinationRepo.workspacePath, businessRepo: space.businessRepos[0].workspacePath, coordOwner: coordOwner.sessionId, serviceOwner: serviceOwner.sessionId })

    const discussion = await executeCoordinateIteration(common(discussionText))
    const plan = discussion.plan
    const changeId = plan.businessChanges[0]?.id
    check('C02', 'One batch read: every bound reference is read exactly once, the duplicate is deduplicated, and the unbound repository is never read',
      reads.length === 4 && new Set(reads).size === 4 && !reads.includes(`github.com/${UNUSED}#301`) && reads.filter(key => key === `github.com/${COORD}#101`).length === 1,
      { reads })
    check('C03', 'Owner handoff is one envelope per involved repository, not one per analysed issue',
      plan.participants.length === 2 && plan.handoff.ownerEnvelopes.length === 2 && plan.wakePlan.wakesPerIssue === 0 && plan.wakePlan.sessionsCreated === 0,
      { participants: plan.participants.map(item => item.repoKey), envelopes: plan.handoff.ownerEnvelopes.map(item => ({ requestId: item.requestId, issueKeys: item.issueKeys })), wakePlan: plan.wakePlan })
    const item101 = plan.items.find(item => item.number === 101)
    check('C04', 'The plan lists owners, a cross-repo dependency, mutual-exclusion resources and joint verification',
      plan.participants.every(item => item.owner?.id) &&
      plan.dependencies.edges.some(item => item.from === `github.com/${SERVICE}#201` && item.to === `github.com/${COORD}#101`) &&
      plan.resourceConflicts.some(item => item.kind === 'shared-resource' && item.resource === 'db-migration') &&
      plan.resourceConflicts.some(item => item.kind === 'workspace') &&
      plan.resourceConflicts.some(item => item.kind === 'file-overlap' && item.resource === 'src/api.ts') &&
      plan.jointVerification.length === 1 &&
      plan.jointVerification[0].ownerIds.length === 2,
      { conflicts: plan.resourceConflicts, jointVerification: plan.jointVerification, edges: plan.dependencies.edges })

    check('C05', 'Without user-turn evidence the plan is a read-only discussion: no start, no confirmations, no handoff',
      plan.authorization.mode === 'none' && plan.dispatch.state === 'read-only-discussion' && plan.dispatch.started === false &&
      plan.dispatch.dispatched === false && plan.businessChanges[0].approved === false && discussion.deliveries === undefined,
      { changeId, authorization: plan.authorization, dispatch: plan.dispatch })

    const second = await executeCoordinateIteration({ ...common(startText), consult: fakeConsult })
    check('C06', 'With the exact user confirmations and an explicit start the plan is ready and hands off once per repository, yet still dispatches nothing',
      second.plan.authorization.mode === 'user-direct-instruction' && second.plan.dispatch.state === 'ready-for-dispatch' &&
      second.plan.dispatch.started === true && second.plan.dispatch.dispatched === false && second.plan.businessChanges[0].approved === true &&
      second.deliveries.length === 2 && second.deliveries.every(item => item.delivered === true && item.duplicate === false) &&
      consultCalls.length === 2 && consultCalls.every(item => item.coordinator === true),
      { dispatch: second.plan.dispatch, change: second.plan.businessChanges[0], deliveries: second.deliveries })

    const third = await executeCoordinateIteration({ ...common(waitText), consult: fakeConsult })
    check('C07', 'User-named batch without a start stays waiting; a repeated handoff reuses the same consult IDs instead of waking again',
      third.plan.dispatch.state === 'waiting-for-start' && third.plan.dispatch.started === false &&
      consultCalls.length === 4 && consultCalls.slice(2).every(item => /plan:/.test(item.consultId)) &&
      second.deliveries[0].consultId === third.deliveries[0].consultId && third.deliveries.every(item => item.duplicate === true),
      { dispatch: third.plan.dispatch, firstIds: second.deliveries.map(item => item.consultId), secondIds: third.deliveries.map(item => item.consultId) })

    const fourth = await executeCoordinateIteration({ ...common(registeredText, [`${COORD}#101`]), intakeStore })
    check('C08', 'A start intent already registered by the #19 takeover marks the plan started without a new user command; the unconfirmed business change still blocks dispatch',
      fourth.plan.authorization.mode === 'registered-intake' && fourth.plan.dispatch.started === true && fourth.plan.dispatch.state === 'blocked-user-confirmation' && fourth.plan.dispatch.dispatched === false,
      { authorization: fourth.plan.authorization, dispatch: fourth.plan.dispatch })

    const handoffPlan = second.plan
    const serviceConsultId = handoffPlan.handoff.ownerEnvelopes.find(envelope => envelope.repoKey === `github.com/${SERVICE}`).consultId
    const ledgerStatus = {
      consults: Object.fromEntries(handoffPlan.handoff.ownerEnvelopes.map(envelope => [envelope.consultId, { ownerId: envelope.ownerId, ownerSessionId: `owner-session:${envelope.repoKey}`, delivered: true }])),
      replies: Object.fromEntries(handoffPlan.handoff.ownerEnvelopes.map(envelope => [(`reply:${envelope.consultId}`), { routed: true, toSessionId: 'session-main', fromSessionId: `owner-session:${envelope.repoKey}` }])),
    }
    const validReceipt = validateOwnerReceipt(handoffPlan, { repoKey: `github.com/${SERVICE}`, ownerId: serviceOwner.id, issueKeys: [`github.com/${SERVICE}#201`, `github.com/${SERVICE}#202`], summary: '业务仓负责人已读回批量计划' }, { consultStatus: ledgerStatus, mainSessionId: 'session-main' })
    const verify = (receipt, status = null) => validateOwnerReceipt(handoffPlan, receipt, status ? { consultStatus: status, mainSessionId: 'session-main' } : {})
    const outOfRepo = verify({ repoKey: `github.com/${UNUSED}`, issueKeys: [`github.com/${UNUSED}#301`] })
    const wrongOwner = verify({ repoKey: `github.com/${SERVICE}`, ownerId: coordOwner.id, issueKeys: [`github.com/${SERVICE}#201`] })
    const wrongIssue = verify({ repoKey: `github.com/${SERVICE}`, issueKeys: [`github.com/${COORD}#101`] })
    const arbitrary = verify('not-an-object')
    const foreignReply = verify({ repoKey: `github.com/${SERVICE}`, ownerId: serviceOwner.id, issueKeys: [`github.com/${SERVICE}#201`] }, {
      consults: ledgerStatus.consults,
      replies: { [`reply:${serviceConsultId}`]: { routed: true, toSessionId: 'session-intruder', fromSessionId: `owner-session:github.com/${SERVICE}` } },
    })
    const missingLedger = verify({ repoKey: `github.com/${SERVICE}`, ownerId: serviceOwner.id, issueKeys: [`github.com/${SERVICE}#201`] }, { consults: {}, replies: {} })
    check('C09', 'Only ledger-verified receipts count as handed off; out-of-bound repo/owner/issue, arbitrary objects and foreign replies stay pending-verification',
      validReceipt.accepted === true && validReceipt.status === 'verified' &&
      [outOfRepo, wrongOwner, wrongIssue, arbitrary, foreignReply, missingLedger].every(item => item.accepted === false && item.status === 'pending-verification'),
      { validReceipt: validReceipt.receipt, outOfRepo, wrongOwner, wrongIssue, arbitrary, foreignReply, missingLedger })

    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({ references, fixtures: [...fixtures.entries()].map(([key, value]) => ({ key, ...value })), boundRepos: [COORD, SERVICE], unboundRepo: UNUSED }, null, 2) + '\n')
    evidence = {
      schema: 'dsh-ghost-hive.coordinate-evidence.v1',
      task: 'Ghost-Hive#33 · T27',
      runId,
      result: failures.length === 0 ? 'pass' : 'fail',
      mode: 'isolated planner demo (real store + real Git repos + real coordination module; fixture issue reads and workspace registry; no Host, model or owner session)',
      checks,
      failures,
      space: { id: space.id, coordinationRepo: space.coordinationRepo.workspacePath, businessRepos: space.businessRepos.map(item => item.workspacePath), ownerSessionIds: [coordOwner.sessionId, serviceOwner.sessionId] },
      outputs: {
        first: { planId: plan.planId, participants: plan.participants.map(item => ({ repoKey: item.repoKey, ownerId: item.owner.id, issueKeys: item.issueKeys })), dispatch: plan.dispatch, businessChange: plan.businessChanges[0], notifications: plan.notifications },
        second: { planId: second.plan.planId, dispatch: second.plan.dispatch },
        third: { planId: third.plan.planId, dispatch: third.plan.dispatch, authorization: third.plan.authorization },
        receipts: { validReceipt, outOfRepo, wrongOwner, wrongIssue, arbitrary, foreignReply, missingLedger },
      },
    }
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.coordinate-evidence.v1', task: 'Ghost-Hive#33 · T27', runId, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (args.keepTemp) fs.writeFileSync(path.join(rawDir, 'temp-path.txt'), temp + '\n')
    else fs.rmSync(temp, { recursive: true, force: true })
  }
  fs.mkdirSync(args.out, { recursive: true })
  fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write(`${item.pass ? 'PASS' : 'FAIL'} ${item.id} ${item.description}\n`)
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write(`RESULT ${evidence.result} (${evidence.checks.filter(item => item.pass).length}/${evidence.checks.length} checks)\n`)
  return exitCode
}

process.exitCode = await main()
