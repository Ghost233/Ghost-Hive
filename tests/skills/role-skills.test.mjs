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
const {
  OWNER_TASK_HANDOFF, ROLE_PROTOCOL, roleSkillPointer, managerProtocolLines, ownerProtocolLines,
} = await import('../../plugin/dsh-ghost-hive/lib/skills/role-protocol.js')
const {
  OWNER_READ_ONLY_CONFIG_HINT, OWNER_WRITE_CONFIG_ENTRY,
  checkConsultWriteCapability, formatBatchPreflightSummary,
} = await import('../../plugin/dsh-ghost-hive/lib/consult-capability.js')
const { managerRolePointer, managerPlanRoleGuidance, managerPlanRoleLines } = await import('../../plugin/dsh-ghost-hive/lib/manager/role-guidance.js')
const { ownerCharterRoleLines, ownerHandoffRoleLines, OWNER_ROLE_GUIDANCE_VERSION } = await import('../../plugin/dsh-ghost-hive/lib/owner/role-guidance.js')

function nativeRegistry() {
  const ctx = new Context()
  new SkillRegistry(ctx)
  return ctx
}

test('role Skill files ship compact tool-oriented protocols without stale removed-mechanism history', () => {
  assert.equal(MANAGER_ROLE_SKILL, 'hive-manager')
  assert.equal(OWNER_ROLE_SKILL, 'hive-repo-owner')
  assert.equal(REVIEWER_ROLE_SKILL, 'hive-reviewer')
  assert.deepEqual(ROLE_SKILL_NAMES, { manager: 'hive-manager', owner: 'hive-repo-owner', reviewer: 'hive-reviewer' })

  const requiredTools = {
    'hive-manager': ['hive_read_project_map', 'hive_generate_repo_description', 'hive_plan_iteration', 'hive_takeover_issue', 'hive_check_accounts', 'hive_consult_owner', 'hive_exchange', 'hive_query_issue_progress', 'hive_owner_task_submit', 'hive_owner_task_status', 'hive_owner_task_execute', 'hive_tools'],
    'hive-repo-owner': ['[HIVE-PLAN-HANDOFF]', 'planReceipt', 'splitSummary', 'HIVE-REPLY', 'HIVE-REPO-NOTE', '[HIVE-CONSULT-REQUEST]', 'hive_owner_task_submit', 'hive_owner_task_status', 'hive_owner_task_execute'],
    'hive-reviewer': ['[HIVE-REVIEW]', 'hive_read_review', 'reviewerSandboxOverride', 'hive_submit_review_round', 'hive_read_work_records', 'hive_record_work', 'commandDigest', 'nativeSeq'],
  }

  for (const [role, name] of Object.entries(ROLE_SKILL_NAMES)) {
    const file = path.join(SKILLS_ROOT, name, 'SKILL.md')
    assert.ok(fs.existsSync(file), `missing Skill file for ${role}`)
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, new RegExp(`^name: ${name}$`, 'm'))
    assert.match(text, /^description: .+/m)
    assert.ok(text.length > 500 && text.length < 4000, `${name} size out of bounds: ${text.length}`)
    for (const token of requiredTools[name]) {
      assert.ok(text.includes(token), `${name} missing tool/protocol cue: ${token}`)
    }
    assert.ok(!text.includes('host-maintenance'), `${name} must not carry removed host-maintenance history`)
    assert.ok(!/DSH 0\.4\.0-rc\./.test(text), `${name} must not pin stale DSH RC version trivia`)
  }

  const manager = fs.readFileSync(path.join(SKILLS_ROOT, 'hive-manager/SKILL.md'), 'utf8')
  const owner = fs.readFileSync(path.join(SKILLS_ROOT, 'hive-repo-owner/SKILL.md'), 'utf8')
  assert.ok(manager.includes('#145') && owner.includes('#145'), 'both roles preserve confirmation gate')
  assert.ok(manager.includes('work_issue') && manager.includes('work_assign'), 'manager distinguishes sibling repos from Home Repo tools')
  assert.ok(manager.includes('delegated-session') && owner.includes('delegated-session'), 'roles name delegated-session execution')
  assert.deepEqual(['accepted', 'deferred', 'returned'].filter(s => !owner.includes(s)), [], 'owner lists all planReceipt results')
})

