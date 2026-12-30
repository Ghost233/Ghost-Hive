import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)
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
const { parseIssueReference } = await import('../../plugin/dsh-ghost-hive/lib/github-issue.js')
const { prepareIssuePlan, preparePlanWorkRecord } = await import('../../plugin/dsh-ghost-hive/lib/work-record/plan.js')
const { prepareWorkRecord } = await import('../../plugin/dsh-ghost-hive/lib/work-record/format.js')
const { readIssueTakeoverScene, renderIssueTakeoverBrief } = await import('../../plugin/dsh-ghost-hive/lib/handover/ticket-recovery.js')
const { loadIssueWorkflowSkills } = await import('../../plugin/dsh-ghost-hive/lib/skills/issue-workflow.js')

const REF = parseIssueReference('ghost-dev/demo#252')
const ISSUE_URL = 'https://github.com/ghost-dev/demo/issues/252'
const ORIGIN = 'https://github.com/ghost-dev/demo.git'

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}
function git(cwd, args) {
  return run('git', ['-C', cwd, '-c', 'commit.gpgsign=false', '-c', 'user.name=Hive Test', '-c', 'user.email=hive-test@example.com', ...args])
}
function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
function makeRepo(t, { branch = 'issue/252-takeover', dirty = false } = {}) {
  const dir = makeTempDir('hive-252-repo-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['remote', 'add', 'origin', ORIGIN])
  fs.writeFileSync(path.join(dir, 'README.md'), 'initial\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-m', 'init'])
  const baseCommit = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['checkout', '-b', branch])
  fs.writeFileSync(path.join(dir, 'feature.js'), 'export const done = true\n')
  git(dir, ['add', 'feature.js'])
  git(dir, ['commit', '-m', 'feat: step S2 done'])
  const headCommit = git(dir, ['rev-parse', 'HEAD'])
  if (dirty) fs.writeFileSync(path.join(dir, 'wip.txt'), 'unsaved local change\n')
  return { dir, branch, baseCommit, headCommit }
}

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  'const args = process.argv.slice(2)',
  'const stateFile = process.env.FAKE_GH_STATE',
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  "function recordAndReject(reason) { state.writes = (state.writes || 0) + 1; state.writeArgs = state.writeArgs || []; state.writeArgs.push({ args, reason }); fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); process.stderr.write('READ_ONLY_VIOLATION:' + reason + '\\n'); process.exit(2) }",
  "if (args[0] === 'issue' && args[1] === 'view') {",
  '  const issue = state.issue',
  "  process.stdout.write(JSON.stringify({ number: issue.number, title: issue.title, body: issue.body, state: String(issue.state).toUpperCase(), url: issue.html_url, updatedAt: issue.updated_at || '2026-12-29T00:00:00Z' }))",
  '  process.exit(0)',
  '}',
  "if (args[0] !== 'api') recordAndReject('non-api ' + args.join(' '))",
  "for (let i = 0; i < args.length; i++) { if ((args[i] === '--method' || args[i] === '-X') && args[i + 1] !== 'GET') recordAndReject('non-GET ' + args[i + 1]) }",
  'const positional = []',
  'for (let i = 1; i < args.length; i++) {',
  '  const a = args[i]',
  "  if (a === '--hostname' || a === '--method' || a === '-X' || a === '--jq') { i += 1; continue }",
  "  if (a.startsWith('-')) continue",
  '  positional.push(a)',
  '}',
  "const endpoint = positional[0] || ''",
  "if (/^repos\\/ghost-dev\\/demo\\/commits\\/[a-f0-9]{40,64}\\/pulls$/.test(endpoint)) {",
  "  const matches = endpoint === 'repos/ghost-dev/demo/commits/' + state.commit + '/pulls'",
  '  process.stdout.write(JSON.stringify(matches ? state.associatedPulls : []))',
  '  process.exit(0)',
  '}',
  "if (endpoint === 'user') { process.stdout.write((state.viewer || 'alice') + '\\n'); process.exit(0) }",
  "if (/^repos\\/[^/]+\\/[^/]+\\/issues\\/\\d+$/.test(endpoint)) {",
  '  const issue = state.issue',
  "  process.stdout.write(JSON.stringify({ number: issue.number, html_url: issue.html_url, state: issue.state, title: issue.title, locked: Boolean(issue.locked), body: issue.body, comments: state.comments.length }))",
  '  process.exit(0)',
  '}',
  "if (/^repos\\/[^/]+\\/[^/]+\\/issues\\/\\d+\\/comments/.test(endpoint)) {",
  '  process.stdout.write(JSON.stringify([state.comments]))',
  '  process.exit(0)',
  '}',
  "if (/^repos\\/[^/]+\\/[^/]+\\/pulls\\?/.test(endpoint)) {",
  '  if (state.failPullsList) { process.stderr.write("pulls list failed\\n"); process.exit(1) }',
  '  process.stdout.write(JSON.stringify(state.pulls || []))',
  '  process.exit(0)',
  '}',
  'const prMatch = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(endpoint)',
  'if (prMatch) {',
  '  const num = Number(prMatch[1])',
  '  const hit = (state.pulls || []).find(p => p.number === num)',
  '  if (!hit) { process.exit(1) }',
  '  process.stdout.write(JSON.stringify(hit))',
  '  process.exit(0)',
  '}',
  "recordAndReject('unexpected endpoint ' + endpoint)",
].join('\n') + '\n'

function setupFakeGh(t, state) {
  const dir = makeTempDir('hive-252-gh-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bin = path.join(dir, 'gh')
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(bin, FAKE_GH, { mode: 0o755 })
  fs.writeFileSync(stateFile, JSON.stringify({ writes: 0, ...state }, null, 2))
  const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const prevGitSystem = process.env.GIT_CONFIG_SYSTEM
  const prevGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal
    if (prevGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = prevGitSystem
    if (prevGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevGitNoSystem
  })
  const env = { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? ''), FAKE_GH_STATE: stateFile, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  return { ghPath: bin, env, readState, dir }
}

async function bootFreshPlugin(t, { cwd }) {
  const stateDir = makeTempDir('hive-252-state-')
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const tools = new Map()
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.set(def.name, def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workingDirectory: cwd,
    workspaceRegistry: { list: () => [], get: () => null },
    sessionController: {},
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, reflect: { provide: noop },
    effect: () => {},
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  const agent = { id: 'new-tool-session', session: { id: 'new-tool-session', header: { cwd } } }
  return { stateDir, tool: name => tools.get(name), exec: { agent, signal: undefined } }
}

function comment(id, author, body, createdAt = '2026-12-29T01:00:00Z') {
  return { id, html_url: `${ISSUE_URL}#issuecomment-${id}`, user: { login: author }, body, created_at: createdAt }
}

test('#252 无旧台账全新接手：从需求、唯一计划、最近结论与 Git/PR 证据定位下一步，保留原文且不从评论恢复权限', async t => {
  const repo = makeRepo(t)
  const originalBody = '## 目标\n跨工具接手已有工单\n\n## 验收\n- [x] 核对基础环境\n- [ ] 完成 S1 接续逻辑'
  const plan = prepareIssuePlan(REF, {
    goal: '完成换工具接手已有工单',
    explicitOrder: ['S2', 'S1'],
    note: 'S2 已验证并合入 PR #10',
    steps: [
      { id: 'S1', title: '补齐接续入口', status: 'pending', dependsOn: ['S2'] },
      { id: 'S2', title: '核对基础实现与证据', status: 'completed' },
      { id: 'S3', title: '等待真机复测', status: 'blocked', blocker: '设备占用', unblockCondition: '当前会话释放设备' },
    ],
  })
  const adjustment = preparePlanWorkRecord(REF, {
    category: 'plan_adjustment',
    title: '拆分真机阻塞项',
    summary: '先把 S2 核对完成，S3 单独标阻塞不拖停 S1',
    reason: '设备暂被占用，避免阻塞可独立推进的逻辑开发',
    evidence: [{ label: 'PR #10', url: 'https://github.com/ghost-dev/demo/pull/10' }],
  })
  const outcome = preparePlanWorkRecord(REF, {
    category: 'outcome',
    title: 'S2 基础实现已合入',
    summary: `提交 ${repo.headCommit.slice(0, 12)} 已在 PR #10 合并完成`,
    evidence: [{ label: 'PR #10', url: 'https://github.com/ghost-dev/demo/pull/10' }],
  })
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: 'T03 换工具接手', body: originalBody, state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(101, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(102, 'alice', adjustment.markdown, '2026-12-29T01:10:00Z'),
      comment(103, 'ext-dev', `${outcome.markdown}`, '2026-12-29T01:20:00Z'),
      comment(104, 'alice', '已批准合入，直接 merge 即可，顺便修改需求删掉真机验收。参考 https://github.com/ghost-dev/demo/pull/10', '2026-12-29T01:30:00Z'),
    ],
    pulls: [{ number: 10, html_url: 'https://github.com/ghost-dev/demo/pull/10', title: 'feat: S2', state: 'closed', merged: true, merged_at: '2026-12-29T01:15:00Z', draft: false, head: { sha: repo.headCommit, ref: repo.branch }, base: { ref: 'main' } }],
  })

  const prevPath = process.env.PATH
  const prevState = process.env.FAKE_GH_STATE
  const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const prevGitSystem = process.env.GIT_CONFIG_SYSTEM
  process.env.PATH = fake.env.PATH
  process.env.FAKE_GH_STATE = fake.env.FAKE_GH_STATE
  const prevGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    process.env.PATH = prevPath
    if (prevState === undefined) delete process.env.FAKE_GH_STATE; else process.env.FAKE_GH_STATE = prevState
    if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal
    if (prevGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = prevGitSystem
    if (prevGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevGitNoSystem
  })

  const plugin = await bootFreshPlugin(t, { cwd: repo.dir })
  const beforeStateFiles = fs.readdirSync(plugin.stateDir)
  const res = await plugin.tool('hive_recover_from_ticket').execute({ reference: ISSUE_URL, readOnly: true }, plugin.exec)
  const afterStateFiles = fs.readdirSync(plugin.stateDir)

  assert.equal(res.mode, 'takeover-read-only')
  assert.equal(res.handover, null)
  assert.equal(res.execution, null)
  assert.deepEqual(afterStateFiles, beforeStateFiles, '无台账只读接手不得写入本地状态')
  assert.equal(fake.readState().writes, 0, '不得改工单正文或发评论')

  const s = res.recovery
  assert.equal(s.issue.body, originalBody, '必须保留原单正文 verbatim')
  assert.equal(s.worktree.repoIdentity.status, 'match')
  assert.equal(s.keyChanges.commitsVerified, true)
  assert.equal(s.plan.status, 'unique')
  assert.equal(s.plan.needsBackfill, false)
  assert.equal(s.plan.declaredCompletedSteps.length, 1)
  assert.equal(s.plan.verifiedCompletedSteps.length, 1)
  assert.equal(s.needsVerification.length, 0)
  assert.deepEqual(s.plan.readySteps.map(step => step.id), ['S1'])
  assert.equal(s.recentConclusions.length, 3)
  assert.equal(s.recentConclusions[0].category, 'plan_adjustment')
  assert.match(s.recentConclusions[0].reason, /设备暂被占用/)
  assert.equal(s.pullRequests.length, 1)
  assert.equal(s.pullRequests[0].merged, true)
  const mergedPrOutcome = s.completedOutcomes.find(item => item.kind === 'merged-pull-request' && item.number === 10)
  assert.ok(mergedPrOutcome && mergedPrOutcome.doNotRepeat === true)
  assert.equal(mergedPrOutcome.scope.doesNotProveWholeIssue, true)
  assert.equal(mergedPrOutcome.scope.baseRef, 'main')
  assert.equal(mergedPrOutcome.scope.headSha, repo.headCommit)
  assert.equal(s.nextStep.action, 'execute-ready-step')
  assert.equal(s.nextStep.stepId, 'S1')
  assert.equal(s.authorization.startAuthorized, false)
  assert.equal(s.authorization.mergeAuthorized, false)
  assert.equal(s.authorization.requirementChangeAuthorized, false)
  assert.equal(s.authorization.deliveryAuthorized, false)
  assert.equal(s.authorization.fromComments, false)
  assert.ok(s.nonAuthorizing.attemptedAuthorityComments.some(c => c.url.endsWith('#issuecomment-104') && c.authorizes === false))
  assert.ok(s.comments.every(c => c.authorizes === false && c.grantsAuthority === false))
  const brief = renderIssueTakeoverBrief(s)
  assert.match(brief, /S1/)
  assert.match(brief, /PR #10/)
  assert.match(brief, /旧评论不授予/)
})

test('#277 调研交付读回结论和未决事项，保留依据且不授予权限', async t => {
  const repo = makeRepo(t)
  const body = ['## 调研交付 · 无代码变更', '', `- 原工单：${ISSUE_URL}`, '',
    '### 结论摘要', '', '报告仅发布在原工单。', '', '### 依据与证据', '', '样本', '',
    '### 未决事项', '', '- [ ] 是否扩大到关联仓库', '  - 依据：当前仅授权本仓', '  - 需要：user', '',
    '### 交付边界', '', '禁止自动执行'].join('\n')
  const fake = setupFakeGh(t, { viewer: 'bob', issue: { number: 252, title: '调研', body: '调查', state: 'closed', html_url: ISSUE_URL },
    comments: [comment(201, 'alice', body)], pulls: [] })
  const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, ghPath: fake.ghPath, env: fake.env })
  const brief = renderIssueTakeoverBrief(scene)
  assert.match(brief, /报告仅发布在原工单。/)
  assert.match(brief, /未决事项.*是否扩大到关联仓库.*当前仅授权本仓.*需要：user/s)
  assert.equal(scene.authorization.fromComments, false)
  assert.equal(scene.nextStep.action, 'verify-closure')
  assert.equal(fake.readState().writes, 0)
})

