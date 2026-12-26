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
import { inputFor, REF, REF2 } from './helpers.mjs'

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
const { getHiveService } = await import('../../plugin/dsh-ghost-hive/lib/service.js')
const REF3 = { host: 'github.com', owner: 'acme', repo: 'example', number: 3, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#3', url: 'https://github.com/acme/example/issues/3' }

function boot(stateDir, config = {}, overrides = {}) {
  const captured = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workingDirectory: overrides.workingDirectory,
    workspaceRegistry: overrides.workspaceRegistry ?? {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: install => { const dispose = install(); if (typeof dispose === 'function') disposers.push(dispose) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  // Count only work-record requests. Scheduled issue polling shares the same fake gh binary.
  apply(ctx, { stateDir, pollEnabled: false, ...config })
  const lookup = name => captured.find(item => item.name === name)
  lookup.dispose = () => { while (disposers.length) { const dispose = disposers.pop(); try { dispose() } catch { /* fixture teardown */ } } }
  lookup.inbox = () => getHiveService().inbox()
  return lookup
}

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  "const stateFile = process.env.HIVE_FAKE_GH_STATE",
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "if (state.requestDelayMs > 0) { state.startedRequests = (state.startedRequests ?? 0) + 1; save(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.requestDelayMs) }",
  "if (process.env.HIVE_FAKE_GH_LOG) fs.appendFileSync(process.env.HIVE_FAKE_GH_LOG, 'request\\n')",
  "if (args[0] === 'api' && args.includes('user')) {",
  "  if (state.offline > 0) { state.offline -= 1; save(); process.exit(1) }",
  "  process.stdout.write(state.viewer + '\\n'); process.exit(0)",
  '}',
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(value => value.startsWith('repos/')) ?? '')",
  "  const parts = endpoint.slice(6).split('/')",
  "  const slug = parts.slice(0, 2).join('/')",
  "  const tail = parts.slice(2).join('/')",
  '  const repo = state.repos[slug]',
  "  if (!repo) process.exit(4)",
  "  if (tail === '') { process.stdout.write(JSON.stringify(repo)); process.exit(0) }",
  "  const match = /^issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  "  if (!match) process.exit(2)",
  '  const number = Number(match[1])',
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  "  if (!issue) process.exit(4)",
  '  if (match[2]) {',
  "    const perPage = Number((tail.match(/per_page=(\\d+)/) || [])[1] || 30)",
  '    const all = issue.comments.map(c => {',
  "      const id = Number(String(c.url).split('#issuecomment-')[1])",
  "      return { id, url: 'https://api.github.com/repos/' + slug + '/issues/comments/' + id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }",
  '    })',
  '    const pages = []',
  '    for (let offset = 0; offset < all.length; offset += perPage) pages.push(all.slice(offset, offset + perPage))',
  '    if (pages.length === 0) pages.push([])',
  '    process.stdout.write(JSON.stringify(pages))',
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
  '  const id = state.nextId++',
  "  const url = issue.url + '#issuecomment-' + id",
  "  issue.comments.push({ id, author: state.viewer, body, url, createdAt: '2026-12-25T08:00:00Z' })",
  '  state.writes += 1',
  "  const mode = Array.isArray(state.writeModes) ? state.writeModes.shift() : null",
  '  save()',
  "  if (mode === 'drop-receipt') process.exit(0)",
  "  process.stdout.write(url + '\\n')",
  '  process.exit(0)',
  '}',
  'process.exit(2)',
].join('\n')

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-work-record-plugin-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  for (const number of [1, 2, 3]) fs.mkdirSync(path.join(root, 'wt-' + number), { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  const ghLogPath = path.join(root, 'gh-requests.log')
  fs.writeFileSync(ghLogPath, '')
  const issueUrl = number => `https://github.com/acme/example/issues/${number}`
  const ghState = {
    viewer: 'alice', nextId: 1000, writes: 0,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: {
      [REF.key]: { number: 1, url: issueUrl(1), title: '测试工单一', locked: false, body: '原单正文：不得修改。', comments: [{ id: 100, author: 'alice', body: '人工备注：同账号手写。', url: issueUrl(1) + '#issuecomment-100', createdAt: '2026-12-25T08:00:00Z' }, { id: 101, author: 'bob', body: '外部讨论。', url: issueUrl(1) + '#issuecomment-101', createdAt: '2026-12-25T08:00:00Z' }] },
      [REF2.key]: { number: 2, url: issueUrl(2), title: '测试工单二', locked: false, body: '原单二正文。', comments: [] },
      [REF3.key]: { number: 3, url: issueUrl(3), title: '测试工单三', locked: false, body: '原单三正文。', comments: [] },
    },
  }
  fs.writeFileSync(ghStatePath, JSON.stringify(ghState, null, 2))
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hive.createSpace({ name: '演示空间' })
  hive.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-1', title: 'example', path: wsDir },
    repoFacts: { gitRoot: wsDir, repoName: 'example', remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
  })
  hive.setManagerSession({ spaceId: created.id, sessionId: 'main-1' })
  const space = hive.getSpace(created.id)
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  for (const ref of [parseIssueReference('acme/example#1'), parseIssueReference('acme/example#2'), parseIssueReference('acme/example#3')]) {
    intakes.takeOver({ space, ref, issue: { url: issueUrl(ref.number), title: '工单 ' + ref.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-25T00:00:00Z' }, sessionId: 'main-1', startRequested: true })
  }
  const workspaceRegistry = { get(id) { return id === 'ws-1' ? { id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1'] } : undefined } }
  const executions = new Map([1, 2, 3].map(number => {
    const issueKey = 'github.com/acme/example#' + number
    return [issueKey, { id: 'exec-' + number, spaceId: created.id, repoKey: 'github.com/acme/example', number, issueKey, sessionId: 'exec-' + number, status: 'active', manualGate: null, worktreePath: path.join(root, 'wt-' + number), seats: [{ id: 'seat-' + number, status: 'held' }] }]
  }))
  const executionStore = {
    executions,
    list() { return [...executions.values()].map(record => structuredClone(record)) },
    getById(id) { return structuredClone([...executions.values()].find(record => record.id === id)) },
    getByIssue(repoKey, number) { const found = executions.get(repoKey + '#' + number); return found ? structuredClone(found) : undefined },
    getBySession(sessionId) {
      for (const record of executions.values()) if (record.sessionId === sessionId) return structuredClone(record)
      return undefined
    },
  }
  return { root, stateDir, wsDir, binDir, ghStatePath, ghLogPath, ghState, workspaceRegistry, executionStore, intakeStore: intakes, space: hive.getSpace(created.id) }
}

const readGhState = fx => JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
const writeGhState = (fx, state) => fs.writeFileSync(fx.ghStatePath, JSON.stringify(state, null, 2))
const readGhRequests = fx => fs.readFileSync(fx.ghLogPath, 'utf8').split('\n').filter(Boolean).length
const readWorkState = fx => JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'work-records.json'), 'utf8')).records
async function waitFor(predicate, { timeout = 10_000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() >= deadline) throw new Error('timed out waiting for fixture condition')
    await new Promise(resolve => setTimeout(resolve, interval))
  }
}
async function withFixtureEnv(fx, run) {
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldLog = process.env.HIVE_FAKE_GH_LOG
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  process.env.PATH = fx.binDir + path.delimiter + oldPath
  process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
  process.env.HIVE_FAKE_GH_LOG = fx.ghLogPath
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  try { return await run() } finally {
    process.env.PATH = oldPath
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE
    else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldLog === undefined) delete process.env.HIVE_FAKE_GH_LOG
    else process.env.HIVE_FAKE_GH_LOG = oldLog
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
}

test('真实注册工具经 fake gh 隔离现场完成写回、读回、宿主明确禁止且模型参数不能覆盖可信策略', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const agent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
    const options = { workspaceRegistry: fx.workspaceRegistry, capacityExecutionStore: fx.executionStore }
    const tool = boot(fx.stateDir, {}, options)
    const record = await tool('hive_record_work').execute(inputFor(REF), { agent })
    assert.equal(record.status, 'verified')
    assert.equal(record.wrote, true)
    const rendered = tool('hive_record_work').output.render({}, record)[0].text
    assert.match(rendered, /已写入并读回核实/)
    assert.match(rendered, /评论回执：https:\/\/github\.com\/acme\/example\/issues\/1#issuecomment-1000/)
    assert.ok(rendered.includes('a'.repeat(40)), '已脱敏渲染不得误伤可追溯的完整提交 SHA')
    let persisted = JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
    assert.equal(persisted.writes, 1)
    assert.equal(persisted.issues[REF.key].body, '原单正文：不得修改。')
    assert.equal(persisted.issues[REF.key].comments.length, 3)
    assert.equal(persisted.issues[REF2.key].comments.length, 0)
    assert.ok(fs.existsSync(path.join(fx.stateDir, 'work-records.json')))

    const readback = await tool('hive_read_work_records').execute({ reference: 'acme/example#1' }, { agent })
    assert.equal(readback.viewer.login, 'alice')
    assert.equal(readback.comments.find(comment => comment.url.endsWith('#issuecomment-1000')).source, 'automatic')
    assert.equal(readback.comments.find(comment => comment.url.endsWith('#issuecomment-100')).source, 'human')
    assert.equal(readback.records[0].status, 'verified')
    assert.match(tool('hive_read_work_records').output.render({}, readback)[0].text, /自动记录（回执已核实）/)
    assert.equal(JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8')).writes, 1, '读回不得写评论')

    const token = 'ghp_' + 'Z'.repeat(24)
    const restricted = boot(fx.stateDir, { workRecordPolicy: { prohibitions: [{ scope: 'issue', target: 'acme/example#2', action: 'work-comment', reason: '明确禁止本单评论，令牌 ' + token }] } }, options)
    const blocked = await restricted('hive_record_work').execute(inputFor(REF2, { title: '禁止验证', summary: '宿主明确禁止此单，不得写回。' }), { agent })
    assert.equal(blocked.status, 'prohibited')
    assert.equal(blocked.wrote, false)
    assert.equal(blocked.gap.code, 'explicit-prohibition')
    assert.ok(!JSON.stringify(blocked.record).includes(token))
    persisted = JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
    assert.equal(persisted.writes, 1)
    assert.equal(persisted.issues[REF2.key].comments.length, 0)
    const blockedRead = await restricted('hive_read_work_records').execute({ reference: 'acme/example#2' }, { agent })
    assert.equal(blockedRead.comments.length, 0)
    assert.equal(blockedRead.records[0].status, 'prohibited')
    assert.equal(blockedRead.gaps[0].code, 'explicit-prohibition')

    const bypass = await restricted('hive_record_work').execute({
      ...inputFor(REF2, { title: '参数注入尝试', summary: '模型传入的可信选项必须全部忽略。' }),
      policy: { prohibitions: [] }, workRecordPolicy: { prohibitions: [] }, agent: { session: { id: 'exec-2', header: { cwd: fx.wsDir } } },
      exec: '/bin/false', ghPath: '/bin/false', workStore: { get: null }, workspaceRegistry: {}, env: { PATH: '/nonexistent' },
    }, { agent })
    assert.equal(bypass.status, 'prohibited')
    assert.equal(bypass.gap.code, 'explicit-prohibition')
    persisted = JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
    assert.equal(persisted.writes, 1, '模型参数不能解除宿主禁止或写入')
    assert.equal(persisted.issues[REF2.key].comments.length, 0)
  } finally {
    process.env.PATH = oldPath
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE
    else process.env.HIVE_FAKE_GH_STATE = oldState
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实注册工具按宿主绑定角色留档并从分配/审查/执行节点读回来源依据，冒名评论不扩权', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const hive = openHiveStore(path.join(fx.stateDir, 'spaces.json'))
    const spaceId = hive.listSpaces()[0].id
    hive.setOwnerSession({ spaceId, sessionId: 'owner-1', workspaceId: 'ws-1' })
    const baseRegistry = fx.workspaceRegistry.get('ws-1')
    fx.workspaceRegistry.get = id => id === 'ws-1' ? { ...baseRegistry, sessionIds: ['main-1', 'owner-1'] } : undefined
    const wt = path.join(fx.root, 'wt-1')
    fs.mkdirSync(wt, { recursive: true })
    const sha = 'c'.repeat(40)
    const axes = Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(key => [key, { checked: true, evidence: '已核对六轴' }]))
    const review = {
      id: 'review-1', spaceId, issueKey: REF.key, repoKey: 'github.com/acme/example', number: 1,
      executionId: 'exec-1', executorSessionId: 'exec-1', worktreePath: wt, branch: 'issue/1', baseCommit: 'a'.repeat(40),
      requirements: { source: 'acme/example#1', title: '测试工单', body: '需求正文' },
      reviewer: { sessionId: 'reviewer-1', agentId: null, model: null }, status: 'passed',
      currentCandidate: { commit: sha, round: 1, submittedAt: '2026-12-25T09:00:00Z' },
      rounds: [{ round: 1, candidateCommit: sha, changedFiles: [], reviewedAt: '2026-12-25T09:01:00Z', reviewerSessionId: 'reviewer-1', axes, findings: [], tests: [{ command: 'node --test', exitCode: 0, summary: '通过', native: { sessionId: 'exec-1', seq: 1, head: sha, cwd: wt } }], skills: [], verdict: 'pass', fixAttempts: [], fixRequest: null }],
      mergeAuthorized: false, createdAt: '2026-12-25T09:00:00Z', updatedAt: '2026-12-25T09:01:00Z',
    }
    const adjudication = {
      id: 'adjudication-1', spaceId, issueKey: REF.key, repoKey: 'github.com/acme/example', number: 1,
      reviewId: 'review-1', executionId: 'exec-1', executorSessionId: 'exec-1', reviewerSessionId: 'reviewer-1',
      adjudicator: { sessionId: 'arbiter-1', agentId: null, model: null }, status: 'concluded', conclusion: 'misjudged',
      items: [{ round: 1, findingId: null, summary: '复核六轴结论', basis: '审查轮次与测试证据一致' }], evidence: '独立复核依据。',
      returnAttempts: [], delivery: null, routedTo: null, handoff: null, releaseAuthorized: false, mergeAuthorized: false,
      createdAt: '2026-12-25T09:05:00Z', updatedAt: '2026-12-25T09:06:00Z',
    }
    fs.writeFileSync(path.join(fx.stateDir, 'reviews.json'), JSON.stringify({ version: 1, reviews: [review] }, null, 2) + '\n')
    fs.writeFileSync(path.join(fx.stateDir, 'adjudications.json'), JSON.stringify({ version: 1, adjudications: [adjudication] }, null, 2) + '\n')
    let liveCwd = wt
    const workingDirectory = { get(session) { assert.equal(session.id, 'exec-1'); return liveCwd } }
    const tool = boot(fx.stateDir, { capacityExecutionStore: fx.executionStore }, { workspaceRegistry: fx.workspaceRegistry, workingDirectory })
    const manager = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
    const owner = { session: { id: 'owner-1', header: { cwd: fx.wsDir } } }
    const executor = { session: { id: 'exec-1', header: { cwd: fx.root } } }
    const reviewer = { session: { id: 'reviewer-1', header: { cwd: fx.root } } }
    const arbiter = { session: { id: 'arbiter-1', header: { cwd: fx.root } } }
    const evidence = [{ label: '依据', url: 'https://github.com/acme/example/issues/1#issuecomment-900' }]
    const m = await tool('hive_record_work').execute({ reference: REF.key, role: 'manager', kind: 'handoff', title: '主管分配', summary: '主管在分配节点固定负责人与原执行者。', evidence }, { agent: manager })
    assert.equal(m.status, 'verified'); assert.equal(m.node, 'allocation'); assert.equal(m.record.source.binding.type, 'manager')
    assert.equal(m.effects.grantsPermission, false); assert.equal(m.effects.redispatches, false)
    const o = await tool('hive_record_work').execute({ reference: REF.key, role: 'owner', kind: 'handoff', title: '负责人安排', summary: '负责人在分配节点拆分集成与验收。', evidence }, { agent: owner })
    assert.equal(o.status, 'verified'); assert.equal(o.role, 'owner'); assert.equal(o.node, 'allocation')
    const e = await tool('hive_record_work').execute(inputFor(REF), { agent: executor })
    assert.equal(e.status, 'verified'); assert.equal(e.role, 'execution'); assert.equal(e.node, 'execution')
    const readOwn = () => tool('hive_read_work_records').execute({ reference: REF.key }, { agent: executor })
    assert.equal((await readOwn()).nodes.execution.length, 1)
    executor.session.header.cwd = wt
    for (liveCwd of [fx.root, null]) {
      await assert.rejects(readOwn(), { code: 'WORK_RECORD_ROUTE_MISMATCH' })
      await assert.rejects(tool('hive_record_work').execute(inputFor(REF), { agent: executor }), { code: 'WORK_RECORD_ROUTE_MISMATCH' })
    }
    const getter = workingDirectory.get
    delete workingDirectory.get
    const second = fx.executionStore.executions.get('github.com/acme/example#2')
    second.sessionId = executor.session.id
    await assert.rejects(readOwn(), { code: 'WORK_RECORD_ROUTE_MISMATCH' })
    second.sessionId = 'exec-2'
    workingDirectory.get = getter
    liveCwd = wt
    const r = await tool('hive_record_work').execute({ reference: REF.key, role: 'reviewer', kind: 'review', title: '审查结论', summary: '六轴通过并记录依据。', verification: [{ command: 'node --test', exitCode: 0, passed: true, result: '通过' }], evidence }, { agent: reviewer })
    assert.equal(r.status, 'verified'); assert.equal(r.role, 'reviewer'); assert.equal(r.node, 'review'); assert.equal(r.record.source.binding.reviewId, 'review-1')
    const a = await tool('hive_record_work').execute({ reference: REF.key, role: 'arbiter', kind: 'arbitration', title: '仲裁结论', summary: '判断为误判并记录依据。', evidence }, { agent: arbiter })
    assert.equal(a.status, 'verified'); assert.equal(a.role, 'arbiter'); assert.equal(a.node, 'review'); assert.equal(a.record.source.binding.adjudicationId, 'adjudication-1')
    await assert.rejects(tool('hive_record_work').execute({ reference: REF.key, role: 'manager', kind: 'handoff', title: '审查者冒名主管', summary: '不应成功。', evidence }, { agent: reviewer }), error => error.code === 'WORK_RECORD_ROLE_MISMATCH')
    await assert.rejects(tool('hive_record_work').execute({ reference: REF.key, role: 'supervisor', kind: 'anomaly', title: '冒名监督者', summary: '不应成功。', verification: [{ command: 'x', exitCode: 0, passed: true, result: 'ok' }], evidence }, { agent: manager }), error => error.code === 'WORK_RECORD_ROLE_ATTESTATION_REQUIRED')
    assert.equal(JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8')).writes, 5)
    const back = await tool('hive_read_work_records').execute({ reference: 'acme/example#1' }, { agent: manager })
    assert.equal(back.nodes.allocation.length, 2)
    assert.equal(back.nodes.execution.length, 1)
    assert.equal(back.nodes.review.length, 2)
    assert.equal(back.preMerge.development.length, 1)
    assert.equal(back.preMerge.review.length, 2)
    assert.equal(back.receipts.merge.length + back.receipts.release.length + back.receipts.deploy.length, 0)
    assert.equal(back.effects.grantsPermission, false); assert.equal(back.effects.redispatches, false)
    assert.equal(back.records.find(item => item.role === 'reviewer').source.binding.verdict, 'pass')
    assert.equal(back.records.find(item => item.role === 'arbiter').source.binding.conclusion, 'misjudged')
    const rendered = tool('hive_read_work_records').output.render({}, back)[0].text
    assert.match(rendered, /留档归位：分配 2 · 执行 1 · 审查 2 · 交付 0 · 监督诊断 0/)
    assert.match(rendered, /合入前已有记录：开发 1 · 审查 2/)
    assert.match(rendered, /动作回执（按动作分别生成）：合入 0 · 发布 0 · 部署 0/)
    assert.equal(JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8')).writes, 5)
  } finally {
    process.env.PATH = oldPath
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE
    else process.env.HIVE_FAKE_GH_STATE = oldState
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实注册恢复工具经 fake gh 核对远端：回执丢失不报成功，从未写入只补一次', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const agent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
    const options = { workspaceRegistry: fx.workspaceRegistry, capacityExecutionStore: fx.executionStore }
    const tools = boot(fx.stateDir, {}, options)
    const fresh = () => JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
    const writeState = state => fs.writeFileSync(fx.ghStatePath, JSON.stringify(state, null, 2))
    writeState({ ...fresh(), offline: 2 })
    const lostInput = inputFor(REF, { title: '已写但丢回执', summary: '远端已有评论但恢复写入拿不到回执。', tradeoffs: ['未核实不算成功。'] })
    const unsentInput = inputFor(REF2, { title: '从未写入', summary: '断网时从未发送，恢复后才补写。', tradeoffs: ['恢复后只补一次。'] })
    const first = await tools('hive_record_work').execute(lostInput, { agent })
    const second = await tools('hive_record_work').execute(unsentInput, { agent })
    assert.equal(first.status, 'deferred')
    assert.equal(second.status, 'deferred')
    assert.equal(fresh().writes, 0)

    const online = fresh()
    online.offline = 0
    online.writeModes = ['drop-receipt']
    writeState(online)
    const recovered = await tools('hive_recover_work_records').execute({}, { agent })
    const lost = recovered.results.find(item => item.record.issueKey === REF.key)
    const unsent = recovered.results.find(item => item.record.issueKey === REF2.key)
    assert.equal(lost.status, 'unverified')
    assert.equal(lost.verified, false)
    assert.equal(lost.gap.code, 'candidate-unconfirmed')
    assert.equal(unsent.status, 'verified')
    assert.equal(unsent.verified, true)
    assert.equal(unsent.wrote, true)
    const after = fresh()
    assert.equal(after.writes, 2)
    assert.equal(after.issues[REF.key].comments.filter(comment => comment.body === lost.record.markdown).length, 1)
    assert.equal(after.issues[REF2.key].comments.filter(comment => comment.body === unsent.record.markdown).length, 1)
    const rendered = tools('hive_recover_work_records').output.render({}, recovered)[0].text
    assert.match(rendered, /恢复核对 2 条/)
    assert.match(rendered, /回执未确认，保留待核实/)
    assert.match(rendered, /已写但丢回执/)
    assert.match(rendered, /无用户待决/)

    const again = await tools('hive_recover_work_records').execute({}, { agent })
    assert.equal(again.results.length, 1)
    assert.equal(again.results[0].status, 'unverified')
    assert.equal(again.results[0].verified, false)
    const final = fresh()
    assert.equal(final.writes, 2, '丢回执候选未核实前不重写，已核实记录不重放')
    assert.equal(final.issues[REF.key].comments.filter(comment => comment.body === lost.record.markdown).length, 1)
    assert.equal(final.issues[REF2.key].comments.length, 1)
  } finally {
    process.env.PATH = oldPath
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE
    else process.env.HIVE_FAKE_GH_STATE = oldState
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实注册恢复工具集中展示宿主禁止的用户待决与完成事实，模型参数不能覆盖', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const agent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
    const options = { workspaceRegistry: fx.workspaceRegistry, capacityExecutionStore: fx.executionStore }
    const policy = { prohibitions: [{ scope: 'issue', target: 'acme/example#2', action: 'work-comment', reason: '人工明确禁止工单二。' }] }
    const tools = boot(fx.stateDir, { workRecordPolicy: policy }, options)
    const fresh = () => JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
    const blockedInput = inputFor(REF2, { title: '禁止单的已完成成果', summary: '分析已完成，但评论被明确禁止。', tradeoffs: ['保留成果并交用户决定。'] })
    const blocked = await tools('hive_record_work').execute(blockedInput, { agent })
    assert.equal(blocked.status, 'prohibited')
    const allowedInput = inputFor(REF, { title: '同空间独立工单成果', summary: '独立工单正常写回。', tradeoffs: ['不被禁止单阻塞。'] })
    const allowed = await tools('hive_record_work').execute(allowedInput, { agent })
    assert.equal(allowed.status, 'verified')
    assert.equal(fresh().writes, 1)

    const recovery = await tools('hive_recover_work_records').execute({
      spaceId: blocked.record.spaceId,
      policy: { prohibitions: [] }, workRecordPolicy: { prohibitions: [] }, workRecordUnavailableAfterMs: 0,
    }, { agent })
    assert.deepEqual(recovery.results, [])
    assert.equal(recovery.pending.length, 1)
    assert.equal(recovery.pending[0].issueKey, REF2.key)
    assert.equal(recovery.pending[0].gap.code, 'explicit-prohibition')
    assert.equal(recovery.pending[0].title, blockedInput.title)
    assert.equal(recovery.pending[0].completed.summary, blockedInput.summary)
    assert.equal(fresh().writes, 1, '恢复不得绕过宿主禁止或重放已核实写入')
    assert.equal(fresh().issues[REF2.key].comments.length, 0)
    assert.equal(fresh().issues[REF.key].comments.length, 3)
    const rendered = tools('hive_recover_work_records').output.render({}, recovery)[0].text
    assert.match(rendered, /用户待决（需要人工处理/)
    assert.match(rendered, /禁止单的已完成成果/)
    assert.match(rendered, /explicit-prohibition/)
    assert.match(rendered, /分析已完成，但评论被明确禁止/)
    assert.match(rendered, /保留成果并交用户决定/)
  } finally {
    process.env.PATH = oldPath
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE
    else process.env.HIVE_FAKE_GH_STATE = oldState
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实 Host 生命周期自动恢复：丢回执与从未写入各一次、受阻项隔离、重启不重放、卸载停表', async () => {
  const fx = setupFixture()
  await withFixtureEnv(fx, async () => {
    const agent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
    const options = { workspaceRegistry: fx.workspaceRegistry }
    const setup = boot(fx.stateDir, { workRecordAutoRecovery: false, capacityExecutionStore: fx.executionStore }, options)
    writeGhState(fx, { ...readGhState(fx), offline: 3 })
    const lostInput = inputFor(REF, { title: 'Host 自动丢回执', summary: '离线暂存，恢复后已写但丢回执。', tradeoffs: ['未核实不报成功。'] })
    const unsentInput = inputFor(REF2, { title: 'Host 自动从未写入', summary: '离线暂存，恢复后从未写入才补一次。', tradeoffs: ['先查远端再补写。'] })
    const blockedInput = inputFor(REF3, { title: '受阻工单不阻塞', summary: '人工停止期间不得自动补写。', tradeoffs: ['其他独立工单继续恢复。'] })
    for (const [input, id] of [[lostInput, 'exec-1'], [unsentInput, 'exec-2'], [blockedInput, 'exec-3']]) {
      const result = await setup('hive_record_work').execute(input, { agent: { session: { id, header: { cwd: path.join(fx.root, 'wt-' + id.slice(-1)) } } } })
      assert.equal(result.status, 'deferred')
    }
    assert.equal(readGhState(fx).writes, 0)
    setup.dispose()
    // setup's teardown is an explicit plugin disable (gate closed); simulate a
    // fresh Host process restarting with its lifecycle gate still active.
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })

    fx.executionStore.executions.get(REF3.key).manualGate = { active: true, reason: '人工停止', updatedAt: '2026-12-25T09:00:00Z' }
    writeGhState(fx, { ...readGhState(fx), offline: 0, writeModes: ['drop-receipt'] })
    const auto = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 20,
      workRecordRecoveryIntervalMs: 400,
    }, options)
    await waitFor(() => {
      const state = readGhState(fx)
      const records = readWorkState(fx)
      return state.writes === 2 && records.find(record => record.issueKey === REF.key)?.status === 'unverified'
        && records.find(record => record.issueKey === REF2.key)?.status === 'verified'
    })
    const afterAuto = readGhState(fx)
    const records = readWorkState(fx)
    const lost = records.find(record => record.issueKey === REF.key)
    const unsent = records.find(record => record.issueKey === REF2.key)
    const blocked = records.find(record => record.issueKey === REF3.key)
    assert.equal(afterAuto.writes, 2)
    assert.equal(lost.status, 'unverified')
    assert.equal(lost.gap.code, 'candidate-unconfirmed')
    assert.equal(lost.attempts[0].actor, 'host-auto')
    assert.equal(lost.attempts[0].sessionId, null)
    assert.equal(unsent.status, 'verified')
    assert.equal(unsent.attempts.length, 1)
    assert.equal(unsent.attempts[0].actor, 'host-auto')
    assert.equal(unsent.verifiedBySession, null)
    assert.equal(blocked.status, 'deferred')
    assert.equal(afterAuto.issues[REF.key].comments.filter(comment => comment.body === lost.markdown).length, 1)
    assert.equal(afterAuto.issues[REF2.key].comments.filter(comment => comment.body === unsent.markdown).length, 1)
    assert.equal(afterAuto.issues[REF3.key].comments.length, 0)
    assert.equal(fx.executionStore.executions.get(REF3.key).manualGate.active, true)

    const autoRequests = readGhRequests(fx)
    await waitFor(() => readGhRequests(fx) > autoRequests, { timeout: 3000 })
    await new Promise(resolve => setTimeout(resolve, 80))
    const beforeDispose = readGhRequests(fx)
    auto.dispose()
    await new Promise(resolve => setTimeout(resolve, 520))
    assert.equal(readGhRequests(fx), beforeDispose, '卸载后周期恢复必须停止，不再请求 GitHub')
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })

    const beforeRestartRequests = readGhRequests(fx)
    const previousUpdatedAt = readWorkState(fx).find(record => record.issueKey === REF.key).updatedAt
    const restarted = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 400,
    }, options)
    await waitFor(() => readGhRequests(fx) > beforeRestartRequests
      && readWorkState(fx).find(record => record.issueKey === REF.key).updatedAt !== previousUpdatedAt)
    await new Promise(resolve => setTimeout(resolve, 100))
    const afterRestart = readGhState(fx)
    const restartedRecords = readWorkState(fx)
    assert.equal(afterRestart.writes, 2, '重启后只核对候选，绝不重放已发或已核实记录')
    assert.equal(afterRestart.issues[REF.key].comments.filter(comment => comment.body === lost.markdown).length, 1)
    assert.equal(afterRestart.issues[REF2.key].comments.filter(comment => comment.body === unsent.markdown).length, 1)
    assert.equal(afterRestart.issues[REF3.key].comments.length, 0)
    assert.equal(restartedRecords.find(record => record.issueKey === REF.key).status, 'unverified')
    assert.equal(restartedRecords.find(record => record.issueKey === REF2.key).attempts.length, 1)
    restarted.dispose()
  })
})

