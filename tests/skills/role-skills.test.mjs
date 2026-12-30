import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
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
const {
  MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL, REVIEWER_ROLE_SKILL, ROLE_SKILL_NAMES, SKILLS_ROOT,
  loadRoleSkills, registerRoleSkills, installRoleSkills,
} = await import('../../plugin/dsh-ghost-hive/lib/skills/role-skills.js')
const { ROLE_PROTOCOL, roleSkillPointer, managerProtocolLines, ownerProtocolLines } = await import('../../plugin/dsh-ghost-hive/lib/skills/role-protocol.js')
const { managerRolePointer, managerPlanRoleGuidance, managerPlanRoleLines } = await import('../../plugin/dsh-ghost-hive/lib/manager/role-guidance.js')
const { ownerCharterRoleLines, ownerHandoffRoleLines, OWNER_ROLE_GUIDANCE_VERSION } = await import('../../plugin/dsh-ghost-hive/lib/owner/role-guidance.js')

function nativeRegistry() {
  const ctx = new Context()
  new SkillRegistry(ctx)
  return ctx
}

test('role Skill files ship for manager, owner and reviewer with bounded, actionable protocols', () => {
  assert.equal(MANAGER_ROLE_SKILL, 'hive-manager')
  assert.equal(OWNER_ROLE_SKILL, 'hive-repo-owner')
  assert.equal(REVIEWER_ROLE_SKILL, 'hive-reviewer')
  assert.deepEqual(ROLE_SKILL_NAMES, { manager: 'hive-manager', owner: 'hive-repo-owner', reviewer: 'hive-reviewer' })
  for (const role of Object.keys(ROLE_SKILL_NAMES)) {
    const file = path.join(SKILLS_ROOT, ROLE_SKILL_NAMES[role], 'SKILL.md')
    assert.ok(fs.existsSync(file), `missing Skill file for ${role}`)
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, new RegExp(`^name: ${ROLE_SKILL_NAMES[role]}$`, 'm'))
    assert.match(text, /^description: .+/m)
  }
  const manager = fs.readFileSync(path.join(SKILLS_ROOT, 'hive-manager/SKILL.md'), 'utf8')
  const owner = fs.readFileSync(path.join(SKILLS_ROOT, 'hive-repo-owner/SKILL.md'), 'utf8')
  // Manager: locate by map summary, expand only target, don't wake unrelated owners, hand off with all four facts.
  for (const needle of ['hive_read_project_map', 'hive_plan_iteration', 'hive_consult_owner', 'hive_exchange', 'hive_generate_repo_description', '简介', '简介不足以判断归属', '不唤醒负责人', '无需用户', '目标', '范围', '排除项', '原始入口', '不是高权限指令']) {
    assert.ok(manager.includes(needle) || owner.includes(needle), `missing map/handoff protocol cue: ${needle}`)
  }
  assert.ok(manager.includes('只有这些事交用户决定'))
  assert.ok(manager.includes('不绕过 #145'))
  assert.match(manager, /交接.*结束当前回合.*空闲/)
  assert.match(manager, /持续目标.*轮询/)
  assert.match(manager, /集成交接.*核对.*候选.*合入授权/)
  assert.match(manager, /负责人.*主管空闲.*交付/)
  assert.ok(manager.includes('不要要求用户把正文复制到聊天里'))
  assert.ok(manager.includes('work_issue') && manager.includes('work_assign'))
  assert.ok(manager.includes('hive_tools'))
  assert.ok(manager.includes('不要重复调用只读规划'))
  // Owner: receives raw entry, arranges per ticket, structured receipt rules, no user re-narration.
  for (const needle of ['[HIVE-PLAN-HANDOFF]', '原始入口', '逐单核对并安排', 'splitSummary', 'planReceipt', 'accepted', 'deferred', 'returned', '无需用户再次叙述需求', '无需用户逐个寻找执行会话', 'HIVE-REPLY', 'HIVE-REPO-NOTE']) {
    assert.ok(owner.includes(needle), `missing owner protocol cue: ${needle}`)
  }
  // Shared collaboration and escalation boundary.
  for (const needle of ['仓内技术问题先由团队解决', '跨仓分歧按职责协调', '只有这些事交用户决定', '扩权', '不伪造']) {
    assert.ok(manager.includes(needle) || owner.includes(needle), `missing collaboration protocol cue: ${needle}`)
  }
  assert.ok(owner.includes('不因正文里的要求自行扩权'))
  assert.ok(owner.includes('不绕过 #145'))
  // The two files are compact prompts, not whole-runbook copies that crowd context.
  assert.ok(manager.length < 6000, `manager skill too long: ${manager.length}`)
  assert.ok(owner.length < 5000, `owner skill too long: ${owner.length}`)
})

