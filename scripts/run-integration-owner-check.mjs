#!/usr/bin/env node
// Isolated end-to-end check for #180: current repository-owner organization of in-repo integration.
// Real plugin entry (apply -> defineTool -> hive_organize_owner_integration), real persisted stores,
// real Git identities/worktrees/bare remote and a synthetic GitHub CLI loopback; no network write.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { createExecutionPr } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES || '/Applications/Ghost DSH Station.app/Contents/Resources'
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
const realNode = process.execPath

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/integration-owner'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') result.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') result.keepTemp = true
    else if (argv[i] === '--help' || argv[i] === '-h') result.help = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return result
}

async function git(cwd, args) {
  return (await execFileAsync('git', ['-C', cwd, ...args], { env: process.env, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
}

function writeFakeGh(binDir) {
  const target = path.join(binDir, 'gh')
  fs.writeFileSync(target, fs.readFileSync(path.join(REPO, 'scripts/fixtures/gh-protected-merge-loopback.mjs'), 'utf8'), { mode: 0o700 })
  return target
}

function writeGitWrapper(binDir, remote, owner, repo) {
  const target = path.join(binDir, 'git')
  const source = [
    '#!/usr/bin/env node',
    "const { spawnSync } = require('node:child_process')",
    'const args = process.argv.slice(2).map((arg, index, all) => {',
    '  if (arg === ' + JSON.stringify('https://github.com/' + owner + '/' + repo + '.git') + ' || arg === ' + JSON.stringify('https://github.com/' + owner + '/' + repo) + ') return ' + JSON.stringify(remote),
    "  if (arg === 'origin' && all.includes('fetch')) return " + JSON.stringify(remote),
    '  return arg',
    '})',
    'const result = spawnSync(' + JSON.stringify(realGit) + ', args, { stdio: "inherit", env: process.env })',
    'process.exit(result.status === null ? 1 : result.status)',
  ].join('\n') + '\n'
  fs.writeFileSync(target, source, { mode: 0o700 })
  return target
}

async function seedRepository(temp, { name, owner, repo, files }) {
  const remote = path.join(temp, name + '.git')
  const seed = path.join(temp, name + '-seed')
  const checkout = path.join(temp, name + '-checkout')
  await execFileAsync('git', ['init', '--bare', remote])
  await execFileAsync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  fs.mkdirSync(seed)
  await git(seed, ['init', '-b', 'main'])
  await git(seed, ['config', 'user.email', 'hive@example.test'])
  await git(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# ' + name + '\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'initial'])
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', 'origin', 'main'])
  await git(seed, ['checkout', '-b', 'dev'])
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(seed, file), content)
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'dev base'])
  await git(seed, ['push', 'origin', 'dev'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/' + owner + '/' + repo + '.git'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  return { remote, checkout: fs.realpathSync(checkout) }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单与候选提交逐项核对。' }]))
}

