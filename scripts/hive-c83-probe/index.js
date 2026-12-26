// Isolated verification probe for #83 (T59b part 1). Drives existing production lib functions inside a
// real DSH Host using the SAME store instances via host-registry (no duplicate in-memory store copies).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const execFileAsync = promisify(execFile)
const deadline = ms => AbortSignal.timeout(ms)
const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }
const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); const text = Buffer.concat(chunks).toString('utf8'); return text.trim() ? JSON.parse(text) : {} }
const gitOut = async (exec, cwd, args, env) => (await exec('git', ['-C', cwd, ...args], { env, encoding: 'utf8' })).stdout.trim()

function localFetchExec(bareCfg, baseEnv) {
  return async (file, args, options = {}) => {
    const env = options.env ?? baseEnv
    const fi0 = args.indexOf('fetch')
    if (file !== 'git' || fi0 < 0) return execFileAsync(file, args, { ...options, env, encoding: 'utf8' })
    let pos = fi0 + 1
    while (pos < args.length && args[pos].startsWith('-')) pos += (args[pos] === '--depth' ? 2 : 1)
    const remote = args[pos]
    const branch = args[pos + 1]
    if (!remote || !branch || branch.startsWith('-') || remote.includes('://')) return execFileAsync(file, args, { ...options, env, encoding: 'utf8' })
    const cwd = args[args.indexOf('-C') + 1]
    let originUrl = ''
    try { originUrl = execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.' + remote + '.url'], { encoding: 'utf8' }).trim() } catch { /* default alpha */ }
    const localRemote = originUrl.endsWith('/' + bareCfg.repoBName + '.git') ? bareCfg.beta : bareCfg.alpha
    const result = await execFileAsync(file, [...args.slice(0, fi0), 'fetch', '--no-tags', localRemote, branch], { ...options, env, encoding: 'utf8' })
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env, encoding: 'utf8' })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${branch}`, head], { env, encoding: 'utf8' })
    return result
  }
}

export const name = 'hive-c83-probe'
export const inject = ['sessionController', 'sessionPersistence', 'webServer', 'workspaceController', 'workspaceRegistry']

export async function apply(ctx) {
  const pluginDir = fs.realpathSync(process.env.HIVE_PLUGIN_DIR)
  const imp = rel => import(pathToFileURL(path.join(pluginDir, rel)).href)
  const { getHostEntry } = await imp('lib/host-registry.js')
  const { readSessionEvents } = await imp('lib/execution.js')
  const { openExecutionPrStore } = await imp('lib/execution-pr-store.js')
  const { openReviewStore, REVIEW_AXES } = await imp('lib/review-store.js')
  const { openMergeConflictStore } = await imp('lib/merge-conflict-store.js')
  const { createMergeConflictService, assertOrdinaryResolution, resolveMergeConflict } = await imp('lib/merge-conflict.js')
  const { mergeExecutionPr, resolveIssueRepo } = await imp('lib/integration-merge.js')
  const { createExecutionPr } = await imp('lib/execution-pr.js')
  const { ensureIterationBranch, prepareIssueWorktree } = await imp('lib/worktree.js')
  const { createGhExecutionPrAdapter } = await imp('lib/execution-pr-adapter.js')
  const { createGhIntegrationMergeAdapter } = await imp('lib/integration-merge-adapter.js')
  const { createGhIntegrationSettleAdapter } = await imp('lib/integration-settle-adapter.js')
  const { settleIntegrationMerge } = await imp('lib/integration-settle.js')

  const host = getHostEntry('dsh-ghost-hive')
  if (!host) throw new Error('hive-c83-probe: production host entry not registered')
  const { store, intakeStore, executionStore, worktreeStore, mergeStore, settleStore, iterationStore, exchange } = host
  const stateDir = process.env.HIVE_C83_STATE_DIR
  const bareRemote = process.env.HIVE_C83_ALPHA_BARE
  const bareBeta = process.env.HIVE_C83_BETA_BARE
  const repoKeyBeta = process.env.HIVE_C83_BETA_REPO_KEY
  const bareFor = rk => (rk === repoKeyBeta ? bareBeta : bareRemote)
  const prStore = openExecutionPrStore(path.join(stateDir, 'c83-probe-prs.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'c83-probe-reviews.json'))
  const conflictStore = openMergeConflictStore(path.join(stateDir, 'c83-merge-conflicts.json'))
  const conflictService = createMergeConflictService({ conflictStore, sessionController: ctx.sessionController })
  const iterations = new Map()
  const exec = localFetchExec({ alpha: bareRemote, beta: bareBeta, repoBName: 'beta' }, process.env)
  const adapterEnv = (rk = repoKeyAlpha) => ({ ...process.env, HIVE_FAKE_GH_BARE: bareFor(rk) })
  const completedAxes = () => Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单与候选提交逐项核对。' }]))
  const spaceOf = id => store.getSpace(id)
  const repoKeyAlpha = process.env.HIVE_C83_ALPHA_REPO_KEY
  const issueRefKey = (repoKey, number) => `${repoKey}#${number}`

  async function findOrCreateWorkspace(workspacePath) {
    let ws = ctx.workspaceRegistry.list().find(item => path.resolve(item.path) === path.resolve(workspacePath))
    if (!ws) {
      const created = await ctx.workspaceController.create({ path: workspacePath })
      const id = created.workspace?.workspaceId ?? created.workspaceId ?? created.id
      ws = ctx.workspaceRegistry.get(id) ?? { id }
    }
    return ctx.workspaceRegistry.get(ws.id) ?? ws
  }

  async function ensureSessionInWorkspace(workspaceId) {
    const created = await ctx.sessionController.create({ workspaceId }, deadline(30000))
    const sessionId = created.sessionId ?? created.session?.id
    let ws = ctx.workspaceRegistry.get(workspaceId)
    if (ws && Array.isArray(ws.sessionIds) && !ws.sessionIds.includes(sessionId) && typeof ws.attachSession === 'function') {
      await ws.attachSession(sessionId)
      ws = ctx.workspaceRegistry.get(workspaceId) ?? ws
    }
    return { sessionId, workspaceId, member: ws?.sessionIds?.includes(sessionId) ?? false }
  }

  async function runRealTests(tests, worktreePath, headCommit, sessionId) {
    const out = []
    for (let i = 0; i < tests.length; i += 1) {
      const command = tests[i]
      let exitCode = 0, summary = 'exit 0'
      try {
        const r = await execFileAsync('/bin/sh', ['-c', command], { cwd: worktreePath, env: process.env, encoding: 'utf8' })
        summary = String(r.stdout ?? '').trim().slice(0, 200) || 'exit 0'
      } catch (error) {
        exitCode = typeof error.code === 'number' ? error.code : 1
        summary = String(error.stderr ?? error.message).slice(0, 200)
      }
      out.push({ command, exitCode, summary, native: { sessionId, seq: i + 1, head: headCommit, cwd: worktreePath } })
    }
    return out
  }

  async function prepareIssue({ spaceId, repoKey = repoKeyAlpha, number, changes, tests, executorSessionId, worktreeSession = false }) {
    const space = spaceOf(spaceId)
    const intake = intakeStore.getTakeover({ repoKey, number })
    if (!intake) throw new Error('intake not taken over for ' + repoKey + '#' + number)
    const repoCheckoutPath = resolveIssueRepo(space, intake).workspacePath
    const iterationKey = `${spaceId}:${intake.parentKey ?? (repoKey + '#' + number)}:${repoKey}`
    let iteration = iterations.get(iterationKey)
    if (iteration) {
      await exec('git', ['-C', repoCheckoutPath, 'fetch', '--no-tags', 'origin', iteration.branch], { env: process.env })
      const fetched = (await exec('git', ['-C', repoCheckoutPath, 'rev-parse', 'FETCH_HEAD'], { env: process.env })).stdout.trim()
      await exec('git', ['-C', repoCheckoutPath, 'update-ref', `refs/heads/${iteration.branch}`, fetched], { env: process.env })
    } else {
      const ensured = await ensureIterationBranch({ space, intake, store: iterationStore, exec, env: process.env })
      iteration = ensured.record
      iterations.set(iterationKey, iteration)
      await exec('git', ['-C', repoCheckoutPath, 'push', bareFor(repoKey), `refs/heads/${iteration.branch}:refs/heads/${iteration.branch}`], { env: process.env })
    }
    const slot = { slotId: `slot-${intake.repo}-${number}`, status: 'granted', spaceId: space.id, issueKey: issueRefKey(repoKey, number) }
    const prepared = await prepareIssueWorktree({ space, intake, slot, store: worktreeStore, iterationStore, exec, env: process.env })
    const worktreePath = prepared.record.path
    if (worktreeSession) {
      const wtWs = await findOrCreateWorkspace(worktreePath)
      const wsess = await ensureSessionInWorkspace(wtWs.id)
      executorSessionId = wsess.sessionId
    }
    for (const [file, content] of Object.entries(changes)) {
      const full = path.join(worktreePath, file)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
    }
    await exec('git', ['-C', worktreePath, 'add', '.'], { env: process.env })
    await exec('git', ['-C', worktreePath, 'commit', '-m', `feat: #${number} candidate`], { env: process.env })
    const candidateCommit = await gitOut(exec, worktreePath, ['rev-parse', 'HEAD'], process.env)
    const acquired = executionStore.acquireSeat({ space, intake, slot })
    executionStore.update(acquired.record.id, next => {
      next.worktreePath = worktreePath
      next.branch = prepared.record.branch
      next.baseCommit = prepared.record.baseCommit
      next.originalSessionId = executorSessionId
      next.sessionId = executorSessionId
      next.sessions = [{ sessionId: executorSessionId, replaces: null, reason: 'initial', acquiredAt: new Date().toISOString() }]
      next.status = 'settled'
    })
    const review = reviewStore.start({
      space, intake, executionId: acquired.record.id, executorSessionId,
      worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
      requirements: { source: intake.url, title: intake.title, body: `工单正文：${intake.title}。` },
      reviewer: { sessionId: `reviewer-${number}`, agentId: 'reviewer', model: null },
      candidateCommit,
    })
    reviewStore.submitRound(review.id, {
      reviewerSessionId: `reviewer-${number}`, axes: completedAxes(), findings: [], skills: [],
      changedFiles: Object.keys(changes),
      tests: await runRealTests(tests, worktreePath, candidateCommit, executorSessionId),
    })
    await createExecutionPr({ space, intake, executionStore, reviewStore, iterationStore, prStore, prAdapter: createGhExecutionPrAdapter({ exec: execFileAsync, env: adapterEnv(repoKey), pushUrl: bareFor(repoKey), pushTimeoutMs: 30_000 }), exec, env: process.env })
    return { repoKey, number, intake, candidateCommit, worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit, executionId: acquired.record.id, executorSessionId, tests, iterationBranch: iteration.branch, iterationId: iteration.id }
  }

  function mergeIssue({ spaceId, intake, execution, candidateCommitIgnored }) {
    return mergeExecutionPr({
      space: spaceOf(spaceId), intake, executionStore, reviewStore, iterationStore, prStore, mergeStore,
      mergeAdapter: createGhIntegrationMergeAdapter({ exec: execFileAsync, env: adapterEnv(intake.repoKey), pushUrl: bareFor(intake.repoKey) }),
      exec, env: process.env, conflictStore,
    })
  }

  async function runMergeBody(fn) {
    try { return { ok: true, value: await fn() } } catch (error) { return { ok: false, code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error) } }
  }

  // ---- Part 2 (#83 second-stage) additive routes. All reuse the production Host store instances. ----
  const { planDeliveredCleanup, reclaimDeliveredResources, summarizeCleanupPlan } = await imp('lib/cleanup.js')
  const findNativeArchive = (sid) => {
    const rootDir = path.join(process.env.DSH_HOME, 'sessions')
    if (!fs.existsSync(rootDir)) return null
    for (const dir of fs.readdirSync(rootDir)) {
      for (const ext of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
        const candidate = path.join(rootDir, dir, sid, ext)
        if (fs.existsSync(candidate)) return candidate
      }
    }
    return null
  }
  async function verifyNativeSessions({ sessionIds = [], worktreePath = null }) {
    const checks = []
    for (const sid of sessionIds) {
      const check = { sessionId: sid, ok: false, archiveFound: false, archiveOutsideWorktree: false, headerOk: false, archiveEventCount: 0, liveEventCount: 0, liveStateOk: false }
      try {
        const arc = findNativeArchive(sid)
        check.archiveFound = Boolean(arc)
        if (!arc) { check.reason = 'native session archive missing in isolated DSH_HOME'; checks.push(check); continue }
        const wtBase = worktreePath ? path.resolve(worktreePath) : null
        check.archiveOutsideWorktree = !wtBase || !path.resolve(arc).startsWith(wtBase + path.sep)
        const raw = arc.endsWith('.zstd') ? zstdDecompressSync(fs.readFileSync(arc)).toString('utf8') : fs.readFileSync(arc, 'utf8')
        const lines = raw.split('\n').filter(Boolean)
        const header = JSON.parse(lines[0])
        check.archiveEventCount = Math.max(0, lines.length - 1)
        check.headerOk = header?.type === 'session' && header?.id === sid
        try {
          const ev = await readSessionEvents(ctx.sessionController, sid, deadline(15000))
          check.liveEventCount = Array.isArray(ev) ? ev.length : 0
        } catch (e) { check.liveReadError = String(e?.message ?? e).slice(0, 120) }
        try {
          if (typeof ctx.sessionController.state === 'function') {
            const st = await ctx.sessionController.state({ sessionId: sid }, deadline(10000))
            check.liveStateOk = Boolean(st)
          } else check.liveStateOk = true
        } catch (e) { check.liveStateError = String(e?.message ?? e).slice(0, 120) }
        check.ok = check.archiveOutsideWorktree && check.headerOk && check.archiveEventCount > 0 && check.liveEventCount > 0 && check.liveStateOk
        if (!check.ok) check.reason = 'archive/live native verification incomplete: ' + JSON.stringify({ outside: check.archiveOutsideWorktree, headerOk: check.headerOk, arcN: check.archiveEventCount, liveN: check.liveEventCount, liveStateOk: check.liveStateOk, liveReadError: check.liveReadError ?? null, liveStateError: check.liveStateError ?? null })
      } catch (error) {
        check.reason = String(error?.message ?? error).slice(0, 200)
      }
      checks.push(check)
    }
    const ok = checks.length > 0 && checks.every(item => item.ok)
    return {
      recoverable: ok,
      evidence: ok ? ('native-session-archive+live-read verified at ' + new Date().toISOString() + ': ' + checks.map(c => c.sessionId + '(events=' + c.liveEventCount + ')').join(',')) : undefined,
      reason: ok ? undefined : checks.filter(c => !c.ok).map(c => c.sessionId + ' -> ' + c.reason).join('; '),
      checks,
    }
  }
  const sessionRecoveryCallback = async (args) => {
    const r = await verifyNativeSessions(args)
    return r.recoverable ? { recoverable: true, evidence: r.evidence } : { recoverable: false, reason: r.reason }
  }
  const trimReclaim = (item) => ({
    id: item.id ?? null,
    kind: item.kind ?? null,
    issueKey: item.issueKey ?? null,
    path: item.path ?? null,
    branch: item.branch ?? null,
    reasons: Array.isArray(item.reasons) ? item.reasons.map(r => ({ code: r.code, detail: r.detail })) : [],
    outcome: item.outcome ? { state: item.outcome.state ?? null, detail: item.outcome.detail ?? null, reason: item.outcome.reason ?? null, message: item.outcome.message ?? null } : null,
  })
  const p2MainIntake = (mainRefText) => intakeStore.getTakeover({ repoKey: 'github.com/acme-org/alpha', number: 100 })
  const trimPlanItems = plan => (plan.resources ?? []).filter(item => item.kind === 'worktree' || item.kind === 'iteration-branch').map(item => ({
    id: item.id, kind: item.kind, issueKey: item.issueKey ?? null, repoKey: item.repoKey ?? null, path: item.path ?? null, branch: item.branch ?? null,
    action: item.action ?? null, reasons: (item.reasons ?? []).map(r => ({ code: r.code, detail: r.detail })),
  }))

  const unregister = ctx.webServer.register({
    kind: 'prefix',
    path: '/hive-c83',
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const route = url.pathname.slice('/hive-c83'.length)
        const body = req.method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams.entries())
        if (route === '/workspace' && req.method === 'POST') {
          const ws = await findOrCreateWorkspace(body.path)
          json(res, 200, { workspace: { id: ws.id, path: ws.path, sessionIds: ws.sessionIds ?? [] } })
        } else if (route === '/session/create' && req.method === 'POST') {
          json(res, 200, await ensureSessionInWorkspace(body.workspaceId))
        } else if (route === '/prompt' && req.method === 'POST') {
          const value = await ctx.sessionController.prompt({ requestId: body.requestId ?? crypto.randomUUID(), sessionId: body.sessionId, mode: 'queue', content: [{ type: 'text', text: body.text }] }, deadline(30000))
          await ctx.sessionPersistence.flush()
          json(res, 200, { value })
        } else if (route === '/wait' && req.method === 'POST') {
          const timeoutMs = body.timeoutMs ?? 90000
          const value = await ctx.sessionController.wait({ sessionId: body.sessionId, timeoutMs }, deadline(timeoutMs + 10000))
          await ctx.sessionPersistence.flush()
          json(res, 200, { value })
        } else if (route === '/native-events') {
          const events = await readSessionEvents(ctx.sessionController, body.sessionId, deadline(30000))
          json(res, 200, { events })
        } else if (route === '/setup-space' && req.method === 'POST') {
          const created = store.createSpace({ name: body.name })
          const repoFacts = (repoName, repoPath) => ({
            gitRoot: repoPath, repoName,
            remote: { name: 'origin', url: `https://github.com/acme-org/${repoName}.git`, host: 'github.com', owner: 'acme-org', repo: repoName },
            devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
            account: { status: 'verified', login: 'alice', host: 'github.com' },
          })
          store.enableMultiRepo({ spaceId: created.id, workspace: { id: body.homeWorkspaceId, title: body.coordinationRepo, path: body.homePath }, repoFacts: repoFacts(body.coordinationRepo, body.homePath) })
          store.bindWorkspace({ spaceId: created.id, workspace: { id: body.bizWorkspaceId, title: body.bizRepo, path: body.bizPath }, repoFacts: repoFacts(body.bizRepo, body.bizPath) })
          store.setOwnerSession({ spaceId: created.id, sessionId: body.ownerASessionId, workspaceId: body.homeWorkspaceId })
          store.setOwnerSession({ spaceId: created.id, sessionId: body.ownerBSessionId, workspaceId: body.bizWorkspaceId })
          json(res, 200, { space: store.getSpace(created.id) })
        } else if (route === '/space') {
          json(res, 200, { space: spaceOf(body.spaceId) })
        } else if (route === '/intake') {
          json(res, 200, { record: intakeStore.getTakeover({ repoKey: body.repoKey, number: Number(body.number) }) ?? null })
        } else if (route === '/chain/prepare' && req.method === 'POST') {
          json(res, 200, await prepareIssue(body))
        } else if (route === '/chain/merge' && req.method === 'POST') {
          const intake = intakeStore.getTakeover({ repoKey: body.repoKey ?? repoKeyAlpha, number: body.number })
          json(res, 200, await runMergeBody(() => mergeIssue({ spaceId: body.spaceId, intake })))
        } else if (route === '/chain/merge-record' && req.method === 'POST') {
          json(res, 200, { merged: await mergeIssue({ spaceId: body.spaceId, intake: intakeStore.getTakeover({ repoKey: body.repoKey ?? repoKeyAlpha, number: body.number }) }).then(r => ({ ok: true, record: r.record })).catch(e => ({ ok: false, code: e.code, message: e.message })) })
        } else if (route === '/chain/conflict') {
          json(res, 200, { conflict: body.executionId ? conflictStore.findLatestByExecution(body.executionId) ?? null : conflictStore.findById(body.conflictId) ?? null })
        } else if (route === '/chain/deliver-notice' && req.method === 'POST') {
          json(res, 200, await conflictService.deliver({ conflictId: body.conflictId }))
        } else if (route === '/chain/executor-resolve' && req.method === 'POST') {
          const space = spaceOf(body.spaceId)
          const wt = body.worktreePath
          const branch = body.iterationBranch
          await exec('git', ['-C', wt, 'fetch', '--no-tags', 'origin', branch], { env: process.env })
          try { await exec('git', ['-C', wt, 'merge', '--no-edit', `origin/${branch}`], { env: process.env }) } catch { /* conflict expected */ }
          for (const [file, content] of Object.entries(body.resolutions)) {
            const full = path.join(wt, file)
            fs.mkdirSync(path.dirname(full), { recursive: true })
            fs.writeFileSync(full, content)
          }
          await exec('git', ['-C', wt, 'add', '.'], { env: process.env })
          await exec('git', ['-C', wt, 'commit', '-m', `resolve integration conflict for #${body.number}`], { env: process.env })
          const newCommit = await gitOut(exec, wt, ['rev-parse', 'HEAD'], process.env)
          json(res, 200, { newCommit, head: (await gitOut(exec, wt, ['rev-parse', branch === space.coordinationRepo.devBranch.name ? 'HEAD' : 'HEAD'], process.env)) })
        } else if (route === '/chain/resolve-record' && req.method === 'POST') {
          json(res, 200, await runMergeBody(async () => {
          const space = spaceOf(body.spaceId)
          const rk = body.repoKey ?? repoKeyAlpha
          const intake = intakeStore.getTakeover({ repoKey: rk, number: body.number })
          const execution = executionStore.getByIssue(rk, body.number)
          const conflict = conflictStore.findById(body.conflictId)
          const iterRecord = { id: body.iterationId }
          const tipSha = await gitOut(exec, bareFor(rk), ['rev-parse', `refs/heads/${body.iterationBranch}`], process.env)
          const priors = mergeStore.listByIteration(iterRecord.id).filter(item => item.status === 'merged')
          const priorTests = []
          for (const prior of priors) {
            const pe = executionStore.getByIssue(prior.repoKey, Number(String(prior.issueKey).split('#')[1]))
            const pr = pe ? reviewStore.getByExecution(pe.id) : null
            for (const test of pr?.rounds?.at(-1)?.tests ?? []) priorTests.push({ issueKey: prior.issueKey, command: test.command })
          }
          const changedFilesOf = async commit => {
            const out = await gitOut(exec, body.worktreePath, ['diff', '--name-only', execution.baseCommit, commit], process.env)
            return out === '' ? [] : out.split('\n').filter(Boolean)
          }
          const verdict = await assertOrdinaryResolution({
            exec, execution, conflictRecord: conflict, priorMerged: priors, newCandidateCommit: body.newCommit,
            tipSha, integrationBranch: body.iterationBranch, changedFilesOf, priorTests, env: process.env,
          })
          await resolveMergeConflict({
            conflictStore, conflictId: conflict.id, bySessionId: body.bySessionId, note: '原执行会话处理冲突并复验',
            verification: { ok: true, commit: body.newCommit, worktreePath: body.worktreePath, preservedPrior: verdict.preservedPrior, priorRerun: verdict.priorRerun, trialMerge: { ok: true, tip: tipSha } },
          })
          const reviewerSessionId = `reviewer-${body.number}-resolved`
          const review = reviewStore.start({
            space, intake, executionId: execution.id, executorSessionId: body.bySessionId,
            worktreePath: body.worktreePath, branch: execution.branch, baseCommit: execution.baseCommit,
            requirements: { source: intake.url, title: intake.title, body: '复验工单正文' },
            reviewer: { sessionId: reviewerSessionId, agentId: 'reviewer', model: null },
            candidateCommit: body.newCommit,
          })
          reviewStore.submitRound(review.id, {
            reviewerSessionId, axes: completedAxes(), findings: [], skills: [], changedFiles: body.changedFiles ?? [],
            tests: await runRealTests(body.tests ?? [], body.worktreePath, body.newCommit, body.bySessionId),
          })
          const co = resolveIssueRepo(space, intake).workspacePath
          await exec('git', ['-C', co, 'fetch', '--no-tags', 'origin', body.iterationBranch], { env: process.env })
          const fetchedTip = await gitOut(exec, co, ['rev-parse', 'FETCH_HEAD'], process.env)
          await exec('git', ['-C', co, 'update-ref', 'refs/heads/' + body.iterationBranch, fetchedTip], { env: process.env })
          await createExecutionPr({ space, intake, executionStore, reviewStore, iterationStore, prStore, prAdapter: createGhExecutionPrAdapter({ exec: execFileAsync, env: adapterEnv(rk), pushUrl: bareFor(rk), pushTimeoutMs: 30_000 }), exec, env: process.env })
          return { verdict, conflict: conflictStore.findById(body.conflictId) }
          }))
        } else if (route === '/chain/settle' && req.method === 'POST') {
          json(res, 200, await runMergeBody(() => settleIntegrationMerge({
            space: spaceOf(body.spaceId),
            intake: intakeStore.getTakeover({ repoKey: body.repoKey ?? repoKeyAlpha, number: body.number }),
            intakeStore, iterationStore, mergeStore, settleStore,
            settleAdapter: createGhIntegrationSettleAdapter({ exec: execFileAsync, env: adapterEnv(body.repoKey ?? repoKeyAlpha), ghPath: 'gh', pushUrl: bareFor(body.repoKey ?? repoKeyAlpha) }),
            mergeRecordId: body.mergeRecordId, exec, env: process.env,
          })))
        } else if (route === '/chain/stores') {
          json(res, 200, { merges: mergeStore.list(), settles: settleStore.list() })
        } else if (route === '/scope/deliver' && req.method === 'POST') {
          json(res, 200, await exchange.deliverScopeAdjustmentNotifications(body))
        } else if (route === '/exchange/status') {
          json(res, 200, exchange.getStatus(body.spaceId))
        } else if (route === '/p2/overview') {
          const safe = fn => { try { return fn() } catch (e) { return { error: String(e?.message ?? e) } } }
          json(res, 200, {
            space: safe(() => spaceOf(process.env.HIVE_C83_SPACE_ID)),
            intakes: intakeStore.listTakeovers(),
            executions: executionStore.list(),
            worktrees: safe(() => worktreeStore.list()),
            iterations: safe(() => iterationStore.list()),
            merges: mergeStore.list(),
            settles: settleStore.list(),
            candidates: safe(() => host.candidateStore?.list() ?? []),
            deliveries: safe(() => host.mainSettleStore?.list() ?? []),
            mainSummary: safe(() => host.mainSettleStore?.getSummary ? host.mainSettleStore.getSummary({ spaceId: process.env.HIVE_C83_SPACE_ID, mainKey: 'github.com/acme-org/alpha', mainNumber: 100 }) : null),
            reviewCount: safe(() => host.reviewStore?.list()?.length ?? null),
            executionPrCount: safe(() => host.executionPrStore?.list ? host.executionPrStore.list() : (host.executionPrStore?.listAll ? host.executionPrStore.listAll() : null)),
            exchanges: safe(() => exchange.list ? exchange.list() : null),
          })
        } else if (route === '/p2/flush' && req.method === 'POST') {
          await ctx.sessionPersistence.flush()
          json(res, 200, { ok: true })
        } else if (route === '/p2/remote' && req.method === 'POST') {
          const remoteSvc = ctx.get('hiveRemote')
          if (!remoteSvc) throw new Error('production hiveRemote service instance not found in ctx')
          if (body.kind === 'inbox') json(res, 200, { result: remoteSvc.inbox() })
          else if (body.kind === 'taskDetail') json(res, 200, { result: await remoteSvc.taskDetail(String(body.repoKey), Number(body.number), deadline(15000)) })
          else throw new Error('unsupported remote kind ' + body.kind)
        } else if (route === '/p2/native-recovery-check' && req.method === 'POST') {
          json(res, 200, await verifyNativeSessions(body))
        } else if (route === '/p2/plan-cleanup-native' && req.method === 'POST') {
          const main = { key: 'github.com/acme-org/alpha', number: 100 }
          const space = spaceOf(process.env.HIVE_C83_SPACE_ID)
          const intake = intakeStore.getTakeover({ repoKey: main.key, number: main.number })
          const plan = await planDeliveredCleanup({
            space, intake, intakeStore,
            worktreeStore, iterationStore, executionStore, reviewStore: host.reviewStore ?? null,
            mainSettleStore: host.mainSettleStore ?? null, finalMergeStore: host.finalMergeStore ?? null,
            exec, sessionRecovery: sessionRecoveryCallback,
          })
          const summary = summarizeCleanupPlan(plan)
          json(res, 200, { summary, items: trimPlanItems(plan), planFingerprint: plan.planFingerprint ?? null })
        } else if (route === '/p2/reclaim-module-native' && req.method === 'POST') {
          const main = { key: 'github.com/acme-org/alpha', number: 100 }
          const space = spaceOf(process.env.HIVE_C83_SPACE_ID)
          const intake = intakeStore.getTakeover({ repoKey: main.key, number: main.number })
          const plan = await planDeliveredCleanup({
            space, intake, intakeStore,
            worktreeStore, iterationStore, executionStore, reviewStore: host.reviewStore ?? null,
            mainSettleStore: host.mainSettleStore ?? null, finalMergeStore: host.finalMergeStore ?? null,
            exec, sessionRecovery: sessionRecoveryCallback,
          })
          const result = await reclaimDeliveredResources(plan, {
            stores: { worktreeStore, iterationStore, executionStore, reviewStore: host.reviewStore ?? null, mainSettleStore: host.mainSettleStore ?? null, finalMergeStore: host.finalMergeStore ?? null },
            space, main, intake, exec, sessionRecovery: sessionRecoveryCallback,
          })
          json(res, 200, {
            status: result.status,
            reclaimed: result.reclaimed.map(trimReclaim),
            preserved: result.preserved.map(trimReclaim),
            absent: result.absent.map(trimReclaim),
          })
        } else {
          res.writeHead(404).end()
        }
      } catch (error) {
        json(res, 500, { error: String(error?.stack ?? error) })
      }
    },
  })
  ctx.effect(() => () => { unregister?.() })
}
