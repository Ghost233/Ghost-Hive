import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { createOwnerAsyncService, OWNER_TASK_RESULT_PREFIX } from '../plugin/dsh-ghost-hive/lib/owner-async.js'

const execFileAsync = promisify(execFile)

async function git(cwd, ...args) {
  const res = await execFileAsync('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  return res.stdout.trim()
}

async function makeRepo(root, name, { gitignore = '/.worktree/\n' } = {}) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  await git(dir, 'init', '-b', 'main')
  await git(dir, 'config', 'user.name', 'Test User')
  await git(dir, 'config', 'user.email', 'test@example.com')
  await git(dir, 'remote', 'add', 'origin', `https://github.com/acme-org/${name}.git`)
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`)
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'config/app.json'), '{"v":1}\n')
  if (gitignore !== null) fs.writeFileSync(path.join(dir, '.gitignore'), gitignore)
  await git(dir, 'add', '.')
  await git(dir, 'commit', '-m', 'init')
  return fs.realpathSync(dir)
}

function makeStore(repoDir, repoName, wsId) {
  const repo = {
    workspaceId: wsId,
    workspacePath: repoDir,
    repoName,
    displayName: `acme-org/${repoName}`,
    remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: repoName, url: `https://github.com/acme-org/${repoName}.git` },
    devBranch: { name: 'main', remote: 'origin', source: 'remote' },
    owner: { id: `oid-${repoName}`, displayName: `${repoName} owner`, sessionId: `owner-${repoName}`, permissionPreset: 'read-only' },
  }
  const space = {
    id: `sp-${repoName}`,
    name: repoName,
    multiRepoMode: false,
    managerSessionId: 'mgr-1',
    repo,
    lifecycle: { state: 'active', since: new Date().toISOString(), reason: null },
  }
  return {
    repo,
    store: {
      getSpace: id => (id === space.id ? structuredClone(space) : undefined),
      listSpaces: () => [structuredClone(space)],
      updateRepository: () => {},
    },
  }
}