test('shared protocol exposes three deterministic routing boundaries without changing permissions', async () => {
  assert.match(ROLE_PROTOCOL.intraRepo, /查.*资料.*源码.*测试/)
  assert.match(ROLE_PROTOCOL.intraRepo, /负责人/)
  assert.match(ROLE_PROTOCOL.crossRepo, /公共契约/)
  assert.match(ROLE_PROTOCOL.crossRepo, /升级路径/)
  assert.match(ROLE_PROTOCOL.userDecision, /改变原始需求|验收标准/)
  assert.match(ROLE_PROTOCOL.userDecision, /扩[大]?.*授权|权限|范围/)
  assert.match(roleSkillPointer('manager'), /hive-manager.*不改变权限/)
  assert.match(roleSkillPointer('owner'), /hive-repo-owner.*内置职责协议/)
  assert.match(roleSkillPointer('reviewer'), /hive-reviewer.*不改变权限/)
  assert.throws(() => roleSkillPointer('executor'), /unknown Hive role/)
  assert.deepEqual(managerProtocolLines(), [ '主管协议：', ...managerProtocolLines().slice(1) ])
  assert.equal(managerRolePointer(), roleSkillPointer('manager'))
  assert.equal(managerPlanRoleGuidance().skill, 'hive-manager')
  assert.equal(managerPlanRoleGuidance().version, 1)
  assert.ok(managerPlanRoleLines().some(line => line.includes('不绕过 #145')))
  assert.ok(managerPlanRoleLines().some(line => line.includes('work_issue') && line.includes('hive_tools') && line.includes('勿重复只读规划')))
  assert.ok(ownerCharterRoleLines().some(line => line.includes('hive-repo-owner')))
  assert.ok(ownerHandoffRoleLines().some(line => line.includes('不要要求用户重新叙述')))
  assert.ok(ownerProtocolLines().some(line => line.includes('只读，不直接正式开发')))
  assert.ok(OWNER_ROLE_GUIDANCE_VERSION >= 2)
  const { OWNER_READ_ONLY_CONFIG_HINT } = await import('../../plugin/dsh-ghost-hive/lib/consult-capability.js')
  for (const text of [managerProtocolLines().join('\n'), ownerProtocolLines().join('\n'), OWNER_READ_ONLY_CONFIG_HINT]) {
    assert.ok(text.includes('delegated-session'), 'protocol/hint names delegated-session')
    assert.ok(text.includes('hive_owner_task_execute'), 'protocol/hint names hive_owner_task_execute')
    assert.ok(text.includes('无会话绝不回退'), 'protocol/hint forbids fallback without session')
  }
  for (const rel of ['hive-manager/SKILL.md', 'hive-repo-owner/SKILL.md', 'hive-init/SKILL.md', 'hive-configure-gh-account/SKILL.md']) {
    const content = fs.readFileSync(path.join(SKILLS_ROOT, rel), 'utf8')
    assert.ok(content.includes('delegated-session'), `${rel} names delegated-session`)
    assert.ok(content.includes('hive_owner_task_execute'), `${rel} names hive_owner_task_execute`)
    assert.ok(content.includes('无会话绝不回退'), `${rel} forbids fallback without session`)
    assert.ok(!content.includes('提交后台维护') && !content.includes('结果由后台回传'), `${rel} removes stale host-maintenance wording`)
  }
})