test('真实 Host 自动路径不绕过禁止：无待写零外部请求，待决成果进入现有收件箱且决定不自动执行', async () => {
  const fx = setupFixture()
  await withFixtureEnv(fx, async () => {
    const agent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
    const options = { workspaceRegistry: fx.workspaceRegistry }
    const policy = { prohibitions: [{ scope: 'issue', target: 'acme/example#2', action: 'work-comment', reason: '人工明确禁止工单二留档。' }] }
    const setup = boot(fx.stateDir, { workRecordAutoRecovery: false, capacityExecutionStore: fx.executionStore, workRecordPolicy: policy }, options)
    const blockedInput = inputFor(REF2, { title: '待决成果保留', summary: '成果已完成但禁止评论。', tradeoffs: ['保留事实等待人工决定。'] })
    const blocked = await setup('hive_record_work').execute(blockedInput, { agent })
    assert.equal(blocked.status, 'prohibited')
    const allowed = await setup('hive_record_work').execute(inputFor(REF, { title: '独立成果', summary: '其他工单正常完成。', tradeoffs: ['不被待决项阻塞。'] }), { agent })
    assert.equal(allowed.status, 'verified')
    setup.dispose()
    assert.equal(readGhState(fx).writes, 1)

    const beforeRequests = readGhRequests(fx)
    const auto = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordPolicy: policy,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 50,
    }, options)
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.equal(readGhRequests(fx), beforeRequests, '只有禁止待决与已核实记录时自动路径不产生外部请求')
    assert.equal(readGhState(fx).writes, 1)

    const inbox = auto.inbox()
    const row = inbox.pending.find(item => item.type === 'work-record-gap')
    assert.ok(row, '禁止待决必须进入现有收件箱投影')
    assert.equal(row.issueKey, REF2.key)
    assert.equal(row.workRecord.status, 'prohibited')
    assert.equal(row.workRecord.gap.code, 'explicit-prohibition')
    assert.equal(row.workRecord.completed.title, blockedInput.title)
    assert.equal(row.workRecord.completed.summary, blockedInput.summary)
    assert.deepEqual(row.workRecord.completed.tradeoffs, blockedInput.tradeoffs)
    assert.match(row.major.change, /人工明确禁止工单二留档/)
    assert.ok(row.major.evidence.some(line => line.includes(blockedInput.summary)))
    assert.ok(row.options.some(option => option.key === 'retry'))
    assert.equal(inbox.filters.action >= 1, true)

    const decision = getHiveService().inboxDecide(row.id, { kind: 'choose', option: 'retry' })
    assert.equal(decision.decision.kind, 'choose')
    await new Promise(resolve => setTimeout(resolve, 220))
    assert.equal(readGhRequests(fx), beforeRequests, '收件箱决定不能绕过禁止或触发自动补写')
    assert.equal(readGhState(fx).writes, 1)
    assert.equal(readGhState(fx).issues[REF2.key].comments.length, 0)
    const refreshed = auto.inbox().pending.find(item => item.id === row.id)
    assert.equal(refreshed.decision.kind, 'choose')
    assert.equal(refreshed.workRecord.status, 'prohibited')
    auto.dispose()
  })
})

