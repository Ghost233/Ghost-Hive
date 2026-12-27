#!/usr/bin/env node
// Isolated, model-free demonstration of T21 resume-from-evidence.
//
// Runs the PRODUCTION wiring (capacity-service dispatchDefault + scheduler
// resumeOf + dispatchIssueExecution + real prepareIssueWorktree) against a
// throwaway HOME/DSH_HOME/Documents tree, a REAL git checkout with REAL
// per-issue worktrees, the real intake/execution/worktree stores and a scripted
// loopback session controller. No network, no model, no supervision service:
// supervision-off behavior is what this script exercises and proves.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { planResume } from '../plugin/dsh-ghost-hive/lib/resume-guidance.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const REPO_KEY = 'github.com/' + OWNER + '/' + REPO_NAME
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/resume'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function gitCommit(worktree, message) {
  fs.writeFileSync(path.join(worktree, 'progress-' + crypto.randomBytes(3).toString('hex') + '.txt'), message + '\n')
  git(worktree, ['add', '-A'])
  git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

// --- scripted loopback session controller (no model behind it) -----------------
function makeSessionController(workspaceRegistry) {
  const sessions = new Map()
  const prompted = []
  let counter = 0

  function push(session, type, data = {}) {
    const seq = session.events.length === 0 ? 1 : session.events.at(-1).seq + 1
    const event = { seq, type, time: Date.now(), data }
    session.events.push(event)
    return event
  }

  return {
    sessions,
    prompted,
    async create({ workspaceId }) {
      const workspace = workspaceRegistry.get(workspaceId)
      const id = 'session-' + (++counter)
      sessions.set(id, { id, cwd: workspace ? workspace.path : null, events: [], state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] } })
      return { sessionId: id }
    },
    async prompt(request) {
      const session = sessions.get(request.sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      const text = (request.content ?? []).map(part => part?.text ?? '').join('\n')
      prompted.push({ requestId: request.requestId, sessionId: request.sessionId, text })
      const turn = session.events.filter(event => event.type === 'turn/start').length + 1
      push(session, 'turn/start', { turn })
      push(session, 'agent/inbox/spliced', { target: 'next-turn', inserted: [{ source: { kind: 'user', rpcId: request.requestId }, role: 'user', content: [] }] })
      push(session, 'user/message', { source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text }] })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: true, queue: [], pendingInput: [] }
      return { accepted: true }
    },
    /** Close the open turn deterministically; the script decides when a round ends. */
    runTurn(sessionId, endKind = 'completed') {
      const session = sessions.get(sessionId)
      const turn = session.events.filter(event => event.type === 'turn/start').length
      push(session, 'assistant/message', { turn, message: { content: [{ type: 'text', text: 'round ' + turn + ' done' }] } })
      push(session, 'turn/end', { turn, reason: { kind: endKind } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
    },
    async events({ address, beforeSeq }) {
      const session = sessions.get(address.sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      const events = session.events.filter(event => beforeSeq === undefined || event.seq < beforeSeq)
      return { records: events.map(event => ({ type: 'event', event })), hasMore: false }
    },
    async list() {
      return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.cwd, running: session.state.running, agentAvailable: true, blank: session.events.length === 0 })) }
    },
    async state({ sessionId }) {
      const session = sessions.get(sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { ...session.state, queue: [...session.state.queue], pendingInput: [...session.state.pendingInput] }
    },
  }
}