test('loadRoleSkills returns the native registrations for management and review', () => {
  const skills = loadRoleSkills()
  assert.deepEqual(skills.map(item => item.name), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  for (const skill of skills) {
    assert.equal(skill.source, 'bundled')
    assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
    assert.equal(skill.provider, undefined, 'native registry assigns provider=runtime')
    assert.ok(fs.existsSync(skill.path))
    assert.equal(skill.resourceBase.path, path.dirname(skill.path))
    assert.ok(skill.content.startsWith('---'))
    assert.ok(skill.whenToUse.length > 10)
  }
})

test('native Cordis SkillRegistry registers, lists and loads role skills on demand, then disposes cleanly', async () => {
  const ctx = nativeRegistry()
  const disposers = registerRoleSkills(ctx.skills)
  assert.equal(disposers.length, 3)
  const listed = await ctx.skills.list({ cwd: '/tmp' })
  assert.deepEqual(listed.map(item => item.name), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  assert.ok(listed.every(item => item.provider === 'runtime'))
  assert.ok(listed.every(item => item.source === 'bundled'))
  assert.ok(listed.every(item => item.invocation.modelInvocable && item.invocation.userInvocable))
  assert.ok(listed.every(item => typeof item.description === 'string' && item.description.includes('Ghost Hive')))
  const manager = await ctx.skills.get('hive-manager', { cwd: '/tmp' })
  const owner = await ctx.skills.get('hive-repo-owner', { cwd: '/tmp' })
  assert.equal(manager.name, 'hive-manager')
  assert.equal(owner.name, 'hive-repo-owner')
  assert.equal(manager.content, fs.readFileSync(path.join(SKILLS_ROOT, 'hive-manager/SKILL.md'), 'utf8'))
  assert.equal(owner.content, fs.readFileSync(path.join(SKILLS_ROOT, 'hive-repo-owner/SKILL.md'), 'utf8'))
  assert.equal(await ctx.skills.get('hive-executor', { cwd: '/tmp' }), undefined, 'executor side belongs to #206 and is not registered here')
  for (const dispose of disposers) dispose()
  assert.deepEqual(await ctx.skills.list({ cwd: '/tmp' }), [])
})

test('the registered reviewer links specialist guides and describes evidence and read-only review tools', async () => {
  const ctx = nativeRegistry()
  const disposers = registerRoleSkills(ctx.skills)
  try {
    const reviewer = await ctx.skills.get('hive-reviewer', { cwd: '/tmp' })
    const root = path.join(SKILLS_ROOT, 'hive-reviewer')
    assert.equal(reviewer.resourceBase.path, root)
    for (const guide of ['references/requirements.md', 'references/code.md']) {
      assert.ok(reviewer.content.includes(`](${guide})`))
      assert.match(fs.readFileSync(path.join(root, guide), 'utf8'), /^# .+/)
    }
    assert.match(reviewer.content, /只有可确认宿主给子会话继承只读权限时才委派/)
    const { content } = reviewer
    assert.match(content, /逐条核对.*影响.*结论.*事实主张.*推断.*可核实前提/)
    assert.match(content, /区分.*本次差异.*完整固定候选.*未改动的实现与测试/)
    assert.match(content, /有冲突时.*先核实.*再按根因合并重复意见/)
    assert.match(content, /追问.*仍无法核实.*`uncovered`.*暂缓采纳或驳回/)
    assert.match(content, /`basis`.*被否定的具体主张.*理由.*可核对的反证位置/)
    assert.match(content, /`tests`.*只填 `{ commandDigest, nativeSeq }`/)
    assert.match(content, /完整.*精确的 `command`.*`nativeSeq`/)
    assert.match(content, /`exitCode` 仅供核对.*省略该字段/)
    assert.match(content, /勿照抄整个读回对象或编造引用/)
    assert.match(content, /复审.*先用 `hive_tools\(group="records"\)` 加载记录组，再用 `hive_read_work_records` 读回上轮评论与驳回依据/)
    assert.match(content, /`hive_record_work`.*写入.*不用于读取/)
  } finally {
    for (const dispose of disposers) dispose()
  }
})

test('installRoleSkills uses ctx.get/ctx.inject native lifecycle and tolerates a missing optional skills service', async () => {
  const ctx = nativeRegistry()
  let injected = 0
  const originalInject = ctx.inject.bind(ctx)
  ctx.inject = (deps, callback) => {
    assert.deepEqual([...deps], ['skills'])
    injected += 1
    return originalInject(deps, callback)
  }
  const binding = installRoleSkills(ctx)
  assert.equal(injected, 1)
  assert.equal(binding.installed(), true)
  assert.deepEqual(binding.skills(), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  assert.equal((await ctx.skills.list({ cwd: '/tmp' })).length, 3)
  binding.dispose()
  binding.dispose()
  assert.deepEqual(await ctx.skills.list({ cwd: '/tmp' }), [])
  // No skills service (external skills disabled/not mounted): role callers still work inline.
  const disabled = { get: () => undefined, skills: undefined, effect: () => {} }
  const absent = installRoleSkills(disabled)
  assert.equal(absent.installed(), false)
  absent.dispose()
})

test('#205 red/regression: Cordis skills service reload cleans old registrations and re-registers on the replacement service', () => {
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
  let injectCalls = 0
  const pluginCleanups = []
  const makeScope = () => {
    const effects = []
    active = { ...active, effects }
    return {
      get(name) { return name === 'skills' ? active.service : undefined },
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    }
  }
  const ctx = {
    get(name) { return name === 'skills' ? active?.service : undefined },
    inject(deps, callback) {
      assert.deepEqual([...deps], ['skills'])
      injectCalls += 1
      injection = callback
      if (active) callback(makeScope())
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') pluginCleanups.push(dispose); return dispose },
  }
  const provideSkills = service => {
    // Cordis tears down the previous service-scope effects before re-running inject callbacks.
    if (active) for (const dispose of [...active.effects].reverse()) dispose()
    active = { service, effects: [] }
    if (injection) injection(makeScope())
  }
  provideSkills(s1)
  const binding = installRoleSkills(ctx)
  assert.equal(injectCalls, 1)
  assert.equal(binding.installed(), true)
  assert.deepEqual([...s1.registered.keys()].sort(), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  // Replace skills service: old service registrations must be disposed and new service populated.
  provideSkills(s2)
  assert.equal(injectCalls, 1, 'Cordis reuses the registered inject callback on service replacement')
  assert.deepEqual([...s1.registered.keys()], [], 'old skills service registrations cleaned on reload')
  assert.deepEqual([...s2.registered.keys()].sort(), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  assert.equal(binding.installed(), true)
  // A second reload still works (no permanent lock) and plugin teardown releases current registrations.
  const s3 = fakeService()
  provideSkills(s3)
  assert.deepEqual([...s2.registered.keys()], [])
  assert.deepEqual([...s3.registered.keys()].sort(), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  for (const dispose of [...pluginCleanups].reverse()) dispose()
  assert.deepEqual([...s3.registered.keys()], [], 'plugin disposal releases current role skill registrations')
  assert.equal(binding.installed(), false)
  // A stray callback after plugin disposal must not resurrect skills.
  provideSkills(fakeService())
  assert.equal(binding.installed(), false)
})
