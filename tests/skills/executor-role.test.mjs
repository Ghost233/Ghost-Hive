import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

// Resolve DSH peer packages against the installed Host (the worktree has no node_modules).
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

const { Context } = await import('@deepseek-ai/cordis')
const { SkillRegistry } = await import('@deepseek-ai/dsh-skill')
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
const {
  EXECUTOR_ROLE_SKILL, SKILLS_ROOT, loadExecutorSkills, registerExecutorSkills, installExecutorSkills,
} = await import('../../plugin/dsh-ghost-hive/lib/skills/executor-skills.js')
const {
  EXECUTOR_PROTOCOL, executorRolePointer, executorProtocolLines, executorWakeLines, executorReentryLines,
} = await import('../../plugin/dsh-ghost-hive/lib/skills/executor-protocol.js')

function nativeRegistry() {
  const ctx = new Context()
  new SkillRegistry(ctx)
  return ctx
}

test('#206 executor Skill file ships with pickup, first-action, delivery, recipient and re-entry protocols', () => {
  assert.equal(EXECUTOR_ROLE_SKILL, 'hive-executor')
  const file = path.join(SKILLS_ROOT, 'hive-executor', 'SKILL.md')
  assert.ok(fs.existsSync(file), 'missing hive-executor SKILL.md')
  const skill = fs.readFileSync(file, 'utf8')
  assert.match(skill, /^name: hive-executor$/m)
  assert.match(skill, /^description: .+/m)
  // Pickup: locate the original ticket, worktree, evidence entry and recipient from the wake envelope.
  for (const needle of ['[HIVE-DISPATCH', '[HIVE-RESUME', '原始入口', '原单', '工作树', '分支', '证据入口', '接收人', '角色 Skill：hive-executor']) {
    assert.ok(skill.includes(needle), `executor skill missing pickup cue: ${needle}`)
  }
  // First verifiable action happens in the specified worktree, with real commands/exit codes/diff.
  for (const needle of ['首个可核验动作', 'pwd', 'git rev-parse --abbrev-ref HEAD', 'git status --short', 'git rev-parse HEAD', '退出码', 'diff', '# [HIVE-TEST]']) {
    assert.ok(skill.includes(needle), `executor skill missing first-action cue: ${needle}`)
  }
  // No full third-party Skill suite is required; mandatory norms win and user-only Skill limits are respected.
  for (const needle of ['不要求整套第三方 Skill', 'AGENTS.md', 'README', '公共契约', '强制规范', '人工调用限制', 'modelInvocable=false', '仅人工调用', '不安装', '不改用户配置', '宿主未提供']) {
    assert.ok(skill.includes(needle), `executor skill missing norms/skill cue: ${needle}`)
  }
  // Boundaries and autonomy (from #165) remain intact.
  for (const needle of ['新增正式任务', '调整他人范围', '跨仓契约', '负责人', '临时子代理', '不替代 Hive 的正式独立审查']) {
    assert.ok(skill.includes(needle), `executor skill missing autonomy cue: ${needle}`)
  }
  // Delivery and correct recipient.
  for (const needle of ['提交结果', 'hive_exchange', 'owner/repo#N', 'target=owner', '不为咨询启动开发', '聊天声明不算完成']) {
    assert.ok(skill.includes(needle), `executor skill missing delivery cue: ${needle}`)
  }
  // Re-entry checks and isolation from a previous ticket's temporary requirements/authorization.
  for (const needle of ['切回旧单', '目的', '原始入口', '当前目录', '分支', '候选', '必要证据', '交接对象', '前一单的临时要求', '授权', '不得串入']) {
    assert.ok(skill.includes(needle), `executor skill missing re-entry cue: ${needle}`)
  }
  assert.ok(skill.length < 6500, `executor skill too long: ${skill.length}`)
})