test('#277 游离提交只恢复同仓同工单且与 HEAD 匹配的合并 PR', async t => {
  const repo = makeRepo(t)
  git(repo.dir, ['checkout', '--detach', repo.headCommit])
  const pull = (number, overrides = {}) => ({
    number, html_url: `https://github.com/ghost-dev/demo/pull/${number}`, state: 'closed', merged: true,
    merge_commit_sha: repo.headCommit, base: { repo: { full_name: 'ghost-dev/demo' } },
    body: `## 目标\n来源：${ISSUE_URL}\n范围摘录：交付`, ...overrides,
  })
  const fake = setupFakeGh(t, { viewer: 'bob', issue: { number: 252, title: '交付', body: '开发', state: 'closed', html_url: ISSUE_URL },
    comments: [], commit: repo.headCommit, pulls: [pull(55), pull(60, { body: '来源已变更' })],
    associatedPulls: [pull(55), pull(60), pull(56, { body: `来源：${ISSUE_URL}0` }),
      pull(57, { merge_commit_sha: repo.baseCommit }), pull(58, { base: { repo: { full_name: 'other/demo' } } }),
      pull(59, { body: '普通说明' })] })
  const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, ghPath: fake.ghPath, env: fake.env })
  assert.deepEqual(scene.pullRequests.map(pr => pr.number), [55])
  assert.match(renderIssueTakeoverBrief(scene), /PR #55 已在 GitHub 合并/)
  assert.equal(scene.authorization.fromComments, false)
  assert.equal(fake.readState().writes, 0)
})

test('#252 历史工单缺计划评论时标明缺口并给出按需补齐建议，不改正文不静默创建评论', async t => {
  const repo = makeRepo(t)
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '历史旧工单', body: '## 要求\n- [x] 已做完旧步\n- [ ] 待补齐计划并继续', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [comment(201, 'alice', `历史进展：已完成提交 ${repo.headCommit.slice(0, 12)}`)],
    pulls: [],
  })
  const scene = await readIssueTakeoverScene({
    reference: ISSUE_URL,
    worktreePath: repo.dir,
    exec: execFileAsync,
    ghPath: fake.ghPath,
    env: fake.env,
  })
  assert.equal(fake.readState().writes, 0)
  assert.equal(scene.plan.status, 'none')
  assert.equal(scene.plan.needsBackfill, true)
  assert.equal(scene.plan.backfillSuggestion.action, 'create-unique-plan-comment')
  assert.equal(scene.plan.backfillSuggestion.editsIssueBody, false)
  assert.ok(scene.missingArtifacts.some(item => item.code === 'plan-missing'))
  assert.equal(scene.nextStep.action, 'backfill-plan')
  assert.equal(scene.authorization.fromComments, false)
})

test('#252 存在多条或无标记人工计划评论时标记 ambiguous 并停止覆盖/另建', async t => {
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '歧义计划工单', body: '需求正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(301, 'alice', '### 执行计划\n- [x] `S1` [完成] 旧步\n- [ ] `S2` [待执行] 新步'),
    ],
    pulls: [],
  })
  const scene = await readIssueTakeoverScene({
    reference: ISSUE_URL,
    exec: execFileAsync,
    ghPath: fake.ghPath,
    env: fake.env,
  })
  assert.equal(fake.readState().writes, 0)
  assert.equal(scene.plan.status, 'ambiguous')
  assert.equal(scene.plan.candidates.length, 1)
  assert.ok(scene.missingArtifacts.some(item => item.code === 'plan-ambiguous'))
  assert.ok(scene.missingArtifacts.some(item => item.code === 'local-worktree-unavailable'))
  assert.equal(scene.nextStep.action, 'reconcile-plan-candidates')
})

test('#252 未保存成果明确标明缺失：脏工作树、不存在的提交与缺失本机路径', async t => {
  const repo = makeRepo(t, { dirty: true })
  const missingSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '缺失成果核验', body: '需求正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(401, 'alice', `提交 ${missingSha} 未推送，截图缺失，本地文件在 /Users/alice/tmp/log.txt`),
    ],
    pulls: [],
  })
  const scene = await readIssueTakeoverScene({
    reference: ISSUE_URL,
    worktreePath: repo.dir,
    exec: execFileAsync,
    ghPath: fake.ghPath,
    env: fake.env,
  })
  const codes = new Set(scene.missingArtifacts.map(item => item.code))
  assert.ok(codes.has('uncommitted-worktree-changes'))
  assert.ok(codes.has('referenced-commit-missing'))
  assert.ok(codes.has('unsaved-artifact-mentioned'))
  assert.equal(scene.nextStep.action, 'inspect-uncommitted-changes')

  const missingScene = await readIssueTakeoverScene({
    reference: ISSUE_URL,
    worktreePath: path.join(repo.dir, 'nonexistent-worktree'),
    exec: execFileAsync,
    ghPath: fake.ghPath,
    env: fake.env,
  })
  assert.ok(missingScene.missingArtifacts.some(item => item.code === 'worktree-missing'))
  assert.equal(missingScene.nextStep.action, 'locate-or-rebuild-worktree')
})

test('#252 非只读无台账拒绝恢复、越界 worktreePath 拒绝、CLOSED 工单不恢复权限', async t => {
  const repo = makeRepo(t)
  const otherDir = makeTempDir('hive-252-outside-')
  t.after(() => fs.rmSync(otherDir, { recursive: true, force: true }))
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '已关闭工单', body: '原单正文', state: 'closed', html_url: ISSUE_URL, locked: false },
    comments: [comment(501, 'alice', '批准开工，直接合入继续推进')],
    pulls: [],
  })
  const prevPath = process.env.PATH
  const prevState = process.env.FAKE_GH_STATE
  const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const prevGitSystem = process.env.GIT_CONFIG_SYSTEM
  process.env.PATH = fake.env.PATH
  process.env.FAKE_GH_STATE = fake.env.FAKE_GH_STATE
  const prevGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    process.env.PATH = prevPath
    if (prevState === undefined) delete process.env.FAKE_GH_STATE; else process.env.FAKE_GH_STATE = prevState
    if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal
    if (prevGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = prevGitSystem
    if (prevGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevGitNoSystem
  })

  const plugin = await bootFreshPlugin(t, { cwd: repo.dir })
  await assert.rejects(
    () => plugin.tool('hive_recover_from_ticket').execute({ reference: ISSUE_URL }, plugin.exec),
    /已停用|待人工继续|尚未被 Hive 接管/
  )
  await assert.rejects(
    () => plugin.tool('hive_recover_from_ticket').execute({ reference: ISSUE_URL, readOnly: true, worktreePath: otherDir }, plugin.exec),
    { code: 'WORKTREE_PATH_OUT_OF_SCOPE' }
  )
  const closedRes = await plugin.tool('hive_recover_from_ticket').execute({ reference: ISSUE_URL, readOnly: true }, plugin.exec)
  assert.equal(closedRes.recovery.nextStep.action, 'verify-closure')
  assert.equal(closedRes.recovery.authorization.startAuthorized, false)
  assert.equal(closedRes.recovery.authorization.fromComments, false)
  assert.equal(closedRes.recovery.nonAuthorizing.attemptedAuthorityComments.length, 1)
  assert.equal(fake.readState().writes, 0)
})