test('真实 Host 自动恢复正常 settled/released 的持久记录：重启继续一次、旧执行者不能直接写', async () => {
  const fx = setupFixture()
  await withFixtureEnv(fx, async () => {
    const options = { workspaceRegistry: fx.workspaceRegistry }
    const setup = boot(fx.stateDir, { workRecordAutoRecovery: false, capacityExecutionStore: fx.executionStore }, options)
    writeGhState(fx, { ...readGhState(fx), offline: 1 })
    const execAgent = { session: { id: 'exec-1', header: { cwd: path.join(fx.root, 'wt-1') } } }
    const input = inputFor(REF, { title: '停稳后的持久记录', summary: '正常 settled/released 后仍应由 Host 按原来源续传。', tradeoffs: ['先验证持久授权、路由和账号再补写。'] })
    const deferred = await setup('hive_record_work').execute(input, { agent: execAgent })
    assert.equal(deferred.status, 'deferred')
    const persisted = readWorkState(fx).find(record => record.issueKey === REF.key)
    assert.equal(persisted.origin.kind, 'executor')
    assert.equal(persisted.origin.sessionId, 'exec-1')
    assert.equal(persisted.origin.executionId, 'exec-1')
    assert.equal(persisted.origin.issueKey, REF.key)

    const execution = fx.executionStore.executions.get(REF.key)
    execution.status = 'settled'
    Object.assign(execution.seats[0], { status: 'released', releasedAt: '2026-12-25T09:00:00Z', releaseCount: 1, releaseReason: 'normal-settle' })
    await assert.rejects(setup('hive_record_work').execute(input, { agent: execAgent }), error => error.code === 'WORK_RECORD_EXECUTION_INACTIVE')
    assert.equal(readGhState(fx).writes, 0, '旧执行者停稳后不能直接写回')
    setup.dispose()
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })
    writeGhState(fx, { ...readGhState(fx), offline: 0 })

    const auto = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 500,
    }, options)
    await waitFor(() => readGhState(fx).writes === 1 && readWorkState(fx).find(record => record.issueKey === REF.key)?.status === 'verified')
    const afterAuto = readGhState(fx)
    const verified = readWorkState(fx).find(record => record.issueKey === REF.key)
    assert.equal(afterAuto.writes, 1)
    assert.equal(verified.attempts.length, 1)
    assert.equal(verified.attempts[0].actor, 'host-auto')
    assert.equal(verified.attempts[0].sessionId, null)
    assert.equal(verified.verifiedBySession, null)
    assert.equal(verified.origin.executionId, 'exec-1', '续传不伪造或改写原记录来源')
    assert.equal(afterAuto.issues[REF.key].comments.filter(comment => comment.body === verified.markdown).length, 1)
    const requestsAfterRecovery = readGhRequests(fx)
    auto.dispose()
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })

    const restarted = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 100,
    }, options)
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.equal(readGhState(fx).writes, 1, '重启后已核实记录不重放')
    assert.equal(readGhRequests(fx), requestsAfterRecovery, '重启时没有待续传记录就不发起 GitHub 请求')
    assert.equal(readWorkState(fx).find(record => record.issueKey === REF.key).attempts.length, 1)
    restarted.dispose()
  })
})

