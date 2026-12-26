import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeProgressQuery } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { executeResearchDelivery } from '../plugin/dsh-ghost-hive/lib/research-delivery.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runId = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '') + '-' + crypto.randomBytes(3).toString('hex')
const root = fs.mkdtempSync(path.join(os.tmpdir(), `ghost-hive-research-${runId}-`))
const dirs = {
  home: path.join(root, 'user-home'),
  dsh: path.join(root, 'dsh-home'),
  documents: path.join(root, 'Documents'),
  repo: path.join(root, 'repo'),
  fixture: path.join(root, 'fixture'),
  bin: path.join(root, 'bin'),
  ghConfig: path.join(root, 'gh-config', 'alice'),
}
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })
const isolatedEnv = { ...process.env, HOME: dirs.home, USERPROFILE: dirs.home, DSH_HOME: dirs.dsh, XDG_CONFIG_HOME: path.join(dirs.home, '.config') }
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR', 'GH_RESEARCH_FIXTURE_DIR']) delete isolatedEnv[key]
isolatedEnv.GH_RESEARCH_FIXTURE_DIR = dirs.fixture

const checks = []
function expect(id, label, pass, detail) {
  checks.push({ id, label, pass: Boolean(pass), detail })
}
async function expectReject(id, label, promise, code) {
  try {
    await promise
    expect(id, label, false, '预期拒绝，但调用成功')
  } catch (error) {
    expect(id, label, error.code === code, `${error.code ?? error.name}: ${error.message}`)
  }
}

const issue = {
  number: 39,
  title: 'T32b · 调研交付（隔离夹具）',
  body: '## 要构建什么\n向已接管的无代码调研工单交付可核对的报告和证据。\n\n## 验收标准\n- [ ] 在隔离工单用已提供结论完成交付，用户可从原 Issue 找到依据及未决事项。\n- [ ] 无需代码 PR、集成分支或代码审查。\n- [ ] 用隔离工作区演示并核对受影响的已有功能。',
  state: 'OPEN',
  labels: [{ name: 'ready-for-agent' }],
  url: 'https://github.com/acme-org/research-lab/issues/39',
  author: { login: 'ghost233' },
  updatedAt: '2026-12-21T10:00:00Z',
}
const threadPath = path.join(dirs.fixture, 'issue-thread.json')
fs.writeFileSync(threadPath, JSON.stringify({ issue, comments: [] }, null, 2) + '\n')
const issueBefore = fs.readFileSync(threadPath, 'utf8')

const fakeGh = path.join(dirs.bin, 'gh')
fs.writeFileSync(fakeGh, fs.readFileSync(path.join(REPO, 'scripts/fixtures/fake-gh-research.mjs')), { mode: 0o755 })

function git(args) { return execFileSync('git', args, { cwd: dirs.repo, encoding: 'utf8' }).trim() }
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dirs.repo })
git(['config', 'user.name', 'Ghost Hive Fixture'])
git(['config', 'user.email', 'fixture@example.invalid'])
git(['remote', 'add', 'origin', 'https://github.com/acme-org/research-lab.git'])
const credentialHelper = '!env -u GH_TOKEN GH_CONFIG_DIR=' + dirs.ghConfig + ' ' + fakeGh + ' auth git-credential'
git(['config', 'credential.https://github.com.helper', credentialHelper])
const findingRel = 'docs/research/finding.md'
const findingAbs = path.join(dirs.repo, findingRel)
fs.mkdirSync(path.dirname(findingAbs), { recursive: true })
fs.writeFileSync(findingAbs, ['# 隔离调研笔记', '', '- 调研交付复用 #18 的 intake 记录与主会话身份。', '- 交付只保存本地记录和可发布正文，不发布远端评论。', '- 证据文件由 sha256 固定，可在同一提交内复查。', ''].join('\n'))
git(['add', '.'])
git(['commit', '-q', '-m', 'fixture: research notes'])
const fixtureHead = git(['rev-parse', 'HEAD'])