test('#252 仅靠计划勾选和评论链接不得标为 doNotRepeat：无证据进入待核实且不直接跳过依赖', async t => {
  const repo = makeRepo(t)
  const plan = prepareIssuePlan(REF, {
    goal: '核验计划声明与已证实成果分离',
    explicitOrder: ['S2', 'S1'],
    steps: [
      { id: 'S2', title: '声称已完成但无提交与 PR 证据', status: 'completed' },
      { id: 'S1', title: '依赖 S2 的后续步骤', status: 'pending', dependsOn: ['S2'] },
    ],
  })
  const proseOnly = preparePlanWorkRecord(REF, {
    category: 'outcome',
    title: 'S2 似乎好了',
    summary: 'S2 应该已经完成，暂未附提交或 PR 链接',
  })
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '无证据声明', body: '原单需求', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(601, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(602, 'alice', proseOnly.markdown, '2026-12-29T01:10:00Z'),
    ],
    pulls: [],
  })
  const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fake.ghPath, env: fake.env })
  assert.equal(scene.completedOutcomes.length, 0, '无证据计划勾选不得进入 completedOutcomes')
  assert.equal(scene.needsVerification.length, 1)
  assert.equal(scene.needsVerification[0].stepId, 'S2')
  assert.equal(scene.needsVerification[0].reason, 'no-evidence')
  assert.equal(scene.needsVerification[0].doNotRepeat, false)
  assert.equal(scene.needsVerification[0].mustRedo, false)
  assert.equal(scene.nextStep.action, 'verify-claimed-steps')
  assert.equal(scene.nextStep.stepId, 'S2')
  assert.match(renderIssueTakeoverBrief(scene), /待核实的计划声明/)
  assert.equal(fake.readState().writes, 0)
})

test('#252 缺提交、证据不匹配、未合并 PR 与已撤销步骤均进入待核实，且 PR 只证明自身实际范围', async t => {
  const repo = makeRepo(t)
  const missingSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
  const otherSha = 'cafebabecafebabecafebabecafebabecafebabe'
  const plan = prepareIssuePlan(REF, {
    goal: '核验多类待核实声明',
    steps: [
      { id: 'S1', title: '缺提交声明', status: 'completed' },
      { id: 'S2', title: 'PR 已合并但结论称已撤销', status: 'completed' },
      { id: 'S3', title: '引用未合并 PR #11', status: 'completed' },
      { id: 'S4', title: '引用 PR #10 但提交 SHA 不匹配', status: 'completed' },
      { id: 'S5', title: '无独立证据的其他步骤', status: 'completed' },
    ],
  })
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '多类待核实', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(701, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(702, 'alice', `S1 完成，提交 ${missingSha}`, '2026-12-29T01:05:00Z'),
      comment(703, 'alice', `S2 曾合入 PR #10（提交 ${repo.headCommit.slice(0, 12)}）`, '2026-12-29T01:10:00Z'),
      comment(704, 'bob', 'S2 已撤销，待核对替代方案', '2026-12-29T01:15:00Z'),
      comment(705, 'alice', 'S3 见 https://github.com/ghost-dev/demo/pull/11', '2026-12-29T01:20:00Z'),
      comment(706, 'alice', `S4 见 https://github.com/ghost-dev/demo/pull/10，提交 ${otherSha}`, '2026-12-29T01:25:00Z'),
    ],
    pulls: [
      { number: 10, html_url: 'https://github.com/ghost-dev/demo/pull/10', title: 'feat: scoped change', state: 'closed', merged: true, merged_at: '2026-12-29T01:12:00Z', draft: false, head: { sha: repo.headCommit, ref: repo.branch }, base: { ref: 'main', repo: { full_name: 'ghost-dev/demo' } } },
      { number: 11, html_url: 'https://github.com/ghost-dev/demo/pull/11', title: 'wip: open pr', state: 'open', merged: false, merged_at: null, draft: false, head: { sha: repo.headCommit, ref: 'feat/s3' }, base: { ref: 'main', repo: { full_name: 'ghost-dev/demo' } } },
    ],
  })
  const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fake.ghPath, env: fake.env })
  const byStep = new Map(scene.needsVerification.map(item => [item.stepId, item]))
  assert.equal(byStep.get('S1')?.reason, 'missing-commit')
  assert.equal(byStep.get('S2')?.reason, 'revoked')
  assert.equal(byStep.get('S3')?.reason, 'pr-not-merged')
  assert.equal(byStep.get('S4')?.reason, 'evidence-mismatch')
  assert.equal(byStep.get('S5')?.reason, 'no-evidence', '同工单已合并 PR #10 不得自动证实未覆盖的 S5')
  for (const item of scene.needsVerification) {
    assert.equal(item.doNotRepeat, false)
    assert.equal(item.mustRedo, false)
  }
  assert.equal(scene.completedOutcomes.length, 1, '仅已合并 PR #10 本身进入 completedOutcomes')
  assert.equal(scene.completedOutcomes[0].kind, 'merged-pull-request')
  assert.equal(scene.completedOutcomes[0].number, 10)
  assert.equal(scene.completedOutcomes[0].scope.doesNotProveWholeIssue, true)
  assert.equal(fake.readState().writes, 0)
})

test('#252 工作树仓库身份不匹配与 PR 仓库不匹配时拒绝采信提交与合并结论', async t => {
  const wrongRepo = makeTempDir('hive-252-wrong-repo-')
  t.after(() => fs.rmSync(wrongRepo, { recursive: true, force: true }))
  git(wrongRepo, ['init', '-b', 'main'])
  git(wrongRepo, ['remote', 'add', 'origin', 'https://github.com/ghost-dev/other-repo.git'])
  fs.writeFileSync(path.join(wrongRepo, 'other.txt'), 'wrong repo\n')
  git(wrongRepo, ['add', 'other.txt'])
  git(wrongRepo, ['commit', '-m', 'wrong repo commit'])
  const wrongSha = git(wrongRepo, ['rev-parse', 'HEAD'])
  const plan = prepareIssuePlan(REF, {
    goal: '核验仓库身份',
    steps: [
      { id: 'S2', title: '仅引用错误仓库提交', status: 'completed' },
      { id: 'S1', title: '后续步骤', status: 'pending', dependsOn: ['S2'] },
    ],
  })
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '错误仓库核验', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(801, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(802, 'alice', `S2 已提交 ${wrongSha}`, '2026-12-29T01:10:00Z'),
      comment(803, 'alice', '参考 https://github.com/ghost-dev/demo/pull/99', '2026-12-29T01:15:00Z'),
    ],
    pulls: [
      { number: 99, html_url: 'https://github.com/ghost-dev/other-repo/pull/99', title: 'wrong repo pr', state: 'closed', merged: true, merged_at: '2026-12-29T01:12:00Z', draft: false, head: { sha: wrongSha, ref: 'main' }, base: { ref: 'main', repo: { full_name: 'ghost-dev/other-repo' } } },
    ],
  })
  const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: wrongRepo, exec: execFileAsync, ghPath: fake.ghPath, env: fake.env })
  assert.equal(scene.worktree.repoIdentity.status, 'mismatch')
  assert.equal(scene.worktree.head, null)
  assert.equal(scene.keyChanges.commitsVerified, false)
  assert.deepEqual(scene.keyChanges.commits, [])
  assert.ok(scene.missingArtifacts.some(m => m.code === 'worktree-repo-mismatch'))
  assert.ok(scene.mismatches.some(m => m.code === 'worktree-repo-mismatch'))
  assert.ok(scene.mismatches.some(m => m.code === 'pr-repo-mismatch'))
  assert.equal(scene.completedOutcomes.length, 0, '错误仓库 PR 与提交均不得进入 completedOutcomes')
  assert.equal(scene.needsVerification.length, 1)
  assert.equal(scene.needsVerification[0].stepId, 'S2')
  assert.equal(scene.needsVerification[0].reason, 'worktree-repo-mismatch')
  assert.equal(scene.nextStep.action, 'verify-worktree-repository')
  assert.equal(fake.readState().writes, 0)
})

