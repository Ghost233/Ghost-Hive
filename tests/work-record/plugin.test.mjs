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

function boot(stateDir, config = {}, overrides = {}) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: overrides.workspaceRegistry ?? {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx) }
  apply(ctx, { stateDir, ...config })
  return name => captured.find(item => item.name === name)
}

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  "const stateFile = process.env.HIVE_FAKE_GH_STATE",
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "if (args[0] === 'api' && args.includes('user')) { process.stdout.write(state.viewer + '\\n'); process.exit(0) }",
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
  '  save()',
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
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  const issueUrl = number => `https://github.com/acme/example/issues/${number}`
  const ghState = {
    viewer: 'alice', nextId: 1000, writes: 0,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: {
      [REF.key]: { number: 1, url: issueUrl(1), title: '测试工单一', locked: false, body: '原单正文：不得修改。', comments: [{ id: 100, author: 'alice', body: '人工备注：同账号手写。', url: issueUrl(1) + '#issuecomment-100', createdAt: '2026-12-25T08:00:00Z' }, { id: 101, author: 'bob', body: '外部讨论。', url: issueUrl(1) + '#issuecomment-101', createdAt: '2026-12-25T08:00:00Z' }] },
      [REF2.key]: { number: 2, url: issueUrl(2), title: '测试工单二', locked: false, body: '原单二正文。', comments: [] },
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
  for (const ref of [parseIssueReference('acme/example#1'), parseIssueReference('acme/example#2')]) {
    intakes.takeOver({ space, ref, issue: { url: issueUrl(ref.number), title: '工单 ' + ref.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-25T00:00:00Z' }, sessionId: 'main-1', startRequested: true })
  }
  const workspaceRegistry = { get(id) { return id === 'ws-1' ? { id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1'] } : undefined } }
  const executionStore = { getByIssue(repoKey, number) { return number === 1 || number === 2 ? { id: 'exec-' + number, spaceId: created.id, repoKey, number, issueKey: repoKey + '#' + number, sessionId: 'exec-' + number, status: 'active', manualGate: null, worktreePath: path.join(root, 'wt-' + number), seats: [{ id: 'seat-' + number, status: 'held' }] } : undefined } }
  return { root, stateDir, wsDir, binDir, ghStatePath, ghState, workspaceRegistry, executionStore }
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