const workspacePath = fs.realpathSync(dirs.repo)
const otherRepo = path.join(root, 'other-repo')
fs.mkdirSync(otherRepo)
const space = {
  id: 'space-research-1',
  name: 'Research 隔离空间',
  multiRepoMode: false,
  repo: {
    workspaceId: 'ws-research-1',
    workspacePath,
    repoName: 'research-lab',
    remote: { name: 'origin', url: 'https://github.com/acme-org/research-lab.git', host: 'github.com', owner: 'acme-org', repo: 'research-lab' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-research-1', role: 'repo-owner', sessionId: null },
  },
}
const otherSpace = { ...space, id: 'space-research-2', name: 'Beta 独立检出空间', repo: { ...space.repo, workspaceId: 'ws-research-2', workspacePath: fs.realpathSync(otherRepo) } }
const registryEntries = new Map([
  ['ws-research-1', { id: 'ws-research-1', path: workspacePath, title: 'research-workspace', sessionIds: ['session-main-1', 'session-other'] }],
  ['ws-research-2', { id: 'ws-research-2', path: fs.realpathSync(otherRepo), title: 'other-workspace', sessionIds: ['session-beta-1'] }],
])
const workspaceRegistry = { get: id => registryEntries.get(id), list: () => [...registryEntries.values()] }

function agentFor({ text = '', id = 'session-main-1', cwd = workspacePath, model = { provider: 'hive-mock', model: 'mock-echo-2' } } = {}) {
  return {
    session: {
      id,
      header: { id, cwd },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
        { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
      ],
    },
    model: { current: () => model },
  }
}

const intakePath = path.join(dirs.dsh, 'data', 'dsh-ghost-hive', 'intakes.json')
const intakeStore = openIntakeStore(intakePath)
const reference = 'acme-org/research-lab#39'
const reportInput = {
  summary: 'T32b 调研交付在隔离夹具中完成本地可核对记录：结论、证据与未决事项都写入交付正文，真实 GitHub 评论没有发布。',
  findings: [
    { claim: '调研交付复用 #18 的正式工单接管身份，不新建工单、空间或会话。', evidence: ['https://github.com/acme-org/research-lab/issues/39', 'docs/research/finding.md'] },
    { claim: '未决事项与结论一起记录，可从原工单正文定位。', evidence: ['docs/research/finding.md'] },
  ],
  pendingDecisions: [
    { question: '是否授权在真实工单发布这份调研评论？', basis: '本切片只保存本地交付记录和可发布正文，没有调用 GitHub 写接口。', owner: '用户' },
    { question: '真实评论发布后是否需要更新工单标签？', basis: '当前只接管工单，不修改标签或状态。', owner: '用户' },
  ],
}

let taken, first, duplicate, revised, published, republished, query, persisted
let actualSha = ''
let rawGhCalls = ''
let rawIntakes = ''
let issueAfter = ''
let fatal = null
try {
  taken = await executeTakeover({
    listSpaces: () => [space],
    workspaceRegistry,
    intakeStore,
    agent: agentFor({ text: '接管 acme-org/research-lab#39' }),
    reference,
    env: isolatedEnv,
    ghPath: fakeGh,
  })
  expect('R01', '隔离夹具通过真实 #18 接管路径建立工单身份', taken.created === true && taken.record.url === issue.url && taken.record.repoKey === 'github.com/acme-org/research-lab', { intakeId: taken.record.id, mainSessionId: taken.record.mainSessionId })

  first = await executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor(), reference, report: reportInput })
  expect('R02', '调研交付写入带摘要、证据与正文的本地记录', first.created === true && /^[0-9a-f]{64}$/.test(first.delivery.digest) && first.record.activity.length === 2 && first.delivery.remote.state === 'not-posted', { deliveryId: first.delivery.id, digest: first.delivery.digest, activity: first.record.activity.map(item => item.type) })

  actualSha = crypto.createHash('sha256').update(fs.readFileSync(findingAbs)).digest('hex')
  const fileEvidence = first.delivery.findings.flatMap(item => item.evidence).find(item => item.kind === 'file')
  expect('R03', '工作区证据文件被解析并记录真实 sha256', fileEvidence?.sha256 === actualSha && fileEvidence?.resolvedPath === fs.realpathSync(findingAbs), { recorded: fileEvidence?.sha256, actual: actualSha })

  expect('R04', '交付正文包含结论、依据、未决事项与原工单链接', ['### 结论摘要', '### 依据与证据', '### 未决事项', issue.url, reportInput.pendingDecisions[0].question].every(text => first.markdown.includes(text)), { chars: first.markdown.length })

  duplicate = await executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor(), reference, report: { ...reportInput, summary: '  ' + reportInput.summary + '  ', findings: reportInput.findings.map(item => ({ ...item, claim: '  ' + item.claim + '  ' })) } })
  expect('R05', '相同报告重复交付复用原记录且不重复记账', duplicate.created === false && duplicate.delivery.id === first.delivery.id && duplicate.record.activity.length === 2, { deliveryId: duplicate.delivery.id, activity: duplicate.record.activity.length })

  revised = await executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor(), reference, report: { ...reportInput, pendingDecisions: [reportInput.pendingDecisions[0]] } })
  expect('R06', '报告修订保留为新的交付版本', revised.created === true && revised.record.researchDeliveries.length === 2 && revised.record.activity.length === 3, { deliveries: revised.record.researchDeliveries.length, activity: revised.record.activity.length })

  await expectReject('R06a', '模型参数不能单独授权发布', executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor({ text: '交付调研 acme-org/research-lab#39' }), reference, report: { ...reportInput, pendingDecisions: [reportInput.pendingDecisions[0]] }, publish: true, env: isolatedEnv, ghPath: fakeGh }), 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
  expect('R06b', '未授权的发布调用不写夹具工单线程', JSON.parse(fs.readFileSync(threadPath, 'utf8')).comments.length === 0, { comments: 0 })

  await expectReject('R06b1', '发布调用不能在同一次调用中替换备稿内容', executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor({ text: '发布调研 acme-org/research-lab#39' }), reference, report: { ...reportInput, summary: '不同版本' }, publish: true, env: isolatedEnv, ghPath: fakeGh }), 'REPORT_MISMATCH')
  expect('R06b2', '不一致的发布调用不写工单也不新建版本', JSON.parse(fs.readFileSync(threadPath, 'utf8')).comments.length === 0 && JSON.parse(fs.readFileSync(intakePath, 'utf8')).intakes[0].researchDeliveries.length === 2, { comments: 0, deliveries: 2 })

  published = await executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor({ text: '发布调研 acme-org/research-lab#39' }), reference, publish: true, env: isolatedEnv, ghPath: fakeGh })
  expect('R06c', '用户明确发布指令后写入夹具工单并读回回执', published.published === true && published.delivery.remote.state === 'posted' && /#issuecomment-\d+$/.test(published.delivery.remote.commentUrl), { remote: published.delivery.remote })

  republished = await executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor({ text: '发布调研 acme-org/research-lab#39' }), reference, publish: true, env: isolatedEnv, ghPath: fakeGh })
  expect('R06d', '同一版本重复发布复用回执且不重复评论', republished.reused === true && JSON.parse(fs.readFileSync(threadPath, 'utf8')).comments.length === 1, { comments: JSON.parse(fs.readFileSync(threadPath, 'utf8')).comments.length, remote: republished.delivery.remote })

  await expectReject('R07', '未接管工单拒绝交付', executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor(), reference: 'acme-org/research-lab#40', report: reportInput }), 'NOT_TAKEN_OVER')
  await expectReject('R08', '跨空间会话拒绝交付', executeResearchDelivery({ listSpaces: () => [space, otherSpace], workspaceRegistry, intakeStore, agent: agentFor({ id: 'session-beta-1', cwd: fs.realpathSync(otherRepo) }), reference, report: reportInput }), 'SPACE_ACCESS_DENIED')
  await expectReject('R09', '同空间其他普通会话拒绝交付', executeResearchDelivery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor({ id: 'session-other' }), reference, report: reportInput }), 'MAIN_SESSION_MISMATCH')

  query = await executeProgressQuery({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent: agentFor({ text: '查询进度' }), reference })
  expect('R10', '既有进度查询仍只追加流水', query.found === true && query.record.activity.length === 6, { activity: query.record.activity.map(item => item.type) })

  persisted = openIntakeStore(intakePath).getTakeover({ repoKey: 'github.com/acme-org/research-lab', number: 39 })
  expect('R11', '重启后可读回两次调研交付及已发布回执', persisted.researchDeliveries.length === 2 && persisted.researchDeliveries[0].digest === first.delivery.digest && persisted.researchDeliveries[1].remote.state === 'posted', { deliveries: persisted.researchDeliveries.length, remote: persisted.researchDeliveries[1].remote })

  issueAfter = fs.readFileSync(threadPath, 'utf8')
  const threadAfter = JSON.parse(issueAfter)
  const readBack = threadAfter.comments[0]?.body ?? ''
  expect('R12', '隔离工单可从原 Issue 线程读回依据、证据、未决事项与交付标记', ['ghost-hive-research-delivery:' + published.delivery.digest, '### 依据与证据', '### 未决事项', reportInput.pendingDecisions[0].question, 'docs/research/finding.md', issue.url].every(text => readBack.includes(text)), { commentId: threadAfter.comments[0]?.id, url: threadAfter.comments[0]?.url, bytes: Buffer.byteLength(readBack) })

  rawGhCalls = fs.readFileSync(path.join(dirs.fixture, 'gh-calls.jsonl'), 'utf8')
  const ghCalls = rawGhCalls.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const commentCalls = ghCalls.filter(call => call.args[0] === 'issue' && call.args[1] === 'comment')
  const unexpectedCalls = ghCalls.filter(call => !(call.args[0] === 'api' || (call.args[0] === 'issue' && ['view', 'comment'].includes(call.args[1]))))
  expect('R13', '只有本地夹具评论写入，无真实远端；gh 无 token 且目标固定', ghCalls.length > 0 && unexpectedCalls.length === 0 && commentCalls.length === 1 && ghCalls.every(call => !call.hasGhToken && (call.args[0] === 'api' || call.args[4] === 'github.com/acme-org/research-lab')) && published.delivery.remote.state === 'posted', { calls: ghCalls.map(call => call.args.join(' ')), realGitHubContacted: false })

  rawIntakes = fs.readFileSync(intakePath, 'utf8')
} catch (error) {
  fatal = `${error.code ?? error.name}: ${error.message}`
  expect('FATAL', '脚本在写完全部检查前中断', false, fatal)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
expect('R14', '隔离资源位于独立临时根并在结束后清理', !fs.existsSync(root), { root, home: dirs.home, dshHome: dirs.dsh, documents: dirs.documents })

const evidenceDir = path.join(REPO, 'docs', 'evidence', 'research-delivery')
fs.mkdirSync(path.join(evidenceDir, 'raw'), { recursive: true })
function writeRaw(name, content) {
  if (typeof content === 'string' && content !== '') fs.writeFileSync(path.join(evidenceDir, 'raw', name), content)
}
writeRaw('issue-thread-before.json', issueBefore)
writeRaw('issue-thread-after.json', issueAfter)
writeRaw('gh-calls.jsonl', rawGhCalls)
writeRaw('intakes.json', rawIntakes)
writeRaw('report-input.json', JSON.stringify(reportInput, null, 2) + '\n')
writeRaw('commands.log', [
  'node --test tests/*.test.mjs',
  'node scripts/run-research-delivery-check.mjs',
  'git -C ' + REPO + ' rev-parse --abbrev-ref HEAD',
  'git -C ' + REPO + ' rev-parse HEAD',
  'git -C ' + REPO + ' status --short',
  'fixture gh calls: ' + (rawGhCalls.trim() ? rawGhCalls.trim().split('\n').map(line => JSON.parse(line).args.join(' ')).join(' | ') : '(none)'),
].join('\n') + '\n')

const passed = checks.filter(check => check.pass).length
const evidence = {
  task: 'Ghost-Hive#39 · T32b 调研交付',
  generatedAt: new Date().toISOString(),
  worktree: REPO,
  branch: execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim(),
  baseline: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim(),
  fixture: { runId, issue, remote: 'github.com/acme-org/research-lab（本地夹具，不是真实远端）', workspaceHead: fixtureHead },
  isolation: { root, home: dirs.home, dshHome: dirs.dsh, documents: dirs.documents, fixtureRepo: dirs.repo, cleanedUp: !fs.existsSync(root) },
  inputs: { evidenceFile: { path: findingRel, sha256: actualSha }, report: reportInput },
  checks,
  result: { pass: passed, total: checks.length, ok: passed === checks.length, intakeId: taken?.record?.id ?? null, deliveries: persisted?.researchDeliveries?.length ?? null, activity: persisted?.activity?.map(item => item.type) ?? null },
  remoteBookkeeping: { state: published?.delivery?.remote?.state ?? 'not-posted', realGitHubContacted: false, fixtureThreadUpdated: true, commentUrl: published?.delivery?.remote?.commentUrl ?? null, note: '隔离夹具的 gh 只把评论写入本地工单线程并读回；真实 GitHub 评论、标签或状态均未修改，真实远端记账未实测。' },
  fatal,
}
fs.writeFileSync(path.join(evidenceDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
if (passed !== checks.length) {
  for (const check of checks.filter(item => !item.pass)) process.stderr.write(`FAIL ${check.id} ${check.label}: ${JSON.stringify(check.detail)}\n`)
  process.exitCode = 1
} else {
  process.stdout.write(`RESULT pass ${passed}/${checks.length} checks\n`)
}