test('shared protocol is single-sourced with consult capability and preserves routing boundaries', () => {
  assert.equal(OWNER_READ_ONLY_CONFIG_HINT.includes(OWNER_TASK_HANDOFF), true, 'consult hint reuses OWNER_TASK_HANDOFF')
  assert.equal(managerProtocolLines().join('\n').includes(OWNER_TASK_HANDOFF), true, 'manager protocol reuses OWNER_TASK_HANDOFF')
  assert.equal(ownerProtocolLines().join('\n').includes(OWNER_TASK_HANDOFF), true, 'owner protocol reuses OWNER_TASK_HANDOFF')
  assert.ok(!OWNER_TASK_HANDOFF.includes('host-maintenance'), 'handoff constant omits removed history')
  assert.ok(OWNER_TASK_HANDOFF.includes('delegated-session'))
  assert.ok(OWNER_TASK_HANDOFF.includes('hive_owner_task_execute'))

  // Role pointers and wiring contracts.
  assert.match(roleSkillPointer('manager'), /hive-manager/)
  assert.match(roleSkillPointer('owner'), /hive-repo-owner/)
  assert.match(roleSkillPointer('reviewer'), /hive-reviewer/)
  assert.throws(() => roleSkillPointer('executor'), /unknown Hive role/)
  assert.equal(managerRolePointer(), roleSkillPointer('manager'))
  assert.equal(managerPlanRoleGuidance().skill, 'hive-manager')
  assert.equal(managerPlanRoleGuidance().version, 1)
  assert.ok(managerPlanRoleLines().some(line => line.includes('#145')))
  assert.ok(ownerCharterRoleLines().some(line => line.includes('hive-repo-owner')))
  assert.ok(ownerHandoffRoleLines().some(line => line.includes('hive-repo-owner')))
  assert.ok(ownerProtocolLines().some(line => line.includes('只读')))
  assert.ok(OWNER_ROLE_GUIDANCE_VERSION >= 2)
  assert.match(ROLE_PROTOCOL.intraRepo, /负责人/)
  assert.match(ROLE_PROTOCOL.crossRepo, /公共契约/)
  assert.match(ROLE_PROTOCOL.userDecision, /验收标准|扩大授权/)
})

test('checkConsultWriteCapability enforces read-only owner boundary with shared handoff guidance', () => {
  const readOnlyRepo = {
    workspaceId: 'ws-pay',
    repoName: 'payments',
    owner: { id: 'owner-pay', sessionId: 'sess-pay', permissionPreset: 'read-only' },
  }
  const writableRepo = {
    workspaceId: 'ws-pay',
    repoName: 'payments',
    owner: { id: 'owner-pay', sessionId: 'sess-pay', permissionPreset: 'workspace-write' },
  }

  // Write request against read-only owner is blocked with shared hint and structured config entry.
  const blocked = checkConsultWriteCapability({
    ctx: {},
    repo: readOnlyRepo,
    question: '请直接修改本仓配置文件并提交。',
  })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.code, 'OWNER_READ_ONLY_WRITE_REQUEST')
  assert.equal(blocked.details.configEntry, OWNER_WRITE_CONFIG_ENTRY)
  assert.equal(blocked.details.configHint, OWNER_READ_ONLY_CONFIG_HINT)
  assert.ok(blocked.message.includes(OWNER_TASK_HANDOFF))
  assert.ok(blocked.message.includes('/hive-init'))
  assert.ok(blocked.message.includes('只读'))
  assert.ok(blocked.message.includes('身份授权'))

  // Ordinary read-only inquiry and protocol envelopes stay allowed.
  assert.equal(checkConsultWriteCapability({ ctx: {}, repo: readOnlyRepo, question: '修改超时参数会影响哪些调用方？' }).allowed, true)
  assert.equal(checkConsultWriteCapability({ ctx: {}, repo: readOnlyRepo, question: '[HIVE-PLAN-HANDOFF]\n请逐单安排并修改配置。' }).allowed, true)
  assert.equal(checkConsultWriteCapability({ ctx: {}, repo: readOnlyRepo, question: '[HIVE-REPO-NOTE-REQUEST] 补充说明' }).allowed, true)

  // Writable owner passes preflight even for explicit write request.
  assert.equal(checkConsultWriteCapability({ ctx: {}, repo: writableRepo, question: '请直接修改本仓配置文件。' }).allowed, true)

  // Batch summary includes shared hint only when read-only writes are intercepted.
  const okSummary = formatBatchPreflightSummary({ total: 2, allowedCount: 2, blockedCount: 0, readOnlyWriteBlockedCount: 0 })
  assert.ok(!okSummary.includes(OWNER_TASK_HANDOFF))
  const blockedSummary = formatBatchPreflightSummary({ total: 3, allowedCount: 2, blockedCount: 1, readOnlyWriteBlockedCount: 1 })
  assert.ok(blockedSummary.includes(OWNER_TASK_HANDOFF))
  assert.ok(blockedSummary.includes('1 项'))
})

