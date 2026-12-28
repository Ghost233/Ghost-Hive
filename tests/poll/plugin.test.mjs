import { waitForReconciliation } from '../resume-management.mjs'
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
import { inputFor, REF } from '../work-record/helpers.mjs'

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

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  "const stateFile = process.env.HIVE_FAKE_GH_STATE",
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const save = () => { const temp = stateFile + '.' + process.pid; fs.writeFileSync(temp, JSON.stringify(state, null, 2)); fs.renameSync(temp, stateFile) }",
  "const countRead = () => fs.appendFileSync(stateFile + '.reads', '1')",
  "const out = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))",
  "if (args[0] === 'api' && args.includes('user')) { out(state.viewer + '\\n'); process.exit(0) }",
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(value => value.startsWith('repos/')) ?? '')",
  "  const parts = endpoint.slice(6).split('/')",
  "  const slug = parts.slice(0, 2).join('/')",
  "  const tail = parts.slice(2).join('/')",
  '  const repo = state.repos[slug]',
  "  if (!repo) process.exit(4)",
  "  if (tail === '') { out(repo); process.exit(0) }",
  "  const eventsMatch = /^issues\\/(\\d+)\\/events(?:\\?.*)?$/.exec(tail)",
  '  if (eventsMatch) {',
  "    const key = 'github.com/' + slug + '#' + Number(eventsMatch[1])",
  '    countRead()',
  '    out([state.events?.[key] ?? []])',
  '    process.exit(0)',
  '  }',
  "  const match = /^issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  "  if (!match) process.exit(2)",
  '  const number = Number(match[1])',
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  "  if (!issue) process.exit(4)",
  '  if (match[2]) {',
  "    const rl = state.rateLimit",
  "    if (rl && rl.endpoint === 'comments') {",
  "      fs.appendFileSync(stateFile + '.limited', '1')",
  "      const reset = rl.resetAt ?? Math.floor(Date.now() / 1000) + Number(rl.retryAfter ?? 60)",
  "      process.stderr.write('HTTP ' + (rl.status || 429) + ' Too Many Requests\\nRetry-After: ' + (rl.retryAfter ?? 60) + '\\nX-RateLimit-Reset: ' + reset + '\\n')",
  "      process.exit(1)",
  '    }',
  '    const query = tail.includes(\'?\') ? new URLSearchParams(tail.slice(tail.indexOf(\'?\') + 1)) : new URLSearchParams()',
  "    const perPage = Number(query.get('per_page') || 30)",
  '    const all = issue.comments.map(c => {',
  "      const id = Number(String(c.url).split('#issuecomment-')[1])",
  "      return { id, url: 'https://api.github.com/repos/' + slug + '/issues/comments/' + id, html_url: c.url, user: c.author ? { login: c.author } : null, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }",
  '    })',
  '    const pages = []',
  '    for (let offset = 0; offset < all.length; offset += perPage) pages.push(all.slice(offset, offset + perPage))',
  '    if (pages.length === 0) pages.push([])',
  '    countRead()',
  '    out(pages)',
  '    process.exit(0)',
  '  }',
  '  countRead()',
  "  out({ number, url: 'https://api.github.com/repos/' + slug + '/issues/' + number, html_url: issue.url, state: issue.state === 'CLOSED' ? 'closed' : 'open', title: issue.title, locked: false, body: issue.body, comments: issue.comments.length })",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'issue' && args[1] === 'view') {",
  '  const number = Number(args[2])',
  "  const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\\.com\\//, '')",
  "  const issue = state.issues['github.com/' + slug + '#' + number]",
  '  if (!issue) process.exit(4)',
  "  out({ number, title: issue.title, body: issue.body, state: issue.state === 'CLOSED' ? 'CLOSED' : 'OPEN', labels: [], url: issue.url, author: { login: issue.author || 'bob' }, updatedAt: issue.updatedAt || '2026-12-25T08:00:00Z', closedAt: issue.closedAt || null, subIssues: { nodes: [], totalCount: 0 }, parent: null, blockedBy: { nodes: [], totalCount: 0 } })",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  '  const number = Number(args[2])',
  "  const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\\.com\\//, '')",
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  "  const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')",
  '  const id = state.nextId++',
  "  const url = issue.url + '#issuecomment-' + id",
  "  const comment = { id, author: state.viewer, body, url, createdAt: '2026-12-25T08:30:00Z' }",
  '  issue.comments.push(comment)',
  '  state.writes += 1',
  '  save()',
  "  out(url + '\\n')",
  '  process.exit(0)',
  '}',
  'process.exit(2)',
].join('\n')

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-poll-plugin-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  const issueUrl = n => 'https://github.com/acme/example/issues/' + n
  const oldCopied = '人工复制：ghost-hive-work-record v1\\n参考旧记录。'
  const ghState = {
    viewer: 'alice', nextId: 1000, writes: 0,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: {
      [REF.key]: {
        number: 1, url: issueUrl(1), title: '测试工单', author: 'bob', state: 'OPEN', body: '原单正文：不得修改。', updatedAt: '2026-12-25T08:00:00Z', closedAt: null,
        comments: [
          { id: 100, author: 'alice', body: '人工备注：同账号手写。', url: issueUrl(1) + '#issuecomment-100', createdAt: '2026-12-25T08:00:00Z' },
          { id: 101, author: 'bob', body: '外部讨论。', url: issueUrl(1) + '#issuecomment-101', createdAt: '2026-12-25T08:01:00Z' },
          { id: 102, author: 'alice', body: oldCopied, url: issueUrl(1) + '#issuecomment-102', createdAt: '2026-12-25T08:02:00Z' },
        ],
      },
    },
    events: {},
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
  intakes.takeOver({ space, ref: parseIssueReference('acme/example#1'), issue: { url: issueUrl(1), title: '测试工单', state: 'OPEN', labels: [], body: '原单正文：不得修改。', bodyTruncated: false, updatedAt: '2026-12-25T08:00:00Z' }, sessionId: 'main-1', startRequested: true })
  return { root, stateDir, wsDir, binDir, ghPath, ghStatePath, spaceId: created.id, intakes }
}

