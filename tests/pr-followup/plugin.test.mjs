import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openExecutionPrStore } from '../../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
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

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const PINNED_AT = '2026-12-26T00:00:00Z'
const PR_URL = 'https://github.com/acme/example/pull/7'

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  "const stateFile = process.env.HIVE_FAKE_GH_STATE",
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const out = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))",
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "if (args[0] === 'api' && args.includes('user')) { out(state.viewer + '\\n'); process.exit(0) }",
  "if (args[0] === 'api') {",
  "  const rawEndpoint = String(args.find(value => value.startsWith('repos/')) ?? '')",
  '  const endpoint = rawEndpoint.split(\'?\')[0]',
  "  const parts = endpoint.slice(6).split('/')",
  "  const slug = parts.slice(0, 2).join('/')",
  "  const tail = parts.slice(2).join('/')",
  '  const repo = state.repos[slug]',
  '  if (!repo) process.exit(4)',
  "  if (tail === '') { out(repo); process.exit(0) }",
  "  const pages = all => { const perPage = 100; const result = []; for (let offset = 0; offset < all.length; offset += perPage) result.push(all.slice(offset, offset + perPage)); if (result.length === 0) result.push([]); return result }",
  "  let match = /^pulls\\/(\\d+)$/.exec(tail)",
  '  if (match) {',
  "    const pr = state.pulls[slug + '#' + Number(match[1])]",
  '    if (!pr) process.exit(4)',
  '    state.reads = (state.reads ?? 0) + 1',
  '    out(pr)',
  '    process.exit(0)',
  '  }',
  "  match = /^pulls\\/(\\d+)\\/(comments|reviews)$/.exec(tail)",
  '  if (match) {',
  "    const list = match[2] === 'comments' ? state.pullComments[slug + '#' + Number(match[1])] : state.pullReviews[slug + '#' + Number(match[1])]",
  '    state.reads = (state.reads ?? 0) + 1',
  '    out(pages(list ?? []))',
  '    process.exit(0)',
  '  }',
  "  match = /^issues\\/(\\d+)\\/comments$/.exec(tail)",
  '  if (match) {',
  "    const key = 'github.com/' + slug + '#' + Number(match[1])",
  "    const list = state.prIssueComments?.[key] ?? state.issues[key]?.comments?.map(c => ({ id: Number(String(c.url).split('#issuecomment-')[1]), html_url: c.url, user: c.author ? { login: c.author } : null, body: c.body, created_at: c.createdAt, updated_at: c.createdAt })) ?? []",
  '    state.reads = (state.reads ?? 0) + 1',
  '    out(pages(list))',
  '    process.exit(0)',
  '  }',
  "  const eventsMatch = /^issues\\/(\\d+)\\/events(?:\\?.*)?$/.exec(tail)",
  '  if (eventsMatch) {',
  "    const key = 'github.com/' + slug + '#' + Number(eventsMatch[1])",
  '    state.reads = (state.reads ?? 0) + 1',
  '    out([state.events?.[key] ?? []])',
  '    process.exit(0)',
  '  }',
  "  const issueMatch = /^issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  '  if (!issueMatch) process.exit(2)',
  '  const number = Number(issueMatch[1])',
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  '  if (!issue) process.exit(4)',
  '  if (issueMatch[2]) {',
  '    const all = issue.comments.map(c => ({ id: Number(String(c.url).split("#issuecomment-")[1]), html_url: c.url, user: c.author ? { login: c.author } : null, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }))',
  '    state.reads = (state.reads ?? 0) + 1',
  '    out(pages(all))',
  '    process.exit(0)',
  '  }',
  '  state.reads = (state.reads ?? 0) + 1',
  "  out({ number, url: 'https://api.github.com/repos/' + slug + '/issues/' + number, html_url: issue.url, state: issue.state === 'CLOSED' ? 'closed' : 'open', title: issue.title, locked: false, body: issue.body, comments: issue.comments.length })",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'issue' && args[1] === 'view') {",
  '  const number = Number(args[2])',
  "  const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\\.com\\//, '')",
  "  const issue = state.issues['github.com/' + slug + '#' + number]",
  '  if (!issue) process.exit(4)',
  '  state.reads = (state.reads ?? 0) + 1',
  "  out({ number, title: issue.title, body: issue.body, state: issue.state === 'CLOSED' ? 'CLOSED' : 'OPEN', labels: [], url: issue.url, author: { login: issue.author || 'bob' }, updatedAt: issue.updatedAt || '2026-12-25T08:00:00Z', closedAt: issue.closedAt || null, subIssues: { nodes: [], totalCount: 0 }, parent: null, blockedBy: { nodes: [], totalCount: 0 } })",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'issue' && args[1] === 'comment') { state.writes += 1; save(); process.exit(3) }",
  'process.exit(2)',
].join('\n')

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-pr-followup-plugin-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const worktreeDir = path.join(root, 'worktree')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(worktreeDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  const issueUrl = 'https://github.com/acme/example/issues/1'
  const ghState = {
    viewer: 'alice', writes: 0, reads: 0,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: { [REF.key]: { number: 1, url: issueUrl, title: '测试工单', author: 'bob', state: 'OPEN', body: '原单正文：不得修改。', updatedAt: '2026-12-25T08:00:00Z', closedAt: null, comments: [] } },
    events: {},
    pulls: {
      'acme/example#7': {
        number: 7, html_url: PR_URL, state: 'open', merged: false, merge_commit_sha: null, merged_at: null, closed_at: null,
        head: { ref: 'issue/1', sha: SHA_A, repo: { full_name: 'acme/example' } }, base: { ref: 'integration/1', sha: 'e'.repeat(40), repo: { full_name: 'acme/example' } },
      },
    },
    pullComments: {
      'acme/example#7': [
        { id: 900, html_url: PR_URL + '#discussion_r900', user: { login: 'bob' }, body: '旧候选历史评论', commit_id: SHA_A, original_commit_id: SHA_A, path: 'src/old.js', line: 1, created_at: '2026-12-25T08:10:00Z', updated_at: '2026-12-25T08:10:00Z' },
        { id: 901, html_url: PR_URL + '#discussion_r901', user: { login: 'bob' }, body: '插件假 gh：请修复边界条件', commit_id: SHA_A, original_commit_id: SHA_A, path: 'src/x.js', line: 3, created_at: '2026-12-26T00:10:00Z', updated_at: '2026-12-26T00:10:00Z' },
        { id: 903, html_url: PR_URL + '#discussion_r903', user: { login: 'bob' }, body: '旧候选意见', commit_id: SHA_B, original_commit_id: SHA_B, path: 'src/y.js', line: 2, created_at: '2026-12-26T00:12:00Z', updated_at: '2026-12-26T00:12:00Z' },
      ],
    },
    pullReviews: {
      'acme/example#7': [
        { id: 902, html_url: PR_URL + '#pullrequestreview-902', user: { login: 'carol' }, body: '请补充测试证据', state: 'CHANGES_REQUESTED', commit_id: SHA_A, submitted_at: '2026-12-26T00:11:00Z' },
      ],
    },
    prIssueComments: {},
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
  intakes.takeOver({ space, ref: parseIssueReference('acme/example#1'), issue: { url: issueUrl, title: '测试工单', state: 'OPEN', labels: [], body: '原单正文：不得修改。', bodyTruncated: false, updatedAt: '2026-12-25T08:00:00Z' }, sessionId: 'main-1', startRequested: true })
  const intake = intakes.getTakeover(parseIssueReference('acme/example#1'))
  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))
  const acquired = executions.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: created.id, issueKey: REF.key } }).record
  const execution = executions.update(acquired.id, next => {
    next.status = 'active'
    next.worktreePath = worktreeDir
    next.branch = 'issue/1'
    next.baseCommit = 'e'.repeat(40)
    next.sessionId = 'exec-1'
    next.originalSessionId = 'exec-1'
    next.sessions = [{ sessionId: 'exec-1', replaces: null, reason: 'initial', at: PINNED_AT }]
  })
  const prStore = openExecutionPrStore(path.join(stateDir, 'execution-prs.json'))
  const pending = prStore.register({
    spaceId: created.id, issueKey: REF.key, repoKey: 'github.com/acme/example', host: 'github.com', owner: 'acme', repo: 'example', number: 1,
    executionId: execution.id, reviewId: 'review-1', iterationId: 'iteration-1', worktreePath: worktreeDir, branch: 'issue/1', baseBranch: 'integration/1', candidateCommit: SHA_A, title: '执行 PR', body: 'body',
  }).record
  prStore.update(pending.id, next => {
    next.status = 'created'
    next.createdAt = PINNED_AT
    next.attempts = 1
    next.pr = { number: 7, url: PR_URL }
    next.verification = { number: 7, url: PR_URL, headSha: SHA_A, baseRefName: 'integration/1', headRefName: 'issue/1', baseRepo: 'acme/example', headRepo: 'acme/example', readAt: '2026-12-26T00:00:01Z' }
  })
  return { root, stateDir, wsDir, worktreeDir, binDir, ghPath, ghStatePath, spaceId: created.id }
}

