#!/usr/bin/env node
// Joint check: Ghost Hive T32a release lane x #40 trusted execution PR adapter
// (combined candidate 23fde60). The release lane drives the PRODUCTION
// adapter's pushHead/create/read/find for real — no outer mock substitutes.
// GitHub is replaced by a throwaway bare repository (push via the adapter's
// pushUrl fixture redirect; fetch via an exec interceptor) plus a strict
// synthetic gh CLI implementing only the official REST shapes the adapter
// uses. Each scenario runs in its own isolated store set / worktree branch.
// No network, no real GitHub write, no merge, no issue close.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../plugin/dsh-ghost-hive/lib/release-store.js'
import { startIndependentReview, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { requestFinalPr, releaseMergeGate } from '../plugin/dsh-ghost-hive/lib/release.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = 'main'
const ORIGIN_URL = 'https://github.com/acme-org/service.git'

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/release-joint'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

async function git(cwd, args, env) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, env })
  return stdout.trim()
}

function localFetchExec(localRemote, env) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env })
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const refspec = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, refspec], { ...options, env })
    const branch = refspec.startsWith('refs/heads/') ? refspec.slice('refs/heads/'.length).split(':')[0] : refspec
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head], { env })
    return result
  }
}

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
    "if (!method) fail('fake gh: implicit method inference is not accepted here; pass --method explicitly')",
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
    "  fs.appendFileSync(logPath, JSON.stringify({ api: 'create', method, hostname, payload: { title: pr.title, head: payload.head, base: payload.base, bodyLength: pr.bodyLength }, mode }) + '\\n')",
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

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 联合夹具按原工单核对。' }]))
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-release-joint-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(step + '\n')

  let exitCode = 1
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-release-joint-' + runId
  try {
    mark('init isolated fixture (real git + bare remote + synthetic gh + fake git)')
    const userHome = path.join(temp, 'user-home')
    const dshHome = path.join(temp, 'dsh-home')
    const documents = path.join(temp, 'documents')
    const stateRoot = path.join(temp, 'state')
    const remote = path.join(temp, 'remote.git')
    const checkout = path.join(temp, 'workspace', 'checkout')
    const binDir = path.join(temp, 'bin')
    const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
    const fakeGhStore = path.join(temp, 'gh-store.json')
    for (const dir of [userHome, dshHome, documents, stateRoot, binDir, path.dirname(checkout)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const ghPath = writeFakeGh(binDir)
    writeFakeGit(binDir)
    const env = {
      ...process.env,
      HOME: userHome,
      DSH_HOME: dshHome,
      GIT_CONFIG_NOSYSTEM: '1',
      PATH: binDir + ':' + (process.env.PATH ?? ''),
      HIVE_FAKE_GH_LOG: fakeGhLog,
      HIVE_FAKE_GH_STORE: fakeGhStore,
      HIVE_FAKE_GH_BARE: remote,
      HIVE_FAKE_GH_MODE: 'ok',
      HIVE_FAKE_GIT_HANG: '0',
    }
    const sceneExec = localFetchExec(remote, env)

    mark('init real git workspace')
    await execFileAsync('git', ['init', '--bare', '-b', TARGET, remote], { env, maxBuffer: 8 * 1024 * 1024 })
    fs.mkdirSync(checkout)
    await git(checkout, ['init', '-b', TARGET], env)
    await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
    await git(checkout, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(checkout, 'README.md'), '# joint fixture\n')
    await git(checkout, ['add', '.'], env)
    await git(checkout, ['commit', '-m', 'initial'], env)
    await git(checkout, ['remote', 'add', 'origin', remote], env)
    await git(checkout, ['push', 'origin', TARGET], env)
    await git(checkout, ['checkout', '-b', 'dev'], env)
    fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
    await git(checkout, ['add', '.'], env)
    await git(checkout, ['commit', '-m', 'dev base'], env)
    await git(checkout, ['push', 'origin', 'dev'], env)
    await git(checkout, ['remote', 'set-url', 'origin', ORIGIN_URL], env)

    const makeAdapter = () => createGhExecutionPrAdapter({ exec: execFileAsync, env, ghPath, pushUrl: remote, pushTimeoutMs: 800, ghTimeoutMs: 30_000 })
    const probe = makeAdapter()
    check('J01', '生产适配器契约齐全（新增 pushHead）', 'create/read/find/inspectRemoteHead/pushHead', ['create', 'read', 'find', 'inspectRemoteHead', 'pushHead'].map(key => [key, typeof probe[key]]), ['create', 'read', 'find', 'inspectRemoteHead', 'pushHead'].every(key => typeof probe[key] === 'function'))

    const ghCalls = () => fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
    const createCount = () => ghCalls().filter(item => item.api === 'create').length

    const space = {
      id: 'space-1', name: 'Joint 单仓空间', multiRepoMode: false,
      repo: {
        workspaceId: 'ws-1', workspaceTitle: 'checkout', workspacePath: checkout,
        repoName: 'service', displayName: 'service',
        remote: { name: 'origin', url: ORIGIN_URL, host: 'github.com', owner: 'acme-org', repo: 'service' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: TARGET, source: 'local', ref: 'refs/heads/' + TARGET, remote: null },
        owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
      },
    }
    const requirements = { source: 'https://github.com/acme-org/service/issues/38', title: 'T32a single-repo final PR', body: '联合验收：真实适配器 pushHead/create/read/find 全链路。' }

    /** Build one isolated scenario: own worktree branch, own store set, reviewed candidate. */
    async function buildScene(suffix, { file = 'feature.js', content = 'export const ok = true\n' } = {}) {
      const branch = 'issue/38-joint-' + suffix
      const stateDir = path.join(stateRoot, suffix)
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      const worktree = path.join(temp, 'workspace', 'wt-' + suffix)
      await git(checkout, ['worktree', 'add', '-b', branch, worktree, 'dev'], env)
      const baseCommit = await git(worktree, ['rev-parse', 'HEAD'], env)
      const intake = {
        id: 'intake-1', spaceId: 'space-1', spaceName: 'Joint 单仓空间', mainSessionId: 'session-main-1',
        repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', repoName: 'service', number: 38,
        url: 'https://github.com/acme-org/service/issues/38', title: 'T32a single-repo final PR', labels: ['hive', 'joint'],
        takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
        startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
        activity: [], createdAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:00:01.000Z',
      }
      const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
      intakeStore.takeOver({
        space,
        ref: { repoKey: intake.repoKey, host: intake.host, owner: intake.owner, repo: intake.repo, number: intake.number },
        issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: intake.labels, bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
        sessionId: 'session-main-1',
        startRequested: true,
      })
      const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
      const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number } })
      const executionId = acquired.record.id
      const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
      const releaseStore = openReleaseStore(path.join(stateDir, 'releases.json'))
      const sessionController = {
        async list() {
          return { items: [
            { sessionId: 'session-executor', parentSessionId: undefined },
            { sessionId: 'session-reviewer', parentSessionId: undefined },
          ] }
        },
      }
      fs.writeFileSync(path.join(worktree, file), content)
      fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
      fs.writeFileSync(path.join(worktree, 'tests', 'feature.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fixture', () => assert.equal(1, 1))\n")
      await git(worktree, ['add', '.'], env)
      await git(worktree, ['commit', '-m', 'feat: candidate'], env)
      const candidate = await git(worktree, ['rev-parse', 'HEAD'], env)
      executionStore.update(executionId, next => {
        next.worktreeId = 'worktree-1'
        next.worktreePath = worktree
        next.branch = branch
        next.baseCommit = baseCommit
        next.status = 'settled'
        next.sessionId = 'session-executor'
        next.originalSessionId = 'session-executor'
        next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
      })
      executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
      const passReview = async (at, seq) => {
        const statusBefore = await git(worktree, ['status', '--porcelain=v1'], env)
        const { stdout, stderr } = await execFileAsync(process.execPath, ['--test', 'tests/feature.test.mjs'], { cwd: worktree, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
        const nativeRun = { sessionId: 'session-executor', seq, command: 'node --test tests/feature.test.mjs', exitCode: 0, cwd: fs.realpathSync(worktree), head: at, headBefore: at, statusBefore, output: (stdout + stderr).trim() }
        const started = await startIndependentReview({
          space, intake, executionStore, reviewStore, sessionController, executionId,
          reviewer: { sessionId: 'session-reviewer' }, requirements,
        })
        const round = await submitReviewRound({
          reviewStore, reviewId: started.record.id, reviewerSessionId: 'session-reviewer',
          axes: completedAxes(), findings: [], tests: [{ command: 'node --test tests/feature.test.mjs' }], nativeTestRuns: [nativeRun], skills: ['simplify-design'],
        })
        return round.record
      }
      const request = (adapter, overrides) => requestFinalPr({ space, intake, intakeStore, executionStore, reviewStore, releaseStore, deliveryAdapter: adapter, targetBranch: TARGET, exec: sceneExec, ...overrides })
      let advanceSeq = 0
      const advanceTarget = async (advFile, advContent, message) => {
        advanceSeq += 1
        const other = path.join(temp, 'workspace', 'other-' + suffix + '-' + advanceSeq)
        await execFileAsync('git', ['clone', remote, other], { env, maxBuffer: 8 * 1024 * 1024 })
        await git(other, ['config', 'user.email', 'hive@example.test'], env)
        await git(other, ['config', 'user.name', 'Hive Test'], env)
        fs.writeFileSync(path.join(other, advFile), advContent)
        await git(other, ['add', '.'], env)
        await git(other, ['commit', '-m', message], env)
        await git(other, ['push', 'origin', TARGET], env)
        return git(other, ['rev-parse', 'HEAD'])
      }
      return { suffix, branch, stateDir, worktree, intake, intakeStore, executionStore, reviewStore, releaseStore, executionId, candidate, passReview, request, advanceTarget }
    }

    mark('J02+J03: happy path through the REAL adapter (scene a)')
    const sceneA = await buildScene('a')
    const reviewA = await sceneA.passReview(sceneA.candidate, 42)
    check('J02', '独立审查通过（#76 证据门禁默认放行）', 'passed', { status: reviewA.status }, reviewA.status === 'passed')
    const adapterA = makeAdapter()
    const before = await adapterA.inspectRemoteHead({ worktreePath: sceneA.worktree, head: sceneA.branch })
    const first = await sceneA.request(adapterA)
    const after = await adapterA.inspectRemoteHead({ worktreePath: sceneA.worktree, head: sceneA.branch })
    check('J03a', '真实 create 递交并读回确认创建', 'created', { status: first.record.status, number: first.record.pullRequest?.number }, first.created === true && first.record.status === 'created')
    check('J03b', '适配器真实只读 inspectRemoteHead：推前无 head、推后 SHA=候选', 'sha bound', { before, after: after.sha, candidate: sceneA.candidate }, before.exists === false && after.exists === true && after.sha === sceneA.candidate)
    check('J03c', '创建不等于合入', 'gate denies', releaseMergeGate(first.record).allowed, releaseMergeGate(first.record).allowed === false)

    mark('J04: create-phase loss then first list empty then read-only recovery (scene b)')
    const sceneB = await buildScene('b')
    await sceneB.passReview(sceneB.candidate, 42)
    env.HIVE_FAKE_GH_MODE = 'timeout-create'
    const createsBeforeLoss = createCount()
    const lost = await sceneB.request(makeAdapter())
    env.HIVE_FAKE_GH_MODE = 'ok'
    check('J04a', 'create 阶段未知：写封条保留，保持待核实（服务端已写入一次）', 'pending, seal create, creates+1', { status: lost.record.status, seal: lost.record.lastWritePhase, reason: lost.reason, creates: createCount() - createsBeforeLoss }, lost.record.status === 'pending' && lost.record.lastWritePhase === 'create' && lost.held === true && createCount() - createsBeforeLoss === 1)
    const createsAfterLoss = createCount()
    env.HIVE_FAKE_GH_MODE = 'list-lag'
    const waiting = await sceneB.request(makeAdapter())
    env.HIVE_FAKE_GH_MODE = 'ok'
    check('J04b', '第一次只读列表暂空：等待，不产生第二次写', 'held, creates unchanged', { held: waiting.held, reason: waiting.reason, creates: createCount() - createsAfterLoss }, waiting.held === true && createCount() === createsAfterLoss)
    const recovered = await sceneB.request(makeAdapter())
    check('J04c', '列表恢复唯一匹配：只读确认原记录（原号码），零新增写', 'created via recovery', { status: recovered.record.status, idSame: recovered.record.id === lost.record.id, creates: createCount() - createsAfterLoss }, recovered.record.status === 'created' && recovered.record.id === lost.record.id && createCount() === createsAfterLoss)

    mark('J05: push-phase failure then provable same-SHA re-push (scene c)')
    const sceneC = await buildScene('c')
    await sceneC.passReview(sceneC.candidate, 42)
    env.HIVE_FAKE_GIT_HANG = '1'
    const pushFailed = await sceneC.request(makeAdapter())
    env.HIVE_FAKE_GIT_HANG = '0'
    check('J05a', 'push 阶段失败：封条清除，保持待核实', 'pending, seal cleared', { status: pushFailed.record.status, seal: pushFailed.record.lastWritePhase, phase: pushFailed.record.receipts.at(-1).phase }, pushFailed.record.status === 'pending' && pushFailed.record.lastWritePhase === null && pushFailed.record.receipts.at(-1).phase === 'push')
    const createsBeforeRetry = createCount()
    const retried = await sceneC.request(makeAdapter())
    check('J05b', '同 SHA 重推重建（可证 push 阶段）：确认创建，创建调用恰好一次', 'created, creates+1', { status: retried.record.status, creates: createCount() - createsBeforeRetry }, retried.record.status === 'created' && createCount() - createsBeforeRetry === 1)

    mark('J06+J07: same-PR update via REAL pushHead; then target conflict holds (scene a)')
    await sceneA.advanceTarget('unrelated.md', 'unrelated\n', 'docs: unrelated advance')
    await git(sceneA.worktree, ['fetch', remote, 'refs/heads/main:refs/remotes/origin/main'], env)
    await execFileAsync('git', ['-C', sceneA.worktree, 'merge', 'origin/' + TARGET], { env, maxBuffer: 8 * 1024 * 1024 }).catch(() => {})
    const candidateA2 = await git(sceneA.worktree, ['rev-parse', 'HEAD'], env)
    await sceneA.passReview(candidateA2, 43)
    const createsBeforeUpdate = createCount()
    const updated = await sceneA.request(makeAdapter())
    check('J06', '真实 pushHead 同 PR 更新：号码不变、head=新候选、零二次创建', 'updated, same number', { updated: updated.updated, number: updated.record.pullRequest?.number, head: updated.record.pullRequest?.head, candidateA2, extraCreates: createCount() - createsBeforeUpdate }, updated.updated === true && updated.record.pullRequest.number === first.record.pullRequest.number && updated.record.pullRequest.head === candidateA2 && createCount() - createsBeforeUpdate === 0)
    await sceneA.advanceTarget('feature.js', 'export const ok = "other"\n', 'feat: conflicting advance')
    const createsBeforeConflict = createCount()
    const conflicted = await sceneA.request(makeAdapter())
    check('J07', '已创建后目标冲突：保持待处置，不回退不关闭不重递', 'held TARGET_CONFLICT', { held: conflicted.held, reason: conflicted.reason, status: conflicted.record.status, extraCreates: createCount() - createsBeforeConflict }, conflicted.held === true && conflicted.reason === 'TARGET_CONFLICT' && conflicted.record.status === 'created' && createCount() - createsBeforeConflict === 0)

    mark('J08: single-issue passes; open multi-issue sibling does not block; closed history does not block (scene d/e/f)')
    const sceneD = await buildScene('d', { file: 'feat-d.js', content: 'export const d = true\n' })
    await sceneD.passReview(sceneD.candidate, 42)
    const single = await sceneD.request(makeAdapter())
    check('J08a', '单工单场景正常直提', 'created', { status: single.record.status }, single.created === true)
    sceneD.intakeStore.takeOver({
      space,
      ref: { repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number: 77 },
      issue: { url: 'https://github.com/acme-org/service/issues/77', title: 'second', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
      sessionId: 'session-main-1',
      startRequested: false,
    })
    let multiIssueError = null
    let siblingResult = null
    try { siblingResult = await sceneD.request(makeAdapter()) } catch (error) { multiIssueError = error }
    check('J08b', '同仓第二张未关闭工单：不单独拒绝直提（本单仍复用自身登记）', 'no rejection; own PR reused', { code: multiIssueError?.code ?? null, reused: siblingResult?.reused ?? null }, multiIssueError === null && siblingResult?.reused === true)
    const sceneF = await buildScene('f', { file: 'feat-f.js', content: 'export const f = true\n' })
    await sceneF.passReview(sceneF.candidate, 42)
    sceneF.intakeStore.takeOver({
      space,
      ref: { repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number: 78 },
      issue: { url: 'https://github.com/acme-org/service/issues/78', title: 'closed history', state: 'CLOSED', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
      sessionId: 'session-main-1',
      startRequested: false,
    })
    const historyOk = await sceneF.request(makeAdapter())
    check('J08c', '已关闭历史工单不永久挡下当前独立单', 'created', { status: historyOk.record.status, code: null }, historyOk.created === true)

    mark('J09: identity replacement refuses before any fetch/write (scene f worktree)')
    await git(sceneF.worktree, ['remote', 'set-url', 'origin', 'https://github.com/evil-org/other.git'], env)
    let identityError = null
    try { await sceneF.request(makeAdapter()) } catch (error) { identityError = error }
    check('J09', '远端身份被替换：#40 get-url --all 核对拒绝', 'REMOTE_MISMATCH', { code: identityError?.code ?? null }, identityError?.code === 'REMOTE_MISMATCH')

    const remoteRefs = (await git(remote, ['for-each-ref', '--format=%(refname)'], env)).split('\n')
    check('J10', '远端零越权写入：仅 main/dev/各场景候选分支', 'refs limited', { refs: remoteRefs }, remoteRefs.every(ref => ref === 'refs/heads/main' || ref === 'refs/heads/dev' || ref.startsWith('refs/heads/issue/38-joint-')))

    const evidence = {
      runId, generatedAt: new Date().toISOString(),
      repo: 'Ghost-Hive', issue: 'Ghost-Hive#38', task: 'T32a joint on combined candidate 23fde60',
      ghCalls: ghCalls(),
      checks,
    }
    record('fixture-inputs.json', { space, requirements, target: TARGET })
    record('gh-calls.json', ghCalls())
    record('evidence.json', evidence)
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')

    const failed = checks.filter(item => !item.pass)
    mark('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed')
    for (const item of failed) mark('FAIL ' + item.id + ': ' + item.description)
    exitCode = failed.length === 0 ? 0 : 1
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  } catch (error) {
    mark('ERROR: ' + (error?.stack ?? error))
    exitCode = 1
    try { if (!args.keepTemp && fs.existsSync(temp)) fs.rmSync(temp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('ERROR: ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