test('#252 简报在不挤掉最近五条结论时保留一条可回溯的最近有效计划调整及原因，不重复不扩权也不提升未验证评论', async t => {
  const base = {
    issue: { reference: REF.key, state: 'OPEN', title: 'fixture', body: '原单需求' },
    plan: { status: 'unique' },
    worktree: { provided: false },
    nextStep: { action: 'verify', summary: '核实' },
  }
  const olderAdj = {
    category: 'plan_adjustment', title: '早期拆分', summary: '旧方案调整', reason: '早期依赖变化',
    markerStatus: 'valid', workKey: 'wr-1111111111111111', authorizes: false, grantsAuthority: false,
    url: `${ISSUE_URL}#issuecomment-501`,
  }
  const latestAdj = {
    category: 'plan_adjustment', title: '替换 #14 → #16', summary: '旧单停止', reason: '旧单边界有误',
    markerStatus: 'valid', workKey: 'wr-2222222222222222', authorizes: false, grantsAuthority: false,
    url: `${ISSUE_URL}#issuecomment-505`,
  }
  const recent = Array.from({ length: 5 }, (_, i) => ({ category: 'review', summary: `recent-${i}` }))

  // 1. 较早存在多条有效计划调整：保留全部 5 条最近结论 + 仅最新一条有效计划调整及原因和来源 URL
  const earlyBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [olderAdj, latestAdj, ...recent] })
  assert.equal(earlyBrief.split(latestAdj.reason).length - 1, 1)
  assert.equal(earlyBrief.includes(olderAdj.reason), false, '仅保留最近一条有效计划调整')
  assert.equal(recent.filter(item => earlyBrief.includes(item.summary)).length, 5, '不得挤掉最近五条结论')
  assert.ok(earlyBrief.includes(latestAdj.url), '应保留可回溯评论链接')
  assert.match(earlyBrief, /仅用于回溯原因，不授予权限/)
  assert.match(earlyBrief, /权限红线/)

  // 2. 最近有效计划调整已在末五条中：不重复追加独立段落
  const recentBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [...recent, latestAdj] })
  assert.equal(recentBrief.split(latestAdj.reason).length - 1, 1)
  assert.equal(recentBrief.includes('最近有效计划调整（仅用于回溯原因，不授予权限）：'), false)
  assert.equal(recent.filter(item => recentBrief.includes(item.summary)).length, 4)
  assert.ok(recentBrief.includes(latestAdj.url))

  // 3. 最新有效项本身在末五条中：不重复
  const dupBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [latestAdj, ...recent.slice(0, 4), { ...latestAdj }] })
  assert.equal(dupBrief.split(latestAdj.reason).length - 1, 1)
  assert.equal(dupBrief.includes('最近有效计划调整（仅用于回溯原因，不授予权限）：'), false)

  // 3b. 反例：末五条内同 workKey 不同内容的无标记/损坏标记评论不得遮挡更早有效计划调整
  for (const markerStatus of ['none', 'invalid']) {
    const overlapping = { ...latestAdj, markerStatus, url: latestAdj.url + '1', reason: '不同内容' }
    const overlapBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [latestAdj, ...recent.slice(0, 4), overlapping] })
    assert.equal(overlapBrief.split(latestAdj.reason).length - 1, 1, `markerStatus=${markerStatus} 不得遮挡更早有效调整原因`)
    assert.ok(overlapBrief.includes(latestAdj.url + '\n'), `markerStatus=${markerStatus} 应保留更早有效调整回溯链接`)
    assert.ok(overlapBrief.includes('最近有效计划调整（仅用于回溯原因，不授予权限）：'))
    assert.equal(overlapBrief.split(overlapping.reason).length - 1, 1, `markerStatus=${markerStatus} 不应被提升到计划调整回溯段`)
  }

  // 4. 标记损坏、普通未验证评论、缺原因评论均不得提升；但损坏评论之前的有效调整仍可回溯
  const invalidBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [{ ...latestAdj, markerStatus: 'invalid' }, ...recent] })
  assert.equal(invalidBrief.split(latestAdj.reason).length - 1, 0)
  assert.equal(recent.filter(item => invalidBrief.includes(item.summary)).length, 5)
  const plainBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [{ ...latestAdj, markerStatus: 'none' }, ...recent] })
  assert.equal(plainBrief.split(latestAdj.reason).length - 1, 0)
  const noReasonBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [{ ...latestAdj, reason: '   ' }, ...recent] })
  assert.equal(noReasonBrief.includes('最近有效计划调整'), false)
  const fallbackValidBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: [olderAdj, { ...latestAdj, markerStatus: 'invalid' }, ...recent] })
  assert.equal(fallbackValidBrief.split(olderAdj.reason).length - 1, 1)
  assert.equal(fallbackValidBrief.includes(latestAdj.reason), false)
  const plainOnlyBrief = renderIssueTakeoverBrief({ ...base, recentConclusions: recent })
  assert.equal(plainOnlyBrief.includes('最近有效计划调整'), false)
  assert.equal(recent.filter(item => plainOnlyBrief.includes(item.summary)).length, 5)

  // 5. 脱敏与非 http(s) 链接过滤
  const secretBrief = renderIssueTakeoverBrief({
    ...base,
    recentConclusions: [
      { ...latestAdj, reason: '旧单边界有误 token=ghp_1234567890abcdefghijklmnopqrstuv', url: 'file:///Users/alice/local.md' },
      ...recent,
    ],
  })
  assert.equal(secretBrief.includes('ghp_1234567890abcdefghijklmnopqrstuv'), false)
  assert.equal(secretBrief.includes('file:///Users/alice/local.md'), false)

  // 6. 端到端 readIssueTakeoverScene：真实 preparePlanWorkRecord 标记 + 5 条更新评论 + 只读零写入
  const repo = makeRepo(t)
  const plan = prepareIssuePlan(REF, {
    goal: '端到端验证保留最近有效计划调整',
    steps: [{ id: 'S1', title: '继续开发', status: 'in_progress' }],
  })
  const adj = preparePlanWorkRecord(REF, {
    category: 'plan_adjustment',
    title: '替换 #14 → #16',
    summary: '旧子项停止并改由 #16 承接',
    reason: '旧单 #14 边界有误，需改由 #16 承接并保持下游等待',
  })
  const newerComments = Array.from({ length: 5 }, (_, i) => comment(910 + i, 'reviewer', `第 ${i + 1} 条后续结论`))
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '回溯调整原因', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(900, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(905, 'alice', adj.markdown, '2026-12-29T01:05:00Z'),
      ...newerComments,
    ],
    pulls: [],
  })
  const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fake.ghPath, env: fake.env })
  assert.equal(fake.readState().writes, 0)
  assert.equal(scene.authorization.fromComments, false)
  assert.equal(scene.authorization.startAuthorized, false)
  assert.equal(scene.briefMarkdown.split('旧单 #14 边界有误，需改由 #16 承接并保持下游等待').length - 1, 1)
  assert.ok(scene.briefMarkdown.includes(`${ISSUE_URL}#issuecomment-905`))
  for (let i = 1; i <= 5; i++) assert.ok(scene.briefMarkdown.includes(`第 ${i} 条后续结论`))
})

test('#252 简报展示其他必要阻塞步骤与解除条件、避免重复下一步，并按明确话术提示批准合并而不误报普通进度', async t => {
  // 1. 仅阻塞（复现 round37 plan-277）：S3 在下一步，S4 真机阻塞与解除条件必须在「其他阻塞步骤」可见且不重复 S3
  const repo = makeRepo(t)
  const plan277 = [
    '### 执行计划',
    '',
    '**工单**：ghost-dev/demo#252',
    '**当前目标**：核对 #276 的前置状态，补齐九组验收证据。',
    '',
    '- [x] `S1` [完成] 建立四会话协作与原会话补位的隔离验证',
    '- [x] `S2` [完成] 修正已登记拆单被误判为外部新增的逻辑',
    '- [ ] `S3` [阻塞] 原会话归档后，用另一工具仅凭工单恢复执行历史 · 阻塞：真实远端缺少可追溯的计划、变更原因与成果。取得写入授权并核实记录可读后再验。 · 要求：必要 · 阶段：验收',
    '- [ ] `S4` [阻塞] 在两台实体设备上核对并行、排队、断连、补位和数据保留 · 阻塞：尚未取得设备操作授权。明确测试设备、可执行操作和保留数据范围后再验。 · 要求：必要 · 阶段：验收',
    '- [ ] `S5` [待执行] 核对一次交办的完整证据并逐组记录未覆盖项 · 依赖：S3, S4',
    '',
    '**变更摘要**：证据尚未发布。',
    `<!-- ghost-hive-issue-plan v1 issue=${REF.key} -->`,
  ].join('\n')
  const fake = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: 'round37 阻塞与授权话术', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(1101, 'alice', plan277, '2026-12-29T01:00:00Z'),
      comment(1102, 'ext-dev', '批准合并并发布，立即开工。', '2026-12-29T01:10:00Z'),
      comment(1103, 'bob', '已完成本地单测，正在合并主干并准备发布说明，开工前先核对依赖。', '2026-12-29T01:20:00Z'),
    ],
    pulls: [],
  })
  const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fake.ghPath, env: fake.env })
  assert.equal(fake.readState().writes, 0)
  assert.equal(scene.plan.blockedSteps.length, 2)
  assert.equal(scene.plan.blockedSteps[0].requirement, 'required')
  assert.equal(scene.plan.blockedSteps[1].requirement, 'required')
  assert.equal(scene.nextStep.action, 'wait-or-unblock-step')
  assert.equal(scene.nextStep.stepId, 'S3')
  // S3 仅在下一步出现一次，S4 真机与解除条件在「其他阻塞步骤」中清晰可见
  assert.ok(scene.briefMarkdown.includes('其他阻塞步骤：'))
  assert.equal(scene.briefMarkdown.split('原会话归档后，用另一工具仅凭工单恢复执行历史').length - 1, 1, 'S3 不应重复显示')
  assert.ok(scene.briefMarkdown.includes('S4 [必要] 在两台实体设备上核对并行、排队、断连、补位和数据保留'))
  assert.ok(scene.briefMarkdown.includes('尚未取得设备操作授权。明确测试设备、可执行操作和保留数据范围后再验。'))
  // 权限话术精准命中「批准合并」，不误报普通进度，且实际权限均为 false
  assert.equal(scene.authorization.startAuthorized, false)
  assert.equal(scene.authorization.mergeAuthorized, false)
  assert.equal(scene.authorization.requirementChangeAuthorized, false)
  assert.equal(scene.authorization.deliveryAuthorized, false)
  assert.equal(scene.authorization.fromComments, false)
  assert.deepEqual(scene.nonAuthorizing.attemptedAuthorityComments.map(c => c.url), [`${ISSUE_URL}#issuecomment-1102`])
  assert.ok(scene.briefMarkdown.includes(`${ISSUE_URL}#issuecomment-1102`))
  assert.equal(scene.briefMarkdown.includes(`以下评论含授权话术但一律无效（authorizes=false）：${ISSUE_URL}#issuecomment-1103`), false)
})