function boot(stateDir, prompts, config = {}, runtime = {}) {
  const captured = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessions: { get: () => ({ snapshotEvents: () => [] }) }, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
    sessionController: {
      prompt: runtime.prompt ?? (async request => { prompts.push({ requestId: request.requestId, sessionId: request.sessionId, text: request.content?.[0]?.text ?? '' }); return { accepted: true } }),
      events: runtime.events ?? (async () => ({ records: [], hasMore: false })),
      state: runtime.state ?? (async () => ({ queue: [], running: false, pendingInput: null })),
    },
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: factory => { if (typeof factory === 'function') { const result = factory(); if (typeof result === 'function') disposers.push(result) } },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const app = apply(ctx, { stateDir, pollIntervalMs: 1_500_000, pollStartupDelayMs: 1_500_000, ...config })
  return { app, prompts, dispose: () => { for (const fn of disposers.reverse()) fn() } }
}

const readState = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const writeState = (file, state) => fs.writeFileSync(file, JSON.stringify(state, null, 2))

test('真实注册入口与 fake gh：轮询只向当前执行者投递有效 PR 审查意见一次，合入只登记待核验转交，重启不重发', async () => {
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
    const prompts = []
    const first = boot(fx.stateDir, prompts)
    servers.push(first.dispose)
    assert.ok(first.app.prFollowup, '真实注册入口暴露同一 PR 跟进服务')
    let summary = await first.app.managedPoll.tick()
    assert.equal(summary.errors, 0, JSON.stringify(summary))
    assert.ok(summary.prFollowup, 'PR 跟进随 #137 受管轮询同一 tick 执行')
    assert.equal(summary.prFollowup.notificationsSent, 2)
    assert.equal(prompts.length, 2)
    assert.deepEqual(prompts.map(item => item.sessionId), ['exec-1', 'exec-1'])
    assert.match(prompts[0].text, /HIVE-PR-FOLLOWUP/)
    assert.match(prompts[0].text, /插件假 gh：请修复边界条件/)
    assert.match(prompts[0].text, /pull\/7/)
    assert.match(prompts[0].text, /外部不可信/)
    assert.match(prompts[1].text, /请补充测试证据/)
    assert.equal(new Set(prompts.map(item => item.requestId)).size, 2)
    assert.equal(readState(fx.ghStatePath).writes, 0, '只读 PR 跟进不写 GitHub')
    let ledger = readState(path.join(fx.stateDir, 'pr-followup.json'))
    assert.equal(ledger.watches['github.com/acme/example/pull/7'].lastOutcome, 'open-verified')
    assert.equal(Object.values(ledger.events).find(event => event.externalId === '901').status, 'notified')
    assert.equal(Object.values(ledger.events).find(event => event.externalId === '900').status, 'baseline')
    assert.equal(Object.values(ledger.events).find(event => event.externalId === '903').status, 'ignored-old-candidate')
    // Same remote events arriving again must not send a second native prompt.
    summary = await first.app.managedPoll.tick()
    assert.equal(summary.prFollowup.notificationsSent, 0)
    assert.equal(prompts.length, 2)
    // Restart through the same real registration entry: persisted seen keys still dedupe.
    const second = boot(fx.stateDir, prompts)
    servers.push(second.dispose)
    summary = await second.app.managedPoll.tick()
    assert.equal(summary.prFollowup.notificationsSent, 0)
    assert.equal(prompts.length, 2)
    // The repository-bound account is the human user too: their own review comment must be delivered.
    const own = readState(fx.ghStatePath)
    own.pullComments['acme/example#7'].push({ id: 906, html_url: PR_URL + '#discussion_r906', user: { login: 'alice' }, body: '同账号用户本人审查意见', commit_id: SHA_A, original_commit_id: SHA_A, path: 'src/x.js', line: 4, created_at: '2026-12-26T00:18:00Z', updated_at: '2026-12-26T00:18:00Z' })
    writeState(fx.ghStatePath, own)
    summary = await second.app.managedPoll.tick()
    assert.equal(summary.prFollowup.notificationsSent, 1)
    assert.equal(prompts.length, 3)
    assert.equal(prompts[2].sessionId, 'exec-1')
    assert.match(prompts[2].text, /同账号用户本人审查意见/)
    assert.match(prompts[2].text, /作者：alice/)
    // A later human comment on the current candidate is delivered once.
    const gh = readState(fx.ghStatePath)
    gh.pullComments['acme/example#7'].push({ id: 904, html_url: PR_URL + '#discussion_r904', user: { login: 'dave' }, body: '新意见：补一个回归测试', commit_id: SHA_A, original_commit_id: SHA_A, path: 'src/x.js', line: 8, created_at: '2026-12-26T00:20:00Z', updated_at: '2026-12-26T00:20:00Z' })
    writeState(fx.ghStatePath, gh)
    summary = await second.app.managedPoll.tick()
    assert.equal(summary.prFollowup.notificationsSent, 1)
    assert.equal(prompts.length, 4)
    assert.match(prompts[3].text, /新意见：补一个回归测试/)
    // Remote merge becomes a pending-verification handoff only; no native prompt, GitHub write, close or delivery claim.
    const merged = readState(fx.ghStatePath)
    merged.pulls['acme/example#7'].state = 'closed'
    merged.pulls['acme/example#7'].merged = true
    merged.pulls['acme/example#7'].merged_at = '2026-12-26T00:30:00Z'
    merged.pulls['acme/example#7'].merge_commit_sha = 'c'.repeat(40)
    merged.pullComments['acme/example#7'].push({ id: 905, html_url: PR_URL + '#discussion_r905', user: { login: 'bob' }, body: '合并后评论不应再送修', commit_id: SHA_A, original_commit_id: SHA_A, path: 'src/x.js', line: 1, created_at: '2026-12-26T00:31:00Z', updated_at: '2026-12-26T00:31:00Z' })
    writeState(fx.ghStatePath, merged)
    summary = await second.app.managedPoll.tick()
    assert.equal(summary.prFollowup.notificationsSent, 0)
    assert.equal(summary.prFollowup.handoffs.length, 1)
    assert.equal(summary.prFollowup.handoffs[0].state, 'pending-verification')
    assert.equal(summary.prFollowup.handoffs[0].targetFlow, 'integration-settle')
    assert.equal(prompts.length, 4)
    assert.equal(readState(fx.ghStatePath).writes, 0)
    ledger = readState(path.join(fx.stateDir, 'pr-followup.json'))
    const handoffs = Object.values(ledger.handoffs)
    assert.equal(handoffs.length, 1)
    assert.equal(handoffs[0].state, 'pending-verification')
    assert.equal(handoffs[0].mergeCommitSha, 'c'.repeat(40))
    assert.equal(handoffs[0].confirmedAt, null)
    assert.equal(ledger.watches['github.com/acme/example/pull/7'].lastOutcome, 'merge-handoff-pending-verification')
    assert.equal(Object.values(ledger.events).some(event => event.status === 'notified' && event.externalId === '905'), false, '合并后评论不投递')
    summary = await second.app.managedPoll.tick()
    assert.equal(summary.prFollowup.handoffs.length, 0, '重复合并事件不重复登记转交')
    assert.equal(Object.keys(readState(path.join(fx.stateDir, 'pr-followup.json')).handoffs).length, 1)
    assert.equal(readState(fx.ghStatePath).issues[REF.key].state, 'OPEN', 'PR 跟进从不关闭工单')
  } finally {
    for (const dispose of servers.reverse()) { try { dispose() } catch { /* cleanup */ } }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('真实注册入口：投递回执不明时经原生 probeRequest 查队列确认，转 notified 零重发', async () => {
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
    const gh = readState(fx.ghStatePath)
    gh.pullComments['acme/example#7'] = gh.pullComments['acme/example#7'].filter(item => item.id === 901)
    gh.pullReviews['acme/example#7'] = []
    writeState(fx.ghStatePath, gh)
    const prompts = []
    const runtime = { queue: [], failOnce: true, eventsRead: 0, stateRead: 0, promptsSent: 0, failedId: null }
    const first = boot(fx.stateDir, prompts, {}, {
      prompt: async request => {
        runtime.promptsSent += 1
        if (runtime.failOnce) {
          runtime.failOnce = false
          runtime.failedId = request.requestId
          runtime.queue.push({ rpcId: request.requestId })
          throw new Error('native response lost after enqueue')
        }
        return { accepted: true }
      },
      events: async () => { runtime.eventsRead += 1; return { records: [], hasMore: false } },
      state: async () => { runtime.stateRead += 1; return { queue: runtime.queue, running: false, pendingInput: null } },
    })
    servers.push(first.dispose)
    let summary = await first.app.managedPoll.tick()
    assert.equal(summary.errors, 0, JSON.stringify(summary))
    assert.equal(summary.prFollowup.notificationsSent, 0)
    assert.equal(runtime.promptsSent, 1)
    let ledger = readState(path.join(fx.stateDir, 'pr-followup.json'))
    let event = Object.values(ledger.events).find(item => item.externalId === '901')
    assert.equal(event.status, 'unconfirmed')
    assert.equal(event.deliveryId, runtime.failedId)
    // Next tick probes native log/queue: the same deliveryId is in the queue, so notified without resending.
    summary = await first.app.managedPoll.tick()
    assert.equal(summary.prFollowup.notificationsSent, 0)
    assert.equal(runtime.promptsSent, 1, '原生探测确认后不得重发')
    assert.ok(runtime.stateRead >= 1)
    assert.ok(runtime.eventsRead >= 1)
    ledger = readState(path.join(fx.stateDir, 'pr-followup.json'))
    event = Object.values(ledger.events).find(item => item.externalId === '901')
    assert.equal(event.status, 'notified')
    assert.equal(event.attempts.at(-1).outcome, 'observed')
    summary = await first.app.managedPoll.tick()
    assert.equal(runtime.promptsSent, 1)
    assert.equal(summary.prFollowup.notificationsSent, 0)
  } finally {
    for (const dispose of servers.reverse()) { try { dispose() } catch { /* cleanup */ } }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    if (oldState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = oldState
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = oldGitSystem
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