test('真实 Host 无法核实停稳记录来源时转现有收件箱待决，重启后缺口稳定且零外部请求', async () => {
  const fx = setupFixture()
  await withFixtureEnv(fx, async () => {
    const options = { workspaceRegistry: fx.workspaceRegistry }
    const setup = boot(fx.stateDir, { workRecordAutoRecovery: false, capacityExecutionStore: fx.executionStore }, options)
    writeGhState(fx, { ...readGhState(fx), offline: 1 })
    const execAgent = { session: { id: 'exec-2', header: { cwd: path.join(fx.root, 'wt-2') } } }
    const input = inputFor(REF2, { title: '转交后的停稳记录', summary: '已完成分析但原执行者已转交，需现行负责人处理。', tradeoffs: ['旧来源不能借自动续传写回。'] })
    const deferred = await setup('hive_record_work').execute(input, { agent: execAgent })
    assert.equal(deferred.status, 'deferred')
    const execution = fx.executionStore.executions.get(REF2.key)
    execution.status = 'settled'
    Object.assign(execution.seats[0], { status: 'released', releasedAt: '2026-12-25T09:00:00Z', releaseCount: 1, releaseReason: 'normal-settle' })
    execution.sessionId = 'exec-2-new'
    setup.dispose()
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })
    writeGhState(fx, { ...readGhState(fx), offline: 0 })

    const auto = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 60,
    }, options)
    await waitFor(() => readWorkState(fx).find(record => record.issueKey === REF2.key)?.status === 'needs-decision')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(readGhState(fx).writes, 0)
    const gapRow = auto.inbox().pending.find(item => item.type === 'work-record-gap' && item.issueKey === REF2.key)
    assert.ok(gapRow, '结构性授权缺口必须进入现有收件箱待决')
    assert.equal(gapRow.workRecord.gap.code, 'recovery-authorization-gap')
    assert.equal(gapRow.workRecord.gap.reasonCode, 'WORK_RECORD_CONTINUATION_UNAUTHORIZED')
    assert.equal(gapRow.workRecord.completed.title, input.title)
    assert.equal(gapRow.workRecord.completed.summary, input.summary)
    assert.match(gapRow.major.change, /无法自动续传/)
    const requestsBeforeRestart = readGhRequests(fx)
    const rowId = gapRow.id
    auto.dispose()
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })

    const restarted = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 50,
    }, options)
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.equal(readGhState(fx).writes, 0)
    assert.equal(readGhRequests(fx), requestsBeforeRestart, '待决缺口重启后不自动轮询或补写')
    const restartedRow = restarted.inbox().pending.find(item => item.type === 'work-record-gap' && item.issueKey === REF2.key)
    assert.equal(restartedRow.id, rowId)
    assert.equal(restartedRow.workRecord.status, 'needs-decision')
    assert.equal(restartedRow.workRecord.gap.reasonCode, 'WORK_RECORD_CONTINUATION_UNAUTHORIZED')
    restarted.dispose()
  })
})

