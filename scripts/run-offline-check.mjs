// T54a GitHub 离线隔离演示。真实 Git 工作树/裸远端/提交/测试 + 严格合成 gh；
// 只做只读 GitHub 调用，远端写由合成 gh 直接拒绝；离线用本地标志模拟，不关本机网络。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { openOfflineStore } from '../plugin/dsh-ghost-hive/lib/offline-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { readGitHubIssue } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { inspectSceneDrift } from '../plugin/dsh-ghost-hive/lib/manual-change.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { allSpaceRepos, repositoryKey } from '../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { beginOfflineWork, gateOfflineAction, reconcileOutcome, readWorktreeFacts, receiptsFromExecution } from '../plugin/dsh-ghost-hive/lib/offline.js'
import { executeProgressQuery } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { runOfflineHostChecks } from './run-offline-host-check.mjs'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_KEY = 'github.com/acme-org/service'

const GH_SCRIPT = [
  '#!/bin/sh',
  'log="${FAKE_GH_LOG:?}"',
  'printf \'%s\\n\' "$*" >> "$log"',
  'cmd="$1 $2"',
  'case "$cmd" in',
  '  "issue view")',
  '    if [ -f "${FAKE_GH_OFFLINE_FLAG:-/nonexistent}" ]; then',
  '      printf \'%s\\n\' "error connecting to github.com: dial tcp: lookup github.com: no such host" >&2',
  '      exit 1',
  '    fi',
  '    cat "${FAKE_GH_ISSUE_JSON:?}"',
  '    exit 0',
  '    ;;',
  '  "api user")',
  '    if [ -f "${FAKE_GH_OFFLINE_FLAG:-/nonexistent}" ]; then',
  '      printf \'%s\\n\' "error connecting to github.com: dial tcp: lookup github.com: no such host" >&2',
  '      exit 1',
  '    fi',
  '    printf \'%s\\n\' alice',
  '    exit 0',
  '    ;;',
  'esac',
  'printf \'%s\\n\' "fake gh refused non-read command: $*" >&2',
  'exit 9',
  '',
].join('\n')

function parseArgs(argv) {
  const args = { out: path.join(ROOT, 'docs/evidence/offline'), keepTemp: false, host: false }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--out' && argv[index + 1]) args.out = argv[++index]
    else if (argv[index] === '--keep-temp') args.keepTemp = true
    else if (argv[index] === '--host') args.host = true
  }
  return args
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 16 * 1024 * 1024 })
  return stdout.trim()
}

function makeRunId() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + Math.random().toString(16).slice(2, 8)
}

function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n') }

function makeCaller(cwd, text) {
  return {
    session: {
      id: 'session-main',
      header: { cwd, parentSession: null, origin: 'root', delegationDepth: 0 },
      readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }],
    },
    model: { current: () => null },
  }
}

function makeRegistry(cwd) {
  const workspace = { id: 'ws-1', path: cwd, sessionIds: ['session-main'] }
  return { get: () => workspace, list: () => [workspace] }
}

function makeIntake() {
  return {
    id: 'intake-73', spaceId: 'space-1', spaceName: 'Alpha 单仓空间', mainSessionId: 'session-main',
    repoKey: REPO_KEY, host: 'github.com', owner: 'acme-org', repo: 'service', number: 73,
    url: 'https://github.com/acme-org/service/issues/73', title: 'T54a GitHub 离线', issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: 'session-main', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-22T01:00:01.000Z', sessionId: 'session-main', model: null },
    scope: { state: 'active' }, queue: {}, activity: [], createdAt: '2026-12-22T01:00:00.000Z', updatedAt: '2026-12-22T01:00:01.000Z',
  }
}

