import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ACTION_POLICY_PRIORITY,
  START_ACTIONS,
  normalizeStartPolicy,
  resolveActionPolicy,
  describeActionPolicyResolution,
  isStartAction,
} from '../../plugin/dsh-ghost-hive/lib/authorization/start-policy.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { parseStartAuthorizationCommand, createStartAuthorizationCommandHandler } from '../../plugin/dsh-ghost-hive/lib/start/command.js'

const REPO_A = 'github.com/acme/repo'
const REPO_B = 'github.com/acme/other'
const TARGET_A = { spaceId: 'space-1', repoKey: REPO_A, issueKey: `${REPO_A}#12` }
const TARGET_A2 = { spaceId: 'space-1', repoKey: REPO_A, issueKey: `${REPO_A}#13` }
const TARGET_B = { spaceId: 'space-1', repoKey: REPO_B, issueKey: `${REPO_B}#12` }
const REPO_C = 'github.com/acme/third'
const TARGET_OTHER_SPACE = { spaceId: 'space-2', repoKey: REPO_C, issueKey: `${REPO_C}#12` }

const SLOT_ORDER = ['task:action', 'task:default', 'repo:action', 'repo:default', 'space:action', 'space:default', 'global:action', 'global:default']

function withSlot(slot, rule) {
  const raw = { global: {}, space: {}, repo: {}, task: {} }
  const tables = { global: [raw.global], space: [raw.space['space-1']], repo: [raw.repo[REPO_A]], task: [raw.task[TARGET_A.issueKey]] }
  const scopeOwners = { global: null, space: 'space-1', repo: REPO_A, task: TARGET_A.issueKey }
  const startAt = SLOT_ORDER.indexOf(slot)
  for (const current of SLOT_ORDER.slice(startAt)) {
    const [level, kind] = current.split(':')
    const owner = scopeOwners[level]
    const entry = owner === null ? raw[level] : (raw[level][owner] ??= {})
    if (kind === 'action') {
      if (!entry.actions) entry.actions = {}
      entry.actions.start = { mode: 'full' }
    } else {
      entry.mode = 'full'
    }
  }
  const [level, kind] = slot.split(':')
  const owner = scopeOwners[level]
  const entry = owner === null ? raw[level] : raw[level][owner]
  if (kind === 'action') entry.actions.start = { ...rule }
  else Object.assign(entry, rule)
  return normalizeStartPolicy(raw)
}

test('policy exposes the fixed action-priority contract with forbidden first', () => {
  assert.deepEqual(START_ACTIONS, ['discover', 'takeover', 'start', 'merge', 'publish', 'deploy', 'cleanup'])
  assert.deepEqual(ACTION_POLICY_PRIORITY.map(item => item.key), [
    'forbidden', 'task:action', 'task:default', 'repo:action', 'repo:default',
    'space:action', 'space:default', 'global:action', 'global:default',
  ])
  assert.equal(ACTION_POLICY_PRIORITY[0].label, '禁止优先')
  assert.equal(isStartAction('start'), true)
  assert.equal(isStartAction('starting'), false)
  const resolved = resolveActionPolicy(normalizeStartPolicy(null), TARGET_A, 'start')
  assert.equal(resolved.action, 'start')
  assert.equal(resolved.mode, 'manual')
  assert.equal(resolved.modeSource, 'global')
  assert.equal(resolved.modeSourceRule, 'global:default')
  assert.equal(resolved.forbidden, false)
})

test('action rules beat their own scope default, and every lower layer respects the exact order', () => {
  // Each case configures every lower slot as a competing mode; only the selected slot may win.
  const cases = [
    ['global:action', { mode: 'manual' }, 'manual'],
    ['global:default', { mode: 'model' }, 'model'],
    ['space:action', { mode: 'model' }, 'model'],
    ['space:default', { mode: 'manual' }, 'manual'],
    ['repo:action', { mode: 'allowlist', allowlist: [TARGET_A.issueKey] }, 'allowlist'],
    ['repo:default', { mode: 'manual' }, 'manual'],
    ['task:action', { mode: 'model' }, 'model'],
    ['task:default', { mode: 'manual' }, 'manual'],
  ]
  for (const [slot, rule, expected] of cases) {
    const policy = withSlot(slot, rule)
    const resolved = resolveActionPolicy(policy, TARGET_A, 'start')
    assert.equal(resolved.mode, expected, slot)
    assert.equal(resolved.modeSourceRule, slot, slot)
    assert.equal(resolved.rules.filter(item => item.selectedForMode).length, 1, slot)
  }
})