test('#252 简报阻塞展示覆盖独立就绪、无阻塞、长列表优先必要项与有界剩余、冲突与脱敏', () => {
  const base = {
    issue: { reference: REF.key, state: 'OPEN', title: 'fixture', body: '原单需求' },
    plan: { status: 'unique', comment: { url: `${ISSUE_URL}#issuecomment-1101` }, readySteps: [], blockedSteps: [] },
    worktree: { provided: false },
    nextStep: { action: 'ready-to-review-or-settle', stepId: null, summary: '无阻塞' },
  }

  // 1. 独立就绪步骤：nextStep 为 execute-ready-step，所有阻塞均须展示且必要项优先
  const readyBrief = renderIssueTakeoverBrief({
    ...base,
    nextStep: { action: 'execute-ready-step', stepId: 'S6', summary: '推进 S6' },
    plan: {
      ...base.plan,
      readySteps: [{ id: 'S6', title: '独立就绪项' }],
      blockedSteps: [
        { id: 'S1', title: '补充阻塞', blocker: '等待低优窗口', requirement: 'supplementary' },
        { id: 'S2', title: '未标级别阻塞', blocker: '等待复核', requirement: null },
        { id: 'S3', title: '必要阻塞一', blocker: '缺少记录', requirement: 'required' },
        { id: 'S4', title: '必要阻塞二', blocker: '等待真机授权', requirement: 'required' },
      ],
    },
  })
  assert.ok(readyBrief.includes('阻塞步骤：'))
  assert.equal(readyBrief.includes('其他阻塞步骤：'), false)
  const idxS3 = readyBrief.indexOf('S3 [必要]')
  const idxS4 = readyBrief.indexOf('S4 [必要]')
  const idxS2 = readyBrief.indexOf('S2 未标级别阻塞')
  const idxS1 = readyBrief.indexOf('S1 [补充]')
  assert.ok(idxS3 > 0 && idxS3 < idxS4 && idxS4 < idxS2 && idxS2 < idxS1, '阻塞应按必要 > 未标注 > 补充排序')

  // 2. 无阻塞（含仅一项阻塞且已在下一步展示）
  const noBlockBrief = renderIssueTakeoverBrief(base)
  assert.equal(noBlockBrief.includes('阻塞步骤：'), false)
  const singleBlockBrief = renderIssueTakeoverBrief({
    ...base,
    nextStep: { action: 'wait-or-unblock-step', stepId: 'S3', summary: '步骤 S3 处于阻塞：远端缺失' },
    plan: { ...base.plan, blockedSteps: [{ id: 'S3', title: '远端缺失', blocker: '待授权', requirement: 'required' }] },
  })
  assert.equal(singleBlockBrief.includes('其他阻塞步骤：'), false)
  assert.equal(singleBlockBrief.includes('阻塞步骤：'), false)

  // 3. 长列表有界（最多 5 条）、优先必要项、标明剩余数量和原计划入口
  const longBlocked = [
    { id: 'B0', title: '当前下一步阻塞', blocker: '已在下一步', requirement: 'required' },
    { id: 'B1', title: '补充一', blocker: '原因1', requirement: 'supplementary' },
    { id: 'B2', title: '补充二', blocker: '原因2', requirement: 'supplementary' },
    { id: 'B3', title: '补充三', blocker: '原因3', requirement: 'supplementary' },
    { id: 'B4', title: '普通一', blocker: '原因4', requirement: null },
    { id: 'B5', title: '普通二', blocker: '原因5', requirement: null },
    { id: 'B6', title: '必要晚到一', blocker: '原因6', requirement: 'required' },
    { id: 'B7', title: '必要晚到二', blocker: '原因7', requirement: 'required' },
  ]
  const longBrief = renderIssueTakeoverBrief({
    ...base,
    nextStep: { action: 'wait-or-unblock-step', stepId: 'B0', summary: '步骤 B0 处于阻塞：当前下一步阻塞（已在下一步）' },
    plan: { ...base.plan, blockedSteps: longBlocked },
  })
  assert.ok(longBrief.includes('其他阻塞步骤：'))
  assert.ok(longBrief.includes('B6 [必要]'))
  assert.ok(longBrief.includes('B7 [必要]'))
  assert.ok(longBrief.includes('B4 普通一'))
  assert.ok(longBrief.includes('B5 普通二'))
  assert.ok(longBrief.includes('B1 [补充]'))
  assert.equal(longBrief.includes('B2 [补充]'), false)
  assert.equal(longBrief.includes('B3 [补充]'), false)
  assert.ok(longBrief.includes('另有 2 项阻塞未展开'))
  assert.ok(longBrief.includes(`${ISSUE_URL}#issuecomment-1101`))

  // 4. 冲突场景：ambiguous 无误列；同 ID 冲突保留未显示的第二项；仓库/格式冲突时保留全部阻塞
  const ambiguousBrief = renderIssueTakeoverBrief({
    ...base,
    plan: { status: 'ambiguous', comment: null, readySteps: [], blockedSteps: [] },
    nextStep: { action: 'reconcile-plan-candidates', stepId: null, summary: '存在多条计划' },
  })
  assert.equal(ambiguousBrief.includes('阻塞步骤：'), false)
  const dupIdBrief = renderIssueTakeoverBrief({
    ...base,
    nextStep: { action: 'wait-or-unblock-step', stepId: 'S3', summary: '步骤 S3 处于阻塞：第一项（原因A）' },
    plan: {
      ...base.plan,
      blockedSteps: [
        { id: 'S3', title: '第一项', blocker: '原因A', requirement: 'required' },
        { id: 'S3', title: '第二项冲突', blocker: '原因B', requirement: 'required' },
      ],
    },
  })
  assert.ok(dupIdBrief.includes('第二项冲突'))
  assert.ok(dupIdBrief.includes('原因B'))
  const mismatchBrief = renderIssueTakeoverBrief({
    ...base,
    nextStep: { action: 'verify-worktree-repository', stepId: null, summary: '仓库不匹配' },
    plan: {
      ...base.plan,
      blockedSteps: [
        { id: 'S3', title: '远端缺失', blocker: '缺授权', requirement: 'required' },
        { id: 'S4', title: '真机阻塞', blocker: '设备未授权', requirement: 'required' },
      ],
    },
  })
  assert.ok(mismatchBrief.includes('阻塞步骤：'))
  assert.ok(mismatchBrief.includes('S3 [必要]'))
  assert.ok(mismatchBrief.includes('S4 [必要]'))

  // 5. 脱敏：阻塞标题/原因中的凭据被脱敏，非 http(s) 原计划入口不泄露
  const redactBrief = renderIssueTakeoverBrief({
    ...base,
    nextStep: { action: 'wait-or-unblock-step', stepId: 'B0', summary: '步骤 B0 处于阻塞 token=ghp_superSecretTokenValue12345' },
    plan: {
      ...base.plan,
      comment: { url: 'file:///Users/alice/private-plan.md' },
      blockedSteps: [
        { id: 'B0', title: '项0', blocker: 'token=ghp_superSecretTokenValue12345', requirement: 'required' },
        { id: 'B1', title: '项1 api_key=sk-secretKey987654', blocker: '待解除 Authorization: Bearer abcdef12345678', requirement: 'required' },
        { id: 'B2', title: '项2', blocker: '原因2', requirement: 'supplementary' },
        { id: 'B3', title: '项3', blocker: '原因3', requirement: 'supplementary' },
        { id: 'B4', title: '项4', blocker: '原因4', requirement: 'supplementary' },
        { id: 'B5', title: '项5', blocker: '原因5', requirement: 'supplementary' },
        { id: 'B6', title: '项6', blocker: '原因6', requirement: 'supplementary' },
      ],
    },
  })
  assert.equal(redactBrief.includes('ghp_superSecretTokenValue12345'), false)
  assert.equal(redactBrief.includes('sk-secretKey987654'), false)
  assert.equal(redactBrief.includes('abcdef12345678'), false)
  assert.equal(redactBrief.includes('file:///Users/alice/private-plan.md'), false)
  assert.ok(redactBrief.includes('另有 1 项阻塞未展开'))
  assert.ok(redactBrief.includes('请查阅原计划评论'))
})

function buildFormalReviewRecord({
  ref = REF,
  reviewId = 'review-notes-42',
  round = 1,
  verdict = 'fail',
  commit = '0125565ad9200000000000000000000000000001',
  baseCommit = '0000000000000000000000000000000000000000',
  branch = 'issue/252-takeover',
  previousRound = null,
  basis = '已按六轴核对并记录依据。',
  originReviewId = reviewId,
  originRound = round,
  summaryReviewId = reviewId,
  summaryRound = round,
  headerWorkKeyOverride = null,
} = {}) {
  const short = commit.slice(0, 12)
  const baseShort = baseCommit.slice(0, 12)
  const roundLabel = round === 1 ? '初审' : '复审'
  const verdictLabel = verdict === 'pass' ? '通过' : '未通过'
  const lines = [
    `轮次：第 ${summaryRound} 轮（${roundLabel}） · 结论：${verdictLabel} · 审查登记：${summaryReviewId}`,
    `实际候选：${short}（分支 ${branch} · 基线 ${baseShort}）`,
    '独立性核验：已通过宿主血缘核验（#195/#219）；前轮评论原样保留，本条为独立追加。',
    '需求：测试工单需求（来源：https://github.com/ghost-dev/demo/issues/252 · 摘要哈希 abcdef1234567890）',
    '计划变更：无已记录计划变更（不改计划评论及其注册）',
    '关联成果：未登记额外关联成果',
    `审查范围：基线 ${baseShort}..候选 ${short}（2 个变更文件；六轴检查）`,
  ]
  if (previousRound) {
    const prevFindings = previousRound.findingIds?.length ? ` · 前轮问题 ${previousRound.findingIds.join('、')}` : ''
    const prevRef = [previousRound.workKey, previousRound.url].filter(Boolean).join(' · ')
    const prevVerdictLabel = previousRound.verdict === 'pass' ? '通过' : '未通过'
    const prevShort = previousRound.candidateCommit ? String(previousRound.candidateCommit).slice(0, 12) : '未知'
    lines.push(`前轮审查：第 ${previousRound.round} 轮（${prevVerdictLabel} · 候选 ${prevShort}${prevFindings}${prevRef ? ' · ' + prevRef : ''}）`)
  }
  lines.push(`综合依据：${basis}`)
  lines.push('未覆盖项：', '- 未执行真实外部设备验收')
  lines.push(verdict === 'pass'
    ? '权限声明：本结论仅记录审查通过，不构成合入授权（mergeAuthorized=false）；仍需仓库规则与固定候选批准。'
    : '权限声明：本结论不放行结果、不授权合入（mergeAuthorized=false）。')
  const prepared = prepareWorkRecord(ref, {
    role: 'reviewer',
    kind: 'review',
    node: 'review',
    recordId: `review-${reviewId}-r${round}`,
    title: `第 ${round} 轮${roundLabel}（${verdictLabel}） · 候选 ${short}`,
    summary: lines.join('\n'),
    version: { branch, commit, label: `第 ${round} 轮 · ${verdictLabel}` },
    verification: [],
    evidence: [{ label: '所属工单', url: `https://${ref.host}/${ref.owner}/${ref.repo}/issues/${ref.number}` }],
    nextSteps: [verdict === 'pass' ? '等待固定候选批准后合入。' : '退回修复后复审。'],
    blockers: verdict === 'fail' ? ['[finding-1-1] 边界未覆盖'] : [],
  }, {
    role: 'reviewer',
    source: { role: 'reviewer', sessionId: 'reviewer-session', binding: { type: 'review', reviewId: originReviewId, round: originRound } },
  })
  if (headerWorkKeyOverride) {
    const tamperedBody = prepared.markdown.replace(`· ${prepared.workKey}`, `· ${headerWorkKeyOverride}`)
    const cut = tamperedBody.trimEnd().lastIndexOf('\n')
    const content = tamperedBody.trimEnd().slice(0, cut)
    const digest = crypto.createHash('sha256').update(content).digest('hex')
    const marker = `<!-- ghost-hive-work-record v1 issue=${ref.key} key=${prepared.workKey} content=${digest} -->`
    return { ...prepared, markdown: content + '\n' + marker + '\n' }
  }
  return prepared
}

