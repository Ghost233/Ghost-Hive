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

test('#206 executor Skill file ships compact tool, boundary and re-entry protocol', () => {
  assert.equal(EXECUTOR_ROLE_SKILL, 'hive-executor')
  const file = path.join(SKILLS_ROOT, 'hive-executor', 'SKILL.md')
  assert.ok(fs.existsSync(file), 'missing hive-executor SKILL.md')
  const skill = fs.readFileSync(file, 'utf8')
  assert.match(skill, /^name: hive-executor$/m)
  assert.match(skill, /^description: .+/m)
  assert.ok(skill.length > 1000 && skill.length < 4000, `executor skill size out of bounds: ${skill.length}`)
  for (const cue of [
    '[HIVE-DISPATCH', '[HIVE-RESUME', 'git rev-parse --abbrev-ref HEAD', '# [HIVE-TEST]',
    'hive_return_task_result', 'HIVE-RESULT', 'hive_exchange', 'target=owner',
    'owner/repo#N', 'modelInvocable=false', 'scope-request',
  ]) {
    assert.ok(skill.includes(cue), `executor skill missing tool/protocol cue: ${cue}`)
  }
})

test('#206 executor wake/re-entry builders adapt to worktree mode, reuse boundaries and missing URL', () => {
  assert.match(executorRolePointer(), /hive-executor/)
  const protocol = executorProtocolLines()
  assert.equal(protocol[0], '执行者协议：')
  assert.ok(EXECUTOR_PROTOCOL.skills.includes('modelInvocable=false'))
  assert.ok(protocol.some(line => line.includes('hive_return_task_result')))

  const record = {
    issueKey: 'acme-org/service#22', spaceId: 'sp-1',
    worktreePath: '/repo/.worktrees/issue-22', branch: 'issue/22-handoff',
    owner: 'acme-org', repo: 'service', baseCommit: 'a'.repeat(40),
  }
  const intake = {
    url: 'https://github.com/acme-org/service/issues/22', title: '执行者接手工作',
    baseline: { title: '执行者接手工作', body: '## 验收标准\n- [ ] 完成可核验动作', bodyTruncated: false, state: 'OPEN' },
  }

  // Standard worktree mode with spaceId and reuse boundary.
  const wake = executorWakeLines({
    record: { ...record, lastReuse: { fromIssueKey: 'acme-org/service#21' } },
    intake,
  }).join('\n')
  assert.ok(wake.includes('spaceId=sp-1'))
  assert.ok(wake.includes('/repo/.worktrees/issue-22'))
  assert.ok(wake.includes('repository=acme-org/service'))
  assert.ok(wake.includes('acme-org/service#21'), 'reused session names previous ticket boundary')

  // Missing spaceId & missing URL fall back to read-only lookup guidance.
  const bare = executorWakeLines({
    record: { issueKey: 'acme-org/service#23', worktreeMode: 'no-worktree', workKind: 'investigation' },
    intake: null,
  }).join('\n')
  assert.ok(bare.includes('hive_list_spaces'))
  assert.ok(bare.includes('无工作树模式'))
  assert.ok(bare.includes('调查任务'))
  assert.match(bare, /只读获取原文/)

  // Re-entry checklist surfaces short SHAs and checked acceptance count.
  const reentry = executorReentryLines({
    record: { ...record, resume: { headCommit: 'b'.repeat(40) } },
    intake: { ...intake, number: 22, repoKey: 'github.com/acme-org/service' },
    classification: {
      acceptance: { checked: ['第一项已完成'], remaining: ['第二项待做'] },
      evidenceSummary: { headCommit: 'b'.repeat(40) },
    },
  }).join('\n')
  assert.ok(reentry.includes('aaaaaaaa'))
  assert.ok(reentry.includes('bbbbbbbb'))
  assert.ok(reentry.includes('已核实验收 1 项'))
  assert.ok(reentry.includes('target=owner'))
  assert.ok(reentry.includes('repository=acme-org/service'))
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
