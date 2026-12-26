#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T33a (deliver a verified execution as a PR).
//
// Uses a throwaway HOME/DSH_HOME/Documents, real Git repositories with local
// bare stand-in remotes, the real persisted iteration/execution/review/PR stores
// and the PRODUCTION gh adapter (plugin/dsh-ghost-hive/lib/execution-pr-adapter.js)
// whose gh CLI is replaced on PATH by a strict synthetic loopback CLI. The
// synthetic CLI only implements the official REST shapes the adapter uses
// (gh api repos/{owner}/{repo}/pulls[...]), validates the actual argv, rejects
// flags the real CLI does not support, records every call, resolves the pushed
// head SHA from the bare remote and persists its PR store on disk. No real
// GitHub write happens anywhere in this check.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { createExecutionPr, executionPrIntegrationGate } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REAL_GIT = "/usr/bin/git"

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/execution-pr'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

async function git(cwd, args, env) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, env })
  return stdout.trim()
}

/** Route Git fetch to the fixture's local bare remote while preserving real FETCH_HEAD and tracking refs. */
function localFetchExec(localRemote, env) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env })
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const branch = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], { ...options, env })
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${branch}`, head], { env })
    return result
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key}: 对照原工单与候选提交逐项核对。` }]))
}

/** Strict synthetic gh: only the official REST paths the adapter uses; rejects anything else. */
function writeFakeGh(binDir) {
  const cli = path.join(binDir, 'gh')
  fs.writeFileSync(cli, [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    "import { execFileSync } from 'node:child_process'",
    'const argv = process.argv.slice(2)',
    "const logPath = process.env.HIVE_FAKE_GH_LOG",
    "const storePath = process.env.HIVE_FAKE_GH_STORE",
    "const bare = process.env.HIVE_FAKE_GH_BARE",
    "const mode = process.env.HIVE_FAKE_GH_MODE || 'ok'",
    "const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : { prs: [] }",
    "const save = () => fs.writeFileSync(storePath, JSON.stringify(store, null, 2))",
    "const fail = (message, code = 2) => { process.stderr.write(message + '\\n'); process.exit(code) }",
    "if (argv[0] !== 'api') fail('fake gh: only gh api REST paths are supported by the adapter, got: ' + argv.join(' '))",
    'const tokens = argv.slice(1)',
    "const pathIndex = tokens.findIndex((token) => token.startsWith('repos/'))",
    "const pathArg = pathIndex >= 0 ? tokens[pathIndex] : ''",
    "const match = /^repos\\/([^/]+)\\/([^/]+)\\/pulls(?:\\/(\\d+))?$/.exec(pathArg)",
    "if (!match) fail('fake gh: unsupported REST path: ' + pathArg)",
    'const baseOwner = match[1], baseRepo = match[2], prNumber = match[3] ? Number(match[3]) : null',
    'const rest = tokens.filter((_, index) => index !== pathIndex)',
    'const fields = {}',
    'let inputFile = null',
    'let method = null',
    'let hostname = null',
    'let slurp = false',
    'let paginate = false',
    'for (let i = 0; i < rest.length; i += 1) {',
    '  const flag = rest[i]',
    "  if (flag === '--input') inputFile = rest[++i]",
    "  else if (flag === '--method') method = rest[++i]",
    "  else if (flag === '--hostname') hostname = rest[++i]",
    "  else if (flag === '--slurp') slurp = true",
    "  else if (flag === '--paginate' || flag === '--paginate=true') paginate = true",
    "  else if (flag === '-f' || flag === '--raw-field') {",
    "    const pair = rest[++i] || ''",
    "    const eq = pair.indexOf('=')",
    "    if (eq <= 0) fail('fake gh: malformed -f: ' + pair)",
    '    fields[pair.slice(0, eq)] = pair.slice(eq + 1)',
    "  } else fail('fake gh: unsupported flag for this REST path: ' + flag)",
    '}',
    "if (!method) fail('fake gh: implicit method inference is not accepted here; pass --method explicitly (gh api turns -f fields into an implicit POST)')",
    "if (hostname !== 'github.com') fail('fake gh: --hostname must name the bound host, got: ' + hostname)",
    "const headShaOf = (ref) => { try { return execFileSync('git', ['-C', bare, 'rev-parse', '--verify', 'refs/heads/' + ref]).toString().trim() } catch { return null } }",
    'const restShape = (pr) => ({',
    '  number: pr.number,',
    '  html_url: pr.url,',
    "  state: 'open',",
    '  title: pr.title,',
    "  base: { ref: pr.base, repo: { full_name: baseOwner + '/' + baseRepo } },",
    "  head: { ref: pr.headRef, sha: mode === 'mismatch' ? '0'.repeat(40) : headShaOf(pr.headRef), repo: { full_name: pr.headOwner + '/' + baseRepo } },",
    '})',
    'if (prNumber !== null) {',
    "  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: pull view requires an explicit GET without body or fields')",
    '  const pr = store.prs.find((item) => item.number === prNumber)',
    "  if (!pr) { process.stderr.write('not found\\n'); process.exit(1) }",
    '  process.stdout.write(JSON.stringify(restShape(pr)))',
    "} else if (inputFile) {",
    "  if (method !== 'POST' || Object.keys(fields).length > 0) fail('fake gh: pull create requires an explicit POST --input')",
    '  let payload',
    "  try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }",
    "  const keys = Object.keys(payload).sort().join(',')",
    "  if (keys !== 'base,body,head,title') fail('fake gh: unexpected create payload keys: ' + keys)",
    "  const headMatch = /^([^:]+):(.+)$/.exec(payload.head || '')",
    "  if (!headMatch) fail('fake gh: head must be owner:branch')",
    "  if (headMatch[1] !== baseOwner) fail('fake gh: cross-repository head would fork: ' + payload.head)",
    '  const number = 1000 + store.prs.length',
    "  const pr = { number, url: 'https://github.com/' + baseOwner + '/' + baseRepo + '/pull/' + number, title: payload.title, headOwner: headMatch[1], headRef: headMatch[2], base: payload.base, bodyLength: String(payload.body ?? '').length }",
    '  store.prs.push(pr)',
    '  save()',
    "  fs.appendFileSync(logPath, JSON.stringify({ api: 'create', method, hostname, payload: { title: pr.title, head: payload.head, base: pr.base, bodyLength: pr.bodyLength }, mode }) + '\\n')",
    "  if (mode === 'timeout-create') process.exit(124)",
    '  process.stdout.write(JSON.stringify(restShape(pr)))',
    '} else {',
    "  if (method !== 'GET') fail('fake gh: filtered pulls listing must be an explicit GET; an implicit POST here would write, not read')",
    "  if (!paginate || !slurp) fail('fake gh: pulls listing requires --paginate --slurp so pages can be verified')",
    '  const headFilter = fields.head || null',
    '  const baseFilter = fields.base || null',
    '  let matched = store.prs.filter((item) => (!headFilter || item.headOwner + \':\' + item.headRef === headFilter) && (!baseFilter || item.base === baseFilter))',
    "  if (mode === 'list-lag' && !store.listLagDone) { store.listLagDone = true; save(); matched = [] }",
    '  const shaped = matched.map(restShape)',
    '  const pages = []',
    '  for (let i = 0; i < shaped.length; i += 1) pages.push(shaped.slice(i, i + 1))',
    "  fs.appendFileSync(logPath, JSON.stringify({ api: 'list', method, hostname, slurp, head: headFilter, base: baseFilter, mode }) + '\\n')",
    '  process.stdout.write(JSON.stringify(pages))',
    '}',
    '',
  ].join('\n'), { mode: 0o700 })
  return cli
}
/** Optional git wrapper: hangs push attempts while HIVE_FAKE_GIT_HANG=1 so a controllable push timeout is testable. */
function writeFakeGit(binDir) {
  const wrapper = path.join(binDir, 'git')
  fs.writeFileSync(wrapper, [
    '#!/bin/sh',
    'if [ "$HIVE_FAKE_GIT_HANG" = "1" ]; then',
    '  case "$*" in',
    '    *push*) sleep 30; exit 128 ;;',
    '  esac',
    'fi',
    'exec /usr/bin/git "$@"',
    '',
  ].join('\n'), { mode: 0o700 })
  return wrapper
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const keepTemp = args.keepTemp
  if (args.help) { process.stdout.write('Usage: node scripts/run-execution-pr-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-execution-pr-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-execution-pr-check-')) throw new Error(`unexpected temp path ${temp}`)
  const userHome = path.join(temp, 'user-home')
  const dshHome = path.join(temp, 'dsh-home')
  const documents = path.join(temp, 'documents')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'state')
  const fakeGhStore = path.join(temp, 'fake-gh-store.json')
  const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
  for (const dir of [userHome, dshHome, documents, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFakeGh(binDir)
  writeFakeGit(binDir)
  const env = { ...process.env, HOME: userHome, DSH_HOME: dshHome, GIT_CONFIG_NOSYSTEM: '1', PATH: `${binDir}:${process.env.PATH}` }

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(`${step}\n`)

  let exitCode = 1
  let ghMode = 'ok'
  let gitHang = false
  const ghLog = () => fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const ghCreates = () => ghLog().filter(call => call.api === 'create')

  async function setupScene({ number, title }) {
    const remote = path.join(temp, `remote-${number}.git`)
    const seed = path.join(temp, `seed-${number}`)
    const checkout = path.join(temp, `workspace-${number}`, 'checkout')
    fs.mkdirSync(path.dirname(checkout), { recursive: true })
    await execFileAsync('git', ['init', '--bare', remote], { env })
    await execFileAsync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { env })
    fs.mkdirSync(seed)
    await git(seed, ['init', '-b', 'main'], env)
    await git(seed, ['config', 'user.email', 'hive@example.test'], env)
    await git(seed, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
    fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
    await git(seed, ['add', '.'], env)
    await git(seed, ['commit', '-m', 'initial'], env)
    await git(seed, ['remote', 'add', 'origin', remote], env)
    await git(seed, ['push', 'origin', 'main'], env)
    await git(seed, ['checkout', '-b', 'dev'], env)
    fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
    await git(seed, ['add', '.'], env)
    await git(seed, ['commit', '-m', 'dev base'], env)
    await git(seed, ['push', 'origin', 'dev'], env)
    await execFileAsync('git', ['clone', remote, checkout], { env })
    await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/service.git'], env)
    await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
    await git(checkout, ['config', 'user.name', 'Hive Test'], env)
    const space = {
      id: 'space-1',
      name: 'Alpha 单仓空间',
      multiRepoMode: false,
      repo: {
        workspaceId: `ws-${number}`,
        workspaceTitle: 'checkout',
        workspacePath: checkout,
        repoName: 'service',
        displayName: 'service',
        remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
      },
    }
    const intake = {
      id: `intake-github.com/acme-org/service-${number}`,
      spaceId: 'space-1',
      spaceName: 'Alpha 单仓空间',
      mainSessionId: 'session-main-1',
      repoKey: 'github.com/acme-org/service',
      host: 'github.com',
      owner: 'acme-org',
      repo: 'service',
      number,
      url: `https://github.com/acme-org/service/issues/${number}`,
      title,
      issueState: 'OPEN',
      parentKey: 'github.com/acme-org/service#14',
      takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
      startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
      activity: [],
      createdAt: '2026-12-21T10:00:00.000Z',
      updatedAt: '2026-12-21T10:00:01.000Z',
    }
    const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `github.com/acme-org/service#${number}` }
    const sceneExec = localFetchExec(remote, env)
    const iterationStore = openIterationStore(path.join(stateDir, `iterations-${number}.json`))
    const worktreeStore = openWorktreeStore(path.join(stateDir, `worktrees-${number}.json`))
    const executionStore = openExecutionStore(path.join(stateDir, `executions-${number}.json`))
    const reviewStore = openReviewStore(path.join(stateDir, `reviews-${number}.json`))
    const prStore = openExecutionPrStore(path.join(stateDir, `execution-prs-${number}.json`))
    const iteration = await ensureIterationBranch({ space, intake, store: iterationStore, exec: sceneExec, env })
    const prepared = await prepareIssueWorktree({ space, intake, slot, store: worktreeStore, exec: sceneExec, env, iterationStore })
    const worktreePath = prepared.record.path
    fs.writeFileSync(path.join(worktreePath, 'feature.js'), 'export const feature = true\n')
    await git(worktreePath, ['add', '.'], env)
    await git(worktreePath, ['commit', '-m', 'feat: reviewed change'], env)
    const candidateCommit = await git(worktreePath, ['rev-parse', 'HEAD'], env)
    const acquired = executionStore.acquireSeat({ space, intake, slot })
    executionStore.update(acquired.record.id, next => {
      next.worktreePath = worktreePath
      next.branch = prepared.record.branch
      next.baseCommit = prepared.record.baseCommit
      next.status = 'settled'
    })
    const review = reviewStore.start({
      space,
      intake,
      executionId: acquired.record.id,
      executorSessionId: `session-executor-${number}`,
      worktreePath,
      branch: prepared.record.branch,
      baseCommit: prepared.record.baseCommit,
      requirements: { source: intake.url, title: intake.title, body: '工单正文：实现并通过独立审查后递交执行 PR。' },
      reviewer: { sessionId: `session-reviewer-${number}`, agentId: 'reviewer', model: null },
      candidateCommit,
    })
    const round = reviewStore.submitRound(review.id, {
      reviewerSessionId: `session-reviewer-${number}`,
      axes: completedAxes(),
      findings: [],
      skills: [],
      changedFiles: ['feature.js'],
      tests: [{
        command: 'node --test tests/feature.test.mjs',
        exitCode: 0,
        summary: '2 项通过',
        native: { sessionId: `session-executor-${number}`, seq: 42, head: candidateCommit, cwd: worktreePath },
      }],
    })
    const makeAdapter = () => createGhExecutionPrAdapter({
      exec: execFileAsync,
      env: { ...env, HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: fakeGhStore, HIVE_FAKE_GH_BARE: remote, HIVE_FAKE_GH_MODE: ghMode, HIVE_FAKE_GIT_HANG: gitHang ? '1' : '0' },
      pushUrl: remote,
      pushTimeoutMs: 800,
    })
    const deliver = overrides => createExecutionPr({
      space, intake, executionStore, reviewStore, iterationStore, prStore, prAdapter: makeAdapter(), exec: sceneExec, ...overrides,
    })
    return {
      number, remote, checkout, space, intake, slot, sceneExec, iterationStore, worktreeStore,
      executionStore, reviewStore, prStore, iteration, prepared, worktreePath, candidateCommit,
      executionId: acquired.record.id, reviewStatus: round.record.status, deliver,
      mainBefore: { head: await git(checkout, ['rev-parse', 'HEAD'], env), status: await git(checkout, ['status', '--porcelain=v1'], env) },
    }
  }

  try {
    mark('scene 1 (issue 21): register iteration, prepare worktree, pass review, deliver via production adapter')
    const scene = await setupScene({ number: 21, title: '执行并递交 PR' })
    record('candidate-scene.json', { branch: scene.prepared.record.branch, baseCommit: scene.prepared.record.baseCommit, candidateCommit: scene.candidateCommit, worktreePath: scene.worktreePath, reviewStatus: scene.reviewStatus })
    check('EP01', '隔离 user-home/dsh-home/documents/state/夹具都在 /tmp 运行目录', 'all under /tmp run directory',
      ['user-home', 'dsh-home', 'documents', 'state', 'bin/gh', 'bin/git'].map(rel => fs.existsSync(path.join(temp, rel))),
      ['user-home', 'dsh-home', 'documents', 'state', 'bin/gh', 'bin/git'].every(rel => fs.existsSync(path.join(temp, rel))))
    check('EP02', '真实工作树在登记执行分支，候选从派发起点前进，独立审查通过', 'branch matches, base ancestor, review passed',
      { branch: scene.prepared.record.branch, baseCommit: scene.prepared.record.baseCommit, candidateCommit: scene.candidateCommit, reviewStatus: scene.reviewStatus },
      scene.reviewStatus === 'passed' && scene.candidateCommit !== scene.prepared.record.baseCommit)

    const integrationTipBefore = await git(scene.checkout, ['rev-parse', `refs/heads/${scene.iteration.branch}`], env)
    const delivered = await scene.deliver()
    record('pr-record.json', delivered.record)
    record('pr-body.md', delivered.record.body)
    const createsAfterDeliver = ghCreates().length
    const body = delivered.record.body
    check('EP03', 'PR 登记携带关联工单、实际变更、测试与审查证据和风险', 'issue link + changes + test/review evidence + risk sections',
      {
        hasIssue: body.includes('github.com/acme-org/service#21'),
        hasChanges: /[AM]\s+feature\.js/.test(body),
        hasTestEvidence: body.includes('node --test tests/feature.test.mjs') && body.includes('退出码 0'),
        hasReviewEvidence: body.includes(delivered.record.reviewId) && body.includes('mergeAuthorized=false'),
        hasRisk: body.includes('## 合并风险') && body.includes('不视为已经集成'),
      },
      body.includes('github.com/acme-org/service#21') && /[AM]\s+feature\.js/.test(body)
        && body.includes('node --test tests/feature.test.mjs') && body.includes('退出码 0')
        && body.includes(delivered.record.reviewId) && body.includes('## 合并风险') && body.includes('不视为已经集成'))
    const createCall = ghCreates()[createsAfterDeliver - 1]
    check('EP04', '创建走 gh api REST 同仓 head（owner:branch，不隐式 fork），base 为登记集成分支', 'payload head=owner:execution-branch, base=registered',
      createCall?.payload,
      createCall?.method === 'POST' && createCall?.hostname === 'github.com'
        && createCall?.payload?.head === `acme-org:${scene.prepared.record.branch}`
        && createCall?.payload?.base === scene.iteration.branch
        && createCall?.payload?.title === '执行并递交 PR (service#21)')
    check('EP05', 'number/url 非空不算数：REST 读回核对 base/head 仓与分支、head SHA=已审候选', 'verification pins repo, branches and candidate SHA',
      delivered.record.verification,
      delivered.record.verification.headSha === scene.candidateCommit
        && delivered.record.verification.baseRefName === scene.iteration.branch
        && delivered.record.verification.headRefName === scene.prepared.record.branch
        && delivered.record.verification.baseRepo === 'acme-org/service'
        && delivered.record.verification.headRepo === 'acme-org/service'
        && delivered.record.verification.url === 'https://github.com/acme-org/service/pull/1000')

    mark('verify the stand-in remote received the exact candidate and creation is not integration')
    const remoteHead = await git(scene.remote, ['rev-parse', `refs/heads/${scene.prepared.record.branch}`], env)
    const integrationTipAfter = await git(scene.checkout, ['rev-parse', `refs/heads/${scene.iteration.branch}`], env)
    const gate = executionPrIntegrationGate(delivered.record)
    check('EP06', '模拟远端收到的执行分支 tip 等于已审候选 SHA；创建未集成', 'remote tip == candidate; integration unchanged; gate closed',
      { remoteHead, candidateCommit: scene.candidateCommit, integrationTipBefore, integrationTipAfter, integrated: delivered.record.integrated, gateAllowed: gate.allowed },
      remoteHead === scene.candidateCommit && integrationTipBefore === integrationTipAfter
        && delivered.record.integrated === false && gate.allowed === false && gate.integrated === false)

    mark('repeat delivery is idempotent')
    const again = await scene.deliver()
    check('EP07', '同一候选重复递交幂等，不重建 PR', 'created false, same record, one gh api create',
      { againCreated: again.created, sameId: again.record.id === delivered.record.id, ghCreates: ghCreates().length },
      again.created === false && again.record.id === delivered.record.id && ghCreates().length === createsAfterDeliver)

    mark('scene 2 (issue 22): a receipt whose remote snapshot mismatches stays pending, then read-only recovery settles it')
    const scene2 = await setupScene({ number: 22, title: '执行并递交 PR 第二工单' })
    ghMode = 'mismatch'
    let mismatchCode = null
    try { await scene2.deliver() } catch (error) { mismatchCode = error.code }
    const pendingRecords = scene2.prStore.list()
    ghMode = 'ok'
    const recovered = await scene2.deliver()
    check('EP08', '读回不符不得登记为 created：保持待核实，恢复后按只读核对落定', 'PR_READBACK_MISMATCH then created via read-only recovery',
      { mismatchCode, pendingStatus: pendingRecords[0]?.status, pendingError: pendingRecords[0]?.lastError?.code, recoveredStatus: recovered.record.status, ghCreates: ghCreates().length },
      mismatchCode === 'PR_READBACK_MISMATCH' && pendingRecords[0]?.status === 'pending-verification'
        && pendingRecords[0]?.lastError?.code === 'PR_READBACK_MISMATCH'
        && recovered.record.status === 'created' && ghCreates().length === createsAfterDeliver + 1)

    mark('scene 1 pre-delivery refusals never reach the synthetic gh CLI and never record anything')
    const createsBeforeRefusals = ghCreates().length
    const refusals = []
    const refuse = async (label, mutate, restore) => {
      await mutate()
      try {
        await scene.deliver()
        refusals.push(`${label}:no-error`)
      } catch (error) {
        refusals.push(`${label}:${error.code}`)
      }
      await restore()
    }
    fs.writeFileSync(path.join(scene.worktreePath, 'extra.js'), 'export const extra = true\n')
    await git(scene.worktreePath, ['add', '.'], env)
    await git(scene.worktreePath, ['commit', '-m', 'chore: unreviewed follow-up'], env)
    await refuse('moved-candidate', async () => {}, async () => { await git(scene.worktreePath, ['reset', '--hard', scene.candidateCommit], env) })
    fs.writeFileSync(path.join(scene.worktreePath, 'dirty.js'), 'dirty\n')
    await refuse('dirty-worktree', async () => {}, async () => { await git(scene.worktreePath, ['clean', '-fd'], env) })
    await git(scene.checkout, ['remote', 'set-url', 'origin', 'https://github.com/evil-org/other.git'], env)
    await refuse('remote-mismatch', async () => {}, async () => { await git(scene.checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/service.git'], env) })
    await git(scene.checkout, ['config', 'remote.origin.pushurl', 'https://github.com/evil-org/push-target.git'], env)
    await refuse('pushurl-redirect', async () => {}, async () => { await git(scene.checkout, ['config', '--unset', 'remote.origin.pushurl'], env) })
    await git(scene.checkout, ['config', 'url.https://evil.example/.pushInsteadOf', 'https://github.com/'], env)
    await refuse('pushinsteadof-redirect', async () => {}, async () => { await git(scene.checkout, ['config', '--unset', 'url.https://evil.example/.pushInsteadOf'], env) })
    await git(scene.checkout, ['branch', '-D', scene.iteration.branch], env)
    await refuse('integration-missing', async () => {}, async () => { await git(scene.checkout, ['branch', scene.iteration.branch, scene.iteration.record.integrationCommit], env) })
    const rootCommit = (await git(scene.checkout, ['rev-list', '--max-parents=0', 'HEAD'], env))
    await git(scene.checkout, ['update-ref', `refs/heads/${scene.iteration.branch}`, rootCommit], env)
    await refuse('tip-regressed', async () => {}, async () => { await git(scene.checkout, ['update-ref', `refs/heads/${scene.iteration.branch}`, scene.iteration.record.integrationCommit], env) })
    record('refusals.json', refusals)
    check('EP09', '候选前进/脏树/远端替换/pushurl 重定向/pushInsteadOf 重定向/集成分支缺失/回退全部拒绝且零 gh 写', 'seven refusal codes, gh create count unchanged',
      { refusals, ghCreates: ghCreates().length },
      refusals.includes('moved-candidate:CANDIDATE_MISMATCH') && refusals.includes('dirty-worktree:WORKTREE_DIRTY')
        && refusals.includes('remote-mismatch:REMOTE_MISMATCH') && refusals.includes('pushurl-redirect:PUSH_URL_MISMATCH')
        && refusals.includes('pushinsteadof-redirect:PUSH_URL_MISMATCH') && refusals.includes('integration-missing:ITERATION_BRANCH_MISSING')
        && refusals.includes('tip-regressed:ITERATION_TIP_REGRESSED') && ghCreates().length === createsBeforeRefusals)
    const finalAgain = await scene.deliver()
    check('EP10', '拒绝路径过后登记不受影响，重复递交仍幂等', 'still one created record, idempotent',
      { status: finalAgain.record.status, count: scene.prStore.list().length, ghCreates: ghCreates().length },
      finalAgain.record.status === 'created' && scene.prStore.list().length === 1 && ghCreates().length === createsBeforeRefusals)

    mark('scene 3 (issue 23): a push that times out keeps the version pending; retry checks read-only, then re-pushes the exact SHA')
    const scene3 = await setupScene({ number: 23, title: '执行并递交 PR 第三工单' })
    gitHang = true
    let timeoutCode = null
    try { await scene3.deliver() } catch (error) { timeoutCode = error.code }
    const pending3 = scene3.prStore.list()
    const createsScene3 = ghCreates().length
    gitHang = false
    const recovered3 = await scene3.deliver()
    const remoteHead3 = await git(scene3.remote, ['rev-parse', `refs/heads/${scene3.prepared.record.branch}`], env)
    check('EP11', '推送超时结果不确定：保留待核实不删除；重试先只读（pr list + ls-remote）再按同一 SHA 重推创建', 'PR_UNVERIFIED_PENDING then created without blind rewrite',
      { timeoutCode, pendingStatus: pending3[0]?.status, pr: pending3[0]?.pr, recoveredStatus: recovered3.record.status, createsScene3, createsAfterRecovery: ghCreates().length, remoteHead3, candidate3: scene3.candidateCommit },
      timeoutCode === 'PR_UNVERIFIED_PENDING' && pending3[0]?.status === 'pending-verification' && pending3[0]?.pr === null
        && recovered3.record.status === 'created' && ghCreates().length === createsScene3 + 1
        && remoteHead3 === scene3.candidateCommit)

    mark('scene 4 (issue 24): an unsupported credential route refuses before any push')
    const scene4 = await setupScene({ number: 24, title: '执行并递交 PR 第四工单' })
    await git(scene4.checkout, ['config', 'credential.https://github.com.helper', 'osxkeychain'], env)
    const createsBeforeAuth = ghCreates().length
    let authCode = null
    try { await scene4.deliver() } catch (error) { authCode = error.code }
    const bareRefs = await execFileAsync('git', ['-C', scene4.remote, 'for-each-ref', '--format=%(refname)'], { env }).then(r => r.stdout.trim())
    check('EP12', 'AUTH_ROUTE_UNSUPPORTED 在任何推送前确认身份路由：待核实记录清理、零推送、零 gh 写', 'AUTH_ROUTE_UNSUPPORTED, empty pending store, zero bare refs, zero gh writes',
      { authCode, prRecords: scene4.prStore.list().length, bareRefs, ghCreates: ghCreates().length },
      authCode === 'AUTH_ROUTE_UNSUPPORTED' && scene4.prStore.list().length === 0 && !bareRefs.split('\n').includes('refs/heads/' + scene4.prepared.record.branch) && ghCreates().length === createsBeforeAuth)

    mark('scene 5 (issue 25): create landed but the receipt was lost; a lagging list stays read-only until the unique receipt appears')
    const scene5 = await setupScene({ number: 25, title: '执行并递交 PR 第五工单' })
    ghMode = 'timeout-create'
    let lostCode = null
    try { await scene5.deliver() } catch (error) { lostCode = error.code }
    const pending5 = scene5.prStore.list()
    const createsScene5 = ghCreates().length
    ghMode = 'list-lag'
    let lagCode = null
    try { await scene5.deliver() } catch (error) { lagCode = error.code }
    const createsAfterLag = ghCreates().length
    const listCallsAfterLag = ghLog().filter(call => call.api === 'list').length
    ghMode = 'ok'
    const settled5 = await scene5.deliver()
    check('EP15', '创建可能已落地：进程遗留 pending 只读恢复；列表暂空不重复创建；鉴权/写路径均不触发', 'PR_UNVERIFIED_PENDING stays read-only while the list lags',
      { lostCode, phase: pending5[0]?.lastWritePhase, lagCode, createsScene5, createsAfterLag, listCallsAfterLag },
      lostCode === 'PR_UNVERIFIED_PENDING' && pending5[0]?.lastWritePhase === 'create' && lagCode === 'PR_UNVERIFIED_PENDING'
        && createsAfterLag === createsScene5 && listCallsAfterLag >= 1)
    check('EP16', '后来看见唯一匹配回执才完成，且只读核验后登记 created', 'settles via read-only find+view with matching SHA',
      { status: settled5.record.status, verificationSha: settled5.record.verification?.headSha, candidate: scene5.candidateCommit, ghCreates: ghCreates().length },
      settled5.record.status === 'created' && settled5.record.verification?.headSha === scene5.candidateCommit
        && ghCreates().length === createsScene5)

    mark('the synthetic gh rejects an implicit POST on filtered pulls listings (read-only guarantee)')
    let implicitExit = null
    let implicitStderr = ''
    try {
      await execFileAsync(path.join(binDir, 'gh'), ['api', 'repos/acme-org/service/pulls', '-f', 'state=all', '-f', 'head=acme-org:x'], {
        env: { ...env, HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: fakeGhStore, HIVE_FAKE_GH_BARE: scene.remote },
      })
    } catch (error) {
      implicitExit = typeof error.code === 'number' ? error.code : 1
      implicitStderr = String(error.stderr ?? '')
    }
    check('EP17', '夹具拒绝真实命令不支持的隐式 POST（带筛选参数的 pulls 列表）', 'non-zero exit mentioning explicit method',
      { implicitExit, implicitStderr: implicitStderr.slice(0, 120) },
      implicitExit !== null && implicitExit !== 0 && /method/i.test(implicitStderr))

    mark('reload persisted stores and re-check the records')
    const reloaded1 = openExecutionPrStore(path.join(stateDir, 'execution-prs-21.json'))
    const reloaded2 = openExecutionPrStore(path.join(stateDir, 'execution-prs-22.json'))
    const reloaded3 = openExecutionPrStore(path.join(stateDir, 'execution-prs-23.json'))
    check('EP13', 'PR 登记持久化后可重新加载，候选、目标分支、回执与核验不变', 'same records after reload',
      {
        one: { status: reloaded1.list()[0]?.status, candidate: reloaded1.list()[0]?.candidateCommit },
        two: { status: reloaded2.list()[0]?.status, candidate: reloaded2.list()[0]?.candidateCommit },
        three: { status: reloaded3.list()[0]?.status, candidate: reloaded3.list()[0]?.candidateCommit },
      },
      reloaded1.list().length === 1 && reloaded1.list()[0].status === 'created' && reloaded1.list()[0].candidateCommit === scene.candidateCommit
        && reloaded2.list().length === 1 && reloaded2.list()[0].status === 'created' && reloaded2.list()[0].candidateCommit === scene2.candidateCommit
        && reloaded3.list().length === 1 && reloaded3.list()[0].status === 'created' && reloaded3.list()[0].candidateCommit === scene3.candidateCommit)

    const mainAfter1 = { head: await git(scene.checkout, ['rev-parse', 'HEAD'], env), status: await git(scene.checkout, ['status', '--porcelain=v1'], env) }
    const mainAfter4 = { head: await git(scene4.checkout, ['rev-parse', 'HEAD'], env), status: await git(scene4.checkout, ['status', '--porcelain=v1'], env) }
    check('EP14', '主检出的 HEAD 与工作区状态未被递交流程改动', 'HEAD and status unchanged',
      { before1: scene.mainBefore, after1: mainAfter1, before4: scene4.mainBefore, after4: mainAfter4 },
      scene.mainBefore.head === mainAfter1.head && scene.mainBefore.status === mainAfter1.status
        && scene4.mainBefore.head === mainAfter4.head && scene4.mainBefore.status === mainAfter4.status)

    record('gh-calls.jsonl', fs.readFileSync(fakeGhLog, 'utf8'))
    record('git-log.txt', await git(scene.worktreePath, ['log', '--oneline', '-5'], env))
    exitCode = checks.filter(item => !item.pass).length === 0 ? 0 : 1
  } catch (error) {
    process.stderr.write(`check failed: ${error?.stack ?? error}\n`)
    exitCode = 1
  } finally {
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const kept = fs.existsSync(temp)
    check('EP18', '临时工作区与环境回收', 'temp directory removed', { temp, kept, cleaned: !kept }, !kept)
    const failed = checks.filter(item => !item.pass)
    const summary = {
      runId,
      at: new Date().toISOString(),
      node: process.version,
      gh: 'gh version 2.106.1 verified read-only (pr create has no --json; pr list --head rejects owner:branch; gh api supports --input/--paginate)',
      command: 'node scripts/run-execution-pr-check.mjs',
      exitCode,
      checks,
      summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
    }
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(summary, null, 2) + '\n')
    process.stdout.write(`checks: ${checks.length - failed.length}/${checks.length} passed, exit ${exitCode}\n`)
  }
  return exitCode
}

main().then(code => { process.exitCode = code })