function makeUserAgent(sessionId, text) {
  const events = [
    { seq: 1, type: 'turn/start', time: Date.now() - 1000, data: { turn: 1 } },
    { seq: 2, type: 'user/message', time: Date.now() - 500, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
  return { id: sessionId, session: { id: sessionId, readEvents: async () => events } }
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 20 } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await fn()
    if (val) return val
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error('waitFor timed out')
}

function makeStrictHost(mainDir, mainWsId, {
  onTurn = null,
  presetSetImpl = null,
  presetCurrentImpl = null,
  missingPresetSet = false,
  missingLive = false,
  extraResource = null,
  overrideLiveWorkspaceId = null,
  overrideLiveCwd = null,
  promptResultOverride = null,
  seedPriorTurn = false,
  delayedFinishMs = 0,
  eventApi = 'readEvents',
  readEventsOverride = null,
} = {}) {
  const workspaces = new Map()
  const envs = new Map()
  const liveSessions = new Map()
  const eventLogs = new Map()
  const calls = { create: [], attach: [], presetSet: [], prompt: [], events: [], readEvents: [] }

  function registerWorkspace(id, dir, title, resources = [{ kind: 'dir', path: dir }]) {
    const envId = `env-${id}`
    envs.set(envId, { id: envId, mainDir: dir, resources })
    const ws = {
      id,
      title,
      path: dir,
      defaultEnvironmentId: envId,
      sessionIds: [],
      async attachSession(sid) {
        calls.attach.push({ workspaceId: id, sessionId: sid })
        if (!ws.sessionIds.includes(sid)) ws.sessionIds.push(sid)
      },
    }
    workspaces.set(id, ws)
    return ws
  }

  registerWorkspace(mainWsId, mainDir, 'Main Checkout', extraResource ? [{ kind: 'dir', path: mainDir }, extraResource] : undefined).sessionIds.push('owner-' + path.basename(mainDir))

  const workspaceRegistry = {
    list: () => [...workspaces.values()],
    get: id => workspaces.get(id),
    async create(dir, title) {
      const id = `ws-iso-${workspaces.size}`
      const realDir = fs.realpathSync(dir)
      const resources = extraResource ? [{ kind: 'dir', path: realDir }, extraResource] : [{ kind: 'dir', path: realDir }]
      return registerWorkspace(id, realDir, title, resources)
    },
    environments: {
      mainDirectory: envId => envs.get(envId)?.mainDir,
      get: envId => envs.get(envId),
    },
  }

  let seqSession = 0
  const sessionController = {
    async create(args) {
      // Strict native contract: only workspaceId is honored (no cwd shortcut).
      assert.equal(typeof args?.workspaceId, 'string')
      assert.equal('cwd' in args, false, 'sessionController.create must not rely on cwd parameter')
      calls.create.push(structuredClone(args))
      const sessionId = `sess-${++seqSession}`
      const ws = workspaces.get(args.workspaceId)
      assert.ok(ws, `unknown workspaceId: ${args.workspaceId}`)
      const live = {
        id: sessionId,
        workspaceId: overrideLiveWorkspaceId ?? args.workspaceId,
        defaultEnvironmentId: ws.defaultEnvironmentId,
        header: { cwd: ws.path },
        cwd: overrideLiveCwd ?? ws.path,
        permissionPreset: null,
      }
      if (!missingLive) liveSessions.set(sessionId, live)
      const initialLog = []
      if (seedPriorTurn) {
        initialLog.push(
          { seq: 1, type: 'turn/start', time: Date.now() - 5000, data: { turn: 0 } },
          { seq: 2, type: 'user/message', time: Date.now() - 4900, data: { role: 'user', source: { kind: 'user', rpcId: 'other-req' }, content: [{ type: 'text', text: 'old' }] } },
          { seq: 3, type: 'assistant/message', time: Date.now() - 4800, data: { message: { role: 'assistant', content: [{ type: 'text', text: `${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded","summary":"STALE_OTHER_TURN"}` }] } } },
          { seq: 4, type: 'turn/end', time: Date.now() - 4700, data: { turn: 0, reason: 'completed' } },
        )
      }
      eventLogs.set(sessionId, initialLog)
      return { sessionId }
    },
    async prompt(req) {
      // Strict native prompt contract: { requestId, sessionId, mode: 'queue', content }
      assert.equal(req.mode, 'queue', 'prompt must use mode: queue')
      assert.equal(typeof req.requestId, 'string')
      assert.equal(typeof req.sessionId, 'string')
      assert.ok(Array.isArray(req.content), 'prompt must pass top-level content array')
      assert.equal('message' in req, false, 'prompt must not pass legacy message wrapper')
      calls.prompt.push(structuredClone(req))
      if (promptResultOverride) return promptResultOverride
      const log = eventLogs.get(req.sessionId)
      const nextSeq = () => (log.at(-1)?.seq ?? 0) + 1
      const turnNum = log.filter(e => e.type === 'turn/start').length
      log.push(
        { seq: nextSeq(), type: 'turn/start', time: Date.now(), data: { turn: turnNum } },
        { seq: nextSeq(), type: 'user/message', time: Date.now(), data: { role: 'user', source: { kind: 'user', rpcId: req.requestId }, content: req.content } },
      )
      const live = liveSessions.get(req.sessionId)
      const finish = async () => {
        const turnResult = onTurn ? await onTurn({ req, cwd: live?.cwd, mainDir, sessionId: req.sessionId }) : { endKind: 'completed', text: `${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded","summary":"ok","evidence":["done"]}` }
        if (turnResult === 'hang') return
        if (turnResult.text) {
          log.push({ seq: nextSeq(), type: 'assistant/message', time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'text', text: turnResult.text }] } } })
        }
        const reason = turnResult.endError
          ? { kind: turnResult.endKind ?? 'error', error: turnResult.endError }
          : { kind: turnResult.endKind ?? 'completed' }
        log.push({ seq: nextSeq(), type: 'turn/end', time: Date.now(), data: { turn: turnNum, reason } })
      }
      if (delayedFinishMs > 0) setTimeout(() => { finish().catch(() => {}) }, delayedFinishMs)
      else await finish()
      return { accepted: true }
    },
    ...(eventApi === 'readEvents' ? {
      async readEvents(request) {
        // Strict native readEvents({ sessionId }) -> { events: [...] }
        assert.deepEqual(Object.keys(request ?? {}), ['sessionId'], 'readEvents must receive { sessionId }')
        assert.equal(typeof request.sessionId, 'string')
        calls.readEvents.push(structuredClone(request))
        if (readEventsOverride) return readEventsOverride(request)
        return { events: structuredClone(eventLogs.get(request.sessionId) ?? []) }
      },
    } : {
      async events(request) {
        // Strict native events API: { address: { kind: 'session', sessionId }, maxMessages, beforeSeq? }
        assert.equal(request?.address?.kind, 'session')
        assert.equal(typeof request?.address?.sessionId, 'string')
        calls.events.push(structuredClone(request))
        const log = eventLogs.get(request.address.sessionId) ?? []
        const filtered = request.beforeSeq === undefined ? log : log.filter(e => e.seq < request.beforeSeq)
        const slice = filtered.slice(-Math.min(request.maxMessages ?? 500, 500))
        return {
          records: slice.map(event => ({ type: 'event', event })),
          hasMore: slice.length < filtered.length,
        }
      },
    }),
  }

  const permissionPresets = missingPresetSet ? {} : {
    async set(live, preset) {
      calls.presetSet.push({ sessionId: live.id, preset })
      if (presetSetImpl) return presetSetImpl(live, preset)
      live.permissionPreset = preset
      return true
    },
    current(live) {
      if (presetCurrentImpl) return presetCurrentImpl(live)
      return live.permissionPreset
    },
  }

  return {
    ctx: {
      sessionController, workspaceRegistry, sessions: { get: id => liveSessions.get(id) }, permissionPresets,
      agents: { get: id => ({ session: liveSessions.get(id) }) },
      workingDirectory: { get: live => live.cwd, async set(agent, cwd) { agent.session.cwd = cwd } },
    },
    calls,
    workspaces,
    liveSessions,
  }
}