function makeSpace(workspacePath) {
  return {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.host) return runOfflineHostChecks(args)
  const runId = makeRunId()
  const out = path.resolve(args.out)
  const raw = path.join(out, 'raw')
  fs.mkdirSync(raw, { recursive: true })
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-offline-check-'))
  const checks = []
  const check = (id, title, expected, actual, pass) => {
    checks.push({ id, title, expected, actual, pass: pass === true })
    process.stdout.write(`${pass === true ? '✔' : '✖'} ${id} ${title}\n`)
    return pass === true
  }
  let exitCode = 1
  try {
    const repo = path.join(temp, 'repo')
    const remote = path.join(temp, 'remote.git')
    const worktree = path.join(temp, 'worktree')
    const branch = 'issue/73-github-offline'
    const bin = path.join(temp, 'bin')
    fs.mkdirSync(repo)
    fs.mkdirSync(bin)
    await git(repo, ['init', '-b', 'main'])
    await git(repo, ['config', 'user.email', 'hive@example.test'])
    await git(repo, ['config', 'user.name', 'Hive Test'])
    // 受支持的只读凭据路由：生产代码只从这种 helper 形式提取 GH_CONFIG_DIR。
    await git(repo, ['config', 'credential.https://github.com.helper', '!env GH_CONFIG_DIR=' + path.join(temp, 'gh-config') + ' gh auth git-credential'])
    fs.writeFileSync(path.join(repo, 'README.md'), '# offline fixture\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'initial'])
    await git(repo, ['checkout', '-b', 'dev'])
    fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'dev base'])
    await git(temp, ['init', '--bare', remote])
    await git(repo, ['push', remote, 'dev'])
    await git(repo, ['worktree', 'add', '-b', branch, worktree, 'dev'])

    const gh = path.join(bin, 'gh')
    fs.writeFileSync(gh, GH_SCRIPT)
    fs.chmodSync(gh, 0o755)
    const ghLog = path.join(temp, 'gh-calls.log')
    fs.writeFileSync(ghLog, '')
    const offlineFlag = path.join(temp, 'github-offline')
    const issueJson = path.join(temp, 'issue.json')
    const issuePayload = { number: 73, title: 'T54a GitHub 离线', body: '', state: 'OPEN', labels: [], url: 'https://github.com/acme-org/service/issues/73', author: { login: 'alice' }, updatedAt: '2026-12-22T01:00:00Z', closedAt: null, subIssues: { nodes: [], totalCount: 0 }, parent: null, blockedBy: { nodes: [], totalCount: 0 } }
    writeJson(issueJson, issuePayload)
    process.env.PATH = bin + ':' + process.env.PATH
    process.env.FAKE_GH_LOG = ghLog
    process.env.FAKE_GH_OFFLINE_FLAG = offlineFlag
    process.env.FAKE_GH_ISSUE_JSON = issueJson

    const stateDir = path.join(temp, 'state')
    const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
    const offlineStore = openOfflineStore(path.join(stateDir, 'offline.json'))
    const intake = makeIntake()
    const space = makeSpace(worktree)
    const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: 'space-1', issueKey: REPO_KEY + '#73' } })
    const executionId = acquired.record.id
    const base = await git(worktree, ['rev-parse', 'HEAD'])
    executionStore.update(executionId, next => {
      next.worktreeId = 'worktree-1'; next.worktreePath = worktree; next.branch = branch; next.baseCommit = base
      next.status = 'settled'; next.sessionId = 'session-exec'; next.originalSessionId = 'session-exec'
      next.sessions = [{ sessionId: 'session-exec', openedAt: '2026-12-22T01:00:02.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-22T01:00:03.000Z', workspaceId: 'ws-1' }]
    })
    executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
    executionStore.update(executionId, next => {
      next.deliveries.push({ id: 'round-1', sessionId: 'session-exec', requestedAt: '2026-12-22T01:01:00.000Z', acceptedAt: '2026-12-22T01:01:01.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null })
    })
    const execution = executionStore.getByIssue(REPO_KEY, 73)
    const worktreeFacts = await readWorktreeFacts({ worktreePath: worktree })

    // O01: action classification
    const localActions = ['local-modify', 'local-test', 'local-review', 'local-commit']
    const remoteActions = ['remote-takeover', 'remote-push', 'remote-pr-create', 'remote-merge', 'remote-close-issue']
    const gateLocal = localActions.map(action => gateOfflineAction({ state: 'offline' }, action).allowed)
    const gateRemote = remoteActions.map(action => gateOfflineAction({ state: 'offline' }, action).allowed)
    check('O01', '离线时本地修改/测试/审查/提交可继续，远端变更、接管及依赖远端的操作等待',
      'local all allowed; remote all waiting', { gateLocal, gateRemote },
      gateLocal.every(Boolean) && gateRemote.every(value => value === false))

    // O02: incomplete or unauthorized work is not registered
    const refusedUnauthorized = beginOfflineWork({ store: offlineStore, intake: { ...intake, startIntent: { requested: false } }, execution, worktree: worktreeFacts })
    const refusedBranch = beginOfflineWork({ store: offlineStore, intake, execution, worktree: { ...worktreeFacts, branch: 'other' } })
    check('O02', '未授权或上下文不完整的任务不登记为离线继续',
      'both waiting-remote; store empty',
      { unauthorized: refusedUnauthorized.state, missingAuth: refusedUnauthorized.missing, branch: refusedBranch.state, missingBranch: refusedBranch.missing, episodes: offlineStore.list().length },
      refusedUnauthorized.started === false && refusedBranch.started === false && offlineStore.list().length === 0)

    // O03: authorized, context-complete work continues locally
    const started = beginOfflineWork({ store: offlineStore, intake, execution, worktree: worktreeFacts, receipts: receiptsFromExecution(execution) })
    const episode = started.episode
    const remoteRefsBefore = await git(remote, ['show-ref'])
    const mainHeadBefore = await git(repo, ['rev-parse', 'HEAD'])
    const mainStatusBefore = await git(repo, ['status', '--porcelain=v1'])
    fs.writeFileSync(path.join(worktree, 'offline-feature.txt'), 'authorized local work\n')
    fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'tests/offline-local.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('offline local test', () => { assert.equal(1 + 1, 2) })\n")
    const localTest = await execFileAsync(process.execPath, ['--test', 'tests/offline-local.test.mjs'], { cwd: worktree, maxBuffer: 8 * 1024 * 1024 }).then(() => 0).catch(error => error?.code ?? 1)
    const drift = await inspectSceneDrift({ worktreePath: worktree, scene: { branch, baseCommit: base, currentCandidateCommit: worktreeFacts.head }, boundRemote: null })
    await git(worktree, ['add', 'offline-feature.txt', 'tests/offline-local.test.mjs'])
    await git(worktree, ['commit', '-m', 'offline: authorized local modification and test'])
    const localHead = await git(worktree, ['rev-parse', 'HEAD'])
    const remoteRefsAfterLocal = await git(remote, ['show-ref'])
    const mainHeadAfter = await git(repo, ['rev-parse', 'HEAD'])
    const mainStatusAfter = await git(repo, ['status', '--porcelain=v1'])
    check('O03', '隔离工作树内可继续本地修改、真实测试、本地审查与提交；远端与主检出不变',
      'test exit 0; review explainable with uncommitted work; new commit; remote refs and main checkout unchanged',
      { start: started.started, testExit: localTest, review: { explainable: drift.explainable, uncommitted: drift.uncommitted.length, conflicts: drift.conflicts }, head: localHead, base, remoteUnchanged: remoteRefsBefore === remoteRefsAfterLocal, mainUnchanged: mainHeadBefore === mainHeadAfter && mainStatusBefore === mainStatusAfter },
      started.started === true && localTest === 0 && drift.explainable === true && drift.uncommitted.length >= 1 && localHead !== base && remoteRefsBefore === remoteRefsAfterLocal && mainHeadBefore === mainHeadAfter && mainStatusBefore === mainStatusAfter)

    // O04: strict synthetic gh refuses any remote write
    const writeAttempt = await execFileAsync(gh, ['pr', 'create', '--title', 'offline must not write'], { env: process.env }).then(() => ({ code: 0, stderr: '' })).catch(error => ({ code: error?.code ?? null, stderr: String(error?.stderr ?? '') }))
    const ghCalls = fs.readFileSync(ghLog, 'utf8').split('\n').filter(Boolean)
    check('O04', '严格合成 gh 只执行既定只读命令：远端写被拒绝且没有发生',
      'exit 9 refusal, logged, no write command executed',
      { code: writeAttempt.code, stderr: writeAttempt.stderr.trim(), calls: ghCalls },
      writeAttempt.code === 9 && ghCalls.some(line => line.startsWith('pr create')) && !ghCalls.some(line => /^api (PATCH|POST|PUT|DELETE)/.test(line)))

    // O05: online read works; offline read is classified as unavailable
    const ref = { host: 'github.com', owner: 'acme-org', repo: 'service', number: 73, repoKey: REPO_KEY, url: 'https://github.com/acme-org/service/issues/73', key: REPO_KEY + '#73' }
    const onlineIssue = await readGitHubIssue({ repoPath: repo, ref, env: process.env })
    fs.writeFileSync(offlineFlag, '1')
    const offlineError = await readGitHubIssue({ repoPath: repo, ref, env: process.env }).then(() => null).catch(error => error)
    check('O05', 'GitHub 不可达被识别为等待而不是完成；同一只读入口在线时仍能读取',
      'online reads issue; offline githubState=unavailable and no issue data',
      { onlineNumber: onlineIssue.number, offlineCode: offlineError?.code, offlineState: offlineError?.githubState, remoteUnavailable: offlineError?.remoteUnavailable, message: offlineError?.message },
      onlineIssue.number === 73 && offlineError?.githubState === 'unavailable' && offlineError?.remoteUnavailable === true)

    // Build the internal capacity service: its reconnect entry is the production path.
    const { capacityService } = createCapacityService(
      { get: () => null, on: () => {} },
      { multiRepo: { allSpaceRepos, repositoryKey }, store: { getSpace: () => space }, intakeStore: { listTakeovers: () => [intake] }, executionStore, worktreeStore: null, offlineStore, nativeServices: () => ({}) },
      { capacityDispatchOverride: async () => ({}), capacityReadIssue: readGitHubIssue },
    )

    const readIssue = readGitHubIssue
    const issue = { number: 73, title: intake.title, body: intake.bodyExcerpt ?? '', state: 'OPEN' }

    // O06: reconnect while still offline
    const offlineReport = await capacityService.offline.reconnect(REPO_KEY, 73)
    check('O06', '重连核对在 GitHub 仍不可达时保持离线，不伪造任何已完成动作',
      'state offline; no succeeded/pending/resend/user-decision entries',
      { state: offlineReport.state, alreadySucceeded: offlineReport.alreadySucceeded.length, pending: offlineReport.pendingVerification.length, resend: offlineReport.resendCandidates.length, decisions: offlineReport.userDecisions.length, notes: offlineReport.notes },
      offlineReport.state === 'offline' && offlineReport.alreadySucceeded.length === 0 && offlineReport.pendingVerification.length === 0 && offlineReport.resendCandidates.length === 0 && offlineReport.userDecisions.length === 0)
    fs.rmSync(offlineFlag)

    // O07: requirement changed while offline -> user decision
    writeJson(issueJson, { ...issuePayload, body: 'offline change: requirement was edited' })
    const requirementReport = await capacityService.offline.reconnect(REPO_KEY, 73)
    check('O07', '重连先核对需求：正文变化时交当前用户，不自动推进',
      'state user-decision; kind requirement-changed',
      { state: requirementReport.state, requirement: requirementReport.requirement, decisions: requirementReport.userDecisions.map(item => item.kind) },
      requirementReport.state === 'user-decision' && requirementReport.requirement?.changed === true && requirementReport.userDecisions.some(item => item.kind === 'requirement-changed'))
    writeJson(issueJson, issuePayload)

    // O08: authorization changed while offline -> user decision
    intake.queue.hold = 'user stopped the task'
    const authorizationReport = await capacityService.offline.reconnect(REPO_KEY, 73)
    delete intake.queue.hold
    check('O08', '重连核对授权：开工意图、范围或暂缓变化时交当前用户，不自动推进',
      'state user-decision; kind authorization-changed',
      { state: authorizationReport.state, authorization: authorizationReport.authorization, decisions: authorizationReport.userDecisions.map(item => item.kind) },
      authorizationReport.state === 'user-decision' && authorizationReport.authorization?.changed === true && authorizationReport.userDecisions.some(item => item.kind === 'authorization-changed'))

    // O09: receipts reconcile; succeeded never resent, unknown stays pending
    executionStore.update(executionId, next => {
      next.deliveries.push({ id: 'round-2', sessionId: 'session-exec', requestedAt: '2026-12-22T01:02:00.000Z', acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: 'delivery outcome unknown' })
    })
    const receiptReport = await capacityService.offline.reconnect(REPO_KEY, 73)
    check('O09', '重连核对既有回执：已成功动作不重发，未知回执保持待核实，不当成完成',
      'round-1 succeeded; round-2 pending; no resend; state wait',
      { state: receiptReport.state, alreadySucceeded: receiptReport.alreadySucceeded.map(item => item.id), pending: receiptReport.pendingVerification.map(item => item.id), resend: receiptReport.resendCandidates.map(item => item.id) },
      receiptReport.alreadySucceeded.some(item => item.id === 'delivery:round-1') && receiptReport.pendingVerification.some(item => item.id === 'delivery:round-2') && receiptReport.resendCandidates.length === 0 && receiptReport.state === 'wait')

    // O10a: reconnect through the minimal trusted native entry (progress query)
    // shows the reason in the same session; without an explicit user command it
    // only records the query log.
    // Reset the episode to a clean offline state so this scene starts from the
    // recorded episode, not from the earlier user-decision.
    offlineStore.update(offlineStore.getByIssue(REPO_KEY, 73).id, next => { next.state = 'offline' })
    const neutralQuery = await executeProgressQuery({
      listSpaces: () => [space],
      workspaceRegistry: makeRegistry(worktree),
      intakeStore: { listTakeovers: () => [intake], getTakeover: () => intake, recordProgressQuery: () => ({ recorded: true }) },
      agent: makeCaller(worktree, '看下进度'),
      reference: 'acme-org/service#73',
      readIssue,
      offline: capacityService.offline,
    })
    const explicitOffline = { reconnect: async () => ({ state: 'wait', outcome: { state: 'wait', blocked: true, note: '离线未通过只读核对：待核实回执 1 项（未知不等于完成）' }, notes: [] }) }
    const explicitQuery = await executeProgressQuery({
      listSpaces: () => [space],
      workspaceRegistry: makeRegistry(worktree),
      intakeStore: { listTakeovers: () => [intake], getTakeover: () => intake, recordProgressQuery: () => ({ recorded: true }) },
      agent: makeCaller(worktree, '核对 acme-org/service#73 的离线现场'),
      reference: 'acme-org/service#73',
      readIssue,
      offline: explicitOffline,
    })
    check('O10a', '最小可信原生入口：同一当前会话回读核对原因，未显式要求时只记录查询流水',
      'neutral has no reconcile; explicit narrow command shows the reconcile outcome',
      { neutral: { offlineReconcile: neutralQuery.offlineReconcile ?? null, found: neutralQuery.found ?? null }, explicit: { state: explicitQuery.offlineReconcile?.state, blocked: explicitQuery.offlineReconcile?.blocked, note: explicitQuery.offlineReconcile?.note } },
      neutralQuery.offlineReconcile == null && typeof explicitQuery.offlineReconcile?.note === 'string')

    // O10b: after a requirement change, the episode blocks remote-dependent
    // actions; the gate stays on until the user re-aligns the snapshot.
    writeJson(issueJson, { ...issuePayload, body: 'offline change: requirement was edited again' })
    issue.body = 'offline change: requirement was edited again'
    const gateReport = await capacityService.offline.reconnect(REPO_KEY, 73)
    const gate = gateReport.outcome ?? reconcileOutcome(gateReport)
    check('O10b', '登记后的离线 episode 在需求变化时阻止远端依赖动作，本地工作不受影响',
      'requirementChanged blocks; local worktree still clean; episode user-decision',
      { blocked: gate.blocked, requirementChanged: gate.requirementChanged, state: offlineStore.getByIssue(REPO_KEY, 73).state, localStatus: await git(worktree, ['status', '--porcelain=v1']) },
      gate.blocked === true && gate.requirementChanged === true && offlineStore.getByIssue(REPO_KEY, 73).state === 'user-decision' && (await git(worktree, ['status', '--porcelain=v1'])) === '')
    writeJson(issueJson, issuePayload)

    // O10c: the user re-aligns the saved requirement; a clean reconcile turns the
    // episode ready and the same trusted reconnect proves the known receipts.
    issue.body = issuePayload.body ?? ''
    intake.bodyExcerpt = issue.body
    offlineStore.update(offlineStore.getByIssue(REPO_KEY, 73).id, next => { next.requirement = { digest: 'sha256:' + '0'.repeat(64), title: intake.title, updatedAt: intake.updatedAt } })
    // Recompute the digest exactly the way beginOfflineWork does.
    const aligned = await capacityService.offline.reconnect(REPO_KEY, 73)
    const alignedDigest = aligned.requirement.current
    offlineStore.update(offlineStore.getByIssue(REPO_KEY, 73).id, next => { next.requirement = { digest: alignedDigest, title: intake.title, updatedAt: intake.updatedAt } })
    // The recorded requirement digest still uses the empty-body snapshot; align
    // it the same way beginOfflineWork computes it (title + empty body).
    const { createHash } = await import('node:crypto')
    const digestOf = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex')
    offlineStore.update(offlineStore.getByIssue(REPO_KEY, 73).id, next => { next.requirement = { digest: digestOf({ title: intake.title, body: issue.body }), title: intake.title, updatedAt: intake.updatedAt } })
    const readyReport = await capacityService.offline.reconnect(REPO_KEY, 73)
    check('O10c', '用户确认后重连一致：episode 不再因需求/授权变化阻塞，已知成功回执可证且不重发',
      'outcome blocked only by the unknown receipt; round-1 succeeded; round-2 pending; no resend',
      { state: readyReport.state, outcome: readyReport.outcome, alreadySucceeded: readyReport.alreadySucceeded.map(item => item.id), pending: readyReport.pendingVerification.map(item => item.id) },
      readyReport.outcome?.blocked === true && readyReport.outcome?.pendingVerification === 1 && readyReport.alreadySucceeded.some(item => item.id === 'delivery:round-1') && readyReport.pendingVerification.some(item => item.id === 'delivery:round-2') && readyReport.resendCandidates.length === 0)

    // O10: durable episodes reload with the reconciliation history
    const reloaded = openOfflineStore(path.join(stateDir, 'offline.json')).getByIssue(REPO_KEY, 73)
    check('O10', '离线登记持久化重载后保留需求/授权/工作树/回执与重连记录',
      'episode reloaded with >= 4 reconciliations',
      { issueKey: reloaded?.issueKey, state: reloaded?.state, receipts: reloaded?.receipts?.length, reconnects: reloaded?.reconnects?.map(item => item.state) },
      reloaded?.issueKey === REPO_KEY + '#73' && reloaded.receipts.length >= 1 && reloaded.reconnects.length >= 4)

    // O11: affected existing remote-dependent suites still pass.
    const regression = await execFileAsync(process.execPath, ['--test', 'tests/resume-guidance.test.mjs', 'tests/manual-change.test.mjs'], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 }).then(result => ({ code: 0, text: String(result.stdout) })).catch(error => ({ code: error?.code ?? 1, text: String(error?.stdout ?? '') }))
    const regressionSummary = (regression.text.match(/ℹ pass (\d+)[\s\S]*?ℹ fail (\d+)/) ?? [])
    check('O11', '受影响的已有功能回归：续做分类与人工变更保全测试仍通过',
      'exit 0; fail 0',
      { exit: regression.code, pass: regressionSummary[1] ?? null, fail: regressionSummary[2] ?? null },
      regression.code === 0 && regressionSummary[2] === '0')

    fs.writeFileSync(path.join(raw, 'gh-calls.jsonl'), ghCalls.join('\n') + (ghCalls.length ? '\n' : ''))
    fs.writeFileSync(path.join(raw, 'git-log.txt'), [
      '# fixture repo',
      await git(repo, ['log', '--all', '--oneline', '--decorate', '--graph']),
      '', '# authorized worktree',
      await git(worktree, ['log', '--oneline', '--decorate', '-5']),
      '', '# bare remote refs',
      remoteRefsAfterLocal,
    ].join('\n') + '\n')
    writeJson(path.join(raw, 'offline-episodes.json'), offlineStore.list())

    exitCode = checks.every(item => item.pass) ? 0 : 1
  } finally {
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const cleaned = args.keepTemp || !fs.existsSync(temp)
    check('O12', '临时工作区回收', 'temp directory removed', { temp, kept: args.keepTemp, cleaned }, cleaned)
    exitCode = checks.every(item => item.pass) ? 0 : 1
  }

  const evidence = {
    runId,
    at: new Date().toISOString(),
    node: process.version,
    command: 'node scripts/run-offline-check.mjs',
    exitCode,
    checks,
    summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: checks.filter(item => !item.pass).map(item => item.id) },
    boundaries: [
      '真实 Git 工作树、裸远端、提交、本地测试命令和持久化登记；GitHub 由严格合成 gh 提供，只接受 issue view 与 api user 两条只读命令。',
      '离线用本地标志让 gh 返回传输错误模拟，不关闭本机网络；真实 GitHub 网络与任何远端写均未使用。',
      '重连核对通过生产容量服务的内部 offline.reconnect 入口执行，只读工单与本地工作树，不自动重发、不自动推进。',
      '本检查不启动 DSH Host；原生会话派发链路由既有 Host 检查覆盖。',
    ],
  }
  writeJson(path.join(out, 'evidence.json'), evidence)
  process.stdout.write(`checks ${evidence.summary.passed}/${evidence.summary.total}\n`)
  if (evidence.summary.failed.length > 0) process.stdout.write(`failed: ${evidence.summary.failed.join(', ')}\n`)
  return exitCode
}

main().then(code => { process.exitCode = code }).catch(error => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1 })