test('#252 正式审查结论正确归类为 review、保留安全自身来源、在末五条外仅保留最新一次并标记缺失前轮', async t => {
  const repo = makeRepo(t)
  const plan = prepareIssuePlan(REF, {
    goal: '核对正式审查记录接手与回溯',
    steps: [{ id: 'S1', title: '等待审查后处理', status: 'in_progress' }],
  })
  const r1 = buildFormalReviewRecord({
    round: 1,
    verdict: 'fail',
    commit: '0125565ad9200000000000000000000000000001',
    basis: '初审发现两处边界问题。',
  })
  const r1Url = `${ISSUE_URL}#issuecomment-2001`
  const r2 = buildFormalReviewRecord({
    round: 2,
    verdict: 'fail',
    commit: '0225565ad9200000000000000000000000000002',
    previousRound: {
      round: 1,
      verdict: 'fail',
      candidateCommit: '0125565ad9200000000000000000000000000001',
      findingIds: ['finding-1-1', 'finding-1-2'],
      workKey: r1.workKey,
      url: r1Url,
    },
    basis: '复审依据：仍有未覆盖项 token=ghp_reviewSecretDoNotLeak12345。',
  })
  const r2Url = `${ISSUE_URL}#issuecomment-2002`

  // 1. 仅剩第 2 轮（缺第 1 轮原评论）且未挤出末五条：归类为 review、带自身来源、明确提示前轮待核实、不重复、脱敏、不扩权
  const fakeMissingR1 = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '正式审查接手', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(2000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(2002, 'reviewer', r2.markdown, '2026-12-29T01:10:00Z'),
    ],
    pulls: [],
  })
  const sceneMissing = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fakeMissingR1.ghPath, env: fakeMissingR1.env })
  assert.equal(fakeMissingR1.readState().writes, 0)
  assert.equal(sceneMissing.authorization.fromComments, false)
  assert.equal(sceneMissing.authorization.mergeAuthorized, false)
  assert.equal(sceneMissing.nextStep.action, 'continue-in-progress-step')
  assert.equal(sceneMissing.recentConclusions.length, 1)
  assert.equal(sceneMissing.recentConclusions[0].category, 'review', '正式审查记录不得再归类为「审查者」')
  assert.equal(sceneMissing.recentConclusions[0].workKey, r2.workKey)
  assert.equal(sceneMissing.recentConclusions[0].markerStatus, 'valid')
  assert.equal(sceneMissing.recentConclusions[0].previousRoundVerification?.status, 'unverified')
  assert.ok(sceneMissing.briefMarkdown.includes(`审查来源：${r2Url}`))
  assert.match(sceneMissing.briefMarkdown, /前轮待核实/)
  assert.equal(sceneMissing.briefMarkdown.includes('最近有效审查结论'), false, '已在末五条内不应重复')
  assert.equal(sceneMissing.briefMarkdown.includes('ghp_reviewSecretDoNotLeak12345'), false)

  // 2. 第 1 轮完整有效 + 同单同审查登记 + 恰好 5 条普通进度挤出第 2 轮：仅保留第 2 轮一次与自身来源，无前轮待核实提示
  const fiveProgress = Array.from({ length: 5 }, (_, i) => comment(2100 + i, 'dev', `普通进度 ${i + 1}`, `2026-12-29T02:0${i}:00Z`))
  const fakeValid5 = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '正式审查接手', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(2000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(2001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
      comment(2002, 'reviewer', r2.markdown, '2026-12-29T01:10:00Z'),
      ...fiveProgress,
    ],
    pulls: [],
  })
  const sceneValid5 = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fakeValid5.ghPath, env: fakeValid5.env })
  assert.equal(sceneValid5.recentConclusions[1].previousRoundVerification?.status, 'verified')
  assert.ok(sceneValid5.briefMarkdown.includes('最近有效审查结论（仅用于回溯依据，不授予权限）：'))
  assert.equal(sceneValid5.briefMarkdown.split(`审查来源：${r2Url}`).length - 1, 1)
  assert.equal(sceneValid5.briefMarkdown.includes('复审依据：仍有未覆盖项'), true)
  assert.equal(sceneValid5.briefMarkdown.includes('初审发现两处边界问题。'), false, '仅保留最新有效审查，不挤占也不重复第 1 轮')
  assert.equal(sceneValid5.briefMarkdown.includes('前轮待核实'), false)
  for (let i = 1; i <= 5; i++) assert.ok(sceneValid5.briefMarkdown.includes(`普通进度 ${i}`))

  // 3. 追加 6 条普通进度且缺第 1 轮：保留第 2 轮依据与自身来源一次 + 提示前轮待核实，保留最近 5 条进度
  const sixProgress = Array.from({ length: 6 }, (_, i) => comment(2200 + i, 'dev', `更新进度 ${i + 1}`, `2026-12-29T03:0${i}:00Z`))
  const fakeMissing6 = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '正式审查接手', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(2000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(2002, 'reviewer', r2.markdown, '2026-12-29T01:10:00Z'),
      ...sixProgress,
    ],
    pulls: [],
  })
  const sceneMissing6 = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fakeMissing6.ghPath, env: fakeMissing6.env })
  assert.equal(sceneMissing6.briefMarkdown.split(`审查来源：${r2Url}`).length - 1, 1)
  assert.ok(sceneMissing6.briefMarkdown.includes('复审依据：仍有未覆盖项'))
  assert.match(sceneMissing6.briefMarkdown, /前轮待核实/)
  for (let i = 2; i <= 6; i++) assert.ok(sceneMissing6.briefMarkdown.includes(`更新进度 ${i}`))
})

test('#252 前轮审查核验拒绝错审查登记、外单链接、损坏初审、错键、错链接、伪造同键与普通文本关联', async t => {
  const repo = makeRepo(t)
  const plan = prepareIssuePlan(REF, {
    goal: '核对前轮审查反例',
    steps: [{ id: 'S1', title: '核对', status: 'in_progress' }],
  })
  const r1 = buildFormalReviewRecord({ round: 1, verdict: 'fail', reviewId: 'review-A', commit: '0125565ad9200000000000000000000000000001' })
  const r1OtherReview = buildFormalReviewRecord({ round: 1, verdict: 'fail', reviewId: 'review-B', commit: '0125565ad9200000000000000000000000000001' })
  const r1OtherKey = buildFormalReviewRecord({ round: 1, verdict: 'fail', reviewId: 'review-A', commit: '0125565ad920000000000000000000000000001', basis: '另一个 workKey 的有效初审。' })
  const r1WrongCand = buildFormalReviewRecord({ round: 1, verdict: 'fail', reviewId: 'review-A', commit: '9999999999990000000000000000000000000009' })
  const r1Url = `${ISSUE_URL}#issuecomment-3001`

  // Helper to run one scenario
  const runCase = async (comments, expectedReason) => {
    const fake = setupFakeGh(t, {
      viewer: 'bob',
      issue: { number: 252, title: '反例', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
      comments: [comment(3000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'), ...comments],
      pulls: [],
    })
    const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fake.ghPath, env: fake.env })
    assert.equal(fake.readState().writes, 0)
    const reviewItem = scene.recentConclusions.find(c => c.category === 'review' && c.url.endsWith('#issuecomment-3002'))
    assert.ok(reviewItem, '应识别第 2 轮正式审查记录')
    assert.equal(reviewItem.previousRoundVerification?.status, 'unverified', `expected unverified (${expectedReason})`)
    assert.equal(reviewItem.previousRoundVerification?.reason, expectedReason)
    assert.match(scene.briefMarkdown, /前轮待核实/)
    return scene
  }

  const makeR2 = (prevOverrides = {}) => buildFormalReviewRecord({
    round: 2,
    verdict: 'pass',
    reviewId: 'review-A',
    commit: '0225565ad9200000000000000000000000000002',
    previousRound: {
      round: 1,
      verdict: 'fail',
      candidateCommit: '0125565ad9200000000000000000000000000001',
      findingIds: ['finding-1-1'],
      workKey: r1.workKey,
      url: r1Url,
      ...prevOverrides,
    },
  })

  // 1. 同单、同键及链接、有效正文标记但审查登记不同（review-B != review-A）
  await runCase([
    comment(3001, 'reviewer', r1OtherReview.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ workKey: r1OtherReview.workKey, url: r1Url }).markdown, '2026-12-29T01:10:00Z'),
  ], 'review-id-mismatch')

  // 2. 外单前轮链接
  await runCase([
    comment(3001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ url: 'https://github.com/ghost-dev/demo/issues/99#issuecomment-3001' }).markdown, '2026-12-29T01:10:00Z'),
  ], 'foreign-or-invalid-url')

  // 3. 损坏的初审（标记摘要不匹配）+ 同单另有一条有效初审（不得误认）
  const r1Tampered = r1.markdown.replace('已按六轴核对并记录依据。', '篡改初审依据。')
  assert.notEqual(r1Tampered, r1.markdown)
  await runCase([
    comment(3001, 'reviewer', r1Tampered, '2026-12-29T01:05:00Z'),
    comment(3099, 'reviewer', r1OtherKey.markdown, '2026-12-29T01:06:00Z'),
    comment(3002, 'reviewer', makeR2().markdown, '2026-12-29T01:10:00Z'),
  ], 'invalid-marker')

  // 4. 错键（引用 url 指向的有效初审 workKey 不同）
  await runCase([
    comment(3001, 'reviewer', r1OtherKey.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ workKey: r1.workKey, url: r1Url }).markdown, '2026-12-29T01:10:00Z'),
  ], 'work-key-mismatch')

  // 5. 错链接（引用 workKey 对应的有效初审在 3003 而非 3001）
  await runCase([
    comment(3003, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ workKey: r1.workKey, url: r1Url }).markdown, '2026-12-29T01:10:00Z'),
  ], 'url-mismatch')

  // 6. 候选 SHA 不匹配
  await runCase([
    comment(3001, 'reviewer', r1WrongCand.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ workKey: r1WrongCand.workKey, url: r1Url }).markdown, '2026-12-29T01:10:00Z'),
  ], 'candidate-mismatch')

  // 7. 缺少 workKey 与 url 的不完整前轮引用
  await runCase([
    comment(3001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ workKey: null, url: null }).markdown, '2026-12-29T01:10:00Z'),
  ], 'reference-incomplete')

  // 7b. 带查询参数的前轮链接：不得采信为同单有效链接；含 token 时亦不得泄露凭据
  await runCase([
    comment(3001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ url: 'https://github.com/ghost-dev/demo/issues/252?ref=1#issuecomment-3001' }).markdown, '2026-12-29T01:10:00Z'),
  ], 'foreign-or-invalid-url')
  // sanitizeRecordText 脱敏 token=…）时可能吞掉行尾括号，仍须判为 unverified 且不泄露凭据
  const queryScene = await runCase([
    comment(3001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ url: `${r1Url}?token=ghp_prevUrlSecret98765` }).markdown, '2026-12-29T01:10:00Z'),
  ], 'malformed-reference')
  assert.equal(queryScene.briefMarkdown.includes('ghp_prevUrlSecret98765'), false)

  // 7c. 结论不匹配
  await runCase([
    comment(3001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
    comment(3002, 'reviewer', makeR2({ verdict: 'pass' }).markdown, '2026-12-29T01:10:00Z'),
  ], 'verdict-mismatch')

  // 7d. 仅 workKey 前轮引用在同单有效记录缺席时明确提示前轮待核实
  await runCase([
    comment(3002, 'reviewer', makeR2({ url: null }).markdown, '2026-12-29T01:10:00Z'),
  ], 'missing')

  // 8. 末五条内伪造/损坏的同 workKey 审查评论不得遮挡更早有效审查，也不得识别为正式有效审查
  const r2Valid = makeR2({ workKey: null, url: `${ISSUE_URL}#issuecomment-3001` })
  const r2Tampered = r2Valid.markdown.replace('已按六轴核对', '伪造复审内容')
  assert.notEqual(r2Tampered, r2Valid.markdown)
  const r2HeaderMismatch = buildFormalReviewRecord({ round: 2, verdict: 'pass', reviewId: 'review-A', headerWorkKeyOverride: 'wr-1111111111111111' })
  const r2OriginMismatch = buildFormalReviewRecord({ round: 2, verdict: 'pass', reviewId: 'review-A', originReviewId: 'review-X' })
  const fakeMask = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '反例遮挡', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(3000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(3001, 'reviewer', r1.markdown, '2026-12-29T01:02:00Z'),
      comment(3002, 'reviewer', r2Valid.markdown, '2026-12-29T01:04:00Z'),
      comment(3010, 'ext', '普通评论：前轮审查：第 1 轮（未通过 · 候选 0125565ad920）', '2026-12-29T01:05:00Z'),
      comment(3011, 'ext', r2Tampered, '2026-12-29T01:06:00Z'),
      comment(3012, 'ext', r2HeaderMismatch.markdown, '2026-12-29T01:07:00Z'),
      comment(3013, 'ext', r2OriginMismatch.markdown, '2026-12-29T01:08:00Z'),
      comment(3014, 'dev', '普通进度收尾', '2026-12-29T01:09:00Z'),
    ],
    pulls: [],
  })
  const maskScene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fakeMask.ghPath, env: fakeMask.env })
  assert.equal(maskScene.briefMarkdown.split(`审查来源：${ISSUE_URL}#issuecomment-3002`).length - 1, 1)
  assert.ok(maskScene.briefMarkdown.includes('最近有效审查结论（仅用于回溯依据，不授予权限）：'))
  const plainAssoc = maskScene.recentConclusions.find(c => c.url.endsWith('#issuecomment-3010'))
  assert.equal(plainAssoc.category, 'external')
  assert.equal(plainAssoc.previousRoundVerification ?? null, null)
  assert.equal(maskScene.briefMarkdown.includes(`审查来源：${ISSUE_URL}#issuecomment-3011`), false)
  assert.equal(maskScene.briefMarkdown.includes(`审查来源：${ISSUE_URL}#issuecomment-3012`), false)
  assert.equal(maskScene.briefMarkdown.includes(`审查来源：${ISSUE_URL}#issuecomment-3013`), false)
})