test('forbidden at any layer wins over every relaxation, including action and default rules', () => {
  const placements = [
    ['global:default', policy => { policy.global.forbidden = true }, 'global'],
    ['global:action', policy => { policy.global.actions.start.forbidden = true }, 'global'],
    ['space:default', policy => { policy.space['space-1'].forbidden = true }, 'space'],
    ['space:action', policy => { policy.space['space-1'].actions.start.forbidden = true }, 'space'],
    ['repo:default', policy => { policy.repo[REPO_A].forbidden = true }, 'repo'],
    ['repo:action', policy => { policy.repo[REPO_A].actions.start.forbidden = true }, 'repo'],
    ['task:default', policy => { policy.task[TARGET_A.issueKey].forbidden = true }, 'task'],
    ['task:action', policy => { policy.task[TARGET_A.issueKey].actions.start.forbidden = true }, 'task'],
  ]
  for (const [slot, apply, level] of placements) {
    const raw = {
      global: { mode: 'full', actions: { start: { mode: 'full' } } },
      space: { 'space-1': { mode: 'full', actions: { start: { mode: 'full' } } } },
      repo: { [REPO_A]: { mode: 'full', actions: { start: { mode: 'full' } } } },
      task: { [TARGET_A.issueKey]: { mode: 'full', actions: { start: { mode: 'full' } } } },
    }
    apply(raw)
    const resolved = resolveActionPolicy(normalizeStartPolicy(raw), TARGET_A, 'start')
    assert.equal(resolved.forbidden, true, slot)
    assert.equal(resolved.forbiddenSource, level, slot)
    assert.equal(resolved.forbiddenRule, slot, slot)
    assert.equal(resolved.mode, 'full', `${slot}: mode is still reported for inspection`)
    assert.equal(resolved.rules.find(item => item.key === slot).forbiddenMatch, true, slot)
  }
})

test('multiple prohibitions report the highest-priority source first and retain all sources', () => {
  const policy = normalizeStartPolicy({
    global: { mode: 'full', forbidden: true, actions: { start: { forbidden: true } } },
    repo: { [REPO_A]: { mode: 'full', actions: { start: { forbidden: true } } } },
    task: { [TARGET_A.issueKey]: { mode: 'full' } },
  })
  const resolved = resolveActionPolicy(policy, TARGET_A, 'start')
  assert.equal(resolved.forbiddenRule, 'repo:action')
  assert.equal(resolved.forbiddenSource, 'repo')
  assert.deepEqual(resolved.forbiddenSources.map(item => item.key), ['repo:action', 'global:action', 'global:default'])
  // The task relaxation is unrelated to prohibition and still does not survive it.
  assert.equal(resolved.modeSourceRule, 'task:default')
})