test('#206 executor protocol exposes deterministic guidance and wake/re-entry lines without granting permissions', () => {
  assert.match(EXECUTOR_PROTOCOL.firstAction, /可核验/)
  assert.match(EXECUTOR_PROTOCOL.skills, /强制规范/)
  assert.match(EXECUTOR_PROTOCOL.skills, /人工调用/)
  assert.match(EXECUTOR_PROTOCOL.recipients, /Hive.*独立审查/)
  assert.match(EXECUTOR_PROTOCOL.recipients, /负责人/)
  assert.match(EXECUTOR_PROTOCOL.reentry, /前一单/)
  assert.match(executorRolePointer(), /hive-executor.*不改变权限/)
  const protocol = executorProtocolLines()
  assert.equal(protocol[0], '执行者协议：')
  assert.ok(protocol.some(line => line.includes('首个可核验动作')))
  assert.ok(protocol.some(line => line.includes('AGENTS.md')))
  assert.ok(protocol.some(line => line.includes('modelInvocable=false')))
  assert.ok(protocol.some(line => line.includes('target=owner')))
  assert.ok(protocol.some(line => line.includes('切回旧单')))

  const record = {
    issueKey: 'acme-org/service#22', worktreePath: '/repo/.worktrees/issue-22', branch: 'issue/22-handoff',
    owner: 'acme-org', repo: 'service', baseCommit: 'a'.repeat(40),
  }
  const intake = {
    url: 'https://github.com/acme-org/service/issues/22', title: '执行者接手工作',
    baseline: { title: '执行者接手工作', body: '## 验收标准\n- [ ] 完成可核验动作', bodyTruncated: false, state: 'OPEN' },
  }
  const wake = executorWakeLines({ record, intake }).join('\n')
  for (const needle of ['hive-executor', 'acme-org/service#22', 'https://github.com/acme-org/service/issues/22', '/repo/.worktrees/issue-22', 'issue/22-handoff', '首个可核验动作', 'git rev-parse --abbrev-ref HEAD', '证据入口', '# [HIVE-TEST]', '接收人', 'Hive', 'target=owner', 'repository=acme-org/service', 'owner/repo#N']) {
    assert.ok(wake.includes(needle), `wake lines missing: ${needle}`)
  }
  const noUrl = executorWakeLines({ record: { issueKey: 'acme-org/service#23', worktreePath: '/tmp/wt', branch: 'issue/23' }, intake: null }).join('\n')
  assert.ok(noUrl.includes('acme-org/service#23'))
  assert.match(noUrl, /原始入口.*只读|不请求用户复述/)

  const reentry = executorReentryLines({
    record: { ...record, resume: { headCommit: 'b'.repeat(40) } },
    intake: { ...intake, number: 22, repoKey: 'github.com/acme-org/service' },
    classification: {
      acceptance: { checked: ['第一项已完成'], remaining: ['第二项待做'] },
      evidenceSummary: { headCommit: 'b'.repeat(40) },
    },
  }).join('\n')
  for (const needle of ['hive-executor', '切回旧单', '目的', '执行者接手工作', '原始入口', 'https://github.com/acme-org/service/issues/22', '当前目录', '/repo/.worktrees/issue-22', '分支', 'issue/22-handoff', '候选', 'bbbbbbbb', '必要证据', '# [HIVE-TEST]', '交接对象', 'Hive', 'target=owner', '前一单的临时要求', '授权', '不得串入']) {
    assert.ok(reentry.includes(needle), `re-entry lines missing: ${needle}`)
  }
})

test('#206 loadExecutorSkills returns one bundled native SkillDefinition with on-demand invocation', () => {
  const skills = loadExecutorSkills()
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'hive-executor')
  assert.equal(skills[0].source, 'bundled')
  assert.deepEqual(skills[0].invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(skills[0].provider, undefined)
  assert.ok(fs.existsSync(skills[0].path))
  assert.equal(skills[0].resourceBase.path, path.dirname(skills[0].path))
  assert.ok(skills[0].content.startsWith('---'))
  assert.ok(skills[0].description.includes('执行者'))
  assert.ok(skills[0].whenToUse.length > 10)
})

test('#206 native Cordis SkillRegistry registers, lists and loads hive-executor on demand, then disposes cleanly', async () => {
  const ctx = nativeRegistry()
  const disposers = registerExecutorSkills(ctx.skills)
  assert.equal(disposers.length, 1)
  const listed = await ctx.skills.list({ cwd: '/tmp' })
  assert.deepEqual(listed.map(item => item.name), ['hive-executor'])
  assert.ok(listed.every(item => item.provider === 'runtime' && item.source === 'bundled'))
  assert.ok(listed.every(item => item.invocation.modelInvocable && item.invocation.userInvocable))
  const loaded = await ctx.skills.get('hive-executor', { cwd: '/tmp' })
  assert.equal(loaded.name, 'hive-executor')
  assert.equal(loaded.content, fs.readFileSync(path.join(SKILLS_ROOT, 'hive-executor/SKILL.md'), 'utf8'))
  for (const dispose of disposers) dispose()
  assert.deepEqual(await ctx.skills.list({ cwd: '/tmp' }), [])
})

