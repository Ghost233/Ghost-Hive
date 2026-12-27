import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { bindingWorkspace, workspaceDirectory } from '../../plugin/dsh-ghost-hive/lib/workspace.js'
import { execFileSync } from 'node:child_process'
import { dispatchIssueExecution, syncExecution, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openSupervisorStore, superviseIssue, fallbackTargets, assessStall, semanticFindings, FALLBACK_INTERVAL_MS } from '../../plugin/dsh-ghost-hive/lib/supervisor.js'
import { buildSpaceReport, summarizeReport } from '../../plugin/dsh-ghost-hive/lib/report.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { getHiveService } from '../../plugin/dsh-ghost-hive/lib/service.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { openModelSettings, readModelCatalog, validateRoleSelection, normalizeSelection } from '../../plugin/dsh-ghost-hive/lib/model-settings.js'
import { assertModelConfigurationAuthority } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { openOfflineStore } from '../../plugin/dsh-ghost-hive/lib/offline-store.js'
import { beginOfflineWork, readWorktreeFacts, receiptsFromExecution, requirementDigest } from '../../plugin/dsh-ghost-hive/lib/offline.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { recoverIssueExecution } from '../../plugin/dsh-ghost-hive/lib/recovery.js'
import { openLifecycleGate, describeInFlight, reconcileDisableWindow, settingsDigest, diffSettings, bindResumeAuthorization, manualResumeWithAuthorization } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'

export const name = 'hive-dispatch-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'sessions', 'agents', 'llm', 'pluginManager']

const MAX_BODY_BYTES = 128 * 1024

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2) + '\n'
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') { resolve({}); return }
      try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error(`invalid JSON: ${error.message}`)) }
    })
    req.on('error', reject)
  })
}

function textOfMessage(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text : ''))).join('')
}

