import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { authorizeHandoverActor } from '../../plugin/dsh-ghost-hive/lib/handover/index.js'

function makeAuthScene(t, { coordinationRepo = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-handover-auth-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pathA = path.join(root, 'repo-a')
  const pathB = path.join(root, 'repo-b')
  fs.mkdirSync(pathA); fs.mkdirSync(pathB)
  const repoA = {
    workspaceId: 'ws-a', workspacePath: pathA,
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-a.git', host: 'github.com', owner: 'acme-org', repo: 'service-a' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    owner: { id: 'owner-a', role: 'repo-owner', displayName: 'A owner', sessionId: 'session-owner-a' },
  }
  const repoB = {
    workspaceId: 'ws-b', workspacePath: pathB,
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-b.git', host: 'github.com', owner: 'acme-org', repo: 'service-b' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    owner: { id: 'owner-b', role: 'repo-owner', displayName: 'B owner', sessionId: 'session-owner-b' },
  }
  const space = {
    id: 'space-1', name: 'Alpha', multiRepoMode: coordinationRepo,
    ...(coordinationRepo ? { coordinationRepo: repoA, businessRepos: [repoB], repo: null } : { repo: repoA }),
    managerSessionId: null,
  }
  const existing = {
    id: 'intake-177', spaceId: 'space-1', mainSessionId: 'session-manager',
    repoKey: 'github.com/acme-org/service-a', number: 177,
  }
  const workspaces = new Map([
    ['ws-a', { id: 'ws-a', title: 'A', path: pathA, sessionIds: ['session-owner-a', 'session-manager', 'session-bystander', 'session-old-a'] }],
    ['ws-b', { id: 'ws-b', title: 'B', path: pathB, sessionIds: ['session-owner-b'] }],
  ])
  const workspaceRegistry = {
    get(id) { const ws = workspaces.get(id); return ws ? { ...ws, sessionIds: [...ws.sessionIds] } : undefined },
    list() { return [...workspaces.values()].map(ws => ({ ...ws, sessionIds: [...ws.sessionIds] })) },
  }
  const agent = (sessionId, cwd = pathA, header = {}) => ({ id: sessionId, session: { id: sessionId, header: { cwd, ...header } } })
  const base = {
    kind: 'owner-transfer',
    listSpaces: () => [space],
    workspaceRegistry,
    intakeStore: { listTakeovers: () => [existing] },
    existing,
    agent: agent('session-owner-a'),
    execution: null,
  }
  return { space, existing, workspaceRegistry, workspaces, agent, base }
}

test('manager still authorizes user-designated handover; business repo owner authorizes only owner-transfer for its own ticket', (t) => {
  const scene = makeAuthScene(t)
  const manager = authorizeHandoverActor({ ...scene.base, kind: 'user-designated', agent: scene.agent('session-manager') })
  assert.equal(manager.space.id, 'space-1')
  assert.equal(manager.role, 'manager')
  const owner = authorizeHandoverActor({ ...scene.base, kind: 'owner-transfer', agent: scene.agent('session-owner-a') })
  assert.equal(owner.space.id, 'space-1')
  assert.equal(owner.role, 'repo-owner')
  assert.throws(
    () => authorizeHandoverActor({ ...scene.base, kind: 'user-designated', agent: scene.agent('session-owner-a') }),
    error => error.code === 'MAIN_SESSION_MISMATCH' || error.code === 'HANDOVER_OWNER_KIND_REQUIRED',
    '用户指定交接仍只走原总管授权',
  )
})

test('cross-repo owner, bystander, old executor and subagent are refused for owner-transfer', (t) => {
  const scene = makeAuthScene(t)
  assert.throws(
    () => authorizeHandoverActor({ ...scene.base, kind: 'owner-transfer', agent: scene.agent('session-owner-b', path.join(scene.workspaceRegistry.get('ws-b').path)) }),
    error => error.code === 'HANDOVER_NOT_REPO_OWNER' || error.code === 'HANDOVER_OWNER_WORKSPACE_MISMATCH',
    '跨仓负责人不能转交本仓以外的工单',
  )
  assert.throws(
    () => authorizeHandoverActor({ ...scene.base, kind: 'owner-transfer', agent: scene.agent('session-bystander') }),
    error => error.code === 'HANDOVER_NOT_REPO_OWNER',
  )
  assert.throws(
    () => authorizeHandoverActor({
      ...scene.base, kind: 'owner-transfer', agent: scene.agent('session-owner-a'),
      execution: { sessionId: 'session-owner-a', sessions: [{ sessionId: 'session-owner-a' }, { sessionId: 'session-old-x' }] },
    }),
    error => error.code === 'HANDOVER_OLD_EXECUTOR_FORBIDDEN',
    '旧执行者即使被登记为负责人也不能借此转交',
  )
  assert.throws(
    () => authorizeHandoverActor({
      ...scene.base, kind: 'owner-transfer',
      agent: scene.agent('session-owner-a', undefined, { parentSession: 'session-parent', origin: 'subagent', delegationDepth: 1 }),
    }),
    error => error.code === 'MAIN_SESSION_REQUIRED',
    '子代理不能发起正式交接',
  )
})

test('owner must be a member of its bound native workspace; single-repo owner path is supported', (t) => {
  const scene = makeAuthScene(t)
  scene.workspaces.get('ws-a').sessionIds.splice(0, 1, 'someone-else')
  assert.throws(
    () => authorizeHandoverActor({ ...scene.base, kind: 'owner-transfer', agent: scene.agent('session-owner-a') }),
    error => error.code === 'HANDOVER_OWNER_WORKSPACE_MISMATCH' || error.code === 'HANDOVER_NOT_REPO_OWNER',
  )
  const single = makeAuthScene(t, { coordinationRepo: false })
  const owner = authorizeHandoverActor({ ...single.base, kind: 'owner-transfer', agent: single.agent('session-owner-a') })
  assert.equal(owner.role, 'repo-owner')
})

test('owner-transfer refuses a paused or archived source space', (t) => {
  for (const state of ['paused', 'archived']) {
    const scene = makeAuthScene(t)
    scene.space.lifecycle = { state, since: '2026-12-25T21:00:00.000Z', reason: 'test' }
    assert.throws(
      () => authorizeHandoverActor({ ...scene.base, kind: 'owner-transfer', agent: scene.agent('session-owner-a') }),
      error => error.code === 'HANDOVER_SPACE_INACTIVE',
      '非 active 空间不允许负责人发起转交：' + state,
    )
  }
})