test('#206 installExecutorSkills follows native lifecycle, cleans up on service reload and tolerates missing skills service', async () => {
  const ctx = nativeRegistry()
  let injected = 0
  const originalInject = ctx.inject.bind(ctx)
  ctx.inject = (deps, callback) => {
    assert.deepEqual([...deps], ['skills'])
    injected += 1
    return originalInject(deps, callback)
  }
  const binding = installExecutorSkills(ctx)
  assert.equal(injected, 1)
  assert.equal(binding.installed(), true)
  assert.deepEqual(binding.skills(), ['hive-executor'])
  assert.equal((await ctx.skills.list({ cwd: '/tmp' })).length, 1)
  binding.dispose()
  binding.dispose()
  assert.deepEqual(await ctx.skills.list({ cwd: '/tmp' }), [])
  const absent = installExecutorSkills({ get: () => undefined, skills: undefined, effect: () => {} })
  assert.equal(absent.installed(), false)
  absent.dispose()

  const fakeService = () => {
    const registered = new Map()
    return {
      registered,
      register(skill) {
        registered.set(skill.name, skill)
        return () => { if (registered.get(skill.name) === skill) registered.delete(skill.name) }
      },
    }
  }
  const s1 = fakeService()
  const s2 = fakeService()
  let active = null
  let injection = null
  const pluginCleanups = []
  const makeScope = () => {
    const effects = []
    active = { ...active, effects }
    return {
      get(name) { return name === 'skills' ? active.service : undefined },
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    }
  }
  const fakeCtx = {
    get(name) { return name === 'skills' ? active?.service : undefined },
    inject(deps, callback) { assert.deepEqual([...deps], ['skills']); injection = callback; if (active) callback(makeScope()) },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') pluginCleanups.push(dispose); return dispose },
  }
  const provide = service => {
    if (active) for (const dispose of [...active.effects].reverse()) dispose()
    active = { service, effects: [] }
    if (injection) injection(makeScope())
  }
  provide(s1)
  const fakeBinding = installExecutorSkills(fakeCtx)
  assert.deepEqual([...s1.registered.keys()], ['hive-executor'])
  provide(s2)
  assert.deepEqual([...s1.registered.keys()], [])
  assert.deepEqual([...s2.registered.keys()], ['hive-executor'])
  for (const dispose of [...pluginCleanups].reverse()) dispose()
  assert.deepEqual([...s2.registered.keys()], [])
  assert.equal(fakeBinding.installed(), false)
})

function bootPlugin({ withSkills = true } = {}) {
  const nativeCtx = withSkills ? nativeRegistry() : null
  const captured = []
  const noop = () => {}
  const effects = []
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {},
    llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
    skills: nativeCtx?.skills,
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, reflect: { provide: noop },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose) },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-executor-entry-'))
  apply(ctx, { stateDir })
  return { captured, nativeCtx, stateDir, dispose: () => { for (const cleanup of [...effects].reverse()) cleanup(); fs.rmSync(stateDir, { recursive: true, force: true }) } }
}

test('#206 real plugin apply registers hive-executor with manager/owner on native SkillRegistry and wires exchange guidance', async () => {
  const booted = bootPlugin()
  try {
    const names = booted.captured.map(item => item.name)
    assert.ok(names.includes('hive_read_project_map'))
    assert.ok(names.includes('hive_exchange'))
    const listed = await booted.nativeCtx.skills.list({ cwd: booted.stateDir })
    assert.deepEqual(listed.map(item => item.name), ['hive-configure-gh-account', 'hive-executor', 'hive-init', 'hive-manager', 'hive-repo-owner', 'hive-reviewer', 'issue-workflow'])
    const executor = await booted.nativeCtx.skills.get('hive-executor', { cwd: booted.stateDir })
    assert.equal(executor.name, 'hive-executor')
    assert.equal(executor.content, loadExecutorSkills()[0].content)
    assert.ok(executor.content.includes('不要求整套第三方 Skill'))
    const exchangeTool = booted.captured.find(item => item.name === 'hive_exchange')
    assert.match(exchangeTool.description, /owner.*consultation|consultation.*never.*start/i)
    const targetDescription = exchangeTool.parameters.properties.target.description
    assert.match(targetDescription, /owner\/repo#N/)
    assert.match(targetDescription, /owner/)
    assert.match(targetDescription, /never create or start execution|不.*启动.*开发|不会.*启动/i)
  } finally { booted.dispose() }
})

test('#206 real plugin apply still works with no skills service and no third-party Skill installed', async () => {
  const booted = bootPlugin({ withSkills: false })
  try {
    const names = booted.captured.map(item => item.name)
    assert.ok(names.includes('hive_read_project_map'))
    assert.ok(names.includes('hive_plan_iteration'))
    assert.ok(names.includes('hive_exchange'))
  } finally { booted.dispose() }
  // With only the built-in runtime skills registered, the executor Skill still loads on demand.
  const ctx = nativeRegistry()
  const disposers = registerExecutorSkills(ctx.skills)
  const listed = await ctx.skills.list({ cwd: '/tmp' })
  assert.deepEqual(listed.map(item => item.name), ['hive-executor'])
  const loaded = await ctx.skills.get('hive-executor', { cwd: '/tmp' })
  assert.equal(loaded.name, 'hive-executor')
  for (const dispose of disposers) dispose()
})