test('action-specific rules only affect that action; other actions and non-matching targets are isolated', () => {
  const policy = normalizeStartPolicy({
    global: { mode: 'full', actions: { start: { mode: 'manual' }, publish: { forbidden: true } } },
    space: { 'space-1': { mode: 'manual', actions: { start: { mode: 'model' }, merge: { mode: 'manual' } } } },
    repo: { [REPO_A]: { mode: 'manual', actions: { start: { mode: 'allowlist', allowlist: [TARGET_A.issueKey] }, deploy: { forbidden: true } } } },
    task: { [TARGET_A.issueKey]: { mode: 'full', actions: { start: { mode: 'manual' } } } },
  })
  // Tightened task over repo/space/global, for the one task only.
  const task = resolveActionPolicy(policy, TARGET_A, 'start')
  assert.equal(task.mode, 'manual')
  assert.equal(task.modeSourceRule, 'task:action')
  // Sibling task in the same repo still reaches the repo action rule; task default was not applied to it.
  const sibling = resolveActionPolicy(policy, TARGET_A2, 'start')
  assert.equal(sibling.mode, 'allowlist')
  assert.equal(sibling.modeSourceRule, 'repo:action')
  assert.deepEqual(sibling.allowlist, [TARGET_A.issueKey])
  // Another repo in the same space falls to the space action rule, not the target repo's rule.
  const otherRepo = resolveActionPolicy(policy, TARGET_B, 'start')
  assert.equal(otherRepo.mode, 'model')
  assert.equal(otherRepo.modeSourceRule, 'space:action')
  // Another space still reaches the global action rule.
  const otherSpace = resolveActionPolicy(policy, TARGET_OTHER_SPACE, 'start')
  assert.equal(otherSpace.mode, 'manual')
  assert.equal(otherSpace.modeSourceRule, 'global:action')
  // Other actions never inherit start overrides or unrelated action prohibitions.
  const publish = resolveActionPolicy(policy, TARGET_A, 'publish')
  assert.equal(publish.forbidden, true)
  assert.equal(publish.forbiddenRule, 'global:action')
  assert.equal(publish.modeSourceRule, 'task:default')
  const merge = resolveActionPolicy(policy, TARGET_A, 'merge')
  assert.equal(merge.forbidden, false)
  assert.equal(merge.modeSourceRule, 'task:default')
  const deploy = resolveActionPolicy(policy, TARGET_A, 'deploy')
  assert.equal(deploy.forbiddenRule, 'repo:action')
  const cleanup = resolveActionPolicy(policy, TARGET_A, 'cleanup')
  assert.equal(cleanup.forbidden, false)
  assert.equal(cleanup.modeSourceRule, 'task:default')
})

test('local widening and tightening are visible with exact sources and explanation order', () => {
  // Global human control is widened for one repository and one single task.
  const widened = normalizeStartPolicy({
    global: { mode: 'manual' },
    repo: { [REPO_A]: { actions: { start: { mode: 'full', allowlist: [TARGET_A.issueKey] } } } },
    task: { [TARGET_A.issueKey]: { actions: { start: { mode: 'allowlist', allowlist: [TARGET_A2.issueKey] } } } },
  })
  const task = resolveActionPolicy(widened, TARGET_A, 'start')
  assert.equal(task.mode, 'allowlist')
  assert.equal(task.modeSourceRule, 'task:action')
  const sibling = resolveActionPolicy(widened, TARGET_A2, 'start')
  assert.equal(sibling.mode, 'full')
  assert.equal(sibling.modeSourceRule, 'repo:action')
  assert.deepEqual(sibling.allowlist, [TARGET_A.issueKey], 'the repository action allowlist remains visible, but it names task #12, not sibling #13')
  assert.equal(sibling.allowlist.includes(TARGET_A2.issueKey), false)
  assert.equal(resolveActionPolicy(widened, TARGET_B, 'start').modeSourceRule, 'global:default')
  assert.equal(resolveActionPolicy(widened, TARGET_OTHER_SPACE, 'start').modeSource, 'global')

  // Global full autonomy is tightened at repository, task and space scope.
  const tightened = normalizeStartPolicy({
    global: { mode: 'full' },
    space: { 'space-1': { mode: 'model', actions: { start: { mode: 'manual' } } } },
    repo: { [REPO_A]: { mode: 'manual', actions: { start: { mode: 'allowlist', allowlist: [TARGET_A.issueKey] } } } },
    task: { [TARGET_A2.issueKey]: { actions: { start: { forbidden: true } } } },
  })
  const task12 = resolveActionPolicy(tightened, TARGET_A, 'start')
  assert.deepEqual([task12.mode, task12.modeSourceRule, task12.forbidden], ['allowlist', 'repo:action', false])
  const task13 = resolveActionPolicy(tightened, TARGET_A2, 'start')
  assert.deepEqual([task13.forbidden, task13.forbiddenRule, task13.modeSourceRule], [true, 'task:action', 'repo:action'])
  const otherRepo = resolveActionPolicy(tightened, TARGET_B, 'start')
  assert.deepEqual([otherRepo.mode, otherRepo.modeSourceRule], ['manual', 'space:action'])
  const otherSpace = resolveActionPolicy(tightened, TARGET_OTHER_SPACE, 'start')
  assert.deepEqual([otherSpace.mode, otherSpace.modeSourceRule], ['full', 'global:default'])

  const lines = describeActionPolicyResolution(tightened, TARGET_A2, 'start')
  const at = prefix => lines.findIndex(line => line.includes(prefix))
  assert.ok(at('禁止优先') >= 0)
  assert.ok(at('禁止优先') < at('任务临时设置'))
  assert.ok(at('任务临时设置') < at('仓库动作'))
  assert.ok(at('仓库动作') < at('仓库默认'))
  assert.ok(at('仓库默认') < at('空间动作'))
  assert.ok(at('空间动作') < at('空间默认'))
  assert.ok(at('空间默认') < at('全局动作'))
  assert.ok(at('全局动作') < at('全局默认'))
  assert.match(lines.join('\n'), /生效.*task:action|task:action.*生效/)
  assert.match(lines.join('\n'), /完全授权|allowlist|禁止/)
})