test('strict native delegate-maintenance: shares the repo workspace, isolates cwd, enforces preset, queues prompt, waits for correlated turn, verifies committed & untracked files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-del-host-ok-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mainDir = await makeRepo(root, 'svc')
  const { store } = makeStore(mainDir, 'svc', 'ws-main')
  let observedCwd = null
  const host = makeStrictHost(mainDir, 'ws-main', {
    seedPriorTurn: true,
    delayedFinishMs: 90,
    onTurn: async ({ cwd }) => {
      observedCwd = cwd
      fs.writeFileSync(path.join(cwd, 'config/app.json'), '{"v":2}\n')
      await git(cwd, 'add', 'config/app.json')
      await git(cwd, 'commit', '-m', 'chore: bump config')
      fs.writeFileSync(path.join(cwd, 'config/extra.tmp'), 'note\n')
      return { endKind: 'completed', text: `${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded","summary":"updated config","evidence":["config/app.json"]}` }
    },
  })
  const svc = createOwnerAsyncService({ ctx: host.ctx, store, stateDir: path.join(root, 'state'), notifyDebounceMs: 10 })
  t.after(() => svc.dispose())

  const owner = makeUserAgent('owner-svc', '请维护 acme-org/svc 的非业务配置')
  const receipt = await svc.submit({
    spaceId: 'sp-svc', operation: 'delegate-maintenance', repository: 'acme-org/svc',
    authorization: { source: 'user-turn' },
    params: { goal: '更新配置', requiresWrite: true, allowedPaths: ['config/'] },
  }, { agent: owner })
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.items[0].status, 'queued') // Submit returned immediately without blocking!

  const done = await waitFor(() => {
    const it = svc.status({ spaceId: 'sp-svc', batchId: receipt.batchId }, { agent: owner }).items[0]
    return it.status === 'succeeded' ? it : null
  })
  assert.notEqual(observedCwd, mainDir)
  assert.ok(observedCwd.startsWith(path.join(mainDir, '.worktree') + path.sep))
  assert.equal(host.calls.create[0].workspaceId, 'ws-main')
  assert.equal(host.workspaces.size, 1)
  assert.equal(host.calls.attach.length, 1)
  assert.equal(host.calls.presetSet[0].preset, 'workspace-write')
  assert.equal(host.calls.prompt[0].mode, 'queue')
  assert.ok(host.calls.readEvents.length >= 2, 'must wait/poll readEvents({ sessionId }) until correlated turn ends')
  assert.equal(done.verification.summary, 'updated config')
  assert.deepEqual(done.verification.committedFiles, ['config/app.json'])
  assert.deepEqual(done.verification.untrackedFiles, ['config/extra.tmp'])
  assert.ok(done.verification.commit)
  assert.equal(fs.readFileSync(path.join(mainDir, 'config/app.json'), 'utf8'), '{"v":1}\n')
})