function compact(value, limit = 300) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit)}…(+${text.length - limit})` : text
}

export function apply(ctx, config) {
  for (const key of ['stateDir', 'workspacePath', 'spaceId', 'slotId']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error(`hive-dispatch-probe: config.${key} is required`)
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const liveRegistry = () => ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry
  const pathOfWorkspace = workspace => {
    if (!workspace) return null
    try {
      const directory = workspaceDirectory(liveRegistry(), workspace)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch { /* fall through to legacy shape */ }
    return typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : null
  }
  const sameWorkspacePath = (workspace, candidate) => {
    const directory = pathOfWorkspace(workspace)
    return typeof directory === 'string' && typeof candidate === 'string' && path.resolve(directory) === path.resolve(candidate)
  }
  const issueNumber = Number.isSafeInteger(config.issueNumber) ? config.issueNumber : 22
  const issueTitle = typeof config.issueTitle === 'string' ? config.issueTitle : 'Dispatch and reuse execution session'
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const remoteUrl = typeof config.remoteUrl === 'string' ? config.remoteUrl : `https://github.com/${owner}/${repo}.git`
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  // The real Hive plugin keeps its stores under DSH_HOME; the probe reads the same files.
  const pluginStateDir = typeof config.pluginStateDir === 'string' && config.pluginStateDir !== '' ? config.pluginStateDir : path.join(process.env.DSH_HOME ?? '', 'data', 'dsh-ghost-hive')
  const pluginModels = () => openModelSettings(path.join(pluginStateDir, 'models.json'))
  const pluginSpaceId = () => {
    try { return JSON.parse(fs.readFileSync(path.join(pluginStateDir, 'spaces.json'), 'utf8')).spaces?.[0]?.id ?? space.id } catch { return space.id }
  }
  const supervisorStore = openSupervisorStore(path.join(stateDir, 'supervision.json'))
  // T50a trusted manager: a REAL native session inside the bound workspace.
  // Supervision reminders route to it through the production resolver, so the
  // check verifies the actual native receipt instead of trusting a probe stub.

  let managerAgent = null
  let managerWorkspaceId = null
  let createdManagerSessionId = null
  let managerAttachError = null
  const ensureManagerAgent = async () => {
    if (managerAgent !== null && typeof managerAgent.inject === 'function') return managerAgent
    const live = ctx.get('agents')?.get(createdManagerSessionId ?? managerSessionId)
    if (live !== undefined && live !== null && typeof live.inject === 'function') { managerAgent = live; return managerAgent }
    const sessionController = ctx.get('sessionController')
    if (typeof sessionController?.list === 'function' && typeof sessionController?.create === 'function') {
      const rows = await sessionController.list({}, AbortSignal.timeout(5000))
      if (!rows.items.some(row => row.sessionId === (createdManagerSessionId ?? managerSessionId))) {
        const createdWorkspace = await ctx.get('workspaceRegistry')?.create?.(workspacePath, 'Hive manager workspace') ?? { id: 'ws-manager-probe' }
        managerWorkspaceId = createdWorkspace.id
        const created = await sessionController.create({ workspaceId: createdWorkspace.id })
        createdManagerSessionId = created.sessionId
        try { await ctx.get('workspaceRegistry')?.get?.(createdWorkspace.id)?.attachSession?.(created.sessionId) } catch (error) { managerAttachError = String(error?.message ?? error) }
        intake.mainSessionId = created.sessionId
        intake.takeover.sessionId = created.sessionId
        intake.startIntent.sessionId = created.sessionId
      }
    }
    const resolved = await sessionController?.resolveAgent?.(intake.mainSessionId)
    if (resolved && typeof resolved === 'object' && 'error' in resolved) throw resolved.error
    if (resolved?.agent !== undefined) { managerAgent = resolved.agent; return managerAgent }
    return ctx.get('agents')?.get(intake.mainSessionId) ?? null
  }
  // Production space/intake binding: bind the manager session's workspace to
  // the production store so reminders route through the real resolver. This
  // happens in the probe's setup scope, not in reminders.js.
  let boundWorkspace = null
  async function ensureManagerBinding() {
    if (boundWorkspace !== null) return boundWorkspace
    await ensureManagerAgent()
    const registry = ctx.get('workspaceRegistry')
    const workspaces = registry.list()
    const existing = workspaces.find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(intake.mainSessionId)) ?? workspaces.find(item => item.id === managerWorkspaceId)
    if (!existing) throw new Error('manager session is not a member of any registered workspace')
    const service = getHiveService()
    const store = service?.store ?? null
    if (!store) throw new Error('hive service not available')
    const spaces = store.listSpaces()
    if (spaces.length === 0) {
      store.createSpace({ name: 'Hive Manager Space', multiRepoMode: false })
    }
    const spaceRecord = store.listSpaces()[0]
    if (!spaceRecord.repo) {
      store.bindWorkspace({ spaceId: spaceRecord.id, workspace: existing, repoFacts: {
        gitRoot: pathOfWorkspace(existing) ?? workspacePath,
        remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
        account: { status: 'verified', login: 'probe', host: 'github.com' },
        devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      } })
    }
    boundWorkspace = existing
    const managedIntake = service.intakeStore?.listTakeovers?.() ?? []
    const ref = { repoKey: intake.repoKey, host: 'github.com', owner, repo, number: issueNumber }
    if (service.intakeStore && !managedIntake.some(item => item.repoKey === ref.repoKey && item.number === ref.number)) {
      service.intakeStore.takeOver({
        space: store.listSpaces()[0],
        ref,
        issue: { number: issueNumber, title: issueTitle, url: intake.url, state: 'OPEN', labels: [], bodyExcerpt: intake.bodyExcerpt, bodyTruncated: false, updatedAt: new Date().toISOString() },
        sessionId: intake.mainSessionId,
        startRequested: false,
      })
    }
    return boundWorkspace
  }
  // Global supervision switch, explicit supervision model selection and limits.
  // The selection is separate from the ordinary Agent default; the service
  // address and credential stay in that provider's Host configuration.
  const lifecycle = openLifecycleGate(typeof config.lifecyclePath === 'string' && config.lifecyclePath !== '' ? config.lifecyclePath : path.join(stateDir, 'lifecycle.json'))
  const productionStateDir = typeof config.productionStateDir === 'string' && config.productionStateDir !== '' ? config.productionStateDir : null
  const headCommitOf = worktreePath => {
    if (typeof worktreePath !== 'string' || worktreePath === '') return null
    try { const head = execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); return head === '' ? null : head } catch { return null }
  }
  const countCommitsBetween = (from, to, worktreePath) => {
    try { return Number.parseInt(execFileSync('git', ['-C', worktreePath, 'rev-list', '--count', from + '..' + to], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(), 10) || 0 } catch { return null }
  }
  const remoteTrackingOf = worktreePath => {
    try {
      const out = execFileSync('git', ['-C', worktreePath, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      const refs = {}
      for (const line of out.split('\n').filter(Boolean)) { const [ref, sha] = line.split(' '); if (ref && sha) refs[ref] = sha }
      return { refs }
    } catch (error) { return { refs: null, error: String(error?.message ?? error).slice(0, 300) } }
  }
  const remoteStateOf = async ({ record, remoteUrl, branch }) => {
    const url = typeof remoteUrl === 'string' && remoteUrl !== '' ? remoteUrl : (spaceStore.getSpace(record?.spaceId) ? allSpaceRepos(spaceStore.getSpace(record.spaceId)).find(candidate => repositoryKey(candidate) === record.repoKey)?.remote?.url ?? null : null)
    if (!url) return { error: '没有已绑定的远端地址' }
    const target = typeof branch === 'string' && branch !== '' ? branch : 'dev'
    try {
      const out = execFileSync('git', ['ls-remote', url, 'refs/heads/' + target], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
      const refs = {}
      for (const line of out.trim().split('\n').filter(Boolean)) { const [sha, ref] = line.split(/\s+/); if (sha && ref) refs[ref] = sha }
      return { refs, url, branch: target }
    } catch (error) { return { error: String(error?.message ?? error).slice(0, 300), url, branch: target } }
  }
  function latestTurnUserText(events) {
    let start = -1
    for (let index = events.length - 1; index >= 0; index -= 1) if (events[index].type === 'turn/start') { start = index; break }
    for (let index = events.length - 1; index > start; index -= 1) {
      const event = events[index]
      if (event.type === 'turn/end') return ''
      if (event.type === 'user/message' && event.data?.source?.kind === 'user') return (event.data.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
    }
    return ''
  }
  // Global supervision switch, explicit supervision model selection and limits.
  // The selection is separate from the ordinary Agent default; the service
  // address and credential stay in that provider's Host configuration.
  const supervisorConfig = {
    enabled: config.supervisorEnabled !== false,
    provider: typeof config.supervisorProvider === 'string' ? config.supervisorProvider : '',
    model: typeof config.supervisorModel === 'string' ? config.supervisorModel : '',
    timeoutMs: Number.isSafeInteger(config.supervisorTimeoutMs) ? config.supervisorTimeoutMs : 15000,
  }

  const offlineFile = path.join(stateDir, 'offline.json')
  // Disk-backed view: the production plugin instance in the same Host process
  // also reconciles into this file; every probe read/write goes through a fresh
  // store so both sides always agree on the durable episode state.
  const offlineStore = {
    list: () => openOfflineStore(offlineFile).list(),
    getById: id => openOfflineStore(offlineFile).getById(id),
    getByIssue: (rk, n) => openOfflineStore(offlineFile).getByIssue(rk, n),
    begin: args => openOfflineStore(offlineFile).begin(args),
    update: (id, fn) => openOfflineStore(offlineFile).update(id, fn),
    recordReconnect: (id, report) => openOfflineStore(offlineFile).recordReconnect(id, report),
    close: (id, reason) => openOfflineStore(offlineFile).close(id, reason),
  }
  // Strict synthetic gh: only the two read-only commands the production entry
  // uses; every write is refused with exit 9 and logged.
  const ghBinDir = path.join(stateDir, 'bin')
  fs.mkdirSync(ghBinDir, { recursive: true })
  const ghLog = path.join(stateDir, 'gh-calls.log')
  fs.writeFileSync(ghLog, '')
  const ghPath = path.join(ghBinDir, 'gh')
  fs.writeFileSync(ghPath, [
    '#!/bin/sh',
    'log="${GH_PROBE_LOG:?}"',
    'printf \'%s\\n\' "$*" >> "$log"',
    'cmd="$1 $2"',
    'case "$cmd" in',
    '  "issue view")',
    '    if [ -f "${GH_PROBE_OFFLINE_FLAG:-/nonexistent}" ]; then',
    '      printf \'%s\\n\' "error connecting to github.com: dial tcp: lookup github.com: no such host" >&2',
    '      exit 1',
    '    fi',
    '    if [ -n "${GH_PROBE_ISSUE_DIR:-}" ] && [ -f "${GH_PROBE_ISSUE_DIR}/$3.json" ]; then cat "${GH_PROBE_ISSUE_DIR}/$3.json"; else cat "${GH_PROBE_ISSUE_JSON:?}"; fi',
    '    exit 0',
    '    ;;',
    '  "api user")',
    '    if [ -f "${GH_PROBE_OFFLINE_FLAG:-/nonexistent}" ]; then',
    '      printf \'%s\\n\' "error connecting to github.com: dial tcp: lookup github.com: no such host" >&2',
    '      exit 1',
    '    fi',
    '    printf \'%s\\n\' alice',
    '    exit 0',
    '    ;;',
    'esac',
    'printf \'%s\\n\' "fake gh refused: $*" >&2',
    'exit 9',
    '',
  ].join('\n'))
  fs.chmodSync(ghPath, 0o755)
  process.env.PATH = ghBinDir + ':' + process.env.PATH
  process.env.GH_PROBE_LOG = ghLog
  process.env.GH_PROBE_OFFLINE_FLAG = path.join(stateDir, 'github-offline')
  const issueDir = path.join(stateDir, 'issues')
  fs.mkdirSync(issueDir, { recursive: true })
  process.env.GH_PROBE_ISSUE_DIR = issueDir
  process.env.GH_PROBE_ISSUE_JSON = path.join(issueDir, `${issueNumber}.json`)
  const offlineDepNumber = Number.isSafeInteger(config.offlineDependencyNumber) ? config.offlineDependencyNumber : 1
  const depIssueFile = path.join(issueDir, `${offlineDepNumber}.json`)
  if (!fs.existsSync(depIssueFile)) {
    fs.writeFileSync(depIssueFile, JSON.stringify({ number: offlineDepNumber, title: 'Dependency fixture', body: '', state: 'OPEN', labels: [], url: `https://github.com/${owner}/${repo}/issues/${offlineDepNumber}`, author: { login: 'alice' }, updatedAt: '2026-12-22T01:00:00Z', closedAt: null, subIssues: { nodes: [], totalCount: 0 }, parent: null, blockedBy: { nodes: [], totalCount: 0 } }))
  }

  // Default-binding mode: seed a real, fully-bound space (same shape the
  // production store produces) so the plugin's defaultResolveSpace and default
  // dispatcher run unmodified. The probe only prepares the synthetic checkout,
  // the binding and the native calls; it does not replace the product dispatch.
  const capacityDefaultBinding = config.capacityDefaultBinding === true
  if (capacityDefaultBinding) {
    const now = new Date().toISOString()
    const binding = {
      workspaceId: 'ws-capacity-default',
      workspaceTitle: 'capacity default checkout',
      workspacePath,
      repoName: repo,
      displayName: repo,
      remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-capacity-default', role: 'repo-owner', displayName: 'Capacity Owner', createdAt: now, sessionId: null },
      boundAt: now,
    }
    const seeded = { version: 1, spaces: [{ id: config.spaceId, name: 'Hive Capacity Default Space', multiRepoMode: false, createdAt: now, updatedAt: now, repo: binding }] }
    fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 })
  }
  const supervisorSelection = () => ({ provider: supervisorConfig.provider, model: supervisorConfig.model })
  // Read for evidence only: supervision never uses the ordinary Agent default.
  const agentDefaultSelection = () => ctx.get('agentDefaultModel')?.currentSelection() ?? null

  const space = {
    id: config.spaceId,
    name: 'Hive Dispatch Probe Space',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-dispatch-probe',
      workspaceTitle: 'dispatch probe checkout',
      workspacePath,
      repoName: repo,
      displayName: repo,
      remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-probe', role: 'repo-owner', displayName: 'Probe Owner', sessionId: null },
    },
  }
  const intake = {
    id: 'intake-probe',
    spaceId: space.id,
    spaceName: space.name,
    mainSessionId: null,
    repoKey: `github.com/${owner}/${repo}`,
    host: 'github.com', owner, repo, number: issueNumber,
    url: `https://github.com/${owner}/${repo}/issues/${issueNumber}`,
    title: issueTitle,
    issueState: 'OPEN',
    bodyExcerpt: '验收：派发与复用执行会话；本地监督可选，关闭或不可用时仍可调度与续做。',
    // Saved dependency records for the T50b suggestion verification. They are
    // fixture input only: supervision must never add an edge from model text.
    dependencies: Array.isArray(config.intakeDependencies) ? config.intakeDependencies.filter(key => typeof key === 'string' && key !== '') : [],
    dependenciesMissing: [],
    takeover: { state: 'taken-over', takenOverAt: new Date().toISOString(), sessionId: 'session-main-probe', model: null },
    startIntent: { requested: true, requestedAt: new Date().toISOString(), sessionId: 'session-main-probe', model: null },
    activity: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const issueKey = `${intake.repoKey}#${intake.number}`
  const managerSessionId = intake.mainSessionId ?? config.managerSessionId ?? 'session-manager-probe'
  intake.mainSessionId = managerSessionId
  intake.takeover.sessionId = managerSessionId
  intake.startIntent.sessionId = managerSessionId

  const capacityNumbers = Array.isArray(config.capacityIssueNumbers) ? config.capacityIssueNumbers.filter(number => Number.isSafeInteger(number) && number > 0) : []
  const capacityLimit = Number.isSafeInteger(config.capacityLimit) ? config.capacityLimit : 10
  const capacityHoldNumber = Number.isSafeInteger(config.capacityHoldNumber) ? config.capacityHoldNumber : null
  const capacityIntakes = config.capacityIntakesFromDisk === true
    ? openIntakeStore(path.join(stateDir, 'intakes.json')).listTakeovers()
    : capacityNumbers.map(number => ({
      ...intake,
      id: `intake-capacity-${number}`,
      number,
      title: `Capacity issue ${number}`,
      queue: { ready: true },
    }))

  const capacityKeys = new Set(capacityIntakes.map(item => item.repoKey + '#' + item.number))

  const log = []
  const note = entry => { log.push({ at: new Date().toISOString(), ...entry }); if (log.length > 500) log.shift() }

  let failNextModel = false

  const probeOwner = () => {
    try { return JSON.parse(fs.readFileSync(path.join(pluginStateDir, 'spaces.json'), 'utf8')).spaces?.[0]?.repo?.owner?.toLowerCase() ?? owner.toLowerCase() } catch { return owner.toLowerCase() }
  }
  const probeRepo = () => {
    try { return JSON.parse(fs.readFileSync(path.join(pluginStateDir, 'spaces.json'), 'utf8')).spaces?.[0]?.repo?.repo?.toLowerCase() ?? repo.toLowerCase() } catch { return repo.toLowerCase() }
  }

  async function modelForRole({ role, space: targetSpace }) {
    if (failNextModel) { failNextModel = false; throw new Error('synthetic model application failure') }
    return pluginModels().resolveRole({ role, spaceId: null, repoKey: `github.com/${probeOwner()}/${probeRepo()}`, catalog: await catalogOf() })
  }


  // Production capacity backfill from the Hive plugin. The probe only injects a
  // deterministic space/intake and instruction; it does not re-implement dispatch
  // or the settle-triggered backfill lifecycle.
  // In default-binding mode we omit the resolver and dispatcher overrides so the
  // production defaultResolveSpace (real persisted binding) and default dispatcher
  // run. Otherwise we inject a deterministic resolver and an instruction-bearing
  // dispatcher that still delegates to the real dispatchIssueExecution.
  const productionCapacityPath = capacityDefaultBinding || config.productionCapacityPath === true
  const capacityOverrides = productionCapacityPath ? {} : {
    capacityResolveSpace: () => space,
    capacityDispatchOverride: async ({ space: targetSpace, intake: targetIntake, slot, deliveryId }) => {
      const instruction = capacityHoldNumber === targetIntake.number
        ? 'CAP-HOLD：先向用户确认再继续。'
        : `CAP-${targetIntake.number}：完成本轮。`
      return dispatchIssueExecution({
        space: targetSpace, intake: targetIntake, slot, worktreeStore, executionStore,
        sessionController: ctx.get('sessionController'), workspaceRegistry: ctx.get('workspaceRegistry'),
        agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
        deliveryId, instruction, env: process.env,
      })
    },
  }
  // Use the production capacity service factory directly (not the tool-registering
  // apply()) so the probe exercises the same internal entry without double-registering
  // model-visible tools. It only injects the deterministic intake/resolver override
  // and the instruction-bearing dispatcher that delegates to real dispatchIssueExecution.
  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  // T52a report surface: the same durable intake/execution records the board and
  // inbox read, plus the same explicit supervision model selection for reports.
  const reportIntakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  // The production plugin is loaded in this same Host. Report paths must read its
  // live store instances (the probe may bind a workspace at runtime), not a second
  // stale in-memory copy.
  const liveHive = () => getHostEntry('dsh-ghost-hive') ?? null
  const liveSpaceStore = () => liveHive()?.store ?? spaceStore
  const liveIntakeStore = () => liveHive()?.intakeStore ?? reportIntakeStore
  const liveExecutionStore = () => liveHive()?.executionStore ?? executionStore
  const livePeriodic = () => liveHive()?.periodicReports ?? null
  const { capacityService, capacityBackfill: backfill } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos, repositoryKey },
    store: spaceStore,
    intakeStore: { listTakeovers: () => capacityIntakes },
    executionStore,
    worktreeStore,
    // Same role-model contract the production plugin registers, so default-binding
    // capacity dispatch applies role defaults exactly like the real service.
    modelForRole,
    nativeServices: () => ({ sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }),
  }, {
    ...capacityOverrides,
    capacityIntakeStore: { listTakeovers: () => capacityIntakes },
    capacityExecutionStore: executionStore,
    capacity: capacityLimit,
    offlineStore,
    lifecycleGate: lifecycle,
  })
  const exchangeEnabled = config.exchange === true
  let hiveStore = null
  let intakeStore = null
  let exchangeService = null
  let exchangeSpace = null
  let exchangeSetup = null

  async function ensureWorkspaceMember(workspace, sessionId) {
    if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
    const reread = ctx.workspaceRegistry.get(workspace.id)
    if (!reread?.sessionIds?.includes(sessionId)) throw new Error(`session ${sessionId} not attached to workspace ${workspace.id}`)
    return reread
  }

  /** Build one isolated exchange scene from already-registered workspaces and managed records. */
  async function setupExchange() {
    if (exchangeSetup !== null) return exchangeSetup
    const liveService = getHiveService()
    hiveStore = liveService?.store ?? openHiveStore(path.join(stateDir, 'spaces.json'))
    intakeStore = liveService?.intakeStore ?? openIntakeStore(path.join(stateDir, 'intakes.json'))
    const exchangeExecutionStore = liveService?.executionStore ?? executionStore
    const mainWorkspace = ctx.workspaceRegistry.list().find(item => sameWorkspacePath(item, workspacePath))
      ?? await ctx.workspaceRegistry.create(workspacePath, 'Exchange main workspace')
    let space = hiveStore.listSpaces()[0]
    if (!space) {
      space = hiveStore.createSpace({ name: 'Exchange Probe Space' })
      hiveStore.bindWorkspace({
        spaceId: space.id,
        workspace: bindingWorkspace(liveRegistry(), mainWorkspace),
        repoFacts: {
          gitRoot: workspacePath,
          repoName: repo,
          remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
          devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
          account: { status: 'verified', login: 'probe', host: 'github.com' },
        },
      })
    }
    space = hiveStore.getSpace(space.id)
    const repos = space.multiRepoMode ? [space.coordinationRepo, ...(space.businessRepos ?? [])].filter(Boolean) : [space.repo].filter(Boolean)
    const repoBinding = repos[0]
    const repoKey = repositoryKey(repoBinding)

    const createSession = async (workspace, label) => {
      const created = await ctx.sessionController.create({ workspaceId: workspace.id })
      await ensureWorkspaceMember(workspace, created.sessionId)
      note({ kind: 'exchange-session', label, sessionId: created.sessionId, workspaceId: workspace.id })
      return created.sessionId
    }
    const managerSessionId = await createSession(mainWorkspace, 'manager')
    const ownerSessionId = await createSession(mainWorkspace, 'owner')
    hiveStore.setOwnerSession({ spaceId: space.id, sessionId: ownerSessionId, workspaceId: mainWorkspace.id })

    const executors = []
    for (const number of [34, 35]) {
      const dir = path.join(stateDir, `worktree-${number}`)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const canonical = fs.realpathSync(dir)
      const workspace = ctx.workspaceRegistry.list().find(item => sameWorkspacePath(item, canonical)) ?? await ctx.workspaceRegistry.create(canonical, `Exchange worktree ${number}`)
      const workspaceDirectoryPath = pathOfWorkspace(workspace) ?? canonical
      const sessionId = await createSession(workspace, `executor-${number}`)
      const intake = { repoKey, host: 'github.com', owner, repo, number }
      const issueKey = `${repoKey}#${number}`
      const { record } = exchangeExecutionStore.acquireSeat({ space, intake, slot: { slotId: `exchange-slot-${number}`, status: 'granted', spaceId: space.id, issueKey } })
      exchangeExecutionStore.update(record.id, next => {
        next.sessionId = sessionId
        next.originalSessionId = sessionId
        next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: workspace.id }]
        next.worktreePath = workspaceDirectoryPath
        next.branch = `issue/${number}`
        next.status = 'settled'
      })
      intakeStore.takeOver({
        space,
        ref: intake,
        sessionId: managerSessionId,
        startRequested: number === 34,
        issue: { url: `https://github.com/${owner}/${repo}/issues/${number}`, title: `Exchange probe ${number}`, state: 'OPEN', labels: [], bodyExcerpt: 'exchange probe', bodyTruncated: false, updatedAt: new Date().toISOString() },
      })
      executors.push({ number, ticket: `${owner}/${repo}#${number}`, workspaceId: workspace.id, worktreePath: workspaceDirectoryPath, sessionId })
    }
    exchangeSpace = hiveStore.getSpace(space.id)
    exchangeService = liveService?.exchange ?? createExchangeService({ ctx, store: hiveStore, stateDir, executionStore: exchangeExecutionStore, intakeStore })
    exchangeSetup = { spaceId: exchangeSpace.id, repoKey, managerSessionId, ownerSessionId, executors }
    note({ kind: 'exchange-setup', ...exchangeSetup })
    return exchangeSetup
  }


  let syncing = false
  let pendingTrigger = null
  function scheduleSync(trigger) {
    if (!lifecycle.canAct()) { lifecycle.recordBlocked('probe-sync'); note({ kind: 'sync-blocked', trigger }); return }
    pendingTrigger = trigger
    if (syncing) return
    syncing = true
    ;(async () => {
      try {
        while (pendingTrigger !== null) {
          const current = pendingTrigger
          pendingTrigger = null
          // Only sync the main dispatch issue here; capacity sessions are managed by
          // the production capacityService settle listener, not this probe.
          for (const record of executionStore.list()) {
            if (!record.sessionId || record.issueKey !== `${intake.repoKey}#${intake.number}`) continue
            const before = record.seats.at(-1)?.status
            const synced = await syncWithBackfill(record)
            note({ kind: 'sync', trigger: current, sessionId: record.sessionId, seat: synced?.seats?.at(-1)?.status ?? null })
          }
        }
      } catch (error) {
        note({ kind: 'sync-error', trigger, error: compact(error?.stack ?? error, 800) })
      } finally {
        syncing = false
        if (pendingTrigger !== null) scheduleSync('resume-pending')
      }
    })()
  }

  const lineageHas = sessionId => executionStore.list().some(record => (record.sessions ?? []).some(entry => entry.sessionId === sessionId))
  ctx.on('session/event', (session, event) => { if (lineageHas(session.id)) scheduleSync(`${event.type}:${event.seq}`) })
  ctx.on('agent/status', payload => { if (payload?.agent && lineageHas(payload.agent.id)) scheduleSync(`agent/status:${payload.status}`) })
  ctx.on('subagent/end', info => { if (lineageHas(info?.parentSessionId) || lineageHas(info?.id)) scheduleSync('subagent/end') })
  ctx.on('api-session/status', (sessionId, running) => { if (lineageHas(sessionId)) scheduleSync(`api-session/status:${running}`) })

  async function catalogOf() {
    return readModelCatalog(ctx.llm)
  }

  async function ensureMainWorkspace() {
    const existing = ctx.workspaceRegistry.list().find(workspace => sameWorkspacePath(workspace, workspacePath))
    const workspace = existing ?? await ctx.workspaceRegistry.create(workspacePath, 'Hive Model Probe Main')
    space.repo.workspaceId = workspace.id
    space.repo.workspacePath = pathOfWorkspace(workspace) ?? workspacePath
    return workspace
  }

  async function openMainSession(body) {
    const workspace = await ensureMainWorkspace()
    const created = await ctx.sessionController.create({ workspaceId: workspace.id })
    const sessionId = created.sessionId
    if (typeof body?.provider === 'string' && typeof body?.model === 'string') {
      await ctx.sessionController.selectModel({ sessionId, provider: body.provider, model: body.model, ...(typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}) })
    }
    return readMainSession(sessionId)
  }

  async function readMainSession(sessionId) {
    const resolved = await ctx.sessionController.resolveAgent(sessionId)
    if (resolved.error) throw new Error(`main session agent unavailable: ${resolved.error.message ?? resolved.error.code}`)
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(20000))
    return {
      sessionId,
      cwd: resolved.agent.session?.header?.cwd ?? null,
      space: { id: space.id, workspaceId: space.repo.workspaceId, workspacePath: space.repo.workspacePath },
      workspaces: ctx.workspaceRegistry.list().map(workspace => ({ id: workspace.id, path: pathOfWorkspace(workspace), sessionIds: [...workspace.sessionIds] })),
      selection: resolved.agent.model?.current?.() ?? null,
      modelEvents: events.filter(event => event.type === 'model/selection').map(event => ({ seq: event.seq, ...event.data })),
      toolCalls: events.filter(event => event.type === 'tool/call').map(event => ({ seq: event.seq, callId: event.data?.callId ?? null, name: event.data?.name ?? null, arguments: event.data?.arguments ?? null })),
      toolResults: events.filter(event => event.type === 'tool/result').map(event => ({ seq: event.seq, isError: event.data?.message?.isError ?? null, error: event.data?.error ?? null, text: (event.data?.message?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n').slice(0, 600) })),
      turnStarts: events.filter(event => event.type === 'turn/start').length,
      turnEnds: events.filter(event => event.type === 'turn/end').length,
    }
  }

  async function readModels(spaceId = null) {
    const catalog = await catalogOf()
    return { ...pluginModels().describe({ spaceId: null, repoKey: `github.com/${probeOwner()}/${probeRepo()}`, catalog }), catalog }
  }

  async function dispatch(body) {
    const slotId = typeof body.slotId === 'string' && body.slotId !== '' ? body.slotId : config.slotId
    const slot = { slotId, status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${intake.number}` }
    const record = await dispatchIssueExecution({
      space, intake, slot, worktreeStore, executionStore,
      sessionController: ctx.get('sessionController'),
      workspaceRegistry: ctx.get('workspaceRegistry'),
      agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
      deliveryId: typeof body.deliveryId === 'string' ? body.deliveryId : undefined,
      instruction: typeof body.instruction === 'string' ? body.instruction : '',
      openNewSession: body.openNewSession === 'user-requested' ? 'user-requested' : null,
      postCreate: typeof body.postCreate === 'string' ? body.postCreate : undefined,
      modelForRole,
      env: process.env,
    })
    note({ kind: 'dispatch', deliveryId: body.deliveryId ?? null, sessionId: record.sessionId, seat: record.seats.at(-1)?.status })
    return record
  }

  // The settle-driven capacity backfill now lives in the production plugin scope
  // (capacityService installs a session/event listener for sessions it started this
  // run). This probe only applies the native sync so the dispatch checks can read
  // seat state; it no longer triggers the capacity backfill itself.
  async function syncWithBackfill(record) {
    return syncExecution({
      executionStore, executionId: record.id, sessionController: ctx.get('sessionController'),
      agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
    })
  }

  async function recordOrThrow() {
    const record = executionStore.getByIssue(intake.repoKey, intake.number)
    if (!record) throw new Error('execution record not found')
    return record
  }

  // The production plugin owns its own execution store instance. Stall fixtures
  // and reads go through that instance so the Host service and the probe see the
  // same persisted record instead of two stale in-memory copies.
  const productionExecutionStore = () => getHiveService()?.executionStore ?? executionStore
  async function stallRecordOrThrow() {
    const record = productionExecutionStore().getByIssue(intake.repoKey, intake.number)
    if (!record) throw new Error('execution record not found')
    return record
  }

  async function managerNoticeExists(eventId) {
    const agent = await ensureManagerAgent()
    if (!agent || typeof agent.id !== 'string') return { found: false, status: 'manager-unavailable', agent: null }
    const sessionController = ctx.get('sessionController')
    if (!sessionController || typeof sessionController.events !== 'function') return { found: null, status: 'native-events-unavailable', agent: agent.id }
    const page = await sessionController.events({ address: { kind: 'session', sessionId: intake.mainSessionId }, maxMessages: 500 }, AbortSignal.timeout(10000))
    const records = Array.isArray(page?.records) ? page.records : []
    const events = records.map(record => record?.type === 'event' ? record.event : record).filter(Boolean)
    const messages = events.flatMap(event => event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) ? event.data.inserted : [])
    let count = 0
    for (const message of messages) {
      if (message.source?.kind !== 'hive-reminder') continue
      for (const block of message.content ?? []) {
        if (block.type !== 'text' || !block.text?.startsWith('[HIVE-REMINDER] ')) continue
        try {
          const payload = JSON.parse(block.text.slice('[HIVE-REMINDER] '.length))
          if (payload.reminderId === eventId) count += 1
        } catch { /* not a payload */ }
      }
    }
    return { found: count > 0, count, status: count > 0 ? 'delivered' : 'not-found', agent: agent.id }
  }

  // T51: one real user turn on an existing native session. The fixture model
  // only decides the reply; the user message, source.kind and receipts are native.
  async function nativeTurn(body) {
    const sessionController = ctx.get('sessionController')
    const record = executionStore.getByIssue(intake.repoKey, intake.number)
    const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : record?.sessionId
    if (!sessionId) throw new Error('no native session available')
    const before = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20000))
    const afterSeq = before.reduce((max, event) => Math.max(max, event.seq ?? 0), 0)
    const requestId = 'native-stall-' + randomUUID()
    await sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(120000))
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      const events = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20000))
      const fresh = events.filter(event => (event.seq ?? 0) > afterSeq)
      if (fresh.some(event => event.type === 'turn/end')) {
        const userMessages = fresh.filter(event => event.type === 'user/message').map(event => ({ seq: event.seq, source: event.data?.source?.kind ?? null, role: event.data?.role ?? null, text: textOfMessage(event.data?.message ?? event.data) }))
        const results = fresh.filter(event => event.type === 'tool/result').map(event => ({ seq: event.seq, tool: event.data?.name ?? event.data?.toolName ?? null, text: textOfMessage(event.data?.message) }))
        const calls = fresh.filter(event => event.type === 'tool/call').map(event => ({ seq: event.seq, name: event.data?.name ?? event.data?.toolName ?? null }))
        note({ kind: 'native-turn', requestId, sessionId, userMessages: userMessages.length })
        return { ok: true, sessionId, requestId, afterSeq, userMessages, toolCalls: calls, toolResults: results, events: fresh.map(event => ({ seq: event.seq, type: event.type })) }
      }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    throw new Error('native turn did not finish: ' + String(body.text ?? ''))
  }

  // Clearly-labelled fixture rounds appended to the real execution record; the
  // stall decision, correction delivery and stop gate are production code.
  async function stallPrepare(body = {}) {
    await ensureManagerBinding()
    const record = await stallRecordOrThrow()
    const rounds = Number.isSafeInteger(body.rounds) && body.rounds > 0 ? body.rounds : 2
    const appended = []
    productionExecutionStore().update(record.id, next => {
      const start = next.deliveries.length
      for (let index = 0; index < rounds; index += 1) {
        const n = start + index + 1
        const id = 'stall-fixture-' + n
        next.deliveries.push({ id, sessionId: next.sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: n, turn: n, endSeq: n, endKind: 'error', status: 'observed', error: null, fixture: 'T51 clearly-labelled unproductive repeat' })
        appended.push(id)
      }
      next.seats.at(-1).deliveryId = next.deliveries.at(-1).id
    })
    note({ kind: 'stall-prepare', appended, mainSessionId: intake.mainSessionId, workspaceId: boundWorkspace?.id ?? null })
    return { ok: true, appended, record: productionExecutionStore().getByIssue(intake.repoKey, intake.number), mainSessionId: intake.mainSessionId, workspaceId: boundWorkspace?.id ?? null }
  }

  async function stallSupervise() {
    const service = getHiveService()
    if (!service?.supervision) throw new Error('production supervision is not wired in this Host')
    const record = await stallRecordOrThrow()
    let events = []
    if (record.sessionId) { try { events = await readSessionEvents(ctx.get('sessionController'), record.sessionId, AbortSignal.timeout(20000)) } catch { events = [] } }
    const summary = await service.supervision.scan('manual', { tasks: [{ record, intake, events }] })
    return { summary, entries: service.supervision.entries(), record: productionExecutionStore().getByIssue(intake.repoKey, intake.number) }
  }

  async function stallConfirm(body = {}) {
    const service = getHiveService()
    if (!service?.supervision) throw new Error('production supervision is not wired in this Host')
    const record = await stallRecordOrThrow()
    try {
      const entry = await service.supervision.confirmStall({ issueKey, verdict: body.verdict === 'rejected' ? 'rejected' : 'confirmed', by: body.by, evidence: Array.isArray(body.evidence) ? body.evidence : ['T51 host fixture'], userInstruction: body.userInstruction, executorSessionId: record.sessionId })
      note({ kind: 'stall-confirm', ok: true, by: body.by })
      return { ok: true, entry }
    } catch (error) {
      note({ kind: 'stall-confirm', ok: false, by: body.by, error: String(error?.message ?? error) })
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  // Module-level isolation fixture: a review record plus a fake-completion record.
  async function stallAssess(body = {}) {
    const record = await stallRecordOrThrow()
    const rounds = Number.isSafeInteger(body.rounds) && body.rounds > 0 ? body.rounds : 4
    const clone = { ...record, deliveries: Array.from({ length: rounds }, (_, index) => ({ id: 'assess-' + (index + 1), status: 'observed', endKind: 'error' })) }
    const review = body.review ?? null
    const assessment = assessStall({ record: clone, entry: supervisorStore.get(issueKey), events: [], review, now: Date.now() })
    const anomalies = semanticFindings({ record: { ...clone, status: 'running', seats: [{ id: 's', status: 'held', slotId: 'x' }], deliveries: [{ id: 'd', status: 'observed', endKind: 'completed', endSeq: null }] }, events: [{ seq: 1, type: 'turn/start' }] }).map(finding => finding.kind)
    return { ok: true, assessment, anomalies }
  }

  async function stallStatus() {
    const record = await stallRecordOrThrow()
    const service = getHiveService()
    const rows = (await ctx.get('sessionController').list({}, AbortSignal.timeout(5000))).items
    return {
      ok: true,
      entries: service?.supervision?.entries?.() ?? supervisorStore.list(),
      record,
      mainSessionId: intake.mainSessionId,
      rows: rows.filter(row => row.sessionId === record.sessionId || row.sessionId === intake.mainSessionId).map(row => ({ sessionId: row.sessionId, running: row.running, agentAvailable: row.agentAvailable })),
    }
  }

  async function capacityStatus() {
    const records = capacityIntakes.map(item => executionStore.getByIssue(item.repoKey, item.number)).filter(Boolean)
    const sessionIds = new Set(records.flatMap(record => (record.sessions ?? []).map(entry => entry.sessionId)))
    const rows = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000))
    return {
      ok: true,
      capacity: backfill.capacity,
      snapshot: backfill.snapshot(),
      records: records.map(record => ({
        issueKey: record.issueKey, number: record.number, spaceId: record.spaceId, sessionId: record.sessionId,
        seats: record.seats.map(seat => ({ slotId: seat.slotId, status: seat.status, deliveryId: seat.deliveryId, releaseReason: seat.releaseReason, releaseCount: seat.releaseCount })),
        deliveries: record.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind })),
      })),
      rows: rows.items.filter(row => sessionIds.has(row.sessionId)).map(row => ({ sessionId: row.sessionId, cwd: row.cwd ?? null, running: row.running, agentAvailable: row.agentAvailable, blank: row.blank })),
      log: [...log],
    }
  }

  // T52a native path: register/bind a real workspace, open a real native session
  // there and let the ACTUAL hive_space_work_report tool run in its user turn.
  // The model fixture decides only to call the tool; authorization and report
  // computation are the production code.
  async function nativeReportTurn(body) {
    const registry = ctx.get('workspaceRegistry')
    const targetPath = typeof body.workspacePath === 'string' && body.workspacePath !== '' ? fs.realpathSync(body.workspacePath) : workspacePath
    let workspace = registry.list().find(item => workspaceDirectory(registry, item) === targetPath)
    if (!workspace) workspace = await registry.create(targetPath, 'Hive report probe workspace')
    const spaces = liveSpaceStore()
    if (targetPath === workspacePath) {
      const targetSpace = spaces.getSpace(body.spaceId)
      if (!targetSpace) throw new Error('空间不存在：' + body.spaceId)
      const alreadyBound = spaces.listSpaces().some(item => item.repo?.workspaceId === workspace.id
        || item.coordinationRepo?.workspaceId === workspace.id
        || (item.businessRepos ?? []).some(repo => repo.workspaceId === workspace.id))
      if (!targetSpace.repo && !alreadyBound) {
        spaces.bindWorkspace({
          spaceId: targetSpace.id,
          workspace: bindingWorkspace(registry, workspace),
          repoFacts: {
            repoName: repo,
            gitRoot: workspacePath,
            remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
            account: { status: 'unverified', host: 'github.com', login: null, reason: 'isolated probe' },
            devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
          },
        })
      }
    }
    const sessionController = ctx.get('sessionController')
    const created = await sessionController.create({ workspaceId: workspace.id })
    const sessionId = created.sessionId
    if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
    const args = { spaceId: body.spaceId, ...(body.from ? { from: body.from } : {}), ...(body.to ? { to: body.to } : {}), ...(body.regenerate === true ? { regenerate: true } : {}) }
    await sessionController.prompt({
      requestId: 'report-tool-' + randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'REPORT-TOOL ' + JSON.stringify(args) + '：调用 hive_space_work_report 生成报告。' }],
    }, AbortSignal.timeout(120000))
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      const events = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20000))
      const results = events.filter(event => event.type === 'tool/result')
        .map(event => ({ seq: event.seq, text: textOfMessage(event.data?.message) }))
        .filter(item => /工作报告|模型总结|不属于空间|拒绝读取|空间不存在|请明确/.test(item.text))
      const ended = events.some(event => event.type === 'turn/end')
      if (results.length > 0 && ended) return { sessionId, workspaceId: workspace.id, workspacePath: targetPath, results, turnEnded: true }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error('native report tool turn did not finish')
  }

  async function status() {
    const record = executionStore.getByIssue(intake.repoKey, intake.number) ?? null
    const rows = await ctx.get('sessionController').list({}, AbortSignal.timeout(5000))
    return {
      ok: true, pid: process.pid, dshHome: process.env.DSH_HOME ?? null, nodeVersion: process.versions.node,
      workspacePath, issueKey: `${intake.repoKey}#${intake.number}`,
      record,
      rows: rows.items.map(item => ({ sessionId: item.sessionId, cwd: item.cwd ?? null, running: item.running, agentAvailable: item.agentAvailable, blank: item.blank, parentSessionId: item.parentSessionId ?? null })),
      liveAgents: (ctx.get('agents')?.list() ?? []).map(agent => ({ id: agent.id, status: agent.status })),
      workspaces: ctx.get('workspaceRegistry').list().map(workspace => ({ id: workspace.id, title: workspace.title, path: pathOfWorkspace(workspace), sessionIds: [...workspace.sessionIds] })),
      worktrees: worktreeStore.list(),
      lifecycle: lifecycle.snapshot(),
      sessionState: record?.sessionId ? await ctx.get('sessionController').state({ sessionId: record.sessionId }, AbortSignal.timeout(5000)).catch(error => ({ error: String(error?.message ?? error) })) : null,
      exchange: exchangeService ? exchangeService.getStatus(exchangeSpace.id) : null,
      exchangeSetup,
      intakes: intakeStore ? intakeStore.listTakeovers() : [],
      log: [...log],
    }
  }

  // ---- T54a native offline fixture and real native turns ----
  const repoKey = `github.com/${owner}/${repo}`
  function nativeWorkspaceFor(worktreePath) {
    const registry = ctx.get('workspaceRegistry')
    const real = fs.realpathSync(worktreePath)
    return registry.list().find(item => { try { return fs.realpathSync(pathOfWorkspace(item)) === real } catch { return false } }) ?? null
  }

  // Phase A: persist a faithful fixture into the shared stateDir so the production
  // plugin (loaded on the next Host boot) reads the same real records: a real bound
  // native workspace, a saved main issue with a real dependency in its plan, and a
  // durable offline episode via the probe's own offline store (used by capacity).
  async function nativeOfflinePrepare() {
    const record = executionStore.getByIssue(repoKey, issueNumber)
    if (!record) throw new Error('execution record missing')
    const executionWorkspace = nativeWorkspaceFor(record.worktreePath)
    if (!executionWorkspace) throw new Error('native execution workspace not found: ' + record.worktreePath)
    // The bound repository workspace is the MAIN checkout (not the issue worktree):
    // production prepareIssueWorktree derives .worktree/issue-<N> from it, and the
    // progress tool authorizes callers by workspace membership + cwd.
    const registry = ctx.get('workspaceRegistry')
    let mainWorkspace = registry.list().find(item => { try { return fs.realpathSync(pathOfWorkspace(item)) === workspacePath } catch { return false } }) ?? null
    if (!mainWorkspace) mainWorkspace = await registry.create(workspacePath, 'Hive offline main workspace')
    const sessionController = ctx.get('sessionController')
    let mainSessionId = null
    if (!mainWorkspace.sessionIds.includes(record.sessionId)) {
      const created = await sessionController.create({ workspaceId: mainWorkspace.id })
      mainSessionId = created.sessionId
      if (!mainWorkspace.sessionIds.includes(mainSessionId)) await mainWorkspace.attachSession(mainSessionId)
    }
    const realWorktree = fs.realpathSync(record.worktreePath)
    const now = new Date().toISOString()
    const seededSpace = {
      version: 1,
      spaces: [{
        id: config.spaceId, name: 'Hive Offline Native Space', multiRepoMode: false, createdAt: now, updatedAt: now,
        repo: {
          workspaceId: mainWorkspace.id, workspaceTitle: mainWorkspace.title ?? 'Hive offline main workspace', workspacePath,
          repoName: repo, displayName: repo,
          remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
          account: { status: 'verified', login: 'probe', host: 'github.com' },
          devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
          owner: { id: 'owner-offline-native', role: 'repo-owner', displayName: 'Offline Native Owner', createdAt: now, sessionId: null },
          boundAt: now,
        },
      }],
    }
    fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify(seededSpace, null, 2) + '\n', { mode: 0o600 })
    const depNumber = Number.isSafeInteger(config.offlineDependencyNumber) ? config.offlineDependencyNumber : 1
    const acceptanceBody = typeof config.offlineAcceptanceBody === 'string' ? config.offlineAcceptanceBody : '## 验收\n- [x] one\n- [ ] two\n'
    const rootKey = `${repoKey}#${issueNumber}`
    const depKey = `${repoKey}#${depNumber}`
    const rootRef = { host: 'github.com', owner, repo, number: issueNumber, repoKey, key: rootKey, url: `https://github.com/${owner}/${repo}/issues/${issueNumber}` }
    const rootIssue = { number: issueNumber, title: issueTitle, url: rootRef.url, state: 'OPEN', labels: [], bodyExcerpt: acceptanceBody, bodyTruncated: false, updatedAt: now }
    const rootItem = {
      key: rootKey, repoKey, host: 'github.com', owner, repo, number: issueNumber, url: rootRef.url, title: issueTitle,
      role: 'root', included: true, dependencies: [depKey], dependenciesMissing: [], artifactRequirements: [],
      readiness: { checks: { workspaceBound: true, devBranchReady: true }, blockers: [], readyToStart: true },
      missing: [], executableScope: 'ready',
      queue: { ready: true, manualPriority: 0, unlockCount: 0, resume: false, readyAt: now },
      dependencyBlockers: [], dependencyDetails: [],
    }
    const plan = { version: 1, items: [rootItem], scope: { mode: 'all', selected: [], excluded: [] }, truncated: false }
    const intakePath = path.join(stateDir, 'intakes.json')
    fs.rmSync(intakePath, { force: true })
    const intakes = openIntakeStore(intakePath)
    intakes.takeOverPlan({
      space: { id: config.spaceId, name: 'Hive Offline Native Space', multiRepoMode: false },
      rootRef, rootIssue, plan, included: [{ item: rootItem, ref: rootRef, issue: rootIssue }],
      sessionId: 'session-native-main', model: null, startRequested: true, claimMainSession: true,
    })
    const savedIntake = intakes.getTakeover(rootRef)
    let worktree = null
    try { worktree = await readWorktreeFacts({ worktreePath: record.worktreePath }) } catch { worktree = null }
    const started = beginOfflineWork({ store: offlineStore, intake: savedIntake, execution: record, worktree, receipts: receiptsFromExecution(record), reason: 'host-native-probe' })
    note({ kind: 'native-offline-prepare', workspaceId: mainWorkspace.id, sessionId: mainSessionId ?? record.sessionId, started: started.started, state: started.state })
    return { ok: true, workspaceId: mainWorkspace.id, sessionId: mainSessionId ?? record.sessionId, worktreePath: realWorktree, executionSessionId: record.sessionId, intakeKey: rootKey, intake: savedIntake, episode: started.episode ?? null, started: started.started, state: started.state, missing: started.missing ?? [] }
  }

  // A real user turn on an existing native session. The fixture model chooses to
  // call the registered production tool; parsing, authorization and rendering are
  // the plugin's own code.
  async function nativeTurn(body) {
    const sessionController = ctx.get('sessionController')
    const record = executionStore.getByIssue(repoKey, issueNumber)
    const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : record?.sessionId
    if (!sessionId) throw new Error('no native session available')
    const before = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20000))
    const afterSeq = before.reduce((max, event) => Math.max(max, event.seq ?? 0), 0)
    const requestId = 'native-offline-' + randomUUID()
    await sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(120000))
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      const events = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20000))
      const fresh = events.filter(event => (event.seq ?? 0) > afterSeq)
      if (fresh.some(event => event.type === 'turn/end')) {
        const results = fresh.filter(event => event.type === 'tool/result').map(event => ({
          seq: event.seq, tool: event.data?.name ?? event.data?.toolName ?? null, text: textOfMessage(event.data?.message),
        }))
        const calls = fresh.filter(event => event.type === 'tool/call').map(event => ({ seq: event.seq, name: event.data?.name ?? event.data?.toolName ?? null }))
        const messages = fresh.filter(event => event.type === 'user/message').map(event => ({ seq: event.seq, source: event.data?.source?.kind ?? null, role: event.data?.role ?? null, text: textOfMessage(event.data?.message ?? event.data) }))
        note({ kind: 'native-turn', requestId, sessionId, results: results.length })
        return { ok: true, sessionId, requestId, afterSeq, toolCalls: calls, toolResults: results, userMessages: messages, events: fresh.map(event => ({ seq: event.seq, type: event.type })) }
      }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    throw new Error('native turn did not finish: ' + String(body.text ?? ''))
  }

  // Models the user accepting the edited requirement: re-saves the episode's
  // requirement snapshot to the current issue text. The next automatic tick must
  // still reconcile read-only before it may dispatch a new round.
  async function userConfirmsRequirement() {
    const record = executionStore.getByIssue(repoKey, issueNumber)
    const episode = offlineStore.getByIssue(repoKey, issueNumber)
    if (!episode) throw new Error('episode missing')
    const raw = JSON.parse(fs.readFileSync(process.env.GH_PROBE_ISSUE_JSON, 'utf8'))
    const digest = requirementDigest({ title: raw.title, body: raw.body ?? '' })
    const updated = offlineStore.update(episode.id, next => { next.requirement = { digest, title: raw.title, updatedAt: raw.updatedAt ?? null } })
    note({ kind: 'user-confirms-requirement', digest })
    return { ok: true, episode: updated, executionId: record?.id ?? null }
  }

  // T52b periodic report surface: the production service instance is driven with
  // an injected clock, and configuration changes go through a REAL native user
  // turn calling the actual hive_configure_periodic_report tool (authorization
  // and persistence are production code).
  async function prepareManager(body) {
    const registry = ctx.get('workspaceRegistry')
    const targetPath = typeof body.workspacePath === 'string' && body.workspacePath !== '' ? fs.realpathSync(body.workspacePath) : workspacePath
    let workspace = registry.list().find(item => workspaceDirectory(registry, item) === targetPath)
    if (!workspace) workspace = await registry.create(targetPath, 'Hive periodic probe workspace')
    const sessionController = ctx.get('sessionController')
    const created = await sessionController.create({ workspaceId: workspace.id })
    if (!workspace.sessionIds.includes(created.sessionId)) await workspace.attachSession(created.sessionId)
    const spaces = liveSpaceStore()
    const targetSpace = spaces.getSpace(config.spaceId)
    if (!targetSpace) throw new Error('空间不存在：' + config.spaceId)
    const alreadyBound = spaces.listSpaces().some(item => item.repo?.workspaceId === workspace.id
      || item.coordinationRepo?.workspaceId === workspace.id
      || (item.businessRepos ?? []).some(repo => repo.workspaceId === workspace.id))
    if (!targetSpace.repo && !alreadyBound) {
      spaces.bindWorkspace({
        spaceId: targetSpace.id,
        workspace: bindingWorkspace(registry, workspace),
        repoFacts: {
          repoName: repo,
          gitRoot: targetPath,
          remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
          account: { status: 'unverified', host: 'github.com', login: null, reason: 'isolated probe' },
          devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
        },
      })
    }
    return { spaceId: targetSpace.id, workspaceId: workspace.id, workspacePath: targetPath, sessionId: created.sessionId, mainSessionId: created.sessionId }
  }

  async function ensureAgent(body) {
    const sessionController = ctx.get('sessionController')
    let found = await sessionController.resolveAgent(body.sessionId)
    if (found !== null && typeof found === 'object' && 'error' in found) throw found.error
    if ((found?.agent == null || typeof found?.agent?.inject !== 'function') && body.wake === true) {
      await sessionController.prompt({
        requestId: 'periodic-wake-' + randomUUID(),
        sessionId: body.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'PERIODIC-WAKE：这是一次存活探测，请直接结束回合。' }],
      }, AbortSignal.timeout(120000))
      const deadline = Date.now() + 120000
      while (Date.now() < deadline) {
        const events = await readSessionEvents(sessionController, body.sessionId, AbortSignal.timeout(20000))
        if (events.some(event => event.type === 'turn/end')) break
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      found = await sessionController.resolveAgent(body.sessionId)
      if (found !== null && typeof found === 'object' && 'error' in found) throw found.error
    }
    return { sessionId: body.sessionId, ok: found?.agent != null, status: found?.agent?.status ?? null }
  }

  // T52b hardening native paths: the user message is a REAL natural-language
  // directive; the model fixture may only decide to call the tool (optionally
  // with fabricated args, which the production guard must reject). The marker
  // sentence carrying the JSON args is not part of the user's directive.
  async function nativePeriodicToolTurn(body) {
    const tool = body.tool === 'hive_periodic_report_status' ? 'hive_periodic_report_status' : 'hive_configure_periodic_report'
    const marker = tool === 'hive_periodic_report_status' ? 'PERIODIC-STATUS-ARGS' : 'PERIODIC-CONFIGURE-ARGS'
    const args = (body.args && typeof body.args === 'object') ? body.args : {}
    const instruction = typeof body.instruction === 'string' && body.instruction.trim() !== '' ? body.instruction.trim() : '请处理。'
    const registry = ctx.get('workspaceRegistry')
    const targetPath = typeof body.workspacePath === 'string' && body.workspacePath !== '' ? fs.realpathSync(body.workspacePath) : workspacePath
    let workspace = registry.list().find(item => workspaceDirectory(registry, item) === targetPath)
    if (!workspace) workspace = await registry.create(targetPath, 'Hive periodic probe workspace')
    const sessionController = ctx.get('sessionController')
    const created = await sessionController.create({ workspaceId: workspace.id })
    const sessionId = created.sessionId
    if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
    await sessionController.prompt({
      requestId: 'periodic-tool-' + randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: instruction + '\n' + marker + ' ' + JSON.stringify(args) + '：模型决定调用 ' + tool + '。' }],
    }, AbortSignal.timeout(120000))
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      const events = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(20000))
      const results = events.filter(event => event.type === 'tool/result')
        .map(event => ({ seq: event.seq, text: textOfMessage(event.data?.message) }))
        .filter(item => /周期工作报告|已启用|已关闭|不属于空间|尚未配置|主会话|未形成明确|不一致|拒绝执行|没有直接|不授权|否定|从未配置|台账/.test(item.text))
      const ended = events.some(event => event.type === 'turn/end')
      if (results.length > 0 && ended) return { sessionId, workspaceId: workspace.id, workspacePath: targetPath, tool, results, turnEnded: true }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error('native periodic tool turn did not finish')
  }
  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') { sendJson(res, 200, await status()); return }
      if (req.method === 'GET' && url.pathname === '/record') { sendJson(res, 200, await recordOrThrow()); return }
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        sendJson(res, 200, await readSessionEvents(ctx.get('sessionController'), sessionId, AbortSignal.timeout(20000)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/prompt') {
        const body = await readJsonBody(req)
        const result = await ctx.sessionController.prompt({ requestId: `probe-${randomUUID()}`, sessionId: body.sessionId, mode: 'queue', content: [{ type: 'text', text: String(body.text ?? '') }] }, AbortSignal.timeout(30000))
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/fail-next-model') { failNextModel = true; sendJson(res, 200, { failNextModel }); return }
      if (req.method === 'GET' && url.pathname === '/models') { sendJson(res, 200, await readModels(url.searchParams.get('spaceId') || null)); return }
      if (req.method === 'POST' && url.pathname === '/main-session') { sendJson(res, 200, await openMainSession(await readJsonBody(req))); return }
      if (req.method === 'GET' && url.pathname === '/main-session') { sendJson(res, 200, await readMainSession(url.searchParams.get('sessionId') ?? '')); return }
      if (req.method === 'POST' && url.pathname === '/dispatch') { sendJson(res, 200, await dispatch(await readJsonBody(req))); return }
      if (req.method === 'POST' && url.pathname === '/offline/begin') {
        const body = await readJsonBody(req)
        const target = capacityIntakes.find(item => item.number === body.number) ?? intake
        const record = executionStore.getByIssue(target.repoKey, target.number)
        const { execFile } = await import('node:child_process')
        const { promisify } = await import('node:util')
        const execFileAsync = promisify(execFile)
        let worktree = null
        if (record?.worktreePath) {
          try {
            const head = (await execFileAsync('git', ['-C', record.worktreePath, 'rev-parse', 'HEAD'])).stdout.trim()
            worktree = { available: true, path: record.worktreePath, branch: record.branch, head, uncommitted: [] }
          } catch { worktree = { available: false } }
        }
        const result = beginOfflineWork({ store: offlineStore, intake: target, execution: record, worktree, receipts: [], reason: 'host-probe' })
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/offline/reconnect') { sendJson(res, 200, await capacityService.offline.reconnect(intake.repoKey, intake.number)); return }
      if (req.method === 'POST' && url.pathname === '/native-offline/prepare') { sendJson(res, 200, await nativeOfflinePrepare()); return }
      if (req.method === 'POST' && url.pathname === '/native-offline/turn') { sendJson(res, 200, await nativeTurn(await readJsonBody(req))); return }
      if (req.method === 'POST' && url.pathname === '/offline/user-confirms-requirement') { sendJson(res, 200, await userConfirmsRequirement()); return }
      if (req.method === 'GET' && url.pathname === '/offline/status') { sendJson(res, 200, openOfflineStore(path.join(stateDir, 'offline.json')).getByIssue(intake.repoKey, intake.number) ?? null); return }
      if (req.method === 'POST' && url.pathname === '/offline/set-flag') {
        const body = await readJsonBody(req)
        if (body.on === true) fs.writeFileSync(process.env.GH_PROBE_OFFLINE_FLAG, '1')
        else fs.rmSync(process.env.GH_PROBE_OFFLINE_FLAG, { force: true })
        sendJson(res, 200, { ok: true, on: body.on === true })
        return
      }
      if (req.method === 'POST' && url.pathname === '/offline/set-issue') {
        const body = await readJsonBody(req)
        fs.writeFileSync(process.env.GH_PROBE_ISSUE_JSON, JSON.stringify(body.issue))
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && url.pathname === '/native/turn') { sendJson(res, 200, await nativeTurn(await readJsonBody(req))); return }
      if (req.method === 'POST' && url.pathname === '/stall/prepare') { sendJson(res, 200, await stallPrepare(await readJsonBody(req))); return }
      if (req.method === 'POST' && url.pathname === '/stall/supervise') { sendJson(res, 200, await stallSupervise()); return }
      if (req.method === 'POST' && url.pathname === '/stall/confirm') { sendJson(res, 200, await stallConfirm(await readJsonBody(req))); return }
      if (req.method === 'POST' && url.pathname === '/stall/assess') { sendJson(res, 200, await stallAssess(await readJsonBody(req))); return }
      if (req.method === 'GET' && url.pathname === '/stall/status') { sendJson(res, 200, await stallStatus()); return }
      if (req.method === 'GET' && url.pathname === '/capacity/status') { sendJson(res, 200, await capacityStatus()); return }
      if (req.method === 'POST' && url.pathname === '/capacity/backfill') { sendJson(res, 200, await capacityService.tick()); return }
      if (req.method === 'POST' && url.pathname === '/capacity/backfill-concurrent') {
        const body = await readJsonBody(req)
        const count = Number.isSafeInteger(body.count) && body.count > 0 ? body.count : 3
        const runs = []
        for (let index = 0; index < count; index += 1) {
          const { pending, ...summary } = capacityService.start()
          for (const promise of pending) promise.then(result => note({ kind: 'concurrent-dispatch', result })).catch(error => note({ kind: 'concurrent-error', error: compact(error?.stack ?? error, 800) }))
          runs.push(summary)
        }
        sendJson(res, 200, { runs })
        return
      }
      if (req.method === 'POST' && url.pathname === '/exchange/setup') { sendJson(res, 200, await setupExchange()); return }
      if (req.method === 'POST' && url.pathname === '/exchange') {
        const setup = exchangeEnabled ? await setupExchange() : null
        if (!setup || !exchangeService) throw new Error('exchange probe is not enabled')
        const body = await readJsonBody(req)
        sendJson(res, 200, await exchangeService.submitExchange({ ...body, spaceId: setup.spaceId }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/exchange/status') {
        sendJson(res, 200, exchangeService ? exchangeService.getStatus(exchangeSpace.id) : { notSetUp: true })
        return
      }
      if (req.method === 'POST' && url.pathname === '/compact') {
        const body = await readJsonBody(req)
        const agent = ctx.get('agents')?.get(body.sessionId)
        if (!agent) throw new Error(`live agent not found for ${body.sessionId}`)
        const compaction = ctx.get('compaction')
        if (!compaction || typeof compaction.compactNow !== 'function') throw new Error('compaction service unavailable at root')
        const result = await compaction.compactNow(agent, AbortSignal.timeout(120000))
        note({ kind: 'compact', sessionId: body.sessionId, result: result === null ? null : { startSeq: result.startSeq, summarySeq: result.summarySeq, endSeq: result.endSeq } })
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'GET' && url.pathname === '/supervisor') {
        sendJson(res, 200, {
          config: { enabled: supervisorConfig.enabled, timeoutMs: supervisorConfig.timeoutMs },
          selection: supervisorSelection(),
          agentDefaultSelection: agentDefaultSelection(),
          issues: supervisorStore.list(),
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/supervisor/enable') {
        const body = await readJsonBody(req)
        if (typeof body.enabled !== 'boolean') throw new Error('enabled must be a boolean')
        sendJson(res, 200, supervisorStore.setEnabled(issueKey, body.enabled))
        return
      }
      if (req.method === 'POST' && url.pathname === '/supervisor/global') {
        const body = await readJsonBody(req)
        if (typeof body.enabled !== 'boolean') throw new Error('enabled must be a boolean')
        supervisorConfig.enabled = body.enabled
        sendJson(res, 200, { enabled: supervisorConfig.enabled })
        return
      }
      if (req.method === 'GET' && url.pathname === '/report/stats') {
        const stats = buildSpaceReport({
          spaces: liveSpaceStore().listSpaces(), intakes: liveIntakeStore().listTakeovers(), executions: liveExecutionStore().list(),
          spaceId: url.searchParams.get('spaceId') || config.spaceId,
          from: url.searchParams.get('from') || null,
          to: url.searchParams.get('to') || null,
        })
        sendJson(res, 200, { stats })
        return
      }
      if (req.method === 'POST' && url.pathname === '/report/native-turn') {
        sendJson(res, 200, await nativeReportTurn(await readJsonBody(req)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/report/summary') {
        const body = await readJsonBody(req)
        const stats = buildSpaceReport({
          spaces: liveSpaceStore().listSpaces(), intakes: liveIntakeStore().listTakeovers(), executions: liveExecutionStore().list(),
          spaceId: typeof body.spaceId === 'string' && body.spaceId !== '' ? body.spaceId : config.spaceId,
          from: body.from ?? null,
          to: body.to ?? null,
        })
        const summary = await summarizeReport({
          stats, llm: ctx.get('llm') ?? null, selection: supervisorSelection(), timeoutMs: supervisorConfig.timeoutMs,
        })
        note({ kind: 'report-summary', status: summary.status, error: summary.error?.code ?? null, model: summary.model })
        sendJson(res, 200, { stats, summary })
        return
      }
      if (req.method === 'POST' && url.pathname === '/supervise') {
        const record = await recordOrThrow()
        let events = []
        if (record.sessionId) {
          try { events = await readSessionEvents(ctx.sessionController, record.sessionId, AbortSignal.timeout(20000)) } catch { events = [] }
        }
        const worktree = worktreeStore.getByIssue(intake.repoKey, intake.number)
        const tests = worktree?.initialization ? [{ name: 'worktree-initialization', outcome: worktree.initialization.status }] : []
        const result = await superviseIssue({
          record, intake, config: supervisorConfig, store: supervisorStore,
          llm: ctx.get('llm') ?? null, supervisionSelection: supervisorSelection(), events, tests,
          gate: lifecycle,
        })
        note({ kind: 'supervise', status: result.status, error: result.error?.code ?? null, changes: result.changes.length })
        sendJson(res, 200, result)
        return
      }
      // T50a five-minute fallback: select only due, enabled managed tasks with
      // new evidence; with no new information nothing is sent to the model.
      if (req.method === 'POST' && url.pathname === '/supervise/fallback') {
        const body = await readJsonBody(req)
        const record = await recordOrThrow()
        let events = []
        if (record.sessionId) {
          try { events = await readSessionEvents(ctx.sessionController, record.sessionId, AbortSignal.timeout(20000)) } catch { events = [] }
        }
        const entry = supervisorStore.get(issueKey) ?? supervisorStore.ensure(issueKey, { enabled: true })
        const now = Number.isSafeInteger(body.now) ? body.now : Date.now()
        const intervalMs = Number.isSafeInteger(body.intervalMs) && body.intervalMs >= 0 ? body.intervalMs : FALLBACK_INTERVAL_MS
        const selection = fallbackTargets({ tasks: [{ record, entry, events }], now, intervalMs })
        const results = []
        for (const target of selection.targets) {
          const worktree = worktreeStore.getByIssue(intake.repoKey, intake.number)
          const tests = worktree?.initialization ? [{ name: 'worktree-initialization', outcome: worktree.initialization.status }] : []
          results.push(await superviseIssue({
            record, intake, config: supervisorConfig, store: supervisorStore,
            llm: ctx.get('llm') ?? null, supervisionSelection: supervisorSelection(), events, tests,
          }))
        }
        note({ kind: 'supervise-fallback', due: selection.due, skipped: selection.skipped.map(item => item.reason), reasons: selection.targets.flatMap(item => item.reasons) })
        sendJson(res, 200, { selection, results })
        return
      }
      if (req.method === 'GET' && url.pathname === '/plugins') {
        const manager = ctx.get('pluginManager')
        const rows = await manager.listPlugins()
        sendJson(res, 200, {
          total: rows.length,
          rows: rows.filter(row => String(row.entryId ?? '').includes('ghost-hive') || String(row.moduleName ?? '').includes('ghost-hive')).map(row => ({ entryId: row.entryId, enabled: row.enabled, patchId: row.patchId, moduleName: row.moduleName, readOnlyReason: row.readOnlyReason ?? null })),
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/lifecycle') {
        sendJson(res, 200, { lifecycle: lifecycle.snapshot(), canAct: lifecycle.canAct() })
        return
      }
      if (req.method === 'POST' && url.pathname === '/lifecycle/begin-disable') {
        const body = await readJsonBody(req)
        const baseline = (record, worktreePath) => ({ ...remoteTrackingOf(worktreePath), branch: typeof body.branch === 'string' ? body.branch : 'dev', url: typeof body.remoteUrl === 'string' ? body.remoteUrl : null })
        const inFlight = describeInFlight({ executionStore, intakeStore: { listTakeovers: () => capacityIntakes }, headCommit: headCommitOf, remoteBaseline: baseline })
        const settings = settingsDigest({ store: spaceStore, intakeStore: { listTakeovers: () => capacityIntakes }, executionStore })
        const before = lifecycle.snapshot()
        const after = lifecycle.beginDisable({ reason: 'probe-disable', inFlight, settings })
        note({ kind: 'lifecycle-disable', inFlight: inFlight.length, from: before.phase, to: after.phase })
        sendJson(res, 200, { lifecycle: after, inFlight })
        return
      }
      if (req.method === 'POST' && url.pathname === '/lifecycle/bundle') {
        const body = await readJsonBody(req)
        if (typeof body.enabled !== 'boolean') throw new Error('enabled must be a boolean')
        const manager = ctx.get('pluginManager')
        if (!manager || typeof manager.setBundleEnabled !== 'function') throw new Error('native plugin manager unavailable')
        const result = await manager.setBundleEnabled('@local/dsh-ghost-hive', body.enabled)
        note({ kind: 'lifecycle-bundle', enabled: body.enabled, result })
        sendJson(res, 200, { enabled: body.enabled, result, lifecycle: lifecycle.snapshot() })
        return
      }
      if (req.method === 'POST' && url.pathname === '/say') {
        const body = await readJsonBody(req)
        const record = await recordOrThrow()
        const text = typeof body.text === 'string' ? body.text : ''
        if (text === '') throw new Error('text required')
        const requestId = 'probe-say-' + randomUUID()
        const result = await ctx.get('sessionController').prompt({ requestId, sessionId: record.sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(15000))
        note({ kind: 'say', requestId, sessionId: record.sessionId, text: text.slice(0, 120) })
        sendJson(res, 200, { requestId, sessionId: record.sessionId, result })
        return
      }
      if (req.method === 'POST' && url.pathname === '/lifecycle/reconcile') {
        const body = await readJsonBody(req)
        const current = lifecycle.snapshot()
        if (current.phase === 'active') throw new Error('no disabled window to reconcile')
        const controller = ctx.get('sessionController')
        const nativeState = async sessionId => {
          const state = await controller.state({ sessionId }, AbortSignal.timeout(5000))
          const listed = await controller.list({}, AbortSignal.timeout(5000))
          return { running: state?.running === true, pendingInput: state?.pendingInput ?? [], listed: (listed?.items ?? []).some(item => item.sessionId === sessionId) }
        }
        const after = settingsDigest({ store: spaceStore, intakeStore: { listTakeovers: () => capacityIntakes }, executionStore })
        const report = await reconcileDisableWindow({
          window: current.window, executionStore, intakeStore: { listTakeovers: () => capacityIntakes }, nativeState,
          headCommit: headCommitOf, countCommits: countCommitsBetween,
          remoteState: args => remoteStateOf({ ...args, remoteUrl: body.remoteUrl, branch: body.branch }),
          issueState: async () => ({ error: '隔离夹具未连接 GitHub；工单状态未核实' }),
          settings: { before: current.window?.settings ?? null, after, diff: diffSettings(current.window?.settings, after) },
        })
        lifecycle.recordReconciliation({ report, settings: { after } })
        note({ kind: 'lifecycle-reconcile', entries: report.entries.length, changed: report.changedArtifacts.length, stillRunning: report.stillRunning.length })
        sendJson(res, 200, { lifecycle: lifecycle.snapshot(), report })
        return
      }
      if (req.method === 'POST' && url.pathname === '/lifecycle/resume') {
        const body = await readJsonBody(req)
        const record = await recordOrThrow()
        const events = record.sessionId ? await readSessionEvents(ctx.get('sessionController'), record.sessionId, AbortSignal.timeout(20000)).catch(() => []) : []
        const userText = latestTurnUserText(events)
        const verdict = bindResumeAuthorization({ lifecycle, userText })
        if (verdict.kind !== 'continue') { sendJson(res, 200, { refused: verdict, lifecycle: lifecycle.snapshot() }); return }
        const after = manualResumeWithAuthorization({ lifecycle, verdict, note: typeof body.note === 'string' ? body.note : null })
        note({ kind: 'lifecycle-resume', phase: after.phase, generation: verdict.generation })
        sendJson(res, 200, { authorization: verdict, lifecycle: after })
        return
      }
      if (req.method === 'POST' && url.pathname === '/intake/seed') {
        if (productionStateDir === null) throw new Error('productionStateDir not configured')
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (sessionId === '') throw new Error('sessionId required')
        const prodIntakeStore = openIntakeStore(path.join(productionStateDir, 'intakes.json'))
        const result = prodIntakeStore.takeOver({
          space,
          ref: { repoKey: intake.repoKey, number: intake.number, host: intake.host, owner: intake.owner, repo: intake.repo },
          issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: [], bodyExcerpt: intake.bodyExcerpt, bodyTruncated: false, updatedAt: null },
          sessionId,
          startRequested: true,
        })
        note({ kind: 'intake-seed', sessionId, mainSessionId: result.record?.mainSessionId })
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/recover') {
        const body = await readJsonBody(req)
        try {
          const result = await recoverIssueExecution({
            repoKey: intake.repoKey, number: intake.number, action: typeof body.action === 'string' ? body.action : 'inspect',
            executionStore, intakeStore: { listTakeovers: () => capacityIntakes },
            sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
            workspaceRegistry: ctx.get('workspaceRegistry'), worktreeStore, resolveSpace: () => space, gate: lifecycle,
          })
          sendJson(res, 200, result)
        } catch (error) { sendJson(res, 200, { refused: String(error?.message ?? error) }) }
        return
      }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const record = await recordOrThrow()
        sendJson(res, 200, await syncExecution({ executionStore, executionId: record.id, sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }))
        return
      }
      // T50a production path: drive the plugin's own supervision service (same
      // ledger, triggers, timers and inbox event ids), never a probe copy.
      if (req.method === 'GET' && url.pathname === '/production/supervisor') {
        const service = getHiveService()
        if (!service?.supervision) throw new Error('production supervision is not wired in this Host (service=' + (service ? 'ok' : 'missing') + ')')
        const supervision = service.supervision
        const bound = await ensureManagerBinding().catch(error => ({ error: String(error?.message ?? error) }))
        sendJson(res, 200, {
          settings: { enabled: supervision.settings.enabled, provider: supervision.settings.provider, model: supervision.settings.model, fallbackIntervalMs: supervision.settings.fallbackIntervalMs },
          selection: supervision.selection(),
          fallbackScheduled: supervision.fallbackScheduled(),
          entries: supervision.entries(),
          summary: supervision.summary(),
          managerBound: bound !== null && bound.error === undefined,
          managerBindError: bound?.error ?? null,
          managerAttachError,
          managerWorkspaceId,
          managerSessionId: intake.mainSessionId,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/production/supervise') {
        const service = getHiveService()
        if (!service?.supervision) throw new Error('production supervision is not wired in this Host')
        const body = await readJsonBody(req)
        const record = await recordOrThrow()
        let events = []
        if (record.sessionId) {
          try { events = await readSessionEvents(ctx.sessionController, record.sessionId, AbortSignal.timeout(20000)) } catch { events = [] }
        }
        const summary = await service.supervision.scan('events', { tasks: [{ record, intake, events }] })
        note({ kind: 'production-supervise', due: summary.due, checked: summary.checked.length })
        sendJson(res, 200, { summary, entries: service.supervision.entries(), fallbackScheduled: service.supervision.fallbackScheduled() })
        return
      }
      if (req.method === 'POST' && url.pathname === '/production/supervisor/enable') {
        const service = getHiveService()
        if (!service?.supervision) throw new Error('production supervision is not wired in this Host')
        const body = await readJsonBody(req)
        if (typeof body.enabled !== 'boolean') throw new Error('enabled must be a boolean')
        sendJson(res, 200, service.supervision.store.setEnabled(issueKey, body.enabled))
        return
      }
      // T50a: verify the native agent/inbox/spliced receipt on the real manager
      // session; the event id is the same stable id the inbox shows.
      if (req.method === 'POST' && url.pathname === '/production/manager-notice') {
        const body = await readJsonBody(req)
        if (typeof body.eventId !== 'string' || body.eventId === '') throw new Error('eventId is required')
        sendJson(res, 200, await managerNoticeExists(body.eventId))
        return
      }
      if (req.method === 'POST' && url.pathname === '/cancel') {
        const body = await readJsonBody(req)
        sendJson(res, 200, ctx.get('sessionController').cancel({ sessionId: body.sessionId }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/periodic/prepare-manager') {
        sendJson(res, 200, await prepareManager(await readJsonBody(req)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/periodic/ensure-agent') {
        sendJson(res, 200, await ensureAgent(await readJsonBody(req)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/periodic/native-configure-turn') {
        sendJson(res, 200, await nativePeriodicToolTurn(await readJsonBody(req)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/periodic/native-status-turn') {
        sendJson(res, 200, await nativePeriodicToolTurn(await readJsonBody(req)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/periodic/tick') {
        const body = await readJsonBody(req)
        const svc = livePeriodic()
        if (!svc) throw new Error('periodic report service unavailable')
        sendJson(res, 200, { results: await svc.tick(body.now) })
        return
      }
      if (req.method === 'GET' && url.pathname === '/periodic/status') {
        const svc = livePeriodic()
        if (!svc) throw new Error('periodic report service unavailable')
        sendJson(res, 200, svc.status())
        return
      }
      if (req.method === 'POST' && url.pathname === '/joint/report-turn') {
        const body = await readJsonBody(req)
        const live = liveHive()
        const intakeRec = live.intakeStore.listTakeovers().find(item => item.spaceId === body.spaceId)
        if (!intakeRec?.mainSessionId) throw new Error('no manager main session for space ' + body.spaceId)
        const sessionController = ctx.get('sessionController')
        const args = { spaceId: body.spaceId, ...(body.regenerate === true ? { regenerate: true } : {}) }
        const before = await readSessionEvents(sessionController, intakeRec.mainSessionId, AbortSignal.timeout(20000))
        const afterSeq = before.reduce((m, e) => Math.max(m, e.seq ?? 0), 0)
        await sessionController.prompt({
          requestId: 't60c-report-' + randomUUID(),
          sessionId: intakeRec.mainSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'REPORT-TOOL ' + JSON.stringify(args) + '：调用 hive_space_work_report 生成报告。' }],
        }, AbortSignal.timeout(120000))
        const deadline = Date.now() + 120000
        while (Date.now() < deadline) {
          const events = await readSessionEvents(sessionController, intakeRec.mainSessionId, AbortSignal.timeout(20000))
          const fresh = events.filter(e => (e.seq ?? 0) > afterSeq)
          const results = fresh.filter(e => e.type === 'tool/result').map(e => textOfMessage(e.data?.message)).filter(Boolean)
          if (results.length > 0 && fresh.some(e => e.type === 'turn/end')) {
            sendJson(res, 200, { ok: true, sessionId: intakeRec.mainSessionId, results, text: results.join(String.fromCharCode(10)) })
            return
          }
          await new Promise(resolve => setTimeout(resolve, 400))
        }
        throw new Error('report tool turn did not complete on main session')
      }
      if (req.method === 'POST' && url.pathname === '/production/check-capabilities') {
        sendJson(res, 200, { capabilities: await getHiveService().capabilities() })
        return
      }
      // T60c joint verification probe endpoints (explicit, isolated Host only).
      if (req.method === 'GET' && url.pathname === '/production/joint-snapshot') {
        const service = getHiveService()
        if (!service) throw new Error('production Hive service not ready')
        const live = liveHive()
        const sup = live?.supervision ?? service.supervision ?? null
        const intakes = service.intakeStore?.listTakeovers?.() ?? []
        const mainIds = [...new Set(intakes.map(item => item.mainSessionId).filter(Boolean))]
        const ledgerEntries = typeof sup?.entries === 'function' ? sup.entries() : []
        const knownInterruptionIds = [...new Set(ledgerEntries.flatMap(e => (e.interruptions ?? []).map(i => i.id)).filter(Boolean))]
        const nativeReminders = []
        for (const mainId of mainIds) {
          try {
            const events = await readSessionEvents(ctx.get('sessionController'), mainId, AbortSignal.timeout(20000))
            const raw = events.map(e => (textOfMessage(e.data?.message) ?? '') + ' ' + JSON.stringify(e.data ?? {})).join(String.fromCharCode(10))
            const matched = knownInterruptionIds.filter(id => raw.includes(id))
            nativeReminders.push({ sessionId: mainId, reminderIds: matched })
          } catch { nativeReminders.push({ sessionId: mainId, reminderIds: null }) }
        }
        sendJson(res, 200, {
          board: service.board(),
          inbox: service.inbox(),
          onboarding: await service.onboarding(),
          supervisionStatus: typeof sup?.status === 'function' ? sup.status() : null,
          supervisionLedger: typeof sup?.entries === 'function' ? sup.entries() : [],
          reminders: Object.fromEntries(service?.reminders?.ledger?.() ?? []),
          nativeReminders,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/joint/setup-managed') {
        const body = await readJsonBody(req)
        const live = liveHive()
        const store = live.store
        const intakeStore = live.intakeStore
        const executionStore = live.executionStore
        const registry = ctx.get('workspaceRegistry')
        const sessionController = ctx.get('sessionController')
        const out = []
        for (const item of body.items ?? []) {
          const space = store.getSpace(item.spaceId)
          if (!space) throw new Error('space missing: ' + item.spaceId)
          const realPath = fs.realpathSync(item.workspacePath)
          let workspace = registry.list().find(w => workspaceDirectory(registry, w) === realPath)
          if (!workspace) workspace = await registry.create(realPath, 'Hive T60c ' + space.name)
          if (!store.getSpace(item.spaceId)?.repo || store.getSpace(item.spaceId).repo.workspaceId !== workspace.id) {
            store.bindWorkspace({
              spaceId: space.id, workspace: bindingWorkspace(registry, workspace),
              repoFacts: {
                repoName: item.repo, gitRoot: realPath,
                remote: { name: 'origin', url: item.remoteUrl, host: 'github.com', owner: item.owner, repo: item.repo },
                account: { status: 'verified', login: 'probe', host: 'github.com' },
                devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
              },
            })
          }
          const freshSpace = store.getSpace(item.spaceId)
          const createAttached = async () => {
            const c = await sessionController.create({ workspaceId: workspace.id })
            const wsLive = registry.list().find(w => w.id === workspace.id) ?? workspace
            if (!wsLive.sessionIds.includes(c.sessionId)) await wsLive.attachSession(c.sessionId)
            return c.sessionId
          }
          const mainSessionId = await createAttached()
          const ref = { repoKey: item.repoKey, host: 'github.com', owner: item.owner, repo: item.repo, number: item.number }
          const t = intakeStore.takeOver({
            space: freshSpace, ref,
            issue: { number: item.number, title: item.title, url: 'https://github.com/' + item.owner + '/' + item.repo + '/issues/' + item.number, state: 'OPEN', labels: [], bodyExcerpt: item.title + '。验收：按验收标准交付并保留证据。' },
            sessionId: mainSessionId, model: null, startRequested: true,
          })
          const intakeRecord = t.record ?? t
          const execSessionId = await createAttached()
          const baseCommit = execFileSync('git', ['-C', realPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
          live.worktreeStore.register({
            spaceId: space.id, repoKey: item.repoKey, number: item.number, path: realPath,
            repoIdentity: path.join(realPath, '.git'), branch: 'main', baseRef: 'HEAD', baseCommit,
            status: 'ready', creation: { completed: true },
            initialization: { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null },
          })
          const a = executionStore.acquireSeat({ space: freshSpace, intake: intakeRecord, slot: { status: 'granted', slotId: 'slot-t60c-' + item.number + '-' + randomUUID().slice(0, 8), issueKey: item.repoKey + '#' + item.number, spaceId: item.spaceId } })
          const recId = a.record.id
          executionStore.update(recId, draft => {
            draft.sessionId = execSessionId
            draft.originalSessionId = execSessionId
            draft.worktreePath = realPath
            draft.sessions = [{ sessionId: execSessionId, workspaceId: workspace.id, openedAt: new Date().toISOString(), reason: 'initial', replaces: null }]
            draft.status = 'active'
          })
          out.push({ issueKey: item.repoKey + '#' + item.number, spaceId: item.spaceId, mainSessionId, execSessionId, executionId: recId, repoDir: realPath })
        }
        sendJson(res, 200, { ok: true, items: out })
        return
      }
      if (req.method === 'POST' && url.pathname === '/joint/real-event') {
        const body = await readJsonBody(req)
        const live = liveHive()
        const intakeRec = live.intakeStore.listTakeovers().find(item => item.repoKey + '#' + item.number === body.issueKey)
        if (!intakeRec) throw new Error('no intake for ' + body.issueKey)
        const exec = live.executionStore.getByIssue(intakeRec.repoKey, intakeRec.number)
        if (!exec?.sessionId) throw new Error('no execution session for ' + body.issueKey)
        await nativeTurn({ sessionId: exec.sessionId, text: String(body.text ?? '请简要复述当前工单验收要点。') })
        const pq = live.intakeStore.recordProgressQuery({ ref: { repoKey: intakeRec.repoKey, host: 'github.com', owner: intakeRec.owner, repo: intakeRec.repo, number: intakeRec.number }, sessionId: intakeRec.mainSessionId })
        sendJson(res, 200, { ok: true, sessionId: exec.sessionId, progressQuery: pq.found })
        return
      }
      if (req.method === 'POST' && url.pathname === '/joint/review') {
        const body = await readJsonBody(req)
        const live = liveHive()
        const reviewFile = path.join(stateDir, 'reviews.json')
        if (body.action === 'clear') {
          fs.rmSync(reviewFile, { force: true })
          sendJson(res, 200, { ok: true, cleared: true })
          return
        }
        const intakeRec = live.intakeStore.listTakeovers().find(item => item.repoKey + '#' + item.number === body.issueKey)
        if (!intakeRec) throw new Error('no intake for ' + body.issueKey)
        const space = live.store.getSpace(intakeRec.spaceId)
        const exec = live.executionStore.getByIssue(intakeRec.repoKey, intakeRec.number)
        const reviewerSessionId = body.reviewerSessionId
        const review = openReviewStore(reviewFile).start({
          space, intake: intakeRec, executionId: exec.id, executorSessionId: exec.sessionId,
          worktreePath: exec.worktreePath ?? body.worktreePath, branch: exec.branch ?? body.branch ?? 'dev',
          baseCommit: body.baseCommit, candidateCommit: body.baseCommit,
          requirements: { source: body.issueKey, title: intakeRec.title, body: intakeRec.bodyExcerpt },
          reviewer: { sessionId: reviewerSessionId, agentId: null, model: null },
        })
        sendJson(res, 200, { ok: true, review })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn(`hive-dispatch-probe: ${error?.stack ?? error}`)
      if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) })
      else res.end()
    }
  })

  ctx.effect(() => {
    server.listen(0, '127.0.0.1')
    const onListening = () => {
      const address = server.address()
      const info = { pid: process.pid, port: address.port, token: controlToken, startedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 })
      ctx.logger.info(`hive-dispatch-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
