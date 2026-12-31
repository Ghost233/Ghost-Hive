import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { installManagedTimelineIsolation } from '../plugin/dsh-ghost-hive/lib/managed-timeline.js'
import { openParticipationStore } from '../plugin/dsh-ghost-hive/lib/participation.js'

function fixture() {
  const hooks = new Map()
  const agents = []
  const effects = []
  const ctx = {
    agents: { list: () => agents },
    on(event, handler) { hooks.set(event, handler) },
    effect(start) { effects.push(start()) },
  }
  function createAgent(id) {
    const scopes = new Map()
    const sections = new Map()
    const contexts = new Map()
    const denies = new Map()
    const guards = new Map()
    const refreshes = []
    const add = (map, key, value) => {
      assert.equal(map.has(key), false, 'duplicate scoped registration')
      map.set(key, value)
      return () => map.delete(key)
    }
    const scope = Symbol(id)
    const createFiber = () => ({ ctx: { extend: props => props } })
    const carrier = { plugin: createFiber, use: createFiber }
    const scoped = createScope(carrier, scope).ctx
    const agent = {
      session: { id },
      ctx: {
        ...scoped,
        on: (event, handler) => add(scopes, event, handler),
        systemPrompt: {
          section: value => add(sections, value.name, value),
          context: value => add(contexts, value.name, value),
        },
        tools: {
          guard: handler => add(guards, 'guard', handler),
          restrict({ deny }) {
            const remove = add(denies, 'deny', deny)
            refreshes.push(scopes.has('timeline/installation'))
            return () => { remove(); refreshes.push(scopes.has('timeline/installation')) }
          },
        },
      },
      scopes, sections, contexts, denies, guards, refreshes,
    }
    agents.push(agent)
    hooks.get('agent/created')?.({ agent })
    return agent
  }
  return { ctx, hooks, effects, createAgent }
}

test('isolates already-open and newly managed sessions while ordinary Timeline stays untouched', async () => {
  const { ctx, hooks, effects, createAgent } = fixture()
  const ordinary = createAgent('ordinary')
  const historical = createAgent('historical')
  const managed = new Set(['historical'])
  installManagedTimelineIsolation(ctx, id => managed.has(id))

  for (const role of ['manager', 'owner', 'executor', 'participant', 'reviewer', 'adjudicator', 'supervisor']) {
    managed.add(role)
    const agent = createAgent(role)
    const installations = [{ scope: undefined }]
    agent.scopes.get('timeline/installation')(installations)
    assert.deepEqual(installations, [{ scope: undefined }, { scope: scopeOf(agent.ctx) }])
    assert.equal(agent.sections.get('timeline:planning').text, '')
    assert.equal(agent.contexts.get('timeline:state').text, '')
    assert.equal(agent.contexts.get('timeline:maintenance').text, '')
    assert.deepEqual(agent.denies.get('deny'), ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply'])
    assert.equal(agent.guards.get('guard')({ agent, name: 'timeline_tasks' }).info.code, 'TIMELINE_DISABLED_FOR_MANAGED')
    assert.equal(agent.guards.get('guard')({ agent: ordinary, name: 'timeline_tasks' }), undefined)
    assert.equal(agent.guards.get('guard')({ agent, name: 'todo_write' }), undefined)
    assert.deepEqual(agent.refreshes, [true])
  }
  assert.equal(historical.scopes.size, 1)
  assert.equal(ordinary.scopes.size, 0)
  assert.equal(ordinary.sections.size, 0)
  assert.equal(ordinary.denies.size, 0)

  const reassigned = createAgent('reassigned')
  managed.add('reassigned')
  hooks.get('agent/inbox/claimed')({ agent: reassigned })
  assert.equal(reassigned.scopes.size, 1)
  managed.delete('reassigned')
  hooks.get('tools/result')({ name: 'hive_update_owner' })
  assert.equal(reassigned.scopes.size, 0)
  assert.equal(reassigned.contexts.size, 0)
  assert.deepEqual(reassigned.refreshes, [true, false])

  hooks.get('agent/disposed')({ agent: historical })
  assert.equal(historical.scopes.size, 0)
  assert.equal(historical.guards.size, 0)
  effects.forEach(dispose => dispose())
})

test('isolates a participant on its first request before the delivery receipt', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-timeline-participant-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openParticipationStore(path.join(root, 'participations.json'))
  const { ctx, hooks, createAgent } = fixture()
  const participant = createAgent('participant')
  const helper = createAgent('helper')
  const ordinary = createAgent('ordinary')
  const issue = {
    issueKey: 'github.com/org/repo#10',
    assignments: [
      { assignmentId: 'pa-0000000000000001', kind: 'participant', sessionId: 'participant' },
      { assignmentId: 'pa-0000000000000002', kind: 'temporary_helper', sessionId: 'helper' },
    ].map(assignment => ({ ...assignment, contextMode: 'isolated', stepIds: ['A'], status: 'dispatching' })),
  }
  installManagedTimelineIsolation(ctx, id => store.hasSession(id, { includeDispatching: true }))
  store.saveIssue(issue)
  assert.equal(store.hasSession('participant'), false)
  for (const agent of [participant, helper, ordinary]) {
    hooks.get('agent/inbox/claimed')({ agent })
    assert.equal(agent.scopes.has('timeline/installation'), agent === participant)
  }
  issue.assignments[0].status = 'released'
  store.saveIssue(issue)
  hooks.get('tools/result')({ name: 'hive_participation' })
  assert.equal(participant.scopes.size, 0)
})
