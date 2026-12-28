import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { refreshPlanDependencies } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { issueFor, setup } from '../replan/helpers.mjs'

const A = 'acme-org/service-alpha'
const B = 'acme-org/service-beta'
const key = (repo, number) => 'github.com/' + repo + '#' + number

test('the actual registered plugin entry persists dependency verification through hive_verify_dependency in an isolated Host', async () => {
  const single = setup()
  const beta = {
    workspaceId: 'ws-beta', workspacePath: '/repo/service-beta', repoName: 'service-beta', displayName: 'service-beta',
    remote: { name: 'origin', url: 'https://github.com/' + B + '.git', host: 'github.com', owner: 'acme-org', repo: 'service-beta' },
    account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev' },
    owner: { id: 'owner-beta', role: 'repo-owner', displayName: 'beta 负责人', sessionId: null },
  }
  const space = { id: 'space-1', name: '跨仓空间', multiRepoMode: true, coordinationRepo: single.space.repo, businessRepos: [beta] }
  fs.writeFileSync(path.join(single.root, 'spaces.json'), JSON.stringify({ version: 1, spaces: [space], removals: {} }))
  const refs = Object.fromEntries([100, 102, 99, 200].map(number => [number, parseIssueReference(A + '#' + number)]))
  const depKey = key(B, 99)
  const betaRef = { ...refs[99], key: depKey, repoKey: depKey.slice(0, depKey.indexOf('#')), owner: 'acme-org', repo: 'service-beta' }
  const standaloneIssue = issueFor(refs[200], {
    title: '无计划独立单', blockedBy: [betaRef], blockedByTotal: 1,
    dependencyConditions: [{ dependencyKey: depKey, kind: 'unknown', basis: '等待 beta 确认接口条件', reason: '无法核实' }], artifactRequirements: [],
  })
  const item = {
    key: refs[102].key, repoKey: refs[102].repoKey, owner: refs[102].owner, repo: refs[102].repo, number: 102,
    role: 'child', relation: 'user-appended', title: '下游', state: 'OPEN', url: refs[102].url,
    included: true, readiness: { blockers: [], readyToStart: true }, missing: [], baseBlockers: [],
    dependencies: [depKey], dependenciesMissing: [], dependencyConditions: [{ dependencyKey: depKey, kind: 'unknown', basis: '等待 beta 负责人答复接口条件', reason: '无法核实' }],
    dependencyDetails: [], dependencyBlockers: [], dependencyUnresolved: [],
    artifactRequirements: [], executableScope: 'takeover-blocked', queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: false, readyAt: null },
    requirementRevision: 1, requirementDigest: null,
  }
  const rootItem = { ...item, key: refs[100].key, repoKey: refs[100].repoKey, owner: refs[100].owner, repo: refs[100].repo, number: 100, role: 'root', relation: 'root', dependencies: [], dependencyConditions: [], readiness: { blockers: [], readyToStart: true }, executableScope: 'ready', queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: true, readyAt: 't' } }
  const betaIssue = issueFor({ ...refs[99], repoKey: depKey.slice(0, depKey.indexOf('#')), owner: 'acme-org', repo: 'service-beta' })
  const alphaIssue = issueFor(refs[99])
  const dependencyIssue = betaIssue
  const readIssue = async ({ ref }) => ref.key === refs[200].key ? standaloneIssue : ref.key === refs[99].key ? alphaIssue : dependencyIssue
  const readForRefresh = async ({ ref }) => ref.key === refs[99].key ? dependencyIssue : alphaIssue
  const initial = await refreshPlanDependencies({ space, plan: { items: [rootItem, item] }, readIssue: readForRefresh, now: new Date('2026-12-25T12:00:00Z') })
  const writer = openIntakeStore(path.join(single.root, 'intakes.json'))
  writer.takeOverPlan({ space, rootRef: refs[100], rootIssue: issueFor(refs[100]), plan: { version: 1, ...initial.plan }, included: [], sessionId: 'manager-sess', model: null, startRequested: false, claimMainSession: true })
  writer.takeOver({ space, ref: refs[200], issue: standaloneIssue, sessionId: 'manager-sess', model: null, startRequested: true, claimMainSession: true, queue: { ready: false, blockers: ['等待依赖核实'] } })
  assert.equal(writer.getTakeover(refs[200]).plan, undefined)

  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-159-entry-'))
  try {
    fs.cpSync(fileURLToPath(new URL('../../plugin/dsh-ghost-hive', import.meta.url)), path.join(staged, 'plugin'), { recursive: true })
    fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')
    const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
    const captured = []
    const noop = () => {}
    const managerWorkspace = { id: single.space.repo.workspaceId, path: single.space.repo.workspacePath, title: 'workspace', sessionIds: ['manager-sess'] }
    const workspaceRegistry = { get: id => id === managerWorkspace.id ? managerWorkspace : undefined, list: () => [managerWorkspace] }
    const stubs = {
      tools: { register: definition => captured.push(definition) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
      subagents: {}, commands: { register: noop }, userQuestions: {},
    }
    const ctx = {
      get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop },
      tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx),
    }
    apply(ctx, { stateDir: single.root, dependencyReadIssue: readIssue, capacityReadIssue: readIssue })
    await resumeManagement(captured.find(d => d.name === 'hive_lifecycle'), 'manager-sess', managerWorkspace.path)
    const tool = captured.find(definition => definition.name === 'hive_verify_dependency')
    assert.ok(tool, 'hive_verify_dependency must be registered by the real plugin entry')
    const agent = { session: { id: 'manager-sess', header: { id: 'manager-sess', cwd: single.space.repo.workspacePath }, readEvents: async () => [] } }
    const pending = await tool.execute({ reference: refs[100].key }, { agent })
    assert.equal(pending.requests.length, 1, JSON.stringify(pending))
    assert.equal(pending.requests[0].target.role, 'space-manager')
    assert.equal(pending.managerActions.length, 1)
    const requestId = pending.requests[0].requestId
    const onDiskPending = openIntakeStore(path.join(single.root, 'intakes.json')).getTakeover(refs[100]).plan.dependencyVerifications
    assert.equal(onDiskPending.find(entry => entry.requestId === requestId).status, 'manager-action')
    const verified = await tool.execute({ reference: refs[100].key, requestId, resolution: { outcome: 'satisfied', reason: '主管向 beta 负责人核实接口已就绪', existingResults: ['beta 负责人答复：接口已就绪'] } }, { agent })
    assert.equal(verified.verifications.find(entry => entry.requestId === requestId).status, 'verified')
    assert.equal(verified.verifications.find(entry => entry.requestId === requestId).source.role, 'space-manager')
    const stored = openIntakeStore(path.join(single.root, 'intakes.json')).getTakeover(refs[100])
    const storedItem = stored.plan.items.find(entry => entry.key === refs[102].key)
    assert.equal(storedItem.executableScope, 'ready')
    assert.equal(storedItem.queue.ready, true)
    assert.equal(stored.plan.dependencyVerifications.find(entry => entry.requestId === requestId).source.sessionId, 'manager-sess')
    assert.equal(stored.activity.some(entry => entry.type === 'progress-query' && entry.recheck?.dependencyVerification?.verified === 1), true, 'real store persists verification evidence and summary')
    assert.equal(typeof tool.output.render, 'function')
    assert.match(tool.output.render({}, verified)[0].text, /已核实 1 项/)

    // The actual registered entry also verifies a standalone issue with no plan and syncs queue only.
    const standalonePending = await tool.execute({ reference: refs[200].key }, { agent })
    assert.equal(standalonePending.requests.length, 1, JSON.stringify(standalonePending))
    const standaloneRequest = standalonePending.requests[0]
    assert.equal(standaloneRequest.target.role, 'space-manager')
    const standaloneDisk = openIntakeStore(path.join(single.root, 'intakes.json')).getTakeover(refs[200])
    assert.equal(standaloneDisk.plan, undefined, 'registered entry does not fabricate a plan')
    assert.equal(standaloneDisk.dependencyVerifications[0].status, 'manager-action')
    assert.equal(standaloneDisk.queue.ready, false)
    const standaloneVerified = await tool.execute({ reference: refs[200].key, requestId: standaloneRequest.requestId, resolution: { outcome: 'satisfied', reason: '主管已向 beta 负责人核实条件满足', existingResults: ['beta 负责人答复'] } }, { agent })
    assert.equal(standaloneVerified.verified.length, 1, JSON.stringify(standaloneVerified.requests))
    const standaloneDone = openIntakeStore(path.join(single.root, 'intakes.json')).getTakeover(refs[200])
    assert.equal(standaloneDone.plan, undefined)
    assert.equal(standaloneDone.dependencyVerifications[0].source.role, 'space-manager')
    assert.equal(standaloneDone.queue.ready, true)
    assert.deepEqual(standaloneDone.queue.blockers, [])

    // A real paused space record loaded by a fresh plugin instance rejects before any write.
    const hiveStore = openHiveStore(path.join(single.root, 'spaces.json'))
    hiveStore.setSpaceLifecycle({ spaceId: space.id, state: 'paused' })
    const intakesBefore = fs.readFileSync(path.join(single.root, 'intakes.json'), 'utf8')
    const capturedPaused = []
    const pausedStubs = { ...stubs, tools: { register: definition => capturedPaused.push(definition) } }
    const pausedCtx = { ...ctx, get: name => pausedStubs[name], tools: pausedStubs.tools }
    apply(pausedCtx, { stateDir: single.root, dependencyReadIssue: readIssue, capacityReadIssue: readIssue })
    await resumeManagement(capturedPaused.find(d => d.name === 'hive_lifecycle'), 'manager-sess', managerWorkspace.path)
    const pausedTool = capturedPaused.find(definition => definition.name === 'hive_verify_dependency')
    await assert.rejects(pausedTool.execute({ reference: refs[100].key, requestId: 'anything', resolution: { outcome: 'satisfied', reason: 'should not write' } }, { agent }), error => error?.code === 'SPACE_LIFECYCLE_INACTIVE')
    assert.equal(fs.readFileSync(path.join(single.root, 'intakes.json'), 'utf8'), intakesBefore, 'paused space leaves persisted intakes byte-identical')
  } finally {
    fs.rmSync(staged, { recursive: true, force: true })
    fs.rmSync(single.root, { recursive: true, force: true })
  }
})