test('strict native delegate rejects missing/false/mismatched permissions and bad write roots before prompt', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-del-host-perm-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mainDir = await makeRepo(root, 'perm')
  const { store } = makeStore(mainDir, 'perm', 'ws-main')
  const owner = makeUserAgent('owner-perm', '请维护 acme-org/perm 的非业务配置')

  const cases = [
    ['missing-set', { missingPresetSet: true }, 'DELEGATE_PERMISSION_LOCK_REQUIRED'],
    ['set-returns-false', { presetSetImpl: async () => false }, 'DELEGATE_PERMISSION_LOCK_FAILED'],
    ['current-mismatch', { presetCurrentImpl: () => 'danger-full-access' }, 'DELEGATE_PERMISSION_LOCK_FAILED'],
    ['extra-write-root', { extraResource: { kind: 'dir', path: root } }, 'DELEGATE_WORKSPACE_MISMATCH'],
    ['wrong-live-workspace', { overrideLiveWorkspaceId: 'another-workspace' }, 'DELEGATE_WORKSPACE_MISMATCH'],
    ['wrong-live-cwd', { overrideLiveCwd: root }, 'DELEGATE_WORKSPACE_MISMATCH'],
    ['missing-live', { missingLive: true }, 'DELEGATE_PERMISSION_LOCK_REQUIRED'],
  ]
  for (const [label, opts, expectedCode] of cases) {
    const host = makeStrictHost(mainDir, 'ws-main', opts)
    const svc = createOwnerAsyncService({ ctx: host.ctx, store, stateDir: path.join(root, `st-${label}`) })
    t.after(() => svc.dispose())
    const r = await svc.submit({
      spaceId: 'sp-perm', operation: 'delegate-maintenance', repository: 'acme-org/perm',
      requestId: `req-${label}`, authorization: { source: 'user-turn' },
      params: { goal: '更新配置', requiresWrite: true, allowedPaths: ['config/'] },
    }, { agent: owner })
    const done = await waitFor(() => {
      const it = svc.status({ spaceId: 'sp-perm', batchId: r.batchId }, { agent: owner }).items[0]
      return it.status === 'blocked' ? it : null
    })
    assert.equal(done.errorCode, expectedCode, `${label} expected ${expectedCode}, got ${done.errorCode}`)
    assert.equal(host.calls.prompt.length, 0, `${label} must NOT send prompt`)
  }

  // Read-only investigation also fails closed when permissionPresets.set returns false
  const roHost = makeStrictHost(mainDir, 'ws-main', { presetSetImpl: async () => false })
  const roSvc = createOwnerAsyncService({ ctx: roHost.ctx, store, stateDir: path.join(root, 'st-ro') })
  t.after(() => roSvc.dispose())
  const rr = await roSvc.submit({ spaceId: 'sp-perm', operation: 'delegate-investigation', repository: 'acme-org/perm', params: { goal: '只读核查' } }, { agent: owner })
  const roDone = await waitFor(() => {
    const it = roSvc.status({ spaceId: 'sp-perm', batchId: rr.batchId }, { agent: owner }).items[0]
    return it.status === 'blocked' ? it : null
  })
  assert.equal(roDone.errorCode, 'DELEGATE_PERMISSION_LOCK_FAILED')
  assert.equal(roHost.calls.prompt.length, 0)
})

