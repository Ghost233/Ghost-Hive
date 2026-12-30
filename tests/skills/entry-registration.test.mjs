import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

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
const { loadRoleSkills } = await import('../../plugin/dsh-ghost-hive/lib/skills/role-skills.js')
const { loadExecutorSkills } = await import('../../plugin/dsh-ghost-hive/lib/skills/executor-skills.js')
const { loadIssueWorkflowSkills } = await import('../../plugin/dsh-ghost-hive/lib/skills/issue-workflow.js')

function boot(t, { withSkills = true } = {}) {
  const nativeCtx = withSkills ? new Context() : null
  if (nativeCtx) new SkillRegistry(nativeCtx)
  const captured = []
  const noop = () => {}
  const effects = []
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {},
    sessionController: {},
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
    skills: nativeCtx?.skills,
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, reflect: { provide: noop },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose) },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-role-entry-'))
  t.after(() => {
    try { for (const dispose of effects.reverse()) dispose() }
    finally { fs.rmSync(stateDir, { recursive: true, force: true }) }
  })
  apply(ctx, { stateDir })
  return { ctx, captured, nativeCtx, stateDir }
}

test('maintenance receipts surface readiness and omitted details for large batches', t => {
  const { captured } = boot(t)
  const items = Array.from({ length: 50 }, (_, i) => ({ displayName: `service-${i}`, operation: 'check-status', status: 'succeeded',
    readiness: i ? 'ready' : 'blocked', verification: { accountFixed: true, ignoreActive: true, remoteVerified: i > 0 } }))
  for (const name of ['hive_owner_task_submit', 'hive_owner_task_status']) {
    const tool = captured.find(t => t.name === name)
    const text = tool.output.render({}, { items, counts: { total: 60 } })[0].text
    assert.match(text, /service-0.*受阻.*开发分支/)
    assert.match(text, /展示.*60/)
  }
})

test('real plugin entry apply registers manager/owner/executor skills on the native skills service and still wires tools', async t => {
  const { captured, nativeCtx, stateDir } = boot(t)
  const names = captured.map(item => item.name)
  assert.ok(names.includes('hive_read_project_map'))
  assert.ok(names.includes('hive_plan_iteration'))
  assert.ok(names.includes('hive_consult_owner'))
  const exchange = captured.find(tool => tool.name === 'hive_exchange')
  assert.match(exchange.description, /owner.*consultation|consultation.*never.*start/i)
  const target = exchange.parameters.properties.target.description
  assert.match(target, /owner\/repo#N/)
  assert.match(target, /owner/)
  assert.match(target, /never create or start execution|不.*启动.*开发|不会.*启动/i)
  const listed = await nativeCtx.skills.list({ cwd: stateDir })
  assert.deepEqual(listed.map(item => item.name), ['hive-executor', 'hive-init', 'hive-manager', 'hive-repo-owner', 'hive-reviewer', 'issue-workflow'])
  assert.ok(names.includes('hive_check_accounts'))
  const init = await nativeCtx.skills.get('hive-init', { cwd: stateDir })
  assert.equal(init.invocation.modelInvocable, false)
  assert.equal(init.invocation.userInvocable, true)
  assert.equal(init.content, fs.readFileSync(init.path, 'utf8'))
  const manager = await nativeCtx.skills.get('hive-manager', { cwd: stateDir })
  assert.equal(manager.content, loadRoleSkills()[0].content)
  const owner = await nativeCtx.skills.get('hive-repo-owner', { cwd: stateDir })
  assert.equal(owner.content, loadRoleSkills()[1].content)
  const executor = await nativeCtx.skills.get('hive-executor', { cwd: stateDir })
  assert.equal(executor.content, loadExecutorSkills()[0].content)
  const workflow = await nativeCtx.skills.get('issue-workflow', { cwd: stateDir })
  assert.equal(workflow.content, loadIssueWorkflowSkills()[0].content)
})

test('real plugin entry still applies when optional native skills service is absent', async t => {
  const { captured } = boot(t, { withSkills: false })
  const names = captured.map(item => item.name)
  assert.ok(names.includes('hive_read_project_map'))
  assert.ok(names.includes('hive_plan_iteration'))
  assert.ok(names.includes('hive_exchange'))
})
