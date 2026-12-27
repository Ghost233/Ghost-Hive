import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createReminderService } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { buildInboxSnapshot } from '../../plugin/dsh-ghost-hive/lib/inbox.js'
import { openManagerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { openOwnerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/owner/handover-store.js'

// The worktree intentionally has no node_modules install; resolve DSH peer packages
// against the installed Host exactly as the profile-linked plugin does at runtime.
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
const { HiveRemoteService } = await import('../../plugin/dsh-ghost-hive/lib/service.js')

const T0 = Date.parse('2026-12-26T10:00:00.000Z')
const MIN = 60_000

const MGR1 = 'sess-mgr-1'
const MGR2 = 'sess-mgr-2'
const OWNER_A1 = 'sess-owner-alpha-1'
const OWNER_A2 = 'sess-owner-alpha-2'
const OWNER_B1 = 'sess-owner-beta-1'
const EXEC_A1 = 'sess-exec-alpha-1'
const EXEC_A2 = 'sess-exec-alpha-2'
const EXEC_B1 = 'sess-exec-beta-1'
const EXEC_GL1 = 'sess-exec-gitlab-1'
const FIXED = 'sess-fixed-1'

function makeRepo({ workspaceId, host = 'github.com', owner = 'acme', repo, ownerSessionId = null }) {
  return {
    workspaceId,
    workspacePath: '/repo/' + repo,
    repoName: repo,
    displayName: `${owner}/${repo}`,
    remote: { host, owner, repo, url: `https://${host}/${owner}/${repo}.git` },
    owner: ownerSessionId ? { id: `owner-${workspaceId}`, displayName: repo + ' owner', sessionId: ownerSessionId } : null,
  }
}

function makeExec({ spaceId, host = 'github.com', owner = 'acme', repo, number = 12, sessionId }) {
  const fold = host.toLowerCase() === 'github.com'
  const repoKey = `${host.toLowerCase()}/${fold ? owner.toLowerCase() : owner}/${fold ? repo.toLowerCase() : repo}`
  return {
    spaceId, host, owner, repo, repoKey, number,
    issueKey: `${repoKey}#${number}`,
    sessionId,
    sessions: sessionId ? [{ sessionId }] : [],
    handovers: [],
    status: 'running',
  }
}

function makeEnv(t, { canWake = null, onWakeBlocked = null, lifecycle = 'active', singleRepo = false, extraSessions = [] } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-role-wake-'))
  const managerHandoverStore = openManagerHandoverStore(path.join(stateDir, 'manager-handover.json'))
  const ownerHandoverStore = openOwnerHandoverStore(path.join(stateDir, 'owner-handover.json'))
  let nowMs = T0
  let spaces = singleRepo ? [{
    id: 'space-main',
    name: 'Single Repo Space',
    multiRepoMode: false,
    lifecycle: { state: lifecycle, since: new Date(T0).toISOString(), reason: null },
    managerSessionId: MGR1,
    repo: makeRepo({ workspaceId: 'ws-solo', repo: 'solo', ownerSessionId: OWNER_A1 }),
    businessRepos: [],
  }] : [{
    id: 'space-main',
    name: 'Main Multi Space',
    multiRepoMode: true,
    lifecycle: { state: lifecycle, since: new Date(T0).toISOString(), reason: null },
    managerSessionId: MGR1,
    coordinationRepo: makeRepo({ workspaceId: 'ws-home', repo: 'home' }),
    businessRepos: [
      makeRepo({ workspaceId: 'ws-alpha', repo: 'alpha', ownerSessionId: OWNER_A1 }),
      makeRepo({ workspaceId: 'ws-beta', repo: 'beta', ownerSessionId: OWNER_B1 }),
      makeRepo({ workspaceId: 'ws-alpha-gl', host: 'gitlab.example', owner: 'acme', repo: 'alpha', ownerSessionId: null }),
    ],
  }]
  let intakes = singleRepo
    ? [{ spaceId: 'space-main', owner: 'acme', repo: 'solo', repoKey: 'github.com/acme/solo', number: 1, mainSessionId: MGR1 }]
    : [{ spaceId: 'space-main', owner: 'acme', repo: 'home', repoKey: 'github.com/acme/home', number: 1, mainSessionId: MGR1 }]
  let executions = singleRepo ? [] : [
    makeExec({ spaceId: 'space-main', repo: 'alpha', number: 12, sessionId: EXEC_A1 }),
    makeExec({ spaceId: 'space-main', repo: 'beta', number: 12, sessionId: EXEC_B1 }),
    makeExec({ spaceId: 'space-main', host: 'gitlab.example', owner: 'acme', repo: 'alpha', number: 12, sessionId: EXEC_GL1 }),
  ]
  const wsSessions = singleRepo ? new Map([
    ['ws-solo', [MGR1, MGR2, OWNER_A1, OWNER_A2]],
  ]) : new Map([
    ['ws-home', [MGR1, MGR2, FIXED]],
    ['ws-alpha', [OWNER_A1, OWNER_A2, EXEC_A1, EXEC_A2]],
    ['ws-beta', [OWNER_B1, EXEC_B1]],
    ['ws-alpha-gl', [EXEC_GL1]],
  ])
  let archivedSessionIds = []
  let prependedWorkspaces = []
  const prompted = []
  const startedTurns = []
  const injected = []
  const eventsLog = []
  const unavailable = new Set()
  const agentsMap = new Map()
  const allKnown = () => [MGR1, MGR2, OWNER_A1, OWNER_A2, OWNER_B1, EXEC_A1, EXEC_A2, EXEC_B1, EXEC_GL1, FIXED]
  for (const id of allKnown()) {
    agentsMap.set(id, { id, status: 'idle', inject(msg) { injected.push({ sessionId: id, msg }) } })
  }
  for (const id of extraSessions) {
    agentsMap.set(id, { id, status: 'idle', inject(msg) { injected.push({ sessionId: id, msg }) } })
  }
  let promptImpl = null
  const sessionController = {
    async resolveAgent(sessionId) {
      if (unavailable.has(sessionId) || !agentsMap.has(sessionId)) return { error: new Error('session not found: ' + sessionId) }
      return { agent: agentsMap.get(sessionId) }
    },
    async events({ address }) {
      const sessionId = address?.sessionId
      return { records: eventsLog.filter(item => item.sessionId === sessionId).map(item => ({ type: 'event', event: { type: item.type, data: item.data } })) }
    },
    async state({ sessionId }) { return { sessionId, queue: [] } },
    async prompt(request) {
      prompted.push(request)
      if (promptImpl) return await promptImpl(request)
      if (unavailable.has(request.sessionId) || !agentsMap.has(request.sessionId)) {
        const err = new Error('session not found: ' + request.sessionId)
        err.code = 'session/not-found'
        throw err
      }
      eventsLog.push({ sessionId: request.sessionId, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content }] } })
      eventsLog.push({ sessionId: request.sessionId, type: 'user/message', data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } })
      startedTurns.push({ sessionId: request.sessionId, requestId: request.requestId, text: request.content?.[0]?.text ?? '' })
      return { accepted: true }
    },
  }
  const store = {
    getSpace: id => spaces.find(s => s.id === id) ?? null,
    listSpaces: (options = {}) => (options?.includeArchived === true ? spaces : spaces.filter(s => s.lifecycle?.state !== 'archived')),
    replaceManagerSession({ spaceId, sessionId, expectedSessionId }) {
      const target = spaces.find(s => s.id === spaceId)
      if (!target || !sessionId) throw new Error('空间不存在或接任主管会话无效。')
      if (target.managerSessionId === sessionId) return
      if (!target.managerSessionId || target.managerSessionId !== expectedSessionId) throw new Error('现任主管会话已变化，拒绝覆盖交接。')
      spaces = spaces.map(s => s.id === spaceId ? { ...s, managerSessionId: sessionId } : s)
    },
    replaceOwnerSession({ spaceId, workspaceId, sessionId, expectedSessionId }) {
      const target = spaces.find(s => s.id === spaceId)
      if (!target) throw new Error('空间不存在。')
      const apply = repo => {
        if (repo.workspaceId !== workspaceId) return repo
        if (repo.owner?.sessionId === sessionId) return repo
        if (!repo.owner?.sessionId || repo.owner.sessionId !== expectedSessionId) throw new Error('负责人会话与交接记录不一致，拒绝切换。')
        return { ...repo, owner: { ...repo.owner, id: repo.owner.id ?? ('owner-' + workspaceId), sessionId } }
      }
      spaces = spaces.map(s => s.id !== spaceId ? s : s.multiRepoMode
        ? { ...s, businessRepos: (s.businessRepos ?? []).map(apply) }
        : { ...s, repo: s.repo ? apply(s.repo) : s.repo })
    },
  }
  const registry = {
    list: () => [...prependedWorkspaces.map(item => ({ ...item })), ...[...wsSessions.entries()].map(([id, sessionIds]) => ({ id, name: id, path: '/repo/' + id, sessionIds }))],
    get archivedSessionIds() { return archivedSessionIds },
  }
  const ctx = { get: name => ({ workspaceRegistry: registry, sessionController, agents: { get: id => agentsMap.get(id) } })[name] }
  const intakeStore = { listTakeovers: () => intakes }
  const executionStore = { list: () => executions }
  const open = () => createReminderService({ ctx, stateDir, intakeStore, executionStore, store, managerHandoverStore, ownerHandoverStore, now: () => nowMs, canWake, onWakeBlocked })
  const service = open()
  t.after(() => { service.dispose(); fs.rmSync(stateDir, { recursive: true, force: true }) })
  return {
    stateDir, service, open, prompted, startedTurns, injected, eventsLog, unavailable, wsSessions,
    store, registry, intakeStore, executionStore, managerHandoverStore, ownerHandoverStore,
    setNow: ms => { nowMs = ms },
    setPromptImpl: fn => { promptImpl = fn },
    getSpaces: () => spaces,
    setSpaces: next => { spaces = next },
    setIntakes: next => { intakes = next },
    setExecutions: next => { executions = next },
    getExecutions: () => executions,
    setArchived: ids => { archivedSessionIds = ids },
    setPrependWorkspaces: list => { prependedWorkspaces = list },
    setLifecycle: value => { spaces[0] = { ...spaces[0], lifecycle: { state: value, since: new Date(T0).toISOString(), reason: 'test-' + value } } },
    handoverManagerReal(toSessionId) {
      const spaceId = 'space-main'
      const from = spaces.find(s => s.id === spaceId).managerSessionId
      managerHandoverStore.ensureBaseline({ spaceId, sessionId: from })
      const pending = managerHandoverStore.begin({ spaceId, kind: 'handover', fromSessionId: from, targetSessionId: toSessionId })
      managerHandoverStore.commit({ spaceId, id: pending.id })
      store.replaceManagerSession({ spaceId, sessionId: toSessionId, expectedSessionId: from })
    },
    handoverOwnerReal(workspaceId, toSessionId) {
      const spaceId = 'space-main'
      const space = spaces.find(s => s.id === spaceId)
      const repo = space.multiRepoMode ? (space.businessRepos ?? []).find(r => r.workspaceId === workspaceId) : space.repo
      const from = repo.owner.sessionId
      ownerHandoverStore.ensureBaseline({ spaceId, workspaceId, sessionId: from })
      const pending = ownerHandoverStore.begin({ spaceId, workspaceId, kind: 'handover', fromSessionId: from, targetSessionId: toSessionId })
      ownerHandoverStore.commit({ spaceId, workspaceId, id: pending.id })
      store.replaceOwnerSession({ spaceId, workspaceId, sessionId: toSessionId, expectedSessionId: from })
    },
    handoverManager(toSessionId) {
      const from = spaces[0].managerSessionId
      spaces[0] = { ...spaces[0], managerSessionId: toSessionId }
      intakes = intakes.map(item => item.spaceId === 'space-main' && item.mainSessionId === from ? { ...item, mainSessionId: toSessionId } : item)
    },
    handoverOwner(workspaceId, toSessionId) {
      spaces[0] = {
        ...spaces[0],
        businessRepos: spaces[0].businessRepos.map(repo => repo.workspaceId === workspaceId ? { ...repo, owner: { ...(repo.owner ?? {}), id: 'owner-' + workspaceId, sessionId: toSessionId } } : repo),
      }
    },
    handoverExecutor(issueKey, toSessionId) {
      executions = executions.map(item => item.issueKey === issueKey ? {
        ...item,
        sessionId: toSessionId,
        sessions: [...item.sessions, { sessionId: toSessionId }],
        handovers: [...item.handovers, { fromSessionId: item.sessionId, toSessionId }],
      } : item)
    },
  }
}