test('store persists action/default overrides separately and removes only what the user clears', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-start-override-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'start-authorization.json')
  const store = openStartAuthorizationStore({ filePath: file })
  store.setMode({ scope: 'global' }, 'full')
  store.setMode({ scope: 'global' }, 'manual', { action: 'start' })
  store.setMode({ scope: 'repo', id: REPO_A }, 'manual')
  store.setMode({ scope: 'repo', id: REPO_A }, 'allowlist', { action: 'start' })
  store.addAllow({ scope: 'repo', id: REPO_A }, TARGET_A.issueKey, { action: 'start' })
  store.setForbidden({ scope: 'task', id: TARGET_A.issueKey }, true, { action: 'start' })
  assert.equal(store.policy().global.mode, 'full')
  assert.equal(store.policy().global.actions.start.mode, 'manual')
  assert.deepEqual(store.policy().repo[REPO_A].actions.start.allowlist, [TARGET_A.issueKey])
  const resolved = resolveActionPolicy(store.policy(), TARGET_A, 'start')
  assert.deepEqual([resolved.forbiddenRule, resolved.modeSourceRule], ['task:action', 'repo:action'])
  assert.equal(resolveActionPolicy(store.policy(), TARGET_A, 'publish').modeSourceRule, 'repo:default')
  assert.equal(resolveActionPolicy(store.policy(), TARGET_A, 'publish').forbidden, false)

  const reopened = openStartAuthorizationStore({ filePath: file })
  assert.deepEqual(reopened.policy(), store.policy())
  const revision = reopened.revision()
  assert.equal(reopened.setMode({ scope: 'repo', id: REPO_A }, 'full', { action: 'start' }).changed, true)
  assert.equal(reopened.revision(), revision + 1)
  assert.throws(() => reopened.setMode({ scope: 'repo', id: REPO_A }, 'full', { action: 'unknown' }), error => error.code === 'START_POLICY_ACTION_INVALID')
  reopened.setForbidden({ scope: 'task', id: TARGET_A.issueKey }, false, { action: 'start' })
  assert.equal(reopened.policy().task[TARGET_A.issueKey], undefined, 'removing the only action rule removes the now-empty task entry')
  assert.equal(reopened.clearScope({ scope: 'task', id: TARGET_A.issueKey }, { action: 'start' }).changed, false, 'already removed task override is a no-op')
  reopened.setMode({ scope: 'task', id: TARGET_A.issueKey }, 'full', { action: 'start' })
  assert.equal(reopened.policy().task[TARGET_A.issueKey].actions.start.mode, 'full')
  reopened.clearScope({ scope: 'task', id: TARGET_A.issueKey }, { action: 'start' })
  assert.equal(reopened.policy().task[TARGET_A.issueKey], undefined, 'empty action-only entry is removed')
  reopened.clearScope({ scope: 'global' }, { action: 'start' })
  assert.equal(reopened.policy().global.actions, undefined)
  assert.equal(reopened.policy().global.mode, 'full', 'removing an action override keeps the global default')
  assert.throws(() => reopened.clearScope({ scope: 'global' }), error => error.code === 'START_POLICY_SCOPE_REQUIRED')
  assert.throws(() => normalizeStartPolicy({ global: { actions: { stare: { mode: 'full' } } } }), error => error.code === 'START_POLICY_ACTION_INVALID')
})