async function boot(stateDir, config = {}, overrides = {}) {
  const captured = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: overrides.workspaceRegistry ?? {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: factory => { if (typeof factory === 'function') { const result = factory(); if (typeof result === 'function') disposers.push(result) } },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const app = apply(ctx, { stateDir, pollIntervalMs: 1_500_000, pollStartupDelayMs: 1_500_000, ...config })
  await waitForReconciliation(captured.find(d => d.name === 'hive_lifecycle'))
  const remote = app.hiveRemote
  assert.equal((await remote.changeScheduling('resume', await remote.schedulingStatus(), true)).phase, 'active')
  return { tool: name => captured.find(item => item.name === name), app, dispose: () => { for (const fn of disposers.reverse()) fn() } }
}

// Concurrent GETs must never truncate or overwrite comment data just to count reads.
function readState(file) {
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (path.basename(file) === 'gh-state.json') {
    const count = suffix => fs.existsSync(file + suffix) ? fs.statSync(file + suffix).size : 0
    Object.defineProperties(state, { reads: { value: count('.reads') }, rateLimitedAttempts: { value: count('.limited') } })
  }
  return state
}
function writeState(file, state) {
  const temp = file + '.' + process.pid
  fs.writeFileSync(temp, JSON.stringify(state, null, 2))
  fs.renameSync(temp, file)
}
function appendComment(file, author, body, id, createdAt) {
  const state = readState(file)
  const issue = state.issues[REF.key]
  issue.comments.push({ id, author, body, url: issue.url + '#issuecomment-' + id, createdAt })
  writeState(file, state)
}

test('真实注册入口：基线不倒灌，同账号工作回执/人工补充/复制前缀分别核实，重启与关单后仍登记', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  const servers = []
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const agent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
    const workspaceRegistry = { get(id) { return id === 'ws-1' ? { id: 'ws-1', title: 'example', path: fx.wsDir, sessionIds: ['main-1'] } : undefined } }
    const first = await boot(fx.stateDir, {}, { workspaceRegistry })
    servers.push(first.dispose)
    assert.equal(first.app.managedPoll.config.intervalMs, 1_500_000)
    assert.equal(first.app.managedPoll.config.enabled, true)
    const originalRemote = fs.readFileSync(fx.ghStatePath)
    let summary = await first.app.managedPoll.tick()
    assert.equal(summary.checked, 1)
    assert.equal(summary.baseline, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.events.length, 0, '首次轮询不倒灌旧评论')
    assert.equal(readState(fx.ghStatePath).writes, 0)
    assert.deepEqual(fs.readFileSync(fx.ghStatePath), originalRemote, '轮询读取不得重写替身业务数据')
    let poll = first.app.managedPoll.status()
    assert.equal(poll.changes.length, 0)
    assert.equal(poll.targets[REF.key].seenComments['100'].status, 'baseline')
    assert.equal(poll.targets[REF.key].seenComments['102'].status, 'baseline', '旧复制前缀评论不倒灌也不重复投递')
    let intake = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF)
    assert.ok(intake.externalReview, '首次核实当前事实并记录审核')
    assert.equal(intake.externalReview.decision, 'continue')
    assert.equal(intake.hold ?? null, null)

    const record = await first.tool('hive_record_work').execute(inputFor(REF), { agent })
    assert.equal(record.status, 'verified', JSON.stringify(record.gap))
    assert.equal(record.wrote, true)
    let gh = readState(fx.ghStatePath)
    assert.equal(gh.writes, 1)
    const workComment = gh.issues[REF.key].comments.at(-1)
    assert.equal(workComment.author, 'alice')
    appendComment(fx.ghStatePath, 'alice', '人工补充：后续补充说明。', 1001, '2026-12-25T08:31:00Z')
    appendComment(fx.ghStatePath, 'alice', '人工复制：' + workComment.body, 1002, '2026-12-25T08:32:00Z')

    summary = await first.app.managedPoll.tick()
    assert.equal(summary.checked, 1)
    assert.equal(summary.changed, 1)
    assert.equal(summary.errors, 0)
    assert.deepEqual(summary.events.map(event => event.kind), ['self-work-comment', 'comment', 'comment'])
    assert.deepEqual(summary.events.map(event => event.commentId), ['1000', '1001', '1002'])
    assert.equal(summary.events[0].source, 'automatic', '自写工作评论按可信回执识别')
    assert.equal(summary.events[0].decision, 'continue')
    assert.deepEqual(summary.events.filter(event => event.source === 'human').map(event => event.commentId), ['1001', '1002'])
    poll = first.app.managedPoll.status()
    assert.equal(poll.targets[REF.key].seenComments['1000'].status, 'self')
    assert.equal(poll.targets[REF.key].seenComments['1000'].source, 'automatic')
    assert.equal(poll.targets[REF.key].seenComments['1001'].source, 'human')
    assert.equal(poll.targets[REF.key].seenComments['1002'].source, 'human')
    assert.equal(poll.changes.length, 3)
    intake = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF)
    assert.equal(intake.externalReview.decision, 'continue', '人工补充与复制前缀正常核实，不因同账号或前缀误判为自写')
    assert.equal(intake.hold ?? null, null)
    assert.equal(readState(fx.ghStatePath).writes, 1, '后台轮询从不写评论或开工')

    // Simulate a Host restart without plugin teardown hooks: a second real entry reads the same state directory.
    const initializedAt = poll.targets[REF.key].initializedAt
    const second = await boot(fx.stateDir, {}, { workspaceRegistry })
    servers.push(second.dispose)
    summary = await second.app.managedPoll.tick()
    assert.equal(summary.changed, 0, '重启后重复事件不重复投递')
    assert.equal(summary.checked, 1, JSON.stringify(summary))
    poll = second.app.managedPoll.status()
    assert.equal(poll.targets[REF.key].initializedAt, initializedAt)
    assert.equal(poll.changes.length, 3)

    gh = readState(fx.ghStatePath)
    gh.issues[REF.key].state = 'CLOSED'
    gh.issues[REF.key].closedAt = '2026-12-25T09:00:00Z'
    gh.events[REF.key] = [{ id: 9007199254740993, event: 'closed', actor: { login: 'bob' }, created_at: '2026-12-25T09:00:00Z' }]
    writeState(fx.ghStatePath, gh)
    summary = await second.app.managedPoll.tick()
    assert.equal(summary.changed, 1)
    assert.equal(summary.events[0].kind, 'issue-facts')
    assert.match(summary.events[0].summary, /关闭|关单/)
    intake = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF)
    assert.equal(intake.externalReview.decision, 'pause-verify')
    assert.equal(intake.hold.active, true)
    assert.equal(intake.hold.code, 'close-or-source-verify')
    assert.equal(intake.startIntent.requested, true, '外部文字不改变既有授权状态')
    assert.equal(readState(fx.ghStatePath).writes, 1, '关闭事件只核实登记，不写业务单')
  } finally {
    for (const dispose of servers.reverse()) { try { dispose() } catch { /* cleanup */ } }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实注册入口：多条事件通知规则共享一次轮询读取，独立启停/删除不影响其他规则和受管任务内置跟进', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  const servers = []
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const first = await boot(fx.stateDir, {}, { workspaceRegistry: { get: () => undefined, list: () => [] } })
    servers.push(first.dispose)
    const remote = first.app.hiveRemote
    const baseline = await first.app.managedPoll.tick()
    assert.equal(baseline.baseline, 1)
    const firstRule = remote.saveEventNotificationRule({ title: '评论甲要通知', message: '甲: {summary}', eventTypes: ['comment'], spaceId: null }).eventRule
    const secondRule = remote.saveEventNotificationRule({ title: '评论乙也要通知', message: '乙: {issueKey}', eventTypes: ['comment'], spaceId: null }).eventRule
    assert.equal(remote.eventNotificationRules().eventRules.length, 2)
    const readsBefore = readState(fx.ghStatePath).reads
    appendComment(fx.ghStatePath, 'bob', '新评论：请查看这份外部补充。', 2001, '2026-12-25T10:01:00Z')
    const summary = await first.app.managedPoll.tick()
    assert.equal(summary.changed, 1)
    assert.deepEqual(summary.events.map(event => event.kind), ['comment'])
    const readsAfter = readState(fx.ghStatePath).reads
    assert.equal(readsAfter - readsBefore, 2, 'one issue read + one comments read for the single managed source; two rules add zero fetches')
    let rows = remote.eventNotificationRules().eventDeliveries
    assert.equal(rows.length, 2, 'both rules receive their own once-each ordinary notification')
    assert.deepEqual(rows.map(row => row.title).sort(), ['评论乙也要通知', '评论甲要通知'])
    assert.ok(rows.every(row => row.ruleType === 'event' && row.notice.status === 'not-requested' && row.deliveredAt))
    assert.ok(rows.some(row => row.message.startsWith('甲: 评论 2001')), JSON.stringify(rows.map(row => row.message)))
    assert.ok(rows.some(row => row.message === '乙: github.com/acme/example#1'))
    assert.equal(first.app.managedPoll.listChanges().length, 1, 'built-in follow-up still records polled change evidence')
    assert.equal(openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF).externalReview.decision, 'continue')

    await first.app.managedPoll.tick()
    assert.equal(remote.eventNotificationRules().eventDeliveries.length, 2, 'same event never duplicates on repeated poll')
    remote.setEventNotificationRuleEnabled(firstRule.id, false)
    appendComment(fx.ghStatePath, 'bob', '第二条评论：仍要推进受管任务。', 2002, '2026-12-25T10:02:00Z')
    const secondTick = await first.app.managedPoll.tick()
    assert.equal(secondTick.changed, 1)
    rows = remote.eventNotificationRules().eventDeliveries
    assert.equal(rows.length, 3, 'disabled rule stops itself only; other rule still receives once')
    assert.equal(rows.filter(row => row.ruleId === firstRule.id).length, 1)
    assert.equal(rows.filter(row => row.ruleId === secondRule.id).length, 2)
    assert.equal(first.app.managedPoll.listChanges().length, 2)
    const intakeAfterSecond = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF)
    assert.equal(intakeAfterSecond.externalReview.decision, 'continue')
    assert.ok(intakeAfterSecond.activity.length > 0, 'managed built-in follow-up stays active when one user rule is disabled')

    assert.equal(remote.deleteEventNotificationRule(firstRule.id).deleted, true)
    appendComment(fx.ghStatePath, 'bob', '第三条评论：新增背景资料。', 2003, '2026-12-25T10:03:00Z')
    const thirdTick = await first.app.managedPoll.tick()
    assert.equal(thirdTick.changed, 1)
    rows = remote.eventNotificationRules().eventDeliveries
    assert.equal(rows.length, 4)
    assert.equal(rows.filter(row => row.ruleId === firstRule.id).length, 1, 'deleted rule history remains, no new notification')
    assert.equal(rows.filter(row => row.ruleId === secondRule.id).length, 3)
    assert.equal(first.app.managedPoll.listChanges().length, 3)
    const intakeAfterThird = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF)
    assert.notEqual(intakeAfterThird.externalReview.fingerprint, intakeAfterSecond.externalReview.fingerprint, 'managed built-in follow-up still records each polled change')
    assert.ok(intakeAfterThird.activity.length > intakeAfterSecond.activity.length)
    assert.equal(readState(fx.ghStatePath).writes, 0, 'notifications never write external issues or start work')
  } finally {
    for (const dispose of servers.reverse()) { try { dispose() } catch { /* cleanup */ } }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实注册入口遵守可调间隔与关闭开关，并且仅处理已接管工单', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  const servers = []
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const custom = await boot(fx.stateDir, { pollIntervalMs: 120_000, pollStartupDelayMs: 60_000 })
    servers.push(custom.dispose)
    assert.equal(custom.app.managedPoll.config.intervalMs, 120_000)
    assert.equal(custom.app.managedPoll.config.startupDelayMs, 60_000)
    const disabled = await boot(fx.stateDir, { pollEnabled: false })
    servers.push(disabled.dispose)
    assert.equal(disabled.app.managedPoll.config.enabled, false)
    const summary = await disabled.app.managedPoll.tick()
    assert.equal(summary.skippedReason, 'disabled')
    assert.equal(summary.checked, 0)
    assert.equal(readState(fx.ghStatePath).reads, 0, '关闭时不读取 GitHub')
    assert.equal(custom.app.managedPoll.config.enabled, true)
  } finally {
    for (const dispose of servers.reverse()) { try { dispose() } catch { /* cleanup */ } }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实插件入口：两条同源订阅与受管监听共享 fake gh 读取，429 按 Retry-After 恢复且游标不漏不重', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  const servers = []
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const workspaceRegistry = { get(id) { return id === 'ws-1' ? { id: 'ws-1', title: 'example', path: fx.wsDir, sessionIds: ['main-1'] } : undefined } }
    let nowMs = Date.parse('2026-12-25T10:00:00Z')
    const app1 = await boot(fx.stateDir, { pollNow: () => new Date(nowMs) }, { workspaceRegistry })
    servers.push(app1.dispose)
    const base = await app1.app.managedPoll.tick()
    assert.equal(base.baseline, 1)
    const receivedA = []
    const receivedB = []
    app1.app.managedPoll.subscribe({ id: 'plugin-sub-a', sourceKey: REF.key, onEvents: ({ events }) => { receivedA.push(events.filter(e => e.commentId).map(e => e.commentId)) } })
    app1.app.managedPoll.subscribe({ id: 'plugin-sub-b', sourceKey: REF.key, onEvents: ({ events }) => { receivedB.push(events.filter(e => e.commentId).map(e => e.commentId)) } })
    await app1.app.managedPoll.tick()

    const unchangedBefore = readState(fx.ghStatePath).reads
    const unchanged = await app1.app.managedPoll.tick()
    assert.equal(unchanged.changed, 0)
    const unchangedReads = readState(fx.ghStatePath).reads - unchangedBefore

    appendComment(fx.ghStatePath, 'bob', '同源新评论 1', 2001, '2026-12-25T10:01:00Z')
    appendComment(fx.ghStatePath, 'bob', '同源新评论 2', 2002, '2026-12-25T10:02:00Z')
    const sharedBefore = readState(fx.ghStatePath).reads
    const shared = await app1.app.managedPoll.tick()
    assert.equal(shared.errors, 0)
    assert.equal(readState(fx.ghStatePath).reads - sharedBefore, unchangedReads, '三条同源消费者共享同一轮 GitHub 读取')
    assert.deepEqual(receivedA, [['2001', '2002']])
    assert.deepEqual(receivedB, [['2001', '2002']])

    const gh = readState(fx.ghStatePath)
    gh.rateLimit = { endpoint: 'comments', status: 429, retryAfter: 120 }
    writeState(fx.ghStatePath, gh)
    appendComment(fx.ghStatePath, 'bob', '限流期间评论 1', 2003, '2026-12-25T10:03:00Z')
    const limited = await app1.app.managedPoll.tick()
    assert.equal(limited.rateLimited, 1)
    assert.equal(limited.changed, 0)
    const attemptsAfterLimit = readState(fx.ghStatePath).rateLimitedAttempts
    const readsAtLimit = readState(fx.ghStatePath).reads
    nowMs += 119_000
    const early = await app1.app.managedPoll.tick()
    assert.equal(early.rateLimited, 1)
    assert.equal(readState(fx.ghStatePath).rateLimitedAttempts, attemptsAfterLimit, 'Retry-After 到期前不再打 GitHub')
    assert.equal(readState(fx.ghStatePath).reads, readsAtLimit)

    appendComment(fx.ghStatePath, 'bob', '限流期间评论 2', 2004, '2026-12-25T10:04:00Z')
    const clearedLimit = readState(fx.ghStatePath)
    clearedLimit.rateLimit = null
    writeState(fx.ghStatePath, clearedLimit)
    nowMs += 1_000
    const recovered = await app1.app.managedPoll.tick()
    assert.equal(recovered.rateLimited, 0)
    assert.deepEqual(recovered.events.filter(e => e.commentId).map(e => e.commentId), ['2003', '2004'])
    assert.deepEqual(receivedA.at(-1), ['2003', '2004'])
    assert.deepEqual(receivedB.at(-1), ['2003', '2004'])
    const settled = await app1.app.managedPoll.tick()
    assert.equal(settled.changed, 0, '恢复后不重复投递')
  } finally {
    for (const dispose of servers.reverse()) { try { dispose() } catch { /* cleanup */ } }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
test('真实注册入口错账号失败关闭：expectedLogin 不匹配保留原游标，恢复后只投递一次', async () => {
  const fx = setupFixture()
  const oldPath = process.env.PATH
  const oldState = process.env.HIVE_FAKE_GH_STATE
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitSystem = process.env.GIT_CONFIG_SYSTEM
  const servers = []
  try {
    process.env.PATH = fx.binDir + path.delimiter + oldPath
    process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    const first = await boot(fx.stateDir)
    servers.push(first.dispose)
    const initial = await first.app.managedPoll.tick()
    assert.equal(initial.baseline, 1)
    const pollFile = path.join(fx.stateDir, 'managed-poll.json')
    const beforeTarget = readState(pollFile).targets[REF.key]
    const beforeIntake = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF)
    assert.equal(beforeTarget.seenComments['103'], undefined)
    const gh = readState(fx.ghStatePath)
    gh.viewer = 'mallory'
    gh.issues[REF.key].comments.push({ id: 103, author: 'bob', body: '新补充：账号不匹配时不应推进。', url: 'https://github.com/acme/example/issues/1#issuecomment-103', createdAt: '2026-12-25T09:01:00Z' })
    writeState(fx.ghStatePath, gh)
    const failed = await first.app.managedPoll.tick()
    assert.equal(failed.errors, 1)
    assert.equal(failed.changed, 0)
    assert.equal(failed.checked, 0)
    const afterTarget = readState(pollFile).targets[REF.key]
    assert.deepEqual(afterTarget.seenComments, beforeTarget.seenComments, '错账号不推进评论游标')
    assert.equal(afterTarget.seenComments['103'], undefined)
    assert.match(afterTarget.lastError, /comments-read-failed.*(?:ACCOUNT_ROUTE_MISMATCH|账号.*不一致)/)
    assert.equal(readState(pollFile).changes.length, 0)
    const afterIntake = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(REF)
    assert.deepEqual(afterIntake.activity, beforeIntake.activity, '错账号不追加虚假审核流水')
    assert.deepEqual(afterIntake.externalReview, beforeIntake.externalReview)

    const restored = readState(fx.ghStatePath)
    restored.viewer = 'alice'
    writeState(fx.ghStatePath, restored)
    const recovered = await first.app.managedPoll.tick()
    assert.equal(recovered.errors, 0)
    assert.equal(recovered.changed, 1)
    assert.deepEqual(recovered.events.map(event => event.commentId), ['103'])
    const finalTarget = readState(pollFile).targets[REF.key]
    assert.equal(finalTarget.lastError, null)
    assert.ok(finalTarget.seenComments['103'])
  } finally {
    for (const dispose of servers.reverse()) { try { dispose() } catch { /* cleanup */ } }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