function makeWorkspaceRegistry() {
  const items = []
  return {
    items,
    list() { return [...items] },
    get(id) { return items.find(item => item.id === id) },
    async create(workspacePath, title) {
      const workspace = { id: 'workspace-' + (items.length + 1), path: workspacePath, title: title ?? null, sessionIds: [], async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId) } }
      items.push(workspace)
      return workspace
    },
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-resume-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'hive-resume-check-' + runId)
  const layout = { home: path.join(temp, 'home'), dshHome: path.join(temp, 'dsh-home'), documents: path.join(temp, 'documents'), workspace: path.join(temp, 'workspace'), state: path.join(temp, 'state') }
  for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const checks = []
  const check = (id, description, condition, evidence = {}) => {
    checks.push({ id, description, pass: Boolean(condition), evidence })
    process.stdout.write((condition ? 'PASS' : 'FAIL') + '  ' + id + '  ' + description + '\n')
    if (!condition) process.exitCode = 1
  }

  try {
    // --- real git fixture: one main checkout with a dev branch -----------------
    const checkout = path.join(layout.workspace, 'checkout')
    fs.mkdirSync(checkout)
    git(checkout, ['init', '-b', 'dev'])
    git(checkout, ['config', 'user.email', 'hive-resume@example.invalid'])
    git(checkout, ['config', 'user.name', 'Hive Resume Check'])
    fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
    fs.writeFileSync(path.join(checkout, 'README.md'), '# fixture\n')
    git(checkout, ['add', '-A'])
    git(checkout, ['commit', '-m', 'base'])
    const baseCommit = git(checkout, ['rev-parse', 'HEAD'])
    const mainHeadBefore = baseCommit

    const stateDir = path.join(layout.state, 'hive')
    const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
    const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
    const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))

    const space = {
      id: 'space-resume-demo',
      name: 'Hive Resume Demo Space',
      multiRepoMode: false,
      repo: {
        workspaceId: 'ws-main',
        workspaceTitle: 'main checkout',
        workspacePath: checkout,
        repoName: REPO_NAME,
        displayName: REPO_NAME,
        remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git', host: 'github.com', owner: OWNER, repo: REPO_NAME },
        account: { status: 'verified', login: 'probe', host: 'github.com' },
        devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
        owner: { id: 'owner-probe', role: 'repo-owner', displayName: 'Probe Owner' },
      },
    }

    function ref(number) {
      return { host: 'github.com', owner: OWNER, repo: REPO_NAME, number, repoKey: REPO_KEY, key: REPO_KEY + '#' + number, url: 'https://' + REPO_KEY + '/issues/' + number }
    }
    const acceptanceBody = ['## 验收标准', '', '- [x] 环境准备', '- [ ] 核心实现', '- [ ] 回归验证'].join('\n')
    const issues = {
      7: { title: 'Resume from evidence (main)', body: acceptanceBody },
      8: { title: 'All acceptance checked', body: ['## 验收标准', '', '- [x] 全部完成'].join('\n') },
      9: { title: 'Waiting on dependency', body: acceptanceBody },
      10: { title: 'Stopped by user', body: acceptanceBody },
      11: { title: 'No acceptance list', body: '随便写写，没有验收清单。' },
    }
    const issueOf = number => ({ url: ref(number).url, title: issues[number].title, state: 'OPEN', labels: [], bodyExcerpt: issues[number].body, bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' })
    for (const number of Object.keys(issues).map(Number)) {
      intakeStore.takeOver({ space, ref: ref(number), issue: issueOf(number), sessionId: 'session-main', startRequested: true, queue: { ready: true, blockers: [] } })
    }
    // #9: its saved plan item looks ready, but the declared prerequisite artifact
    // has expired — exactly the post-hoc dependency re-check case.
    intakeStore.refreshPlan({
      ref: ref(9),
      sessionId: 'session-main',
      plan: { version: 1, items: [{ key: REPO_KEY + '#9', included: true, executableScope: 'ready', dependencies: [REPO_KEY + '#99'], dependencyDetails: [{ key: REPO_KEY + '#99', repoKey: REPO_KEY, number: 99, status: 'waiting', blockers: ['产物 v2 未发布'] }] }] },
      summary: null,
    })

    const workspaceRegistry = makeWorkspaceRegistry()
    const sessionController = makeSessionController(workspaceRegistry)
    const ctx = {
      get(name) {
        if (name === 'sessionController') return sessionController
        if (name === 'workspaceRegistry') return workspaceRegistry
        if (name === 'agents') return { get: id => ({ id, status: 'idle', whenIdle: async () => {} }) }
        if (name === 'subagents') return { waitForTreeWork: async () => false }
        if (name === 'jobs') return null
        return undefined
      },
      on() {},
    }
    const { capacityService, capacityBackfill } = createCapacityService(ctx, {
      multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
      store: { getSpace: () => space },
      intakeStore,
      executionStore,
      worktreeStore,
      nativeServices: () => ({ sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: null }),
    }, {
      capacity: 10,
      capacityResolveSpace: record => space,
      capacityExecutionStore: executionStore,
      // 模型无关演示没有 gh：以注入的完整明确证据代替最终复核的只读刷新
      // （语义 = 证据完整、不掩盖状态；生产默认实现读取受阻时等待）。
      capacityResumeEvidence: async (targetSpace, intake, record) => ({
        headCommit: git(record.worktreePath, ['rev-parse', 'HEAD']),
        issueState: 'OPEN',
        body: issues[intake.number].body,
      }),
    })
    check('R01', '生产容量服务装配完成（无模型、无监督服务、无网络）', capacityBackfill !== null && capacityService !== null)

    // --- round 1: every issue dispatches into its own real worktree session ----
    const first = await capacityService.tick()
    const recordOf = number => executionStore.getByIssue(REPO_KEY, number)
    const sessionOf = number => recordOf(number).sessionId
    const promptsOf = number => sessionController.prompted.filter(item => item.sessionId === sessionOf(number))
    check('R02', '五个已授权就绪工单各派发到独立真实工作树会话', first.granted.length === 5 && [7, 8, 9, 10, 11].every(number => recordOf(number)?.worktreePath && fs.existsSync(recordOf(number).worktreePath)), { granted: first.granted })

    // Every round 1 completes with NO new commits anywhere.
    for (const number of [7, 8, 9, 10, 11]) sessionController.runTurn(sessionOf(number), number === 10 ? 'stopped' : 'completed')
    for (const number of [7, 8, 9, 10, 11]) await capacityService.syncIssue(REPO_KEY, number)
    await sleep(50)
    check('R03', '重复失败无新证据：#7 首轮停稳后未收到任何续做提示', promptsOf(7).length === 1 && recordOf(7).resume === null, { prompts: promptsOf(7).map(item => item.requestId) })
    check('R04', '已完成不续做：#8 验收全勾选，无续做提示', promptsOf(8).length === 1)
    check('R05', '待依赖不续做：#9 前置产物过期，无续做提示', promptsOf(9).length === 1)
    check('R06', '人工停止不自动续做：#10 回合 stopped，无续做提示', promptsOf(10).length === 1)
    check('R07', '无验收清单（待决）不重新排队：#11 首轮无新提交，无续做提示', promptsOf(11).length === 1)

    // --- resume round for #7: one REAL commit is the trusted new evidence ------
    const originalKey7 = promptsOf(7)[0]?.requestId
    const worktree7 = recordOf(7).worktreePath
    const head1 = gitCommit(worktree7, 'feat: core implementation progress')
    await capacityService.tick()
    const resume1 = promptsOf(7).at(-1)
    check('R08', '有明确下一步 + 新可信成果：#7 收到续做提示，交回原会话', promptsOf(7).length === 2 && resume1?.requestId === 'hive-resume-7-1' && resume1.sessionId === sessionOf(7), { deliveryId: resume1?.requestId, sessionId: resume1?.sessionId })
    check('R09', '提示只含有效成果/剩余验收/阻塞三个约定区块与新稳定投递键', resume1 && /^\[HIVE-RESUME issue=/m.test(resume1.text) && (resume1.text.match(/^(有效成果|剩余验收|阻塞)：$/gm) ?? []).length === 3 && resume1.text.includes('☐ 核心实现') && resume1.text.includes('✅ 环境准备'), { text: resume1?.text })
    check('R10', '稳定投递键不重发：首轮投递键未再次发送', promptsOf(7).filter(item => item.requestId === originalKey7).length === 1, { originalKey: originalKey7 })
    check('R11', '续做指纹基线已登记（防重发）', recordOf(7).resume?.deliveryId === 'hive-resume-7-1' && typeof recordOf(7).resume.fingerprint === 'string', { resume: recordOf(7).resume })

    // --- round 2 settles with no further commits: never re-prompted -------------
    sessionController.runTurn(sessionOf(7), 'completed')
    await capacityService.syncIssue(REPO_KEY, 7)
    await sleep(50)
    check('R12', '续做轮停稳后无新证据：不重复催促', promptsOf(7).length === 2)

    // --- one more commit => a NEW resume round with a fresh stable key ---------
    const head2 = gitCommit(worktree7, 'test: regression verification')
    await capacityService.tick()
    const resume2 = promptsOf(7).at(-1)
    check('R13', '新证据产生新一轮续做，投递键递进且仍交回原会话', promptsOf(7).length === 3 && resume2?.requestId === 'hive-resume-7-2' && resume2.sessionId === sessionOf(7), { deliveryId: resume2?.requestId })
    sessionController.runTurn(sessionOf(7), 'completed')
    await capacityService.syncIssue(REPO_KEY, 7)
    await sleep(50)
    check('R14', '第二轮指纹去重：无第三次提示', promptsOf(7).length === 3)

    // --- #11 with new evidence but no acceptance list stays waiting-decision ----
    gitCommit(recordOf(11).worktreePath, 'docs: some progress without acceptance list')
    const probe = await capacityBackfill.tick()
    const skipped11 = probe.skipped.find(item => item.key === REPO_KEY + '#11')
    check('R15', '待决状态可观察：#11 有新提交但无验收清单，跳过原因为 waiting-decision', promptsOf(11).length === 1 && skipped11?.reason === 'waiting-decision', { skipped: probe.skipped })

    // --- distinct skip reasons stay observable for the other settled records ---
    const skipped = Object.fromEntries(probe.skipped.map(item => [item.key, item.reason]))
    check('R16', '已完成/待依赖/停止分别可观察', skipped[REPO_KEY + '#8'] === 'completed' && skipped[REPO_KEY + '#9'] === 'waiting-dependency' && skipped[REPO_KEY + '#10'] === 'stopped', { skipped })

    // --- the main checkout was never touched ----------------------------------
    const mainHeadAfter = git(checkout, ['rev-parse', 'HEAD'])
    const mainStatus = git(checkout, ['status', '--porcelain'])
    check('R17', '主检出保持起点且工作区干净（隔离工作树未误写主检出）', mainHeadAfter === mainHeadBefore && mainStatus === '', { mainHeadAfter, mainStatus })

    // --- reproducible evidence bundle ------------------------------------------
    fs.rmSync(args.out, { recursive: true, force: true })
    fs.mkdirSync(args.out, { recursive: true })
    const evidence = {
      runId, temp, supervision: 'off（全程无模型/监督服务/网络）',
      baseCommit, heads: { resume1: head1, resume2: head2 },
      checks: checks.map(item => ({ ...item, pass: undefined, passed: item.pass })),
      executions: executionStore.list().map(record => ({ issueKey: record.issueKey, sessionId: record.sessionId, worktreePath: record.worktreePath, branch: record.branch, deliveries: record.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind })), seats: record.seats.map(seat => ({ status: seat.status, releaseReason: seat.releaseReason })), resume: record.resume })),
      prompts: sessionController.prompted,
      intakes: intakeStore.listTakeovers().map(record => ({ key: record.repoKey + '#' + record.number, title: record.title, bodyExcerpt: record.bodyExcerpt })),
    }
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    process.stdout.write('\nevidence: ' + path.join(args.out, 'evidence.json') + '\n')
  } finally {
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else process.stdout.write('temp kept: ' + temp + '\n')
  }
  return process.exitCode ?? 0
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('FATAL ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