test('user command grammar and handler set/show/explain action overrides only through the slash entry', async (t) => {
  assert.deepEqual(parseStartAuthorizationCommand(`/hive-start-auth set repo:${REPO_A} start full`), {
    action: 'set', position: { scope: 'repo', id: REPO_A }, mode: 'full', policyAction: 'start',
  })
  assert.equal(parseStartAuthorizationCommand(`set repo:${REPO_A} default manual`).policyAction, null)
  assert.equal(parseStartAuthorizationCommand(`set repo:${REPO_A} manual`).policyAction ?? null, null, 'legacy default syntax keeps its #104 object shape')
  assert.match(parseStartAuthorizationCommand('set global stare full').error, /动作/)
  assert.equal(parseStartAuthorizationCommand(`forbid task:${TARGET_A.issueKey} start`).policyAction, 'start')
  assert.equal(parseStartAuthorizationCommand(`forbid task:${TARGET_A.issueKey}`).policyAction ?? null, null)
  assert.deepEqual(parseStartAuthorizationCommand(`allow repo:${REPO_A} start ${TARGET_A.issueKey}`), { action: 'allow', position: { scope: 'repo', id: REPO_A }, target: TARGET_A.issueKey, policyAction: 'start' })
  assert.equal(parseStartAuthorizationCommand(`clear task:${TARGET_A.issueKey} start`).policyAction, 'start')
  assert.deepEqual(parseStartAuthorizationCommand(`explain start ${TARGET_A.issueKey} space:space-1`), { action: 'explain', policyAction: 'start', issueKey: TARGET_A.issueKey, spaceId: 'space-1' })
  assert.deepEqual(parseStartAuthorizationCommand(`explain ${TARGET_A.issueKey}`), { action: 'explain', policyAction: 'start', issueKey: TARGET_A.issueKey, spaceId: null })
  assert.match(parseStartAuthorizationCommand('explain start bad').error, /完整|格式/)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-start-override-command-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'start-authorization.json')
  const store = openStartAuthorizationStore({ filePath: file })
  const handler = createStartAuthorizationCommandHandler({ store, authorization: { pending: () => [], history: () => [] } })
  assert.equal((await handler({ rawInput: `set repo:${REPO_A} start full` })).kind, 'success')
  assert.equal(store.policy().repo[REPO_A].mode, undefined, 'action syntax must not overwrite the repository default')
  assert.equal(store.policy().repo[REPO_A].actions.start.mode, 'full')
  assert.equal((await handler({ rawInput: `set repo:${REPO_A} manual` })).kind, 'success')
  assert.equal(store.policy().repo[REPO_A].mode, 'manual')
  assert.equal(store.policy().repo[REPO_A].actions.start.mode, 'full', 'changing the default leaves the action override intact')
  assert.equal((await handler({ rawInput: `set global default full` })).kind, 'success')
  assert.equal(store.policy().global.mode, 'full')
  assert.equal((await handler({ rawInput: `forbid task:${TARGET_A.issueKey} start` })).kind, 'success')
  assert.notEqual(store.policy().task[TARGET_A.issueKey].forbidden, true, 'action forbid must not become a blanket default forbid')
  assert.equal(store.policy().task[TARGET_A.issueKey].actions.start.forbidden, true)
  const persisted = openStartAuthorizationStore({ filePath: file })
  assert.equal(resolveActionPolicy(persisted.policy(), TARGET_A, 'start').forbidden, true)
  assert.equal(resolveActionPolicy(persisted.policy(), TARGET_A2, 'start').mode, 'full')
  const show = await handler({ rawInput: 'show' })
  assert.equal(show.kind, 'success')
  for (const label of ['禁止优先', '任务临时设置', '仓库动作', '仓库默认', '空间动作', '空间默认', '全局动作', '全局默认']) assert.match(show.text, new RegExp(label))
  assert.match(show.text, /start/)
  const explain = await handler({ rawInput: `explain start ${TARGET_A.issueKey} space:space-1` })
  assert.equal(explain.kind, 'success')
  assert.match(explain.text, /task:action/)
  assert.match(explain.text, /禁止/)
  assert.equal((await handler({ rawInput: `clear task:${TARGET_A.issueKey} start` })).kind, 'success')
  assert.equal(store.policy().task[TARGET_A.issueKey], undefined)
})