test('strict native delegate handles rejected prompt, unconfirmed prompt, failed turn (ignoring stale turn), and timeout', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-del-host-err-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mainDir = await makeRepo(root, 'err')
  const { store } = makeStore(mainDir, 'err', 'ws-main')
  const owner = makeUserAgent('owner-err', '请维护 acme-org/err 的非业务配置')

  const runCase = async (label, hostOpts, expectedStatus, expectedCode, extraParams = {}) => {
    const host = makeStrictHost(mainDir, 'ws-main', hostOpts)
    const svc = createOwnerAsyncService({ ctx: host.ctx, store, stateDir: path.join(root, `st-${label}`) })
    t.after(() => svc.dispose())
    const r = await svc.submit({ spaceId: 'sp-err', operation: 'delegate-investigation', repository: 'acme-org/err', params: { goal: label, ...extraParams } }, { agent: owner })
    return await waitFor(() => {
      const it = svc.status({ spaceId: 'sp-err', batchId: r.batchId }, { agent: owner }).items[0]
      return it.status === expectedStatus ? it : null
    }).then(it => { assert.equal(it.errorCode, expectedCode, label); return it })
  }

  await runCase('rejected', { promptResultOverride: { accepted: false, reason: 'busy' } }, 'failed', 'DELEGATE_PROMPT_REJECTED')
  await runCase('unconfirmed', { promptResultOverride: {} }, 'unknown', 'DELEGATE_PROMPT_UNCONFIRMED')
  await runCase('turn-error', { seedPriorTurn: true, onTurn: async () => ({ endKind: 'error', endError: { message: 'model crash' } }) }, 'failed', 'DELEGATE_TURN_FAILED')
  await runCase('missing-marker-ignores-stale', { seedPriorTurn: true, onTurn: async () => ({ endKind: 'completed', text: 'no structured marker' }) }, 'unknown', 'DELEGATE_RESULT_MISSING')
  await runCase('timeout', { onTurn: async () => 'hang' }, 'unknown', 'DELEGATE_TIMEOUT', { timeoutMs: 120 })
  await runCase('bad-read-events-shape', { readEventsOverride: async () => ({ wrong: [] }) }, 'unknown', 'DELEGATE_RECEIPT_UNREADABLE')
  await runCase('wrong-session-event', { readEventsOverride: async () => ({ events: [{ seq: 1, sessionId: 'other-sess', type: 'turn/start', time: Date.now(), data: { turn: 0 } }] }) }, 'unknown', 'DELEGATE_RECEIPT_UNREADABLE')
  // Cold-safe sessionController.events pagination fallback also works end-to-end
  const pagedHost = makeStrictHost(mainDir, 'ws-main', { eventApi: 'events', seedPriorTurn: true, delayedFinishMs: 50 })
  const pagedSvc = createOwnerAsyncService({ ctx: pagedHost.ctx, store, stateDir: path.join(root, 'st-paged') })
  t.after(() => pagedSvc.dispose())
  const pr = await pagedSvc.submit({ spaceId: 'sp-err', operation: 'delegate-investigation', repository: 'acme-org/err', params: { goal: 'paged' } }, { agent: owner })
  const pd = await waitFor(() => {
    const it = pagedSvc.status({ spaceId: 'sp-err', batchId: pr.batchId }, { agent: owner }).items[0]
    return it.status === 'succeeded' ? it : null
  })
  assert.equal(pd.verification.summary, 'ok')
  assert.ok(pagedHost.calls.events.length >= 2)
})