test('loadRoleSkills returns native registrations for management and review', () => {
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
  assert.ok(listed.every(item => item.provider === 'runtime' && item.source === 'bundled'))
  assert.ok(listed.every(item => item.invocation.modelInvocable && item.invocation.userInvocable))
  const manager = await ctx.skills.get('hive-manager', { cwd: '/tmp' })
  const owner = await ctx.skills.get('hive-repo-owner', { cwd: '/tmp' })
  assert.equal(manager.content, fs.readFileSync(path.join(SKILLS_ROOT, 'hive-manager/SKILL.md'), 'utf8'))
  assert.equal(owner.content, fs.readFileSync(path.join(SKILLS_ROOT, 'hive-repo-owner/SKILL.md'), 'utf8'))
  assert.equal(await ctx.skills.get('hive-executor', { cwd: '/tmp' }), undefined, 'executor side is registered separately')
  for (const dispose of disposers) dispose()
  assert.deepEqual(await ctx.skills.list({ cwd: '/tmp' }), [])
})

test('registered reviewer links existing specialist reference guides', async () => {
  const ctx = nativeRegistry()
  const disposers = registerRoleSkills(ctx.skills)
  try {
    const reviewer = await ctx.skills.get('hive-reviewer', { cwd: '/tmp' })
    const root = path.join(SKILLS_ROOT, 'hive-reviewer')
    assert.equal(reviewer.resourceBase.path, root)
    for (const guide of ['references/requirements.md', 'references/code.md']) {
      assert.ok(reviewer.content.includes(`](${guide})`), `missing link to ${guide}`)
      assert.match(fs.readFileSync(path.join(root, guide), 'utf8'), /^# .+/)
    }
    assert.match(reviewer.content, /reviewerSandboxOverride.*read-only/)
    assert.match(reviewer.content, /hive_tools\(group="records"\)/)
  } finally {
    for (const dispose of disposers) dispose()
  }
})

test('installRoleSkills follows native lifecycle, cleans up on service reload and tolerates missing skills service', async () => {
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

  const absent = installRoleSkills({ get: () => undefined, skills: undefined, effect: () => {} })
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
  const fakeCtx = {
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
    if (active) for (const dispose of [...active.effects].reverse()) dispose()
    active = { service, effects: [] }
    if (injection) injection(makeScope())
  }
  provideSkills(s1)
  const reloadBinding = installRoleSkills(fakeCtx)
  assert.equal(injectCalls, 1)
  assert.deepEqual([...s1.registered.keys()].sort(), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  provideSkills(s2)
  assert.equal(injectCalls, 1)
  assert.deepEqual([...s1.registered.keys()], [])
  assert.deepEqual([...s2.registered.keys()].sort(), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  const s3 = fakeService()
  provideSkills(s3)
  assert.deepEqual([...s2.registered.keys()], [])
  assert.deepEqual([...s3.registered.keys()].sort(), ['hive-manager', 'hive-repo-owner', 'hive-reviewer'])
  for (const dispose of [...pluginCleanups].reverse()) dispose()
  assert.deepEqual([...s3.registered.keys()], [])
  assert.equal(reloadBinding.installed(), false)
  provideSkills(fakeService())
  assert.equal(reloadBinding.installed(), false)
})