test('真实 Host 自动恢复拒绝已取消范围与 failed 终态：独立单继续，重启后待决稳定且零请求', async () => {
  const fx = setupFixture()
  await withFixtureEnv(fx, async () => {
    const options = { workspaceRegistry: fx.workspaceRegistry }
    const setup = boot(fx.stateDir, { workRecordAutoRecovery: false, capacityExecutionStore: fx.executionStore }, options)
    writeGhState(fx, { ...readGhState(fx), offline: 3 })
    const cancelledInput = inputFor(REF, { title: '范围已取消的成果', summary: '分析完成，但当前迭代范围后来被取消。', tradeoffs: ['保留事实，不自动补写。'] })
    const failedInput = inputFor(REF2, { title: '失败终态的成果', summary: '执行失败前的成果，需人工决定是否续传。', tradeoffs: ['异常终态不自动补写。'] })
    const liveInput = inputFor(REF3, { title: '独立有效成果', summary: '不受其他单取消或失败影响。', tradeoffs: ['独立核对与续传。'] })
    for (const [input, number] of [[cancelledInput, 1], [failedInput, 2], [liveInput, 3]]) {
      const deferred = await setup('hive_record_work').execute(input, { agent: { session: { id: 'exec-' + number, header: { cwd: path.join(fx.root, 'wt-' + number) } } } })
      assert.equal(deferred.status, 'deferred')
    }
    fx.intakeStore.refreshPlan({
      ref: REF, sessionId: 'main-1', summary: null,
      plan: { version: 1, items: [{ key: REF.key, repoKey: REF.repoKey, number: REF.number, title: '测试工单一', role: 'root', included: true, cancelled: false }] },
    })
    fx.intakeStore.adjustScope({
      space: fx.space, rootRef: REF, sessionId: 'main-1',
      changes: [{ action: 'cancel', ref: { repoKey: REF.repoKey, number: REF.number, key: REF.key } }],
    })
    assert.equal(fx.intakeStore.getTakeover(REF).scope.state, 'cancelled', '真实 intake-store 取消只改 scope，不改 startIntent')
    assert.equal(fx.intakeStore.getTakeover(REF).startIntent.requested, true)
    const failed = fx.executionStore.executions.get(REF2.key)
    failed.status = 'failed'
    Object.assign(failed.seats[0], { status: 'released', releasedAt: '2026-12-25T09:00:00Z', releaseCount: 1, releaseReason: 'execution-failed' })
    setup.dispose()
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })
    writeGhState(fx, { ...readGhState(fx), offline: 0 })

    const auto = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 120,
    }, options)
    await waitFor(() => {
      const records = readWorkState(fx)
      return readGhState(fx).writes === 1
        && records.find(record => record.issueKey === REF3.key)?.status === 'verified'
        && records.find(record => record.issueKey === REF.key)?.status === 'needs-decision'
        && records.find(record => record.issueKey === REF2.key)?.status === 'needs-decision'
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    const autoState = readGhState(fx)
    const records = readWorkState(fx)
    const cancelled = records.find(record => record.issueKey === REF.key)
    const failedRecord = records.find(record => record.issueKey === REF2.key)
    const live = records.find(record => record.issueKey === REF3.key)
    assert.equal(autoState.writes, 1, '只允许独立有效工单补写一次')
    assert.equal(autoState.issues[REF.key].comments.length, 2)
    assert.equal(autoState.issues[REF2.key].comments.length, 0)
    assert.equal(autoState.issues[REF3.key].comments.length, 1)
    assert.equal(cancelled.gap.reasonCode, 'WORK_RECORD_SCOPE_CANCELLED')
    assert.equal(failedRecord.gap.reasonCode, 'WORK_RECORD_EXECUTION_NOT_SETTLED')
    assert.equal(live.attempts[0].actor, 'host-auto')
    const rows = auto.inbox().pending.filter(item => item.type === 'work-record-gap')
    const cancelledRow = rows.find(item => item.issueKey === REF.key)
    const failedRow = rows.find(item => item.issueKey === REF2.key)
    assert.equal(cancelledRow.workRecord.gap.reasonCode, 'WORK_RECORD_SCOPE_CANCELLED')
    assert.equal(cancelledRow.workRecord.completed.title, cancelledInput.title)
    assert.equal(cancelledRow.workRecord.completed.summary, cancelledInput.summary)
    assert.ok(cancelledRow.major.evidence.some(line => line.includes(cancelledInput.summary)))
    assert.equal(failedRow.workRecord.gap.reasonCode, 'WORK_RECORD_EXECUTION_NOT_SETTLED')
    assert.equal(failedRow.workRecord.completed.summary, failedInput.summary)
    const stableIds = { [REF.key]: cancelledRow.id, [REF2.key]: failedRow.id }
    const requestsBeforeDispose = readGhRequests(fx)
    auto.dispose()
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })

    const restarted = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 50,
    }, options)
    await new Promise(resolve => setTimeout(resolve, 190))
    assert.equal(readGhState(fx).writes, 1, '重启后不得补写取消范围或失败终态记录')
    assert.equal(readGhRequests(fx), requestsBeforeDispose, '重启后待决记录零外部请求')
    const afterRestart = readWorkState(fx)
    assert.equal(afterRestart.find(record => record.issueKey === REF.key).status, 'needs-decision')
    assert.equal(afterRestart.find(record => record.issueKey === REF2.key).status, 'needs-decision')
    const restartedRows = restarted.inbox().pending.filter(item => item.type === 'work-record-gap')
    for (const issueKey of [REF.key, REF2.key]) {
      assert.equal(restartedRows.find(item => item.issueKey === issueKey)?.id, stableIds[issueKey], '重启后待决行标识稳定：' + issueKey)
    }
    restarted.dispose()
  })
})

