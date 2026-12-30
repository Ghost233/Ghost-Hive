import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})

const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')

const REF1 = { host: 'github.com', owner: 'acme', repo: 'example', number: 1, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#1', url: 'https://github.com/acme/example/issues/1' }
const REF2 = { host: 'github.com', owner: 'acme', repo: 'example', number: 2, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#2', url: 'https://github.com/acme/example/issues/2' }
const REF3 = { host: 'github.com', owner: 'acme', repo: 'example', number: 3, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#3', url: 'https://github.com/acme/example/issues/3' }

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  'const stateFile = process.env.HIVE_FAKE_GH_STATE',
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "if (args[0] === 'issue' && args[1] === 'view') process.exit(2)",
  "if (args[0] === 'issue' && args[1] === 'edit') { state.bodyEdits += 1; fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); process.exit(9) }",
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "if (args[0] === 'api' && args.includes('user')) {",
  "  process.stdout.write(state.viewer + '\\n'); process.exit(0)",
  '}',
  "if (args[0] === 'api' && args.includes('PATCH')) {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')",
  "  const m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/comments\\/(\\d+)$/.exec(endpoint)",
  "  if (!m) { state.bodyEdits += 1; save(); process.exit(9) }",
  '  const slug = m[1]',
  '  const commentId = Number(m[2])',
  "  const payload = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'))",
  '  let found = null',
  '  let foundIssue = null',
  '  for (const issue of Object.values(state.issues)) {',
  '    const hit = issue.comments.find(c => Number(c.id) === commentId)',
  '    if (hit) { found = hit; foundIssue = issue; break }',
  '  }',
  '  if (!found) process.exit(4)',
  "  const mode = Array.isArray(state.patchModes) ? state.patchModes.shift() : null",
  '  state.patches += 1',
  "  if (mode === 'fail-write') { save(); process.exit(1) }",
  "  found.body = mode === 'tamper-readback' ? payload.body + '\\n外部篡改' : payload.body",
  "  if (mode === 'concurrent-duplicate') {",
  '    const dupId = state.nextId++',
  "    foundIssue.comments.push({ id: dupId, author: 'bob', body: payload.body, url: foundIssue.url + '#issuecomment-' + dupId, createdAt: '2026-12-29T00:00:00Z' })",
  '  }',
  '  save()',
  "  if (mode === 'drop-receipt') { process.stdout.write('{}'); process.exit(0) }",
  "  process.stdout.write(JSON.stringify({ id: commentId, html_url: found.url, user: { login: found.author }, body: found.body }))",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')",
  "  const parts = endpoint.slice(6).split('/')",
  "  const slug = parts.slice(0, 2).join('/')",
  "  const tail = parts.slice(2).join('/')",
  '  const repo = state.repos[slug]',
  '  if (!repo) process.exit(4)',
  "  if (tail === '') { process.stdout.write(JSON.stringify(repo)); process.exit(0) }",
  "  const match = /^issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  '  if (!match) process.exit(2)',
  '  const number = Number(match[1])',
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  '  if (!issue) process.exit(4)',
  '  if (match[2]) {',
  "    const all = issue.comments.map(c => ({ id: c.id, url: 'https://api.github.com/repos/' + slug + '/issues/comments/' + c.id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }))",
  '    process.stdout.write(JSON.stringify([all]))',
  '    process.exit(0)',
  '  }',
  "  process.stdout.write(JSON.stringify({ number, url: 'https://api.github.com/repos/' + slug + '/issues/' + number, html_url: issue.url, state: 'open', title: issue.title, locked: issue.locked, body: issue.body, comments: issue.comments.length }))",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  '  const number = Number(args[2])',
  "  const slug = args[args.indexOf('--repo') + 1].replace(/^github\\.com\\//, '')",
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  "  const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')",
  "  const mode = Array.isArray(state.postModes) ? state.postModes.shift() : null",
  '  state.posts += 1',
  "  if (mode === 'fail-write') { save(); process.exit(1) }",
  '  const id = state.nextId++',
  "  const url = issue.url + '#issuecomment-' + id",
  "  const storedBody = mode === 'tamper-readback' ? body.replace('验证回读', '外部篡改回读') : (mode === 'corrupt-marker' ? body + '\\n外部篡改' : body)",
  "  issue.comments.push({ id, author: state.viewer, body: storedBody, url, createdAt: '2026-12-29T00:00:00Z' })",
  "  if (mode === 'concurrent-duplicate') {",
  '    const dupId = state.nextId++',
  "    issue.comments.push({ id: dupId, author: 'bob', body, url: issue.url + '#issuecomment-' + dupId, createdAt: '2026-12-29T00:00:01Z' })",
  '  }',
  '  save()',
  "  if (mode === 'drop-receipt') process.exit(0)",
  "  process.stdout.write(url + '\\n')",
  '  process.exit(0)',
  '}',
  'process.exit(2)',
].join('\n')

function boot(stateDir, config = {}, overrides = {}) {
  const captured = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workingDirectory: overrides.workingDirectory,
    workspaceRegistry: overrides.workspaceRegistry ?? {},
    sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: install => { const dispose = install(); if (typeof dispose === 'function') disposers.push(dispose) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir, pollEnabled: false, ...config })
  const lookup = name => captured.find(item => item.name === name)
  lookup.dispose = () => { while (disposers.length) { const d = disposers.pop(); try { d() } catch {} } }
  return lookup
}

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-issue-plan-plugin-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  for (const n of [1, 2, 3]) fs.mkdirSync(path.join(root, 'wt-' + n), { recursive: true })
  fs.writeFileSync(path.join(binDir, 'gh'), FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  const issueUrl = n => `https://github.com/acme/example/issues/${n}`
  const ghState = {
    viewer: 'alice', nextId: 1000, posts: 0, patches: 0, bodyEdits: 0,
    postModes: [], patchModes: [],
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: {
      [REF1.key]: { number: 1, url: issueUrl(1), title: '工单一', locked: false, body: '原始正文：不得改动。', comments: [{ id: 100, author: 'alice', body: '普通讨论备注。', url: issueUrl(1) + '#issuecomment-100', createdAt: '2026-12-29T00:00:00Z' }] },
      [REF2.key]: { number: 2, url: issueUrl(2), title: '工单二', locked: false, body: '工单二正文。', comments: [] },
      [REF3.key]: { number: 3, url: issueUrl(3), title: '工单三', locked: false, body: '工单三正文。', comments: [{ id: 300, author: 'bob', body: '### 执行计划\n- [ ] 先核对旧评论\n- [ ] 再补齐接口', url: issueUrl(3) + '#issuecomment-300', createdAt: '2026-12-29T00:00:00Z' }] },
    },
  }
  fs.writeFileSync(ghStatePath, JSON.stringify(ghState, null, 2))
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hive.createSpace({ name: '测试空间' })
  hive.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'example', path: wsDir },
    repoFacts: { gitRoot: wsDir, repoName: 'example', remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
  })
  hive.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  hive.setOwnerSession({ spaceId: space.id, sessionId: 'owner-1', workspaceId: 'ws-1' })
  const freshSpace = hive.getSpace(space.id)
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  for (const ref of [parseIssueReference('acme/example#1'), parseIssueReference('acme/example#2'), parseIssueReference('acme/example#3')]) {
    intakes.takeOver({ space: freshSpace, ref, issue: { url: issueUrl(ref.number), title: '工单 ' + ref.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }, sessionId: 'main-1', startRequested: true })
  }
  const workspaceRegistry = { get(id) { return id === 'ws-1' ? { id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1', 'owner-1'] } : undefined } }
  const executions = new Map([1, 2, 3].map(n => {
    const issueKey = 'github.com/acme/example#' + n
    return [issueKey, { id: 'exec-' + n, spaceId: space.id, repoKey: 'github.com/acme/example', number: n, issueKey, sessionId: 'exec-' + n, status: 'active', manualGate: null, deliveries: [], worktreePath: path.join(root, 'wt-' + n), seats: [{ id: 'seat-' + n, status: 'held' }] }]
  }))
  const executionStore = {
    executions,
    list() { return [...executions.values()].map(r => structuredClone(r)) },
    getById(id) { return structuredClone([...executions.values()].find(r => r.id === id)) },
    getByIssue(repoKey, n) { const found = executions.get(repoKey + '#' + n); return found ? structuredClone(found) : undefined },
    getBySession(sid) { for (const r of executions.values()) if (r.sessionId === sid) return structuredClone(r); return undefined },
  }
  const workingDirectory = { get(session) { const row = executionStore.getBySession(session.id); return row?.worktreePath ?? null } }
  const review = {
    id: 'review-1', spaceId: space.id, issueKey: REF1.key, repoKey: 'github.com/acme/example', number: 1,
    executionId: 'exec-1', executorSessionId: 'exec-1', worktreePath: path.join(root, 'wt-1'), branch: 'issue/1', baseCommit: 'a'.repeat(40),
    requirements: { source: 'acme/example#1', title: '工单一', body: '需求正文' },
    reviewer: { sessionId: 'reviewer-1', agentId: null, model: null }, status: 'passed',
    currentCandidate: { commit: 'b'.repeat(40), round: 1, submittedAt: '2026-12-29T00:00:00Z' },
    rounds: [{ round: 1, candidateCommit: 'b'.repeat(40), changedFiles: [], reviewedAt: '2026-12-29T00:01:00Z', reviewerSessionId: 'reviewer-1', axes: Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(k => [k, { checked: true, evidence: '已核对' }])), findings: [], tests: [{ command: 'node --test', exitCode: 0, summary: '通过', native: { sessionId: 'exec-1', seq: 1, head: 'b'.repeat(40), cwd: path.join(root, 'wt-1') } }], skills: [], verdict: 'pass', fixAttempts: [], fixRequest: null }],
    mergeAuthorized: false, createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:01:00Z',
  }
  fs.writeFileSync(path.join(stateDir, 'reviews.json'), JSON.stringify({ version: 1, reviews: [review] }, null, 2) + '\n')
  return { root, stateDir, wsDir, binDir, ghStatePath, workspaceRegistry, executionStore, workingDirectory, hive, spaceId: space.id }
}

const readGh = fx => JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
const writeGh = (fx, state) => fs.writeFileSync(fx.ghStatePath, JSON.stringify(state, null, 2))

async function withEnv(fx, run) {
  const saved = {
    PATH: process.env.PATH,
    HIVE_FAKE_GH_STATE: process.env.HIVE_FAKE_GH_STATE,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  process.env.PATH = fx.binDir + path.delimiter + saved.PATH
  process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  try { return await run() } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
}

test('真实 apply 公开工具经 fake gh 读取、创建、幂等复用、按摘要更新计划评论且不改正文', async () => {
  const fx = setupFixture()
  await withEnv(fx, async () => {
    const tool = boot(fx.stateDir, { capacityExecutionStore: fx.executionStore }, { workspaceRegistry: fx.workspaceRegistry, workingDirectory: fx.workingDirectory })
    try {
      const readTool = tool('hive_read_issue_plan')
      const syncTool = tool('hive_sync_issue_plan')
      assert.ok(readTool, 'hive_read_issue_plan must be registered by apply()')
      assert.ok(syncTool, 'hive_sync_issue_plan must be registered by apply()')

      const executor = { session: { id: 'exec-1', header: { cwd: path.join(fx.root, 'wt-1') } } }
      const reviewer = { session: { id: 'reviewer-1', header: { cwd: fx.root } } }

      // Initial read: normal human note is NOT mistaken for an unmarked plan
      const initial = await readTool.execute({ reference: 'acme/example#1' }, { agent: executor })
      assert.equal(initial.status, 'none')
      assert.equal(readGh(fx).posts, 0)
      assert.equal(readGh(fx).patches, 0)

      // Create via executor
      const planV1 = {
        goal: '通过公开工具维护唯一计划',
        steps: [
          { id: 'S1', title: '核对授权路径', status: 'completed' },
          { id: 'S2', title: '补齐工具入口', status: 'in_progress', dependsOn: ['S1'] },
        ],
      }
      const created = await syncTool.execute({ reference: 'acme/example#1', action: 'create', plan: planV1 }, { agent: executor })
      assert.equal(created.status, 'created')
      assert.equal(created.wrote, true)
      assert.equal(created.verified, true)
      assert.equal(readGh(fx).posts, 1)
      assert.equal(readGh(fx).patches, 0)
      assert.equal(readGh(fx).bodyEdits, 0)
      assert.equal(readGh(fx).issues[REF1.key].body, '原始正文：不得改动。')

      // Reviewer can read, cannot overwrite plan
      const revRead = await readTool.execute({ reference: 'acme/example#1' }, { agent: reviewer })
      assert.equal(revRead.status, 'unique')
      assert.equal(revRead.comment.digest, created.comment.digest)
      await assert.rejects(
        syncTool.execute({ reference: 'acme/example#1', action: 'update', expectedCommentDigest: created.comment.digest, plan: planV1 }, { agent: reviewer }),
        err => err.code === 'WORK_RECORD_ROLE_DUTY'
      )

      // Idempotent same content -> NO PATCH
      const same = await syncTool.execute({ reference: 'acme/example#1', action: 'update', expectedCommentDigest: created.comment.digest, plan: planV1 }, { agent: executor })
      assert.equal(same.status, 'unchanged')
      assert.equal(same.wrote, false)
      assert.equal(same.verified, true)
      assert.equal(readGh(fx).patches, 0)

      // Update with content change MUST provide expectedCommentDigest
      const planV2 = {
        goal: '通过公开工具维护唯一计划',
        steps: [
          { id: 'S1', title: '核对授权路径', status: 'completed' },
          { id: 'S2', title: '补齐工具入口', status: 'completed', dependsOn: ['S1'] },
        ],
      }
      const missingDigest = await syncTool.execute({ reference: 'acme/example#1', action: 'update', plan: planV2 }, { agent: executor })
      assert.equal(missingDigest.status, 'conflict')
      assert.equal(missingDigest.wrote, false)
      assert.equal(readGh(fx).patches, 0)

      // Action=create when different plan already exists -> conflict, 0 writes
      const createAgain = await syncTool.execute({ reference: 'acme/example#1', action: 'create', plan: planV2 }, { agent: executor })
      assert.equal(createAgain.status, 'conflict')
      assert.equal(createAgain.wrote, false)
      assert.equal(readGh(fx).posts, 1)

      // Stale digest -> conflict, 0 writes
      const stale = await syncTool.execute({ reference: 'acme/example#1', action: 'update', expectedCommentDigest: '0'.repeat(64), plan: planV2 }, { agent: executor })
      assert.equal(stale.status, 'conflict')
      assert.equal(stale.wrote, false)
      assert.equal(readGh(fx).patches, 0)

      // Valid update with expectedCommentDigest + redacted adjustment record
      const updated = await syncTool.execute({
        reference: 'acme/example#1',
        action: 'update',
        expectedCommentDigest: created.comment.digest,
        plan: planV2,
        record: {
          category: 'plan_adjustment',
          title: '完成入口注册',
          reason: '返修要求补齐真实公开入口',
          summary: '已接入工具，不含 token=ghp_123456789012345678901234567890',
        },
      }, { agent: executor })
      assert.equal(updated.status, 'updated')
      assert.equal(updated.wrote, true)
      assert.equal(updated.verified, true)
      assert.equal(updated.comment.url, created.comment.url)
      assert.equal(updated.record.status, 'created')
      assert.equal(updated.record.verified, true)
      assert.equal(readGh(fx).posts, 2)
      assert.equal(readGh(fx).patches, 1)
      assert.equal(readGh(fx).bodyEdits, 0)
      const recordComment = readGh(fx).issues[REF1.key].comments.at(-1)
      assert.doesNotMatch(recordComment.body, /ghp_1234567890/)
    } finally { tool.dispose() }
  })
})

test('真实 apply 工具拒绝越权/子代理/错误目录/宿主禁止/无标记人工计划，且模型不能注入策略', async () => {
  const fx = setupFixture()
  await withEnv(fx, async () => {
    const tool = boot(fx.stateDir, {
      workRecordPolicy: { prohibitions: [{ scope: 'issue', target: 'acme/example#2', action: 'work-comment', reason: '明确禁止工单二' }] },
      capacityExecutionStore: fx.executionStore,
    }, { workspaceRegistry: fx.workspaceRegistry, workingDirectory: fx.workingDirectory })
    try {
      const readTool = tool('hive_read_issue_plan')
      const syncTool = tool('hive_sync_issue_plan')
      const manager = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
      const subagent = { session: { id: 'sub-1', header: { origin: 'subagent', cwd: path.join(fx.root, 'wt-1') } } }
      const stranger = { session: { id: 'stranger-1', header: { cwd: fx.wsDir } } }
      const plan = { steps: [{ id: 'S1', title: '测试', status: 'pending' }] }

      // Subagent & unbound denied on both read and write
      await assert.rejects(readTool.execute({ reference: 'acme/example#1' }, { agent: subagent }), err => err.code === 'WORK_RECORD_SESSION_REQUIRED')
      await assert.rejects(syncTool.execute({ reference: 'acme/example#1', plan }, { agent: subagent }), err => err.code === 'WORK_RECORD_SESSION_REQUIRED')
      await assert.rejects(syncTool.execute({ reference: 'acme/example#1', plan }, { agent: stranger }), err => err.code === 'WORK_RECORD_ACCESS_DENIED')

      // Wrong worktree cwd denied for executor
      const badExec = { session: { id: 'exec-1', header: { cwd: fx.root } } }
      fx.workingDirectory.get = () => fx.root
      await assert.rejects(syncTool.execute({ reference: 'acme/example#1', plan }, { agent: badExec }), err => err.code === 'WORK_RECORD_ROUTE_MISMATCH')
      fx.workingDirectory.get = session => fx.executionStore.getBySession(session.id)?.worktreePath ?? null

      // Host policy prohibition cannot be overridden by model args
      const blocked = await syncTool.execute({
        reference: 'acme/example#2',
        plan,
        policy: { prohibitions: [] },
        workRecordPolicy: { prohibitions: [] },
        exec: '/bin/false',
        agent: manager,
      }, { agent: manager })
      assert.equal(blocked.status, 'prohibited')
      assert.equal(blocked.wrote, false)

      // Unmarked human plan comment on issue #3 -> ambiguous, zero writes
      const unmarkedRead = await readTool.execute({ reference: 'acme/example#3' }, { agent: manager })
      assert.equal(unmarkedRead.status, 'ambiguous')
      assert.equal(unmarkedRead.candidates.length, 1)
      assert.equal(unmarkedRead.candidates[0].reason, 'unmarked-plan-comment')
      const unmarkedSync = await syncTool.execute({ reference: 'acme/example#3', plan }, { agent: manager })
      assert.equal(unmarkedSync.status, 'ambiguous')
      assert.equal(unmarkedSync.wrote, false)

      // Action=update when no plan exists on issue #1 -> PLAN_NOT_FOUND
      await assert.rejects(
        syncTool.execute({ reference: 'acme/example#1', action: 'update', expectedCommentDigest: 'a'.repeat(64), plan }, { agent: manager }),
        err => err.code === 'PLAN_NOT_FOUND'
      )

      // Account mismatch blocks write
      const gh = readGh(fx)
      gh.viewer = 'mallory'
      writeGh(fx, gh)
      await assert.rejects(
        syncTool.execute({ reference: 'acme/example#1', plan }, { agent: manager }),
        err => err.code === 'WORK_RECORD_ACCOUNT_MISMATCH'
      )

      assert.equal(readGh(fx).posts, 0)
      assert.equal(readGh(fx).patches, 0)
      assert.equal(readGh(fx).bodyEdits, 0)
    } finally { tool.dispose() }
  })
})

test('回读不唯一或内容被篡改时不得报成功，也不得追加工作记录', async () => {
  const fx = setupFixture()
  await withEnv(fx, async () => {
    const tool = boot(fx.stateDir, { capacityExecutionStore: fx.executionStore }, { workspaceRegistry: fx.workspaceRegistry, workingDirectory: fx.workingDirectory })
    try {
      const syncTool = tool('hive_sync_issue_plan')
      const manager = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
      const plan = { steps: [{ id: 'S1', title: '验证回读', status: 'in_progress' }] }
      const record = { category: 'outcome', title: '记录不应写入', summary: '若计划未确认成功则不追加。' }

      // Concurrent duplicate appears on readback after POST
      const gh = readGh(fx)
      gh.postModes = ['concurrent-duplicate']
      writeGh(fx, gh)
      const dup = await syncTool.execute({ reference: 'acme/example#1', plan, record }, { agent: manager })
      assert.equal(dup.status, 'ambiguous')
      assert.equal(dup.verified, false)
      assert.equal(dup.record, null)
      assert.equal(readGh(fx).posts, 1) // no extra record comment posted

      // Tampered body (marker intact, content altered) on readback after POST -> unverified
      const gh2 = readGh(fx)
      gh2.postModes = ['tamper-readback']
      writeGh(fx, gh2)
      const tampered = await syncTool.execute({ reference: 'acme/example#2', plan, record }, { agent: manager })
      assert.equal(tampered.status, 'unverified')
      assert.equal(tampered.verified, false)
      assert.equal(tampered.record, null)
      assert.equal(readGh(fx).posts, 2)

      // Corrupted marker on readback after POST -> ambiguous, no record appended
      const gh3 = readGh(fx)
      gh3.issues[REF3.key].comments = []
      gh3.postModes = ['corrupt-marker']
      writeGh(fx, gh3)
      const corrupted = await syncTool.execute({ reference: 'acme/example#3', plan, record }, { agent: manager })
      assert.equal(corrupted.status, 'ambiguous')
      assert.equal(corrupted.verified, false)
      assert.equal(corrupted.record, null)
      assert.equal(readGh(fx).posts, 3)
    } finally { tool.dispose() }
  })
})