test('strict native delegate escalates out-of-scope committed/untracked/renamed files, branch switch, and main checkout change', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-del-host-scope-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  // 1. Committed out-of-scope + rename out of config/
  const dir1 = await makeRepo(root, 's1')
  const { store: store1 } = makeStore(dir1, 's1', 'ws-s1')
  const host1 = makeStrictHost(dir1, 'ws-s1', {
    onTurn: async ({ cwd }) => {
      fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
      await git(cwd, 'mv', 'config/app.json', 'src/app.json')
      await git(cwd, 'commit', '-m', 'oops move')
      return { endKind: 'completed', text: `${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded","summary":"moved"}` }
    },
  })
  const svc1 = createOwnerAsyncService({ ctx: host1.ctx, store: store1, stateDir: path.join(root, 'st-1') })
  t.after(() => svc1.dispose())
  const owner1 = makeUserAgent('owner-s1', '请维护 acme-org/s1 的非业务配置')
  const r1 = await svc1.submit({ spaceId: 'sp-s1', operation: 'delegate-maintenance', repository: 'acme-org/s1', authorization: { source: 'user-turn' }, params: { goal: '改配置', requiresWrite: true, allowedPaths: ['config/'] } }, { agent: owner1 })
  const d1 = await waitFor(() => { const it = svc1.status({ spaceId: 'sp-s1', batchId: r1.batchId }, { agent: owner1 }).items[0]; return it.status === 'escalated' ? it : null })
  assert.equal(d1.errorCode, 'SCOPE_EXPANSION_DETECTED')
  assert.ok(d1.escalation.outOfScope.includes('src/app.json'))
  assert.ok(d1.verification.committedFiles.includes('src/app.json'))

  // 2. Branch mutation inside isolated worktree
  const dir2 = await makeRepo(root, 's2')
  const { store: store2 } = makeStore(dir2, 's2', 'ws-s2')
  const host2 = makeStrictHost(dir2, 'ws-s2', {
    onTurn: async ({ cwd }) => {
      await git(cwd, 'checkout', '-b', 'sneaky-branch')
      return { endKind: 'completed', text: `${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded","summary":"done"}` }
    },
  })
  const svc2 = createOwnerAsyncService({ ctx: host2.ctx, store: store2, stateDir: path.join(root, 'st-2') })
  t.after(() => svc2.dispose())
  const owner2 = makeUserAgent('owner-s2', '请维护 acme-org/s2 的非业务配置')
  const r2 = await svc2.submit({ spaceId: 'sp-s2', operation: 'delegate-maintenance', repository: 'acme-org/s2', authorization: { source: 'user-turn' }, params: { goal: '改配置', requiresWrite: true, allowedPaths: ['config/'] } }, { agent: owner2 })
  const d2 = await waitFor(() => { const it = svc2.status({ spaceId: 'sp-s2', batchId: r2.batchId }, { agent: owner2 }).items[0]; return it.status === 'escalated' ? it : null })
  assert.equal(d2.errorCode, 'DELEGATE_BRANCH_MUTATED')

  // 3. Main checkout modified during run
  const dir3 = await makeRepo(root, 's3')
  const { store: store3 } = makeStore(dir3, 's3', 'ws-s3')
  const host3 = makeStrictHost(dir3, 'ws-s3', {
    onTurn: async ({ mainDir }) => {
      fs.writeFileSync(path.join(mainDir, 'README.md'), 'TAMPERED\n')
      return { endKind: 'completed', text: `${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded","summary":"done"}` }
    },
  })
  const svc3 = createOwnerAsyncService({ ctx: host3.ctx, store: store3, stateDir: path.join(root, 'st-3') })
  t.after(() => svc3.dispose())
  const owner3 = makeUserAgent('owner-s3', '请维护 acme-org/s3 的非业务配置')
  const r3 = await svc3.submit({ spaceId: 'sp-s3', operation: 'delegate-maintenance', repository: 'acme-org/s3', authorization: { source: 'user-turn' }, params: { goal: '改配置', requiresWrite: true, allowedPaths: ['config/'] } }, { agent: owner3 })
  const d3 = await waitFor(() => { const it = svc3.status({ spaceId: 'sp-s3', batchId: r3.batchId }, { agent: owner3 }).items[0]; return it.status === 'escalated' ? it : null })
  assert.equal(d3.errorCode, 'MAIN_CHECKOUT_CHANGED')
})
test('standard handoff cannot execute without a session or trust a success message alone', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owner-no-fallback-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { store } = makeStore(root, 'alpha', 'ws')
  const host = makeStrictHost(root, 'ws')
  for (const [ctx, code] of [[null, 'HOST_DELEGATE_UNAVAILABLE'], [host.ctx, 'OWNER_ACTION_MISSING']]) {
    let writes = 0
    const svc = createOwnerAsyncService({ ctx, store, stateDir: path.join(root, code), initWorktreeIgnore: async () => { writes++; return '已覆盖' } })
    t.after(() => svc.dispose())
    const input = { spaceId: 'sp-alpha', operation: 'worktree-ignore', repository: 'acme-org/alpha' }
    const batch = await svc.submit(input, { uiAuthorized: true })
    const item = await waitFor(() => { const x = svc.status({ spaceId: input.spaceId, batchId: batch.batchId }, { uiAuthorized: true }).items[0]; return x.finishedAt && x })
    assert.equal(writes, 0)
    assert.equal(item.errorCode, code)
    assert.equal(item.source, 'delegated-session')
    if (ctx) assert.equal(item.sessionId, host.calls.prompt[0].sessionId)
  }
})