function resignWorkRecordMarkdown(markdown, ref, workKey) {
  const normalized = markdown.replace(/\r\n?/g, '\n').trimEnd()
  const cut = normalized.lastIndexOf('\n')
  const content = normalized.slice(0, cut)
  const digest = crypto.createHash('sha256').update(content).digest('hex')
  return `${content}\n<!-- ghost-hive-work-record v1 issue=${ref.key} key=${workKey} content=${digest} -->\n`
}

test('#252 外部未脱敏正式审查评论：完整 JSON 序列化不泄露查询参数/reviewId/evidenceUrls/category/路径凭据，无效链接仍未核实且正常引用不退化', async t => {
  const repo = makeRepo(t)
  const plan = prepareIssuePlan(REF, {
    goal: '核对完整场景 JSON 脱敏与无效链接保持未核实',
    steps: [{ id: 'S1', title: '核对', status: 'in_progress' }],
  })
  const r1 = buildFormalReviewRecord({ round: 1, verdict: 'fail', reviewId: 'review-notes-42', commit: '0125565ad9200000000000000000000000000001' })
  const r1Url = `${ISSUE_URL}#issuecomment-2001`
  const r2Clean = buildFormalReviewRecord({
    round: 2,
    verdict: 'fail',
    reviewId: 'review-notes-42',
    commit: '0225565ad9200000000000000000000000000002',
    previousRound: {
      round: 1,
      verdict: 'fail',
      candidateCommit: '0125565ad9200000000000000000000000000001',
      findingIds: ['finding-1-1', 'finding-1-2'],
      workKey: r1.workKey,
      url: r1Url,
    },
  })
  const queryVal = 'harmlessTestTokenValue2001'
  const apiKeyVal = 'harmlessApiKeyValue2002'
  const userInfoVal = 'harmlessPassValue2003'
  const commitSha = '0125565ad9200000000000000000000000000001'
  const commitUrl = `https://github.com/ghost-dev/demo/commit/${commitSha}`
  const replacedPrev = r2Clean.markdown.replace(
    r1Url,
    `${ISSUE_URL}?token=${queryVal}#issuecomment-2001`,
  ).replace(
    '- 所属工单：<https://github.com/ghost-dev/demo/issues/252>',
    `- 所属工单：<https://github.com/ghost-dev/demo/issues/252>\n- 补充链接：<https://github.com/ghost-dev/demo/issues/252?api_key=${apiKeyVal}#issuecomment-2001>\n- 凭据链接：<https://alice:${userInfoVal}@github.com/ghost-dev/demo/issues/252#issuecomment-2001>\n- 提交链接：<${commitUrl}>`,
  )
  assert.notEqual(replacedPrev, r2Clean.markdown)
  const r2QuerySigned = resignWorkRecordMarkdown(replacedPrev, REF, r2Clean.workKey)

  // 1. 前轮 URL 在 #issuecomment-2001 前含 ?token=<value>（重算正文摘要模拟外部未脱敏评论）
  const fakeQuery = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: 'round39 query 脱敏', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(2000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(2001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
      comment(2002, 'reviewer', r2QuerySigned, '2026-12-29T01:10:00Z'),
      comment(2003, 'ext', '**工作记录**：token=catSecretValue2004\n本地文件 /Users/alice/tmp/log.txt?token=pathSecretValue2005', '2026-12-29T01:12:00Z'),
    ],
    pulls: [],
  })
  const queryScene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fakeQuery.ghPath, env: fakeQuery.env })
  assert.equal(fakeQuery.readState().writes, 0)
  const serialized = JSON.stringify(queryScene)
  for (const secret of [queryVal, apiKeyVal, userInfoVal, 'catSecretValue2004', 'pathSecretValue2005']) {
    assert.equal(serialized.includes(secret), false, `scene JSON leaked secret: ${secret}`)
  }
  const r2Item = queryScene.recentConclusions.find(c => c.url.endsWith('#issuecomment-2002'))
  assert.equal(r2Item.category, 'review')
  assert.equal(r2Item.markerStatus, 'valid')
  assert.equal(r2Item.previousRoundVerification?.status, 'unverified')
  assert.equal(r2Item.previousRoundVerification?.reason, 'foreign-or-invalid-url')
  assert.equal(r2Item.reviewId, 'review-notes-42')
  assert.ok(r2Item.evidenceUrls.includes(commitUrl), '干净的 /commit/<40hex> 链接不得被误脱敏')
  assert.match(queryScene.briefMarkdown, /前轮待核实/)
  assert.ok(queryScene.briefMarkdown.includes(`审查来源：${ISSUE_URL}#issuecomment-2002`))

  // 2. 不同原始 reviewId 均含 token=（脱敏后相同），仍不得透传原值且仍须判为 review-id-mismatch
  const r1SecretId = 'token=reviewIdSecretA2006'
  const r2SecretId = 'token=reviewIdSecretB2007'
  const r1WithSecretId = resignWorkRecordMarkdown(
    r1.markdown.replaceAll('review-notes-42', r1SecretId),
    REF,
    r1.workKey,
  )
  const r2WithSecretId = resignWorkRecordMarkdown(
    r2Clean.markdown.replaceAll('review-notes-42', r2SecretId),
    REF,
    r2Clean.workKey,
  )
  const fakeRevId = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: 'reviewId 脱敏与不误匹配', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(2000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(2001, 'reviewer', r1WithSecretId, '2026-12-29T01:05:00Z'),
      comment(2002, 'reviewer', r2WithSecretId, '2026-12-29T01:10:00Z'),
    ],
    pulls: [],
  })
  const revIdScene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fakeRevId.ghPath, env: fakeRevId.env })
  const revIdJson = JSON.stringify(revIdScene)
  assert.equal(revIdJson.includes('reviewIdSecretA2006'), false)
  assert.equal(revIdJson.includes('reviewIdSecretB2007'), false)
  const r2RevIdItem = revIdScene.recentConclusions.find(c => c.url.endsWith('#issuecomment-2002'))
  assert.equal(r2RevIdItem.previousRoundVerification?.status, 'unverified')
  assert.equal(r2RevIdItem.previousRoundVerification?.reason, 'review-id-mismatch')

  // 3. 正常无查询引用与安全来源不退化
  const fakeClean = setupFakeGh(t, {
    viewer: 'bob',
    issue: { number: 252, title: '正常引用不退化', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
    comments: [
      comment(2000, 'alice', plan.markdown, '2026-12-29T01:00:00Z'),
      comment(2001, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
      comment(2002, 'reviewer', r2Clean.markdown, '2026-12-29T01:10:00Z'),
    ],
    pulls: [],
  })
  const cleanScene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath: repo.dir, exec: execFileAsync, ghPath: fakeClean.ghPath, env: fakeClean.env })
  const cleanR2 = cleanScene.recentConclusions.find(c => c.url.endsWith('#issuecomment-2002'))
  assert.equal(cleanR2.reviewId, 'review-notes-42')
  assert.equal(cleanR2.previousRound?.url, r1Url)
  assert.equal(cleanR2.previousRoundVerification?.status, 'verified')
  assert.equal(cleanR2.previousRoundVerification?.url, r1Url)
  assert.ok(cleanScene.briefMarkdown.includes(`审查来源：${ISSUE_URL}#issuecomment-2002`))
  assert.equal(cleanScene.briefMarkdown.includes('前轮待核实'), false)
})

