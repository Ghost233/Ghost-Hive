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
import { issueFor } from '../replan/helpers.mjs'

const A = 'acme-org/service-alpha'
const B = 'acme-org/service-beta'
const C = 'acme-org/service-gamma'

function repoBinding(slug, workspaceId, workspacePath, owner) {
  const [ownerName, repoName] = slug.split('/')
  return {
    workspaceId, workspacePath, repoName, displayName: repoName,
    remote: { name: 'origin', url: 'https://github.com/' + slug + '.git', host: 'github.com', owner: ownerName, repo: repoName },
    account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev' },
    owner,
  }
}

test('真实插件入口注册 hive_coordinate_cancellation：通知现任负责人、持久核实与局部恢复，重启后不重复执行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-202-entry-'))
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-202-entry-plugin-'))
  try {
    const alpha = repoBinding(A, 'ws-alpha', '/repo/service-alpha', { id: 'owner-alpha', role: 'repo-owner', displayName: 'Alpha 负责人', sessionId: 'alpha-sess' })
    const beta = repoBinding(B, 'ws-beta', '/repo/service-beta', { id: 'owner-beta-current', role: 'repo-owner', displayName: 'Beta 现任负责人', sessionId: 'beta-current-sess' })
    const gamma = repoBinding(C, 'ws-gamma', '/repo/service-gamma', { id: 'owner-gamma', role: 'repo-owner', displayName: 'Gamma 负责人', sessionId: 'gamma-sess' })
    const space = { id: 'space-1', name: '真实入口跨仓空间', multiRepoMode: true, coordinationRepo: alpha, businessRepos: [beta, gamma] }
    fs.writeFileSync(path.join(root, 'spaces.json'), JSON.stringify({ version: 1, spaces: [space], removals: {} }))

    const refOf = (slug, number) => parseIssueReference(slug + '#' + number)
    const refs = { root: refOf(A, 100), x: refOf(A, 99), y: refOf(B, 201), z: refOf(B, 202), yGamma: refOf(C, 205), alt: refOf(B, 88) }
    const issues = new Map([
      [refs.x.key, issueFor(refs.x, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-26T01:00:00Z' })],
      [refs.y.key, issueFor(refs.y)], [refs.z.key, issueFor(refs.z)], [refs.yGamma.key, issueFor(refs.yGamma)],
    ])
    const readIssue = async ({ ref }) => structuredClone(issues.get(ref.key) ?? issueFor(ref))
    const item = (ref, deps) => ({
      key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
      role: ref.number === 100 ? 'root' : 'child', relation: ref.number === 100 ? 'root' : 'native', title: '工单 ' + ref.number, state: 'OPEN', url: ref.url,
      included: true, readiness: { blockers: [], readyToStart: true }, missing: [], baseBlockers: [],
      dependencies: deps, dependenciesMissing: [], dependencyConditions: [], dependencyDetails: [], dependencyBlockers: [], dependencyUnresolved: [],
      artifactRequirements: [], executableScope: 'ready', queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: true, readyAt: '2026-12-25T00:00:00Z' },
      requirementRevision: 1, requirementDigest: null,
    })
    const seedItems = [item(refs.root, [refs.x.key]), item(refs.x, []), item(refs.y, [refs.x.key]), item(refs.z, []), item(refs.yGamma, [refs.x.key])]
    const openX = issueFor(refs.x, { state: 'OPEN' })
    const initial = await refreshPlanDependencies({ space, plan: { version: 1, items: seedItems }, readIssue: async ({ ref }) => ref.key === refs.x.key ? openX : readIssue({ ref }) })
    const writer = openIntakeStore(path.join(root, 'intakes.json'))
    writer.takeOverPlan({ space, rootRef: refs.root, rootIssue: issueFor(refs.root), plan: initial.plan, included: [], sessionId: 'manager-sess', model: null, startRequested: false, claimMainSession: true })

    fs.cpSync(fileURLToPath(new URL('../../plugin/dsh-ghost-hive', import.meta.url)), path.join(staged, 'plugin'), { recursive: true })
    fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')

    const makeHost = async () => {
      const captured = []
      const prompts = []
      const warnings = []
      const noop = () => {}
      const wsA = { id: 'ws-alpha', path: alpha.workspacePath, title: 'alpha', sessionIds: ['manager-sess'] }
      const wsB = { id: 'ws-beta', path: beta.workspacePath, title: 'beta', sessionIds: ['beta-current-sess'] }
      const wsC = { id: 'ws-gamma', path: gamma.workspacePath, title: 'gamma', sessionIds: ['gamma-sess'] }
      const workspaceRegistry = { get: id => ({ 'ws-alpha': wsA, 'ws-beta': wsB, 'ws-gamma': wsC })[id], list: () => [wsA, wsB, wsC] }
      const agents = { get: id => id === 'beta-current-sess' || id === 'gamma-sess' ? { sessionId: id, inject: noop } : undefined }
      const stubs = {
        tools: { register: definition => captured.push(definition) },
        logger: { info: noop, warn: (...args) => warnings.push(args.join(' ')), error: noop, debug: noop },
        workspaceRegistry,
        sessionController: {
          prompt: async (payload) => { prompts.push(structuredClone(payload)); return { accepted: true } },
          list: async () => ({ items: [{ sessionId: 'manager-sess' }, { sessionId: 'beta-current-sess' }, { sessionId: 'gamma-sess' }] }),
        },
        sessions: { get: () => undefined },
        agents, permissionPresets: { set: noop }, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
      }
      const ctx = {
        ...stubs,
        get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop },
        tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx),
      }
      apply(ctx, { stateDir: root, dependencyReadIssue: readIssue, capacityReadIssue: readIssue })
      await resumeManagement(captured.find(d => d.name === 'hive_lifecycle'), 'manager-sess', alpha.workspacePath)
      return { captured, prompts, warnings }
    }

    const pluginUrl = pathToFileURL(path.join(staged, 'plugin', 'index.js')).href
    const { apply } = await import(pluginUrl)

    const host1 = await makeHost()
    const tool = host1.captured.find(definition => definition.name === 'hive_coordinate_cancellation')
    assert.ok(tool, '真实入口必须注册 hive_coordinate_cancellation')
    const agent = { session: { id: 'manager-sess', header: { id: 'manager-sess', cwd: alpha.workspacePath } } }

    const pending = await tool.execute({ reference: refs.root.key }, { agent })
    assert.equal(pending.coordinations.length, 1, JSON.stringify(pending))
    assert.equal(pending.coordinations[0].target.role, 'space-manager', '跨 B/C 两个仓负责人时由主管聚合核实')

    // 真实 consult 服务把通知投递给了 B 和 C 的现任负责人（不是计划上的旧负责人快照）。
    const ledgerOnDisk = JSON.parse(fs.readFileSync(path.join(root, 'consults.json'), 'utf8'))
    const deliveredOwnerIds = Object.values(ledgerOnDisk.consults).filter(c => c.delivered === true).map(c => c.ownerId)
    assert.ok(deliveredOwnerIds.includes('owner-beta-current'), JSON.stringify(ledgerOnDisk.consults))
    assert.ok(deliveredOwnerIds.includes('owner-gamma'))
    assert.ok(host1.prompts.some(p => p.sessionId === 'beta-current-sess' && p.content[0].text.includes(refs.y.key) && p.content[0].text.includes(refs.x.key)))

    const requestId = pending.coordinations[0].requestId
    const zBefore = structuredClone(openIntakeStore(path.join(root, 'intakes.json')).getTakeover(refs.root).plan.items.find(i => i.key === refs.z.key))
    const done = await tool.execute({
      reference: refs.root.key, requestId,
      resolution: {
        outcome: 'alternative', reason: '主管跨仓核实后改用已交付的替代前置', evidence: ['替代接口已合入主干'],
        alternative: { dependencyKey: refs.alt.key }, // 替代工单 OPEN -> 替代条件未满足，仅核实结论
      },
    }, { agent })
    assert.equal(done.coordinations[0].status, 'verified')
    assert.equal(done.resumed.length, 0)
    assert.equal(tool.output.render({}, done)[0].text.includes('取消'), true)

    // 重启插件实例后使用复用结论，只恢复 Y 与 YGamma，不动 Z。
    const host2 = await makeHost()
    const tool2 = host2.captured.find(definition => definition.name === 'hive_coordinate_cancellation')
    const reqReuse = await tool2.execute({ reference: refs.root.key, requestId, resolution: { outcome: 'delivered-reusable', reason: '主管核实已有契约产物可复用', evidence: ['契约产物已发布'] } }, { agent })
    assert.equal(reqReuse.coordinations[0].conclusion.outcome, 'delivered-reusable')
    assert.deepEqual(reqReuse.resumed.sort(), [refs.y.key, refs.yGamma.key].sort())
    const thirdRun = await tool2.execute({ reference: refs.root.key }, { agent })
    assert.deepEqual(thirdRun.resumed, [], '重启后再次核对不重复恢复已恢复项')
    assert.deepEqual(thirdRun.reprocessed, [], '重启后再次核对不重评已恢复项')
    const stored = openIntakeStore(path.join(root, 'intakes.json')).getTakeover(refs.root).plan
    const zAfter = stored.items.find(i => i.key === refs.z.key)
    assert.deepEqual(zAfter, zBefore, '真实入口重复执行时无关任务 Z 字节不变')
    const xAfter = stored.items.find(i => i.key === refs.x.key)
    assert.equal(xAfter.queue.ready, false)
    assert.equal(xAfter.stateReason, 'NOT_PLANNED')

    // 暂停空间拒绝任何写入。
    const hiveStore = openHiveStore(path.join(root, 'spaces.json'))
    hiveStore.setSpaceLifecycle({ spaceId: space.id, state: 'paused' })
    const intakesBefore = fs.readFileSync(path.join(root, 'intakes.json'), 'utf8')
    await assert.rejects(() => tool2.execute({ reference: refs.root.key }, { agent }), /暂停|归档|LIFECYCLE/)
    assert.equal(fs.readFileSync(path.join(root, 'intakes.json'), 'utf8'), intakesBefore)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(staged, { recursive: true, force: true })
  }
})