test('maintenance binds the original turn, consumes authorization once and recovers from its native receipt', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owner-scoped-action-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { store } = makeStore(root, 'alpha', 'ws')
  const stateDir = path.join(root, 'state')
  const file = path.join(stateDir, 'owner-tasks.json')
  let calls = 0, snapshot, rejected = 0
  const host = makeStrictHost(root, 'ws', { onTurn: async ({ req, sessionId }) => {
    const taskId = req.content[0].text.match(/taskId=([^ ]+)/)[1]
    const run = (id, task = taskId) => svc.executeMaintenance({ taskId: task }, { agent: { session: { id } } })
    await assert.rejects(run('mgr-1'), { code: 'OWNER_ACTION_FORBIDDEN' })
    await assert.rejects(run(sessionId, 'other'), { code: 'OWNER_ACTION_FORBIDDEN' })
    const results = await Promise.allSettled([run(sessionId), run(sessionId)])
    rejected = results.filter(x => x.reason?.code === 'OWNER_ACTION_USED').length
    snapshot = fs.readFileSync(file)
    return { text: OWNER_TASK_RESULT_PREFIX + '{"status":"succeeded"}' }
  } })
  const options = { store, stateDir, ctx: host.ctx, initWorktreeIgnore: async () => { calls++; return '已覆盖' } }
  const svc = createOwnerAsyncService(options)
  t.after(() => svc.dispose())
  const input = { spaceId: 'sp-alpha', operation: 'worktree-ignore', repository: 'acme-org/alpha' }
  const batch = await svc.submit(input, { uiAuthorized: true })
  const view = service => service.status({ spaceId: input.spaceId, batchId: batch.batchId }, { uiAuthorized: true }).items[0]
  await waitFor(() => view(svc).finishedAt)
  assert.equal(view(svc).status, 'already-satisfied')
  assert.equal(rejected, 1)
  assert.equal(calls, 1)
  svc.dispose()
  fs.writeFileSync(file, snapshot)
  const restored = createOwnerAsyncService(options)
  t.after(() => restored.dispose())
  await restored.reconcileOnRestart({ notify: false })
  assert.equal(view(restored).status, 'already-satisfied')
  assert.equal(view(restored).sessionId, host.calls.prompt[0].sessionId)
  assert.equal(host.calls.create.length, 1)
  assert.equal(calls, 1)
})
