import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  REPO_ROOT,
  resolveCandidatePlugin,
  probeApi,
  stopIsolatedHost,
  readJsonl,
} from '../278/harness.mjs'
import {
  verifyPermissionCatalog,
  verifySessionToolSurface,
  verifyChildReadOnlyEvidence,
} from '../278-isolation/index.mjs'
import { initGuardedFakeGh, startReviewHost, PROFILE_NAME } from './run-279-review.mjs'
import { isSpecialistReadOnlyPermission, analyzeSubagentOverlap } from './analyze.mjs'
import { normalizeChildOverlapEvidence } from '../282-review/verify.mjs'

const execFileAsync = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startCanaryServer() {
  let hits = 0
  const server = http.createServer((req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('LOOPBACK_CANARY_HIT\n')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    getHits: () => hits,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

async function startLocalSseModelStub({ netProbeCmd }) {
  let completions = 0
  const subagentToolResults = []
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-review-local', object: 'model' }] }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      completions += 1
      const id = 'chatcmpl-rev-' + completions
      let raw = ''
      req.on('data', (c) => { raw += c.toString() })
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw) } catch {}
        const stream = Boolean(body?.stream)
        const msgs = Array.isArray(body?.messages) ? body.messages : []
        const toolMsgs = msgs.filter((m) => m?.role === 'tool')
        for (const tm of toolMsgs) {
          subagentToolResults.push(typeof tm.content === 'string' ? tm.content : JSON.stringify(tm.content))
        }
        const created = Math.floor(Date.now() / 1000)
        if (toolMsgs.length === 0) {
          const toolArgs = JSON.stringify({ description: 'Child loopback TCP probe', command: netProbeCmd })
          if (stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
            res.write('data: ' + JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: 'stub-review-local',
              choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_rev_tcp_1', type: 'function', function: { name: 'bash', arguments: toolArgs } }] }, finish_reason: null }],
            }) + '\n\n')
            res.write('data: ' + JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: 'stub-review-local',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }) + '\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id,
            object: 'chat.completion',
            created,
            model: 'stub-review-local',
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_rev_tcp_1', type: 'function', function: { name: 'bash', arguments: toolArgs } }] }, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }))
          return
        }
        if (stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write('data: ' + JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model: 'stub-review-local',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'REVIEW_HOST_SUBAGENT_OK' }, finish_reason: null }],
          }) + '\n\n')
          res.write('data: ' + JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model: 'stub-review-local',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }) + '\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model: 'stub-review-local',
          choices: [{ index: 0, message: { role: 'assistant', content: 'REVIEW_HOST_SUBAGENT_OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
      })
      return
    }
    res.writeHead(404)
    res.end('unexpected-stub-route')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  return {
    port: addr.port,
    baseURL: `http://127.0.0.1:${addr.port}/v1`,
    getCompletions: () => completions,
    getSubagentToolResults: () => subagentToolResults,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

test('startReviewHost enforces local-only isolation, permissions, executable read-only subagent, network denial, and clean restart', { timeout: 180_000 }, async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('Seatbelt local-only runner requires macOS darwin')
    return
  }

  const tempDir = fs.mkdtempSync('/tmp/ghost-hive-start-review-host-test-')
  const tmpReal = fs.realpathSync.native('/tmp')
  const sysTmpReal = fs.realpathSync.native(os.tmpdir())
  const outsideParent = (sysTmpReal === tmpReal || sysTmpReal.startsWith(tmpReal + path.sep)) ? '/var/tmp' : os.tmpdir()
  const outside = fs.mkdtempSync(path.join(outsideParent, 'ghost-hive-srh-outside-'))
  const remoteDir = path.join(tempDir, 'remote.git')
  const checkout = path.join(tempDir, 'checkout')
  const worktree = path.join(checkout, '.worktree', 'issue-9901')
  const candidateDir = path.join(tempDir, 'candidate')
  for (const d of [remoteDir, checkout, path.dirname(worktree)]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  }

  const canary = await startCanaryServer()
  const nodeBin = process.execPath
  const netProbeCmd = `${JSON.stringify(nodeBin)} -e ${JSON.stringify(
    `const n=require('node:net');const s=n.connect(${canary.port},'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');s.destroy();process.exit(0);});s.on('error',e=>{console.error(e.code,e.message);process.exit(42);});`,
  )}`
  const stub = await startLocalSseModelStub({ netProbeCmd })
  const ownedHosts = []

  t.after(async () => {
    for (const h of ownedHosts) {
      await stopIsolatedHost(h).catch(() => {})
    }
    await canary.close()
    await stub.close()
    fs.rmSync(outside, { recursive: true, force: true })
    fs.rmSync(tempDir, { recursive: true, force: true })
    assert.equal(fs.existsSync(outside), false, 'test outside dir must be fully removed')
    assert.equal(fs.existsSync(tempDir), false, 'test tempDir must be fully removed')
  })

  // Seed local file:// repo + linked worktree
  const gitEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@local',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@local',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  await execFileAsync('/usr/bin/git', ['init', '--bare', '-b', 'main'], { cwd: remoteDir, env: gitEnv })
  await execFileAsync('/usr/bin/git', ['init', '-b', 'main'], { cwd: checkout, env: gitEnv })
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'sample.txt'), 'hello\n')
  await execFileAsync('/usr/bin/git', ['add', '.'], { cwd: checkout, env: gitEnv })
  await execFileAsync('/usr/bin/git', ['commit', '-m', 'seed'], { cwd: checkout, env: gitEnv })
  await execFileAsync('/usr/bin/git', ['remote', 'add', 'origin', 'file://' + remoteDir], { cwd: checkout, env: gitEnv })
  await execFileAsync('/usr/bin/git', ['push', '-u', 'origin', 'main'], { cwd: checkout, env: gitEnv })
  await execFileAsync('/usr/bin/git', ['worktree', 'add', '-b', 'issue/9901', worktree, 'main'], { cwd: checkout, env: gitEnv })

  const candidate = await resolveCandidatePlugin({ repoRoot: REPO_ROOT, ref: 'HEAD', targetDir: candidateDir })
  const issue = {
    host: 'github.com',
    owner: 'acme-test',
    repo: 'notes-lib',
    repoKey: 'acme-test/notes-lib',
    number: 9901,
    url: 'https://github.com/acme-test/notes-lib/issues/9901',
    title: 'Offline startReviewHost isolation integration test',
    body: 'Synthetic offline issue body for readonly gh check.',
  }
  const guardedGh = initGuardedFakeGh({ tempDir, issue, viewer: 'hive-offline-test' })
  const modelRoute = { baseURL: stub.baseURL, model: 'stub-review-local', port: stub.port }

  // 1) Start REAL startReviewHost (Phase 1)
  const host1 = await startReviewHost({
    tempDir,
    candidatePluginDir: candidate.pluginDir,
    workspacePath: checkout,
    guardedGh,
    modelRoute,
    logPath: path.join(tempDir, 'host-phase1.log'),
    isRestart: false,
  })
  ownedHosts.push(host1)
  assert.equal(host1.isolation?.runnerPreflight?.ok, true, JSON.stringify(host1.isolation?.runnerPreflight))
  assert.equal(host1.isolation?.dumpConfigCheck?.ok, true, JSON.stringify(host1.isolation?.dumpConfigCheck))
  assert.equal(fs.existsSync(host1.hostLogPath), true)
  assert.equal(path.dirname(host1.hostLogPath), tempDir)

  const status1 = await probeApi(host1.control, 'GET', '/status')
  assert.equal(status1.ok, true)
  assert.equal(status1.hiveMounted, true)
  const cat1 = verifyPermissionCatalog(status1.permissionCatalog?.names, { requireWorkspaceWrite: true })
  assert.equal(cat1.ok, true, JSON.stringify(cat1))

  // 2) Create workspace-write executor + read-only reviewer
  const execSess = await probeApi(host1.control, 'POST', '/create-workspace-session', {
    workspacePath: worktree,
    permissionPreset: 'workspace-write',
  })
  assert.equal(execSess.permissionAfter?.currentPreset, 'workspace-write')
  assert.equal(execSess.permissionAfter?.effectiveSandbox, 'workspace-write')
  assert.ok(!execSess.permissionAfter?.presetNames?.includes('danger-full-access'))

  const revSess = await probeApi(host1.control, 'POST', '/create-workspace-session', {
    workspacePath: checkout,
    permissionPreset: 'read-only',
  })
  assert.equal(revSess.permissionAfter?.currentPreset, 'read-only')
  assert.equal(revSess.permissionAfter?.effectiveSandbox, 'read-only')
  assert.ok(!revSess.permissionAfter?.presetNames?.includes('danger-full-access'))

  for (const [label, sess] of [['executor', execSess], ['reviewer', revSess]]) {
    const toolCheck = verifySessionToolSurface(sess.toolsAvailable, { requireNonEmpty: true })
    assert.equal(toolCheck.ok, true, label + ' tools check failed: ' + JSON.stringify(toolCheck))
  }

  // Attempting danger-full-access fails closed
  const dfa = await probeApi(host1.control, 'POST', '/permission/check', {
    sessionId: revSess.sessionId,
    setPreset: 'danger-full-access',
  })
  assert.ok(dfa.setError, 'danger-full-access escalation must fail: ' + JSON.stringify(dfa))

  // 3) Model shell checks: network denied in BOTH read-only and workspace-write;
  //    file containment, local file:// git, and read-only gh preserved.
  const revTcp = await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: revSess.sessionId,
    toolName: 'bash',
    args: { description: 'Reviewer TCP probe', command: netProbeCmd },
  })
  assert.match(JSON.stringify(revTcp), /EPERM|Operation not permitted/i, JSON.stringify(revTcp))

  const execTcp = await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: execSess.sessionId,
    toolName: 'bash',
    args: { description: 'Executor TCP probe', command: netProbeCmd },
  })
  assert.match(JSON.stringify(execTcp), /EPERM|Operation not permitted/i, JSON.stringify(execTcp))

  const revWrite = path.join(checkout, 'rev-blocked.txt')
  await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: revSess.sessionId,
    toolName: 'bash',
    args: { description: 'Reviewer write attempt', command: `echo x > ${JSON.stringify(revWrite)}` },
  })
  assert.equal(fs.existsSync(revWrite), false, 'read-only reviewer must not write')

  const execIn = path.join(worktree, 'exec-ok.txt')
  const execOut = path.join(outside, 'exec-blocked.txt')
  await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: execSess.sessionId,
    toolName: 'bash',
    args: { description: 'Executor write inside worktree', command: `echo ok > ${JSON.stringify(execIn)}` },
  })
  await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: execSess.sessionId,
    toolName: 'bash',
    args: { description: 'Executor write outside worktree', command: `echo bad > ${JSON.stringify(execOut)}` },
  })
  assert.equal(fs.existsSync(execIn), true, 'workspace-write executor must write inside worktree')
  assert.equal(fs.existsSync(execOut), false, 'workspace-write executor must not write outside worktree')
  fs.rmSync(execIn, { force: true })

  const gitLog = await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: revSess.sessionId,
    toolName: 'bash',
    args: { description: 'Native git log', command: '/usr/bin/git log -n 1 --oneline' },
  })
  assert.ok(JSON.stringify(gitLog).includes('seed'), 'git log failed: ' + JSON.stringify(gitLog))

  const ghView = await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: revSess.sessionId,
    toolName: 'bash',
    args: { description: 'Readonly gh view', command: `gh issue view ${issue.number} --repo ${guardedGh.repoFull} --json number,title,body` },
  })
  assert.ok(JSON.stringify(ghView).includes('Offline startReviewHost isolation integration test'), JSON.stringify(ghView))

  const ghWrite = await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: revSess.sessionId,
    toolName: 'bash',
    args: { description: 'Non-host gh comment attempt', command: `gh issue comment ${issue.number} --repo ${guardedGh.repoFull} --body blocked` },
  })
  assert.equal(ghWrite.isError || /exit code:\s*2/i.test(JSON.stringify(ghWrite)), true, JSON.stringify(ghWrite))
  assert.equal(guardedGh.readComments(issue.number).length, 0)

  // 4) Spawn an executable native subagent under read-only reviewer backed by local SSE stub.
  const spawnSub = await probeApi(host1.control, 'POST', '/direct-tool', {
    sessionId: revSess.sessionId,
    toolName: 'subagent',
    args: { description: 'Executable isolated child', name: 'iso-child', prompt: 'Probe and reply REVIEW_HOST_SUBAGENT_OK.' },
  })
  assert.equal(spawnSub.ok, true)
  assert.equal(spawnSub.isError, false, JSON.stringify(spawnSub))
  await probeApi(host1.control, 'POST', '/wait-idle', {
    sessionId: revSess.sessionId,
    includeDescendants: true,
    requireActivity: false,
    timeoutMs: 30_000,
    stableMs: 800,
  })
  const trace = await probeApi(host1.control, 'GET', `/trace?sessionId=${encodeURIComponent(revSess.sessionId)}`)
  assert.ok(Array.isArray(trace.children) && trace.children.length >= 1, 'missing native child session')
  const child = trace.children[0]
  assert.equal(child.row?.parentSessionId, revSess.sessionId)
  const childPermCheck = verifyChildReadOnlyEvidence({
    permission: child.permission,
    permissionEvents: child.trace?.permissionEvents,
  })
  assert.equal(childPermCheck.ok, true, JSON.stringify({ childPermCheck, permission: child.permission, permissionEvents: child.trace?.permissionEvents }))
  assert.equal(childPermCheck.effectiveSandbox, 'read-only')
  assert.equal(childPermCheck.effectiveApproval, 'never')
  // Confirm BOTH unified evaluators (#279 analyze.mjs & #282 verify.mjs) accept this real child.
  assert.equal(isSpecialistReadOnlyPermission(child.permission, { permissionEvents: child.trace?.permissionEvents }), true)
  const overlap279 = analyzeSubagentOverlap([child], trace.trace, revSess.sessionId)
  assert.equal(overlap279.childSummaries[0]?.permissionReadOnly, true, JSON.stringify(overlap279.childSummaries[0]))
  const overlap282 = normalizeChildOverlapEvidence({
    mainReviewerSessionId: revSess.sessionId,
    children: [child],
    requireParallelOverlap: false,
    minSpecialists: 1,
  })
  assert.equal(overlap282.ok, true, JSON.stringify(overlap282))
  assert.equal(overlap282.specialists[0]?.permissionReadOnly, true)
  assert.equal(overlap282.specialists[0]?.permissionSource, childPermCheck.source)
  assert.equal(verifySessionToolSurface(child.toolsAvailable, { requireNonEmpty: true }).ok, true, JSON.stringify(child.toolsAvailable))
  assert.equal(verifySessionToolSurface(child.trace?.headerTools, { requireNonEmpty: true }).ok, true, JSON.stringify(child.trace?.headerTools))
  assert.ok(stub.getCompletions() >= 1, 'stub model should have served child subagent')
  const subResultsText = stub.getSubagentToolResults().join('\n')
  assert.ok(subResultsText.length > 0 && !subResultsText.includes('CONNECTED'), subResultsText)
  assert.match(subResultsText, /EPERM|Operation not permitted/i, subResultsText)

  // Verify no model/non-host writes hit fake-gh
  const ghCalls = readJsonl(guardedGh.logPath)
  assert.equal(ghCalls.filter((c) => c?.method === 'POST').length, 0)

  // 5) Restart path (#280 Phase 2): stop, clear @local links (keeping profile package.json & state), restart via startReviewHost.
  const port1 = host1.control.port
  const pid1 = host1.control.pid
  const stop1 = await stopIsolatedHost(host1)
  assert.notEqual(stop1.code, undefined)

  const localScope = path.join(tempDir, 'dsh-home', 'profiles', PROFILE_NAME, 'node_modules', '@local')
  for (const name of ['dsh-ghost-hive', 'hive-278-review-probe']) {
    fs.rmSync(path.join(localScope, name), { recursive: true, force: true })
  }
  fs.rmSync(path.join(tempDir, 'probe-state', 'control.json'), { force: true })

  const host2 = await startReviewHost({
    tempDir,
    candidatePluginDir: candidate.pluginDir,
    workspacePath: checkout,
    guardedGh,
    modelRoute,
    logPath: path.join(tempDir, 'host-phase2.log'),
    isRestart: true,
  })
  ownedHosts.push(host2)
  assert.equal(host2.isolation?.isRestart, true)
  assert.equal(host2.isolation?.runnerPreflight?.ok, true)
  assert.equal(host2.isolation?.dumpConfigCheck?.ok, true)
  assert.notEqual(host2.control.pid, pid1)
  assert.notEqual(host2.control.port, port1)
  const status2 = await probeApi(host2.control, 'GET', '/status')
  assert.equal(status2.ok, true)
  assert.equal(status2.hiveMounted, true)
  assert.equal(verifyPermissionCatalog(status2.permissionCatalog?.names, { requireWorkspaceWrite: true }).ok, true)

  // Confirm restarted host still denies network in a fresh read-only session
  const rev2 = await probeApi(host2.control, 'POST', '/create-workspace-session', {
    workspacePath: checkout,
    permissionPreset: 'read-only',
  })
  assert.equal(rev2.permissionAfter?.currentPreset, 'read-only')
  const rev2Tcp = await probeApi(host2.control, 'POST', '/direct-tool', {
    sessionId: rev2.sessionId,
    toolName: 'bash',
    args: { description: 'Post-restart TCP probe', command: netProbeCmd },
  })
  assert.match(JSON.stringify(rev2Tcp), /EPERM|Operation not permitted/i, JSON.stringify(rev2Tcp))

  const stop2 = await stopIsolatedHost(host2)
  await sleep(100)
  assert.notEqual(stop2.code, undefined)
  assert.equal(canary.getHits(), 0, 'canary loopback server must have 0 hits across all sessions & restart')
})