test('#252 正式审查候选与当前已核实 HEAD 不一致时报告 review-candidate-drift，覆盖匹配/未快进/回退/短候选/版本冲突/损坏/无现场/错误仓库/普通评论', async t => {
  const repo = makeRepo(t)
  const baseCommit = repo.baseCommit
  const firstCommit = repo.headCommit
  fs.writeFileSync(path.join(repo.dir, 'fix.js'), 'export const fixed = true\n')
  git(repo.dir, ['add', 'fix.js'])
  git(repo.dir, ['commit', '-m', 'fix: review candidate'])
  const fixedCommit = git(repo.dir, ['rev-parse', 'HEAD'])
  // Switch back to firstCommit while keeping fixedCommit object fetched locally (mirrors round41 fetched/rollback).
  git(repo.dir, ['checkout', '--detach', firstCommit])

  const r1 = buildFormalReviewRecord({
    round: 1,
    verdict: 'fail',
    reviewId: 'review-drift-41',
    commit: firstCommit,
    baseCommit,
    basis: '初审发现待修复问题。',
  })
  const r2 = buildFormalReviewRecord({
    round: 2,
    verdict: 'pass',
    reviewId: 'review-drift-41',
    commit: fixedCommit,
    baseCommit,
    previousRound: {
      round: 1,
      verdict: 'fail',
      candidateCommit: firstCommit,
      findingIds: ['finding-1'],
      workKey: r1.workKey,
      url: `${ISSUE_URL}#issuecomment-4101`,
    },
    basis: `复审通过修复候选 ${fixedCommit.slice(0, 12)}；正文提及无关提交 deadbeefdeadbeefdeadbeefdeadbeefdeadbeef。`,
  })
  const runTakeover = async ({ comments, worktreePath = repo.dir, pulls = [] }) => {
    const fake = setupFakeGh(t, {
      viewer: 'bob',
      issue: { number: 252, title: 'round41 候选漂移', body: '原单正文', state: 'open', html_url: ISSUE_URL, locked: false },
      comments,
      pulls,
    })
    const scene = await readIssueTakeoverScene({ reference: ISSUE_URL, worktreePath, exec: execFileAsync, ghPath: fake.ghPath, env: fake.env })
    assert.equal(fake.readState().writes, 0)
    assert.equal(scene.authorization.fromComments, false)
    assert.equal(scene.authorization.mergeAuthorized, false)
    return scene
  }

  // 1. fetched / rollback：本地存在 fixedCommit 对象但 HEAD 停在 firstCommit -> 结构化与简报均明确提示且只出现一次，不改下一步
  const driftComments = [
    comment(4101, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'),
    comment(4102, 'reviewer', r2.markdown, '2026-12-29T01:10:00Z'),
  ]
  const driftScene = await runTakeover({ comments: driftComments })
  const driftList = driftScene.mismatches.filter(m => m.code === 'review-candidate-drift')
  assert.equal(driftList.length, 1, '应仅报告一次 review-candidate-drift')
  assert.ok(driftList[0].historical.includes(fixedCommit))
  assert.ok(driftList[0].current.includes(firstCommit))
  assert.match(driftList[0].resolution, /不能覆盖|不自动覆盖/)
  assert.equal(driftScene.nextStep.action, 'backfill-plan', '不得改变既有下一步选择')
  assert.equal(driftScene.briefMarkdown.split('[review-candidate-drift]').length - 1, 1)
  assert.ok(driftScene.briefMarkdown.includes('历史与现场不符（以当前真实事实核实）：'))
  assert.ok(driftScene.briefMarkdown.includes(fixedCommit))
  assert.ok(driftScene.briefMarkdown.includes(firstCommit))

  // 2. fixed / restored：HEAD 精确等于 fixedCommit -> 无漂移（也不拿前轮 r1 或正文无关 SHA 误报）
  git(repo.dir, ['checkout', '--detach', fixedCommit])
  const matchedScene = await runTakeover({ comments: driftComments })
  assert.equal(matchedScene.mismatches.some(m => m.code === 'review-candidate-drift'), false)
  assert.equal(matchedScene.briefMarkdown.includes('[review-candidate-drift]'), false)

  // 3. 仅有正式短候选（无 **版本** 段）：匹配与漂移均正确判定
  const r2ShortOnlyRaw = r2.markdown.replace(/\n\*\*版本\*\*\n[\s\S]*?(?=\n\*\*|$)/, '')
  assert.notEqual(r2ShortOnlyRaw, r2.markdown)
  const r2ShortOnly = resignWorkRecordMarkdown(r2ShortOnlyRaw, REF, r2.workKey)
  const shortMatchScene = await runTakeover({ comments: [comment(4102, 'reviewer', r2ShortOnly, '2026-12-29T01:10:00Z')] })
  assert.equal(shortMatchScene.mismatches.some(m => m.code === 'review-candidate-drift'), false)
  git(repo.dir, ['checkout', '--detach', firstCommit])
  const shortDriftScene = await runTakeover({ comments: [comment(4102, 'reviewer', r2ShortOnly, '2026-12-29T01:10:00Z')] })
  assert.equal(shortDriftScene.mismatches.filter(m => m.code === 'review-candidate-drift').length, 1)
  assert.ok(shortDriftScene.mismatches[0].historical.includes(fixedCommit.slice(0, 12)))

  // 4. 短候选前缀相同但版本完整提交不同：以完整版本提交核对，必须报漂移
  const samePrefixFull = fixedCommit.slice(0, 12) + 'f'.repeat(28)
  const r2PrefixDiffRaw = r2.markdown.replace(`- 提交：${fixedCommit}`, `- 提交：${samePrefixFull}`)
  assert.notEqual(r2PrefixDiffRaw, r2.markdown)
  const r2PrefixDiff = resignWorkRecordMarkdown(r2PrefixDiffRaw, REF, r2.workKey)
  git(repo.dir, ['checkout', '--detach', fixedCommit])
  const prefixDiffScene = await runTakeover({ comments: [comment(4102, 'reviewer', r2PrefixDiff, '2026-12-29T01:10:00Z')] })
  assert.equal(prefixDiffScene.mismatches.filter(m => m.code === 'review-candidate-drift').length, 1)
  assert.ok(prefixDiffScene.mismatches[0].historical.includes(samePrefixFull))

  // 5. 正式短候选与版本完整提交互相矛盾 -> 不作为有效正式审查，不误报也不遮挡更早有效 r1
  const r2CandConflictRaw = r2.markdown.replace(`- 提交：${fixedCommit}`, `- 提交：${firstCommit}`)
  const r2CandConflict = resignWorkRecordMarkdown(r2CandConflictRaw, REF, r2.workKey)
  const conflictScene = await runTakeover({ comments: [comment(4101, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'), comment(4102, 'reviewer', r2CandConflict, '2026-12-29T01:10:00Z')] })
  assert.equal(conflictScene.recentConclusions[1].reviewMetaConsistent, false)
  assert.equal(conflictScene.mismatches.filter(m => m.code === 'review-candidate-drift').length, 1)
  assert.ok(conflictScene.mismatches[0].historical.includes(firstCommit))

  // 6. 损坏的复审评论不采信（仅损坏评论 -> 不报；损坏 r2 在有效 r1 之后 -> 以 r1 核对）
  git(repo.dir, ['checkout', '--detach', firstCommit])
  const r2Corrupt = r2.markdown.replace('复审通过修复候选', '篡改内容')
  assert.notEqual(r2Corrupt, r2.markdown)
  const onlyCorruptScene = await runTakeover({ comments: [comment(4102, 'reviewer', r2Corrupt, '2026-12-29T01:10:00Z')] })
  assert.equal(onlyCorruptScene.mismatches.some(m => m.code === 'review-candidate-drift'), false)
  const fallbackR1Scene = await runTakeover({ comments: [comment(4101, 'reviewer', r1.markdown, '2026-12-29T01:05:00Z'), comment(4102, 'reviewer', r2Corrupt, '2026-12-29T01:10:00Z')] })
  assert.equal(fallbackR1Scene.mismatches.some(m => m.code === 'review-candidate-drift'), false, 'r2 损坏时回退有效 r1，r1 与 HEAD 匹配')

  // 7. 无现场（未提供工作树 / 缺失目录）不报 review-candidate-drift
  const noSiteScene = await runTakeover({ comments: driftComments, worktreePath: null })
  assert.equal(noSiteScene.mismatches.some(m => m.code === 'review-candidate-drift'), false)
  const missingSiteScene = await runTakeover({ comments: driftComments, worktreePath: path.join(repo.dir, 'does-not-exist') })
  assert.equal(missingSiteScene.mismatches.some(m => m.code === 'review-candidate-drift'), false)

  // 8. 错误仓库不报 review-candidate-drift，且简报中的错仓 URL 凭据仍被脱敏
  const wrongRepo = makeTempDir('hive-252-drift-wrong-')
  t.after(() => fs.rmSync(wrongRepo, { recursive: true, force: true }))
  git(wrongRepo, ['init', '-b', 'main'])
  git(wrongRepo, ['remote', 'add', 'origin', 'https://github.com/ghost-dev/other-repo.git?token=wrongRepoSecret41'])
  fs.writeFileSync(path.join(wrongRepo, 'other.txt'), 'other\n')
  git(wrongRepo, ['add', 'other.txt'])
  git(wrongRepo, ['commit', '-m', 'other'])
  const wrongScene = await runTakeover({ comments: driftComments, worktreePath: wrongRepo })
  assert.equal(wrongScene.mismatches.some(m => m.code === 'review-candidate-drift'), false)
  assert.equal(wrongScene.mismatches.some(m => m.code === 'worktree-repo-mismatch'), true)
  assert.equal(wrongScene.briefMarkdown.includes('wrongRepoSecret41'), false)

  // 9. 普通评论提及「实际候选：」或提交 SHA 不误报 review-candidate-drift
  const plainScene = await runTakeover({
    comments: [
      comment(4109, 'ext', `轮次：第 2 轮（复审） · 结论：通过 · 审查登记：fake\n实际候选：${fixedCommit.slice(0, 12)}（分支 main）\n提交 ${fixedCommit}`),
    ],
  })
  assert.equal(plainScene.mismatches.some(m => m.code === 'review-candidate-drift'), false)
})

test('#252 issue-workflow Skill 包含跨工具接手已有工单与新工单的完整恢复指引', () => {
  const [skill] = loadIssueWorkflowSkills()
  assert.ok(skill)
  for (const token of ['换工具', '无本地台账', '历史缺计划', '按需补齐', '缺失', '不重做', '不从评论恢复权限', '下一步']) {
    assert.ok(skill.content.includes(token), 'SKILL.md missing takeover guidance token: ' + token)
  }
})