const key = number => 'github.com/acme-org/service#' + number
function refOf(number) {
  return { host: 'github.com', owner: 'acme-org', repo: 'service', number, repoKey: 'github.com/acme-org/service', key: key(number), url: 'https://github.com/acme-org/service/issues/' + number }
}
function issueOf(number, title) {
  return { url: refOf(number).url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-25T00:00:00.000Z' }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-integration-owner-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-integration-owner-check-' + runId
  if (!temp.startsWith('/tmp/ghost-hive-integration-owner-check-')) throw new Error('unexpected temp path')
  const userHome = path.join(temp, 'user-home')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'state')
  for (const dir of [userHome, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fakeGhStore = path.join(temp, 'fake-gh-store.json')
  const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
  const rerunLog = path.join(temp, 'rerun-markers.log')
  const seeded = await seedRepository(temp, { name: 'service', owner: 'acme-org', repo: 'service', files: { 'shared.js': 'export const l1 = 1\nexport const l2 = 2\nexport const l3 = 3\nexport const l4 = 4\nexport const l5 = 5\nexport const l6 = 6\nexport const l7 = 7\nexport const l8 = 8\nexport const l9 = 9\nexport const l10 = 10\n' } })
  writeFakeGh(binDir)
  writeGitWrapper(binDir, seeded.remote, 'acme-org', 'service')
  const originalEnv = { ...process.env }
  Object.assign(process.env, { HOME: userHome, GIT_CONFIG_NOSYSTEM: '1', PATH: binDir + ':' + originalEnv.PATH, HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: fakeGhStore, HIVE_FAKE_GH_BARE: seeded.remote, HIVE_RERUN_LOG: rerunLog })
  let createdLink = false
  const link = path.join(PLUGIN, 'node_modules')
  const checks = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); return Boolean(pass) }
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  let removeTemp = !args.keepTemp
  try {
    if (!fs.existsSync(link)) { fs.symlinkSync(path.join(RESOURCES, 'node_modules'), link, 'dir'); createdLink = true }
    const registry = { list: () => [{ id: 'ws-service', title: 'service', path: seeded.checkout, sessionIds: ['owner-session-1', 'manager-session-1'] }] }
    const spacesFile = path.join(stateDir, 'spaces.json')
    const hive = openHiveStore(spacesFile)
    const created = hive.createSpace({ name: 'Alpha 单仓空间' })
    const spaceId = created.id
    const repoFacts = {
      gitRoot: seeded.checkout, repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    }
    hive.bindWorkspace({ spaceId, workspace: { id: 'ws-service', title: 'service', path: seeded.checkout }, repoFacts })
    hive.setManagerSession({ spaceId, sessionId: 'manager-session-1' })
    hive.setOwnerSession({ spaceId, sessionId: 'owner-session-1', workspaceId: 'ws-service' })
    const space = hive.getSpace(spaceId)
    const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
    const rootRef = refOf(100), summaryRef = refOf(201), leafRefs = [refOf(202), refOf(203)]
    const plan = { version: 1, generatedAt: new Date().toISOString(), items: [
      { key: key(100), repoKey: 'github.com/acme-org/service', number: 100, role: 'root', summary: true, parentKey: null, iterationKey: key(100), included: true, title: '协调主单', executableScope: 'summary', queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } },
      { key: key(201), repoKey: 'github.com/acme-org/service', number: 201, role: 'summary', summary: true, parentKey: key(100), iterationKey: key(100), included: true, title: '业务汇总单', executableScope: 'summary', queue: { ready: false, readyAt: null, manualPriority: 0, unlockCount: 0, resume: false } },
      { key: key(202), repoKey: 'github.com/acme-org/service', number: 202, role: 'child', summary: false, parentKey: key(201), iterationKey: key(100), included: true, title: '下级候选 A', executableScope: 'ready', dependencies: [], dependencyDetails: [], queue: { ready: true, readyAt: '2026-12-25T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false } },
      { key: key(203), repoKey: 'github.com/acme-org/service', number: 203, role: 'child', summary: false, parentKey: key(201), iterationKey: key(100), included: true, title: '下级候选 B', executableScope: 'ready', dependencies: [], dependencyDetails: [], queue: { ready: true, readyAt: '2026-12-25T00:00:00.000Z', manualPriority: 0, unlockCount: 0, resume: false } },
    ] }
    intakeStore.takeOverPlan({
      space, rootRef, rootIssue: issueOf(100, '协调主单'), plan, sessionId: 'manager-session-1', startRequested: true, model: null,
      included: [{ item: plan.items[1], ref: summaryRef, issue: issueOf(201, '业务汇总单') }, { item: plan.items[2], ref: leafRefs[0], issue: issueOf(202, '下级候选 A') }, { item: plan.items[3], ref: leafRefs[1], issue: issueOf(203, '下级候选 B') }],
    })
    const otherRepoRef = { host: 'github.com', owner: 'acme-org', repo: 'api-doc', number: 200, repoKey: 'github.com/acme-org/api-doc', key: 'github.com/acme-org/api-doc#200', url: 'https://github.com/acme-org/api-doc/issues/200' }
    intakeStore.takeOver({
      space, ref: otherRepoRef, sessionId: 'manager-session-1', startRequested: false,
      issue: { url: otherRepoRef.url, title: 'API-Doc 跨仓汇总秘密', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-25T00:00:00.000Z' },
    })
    const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
    const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
    const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
    const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
    const prStore = openExecutionPrStore(path.join(stateDir, 'execution-prs.json'))
    const leaf202 = intakeStore.getTakeover(leafRefs[0])
    const ensured = await ensureIterationBranch({ space, intake: leaf202, store: iterationStore, exec: execFileAsync, env: process.env })
    const iteration = ensured.record
    await git(seeded.checkout, ['push', seeded.remote, 'refs/heads/' + iteration.branch + ':refs/heads/' + iteration.branch])
    const devBefore = await git(seeded.remote, ['rev-parse', 'refs/heads/dev'])
    const mainBefore = await git(seeded.remote, ['rev-parse', 'refs/heads/main'])
    const checkoutBefore = await git(seeded.checkout, ['rev-parse', 'HEAD'])
    const preparedCandidates = []
    for (const [index, leafRef] of leafRefs.entries()) {
      const intake = intakeStore.getTakeover(leafRef)
      const number = intake.number
      const slot = { slotId: 'slot-' + number, status: 'granted', spaceId, issueKey: key(number) }
      const prepared = await prepareIssueWorktree({ space, intake, slot, store: worktreeStore, iterationStore, exec: execFileAsync, env: process.env })
      const worktreePath = prepared.record.path
      const content = index === 0
        ? 'export const l1 = 1\nexport const l2 = 2\nexport const l3 = 30\nexport const l4 = 4\nexport const l5 = 5\nexport const l6 = 6\nexport const l7 = 7\nexport const l8 = 8\nexport const l9 = 9\nexport const l10 = 10\n'
        : 'export const l1 = 1\nexport const l2 = 2\nexport const l3 = 3\nexport const l4 = 4\nexport const l5 = 5\nexport const l6 = 6\nexport const l7 = 7\nexport const l8 = 8\nexport const l9 = 90\nexport const l10 = 10\n'
      fs.writeFileSync(path.join(worktreePath, 'shared.js'), content)
      await execFileAsync('git', ['-C', worktreePath, 'add', '.'], { env: process.env })
      await execFileAsync('git', ['-C', worktreePath, 'commit', '-m', 'feat: candidate ' + number], { env: process.env })
      const candidateCommit = (await execFileAsync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { env: process.env })).stdout.trim()
      const acquired = executionStore.acquireSeat({ space, intake, slot })
      executionStore.update(acquired.record.id, next => { next.worktreePath = worktreePath; next.branch = prepared.record.branch; next.baseCommit = prepared.record.baseCommit; next.status = 'settled' })
      const review = reviewStore.start({ space, intake, executionId: acquired.record.id, executorSessionId: 'session-executor-' + number, worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit, requirements: { source: intake.url, title: intake.title, body: '工单正文：实现、审查、递交 PR 并合入集成分支。' }, reviewer: { sessionId: 'session-reviewer-' + number, agentId: 'reviewer', model: null }, candidateCommit })
      reviewStore.submitRound(review.id, { reviewerSessionId: 'session-reviewer-' + number, axes: completedAxes(), findings: [], skills: [], changedFiles: ['shared.js'], tests: [{ command: 'printf "rerun:' + number + '\\n" >> "$HIVE_RERUN_LOG"', exitCode: 0, summary: 'fixture evidence', native: { sessionId: 'session-executor-' + number, seq: number, head: candidateCommit, cwd: worktreePath } }] })
      preparedCandidates.push({ intake, prepared, worktreePath, candidateCommit })
    }
    const prAdapter = createGhExecutionPrAdapter({ exec: execFileAsync, env: process.env, pushUrl: seeded.remote, pushTimeoutMs: 30_000 })
    for (const candidate of preparedCandidates) {
      const delivered = await createExecutionPr({ space, intake: candidate.intake, executionStore, reviewStore, iterationStore, prStore, prAdapter, exec: execFileAsync, env: process.env })
      if (delivered.record.status !== 'created') throw new Error('fixture PR delivery failed: ' + JSON.stringify(delivered.record.lastError ?? delivered.record.status))
    }
    const indexUrl = pathToFileURL(path.join(PLUGIN, 'index.js')).href
    const { apply } = await import(indexUrl)
    const captured = []
    const noop = () => {}
    let managerState = { running: false }
    const sessionController = {
      async state({ sessionId }) { return sessionId === 'manager-session-1' ? { sessionId, ...managerState } : { sessionId, running: false } },
      async list() { return { items: [{ sessionId: 'manager-session-1', running: managerState.running === true, agentAvailable: true }, { sessionId: 'owner-session-1', running: true, agentAvailable: true }] } },
    }
    const stubs = {
      tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry: registry, sessionController, sessions: { get: () => undefined }, agents: { get: () => undefined },
      permissionPresets: {}, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
    }
    const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx) }
    apply(ctx, { stateDir })
    const tool = name => captured.find(item => item.name === name)
    const organize = tool('hive_organize_owner_integration')
    check('IO01', '真实插件入口加载并登记负责人集成工具与既有合入/审查工具', Boolean(organize && tool('hive_merge_execution_pr') && tool('hive_start_issue_review') && tool('hive_merge_execution_pr').description.includes('current repository owner')), { tools: captured.length, organizer: Boolean(organize) })
    const ghLog = () => fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
    const ghMerges = () => ghLog().filter(call => call.api === 'merge').length
    const tipBefore = await git(seeded.remote, ['rev-parse', 'refs/heads/' + iteration.branch])
    const execAs = sessionId => ({ agent: { id: sessionId }, signal: new AbortController().signal })
    const expectCode = async (fn, code) => { try { await fn(); return { code: null } } catch (error) { return { code: error?.code ?? 'NO_ERROR', message: String(error?.message ?? error) } } }
    managerState = { running: true }
    const busy = await expectCode(() => organize.execute({ summary: 'acme-org/service#201' }, execAs('owner-session-1')), 'MANAGER_NOT_IDLE')
    managerState = { running: false, pendingInput: [], queue: [{ requestId: 'q1' }] }
    const queued = await expectCode(() => organize.execute({ summary: 'acme-org/service#201' }, execAs('owner-session-1')), 'MANAGER_NOT_IDLE')
    managerState = { running: false, pendingInput: [{ requestId: 'in-1' }], queue: [] }
    const pending = await expectCode(() => organize.execute({ summary: 'acme-org/service#201' }, execAs('owner-session-1')), 'MANAGER_NOT_IDLE')
    managerState = { running: false }
    const subagentExec = { agent: { id: 'owner-session-1', session: { header: { origin: 'subagent' } } }, signal: new AbortController().signal }
    const subagent = await expectCode(() => organize.execute({ summary: 'acme-org/service#201' }, subagentExec), 'MAIN_SESSION_REQUIRED')
    const stranger = await expectCode(() => organize.execute({ summary: 'acme-org/service#201' }, execAs('attacker-session')), 'OWNER_REQUIRED')
    const crossRepo = await expectCode(() => organize.execute({ summary: 'acme-org/service#201', candidates: ['acme-org/other#1'] }, execAs('owner-session-1')), 'CANDIDATE_NOT_IN_SUMMARY')
    const crossSummary = await expectCode(() => organize.execute({ summary: 'acme-org/api-doc#200' }, execAs('owner-session-1')), 'OWNER_REPO_MISMATCH')
    const tipAfterRefusals = await git(seeded.remote, ['rev-parse', 'refs/heads/' + iteration.branch])
    check('IO02', '主管运行中/排队、子代理、非现任负责人、跨仓汇总或候选均在零合并前被拒绝且不泄露跨仓标题', busy.code === 'MANAGER_NOT_IDLE' && queued.code === 'MANAGER_NOT_IDLE' && pending.code === 'MANAGER_NOT_IDLE' && subagent.code === 'MAIN_SESSION_REQUIRED' && stranger.code === 'OWNER_REQUIRED' && crossRepo.code === 'CANDIDATE_NOT_IN_SUMMARY' && crossSummary.code === 'OWNER_REPO_MISMATCH' && !String(crossSummary.message ?? '').includes('API-Doc 跨仓汇总秘密') && ghMerges() === 0 && tipAfterRefusals === tipBefore, { busy, queued, pending, subagent, stranger, crossRepo, crossSummary, mergeCalls: ghMerges(), tipBefore, tipAfterRefusals })
    const result = await organize.execute({ summary: 'acme-org/service#201' }, execAs('owner-session-1'))
    const report = result.report
    record('owner-report.json', report)
    const tipAfter = await git(seeded.remote, ['rev-parse', 'refs/heads/' + iteration.branch])
    const markers = fs.existsSync(rerunLog) ? fs.readFileSync(rerunLog, 'utf8') : ''
    check('IO03', '现任负责人在主管空闲时组织两下级候选经真实插件入口合入同一轮临时集成分支', report.kind === 'owner-repo-integration' && report.authority.ownerSessionId === 'owner-session-1' && report.authority.managerState === 'idle' && report.selected.length === 2 && report.integrated.length === 2 && report.integrated.every(item => item.status === 'merged' && item.receipt.readBackVerified === true) && ghMerges() === 2, { selected: report.selected, integrated: report.integrated.map(i => ({ key: i.key, status: i.status, mergeCommit: i.mergeCommit })), mergeCalls: ghMerges() })
    check('IO04', '复用本仓临时集成分支，目标逐次前进并核对冲突与受影响验证', report.branch.reused === true && report.branch.iterationId === iteration.id && report.branch.name === iteration.branch && report.branch.tipBefore === iteration.integrationCommit && report.branch.tipAfter === report.integrated[1].mergeCommit && tipAfter === report.branch.tipAfter && report.integrated[1].receipt.baseTipBefore === report.integrated[0].mergeCommit && report.integrated[1].checks.affectedBy[0].issueKey === key(202) && report.integrated[1].checks.rerun.length === 1 && report.integrated[0].checks.reused.length === 1 && markers.includes('rerun:203') && !markers.includes('rerun:202'), { branch: report.branch, checks: report.integrated.map(i => i.checks), markers, remoteTip: tipAfter })
    const parentProof = (await git(seeded.remote, ['rev-parse', report.integrated[1].mergeCommit + '^1', report.integrated[1].mergeCommit + '^2'])).split('\n')
    check('IO05', '真实合并提交父节点=前序合入提交+受审候选，汇报回执与远端一致', parentProof[0] === report.integrated[0].mergeCommit && parentProof[1] === preparedCandidates[1].candidateCommit && report.integrated[0].mergeCommit !== report.integrated[1].mergeCommit, { parentProof, firstMerge: report.integrated[0].mergeCommit, secondCandidate: preparedCandidates[1].candidateCommit })
    check('IO06', '正式分支与本地主检出保持只读；集成汇报不替代正式交付', await git(seeded.remote, ['rev-parse', 'refs/heads/dev']) === devBefore && await git(seeded.remote, ['rev-parse', 'refs/heads/main']) === mainBefore && await git(seeded.checkout, ['rev-parse', 'HEAD']) === checkoutBefore && await git(seeded.checkout, ['status', '--porcelain=v1']) === '' && report.formalDelivery.authorized === false && report.formalDelivery.completed === false, { devBefore, mainBefore, checkoutBefore, checkoutAfter: await git(seeded.checkout, ['rev-parse', 'HEAD']), checkoutStatus: await git(seeded.checkout, ['status', '--porcelain=v1']), formalDelivery: report.formalDelivery })
    const again = await organize.execute({ summary: 'acme-org/service#201' }, execAs('owner-session-1'))
    check('IO07', '重复组织幂等：只读核对既有合并回执，不再次发远端合并', ghMerges() === 2 && again.report.integrated.length === 2 && again.report.integrated.every(item => item.status === 'already-integrated') && again.report.branch.tipAfter === report.branch.tipAfter, { mergeCalls: ghMerges(), statuses: again.report.integrated.map(i => i.status), tipAfter: again.report.branch.tipAfter })
    const ownerDirect = await tool('hive_merge_execution_pr').execute({ main: 'acme-org/service#202' }, execAs('owner-session-1'))
    const managerDirect = await tool('hive_merge_execution_pr').execute({ main: 'acme-org/service#203' }, execAs('manager-session-1'))
    const directStranger = await expectCode(() => tool('hive_merge_execution_pr').execute({ main: 'acme-org/service#202' }, execAs('attacker-session')), 'CALLER_NOT_AUTHORIZED')
    check('IO08', '既有合入工具经真实入口核对负责人与主管身份：负责人/主管幂等只读确认，无关会话拒绝', ownerDirect.record?.status === 'merged' && ownerDirect.merged === false && managerDirect.record?.status === 'merged' && managerDirect.merged === false && directStranger.code === 'CALLER_NOT_AUTHORIZED' && ghMerges() === 2, { owner: { status: ownerDirect.record?.status, merged: ownerDirect.merged }, manager: { status: managerDirect.record?.status, merged: managerDirect.merged }, stranger: directStranger, mergeCalls: ghMerges() })
    if (createdLink) { fs.unlinkSync(link); createdLink = false }
    let packFiles = []
    try {
      const npmCache = path.join(temp, 'npm-cache')
      fs.mkdirSync(npmCache, { recursive: true })
      const pack = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: PLUGIN, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, npm_config_cache: npmCache } }))
      const entry = Array.isArray(pack) ? pack[0] : Object.values(pack)[0]
      packFiles = entry?.files?.map(file => file.path) ?? []
    } catch (error) { packFiles = ['PACK_FAILED: ' + String(error?.message ?? error).slice(0, 200)] }
    const packed = packFiles.includes('lib/integration/owner-authority.js') && packFiles.includes('lib/integration/owner-organizer.js')
    check('IO09', '打包清单实际包含新增负责人集成模块', packed, { packed, integrationFiles: packFiles.filter(file => file.includes('integration')) })
    record('checks.json', { runId, temp, checks })
    const failed = checks.filter(item => !item.pass)
    for (const item of checks) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
    if (failed.length > 0) throw new Error('failed checks: ' + failed.map(item => item.id).join(','))
    process.stdout.write('integration owner check passed: ' + checks.length + '/' + checks.length + '\n')
    return 0
  } finally {
    if (createdLink) { try { fs.unlinkSync(link) } catch { /* already gone */ } }
    for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name]
    Object.assign(process.env, originalEnv)
    if (removeTemp) {
      if (temp.startsWith('/tmp/ghost-hive-integration-owner-check-')) fs.rmSync(temp, { recursive: true, force: true })
    }
  }
}

main().catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exitCode = 1 })
