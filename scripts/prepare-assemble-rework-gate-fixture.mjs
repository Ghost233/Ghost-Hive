// Isolated end-to-end Host check for Ghost-Hive #44 (T35) + #45 joint gate:
// the real installed DSH Host runs the native manager session; after a trusted
// upstream change invalidates a merged downstream, the registered rework ledger
// must block the formal hive_assemble_final_candidate tool with ZERO remote
// writes, and the normal external-change flow must have persisted that ledger.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntegrationSettleStore } from '../plugin/dsh-ghost-hive/lib/integration-settle-store.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '..')
const runId = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-assemble-gate-' + runId + '-'))

function parseArgs(argv) {
  const out = { out: path.join(project, 'docs/evidence/assemble-rework-gate'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

const options = parseArgs(process.argv.slice(2))
const rawDir = path.join(options.out, 'raw')
fs.mkdirSync(rawDir, { recursive: true })

const stateDir = path.join(root, 'hive-state')
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })

const REPO = 'github.com/acme-org/service-alpha'
const ROOT_KEY = REPO + '#100'
const CHILD_KEY = REPO + '#101'

const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
const { openHiveStore } = await import('../plugin/dsh-ghost-hive/lib/store.js')
const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
const spaceRecord = hiveStore.createSpace({ name: 'Alpha 单仓空间' })
const spaceId = spaceRecord.id
// Bind the fixture repository so the production tool can resolve the main target.
hiveStore.bindWorkspace({
  spaceId,
  // The Host check patches the real workspace path and session id into the
  // durable store after registering the manager workspace.
  workspace: { id: 'ws-alpha', path: path.join(root, 'workspace'), title: 'Alpha workspace' },
  repoFacts: {
    repoName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com', configuredLogin: 'alice', reason: 'fixture' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
  },
})
fs.mkdirSync(path.join(root, 'workspace'), { recursive: true })
// The main session id is not known until the Host creates the manager session;
// the fixture claims no main session and the Host re-takeover binds it.
intakeStore.takeOver({
  space: { id: spaceId, name: 'Alpha 单仓空间' },
  ref: { repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 100, key: ROOT_KEY, ownerRepo: 'acme-org/service-alpha' },
  issue: {
    url: 'https://' + REPO + '/issues/100', title: '主单 #100', state: 'OPEN', labels: ['ready-for-agent'],
    bodyExcerpt: '## 要构建什么\n主单正文。', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00Z',
  },
  sessionId: 'session-main-1',
  startRequested: true,
  claimMainSession: false,
})
intakeStore.takeOverPlan({
  space: { id: spaceId, name: 'Alpha 单仓空间' },
  rootRef: { repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 100, key: ROOT_KEY },
  rootIssue: {
    url: 'https://' + REPO + '/issues/100', title: '主单 #100', state: 'OPEN', labels: ['ready-for-agent'],
    bodyExcerpt: '## 要构建什么\n主单正文。', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00Z',
  },
  plan: { version: 1, items: [
    { key: ROOT_KEY, role: 'root', included: true, requirementRevision: 3 },
    { key: CHILD_KEY, role: 'child', included: true, iterationKey: ROOT_KEY, dependencies: [ROOT_KEY], requirementRevision: 1 },
  ] },
  included: [{
    ref: { repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 101, key: CHILD_KEY },
    issue: {
      url: 'https://' + REPO + '/issues/101', title: '下游 #101', state: 'CLOSED', labels: ['ready-for-agent'],
      bodyExcerpt: '## 要构建什么\n下游正文。', bodyTruncated: false, updatedAt: '2026-12-21T10:00:00Z',
    },
    item: { role: 'child', included: true, iterationKey: ROOT_KEY },
  }],
  sessionId: 'session-main-1',
  startRequested: true,
  claimMainSession: false,
})

const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
const childIntake = intakeStore.getTakeover({ repoKey: REPO, number: 101 })
const acquired = executionStore.acquireSeat({
  space: { id: spaceId }, intake: childIntake,
  slot: { slotId: 'slot-assemble', status: 'granted', spaceId, issueKey: CHILD_KEY },
})
executionStore.update(acquired.record.id, next => {
  next.sessionId = 'session-repair-101'
  next.originalSessionId = 'session-original-101'
  next.sessions = [
    { sessionId: 'session-original-101', replaces: null, reason: 'initial' },
    { sessionId: 'session-repair-101', replaces: 'session-original-101', reason: 'user-requested' },
  ]
  next.status = 'active'
  next.deliveries.push({ id: 'round-101-r1', sessionId: 'session-repair-101', requestedAt: '2026-12-21T00:00:00.000Z', acceptedAt: '2026-12-21T00:00:01.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: ROOT_KEY, revision: 1 } })
})

const settleStore = openIntegrationSettleStore(path.join(stateDir, 'integration-settles.json'))
const settle = settleStore.register({
  spaceId, issueKey: CHILD_KEY, repoKey: REPO, number: 101,
  integrationMergeId: 'merge-fixture-101', iterationId: 'iteration-fixture-100', executionPrId: 'pr-fixture-101',
  candidateCommit: 'a'.repeat(40), mergeCommit: 'b'.repeat(40), branch: 'hive/work/101', eventWatermark: null,
})
settleStore.update(settle.record.id, next => {
  next.status = 'closed'
  next.close = { state: 'closed', closedAt: '2026-12-21T01:00:00.000Z', readBackAt: '2026-12-21T01:00:01.000Z', eventId: '77', actor: 'alice' }
})

// Pre-persist the rework ledger exactly as a live #30 invalidation would: the
// fixture lacks an approved adapter, so planReworkFromStores is the minimal
// truthful entry and it never writes GitHub.
const { openDownstreamReworkStore } = await import('../plugin/dsh-ghost-hive/lib/downstream-rework-store.js')
const { planReworkFromStores } = await import('../plugin/dsh-ghost-hive/lib/downstream-rework.js')
const reworkStore = openDownstreamReworkStore(path.join(stateDir, 'rework.json'))
const planned = planReworkFromStores({
  spaceId,
  rootKey: ROOT_KEY,
  plan: intakeStore.getTakeover({ repoKey: REPO, number: 100 }).plan,
  originKeys: [ROOT_KEY],
  intakeStore,
  executionStore,
  settleStore,
  reworkStore,
  now: '2026-12-22T00:00:00.000Z',
})
if (!planned.planned || planned.entries.length !== 1) throw new Error('fixture rework planning failed: ' + JSON.stringify(planned))

const evidence = {
  schema: 'dsh-ghost-hive.assemble-rework-gate-fixture.v1',
  task: 'Ghost-Hive#44+#45',
  runId,
  root: options.keepTemp ? root : null,
  stateDir,
  ledger: {
    spaceId,
    intakeKeys: [ROOT_KEY, CHILD_KEY],
    childSettle: { id: settle.record.id, candidateCommit: 'a'.repeat(40), mergeCommit: 'b'.repeat(40) },
    execution: { sessionId: 'session-repair-101', originalSessionId: 'session-original-101' },
    currentPlanRevisions: { root: 3, child: 1 },
  },
  note: 'The Host run performs the native external-change round itself; this file is the persisted fixture the Host reads.',
}
fs.writeFileSync(path.join(rawDir, 'fixture.json'), JSON.stringify(evidence, null, 2) + '\n')
process.stdout.write('fixture ready at ' + stateDir + '\n')
if (!options.keepTemp) process.stdout.write('temporary root: ' + root + ' (kept because the Host check reuses it)\n')