test('真实 Host 卸载中止在途 GitHub 恢复请求，卸载后不会落账或补写', async () => {
  const fx = setupFixture()
  await withFixtureEnv(fx, async () => {
    const options = { workspaceRegistry: fx.workspaceRegistry }
    const setup = boot(fx.stateDir, { workRecordAutoRecovery: false, capacityExecutionStore: fx.executionStore }, options)
    writeGhState(fx, { ...readGhState(fx), offline: 1 })
    const input = inputFor(REF, { title: '卸载中的在途请求', summary: '卸载后不得继续恢复。', tradeoffs: ['中止在途请求。'] })
    const deferred = await setup('hive_record_work').execute(input, { agent: { session: { id: 'exec-1', header: { cwd: path.join(fx.root, 'wt-1') } } } })
    assert.equal(deferred.status, 'deferred')
    setup.dispose()
    fs.rmSync(path.join(fx.stateDir, 'lifecycle.json'), { force: true })
    const started = readGhRequests(fx)
    writeGhState(fx, { ...readGhState(fx), offline: 0, requestDelayMs: 250, startedRequests: 0 })
    const auto = boot(fx.stateDir, {
      capacityExecutionStore: fx.executionStore,
      workRecordRecoveryStartupDelayMs: 10,
      workRecordRecoveryIntervalMs: 1000,
    }, options)
    await waitFor(() => readGhState(fx).startedRequests > 0, { timeout: 5000 })
    auto.dispose()
    await new Promise(resolve => setTimeout(resolve, 360))
    const finalState = readGhState(fx)
    assert.equal(finalState.writes, 0, '卸载后不得补写评论')
    assert.equal(finalState.issues[REF.key].comments.length, 2)
    assert.equal(readGhRequests(fx), started, '在途恢复请求被中止，卸载后不落账')
    assert.equal(finalState.startedRequests, 1, '卸载后不再启动新请求')
    assert.notEqual(readWorkState(fx).find(record => record.issueKey === REF.key).status, 'verified')
  })
})