const DUE = (offsetMin = 1) => new Date(T0 + offsetMin * MIN).toISOString()

test('role wake validates role target fields and rejects missing host, mixed targets and invalid repos', t => {
  const env = makeEnv(t)
  // Missing spaceId
  assert.throws(() => env.service.saveRule({ title: 'm', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager' }), /空间/)
  // Mixed fixed session + role
  assert.throws(() => env.service.saveRule({ title: 'mix', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main', targetSessionId: FIXED }), /固定|角色/)
  // Unsupported role
  assert.throws(() => env.service.saveRule({ title: 'bad', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'reviewer', spaceId: 'space-main' }), /角色/)
  // Owner requires explicit repository
  assert.throws(() => env.service.saveRule({ title: 'o1', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main' }), /仓库/)
  // Owner rejects ambiguous short name 'alpha' (github + gitlab)
  assert.throws(() => env.service.saveRule({ title: 'o2', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'alpha' }), /多个|歧义|完整/)
  // Owner rejects unknown repo
  assert.throws(() => env.service.saveRule({ title: 'o3', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/nope' }), /未绑定|不存在/)
  // Executor requires full canonical host/owner/repo#N
  assert.throws(() => env.service.saveRule({ title: 'e1', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'acme/alpha#12' }), /host\/owner\/repo#N|完整/)
  assert.throws(() => env.service.saveRule({ title: 'e2', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: '#12' }), /host\/owner\/repo#N|完整/)
  // Manager rejects extra repo/ticket
  assert.throws(() => env.service.saveRule({ title: 'm2', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#12' }), /主管|工单|仓库/)
  assert.equal(env.service.listRules().length, 0)

  const mgr = env.service.saveRule({ title: '唤醒主管', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  assert.equal(mgr.targetKind, 'role')
  assert.equal(mgr.targetRole, 'manager')
  assert.equal(mgr.targetSessionId, null)
  assert.equal(mgr.spaceId, 'space-main')

  const owner = env.service.saveRule({ title: '唤醒 alpha 负责人', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  assert.equal(owner.targetRepoKey, 'github.com/acme/alpha')

  const exec = env.service.saveRule({ title: '唤醒 alpha#12', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'https://github.com/Acme/Alpha/issues/12' })
  assert.equal(exec.targetTicket, 'github.com/acme/alpha#12')
})

test('archived fixed session and stopped executor cannot be woken by a saved timer', async t => {
  const env = makeEnv(t)
  const base = { title: '复核', kind: 'once', startAt: DUE(), mode: 'wake' }
  env.service.saveRule({ ...base, targetSessionId: FIXED })
  env.service.saveRule({ ...base, targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#12' })
  env.setArchived([FIXED])
  env.setExecutions(env.getExecutions().map(row => ({ ...row, authorizationStop: { active: true } })))
  env.setNow(T0 + MIN)
  await env.service.scan()
  assert.deepEqual(env.prompted.map(row => row.sessionId), [])
  assert.deepEqual(env.service.ruleDeliveries().map(row => row.wakeStatus), ['unavailable', 'unavailable'])
})

test('manager, owner and executor handovers between creation and due wake only the new current holders while fixed wake stays on original session', async t => {
  const env = makeEnv(t)
  const rMgr = env.service.saveRule({ title: '主管巡检', kind: 'recurring', intervalMinutes: 5, startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  const rOwn = env.service.saveRule({ title: 'alpha 负责人', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  const rExe = env.service.saveRule({ title: 'alpha#12 执行者', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#12' })
  const rFix = env.service.saveRule({ title: '固定会话对照', kind: 'once', startAt: DUE(), mode: 'wake', targetSessionId: FIXED })

  // Handover all three roles BEFORE due time.
  env.handoverManager(MGR2)
  env.handoverOwner('ws-alpha', OWNER_A2)
  env.handoverExecutor('github.com/acme/alpha#12', EXEC_A2)

  env.setNow(T0 + MIN)
  await env.service.scan()

  const byRule = Object.fromEntries(env.service.ruleDeliveries().map(row => [row.ruleId, row]))
  assert.equal(byRule[rMgr.id].sessionId, MGR2)
  assert.equal(byRule[rMgr.id].wakeStatus, 'accepted')
  assert.equal(byRule[rOwn.id].sessionId, OWNER_A2)
  assert.equal(byRule[rOwn.id].wakeStatus, 'accepted')
  assert.equal(byRule[rExe.id].sessionId, EXEC_A2)
  assert.equal(byRule[rExe.id].wakeStatus, 'accepted')
  assert.equal(byRule[rFix.id].sessionId, FIXED)
  assert.equal(byRule[rFix.id].wakeStatus, 'accepted')

  const turns = env.startedTurns.map(item => item.sessionId).sort()
  assert.deepEqual(turns, [EXEC_A2, FIXED, MGR2, OWNER_A2].sort())
  for (const retired of [MGR1, OWNER_A1, EXEC_A1, OWNER_B1, EXEC_B1, EXEC_GL1]) {
    assert.equal(env.prompted.some(p => p.sessionId === retired), false, `retired/unrelated session ${retired} must not be prompted`)
  }
  const inboxView = buildInboxSnapshot({ ruleDeliveries: env.service.ruleDeliveries(), nowMs: T0 + MIN }).notifications
  for (const item of inboxView) {
    assert.equal(item.wake.taskCompletion, 'unknown')
  }
  const mgrView = inboxView.find(item => item.ruleId === rMgr.id)
  assert.equal(mgrView.targetKind, 'role')
  assert.equal(mgrView.targetRole, 'manager')
  assert.equal(mgrView.wake.sessionId, MGR2)
  assert.match(env.startedTurns.find(item => item.sessionId === MGR2).text, /当前角色/)
  assert.match(env.startedTurns.find(item => item.sessionId === FIXED).text, /固定会话/)
})

test('same-number cross-repo (alpha#12 vs beta#12) and cross-host (github vs gitlab) never cross-route', async t => {
  const env = makeEnv(t)
  const rGhAlpha = env.service.saveRule({ title: 'gh alpha#12', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#12' })
  const rGhBeta = env.service.saveRule({ title: 'gh beta#12', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/beta#12' })
  const rGlAlpha = env.service.saveRule({ title: 'gl alpha#12', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'gitlab.example/acme/alpha#12' })
  const rMissingHost = env.service.saveRule({ title: 'other host#12', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'gitea.local/acme/alpha#12' })

  env.handoverExecutor('github.com/acme/alpha#12', EXEC_A2)
  env.setNow(T0 + MIN)
  await env.service.scan()

  const byRule = Object.fromEntries(env.service.ruleDeliveries().map(row => [row.ruleId, row]))
  assert.equal(byRule[rGhAlpha.id].sessionId, EXEC_A2)
  assert.equal(byRule[rGhBeta.id].sessionId, EXEC_B1)
  assert.equal(byRule[rGlAlpha.id].sessionId, EXEC_GL1)
  assert.equal(byRule[rMissingHost.id].sessionId, null)
  assert.equal(byRule[rMissingHost.id].wakeStatus, 'unavailable')
  assert.match(byRule[rMissingHost.id].wakeError, /gitea\.local\/acme\/alpha#12/)
  assert.deepEqual(env.startedTurns.map(item => item.sessionId).sort(), [EXEC_A2, EXEC_B1, EXEC_GL1].sort())
})

test('ambiguous role, paused/archived space, and disabled Hive gate fail closed without guessing', async t => {
  // 1. Manager claim conflict (space.managerSessionId !== intake.mainSessionId)
  const env1 = makeEnv(t)
  const r1 = env1.service.saveRule({ title: 'conflict mgr', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  env1.setIntakes([{ spaceId: 'space-main', owner: 'acme', repo: 'home', repoKey: 'github.com/acme/home', number: 1, mainSessionId: MGR2 }])
  env1.setNow(T0 + MIN)
  await env1.service.scan()
  const row1 = env1.service.ruleDeliveries().find(row => row.ruleId === r1.id)
  assert.equal(row1.wakeStatus, 'unavailable')
  assert.match(row1.wakeError, /conflict|not unique/i)
  assert.equal(env1.prompted.length, 0)

  // 2. Owner without active session
  const env2 = makeEnv(t)
  const r2 = env2.service.saveRule({ title: 'no owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'gitlab.example/acme/alpha' })
  env2.setNow(T0 + MIN)
  await env2.service.scan()
  const row2 = env2.service.ruleDeliveries().find(row => row.ruleId === r2.id)
  assert.equal(row2.wakeStatus, 'unavailable')
  assert.match(row2.wakeError, /no active session/i)
  assert.equal(env2.prompted.length, 0)

  // 3. Space paused and archived fail closed with real status and reason
  const env3 = makeEnv(t)
  const r3 = env3.service.saveRule({ title: 'paused mgr', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  env3.setLifecycle('paused')
  env3.setNow(T0 + MIN)
  await env3.service.scan()
  const row3 = env3.service.ruleDeliveries().find(row => row.ruleId === r3.id)
  assert.equal(row3.wakeStatus, 'space-paused')
  assert.match(row3.wakeError, /paused/)
  assert.equal(env3.prompted.length, 0)

  const env4 = makeEnv(t)
  const r4 = env4.service.saveRule({ title: 'archived mgr', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  env4.setLifecycle('archived')
  env4.setNow(T0 + MIN)
  await env4.service.scan()
  const row4 = env4.service.ruleDeliveries().find(row => row.ruleId === r4.id)
  assert.equal(row4.wakeStatus, 'space-archived')
  assert.match(row4.wakeError, /archived/)
  assert.equal(env4.prompted.length, 0)

  // 4. Ambiguous case-folded non-github execution records fail closed
  const env5 = makeEnv(t)
  const r5 = env5.service.saveRule({ title: 'ambig exec', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'gitlab.example/acme/alpha#12' })
  env5.setExecutions([
    ...env5.getExecutions(),
    makeExec({ spaceId: 'space-main', host: 'gitlab.example', owner: 'Acme', repo: 'Alpha', number: 12, sessionId: EXEC_A2 }),
  ])
  env5.setNow(T0 + MIN)
  await env5.service.scan()
  const row5 = env5.service.ruleDeliveries().find(row => row.ruleId === r5.id)
  assert.equal(row5.wakeStatus, 'unavailable')
  assert.match(row5.wakeError, /multiple|ambiguous/i)
  assert.equal(env5.prompted.length, 0)

  // 5. Disabled Hive gate blocks without consuming cursor or sealing row
  let open = false
  const blocked = []
  const env6 = makeEnv(t, { canWake: () => open, onWakeBlocked: kind => blocked.push(kind) })
  const r6 = env6.service.saveRule({ title: 'gated', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  env6.setNow(T0 + MIN)
  await env6.service.scan()
  assert.equal(env6.prompted.length, 0)
  assert.equal(env6.service.ruleDeliveries().length, 0)
  assert.equal(blocked.length, 1)
  assert.equal(env6.service.listRules()[0].enabled, true)
  open = true
  env6.handoverManager(MGR2)
  await env6.service.scan()
  assert.deepEqual(env6.startedTurns.map(item => item.sessionId), [MGR2])
  assert.equal(env6.service.ruleDeliveries().find(row => row.ruleId === r6.id).wakeStatus, 'accepted')
})

test('edit, disable, resume, delete and concurrent await re-read live rules and resolved role holders', async t => {
  const env = makeEnv(t)
  // Give each rule a distinct creation time so scan order is deterministic (A -> B -> C -> D).
  env.setNow(T0)
  const rA = env.service.saveRule({ title: 'A', kind: 'once', startAt: DUE(1), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  env.setNow(T0 + 1)
  const rB = env.service.saveRule({ title: 'B', kind: 'once', startAt: DUE(1), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  env.setNow(T0 + 2)
  const rC = env.service.saveRule({ title: 'C', kind: 'once', startAt: DUE(1), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#12' })
  env.setNow(T0 + 3)
  const rD = env.service.saveRule({ title: 'D', kind: 'recurring', intervalMinutes: 5, startAt: DUE(1), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/beta' })

  let releaseA
  const gateA = new Promise(resolve => { releaseA = resolve })
  let enteredA
  const inA = new Promise(resolve => { enteredA = resolve })
  env.setPromptImpl(async request => {
    if (request.sessionId === MGR1) { enteredA(); await gateA }
    env.eventsLog.push({ sessionId: request.sessionId, type: 'user/message', data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } })
    env.startedTurns.push({ sessionId: request.sessionId, requestId: request.requestId, text: request.content?.[0]?.text ?? '' })
    return { accepted: true }
  })

  env.setNow(T0 + MIN)
  const scanPromise = env.service.scan()
  await inA
  // While A is awaiting prompt: delete B, disable C, switch D from beta owner to alpha#12 executor AND handover alpha#12.
  env.service.deleteRule(rB.id)
  env.service.setRuleEnabled(rC.id, false)
  env.service.saveRule({ id: rD.id, targetRole: 'executor', targetTicket: 'github.com/acme/alpha#12', targetRepoKey: null })
  env.handoverExecutor('github.com/acme/alpha#12', EXEC_A2)
  releaseA()
  await scanPromise

  assert.deepEqual(env.prompted.map(p => p.sessionId), [MGR1, EXEC_A2])
  assert.equal(env.service.ruleDeliveries().some(row => row.ruleId === rB.id), false)
  assert.equal(env.service.ruleDeliveries().some(row => row.ruleId === rC.id), false)
  const rowD = env.service.ruleDeliveries().find(row => row.ruleId === rD.id)
  assert.equal(rowD.sessionId, EXEC_A2)
  assert.equal(rowD.targetRole, 'executor')
  assert.equal(rowD.targetTicket, 'github.com/acme/alpha#12')
  assert.equal(rowD.targetRepoKey, null)
  assert.equal(env.service.listRules().find(r => r.id === rA.id).enabled, false)
  // Resume C and verify it fires after re-enabling.
  env.setPromptImpl(null)
  env.service.setRuleEnabled(rC.id, true)
  await env.service.scan()
  assert.equal(env.service.ruleDeliveries().find(row => row.ruleId === rC.id).sessionId, EXEC_A2)
})

test('sealed sending role-wake row reconciles against its resolved session after restart, not a newer holder', async t => {
  const env = makeEnv(t)
  const rule = env.service.saveRule({ title: 'crash role wake', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  const occId = `rule:${rule.id}@${DUE()}`
  const reqId = `hive-reminder-wake:${occId}`
  const ledgerPath = path.join(env.stateDir, 'reminders.json')
  const disk = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
  disk.ruleDeliveries[occId] = {
    id: occId, ruleId: rule.id, title: rule.title, message: '', kind: 'once', intervalMinutes: null,
    scheduledAt: DUE(), triggeredAt: DUE(), deliveredAt: DUE(), status: 'delivered',
    mode: 'wake', targetKind: 'role', targetRole: 'manager', targetRepoKey: null, targetTicket: null,
    spaceId: 'space-main', targetSessionId: MGR1, sessionId: MGR1,
    wakeStatus: 'sending', wakeRequestId: reqId, wakeAcceptedAt: null, wakeEvidence: null, wakeError: null,
    noticeStatus: 'not-requested', noticeAttempts: 0, noticeError: null, noticeDeliveredAt: null, noticeSealedAt: null,
    updatedAt: DUE(),
  }
  disk.rules[rule.id] = { ...disk.rules[rule.id], enabled: false, nextDueAt: null, completedAt: DUE() }
  fs.writeFileSync(ledgerPath, JSON.stringify(disk, null, 2) + '\n')
  env.eventsLog.push({ sessionId: MGR1, type: 'user/message', data: { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'sent before crash' }] } })
  // Handover happened after crash; restart must verify against MGR1, never prompt MGR2.
  env.handoverManager(MGR2)
  const restarted = env.open()
  t.after(() => restarted.dispose())
  env.setNow(T0 + 2 * MIN)
  await restarted.scan()
  const row = restarted.ruleDeliveries().find(item => item.id === occId)
  assert.equal(row.sessionId, MGR1)
  assert.equal(row.wakeStatus, 'accepted')
  assert.equal(env.prompted.length, 0)
})

test('real manager handover with historical intake wakes the new manager, tolerates multi-workspace membership and updates the reminder view', async t => {
  const env = makeEnv(t)
  // An unrelated workspace containing the incoming manager is listed BEFORE the coordinating workspace.
  env.setPrependWorkspaces([{ id: 'ws-unrelated', name: 'Unrelated', path: '/repo/unrelated', sessionIds: [MGR1, MGR2] }])
  const rule = env.service.saveRule({ title: '主管定时巡检', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  // Real handover: committed ledger + space projection; historical intake keeps the retired manager.
  env.handoverManagerReal(MGR2)
  assert.equal(env.intakeStore.listTakeovers()[0].mainSessionId, MGR1, 'historical intake remains on the retired manager')
  assert.equal(env.getSpaces()[0].managerSessionId, MGR2)
  assert.equal(env.managerHandoverStore.getSpace('space-main').current.sessionId, MGR2)

  const view = HiveRemoteService.prototype.reminderRules.call({
    reminders: env.service, intakeStore: env.intakeStore, store: env.store, registry: env.registry,
    managerHandoverStore: env.managerHandoverStore, ownerHandoverStore: env.ownerHandoverStore,
  })
  assert.equal(view.spaces.find(item => item.id === 'space-main').managerSessionId, MGR2)

  env.setNow(T0 + MIN)
  await env.service.scan()
  const row = env.service.ruleDeliveries().find(item => item.ruleId === rule.id)
  assert.equal(row.sessionId, MGR2)
  assert.equal(row.wakeStatus, 'accepted')
  assert.equal(row.wakeError, null)
  assert.deepEqual(env.startedTurns.map(item => item.sessionId), [MGR2])
  assert.equal(env.prompted.some(item => item.sessionId === MGR1), false)
})

test('archived, deleted, out-of-bounds and conflicting role holders fail closed with real reasons', async t => {
  // 1. Archived manager
  const envMgr = makeEnv(t)
  envMgr.setArchived([MGR1])
  const rMgr = envMgr.service.saveRule({ title: 'archived mgr', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  envMgr.setNow(T0 + MIN)
  await envMgr.service.scan()
  const rowMgr = envMgr.service.ruleDeliveries().find(row => row.ruleId === rMgr.id)
  assert.equal(rowMgr.wakeStatus, 'unavailable')
  assert.match(rowMgr.wakeError, /archived/i)
  assert.equal(envMgr.prompted.length, 0)

  // 2. Archived owner
  const envOwner = makeEnv(t)
  envOwner.setArchived([OWNER_A1])
  const rOwner = envOwner.service.saveRule({ title: 'archived owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  envOwner.setNow(T0 + MIN)
  await envOwner.service.scan()
  const rowOwner = envOwner.service.ruleDeliveries().find(row => row.ruleId === rOwner.id)
  assert.equal(rowOwner.wakeStatus, 'unavailable')
  assert.match(rowOwner.wakeError, /archived/i)
  assert.equal(envOwner.prompted.length, 0)

  // 3. Executor removed from every registered workspace (deleted/unregistered)
  const envDel = makeEnv(t)
  envDel.wsSessions.set('ws-alpha', envDel.wsSessions.get('ws-alpha').filter(id => id !== EXEC_A1))
  const rDel = envDel.service.saveRule({ title: 'deleted executor', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#12' })
  envDel.setNow(T0 + MIN)
  await envDel.service.scan()
  const rowDel = envDel.service.ruleDeliveries().find(row => row.ruleId === rDel.id)
  assert.equal(rowDel.wakeStatus, 'unavailable')
  assert.match(rowDel.wakeError, /not a member|registered workspace|workspace/i)
  assert.equal(envDel.prompted.length, 0)

  // 4. Executor whose latest session workspace belongs to another space
  const envOther = makeEnv(t, { extraSessions: ['sess-exec-other'] })
  envOther.getSpaces().push({
    id: 'space-other', name: 'Other Space', multiRepoMode: false,
    lifecycle: { state: 'active', since: new Date(T0).toISOString(), reason: null },
    managerSessionId: 'sess-other-mgr',
    repo: makeRepo({ workspaceId: 'ws-other', repo: 'gamma', ownerSessionId: null }),
    businessRepos: [],
  })
  envOther.wsSessions.set('ws-other', ['sess-exec-other'])
  const outExec = makeExec({ spaceId: 'space-main', repo: 'gamma', number: 7, sessionId: 'sess-exec-other' })
  outExec.sessions = [{ sessionId: 'sess-exec-other', workspaceId: 'ws-other' }]
  envOther.setExecutions([...envOther.getExecutions(), outExec])
  const rOther = envOther.service.saveRule({ title: 'other-space executor', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/gamma#7' })
  envOther.setNow(T0 + MIN)
  await envOther.service.scan()
  const rowOther = envOther.service.ruleDeliveries().find(row => row.ruleId === rOther.id)
  assert.equal(rowOther.wakeStatus, 'unavailable')
  assert.match(rowOther.wakeError, /another space|outside/i)
  assert.equal(envOther.prompted.length, 0)

  // 5. Executor record whose latest session workspaceId does not contain the current session
  const envMismatch = makeEnv(t)
  const mismatchExec = makeExec({ spaceId: 'space-main', repo: 'alpha', number: 77, sessionId: EXEC_A1 })
  mismatchExec.sessions = [{ sessionId: EXEC_A1, workspaceId: 'ws-beta' }]
  envMismatch.setExecutions([...envMismatch.getExecutions(), mismatchExec])
  const rMismatch = envMismatch.service.saveRule({ title: 'workspace mismatch executor', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#77' })
  envMismatch.setNow(T0 + MIN)
  await envMismatch.service.scan()
  const rowMismatch = envMismatch.service.ruleDeliveries().find(row => row.ruleId === rMismatch.id)
  assert.equal(rowMismatch.wakeStatus, 'unavailable')
  assert.match(rowMismatch.wakeError, /recorded workspace|workspace/i)
  assert.equal(envMismatch.prompted.length, 0)

  // 6. Owner handover ledger disagrees with stale store projection
  const envStale = makeEnv(t)
  const rStale = envStale.service.saveRule({ title: 'stale owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  envStale.ownerHandoverStore.ensureBaseline({ spaceId: 'space-main', workspaceId: 'ws-alpha', sessionId: OWNER_A1 })
  const pending = envStale.ownerHandoverStore.begin({ spaceId: 'space-main', workspaceId: 'ws-alpha', kind: 'handover', fromSessionId: OWNER_A1, targetSessionId: OWNER_A2 })
  envStale.ownerHandoverStore.commit({ spaceId: 'space-main', workspaceId: 'ws-alpha', id: pending.id })
  envStale.setNow(T0 + MIN)
  await envStale.service.scan()
  const rowStale = envStale.service.ruleDeliveries().find(row => row.ruleId === rStale.id)
  assert.equal(rowStale.wakeStatus, 'unavailable')
  assert.match(rowStale.wakeError, /handed over|retired|conflict/i)
  assert.equal(envStale.prompted.length, 0)

  // 7. Real owner handover (ledger + store) wakes the new owner
  const envFresh = makeEnv(t)
  const rFresh = envFresh.service.saveRule({ title: 'fresh owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  envFresh.handoverOwnerReal('ws-alpha', OWNER_A2)
  envFresh.setNow(T0 + MIN)
  await envFresh.service.scan()
  const rowFresh = envFresh.service.ruleDeliveries().find(row => row.ruleId === rFresh.id)
  assert.equal(rowFresh.sessionId, OWNER_A2)
  assert.equal(rowFresh.wakeStatus, 'accepted')
  assert.deepEqual(envFresh.startedTurns.map(item => item.sessionId), [OWNER_A2])

  // 8. Executor record whose handovers already list the current session as retired
  const envRetiredExec = makeEnv(t)
  const retiredExec = makeExec({ spaceId: 'space-main', repo: 'alpha', number: 78, sessionId: EXEC_A1 })
  retiredExec.handovers = [{ fromSessionId: EXEC_A1, toSessionId: EXEC_A2 }]
  envRetiredExec.setExecutions([...envRetiredExec.getExecutions(), retiredExec])
  const rRetiredExec = envRetiredExec.service.saveRule({ title: 'retired executor', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#78' })
  envRetiredExec.setNow(T0 + MIN)
  await envRetiredExec.service.scan()
  const rowRetiredExec = envRetiredExec.service.ruleDeliveries().find(row => row.ruleId === rRetiredExec.id)
  assert.equal(rowRetiredExec.wakeStatus, 'unavailable')
  assert.match(rowRetiredExec.wakeError, /handed over|retired/i)
  assert.equal(envRetiredExec.prompted.length, 0)

  // 9. Manager handover ledger committed, but space projection still names the retired manager
  const envStaleMgr = makeEnv(t)
  const rStaleMgr = envStaleMgr.service.saveRule({ title: 'stale manager', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'manager', spaceId: 'space-main' })
  envStaleMgr.managerHandoverStore.ensureBaseline({ spaceId: 'space-main', sessionId: MGR1 })
  const stalePending = envStaleMgr.managerHandoverStore.begin({ spaceId: 'space-main', kind: 'handover', fromSessionId: MGR1, targetSessionId: MGR2 })
  envStaleMgr.managerHandoverStore.commit({ spaceId: 'space-main', id: stalePending.id })
  envStaleMgr.setNow(T0 + MIN)
  await envStaleMgr.service.scan()
  const rowStaleMgr = envStaleMgr.service.ruleDeliveries().find(row => row.ruleId === rStaleMgr.id)
  assert.equal(rowStaleMgr.wakeStatus, 'unavailable')
  assert.match(rowStaleMgr.wakeError, /retired|handed over|conflict/i)
  assert.equal(envStaleMgr.prompted.length, 0)

  // 10. Owner session present in the registry but outside the bound repository workspace
  const envOutsideOwner = makeEnv(t)
  envOutsideOwner.setSpaces(envOutsideOwner.getSpaces().map(space => ({
    ...space,
    businessRepos: space.businessRepos.map(repo => repo.workspaceId === 'ws-alpha'
      ? { ...repo, owner: { ...repo.owner, sessionId: OWNER_B1 } }
      : repo),
  })))
  const rOutsideOwner = envOutsideOwner.service.saveRule({ title: 'outside owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  envOutsideOwner.setNow(T0 + MIN)
  await envOutsideOwner.service.scan()
  const rowOutsideOwner = envOutsideOwner.service.ruleDeliveries().find(row => row.ruleId === rOutsideOwner.id)
  assert.equal(rowOutsideOwner.wakeStatus, 'unavailable')
  assert.match(rowOutsideOwner.wakeError, /outside the bound workspace/)
  assert.equal(envOutsideOwner.prompted.length, 0)
})

test('coordination repository is rejected as owner target while single-repo owner still wakes', async t => {
  const env = makeEnv(t)
  assert.throws(() => env.service.saveRule({ title: 'home owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/home' }), /协调仓|主管/)
  assert.throws(() => env.service.saveRule({ title: 'home owner ws', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'ws-home' }), /协调仓|主管/)
  assert.equal(env.service.listRules().length, 0)
  // Business repo in multi-repo mode still saves
  const biz = env.service.saveRule({ title: 'alpha owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/alpha' })
  assert.equal(biz.targetRepoKey, 'github.com/acme/alpha')

  // A persisted rule pointing at the coordination repo must fail closed at due time too.
  const ledgerPath = path.join(env.stateDir, 'reminders.json')
  const disk = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
  disk.rules[biz.id] = { ...disk.rules[biz.id], targetRepoKey: 'github.com/acme/home' }
  fs.writeFileSync(ledgerPath, JSON.stringify(disk, null, 2) + '\n')
  env.service.dispose()
  const restarted = env.open()
  t.after(() => restarted.dispose())
  env.setNow(T0 + MIN)
  await restarted.scan()
  const row = restarted.ruleDeliveries().find(item => item.ruleId === biz.id)
  assert.equal(row.wakeStatus, 'unavailable')
  assert.match(row.wakeError, /coordination|协调仓|manager/i)
  assert.equal(env.prompted.length, 0)

  // Single-repo mode: its only bound repository is allowed as owner target and wakes normally.
  const single = makeEnv(t, { singleRepo: true })
  const rSolo = single.service.saveRule({ title: 'solo owner', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'owner', spaceId: 'space-main', targetRepoKey: 'github.com/acme/solo' })
  assert.equal(rSolo.targetRepoKey, 'github.com/acme/solo')
  single.setNow(T0 + MIN)
  await single.service.scan()
  const soloRow = single.service.ruleDeliveries().find(item => item.ruleId === rSolo.id)
  assert.equal(soloRow.sessionId, OWNER_A1)
  assert.equal(soloRow.wakeStatus, 'accepted')
  assert.deepEqual(single.startedTurns.map(item => item.sessionId), [OWNER_A1])
})

test('executor in an isolated worktree workspace wakes on role rules, while archived other-space workspaces fail closed', async t => {
  // (a) Real execution sessions run in a dedicated per-ticket worktree workspace (ws-wt-10)
  // that is not bound to space-main (or any other space); an unrelated workspace is listed first.
  const envWt = makeEnv(t, { extraSessions: ['sess-exec-wt'] })
  envWt.setPrependWorkspaces([{ id: 'ws-unrelated', name: 'Unrelated', path: '/repo/unrelated', sessionIds: ['sess-someone-else'] }])
  envWt.wsSessions.set('ws-wt-10', ['sess-exec-wt'])
  const wtExec = makeExec({ spaceId: 'space-main', repo: 'alpha', number: 81, sessionId: 'sess-exec-wt' })
  wtExec.sessions = [{ sessionId: 'sess-exec-wt' }, { sessionId: 'sess-exec-wt', workspaceId: 'ws-wt-10' }]
  envWt.setExecutions([...envWt.getExecutions(), wtExec])
  const rWt = envWt.service.saveRule({ title: 'isolated worktree executor', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#81' })
  envWt.setNow(T0 + MIN)
  await envWt.service.scan()
  const rowWt = envWt.service.ruleDeliveries().find(row => row.ruleId === rWt.id)
  assert.equal(rowWt.sessionId, 'sess-exec-wt')
  assert.equal(rowWt.wakeStatus, 'accepted')
  assert.equal(rowWt.wakeError, null)
  assert.deepEqual(envWt.startedTurns.map(item => item.sessionId), ['sess-exec-wt'])

  // (b) A session whose workspace belongs to another (archived) space must be rejected,
  // and archived spaces must still be counted by store.listSpaces({ includeArchived: true }).
  const envArch = makeEnv(t, { extraSessions: ['sess-exec-arch'] })
  envArch.getSpaces().push({
    id: 'space-other-archived', name: 'Archived Other Space', multiRepoMode: false,
    lifecycle: { state: 'archived', since: new Date(T0).toISOString(), reason: 'test-archived' },
    managerSessionId: null,
    repo: makeRepo({ workspaceId: 'ws-arch', repo: 'delta', ownerSessionId: null }),
    businessRepos: [],
  })
  envArch.wsSessions.set('ws-arch', ['sess-exec-arch'])
  const archExec = makeExec({ spaceId: 'space-main', repo: 'alpha', number: 82, sessionId: 'sess-exec-arch' })
  archExec.sessions = [{ sessionId: 'sess-exec-arch' }, { sessionId: 'sess-exec-arch', workspaceId: 'ws-arch' }]
  envArch.setExecutions([...envArch.getExecutions(), archExec])
  const rArch = envArch.service.saveRule({ title: 'archived other-space executor', kind: 'once', startAt: DUE(), mode: 'wake', targetKind: 'role', targetRole: 'executor', spaceId: 'space-main', targetTicket: 'github.com/acme/alpha#82' })
  envArch.setNow(T0 + MIN)
  await envArch.service.scan()
  const rowArch = envArch.service.ruleDeliveries().find(row => row.ruleId === rArch.id)
  assert.equal(rowArch.wakeStatus, 'unavailable')
  assert.match(rowArch.wakeError, /another space/i)
  assert.equal(envArch.prompted.length, 0)
})
