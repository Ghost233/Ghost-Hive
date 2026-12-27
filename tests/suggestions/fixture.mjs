import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openOfflineStore } from '../../plugin/dsh-ghost-hive/lib/offline-store.js'
import { createDecisionService } from '../../plugin/dsh-ghost-hive/lib/decisions.js'
import { openSuggestionStore } from '../../plugin/dsh-ghost-hive/lib/suggestions/store.js'
import { createSuggestionService } from '../../plugin/dsh-ghost-hive/lib/suggestions/service.js'

export const REPO_KEY = 'github.com/acme-org/service'
export const OWNER_SESSION = 'owner-session'
export const MANAGER_SESSION = 'manager-session'

export function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-200-test-'))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const repoDir = path.join(root, 'repo')
  fs.mkdirSync(repoDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = store.createSpace({ name: 'Demo' })
  const spaceId = created.id
  store.bindWorkspace({
    spaceId,
    workspace: { id: 'ws-a', path: repoDir, title: 'service', sessionIds: [OWNER_SESSION, MANAGER_SESSION] },
    repoFacts: {
      devBranch: { name: 'dev' },
      account: { login: 'bot' },
      remote: { host: 'github.com', owner: 'acme-org', repo: 'service', url: 'https://github.com/acme-org/service' },
      gitRoot: repoDir,
      repoName: 'service',
    },
  })
  store.setOwnerSession({ spaceId, sessionId: OWNER_SESSION })
  store.setManagerSession({ spaceId, sessionId: MANAGER_SESSION })
  const space = () => store.getSpace(spaceId)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const offlineStore = openOfflineStore(path.join(stateDir, 'offline.json'))
  const executionRecords = []
  const executionStore = { list: () => structuredClone(executionRecords) }
  const decisionService = createDecisionService({ stateDir })
  const ledgerPath = path.join(stateDir, 'suggestions.json')
  const openLedger = () => openSuggestionStore(ledgerPath)
  const openService = ({ ledger = openLedger(), lifecycle = { canAct: () => true }, store: storeArg = store, intakeStore: intakeArg = intakeStore } = {}) => createSuggestionService({
    store: storeArg, intakeStore: intakeArg, executionStore, reviewStore, offlineStore,
    decisions: decisionService, ledger, lifecycle,
  })
  let seq = 0
  const refFor = number => ({ repoKey: REPO_KEY, number, key: `${REPO_KEY}#${number}` })
  function ensureTakeover(number) {
    const ref = refFor(number)
    if (!intakeStore.getTakeover(ref)) {
      intakeStore.takeOver({
        space: space(), ref,
        issue: { title: `工单 ${number}`, body: '真实工单正文', url: `https://github.com/acme-org/service/issues/${number}` },
        sessionId: MANAGER_SESSION,
      })
    }
    return ref
  }
  function seedReviewFailure({ number = 12, findingSummary = '缺少交付契约文档，验收步骤不明', command = 'npm run verify-contract' } = {}) {
    ensureTakeover(number)
    seq += 1
    const candidateCommit = number.toString(16).padStart(39, '0') + (seq % 10)
    const execSession = `exec-session-${number}`
    const started = reviewStore.start({
      space: space(), intake: { repoKey: REPO_KEY, number }, executionId: `exec-${number}-${seq}`,
      executorSessionId: execSession, worktreePath: repoDir, branch: `issue/${number}`,
      baseCommit: 'a'.repeat(40),
      requirements: { source: `https://github.com/acme-org/service/issues/${number}`, title: `工单 ${number}`, body: '真实需求正文' },
      reviewer: { sessionId: 'reviewer-session' }, candidateCommit,
    })
    const axes = Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(k => [k, { checked: true, evidence: '已逐项核对' }]))
    reviewStore.submitRound(started.id, {
      reviewerSessionId: 'reviewer-session', axes,
      findings: [{ category: 'other', summary: findingSummary, evidence: 'diff 第 10 行缺少契约引用' }],
      tests: [{ command, exitCode: 1, summary: '契约测试失败', native: { sessionId: execSession, seq: 40 + seq, head: candidateCommit, cwd: repoDir } }],
    })
    return started.id
  }
  function seedExternalHold({ number = 12, reason = '外部新增子单改变范围，需用户确认', decision = 'wait-for-confirmation' } = {}) {
    const ref = ensureTakeover(number)
    seq += 1
    intakeStore.recordExternalReview({
      ref, sessionId: MANAGER_SESSION,
      review: { version: 1, checkedAt: new Date().toISOString(), requestedKey: ref.key, decision, summary: reason, targets: [], items: [], fingerprint: `fp-${number}-${seq}` },
      holds: [{ key: ref.key, code: 'scope-expanded', reason }],
    })
  }
  function seedRecoveryActivity({ number = 12, type = 'recovery-failed', detail = '恢复重连后工具回执核对脚本失败' } = {}) {
    ensureTakeover(number)
    intakeStore.recordActivity({ repoKey: REPO_KEY, number, type, sessionId: OWNER_SESSION, detail })
  }
  function seedOfflineFailure({ number = 13, reason = '离线外部回执写入失败：网络超时 ECONNRESET' } = {}) {
    offlineStore.begin({
      spaceId, repoKey: REPO_KEY, number, issueKey: `${REPO_KEY}#${number}`,
      authorization: { fingerprint: `auth-${number}` }, requirement: { digest: `dg-${number}` },
      worktree: { path: repoDir, branch: `issue/${number}`, head: number.toString(16).padStart(40, '0') },
      receipts: [{ id: `rc-${number}`, kind: 'comment', state: 'failed', reason }],
      reason: '宿主离线期间保留现场',
    })
  }
  const sources = () => ({ intakeStore, executionStore, reviewStore, offlineStore })
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true })
  return {
    root, stateDir, repoDir, store, space, spaceId, repoKey: REPO_KEY,
    intakeStore, reviewStore, offlineStore, executionStore, executionRecords, decisionService,
    ledgerPath, openLedger, openService, ensureTakeover, seedReviewFailure, seedExternalHold, seedRecoveryActivity, seedOfflineFailure, sources, cleanup,
  }
}
