import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readGitHubIssue } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { executeTakeover, executeProgressQuery } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'

const BASE = 'https://github.com/acme-org/service-alpha'
const NOW = '2026-12-21T00:00:00Z'

function boundSpace(repoPath) {
  return {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: repoPath, repoName: 'service-alpha',
      remote: { name: 'origin', url: BASE + '.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', sessionId: null },
    },
  }
}

function raw(number, overrides = {}) {
  return {
    number, title: '工单 #' + number, state: 'OPEN', stateReason: null, body: '', labels: [],
    url: BASE + '/issues/' + number, closedByPullRequestsReferences: [],
    subIssues: { nodes: [] }, blockedBy: { nodes: [] },
    ...overrides,
  }
}

function depNode(number, state = 'OPEN') {
  // Real gh issue view blockedBy nodes only carry identity/state/title/url, never stateReason.
  return { number, title: '工单 #' + number, state, url: BASE + '/issues/' + number }
}

function prRef(number) {
  return { id: 'PR_kwDO' + number, number, repository: { name: 'service-alpha', owner: { login: 'acme-org' } }, url: BASE + '/pull/' + number }
}

test('real takeover and progress re-check resolve A->B->C with trustworthy evidence, bounded cycles and cancelled prerequisites', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-chain-'))
  try {
    const repoPath = path.join(root, 'repo')
    fs.mkdirSync(repoPath, { recursive: true })
    const rawIssues = new Map()
    const setRaw = (number, data) => rawIssues.set(number, raw(number, data))
    const prStates = new Map()
    setRaw(100, {
      title: '父单',
      subIssues: { nodes: [201, 202, 203, 204].map(number => ({ ...depNode(number), title: '子单 #' + number })) },
    })

    // Success chain: C -> B -> A. B is already COMPLETED with a required acceptance item checked
    // and an optional follow-up item unchecked; B explicitly waits for A's real merge into dev.
    setRaw(201, { title: 'C 普通依赖 B', body: '等待 #200 完成', blockedBy: { nodes: [depNode(200, 'CLOSED')] } })
    setRaw(200, {
      title: 'B 已完成，明示等 A 合入 dev', state: 'CLOSED', stateReason: 'COMPLETED',
      body: '等待 acme-org/service-alpha#90 合入 dev 后开始\n\n## 验收标准\n- [x] 已交付\n\n## 可选后续\n- [ ] 新功能',
      blockedBy: { nodes: [depNode(90, 'OPEN')] },
    })
    setRaw(90, { title: 'A 合入 dev', closedByPullRequestsReferences: [prRef(501)] })
    prStates.set(501, { number: 501, state: 'OPEN', mergedAt: null, baseRefName: 'dev', url: BASE + '/pull/501' })

    // Failure then release chain: E -> D -> F. D explicitly requires merge into main; F was merged only into dev.
    setRaw(202, { title: 'E 普通依赖 D', body: '等待 #210 完成', blockedBy: { nodes: [depNode(210, 'CLOSED')] } })
    setRaw(210, {
      title: 'D 已完成，明示等 F 合入 main', state: 'CLOSED', stateReason: 'COMPLETED',
      body: '等待 acme-org/service-alpha#91 合入 main 后开始',
      blockedBy: { nodes: [depNode(91, 'OPEN')] },
    })
    setRaw(91, { title: 'F 合入记录', closedByPullRequestsReferences: [prRef(502)] })
    prStates.set(502, { number: 502, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'dev', url: BASE + '/pull/502' })

    // Misclosed chain: G -> H -> cancelled A2. Real blockedBy nodes say CLOSED without stateReason.
    setRaw(203, { title: 'G 普通依赖 H', body: '', blockedBy: { nodes: [depNode(220, 'CLOSED')] } })
    setRaw(220, {
      title: 'H 误标完成', state: 'CLOSED', stateReason: 'COMPLETED',
      blockedBy: { nodes: [depNode(92, 'CLOSED')] },
    })
    setRaw(92, { title: 'A2 明确取消', state: 'CLOSED', stateReason: 'NOT_PLANNED' })

    // Cycle chain: W(open) -> Y(completed) -> Z(completed) -> Y. Must terminate as unknown, never ready or infinite.
    setRaw(204, { title: 'W 普通依赖 Y', blockedBy: { nodes: [depNode(230, 'CLOSED')] } })
    setRaw(230, { title: 'Y 循环', state: 'CLOSED', stateReason: 'COMPLETED', blockedBy: { nodes: [depNode(231, 'CLOSED')] } })
    setRaw(231, { title: 'Z 循环', state: 'CLOSED', stateReason: 'COMPLETED', blockedBy: { nodes: [depNode(230, 'CLOSED')] } })

    const calls = []
    const exec = async (file, args) => {
      calls.push(args)
      if (args.includes('config')) return { code: 1, stdout: '' }
      if (args[0] === 'issue' && args[1] === 'view') {
        const item = rawIssues.get(Number(args[2]))
        if (!item) throw Object.assign(new Error('not found'), { code: 1 })
        return { code: 0, stdout: JSON.stringify(item) }
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const item = prStates.get(Number(args[2]))
        if (!item) throw Object.assign(new Error('not found'), { code: 1 })
        return { code: 0, stdout: JSON.stringify(item) }
      }
      throw new Error('unexpected command ' + args.join(' '))
    }
    const readIssue = ({ ref, repoPath: repo }) => readGitHubIssue({ exec, repoPath: repo, ref, env: {}, ghPath: 'gh' })
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    const space = boundSpace(repoPath)
    const workspaceRegistry = { get: id => id === 'ws-1' ? { id, path: repoPath, title: 'w', sessionIds: ['session-main-1'] } : undefined, list: () => [] }
    const agent = {
      session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: repoPath }, readEvents: async () => [
        { type: 'turn/start', seq: 1, data: {} },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#100 并开工' }] } },
      ] },
      model: { current: () => ({ provider: 'mock', model: 'm' }) },
    }
    const common = { listSpaces: () => [space], workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100', now: new Date(NOW) }
    const byNumber = result => Object.fromEntries(result.plan.items.filter(item => item.number).map(item => [item.number, item]))
    const initial = byNumber(await executeTakeover(common))
    assert.equal(initial[201].executableScope, 'takeover-blocked')
    assert.equal(initial[202].executableScope, 'takeover-blocked')
    assert.equal(initial[203].executableScope, 'takeover-blocked')
    assert.equal(initial[204].executableScope, 'takeover-blocked')
    assert.equal(initial[203].dependencyDetails[0].blockers.some(line => line.includes('取消')), true, JSON.stringify(initial[203].dependencyDetails, null, 2))
    assert.equal(initial[204].dependencyDetails[0].blockers.some(line => line.includes('循环')), true, JSON.stringify(initial[204].dependencyDetails, null, 2))
    assert.equal(calls.filter(args => args[0] === 'pr' && args[1] === 'view').length < 30, true, 'bounded PR reads')

    const before = intakeStore.getTakeover({ repoKey: 'github.com/acme-org/service-alpha', number: 100 })
    const scopeBefore = structuredClone(before.plan.scope)
    const startBefore = structuredClone(before.startIntent)

    // Only real facts change: A's PR merges into dev; F's merge target is confirmed as main.
    prStates.set(501, { number: 501, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'dev', url: BASE + '/pull/501' })
    prStates.set(502, { number: 502, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', baseRefName: 'main', url: BASE + '/pull/502' })
    await executeProgressQuery(common)
    const after = byNumber(intakeStore.getTakeover({ repoKey: 'github.com/acme-org/service-alpha', number: 100 }))
    assert.equal(after[201].executableScope, 'ready', JSON.stringify(after[201].dependencyDetails, null, 2))
    assert.equal(after[202].executableScope, 'ready', JSON.stringify(after[202].dependencyDetails, null, 2))
    assert.equal(after[203].executableScope, 'takeover-blocked', 'cancelled prerequisite never releases through a COMPLETED dependent')
    assert.equal(after[203].dependencyDetails[0].blockers.some(line => line.includes('取消')), true, JSON.stringify(after[203].dependencyDetails, null, 2))
    assert.equal(after[204].executableScope, 'takeover-blocked', 'cycle stays unknown, not ready')
    assert.equal(after[204].dependencyDetails[0].status, 'unknown')
    assert.equal(after[204].dependencyDetails[0].blockers.some(line => line.includes('循环')), true, JSON.stringify(after[204].dependencyDetails, null, 2))
    const stored = intakeStore.getTakeover({ repoKey: 'github.com/acme-org/service-alpha', number: 100 })
    assert.deepEqual(stored.plan.scope, scopeBefore)
    assert.deepEqual(stored.startIntent, startBefore)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
