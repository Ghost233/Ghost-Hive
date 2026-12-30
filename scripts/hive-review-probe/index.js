// Ghost Hive T30/T31 review probe Host plugin (DSH 0.3.0-rc.4).
//
// The probe owns only a loopback control server and fixture tools. Sessions,
// workspaces, turns, tool calls and persistence are real native DSH services.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { dispatchIssueExecution, syncExecution, readSessionEvents } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, deliverReviewBriefing, submitReviewRound, requestExecutorFix, resubmitForReview } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { assertNativeReviewContextBound, readReviewOutcome, reviewerContinuity } from '../../plugin/dsh-ghost-hive/lib/review/continuity.js'
import { openAdjudicationStore } from '../../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { startAdjudication, submitAdjudication, createAdjudicationCoordinator } from '../../plugin/dsh-ghost-hive/lib/adjudicate.js'
import { workspaceDirectory } from '../../plugin/dsh-ghost-hive/lib/workspace.js'

export const name = 'hive-review-probe'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'sessions', 'permissionPresets']

const execFileAsync = promisify(execFile)
const MAX_BODY_BYTES = 128 * 1024
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const TEST_COMMAND = 'node --test tests/feature.test.mjs'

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

function compact(value, limit = 300) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit)}…(+${text.length - limit})` : text
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function parseMaybeJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

// Turn-unique task token: the deterministic stub keys its scenario off the
// LAST token in the session history, so earlier instructions never hijack
// a later turn.
function tagTask(token, instruction) {
  return `[HIVE-PROBE-TASK ${token}]\n${instruction}`
}

export function apply(ctx, config) {
  for (const key of ['stateDir', 'workspacePath', 'spaceId', 'slotId']) {
    if (typeof config?.[key] !== 'string' || config[key] === '') throw new Error(`hive-review-probe: config.${key} is required`)
  }
  const stateDir = config.stateDir
  const workspacePath = fs.realpathSync(config.workspacePath)
  const issueNumber = Number.isSafeInteger(config.issueNumber) ? config.issueNumber : 36
  const secondIssueNumber = Number.isSafeInteger(config.secondIssueNumber) ? config.secondIssueNumber : null
  const issueTitle = typeof config.issueTitle === 'string' ? config.issueTitle : 'Independent review and fix re-review'
  const owner = typeof config.owner === 'string' ? config.owner : 'acme-org'
  const repo = typeof config.repo === 'string' ? config.repo : 'service'
  const remoteUrl = typeof config.remoteUrl === 'string' ? config.remoteUrl : `https://github.com/${owner}/${repo}.git`
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const adjudicationStore = openAdjudicationStore(path.join(stateDir, 'adjudications.json'))

  const space = {
    id: config.spaceId,
    name: 'Hive Review Probe Space',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-review-probe',
      workspaceTitle: 'review probe checkout',
      workspacePath,
      repoName: repo,
      displayName: repo,
      remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-probe', role: 'repo-owner', displayName: 'Probe Owner', sessionId: null },
    },
  }
  const scenarioState = { reviewer2: null, reviewerSecond: null, ownerSession: null, coordinatorSession: null, round: 0, autoArrangements: new Map(), negativesDone: false, suppressAuto: false, legacyIssue: null, continuityReviewer: null, continuityReviewerCreateCount: 0 }

  const briefingSeen = async (sessionId, deliveryId) => {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    return events.some(event => event.type === 'user/message' && event.data?.source?.rpcId === deliveryId)
      || events.some(event => event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)
        && event.data.inserted.some(message => message?.source?.rpcId === deliveryId))
  }
  const deliverAdjudicationBriefingNative = async ({ sessionId, deliveryId, instruction }) => {
    try {
      const response = await ctx.sessionController.prompt({
        requestId: deliveryId, sessionId, mode: 'queue', content: [{ type: 'text', text: instruction }],
      }, AbortSignal.timeout(120_000))
      if (response?.accepted === true) return { sessionId, outcome: 'accepted', detail: null }
      return { sessionId, outcome: 'rejected', detail: 'native prompt accepted=false' }
    } catch (error) {
      if (await briefingSeen(sessionId, deliveryId).catch(() => false)) return { sessionId, outcome: 'observed', detail: 'native event confirmed after prompt error' }
      return { sessionId, outcome: 'unknown', detail: compact(error?.message ?? error, 500) }
    }
  }
  const confirmAdjudicationBriefingNative = async ({ sessionId, deliveryId }) => {
    if (await briefingSeen(sessionId, deliveryId).catch(() => false)) return { sessionId, outcome: 'observed', detail: 'stable requestId found in native events' }
    return { sessionId, outcome: 'unknown', detail: 'native events do not confirm delivery yet' }
  }
  const adjudicationCoordinator = createAdjudicationCoordinator({
    store: { getSpace: id => id === space.id ? space : null },
    reviewStore, executionStore, adjudicationStore,
    sessionController: ctx.sessionController, liveSessions: { get: id => ctx.sessions.get(id) },
    workspaceRegistry: ctx.workspaceRegistry,
    setPermission: (live, preset) => ctx.permissionPresets.set(live, preset),
    modelForRole: null, canActInSpace: () => true,
    deliver: deliverAdjudicationBriefingNative, confirmUnknown: confirmAdjudicationBriefingNative,
    logger: ctx.logger,
  })

  function intakeFor(number) {
    return {
      id: `intake-probe-${number}`,
      spaceId: space.id,
      spaceName: space.name,
      // 总管主会话：真实隔离 Host 上指向 probe 创建的协调人原生会话。
      mainSessionId: scenarioState.coordinatorSession ? scenarioState.coordinatorSession.sessionId : 'session-main-probe',
      repoKey: `github.com/${owner}/${repo}`,
      host: 'github.com', owner, repo, number,
      url: `https://github.com/${owner}/${repo}/issues/${number}`,
      title: issueTitle,
      issueState: 'OPEN',
      takeover: { state: 'taken-over', takenOverAt: new Date().toISOString(), sessionId: 'session-main-probe', model: null },
      startIntent: { requested: true, requestedAt: new Date().toISOString(), sessionId: 'session-main-probe', model: null },
      activity: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
  }
  const intake = intakeFor(issueNumber)

  const log = []
  const note = entry => { log.push({ at: new Date().toISOString(), ...entry }); if (log.length > 800) log.shift() }
  const activeReviews = new Map()
  const activeAdjudications = new Map()
  let fixSlot = 0

  async function gitIn(cwd, args) {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
    return stdout.trim()
  }

  function issueNumberOf(value) {
    return Number.isSafeInteger(value) ? value : (Number.isSafeInteger(scenarioState.legacyIssue) ? scenarioState.legacyIssue : issueNumber)
  }

  function worktreeOf(value) {
    const number = issueNumberOf(value?.issue)
    const record = executionStore.getByIssue(intake.repoKey, number)
    if (!record?.worktreePath) throw new Error(`execution worktree is not prepared for issue ${number}`)
    return record.worktreePath
  }

  async function collectNativeRuns(sessionId) {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    const calls = new Map()
    const runs = []
    for (const event of events) {
      if (event.type === 'tool/call') {
        calls.set(event.data.callId, { name: event.data.name, args: parseMaybeJson(event.data.arguments) })
      } else if (event.type === 'tool/result') {
        const call = calls.get(event.data.message?.toolCallId)
        if (!call || call.name !== 'hive_probe_run_command') continue
        const value = parseMaybeJson(textOfContent(event.data.message.content))
          // Only real command executions count; Git commit actions never do.
        if (value && value.source === 'command' && typeof value.command === 'string' && Number.isInteger(value.exitCode) && value.cwd && value.head) {
          runs.push({ sessionId, seq: event.seq, command: value.command, exitCode: value.exitCode, cwd: value.cwd, head: value.head, headBefore: value.headBefore, statusBefore: value.statusBefore })
        }
      }
    }
    return runs
  }

  async function waitDeliverySettled(deliveryId, number = issueNumber, timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const record = executionStore.getByIssue(intake.repoKey, number)
      const delivery = record?.deliveries.find(item => item.id === deliveryId)
      if (delivery && (delivery.status === 'observed' || delivery.status === 'rejected' || delivery.status === 'unknown')) {
        if (delivery.status !== 'observed' || record.seats.at(-1)?.status === 'released') return record
      }
      await syncExecution({
        executionStore, executionId: record.id, sessionController: ctx.sessionController,
        agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
      }).catch(error => note({ kind: 'sync-error', error: compact(error?.message ?? error, 800) }))
      await sleep(500)
    }
    throw new Error(`timeout waiting for delivery ${deliveryId} to settle`)
  }

  async function waitTurnEnd(sessionId, afterSeq, timeoutMs = 240_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
      const end = events.findLast(event => event.type === 'turn/end' && event.seq > afterSeq)
      const state = await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(20_000))
      if (end && state.running === false) return { endSeq: end.seq, events }
      await sleep(300)
    }
    throw new Error(`timeout waiting for turn end in ${sessionId}`)
  }

  // DSH 0.4 ordinary session forks are independent roots; the native fork
  // subagent provider is the lineage-preserving fork (direct parentSessionId).
  async function nativeLineageFork(parentSessionId) {
    const parent = ctx.get('agents')?.get(parentSessionId) ?? ctx.agents?.get(parentSessionId)
    const service = ctx.get('subagents') ?? ctx.subagents
    if (!parent || typeof service?.startActivation !== 'function') throw new Error('native fork provider is unavailable for lineage negative')
    const activation = await service.startActivation({
      provider: 'fork', label: 'adjudication-lineage-negative',
      prompt: [{ type: 'text', text: tagTask('handoff', 'LINEAGE-FORK-NEGATIVE') }],
      parent, signal: AbortSignal.timeout(120_000), delivery: 'caller',
    })
    await activation.result.catch(() => {})
    note({ kind: 'lineage-fork', parentSessionId, childId: activation.childId })
    return activation
  }

  async function lastSeq(sessionId) {
    const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
    return events.at(-1)?.seq ?? 0
  }

  // ---- Test-only tools available to the real Agent loop ----
  ctx.tools.register(defineTool({
    name: 'hive_probe_run_command',
    description: 'Test probe: run one shell command in the issue worktree and report the real exit code, cwd and HEAD.',
    parameters: {
      command: { type: 'string', required: true, description: 'Shell command to run in the issue worktree' },
      issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { command: { type: 'string', required: true }, exitCode: { type: 'number', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const cwd = worktreeOf(args)
      const headBefore = await gitIn(cwd, ['rev-parse', 'HEAD'])
      const statusBefore = await gitIn(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])
      let exitCode = 0
      let output = ''
      try {
        const result = await execFileAsync('/bin/sh', ['-c', args.command], { cwd, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
        output = `${result.stdout}${result.stderr}`
      } catch (error) {
        exitCode = typeof error.code === 'number' ? error.code : 1
        output = `${error.stdout ?? ''}${error.stderr ?? ''}${error.message ?? ''}`
      }
      const headAfter = await gitIn(cwd, ['rev-parse', 'HEAD'])
      const statusAfter = await gitIn(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])
      const value = { source: 'command', command: args.command, exitCode, cwd: fs.realpathSync(cwd), head: headAfter, headBefore, headAfter, headStable: headBefore === headAfter, statusBefore, statusAfter, outputTail: compact(output, 2000) }
      note({ kind: 'run-command', ...value })
      return value
    },
  }))

  const CANDIDATE_FILES = {
    'feature.js': 'export const value = 1\nexport const limit = 10\nexport function onFailure() { throw new Error("lost scene") }\n',
    'tests/feature.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value, onFailure } from '../feature.js'",
      "test('value exists', () => { value })",
      "test('failure keeps scene', () => { assert.equal(onFailure(), null) })",
      '',
    ].join('\n'),
  }
  const FIXED_FILES = {
    'feature.js': 'export const value = 1\nexport function onFailure() { return null }\n',
    'tests/feature.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import * as feature from '../feature.js'",
      "test('no invented limit', () => { assert.equal('limit' in feature, false) })",
      "test('failure keeps scene', () => { assert.equal(feature.onFailure(), null) })",
      '',
    ].join('\n'),
  }

  async function writeFiles(files, value) {
    const cwd = worktreeOf(value)
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true })
      fs.writeFileSync(path.join(cwd, name), content)
    }
    await gitIn(cwd, ['add', ...Object.keys(files)])
    return cwd
  }

  ctx.tools.register(defineTool({
    name: 'hive_probe_apply_candidate',
    description: 'Test probe: commit the prepared first candidate (over-restrictive, missing requirement, invalid test, regression).',
    parameters: { issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' } },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { commit: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const cwd = await writeFiles(CANDIDATE_FILES, args)
      await gitIn(cwd, ['commit', '-m', `feat: first candidate with invented limit for issue ${issueNumberOf(args.issue)}`])
      const commit = await gitIn(cwd, ['rev-parse', 'HEAD'])
      note({ kind: 'apply-candidate', commit })
      return { commit, files: Object.keys(CANDIDATE_FILES) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'hive_probe_apply_fix',
    description: 'Test probe: commit the prepared fix for the reviewed findings.',
    parameters: { issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' } },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { commit: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const cwd = await writeFiles(FIXED_FILES, args)
      await gitIn(cwd, ['commit', '-m', 'fix: remove invented limit and keep failure scene'])
      const commit = await gitIn(cwd, ['rev-parse', 'HEAD'])
      note({ kind: 'apply-fix', commit })
      return { commit, files: Object.keys(FIXED_FILES) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'hive_probe_apply_broken_fix',
    description: 'Test probe: commit another still-failing fix attempt (marker file keeps every commit new).',
    parameters: { issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' } },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { commit: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const cwd = await writeFiles({ ...CANDIDATE_FILES, 'fix-round.txt': `still failing ${Date.now()}\n` }, args)
      await gitIn(cwd, ['commit', '-m', 'fix: still incomplete'])
      const commit = await gitIn(cwd, ['rev-parse', 'HEAD'])
      note({ kind: 'apply-broken-fix', commit })
      return { commit, files: ['feature.js', 'tests/feature.test.mjs', 'fix-round.txt'] }
    },
  }))

  function activeReview(value) {
    const number = issueNumberOf(value?.issue)
    const reviewId = activeReviews.get(number)
    if (!reviewId) throw new Error(`no active review for issue ${number}`)
    return { number, record: reviewStore.getById(reviewId) }
  }

  ctx.tools.register(defineTool({
    name: 'hive_review_submit',
    description: 'Test probe: submit one independent review round with axes, findings and test commands; exit codes come from native runs.',
    parameters: {
      issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' },
      axes: { type: 'object', required: true, additionalProperties: true, description: 'Six review axes' },
      findings: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { category: { type: 'string' }, summary: { type: 'string' }, evidence: { type: 'string' }, location: { type: 'string' } } }, description: 'Review findings' },
      tests: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { command: { type: 'string' }, summary: { type: 'string' } } }, description: 'Test commands to match against native runs' },
      skills: { type: 'array', items: { type: 'string' }, description: 'Optional external skills' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { verdict: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const { record } = activeReview(args)
      const runs = (await collectNativeRuns(record.executorSessionId)).filter(run => run.head === record.currentCandidate.commit)
      const events = await readSessionEvents(ctx.sessionController, record.reviewer.sessionId, AbortSignal.timeout(30_000))
      const contextBoundary = assertNativeReviewContextBound({ reviewStore, record, reviewerSessionId: record.reviewer.sessionId, events })
      const result = await submitReviewRound({
        reviewStore, reviewId: record.id, reviewerSessionId: record.reviewer.sessionId,
        axes: args.axes, findings: args.findings ?? [], tests: args.tests ?? [], nativeTestRuns: runs, skills: args.skills ?? [],
        onLoopStopped: async () => {
          let arranged
          if (scenarioState.suppressAuto) {
            // Eligibility probe: keep this real stopped review unadjudicated until
            // the explicit legal appointment below; earlier scenarios auto-arrange.
            arranged = { status: 'pending', required: true, createdSession: false, reason: 'eligibility probe defers automatic arrangement for a manual legal appointment' }
          } else try {
            arranged = await adjudicationCoordinator.arrange(record.id)
          } catch (error) {
            arranged = { status: 'pending', code: error?.code ?? null, reason: String(error?.message ?? error) }
          }
          scenarioState.autoArrangements.set(record.id, arranged)
          note({ kind: 'auto-adjudication', reviewId: record.id, status: arranged.status, createdSession: arranged.createdSession, adjudicationId: arranged.record?.id ?? null, sessionId: arranged.record?.adjudicator?.sessionId ?? null, code: arranged.code ?? null, reason: arranged.reason ?? null })
          return arranged
        },
      })
      note({ kind: 'review-submit', review: record.id, round: result.round.round, verdict: result.round.verdict, status: result.record.status })
      return {
        round: result.round.round, verdict: result.round.verdict, release: result.release, status: result.record.status,
        mergeAuthorized: result.mergeAuthorized, loopStopped: result.loopStopped,
        continuity: { ...result.continuity, nativeEventConfirmed: contextBoundary.nativeEventConfirmed, nativeSeq: contextBoundary.nativeSeq },
        adjudication: result.adjudication ?? null,
        tests: result.round.tests, nativeRuns: runs.map(run => ({ seq: run.seq, command: run.command, exitCode: run.exitCode, head: run.head })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'hive_review_request_fix',
    description: 'Test probe: deliver the review fix to the original executor through the real dispatch path and wait for settlement.',
    parameters: {
      issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' },
      deliveryId: { type: 'string', required: true, description: 'Stable delivery key' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { resent: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const { number, record } = activeReview(args)
      const target = intakeFor(number)
      const deliver = async ({ deliveryId, instruction }) => {
        fixSlot += 1
        const slot = { slotId: `slot-fix-${fixSlot}`, status: 'granted', spaceId: space.id, issueKey: `${target.repoKey}#${target.number}` }
        await dispatchIssueExecution({
          space, intake: target, slot, worktreeStore, executionStore, sessionController: ctx.sessionController,
          workspaceRegistry: ctx.workspaceRegistry, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
          deliveryId, instruction: tagTask(deliveryId, instruction), env: process.env,
        })
        const settled = await waitDeliverySettled(deliveryId, number)
        const delivery = settled.deliveries.find(item => item.id === deliveryId)
        note({ kind: 'fix-delivery', deliveryId, sessionId: settled.sessionId, status: delivery?.status, endKind: delivery?.endKind })
        return { sessionId: settled.sessionId, outcome: delivery?.status, detail: delivery?.error ?? null }
      }
      const result = await requestExecutorFix({ reviewStore, reviewId: record.id, deliveryId: args.deliveryId, deliver })
      return { resent: result.resent, fixRequest: result.fixRequest, executorSessionId: record.executorSessionId }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'hive_review_resubmit',
    description: 'Test probe: accept the executor commit as the next review candidate.',
    parameters: { issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' } },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { round: { type: 'number', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const { record } = activeReview(args)
      const result = await resubmitForReview({ reviewStore, reviewId: record.id })
      note({ kind: 'review-resubmit', round: result.round, candidate: result.candidateCommit })
      return { round: result.round, candidateCommit: result.candidateCommit }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'hive_adjudication_submit',
    description: 'Test probe: conclude one independent adjudication; a missed fix returns to the original executor through the real dispatch path.',
    parameters: {
      issue: { type: 'number', description: 'Issue number (defaults to the configured primary issue)' },
      conclusion: { type: 'string', required: true, description: 'misjudged | missed-fix | infeasible | ambiguous | undecidable' },
      deliveryId: { type: 'string', description: 'Stable return-delivery key (missed-fix only)' },
      items: { type: 'array', required: true, items: { type: 'object', additionalProperties: true, properties: { round: { type: 'number' }, findingId: { type: 'string' }, established: { type: 'boolean' }, requiredInIssue: { type: 'boolean' }, blocking: { type: 'boolean' }, summary: { type: 'string' }, basis: { type: 'string' } } }, description: 'Evidence items checked against the review ledger' },
      evidence: { type: 'string', required: true, description: 'Overall adjudication evidence' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { status: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const number = issueNumberOf(args.issue)
      const adjudicationId = activeAdjudications.get(number)
      if (!adjudicationId) throw new Error(`no active adjudication for issue ${number}`)
      const target = intakeFor(number)
      const deliver = async ({ deliveryId, instruction }) => {
        fixSlot += 1
        const slot = { slotId: `slot-return-${fixSlot}`, status: 'granted', spaceId: space.id, issueKey: `${target.repoKey}#${target.number}` }
        await dispatchIssueExecution({
          space, intake: target, slot, worktreeStore, executionStore, sessionController: ctx.sessionController,
          workspaceRegistry: ctx.workspaceRegistry, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
          deliveryId, instruction: tagTask(deliveryId, instruction), env: process.env,
        })
        const settled = await waitDeliverySettled(deliveryId, number)
        const delivery = settled.deliveries.find(item => item.id === deliveryId)
        note({ kind: 'return-delivery', deliveryId, sessionId: settled.sessionId, status: delivery?.status, endKind: delivery?.endKind })
        return { sessionId: settled.sessionId, outcome: delivery?.status, detail: delivery?.error ?? null }
      }
      // 正式内部交接：投递到已登记目标原生会话，并以该会话事件流中的
      // 交接消息作为原生回执；无回执则保留待交。
      const handoffDeliver = async ({ sessionId, instruction }) => {
        const before = await lastSeq(sessionId)
        await ctx.sessionController.prompt({
          requestId: `handoff-${randomUUID()}`,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: tagTask('handoff', instruction) }],
        }, AbortSignal.timeout(30_000))
        // 回执以目标会话事件流中可见交接消息为准；事件落盘有短暂延迟，轮询核对。
        const deadline = Date.now() + 10_000
        let seen = false
        while (Date.now() < deadline) {
          const events = await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000))
          seen = events.some(event => event.type === 'user/message' && event.seq > before && /HIVE-ADJUDICATION-HANDOFF/.test(textOfContent(event.data.content)))
          if (seen) break
          await sleep(250)
        }
        note({ kind: 'handoff-delivery', adjudicationId, sessionId, seen })
        return { sessionId, outcome: seen ? 'accepted' : 'unknown' }
      }
      const result = await submitAdjudication({
        space, intake: target, adjudicationStore, reviewStore, adjudicationId,
        adjudicatorSessionId: adjudicationStore.getById(adjudicationId).adjudicator.sessionId,
        conclusion: args.conclusion, items: args.items, evidence: args.evidence, deliveryId: args.deliveryId, deliver, handoffDeliver,
      })
      note({ kind: 'adjudication-submit', adjudicationId, conclusion: result.record.conclusion, status: result.record.status })
      return {
        status: result.record.status, conclusion: result.record.conclusion, delivery: result.record.delivery, routedTo: result.record.routedTo,
        handoff: result.record.handoff,
        releaseAuthorized: result.releaseAuthorized, mergeAuthorized: result.mergeAuthorized,
        reviewStatus: result.review.status, reviewRounds: result.review.rounds.length,
      }
    },
  }))

  async function dispatch(body) {
    return dispatchFor(issueNumber, {
      deliveryId: typeof body.deliveryId === 'string' ? body.deliveryId : undefined,
      instruction: typeof body.instruction === 'string' ? body.instruction : '',
      slotId: typeof body.slotId === 'string' && body.slotId !== '' ? body.slotId : config.slotId,
      openNewSession: body.openNewSession === 'user-requested' ? 'user-requested' : null,
      postCreate: typeof body.postCreate === 'string' ? body.postCreate : undefined,
    })
  }

  async function dispatchFor(number, { deliveryId, instruction, slotId, openNewSession = null, postCreate }) {
    const target = intakeFor(number)
    const slot = { slotId, status: 'granted', spaceId: space.id, issueKey: `${target.repoKey}#${target.number}` }
    const record = await dispatchIssueExecution({
      space, intake: target, slot, worktreeStore, executionStore,
      sessionController: ctx.sessionController,
      workspaceRegistry: ctx.workspaceRegistry,
      agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs'),
      deliveryId,
      instruction,
      openNewSession,
      postCreate,
      env: process.env,
    })
    const settled = await waitDeliverySettled(deliveryId ?? record.dispatchId, number)
    note({ kind: 'dispatch', number, deliveryId: deliveryId ?? null, sessionId: settled.sessionId, seat: settled.seats.at(-1)?.status })
    return settled
  }

  async function startReviewScenario() {
    const execution = executionStore.getByIssue(intake.repoKey, intake.number)
    if (!execution?.sessionId) throw new Error('executor session missing; dispatch first')
    if (execution.seats.at(-1)?.status !== 'released') throw new Error('executor seat is not released')
    const workspace = ctx.workspaceRegistry.list().find(item => workspaceDirectory(ctx.workspaceRegistry, item) === execution.worktreePath)
    if (!workspace) throw new Error('executor workspace is missing')

    const side = await nativeLineageFork(execution.sessionId)
    const sideSessionId = side.childId
    let negative = null
    try {
      await startIndependentReview({
        space, intake, executionStore, reviewStore, sessionController: ctx.sessionController,
        executionId: execution.id, reviewer: { sessionId: sideSessionId },
        requirements: { source: intake.url, title: intake.title, body: '不得添加需求未要求的上限；失败时必须保留现场；必须覆盖既有导出；测试必须真实断言。' },
      })
      negative = { accepted: true }
    } catch (error) {
      negative = { accepted: false, code: error.code, message: String(error.message) }
    }

    const reviewer = await ctx.sessionController.create({ workspaceId: workspace.id })
    const started = await startIndependentReview({
      space, intake, executionStore, reviewStore, sessionController: ctx.sessionController,
      executionId: execution.id, reviewer: { sessionId: reviewer.sessionId },
      requirements: { source: intake.url, title: intake.title, body: '不得添加需求未要求的上限；失败时必须保留现场；必须覆盖既有导出；测试必须真实断言。' },
    })
    activeReviews.set(issueNumber, started.record.id)
    const before = await lastSeq(reviewer.sessionId)
    await ctx.sessionController.prompt({
      requestId: `reviewer-task-${randomUUID()}`,
      sessionId: reviewer.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: `REVIEWER-TASK ${intake.repoKey}#${intake.number}：独立核对候选 1 的需求、证据、规范与回归，发现问题交原执行者修复，再复审候选 2。` }],
    }, AbortSignal.timeout(30_000))
    const reviewerTurn = await waitTurnEnd(reviewer.sessionId, before)
    const final = reviewStore.getById(activeReviews.get(issueNumber))
    const rows = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, origin: item.origin ?? null, cwd: item.cwd ?? null }))
    return {
      reviewerSessionId: reviewer.sessionId,
      sideSessionId,
      negativeLineageStart: negative,
      started: { reviewId: started.record.id, candidate: started.candidate, independence: started.independence },
      final,
      rows,
      reviewerTurn: { endSeq: reviewerTurn.endSeq, events: reviewerTurn.events.map(event => ({ seq: event.seq, type: event.type, name: event.data?.name ?? null })) },
      executorEvents: (await readSessionEvents(ctx.sessionController, execution.sessionId, AbortSignal.timeout(30_000))).map(event => ({ seq: event.seq, type: event.type, name: event.data?.name ?? null, rpcId: event.data?.source?.rpcId, text: event.type === 'user/message' ? textOfContent(event.data.content).match(/\[HIVE-REVIEW-FIX [^\]\n]+\]/)?.[0] : undefined })),
      executorSessionId: execution.sessionId,
      log: [...log],
    }
  }

  // T31: run one stopped review to adjudication-required, then adjudicate it
  // with a fresh native adjudicator session whose lineage the Host can check.
  // reviewRound counts the stopped reviews on this issue: each new one needs a
  // fresh candidate (the review store refuses to reopen the same scene).
  async function adjudicationScenario({ conclusion, reviewRound, issue }) {
    const number = issueNumberOf(issue)
    const target = intakeFor(number)
    if (reviewRound === 1) {
      await dispatchFor(number, { deliveryId: `delivery-${number}-1`, slotId: `slot-${number}-1`, instruction: tagTask(`candidate-${number}`, 'CANDIDATE-BROKEN：实现工单需求并运行测试。') })
    } else {
      // 新候选：该工单原执行会话提交一次新的（仍失败的）修复尝试。
      await dispatchFor(number, { deliveryId: `refresh-${number}-${reviewRound}`, slotId: `slot-refresh-${number}-${reviewRound}`, instruction: tagTask(`refresh-${number}-${reviewRound}`, 'CANDIDATE-REFRESH：提交一次新的修复尝试并运行测试。') })
    }
    const execution = executionStore.getByIssue(target.repoKey, number)
    if (!execution?.sessionId) throw new Error('executor session missing; dispatch first')
    if (execution.seats.at(-1)?.status !== 'released') throw new Error('executor seat is not released')
    const workspace = ctx.workspaceRegistry.list().find(item => workspaceDirectory(ctx.workspaceRegistry, item) === execution.worktreePath)
    if (!workspace) throw new Error('executor workspace is missing')

    // 已登记交接目标：仓库负责人会话与总管主会话（同空间真实原生会话）。
    if (!scenarioState.ownerSession) {
      scenarioState.ownerSession = await ctx.sessionController.create({ workspaceId: workspace.id })
      space.repo.owner = { ...space.repo.owner, sessionId: scenarioState.ownerSession.sessionId }
    }
    if (!scenarioState.coordinatorSession) scenarioState.coordinatorSession = await ctx.sessionController.create({ workspaceId: workspace.id })

    if (!scenarioState.reviewer2) scenarioState.reviewer2 = await ctx.sessionController.create({ workspaceId: workspace.id })
    // The legacy adjudication fixture reviews a second issue with its own
    // qualified session. Cross-issue continuous reuse is exercised by #220's
    // dedicated continuity scenario, not assumed by this T31 fixture.
    if (number !== issueNumber && !scenarioState.reviewerSecond) scenarioState.reviewerSecond = await ctx.sessionController.create({ workspaceId: workspace.id })
    const reviewer2 = number === issueNumber ? scenarioState.reviewer2 : scenarioState.reviewerSecond
    const started = await startIndependentReview({
      space, intake: target, executionStore, reviewStore, adjudicationStore, sessionController: ctx.sessionController,
      executionId: execution.id, reviewer: { sessionId: reviewer2.sessionId },
      requirements: { source: target.url, title: target.title, body: '不得添加需求未要求的上限；失败时必须保留现场；必须覆盖既有导出；测试必须真实断言。' },
    })
    activeReviews.set(number, started.record.id)
    const before = await lastSeq(reviewer2.sessionId)
    await ctx.sessionController.prompt({
      requestId: `reviewer-loop-${randomUUID()}`,
      sessionId: reviewer2.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: tagTask(`reviewer-loop-${number}-${reviewRound}`, `REVIEWER-LOOP-TASK LOOP-SET:${reviewRound} ${target.repoKey}#${number}：对该工单候选执行独立审查；每次未通过都交原执行者修复并复审，直到循环停止。`) }],
    }, AbortSignal.timeout(30_000))
    await waitTurnEnd(reviewer2.sessionId, before, 420_000)
    const reviewFinal = reviewStore.getById(started.record.id)
    if (reviewFinal.status !== 'adjudication-required') throw new Error(`expected adjudication-required, got ${reviewFinal.status}`)

    const autoRecord = adjudicationStore.getByReview(started.record.id)
    if (!autoRecord) throw new Error('automatic adjudication was not scheduled after the third failed round: ' + JSON.stringify(scenarioState.autoArrangements.get(started.record.id) ?? null))
    const autoArrangement = scenarioState.autoArrangements.get(started.record.id) ?? null
    const adjudicator2 = { sessionId: autoRecord.adjudicator.sessionId }
    // Wait for the automatic only-read briefing turn to settle before the mock submits its conclusion.
    let autoBriefingSeen = false
    const briefDeadline = Date.now() + 120_000
    while (Date.now() < briefDeadline) {
      const events = await readSessionEvents(ctx.sessionController, adjudicator2.sessionId, AbortSignal.timeout(30_000))
      autoBriefingSeen = events.some(event => event.type === 'user/message' && /HIVE-ADJUDICATION/.test(textOfContent(event.data.content)))
      const state = await ctx.sessionController.state({ sessionId: adjudicator2.sessionId }, AbortSignal.timeout(20_000))
      if (autoBriefingSeen && state.running === false) break
      await sleep(300)
    }
    if (!autoBriefingSeen) throw new Error(`automatic adjudication briefing did not land in ${adjudicator2.sessionId}`)
    let negativesAdjudicator = null
    let replacementAttempt = null
    let repeatArrangement = null
    let adjudicationPromptCount = null
    if (!scenarioState.negativesDone) {
      const sideExec = await nativeLineageFork(execution.sessionId)
      const sideRev = await nativeLineageFork(reviewer2.sessionId)
      negativesAdjudicator = {}
      for (const [label, who] of [['executor-fork', sideExec.childId], ['reviewer-fork', sideRev.childId]]) {
        try {
          await startAdjudication({ space, intake: target, executionStore, reviewStore, adjudicationStore, sessionController: ctx.sessionController, reviewId: started.record.id, adjudicator: { sessionId: who } })
          negativesAdjudicator[label] = 'accepted'
        } catch (error) {
          negativesAdjudicator[label] = error.code
        }
      }
      await sideExec.dispose().catch(() => {})
      await sideRev.dispose().catch(() => {})
      const fresh = await ctx.sessionController.create({ workspaceId: workspace.id })
      try {
        await startAdjudication({ space, intake: target, executionStore, reviewStore, adjudicationStore, sessionController: ctx.sessionController, reviewId: started.record.id, adjudicator: { sessionId: fresh.sessionId } })
        replacementAttempt = { code: 'accepted', sessionId: fresh.sessionId }
      } catch (error) {
        replacementAttempt = { code: error.code, sessionId: fresh.sessionId }
      }
      const countBriefing = async () => (await readSessionEvents(ctx.sessionController, adjudicator2.sessionId, AbortSignal.timeout(30_000))).filter(event => event.type === 'user/message' && /HIVE-ADJUDICATION/.test(textOfContent(event.data.content))).length
      const beforeRepeat = await countBriefing()
      repeatArrangement = await adjudicationCoordinator.arrange(started.record.id)
      const afterRepeat = await countBriefing()
      adjudicationPromptCount = { before: beforeRepeat, after: afterRepeat }
      scenarioState.negativesDone = true
    }
    activeAdjudications.set(number, autoRecord.id)
    const beforeAdj = await lastSeq(adjudicator2.sessionId)
    await ctx.sessionController.prompt({
      requestId: `adjudicator-task-${randomUUID()}`,
      sessionId: adjudicator2.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: tagTask(`adjudicate-${number}-${conclusion}`, `ADJUDICATOR-TASK ADJUDICATE:${conclusion} ${target.repoKey}#${number}：初审与两轮修复复审均未通过，循环已停止；请对照审查台账与原生测试证据做出独立裁定。`) }],
    }, AbortSignal.timeout(30_000))
    await waitTurnEnd(adjudicator2.sessionId, beforeAdj, 240_000)
    const final = adjudicationStore.getById(autoRecord.id)
    const rows = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, origin: item.origin ?? null, cwd: item.cwd ?? null }))
    return {
      issueKey: `${target.repoKey}#${number}`,
      executorSessionId: execution.sessionId,
      reviewerSessionId: reviewer2.sessionId,
      adjudicatorSessionId: adjudicator2.sessionId,
      ownerSessionId: scenarioState.ownerSession.sessionId,
      coordinatorSessionId: scenarioState.coordinatorSession.sessionId,
      negativesAdjudicator,
      replacementAttempt,
      repeatArrangement: repeatArrangement === null ? null : { status: repeatArrangement.status, createdSession: repeatArrangement.createdSession, reused: repeatArrangement.reused, adjudicationId: repeatArrangement.record?.id ?? null, adjudicatorSessionId: repeatArrangement.record?.adjudicator?.sessionId ?? null },
      adjudicationPromptCount,
      autoArrangement: autoArrangement === null ? null : { status: autoArrangement.status, createdSession: autoArrangement.createdSession, adjudicationId: autoArrangement.record?.id ?? null, adjudicatorSessionId: autoArrangement.record?.adjudicator?.sessionId ?? null },
      independence: autoArrangement?.independence ?? null,
      review: reviewStore.getById(started.record.id),
      adjudication: final,
      rows,
      adjudicatorEvents: (await readSessionEvents(ctx.sessionController, adjudicator2.sessionId, AbortSignal.timeout(30_000))).map(event => ({ seq: event.seq, type: event.type, name: event.data?.name ?? null })),
      executorEvents: (await readSessionEvents(ctx.sessionController, execution.sessionId, AbortSignal.timeout(30_000))).map(event => ({ seq: event.seq, type: event.type, name: event.data?.name ?? null, text: event.type === 'user/message' ? compact(textOfContent(event.data.content), 1800) : undefined })),
      log: [...log],
    }
  }

  // #219: on a fresh synthetic issue, use genuine native sessions and the real
  // Agent tool loop. Replace the executor through dispatch, seed one real formal
  // review participant from native evidence, then refuse developers/helpers and
  // formal reviewers. A separate legal reviewer and adjudicator do real work.
  async function eligibilityScenario() {
    const number = issueNumber + 2
    const target = intakeFor(number)
    const requirements = { source: target.url, title: target.title, body: '不得添加需求未要求的上限；失败时必须保留现场；必须覆盖既有导出；测试必须真实断言。' }
    // Real dispatch on the fresh issue; the legacy no-token fix route creates a
    // genuine passing candidate and native test evidence in the FIRST new session.
    scenarioState.legacyIssue = number
    let replaced
    try {
      replaced = await dispatchFor(number, {
        deliveryId: 'eligibility-replace-1', slotId: 'slot-eligibility-replace-1',
        instruction: `[HIVE-REVIEW-FIX issue=${target.repoKey}#${number} review=eligibility-initial round=1 executor=pending]
请接手该工单，修复实现并运行真实测试。`,
      })
    } finally {
      scenarioState.legacyIssue = null
    }
    const previousExecutorId = replaced.sessionId
    if (!previousExecutorId) throw new Error('eligibility initial executor session missing')
    if (replaced.seats.at(-1)?.status !== 'released') throw new Error('replacement executor did not settle')
    const executionBefore = executionStore.getById(replaced.id)
    const worktreePath = executionBefore.worktreePath
    const freshCandidate = (await gitIn(worktreePath, ['rev-parse', 'HEAD'])).trim()
    const currentRuns = (await collectNativeRuns(previousExecutorId)).filter(run => run.head === freshCandidate && run.exitCode === 0 && run.command === TEST_COMMAND)
    if (currentRuns.length === 0) throw new Error('new executor did not produce passing native evidence at the candidate')
    const freshWorkspace = ctx.workspaceRegistry.list().find(item => workspaceDirectory(ctx.workspaceRegistry, item) === worktreePath)
    if (!freshWorkspace) throw new Error('eligibility fresh worktree workspace is missing')
    // A real user-requested replacement of that just-created first session.
    const replacedAgain = await dispatchFor(number, {
      deliveryId: 'eligibility-replace-2', slotId: 'slot-eligibility-replace-2', openNewSession: 'user-requested',
      instruction: tagTask(`refresh-${number}-1`, 'CANDIDATE-REFRESH：接手该工单并提交新的修复尝试与测试。'),
    })
    const currentExecutorId = replacedAgain.sessionId
    if (!currentExecutorId || currentExecutorId === previousExecutorId) throw new Error('executor replacement did not yield a new native session')
    if (replacedAgain.seats.at(-1)?.status !== 'released') throw new Error('current executor did not settle')
    const replacementCandidate = (await gitIn(worktreePath, ['rev-parse', 'HEAD'])).trim()
    const replacementRuns = (await collectNativeRuns(currentExecutorId)).filter(run => run.head === replacementCandidate)
    if (replacementRuns.length === 0) throw new Error('current executor did not produce native evidence at the candidate')
    const oldHelper = await nativeLineageFork(previousExecutorId)
    const newHelper = await nativeLineageFork(currentExecutorId)
    // Genuine prior formal-review participant of THIS issue, backed by the real
    // native passing test executed above. The ledger seed keeps it terminal so a
    // new legal review can be opened; Host lineage is still used for exclusion.
    const priorFormalReviewer = await ctx.sessionController.create({ workspaceId: freshWorkspace.id })
    const priorRun = currentRuns.at(-1)
    const priorRecord = reviewStore.start({
      space, intake: target, executionId: executionBefore.id, executorSessionId: previousExecutorId,
      worktreePath, branch: executionBefore.branch, baseCommit: executionBefore.baseCommit, requirements,
      reviewer: { sessionId: priorFormalReviewer.sessionId }, candidateCommit: freshCandidate,
    })
    const priorPassed = reviewStore.submitRound(priorRecord.id, {
      reviewerSessionId: priorFormalReviewer.sessionId,
      axes: Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(key => [key, { checked: true, evidence: `${key} checked against the original requirements and passing native test.` }])),
      findings: [], tests: [{ command: priorRun.command, exitCode: priorRun.exitCode, native: { sessionId: priorRun.sessionId, seq: priorRun.seq, head: priorRun.head, cwd: priorRun.cwd } }],
    })
    if (priorPassed.record.status !== 'passed' || priorPassed.round.verdict !== 'pass') throw new Error('prior formal review fixture did not pass with native evidence')
    const refusedReview = {}
    for (const [label, sessionId] of [['currentExecutor', currentExecutorId], ['formerExecutor', previousExecutorId], ['formerHelper', oldHelper.childId], ['currentHelper', newHelper.childId]]) {
      try {
        await startIndependentReview({ space, intake: target, executionStore, reviewStore, sessionController: ctx.sessionController, executionId: executionBefore.id, reviewer: { sessionId }, requirements })
        refusedReview[label] = { code: 'accepted', sessionId }
      } catch (error) {
        refusedReview[label] = { code: error.code, sessionId, message: String(error.message) }
      }
    }
    const legalReviewer = await ctx.sessionController.create({ workspaceId: freshWorkspace.id })
    const started = await startIndependentReview({
      space, intake: target, executionStore, reviewStore, sessionController: ctx.sessionController, executionId: executionBefore.id,
      reviewer: { sessionId: legalReviewer.sessionId }, requirements,
    })
    activeReviews.set(number, started.record.id)
    // A genuine legal review loop with three native-evidence rounds. Auto handoff
    // is deferred only for this fixture so the adjudicator refusals below occur
    // before the legal manual appointment; earlier scenarios still auto-arrange.
    scenarioState.suppressAuto = true
    try {
      const beforeLegal = await lastSeq(legalReviewer.sessionId)
      await ctx.sessionController.prompt({
        requestId: `eligibility-reviewer-${randomUUID()}`, sessionId: legalReviewer.sessionId, mode: 'queue',
        content: [{ type: 'text', text: tagTask(`reviewer-loop-${number}-5`, `REVIEWER-LOOP-TASK LOOP-SET:5 ${target.repoKey}#${number}：对该工单候选执行独立审查；每次未通过都交当前执行者修复并复审，直到循环停止。`) }],
      }, AbortSignal.timeout(30_000))
      await waitTurnEnd(legalReviewer.sessionId, beforeLegal, 420_000)
    } finally {
      scenarioState.suppressAuto = false
    }
    const formalReview = reviewStore.getById(started.record.id)
    if (formalReview.status !== 'adjudication-required' || formalReview.rounds.length !== 3) throw new Error(`eligibility legal reviewer did not work through three rounds: ${formalReview.status}/${formalReview.rounds.length}`)
    const formalReviewEvents = await readSessionEvents(ctx.sessionController, legalReviewer.sessionId, AbortSignal.timeout(30_000))
    const formalReviewToolCalls = formalReviewEvents.filter(event => event.type === 'tool/call').map(event => event.data?.name ?? null)
    if (!formalReviewToolCalls.includes('hive_review_submit')) throw new Error('legal reviewer did not call the review tool')
    if (adjudicationStore.getByReview(started.record.id)) throw new Error('eligibility loop unexpectedly auto-arranged adjudication')
    const priorReviewerHelper = await nativeLineageFork(priorFormalReviewer.sessionId)
    const refusedAdjudicator = {}
    for (const [label, sessionId] of [
      ['currentExecutor', currentExecutorId], ['formerExecutor', previousExecutorId], ['formerHelper', oldHelper.childId], ['currentHelper', newHelper.childId],
      ['priorFormalReviewer', priorFormalReviewer.sessionId], ['currentFormalReviewer', legalReviewer.sessionId], ['priorReviewerHelper', priorReviewerHelper.childId],
    ]) {
      try {
        await startAdjudication({ space, intake: target, executionStore, reviewStore, adjudicationStore, sessionController: ctx.sessionController, reviewId: started.record.id, adjudicator: { sessionId } })
        refusedAdjudicator[label] = { code: 'accepted', sessionId }
      } catch (error) {
        refusedAdjudicator[label] = { code: error.code, sessionId, message: String(error.message) }
      }
    }
    // The real reviewer of OTHER earlier issues is a qualified adjudicator here:
    // issue-local history must exclude without contaminating unrelated work.
    const legalAdjudicator = scenarioState.reviewer2
    if (!legalAdjudicator?.sessionId) throw new Error('unrelated-issue native reviewer is unavailable')
    const opened = await startAdjudication({ space, intake: target, executionStore, reviewStore, adjudicationStore, sessionController: ctx.sessionController, reviewId: started.record.id, adjudicator: { sessionId: legalAdjudicator.sessionId } })
    activeAdjudications.set(number, opened.record.id)
    const beforeAdjudicator = await lastSeq(legalAdjudicator.sessionId)
    await ctx.sessionController.prompt({
      requestId: `eligibility-adjudicator-${randomUUID()}`, sessionId: legalAdjudicator.sessionId, mode: 'queue',
      content: [{ type: 'text', text: tagTask(`adjudicate-${number}-undecidable`, `ADJUDICATOR-TASK ADJUDICATE:undecidable ${target.repoKey}#${number}：对照已核实的三轮审查台账与原生测试证据独立裁定。`) }],
    }, AbortSignal.timeout(30_000))
    await waitTurnEnd(legalAdjudicator.sessionId, beforeAdjudicator, 240_000)
    const concluded = adjudicationStore.getById(opened.record.id)
    const adjudicatorEvents = await readSessionEvents(ctx.sessionController, legalAdjudicator.sessionId, AbortSignal.timeout(30_000))
    const executionAfter = executionStore.getById(executionBefore.id)
    const rows = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null }))
    return {
      issueNumber: number, previousExecutorId, currentExecutorId,
      retainedSessionIds: [...new Set([executionBefore.originalSessionId, ...(executionAfter.sessions ?? []).map(item => item.sessionId)])],
      oldHelperId: oldHelper.childId, newHelperId: newHelper.childId,
      priorFormalReviewerId: priorFormalReviewer.sessionId, priorReviewerHelperId: priorReviewerHelper.childId,
      unrelatedReviewerId: legalAdjudicator.sessionId,
      freshCandidate: replacementCandidate, currentRuns: replacementRuns, refusedReview,
      legalReview: { sessionId: legalReviewer.sessionId, reviewId: started.record.id, final: formalReview, toolCalls: formalReviewToolCalls },
      refusedAdjudicator,
      legalAdjudication: { sessionId: legalAdjudicator.sessionId, adjudicationId: opened.record.id, final: concluded, toolCalls: adjudicatorEvents.filter(event => event.type === 'tool/call').map(event => event.data?.name ?? null) },
      rows, log: [...log],
    }
  }

  // #220: one already-qualified reviewer session reviews A completely, then B.
  // Both are real issues, executors, worktrees, candidates, requirements and
  // native test runs. Prior A content never belongs to B; repeated delivery is
  // idempotent, and B cannot submit before its own current-review briefing.
  async function continuityScenario() {
    if (secondIssueNumber === null) throw new Error('secondIssueNumber is required for the isolated continuity scenario')
    const issueA = issueNumber
    const issueB = secondIssueNumber
    const targetA = intakeFor(issueA)
    const targetB = intakeFor(issueB)
    const dispatchedA = await dispatchFor(issueA, {
      deliveryId: `continuity-delivery-${issueA}`, slotId: `slot-continuity-${issueA}`,
      instruction: tagTask(`candidate-${issueA}`, 'CANDIDATE-BROKEN：实现本工单需求并运行测试。'),
    })
    const dispatchedB = await dispatchFor(issueB, {
      deliveryId: `continuity-delivery-${issueB}`, slotId: `slot-continuity-${issueB}`,
      instruction: tagTask(`candidate-${issueB}`, 'CANDIDATE-BROKEN：实现本工单需求并运行测试。'),
    })
    const executionA = executionStore.getByIssue(targetA.repoKey, issueA)
    const executionB = executionStore.getByIssue(targetB.repoKey, issueB)
    for (const [label, execution, dispatched] of [['A', executionA, dispatchedA], ['B', executionB, dispatchedB]]) {
      if (!execution?.sessionId || execution.seats.at(-1)?.status !== 'released') throw new Error(`${label} executor is not settled`)
      if (execution.sessionId !== dispatched.sessionId) throw new Error(`${label} dispatch/execution session mismatch`)
    }
    if (executionA.sessionId === executionB.sessionId) throw new Error('A and B unexpectedly share an executor session')
    const workspace = ctx.workspaceRegistry.list().find(item => workspaceDirectory(ctx.workspaceRegistry, item) === executionA.worktreePath)
    if (!workspace) throw new Error('executor workspace is missing for continuity review')
    if (!scenarioState.continuityForeignReader) {
      const foreignDir = path.join(path.dirname(workspacePath), 'foreign-reader-workspace')
      fs.mkdirSync(foreignDir, { recursive: true })
      const foreignWorkspace = await ctx.workspaceRegistry.create(foreignDir, 'Foreign continuity reader workspace')
      scenarioState.continuityForeignReader = await ctx.sessionController.create({ workspaceId: foreignWorkspace.id })
    }
    if (!scenarioState.continuityReviewer) {
      scenarioState.continuityReviewer = await ctx.sessionController.create({ workspaceId: workspace.id })
      scenarioState.continuityReviewerCreateCount += 1
    }
    const reviewer = scenarioState.continuityReviewer
    const requirementsA = {
      source: targetA.url, title: `A · ${issueTitle}`,
      body: 'REQ-A-ALPHA：A 工单要求失败时保留原现场，不能擅加数量上限；测试必须断言既有行为。A 的结论只属于 A。',
    }
    const requirementsB = {
      source: targetB.url, title: `B · ${issueTitle}`,
      body: 'REQ-B-BETA：B 工单要求返回空值而不是抛错，必须删除自加的上限；测试必须断言 B 的当前候选。B 不继承 A 的意见或批准。',
    }
    const deliverBriefing = async (reviewId, { handoff = false } = {}) => {
      const deliveries = []
      const receipt = await deliverReviewBriefing({
        reviewStore, reviewId,
        deliver: async request => {
          deliveries.push({ deliveryId: request.deliveryId, sessionId: request.sessionId, instruction: request.instruction })
          try {
            const response = await ctx.sessionController.prompt({
              requestId: request.deliveryId, sessionId: request.sessionId, mode: 'queue',
              content: [{ type: 'text', text: handoff ? tagTask('handoff', request.instruction) : request.instruction }],
            }, AbortSignal.timeout(120_000))
            if (response?.accepted === true) return { sessionId: request.sessionId, outcome: 'accepted', detail: null }
            return { sessionId: request.sessionId, outcome: 'rejected', detail: 'native prompt accepted=false' }
          } catch (error) {
            if (await briefingSeen(request.sessionId, request.deliveryId).catch(() => false)) {
              return { sessionId: request.sessionId, outcome: 'observed', detail: 'native event confirmed after prompt error' }
            }
            return { sessionId: request.sessionId, outcome: 'unknown', detail: compact(error?.message ?? error, 500) }
          }
        },
      })
      return { receipt, deliverCalls: deliveries.length, deliveries }
    }

    const startedA = await startIndependentReview({
      space, intake: targetA, executionStore, reviewStore, sessionController: ctx.sessionController,
      executionId: executionA.id, reviewer: { sessionId: reviewer.sessionId }, requirements: requirementsA,
    })
    activeReviews.set(issueA, startedA.record.id)
    const beforeBriefA = await lastSeq(reviewer.sessionId)
    const briefA = await deliverBriefing(startedA.record.id)
    const duplicateBriefA = await deliverBriefing(startedA.record.id)
    await waitTurnEnd(reviewer.sessionId, beforeBriefA, 120_000)
    const beforeReviewerA = await lastSeq(reviewer.sessionId)
    await ctx.sessionController.prompt({
      requestId: `continuity-reviewer-a-${randomUUID()}`, sessionId: reviewer.sessionId, mode: 'queue',
      content: [{ type: 'text', text: `REVIEWER-TASK ${targetA.repoKey}#${issueA}：只按 A 的原始需求独立审查当前候选；未通过交原执行者修复，再复审新候选。` }],
    }, AbortSignal.timeout(30_000))
    await waitTurnEnd(reviewer.sessionId, beforeReviewerA, 300_000)
    const finalA = reviewStore.getById(startedA.record.id)
    if (finalA.status !== 'passed') throw new Error(`A review did not complete as passed: ${finalA.status}`)

    const startedB = await startIndependentReview({
      space, intake: targetB, executionStore, reviewStore, sessionController: ctx.sessionController,
      executionId: executionB.id, reviewer: { sessionId: reviewer.sessionId }, requirements: requirementsB,
    })
    activeReviews.set(issueB, startedB.record.id)
    let unboundBeforeB = null
    try {
      await submitReviewRound({
        reviewStore, reviewId: startedB.record.id, reviewerSessionId: reviewer.sessionId,
        axes: {}, findings: [], tests: [], nativeTestRuns: [],
      })
      unboundBeforeB = { rejected: false }
    } catch (error) {
      unboundBeforeB = { rejected: true, code: error.code ?? null, message: compact(error.message, 800) }
    }
    // The deterministic stub keys off the LAST user text; tag B's briefing as a
    // silent handoff so it does not replay A's earlier REVIEWER-TASK instruction.
    const beforeBriefB = await lastSeq(reviewer.sessionId)
    const briefB = await deliverBriefing(startedB.record.id, { handoff: true })
    const duplicateBriefB = await deliverBriefing(startedB.record.id, { handoff: true })
    await waitTurnEnd(reviewer.sessionId, beforeBriefB, 120_000)
    // Each new candidate round gets its own fresh briefing and native turn.
    // The deterministic stub cannot pause mid-turn, so a new token turn per
    // round lets round N's briefing be consumed before round N+1 is submitted.
    const roundBriefings = [{ round: 1, briefing: briefB, duplicateBriefing: duplicateBriefB }]
    for (let set = 5; set <= 8; set += 1) {
      if (set > 5) {
        const beforeRoundBrief = await lastSeq(reviewer.sessionId)
        const current = await deliverBriefing(startedB.record.id, { handoff: true })
        const duplicate = await deliverBriefing(startedB.record.id, { handoff: true })
        await waitTurnEnd(reviewer.sessionId, beforeRoundBrief, 120_000)
        roundBriefings.push({ round: set - 4, briefing: current, duplicateBriefing: duplicate })
      }
      const beforeReviewerB = await lastSeq(reviewer.sessionId)
      await ctx.sessionController.prompt({
        requestId: `continuity-reviewer-b-${set}-${randomUUID()}`, sessionId: reviewer.sessionId, mode: 'queue',
        content: [{ type: 'text', text: tagTask(`reviewer-loop-${issueB}-${set}`, `REVIEWER-LOOP-TASK LOOP-SET:${set} ${targetB.repoKey}#${issueB}：切换为 B 的原始需求与当前候选独立审查；每次未通过交原执行者修复并复审，直到循环停止。`) }],
      }, AbortSignal.timeout(30_000))
      await waitTurnEnd(reviewer.sessionId, beforeReviewerB, 480_000)
    }
    const finalB = reviewStore.getById(startedB.record.id)

    const events = await readSessionEvents(ctx.sessionController, reviewer.sessionId, AbortSignal.timeout(30_000))
    const rpcIdCounts = {}
    for (const event of events) {
      if (event.type !== 'user/message') continue
      const rpcId = event.data?.source?.rpcId
      if (typeof rpcId === 'string') rpcIdCounts[rpcId] = (rpcIdCounts[rpcId] ?? 0) + 1
    }
    const rows = (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, origin: item.origin ?? null, cwd: item.cwd ?? null }))
    const readA = readReviewOutcome(reviewStore, { reviewId: startedA.record.id })
    const readB = readReviewOutcome(reviewStore, { reviewId: startedB.record.id })
    let mismatch = null
    try {
      readReviewOutcome(reviewStore, { reviewId: startedA.record.id, repoKey: targetB.repoKey, number: issueB })
      mismatch = { rejected: false }
    } catch (error) {
      mismatch = { rejected: true, code: error.code ?? null }
    }
    return {
      issueA, issueB,
      reviewerSessionId: reviewer.sessionId, reviewerCreateCount: scenarioState.continuityReviewerCreateCount,
      foreignReaderSessionId: scenarioState.continuityForeignReader.sessionId,
      executions: {
        A: { sessionId: executionA.sessionId, worktreePath: executionA.worktreePath, branch: executionA.branch },
        B: { sessionId: executionB.sessionId, worktreePath: executionB.worktreePath, branch: executionB.branch },
      },
      A: {
        reviewId: startedA.record.id, initialCandidate: startedA.record.currentCandidate.commit,
        initialIndependence: startedA.independence, initialContinuity: startedA.continuity,
        requirements: requirementsA, briefing: briefA, duplicateBriefing: duplicateBriefA,
        final: finalA, readback: readA, continuity: reviewerContinuity(reviewStore, finalA),
      },
      B: {
        reviewId: startedB.record.id, initialCandidate: startedB.record.currentCandidate.commit,
        initialIndependence: startedB.independence, initialContinuity: startedB.continuity,
        requirements: requirementsB, unboundBeforeBriefing: unboundBeforeB,
        briefing: briefB, duplicateBriefing: duplicateBriefB,
        roundBriefings,
        final: finalB, readback: readB, continuity: reviewerContinuity(reviewStore, finalB),
      },
      byIssue: {
        A: readReviewOutcome(reviewStore, { repoKey: targetA.repoKey, number: issueA }),
        B: readReviewOutcome(reviewStore, { repoKey: targetB.repoKey, number: issueB }),
      },
      mismatch,
      reviewerEvents: {
        endSeq: events.at(-1)?.seq ?? 0,
        userRpcCounts: rpcIdCounts,
        toolCalls: events.filter(event => event.type === 'tool/call').map(event => event.data?.name ?? null),
        toolErrors: events.filter(event => event.type === 'tool/result' && event.data?.message?.isError === true).map(event => ({ seq: event.seq, toolCallId: event.data?.message?.toolCallId ?? null, text: compact(textOfContent(event.data?.message?.content), 800) })),
        briefingBoundaries: briefA.deliveries.concat(briefB.deliveries).map(item => ({ deliveryId: item.deliveryId, hasBoundary: /\[HIVE-REVIEW-CONTEXT review=/.test(item.instruction) })),
      },
      rows, log: [...log],
    }
  }


  async function reconciliationScenario() {
    const rowsOf = async () => (await ctx.sessionController.list({}, AbortSignal.timeout(20_000))).items.map(item => item.sessionId).sort()
    const beforeRows = await rowsOf()
    const before = adjudicationStore.list().map(item => ({ id: item.id, status: item.status, adjudicatorSessionId: item.adjudicator.sessionId, briefings: item.briefings?.length ?? 0 }))
    const result = await adjudicationCoordinator.resumePending()
    const afterRows = await rowsOf()
    const after = adjudicationStore.list().map(item => ({ id: item.id, status: item.status, adjudicatorSessionId: item.adjudicator.sessionId, briefings: item.briefings?.length ?? 0 }))
    return { result, beforeRows, afterRows, before, after }
  }

  const controlToken = typeof config.controlToken === 'string' && config.controlToken !== '' ? config.controlToken : randomUUID()
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['x-hive-probe-token'] !== controlToken) { sendJson(res, 401, { error: 'unauthorized' }); return }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/status') {
        const record = executionStore.getByIssue(intake.repoKey, intake.number) ?? null
        const rows = await ctx.sessionController.list({}, AbortSignal.timeout(20_000))
        sendJson(res, 200, {
          ok: true, pid: process.pid, dshHome: process.env.DSH_HOME ?? null, workspacePath, issueKey: `${intake.repoKey}#${intake.number}`,
          record, rows: rows.items.map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId ?? null, origin: item.origin ?? null, cwd: item.cwd ?? null, running: item.running })),
          reviews: reviewStore.list(), adjudications: adjudicationStore.list(), log: [...log],
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        sendJson(res, 200, await readSessionEvents(ctx.sessionController, sessionId, AbortSignal.timeout(30_000)))
        return
      }
      if (req.method === 'POST' && url.pathname === '/dispatch') { sendJson(res, 200, await dispatch(await readJsonBody(req))); return }
      if (req.method === 'POST' && url.pathname === '/review/start') { sendJson(res, 200, await startReviewScenario()); return }
      if (req.method === 'POST' && url.pathname === '/review/continuity') { sendJson(res, 200, await continuityScenario()); return }
      if (req.method === 'POST' && url.pathname === '/review/read') {
        const body = await readJsonBody(req)
        const agent = ctx.get('agents')?.get(body.sessionId) ?? ctx.agents?.get(body.sessionId)
        const definition = ctx.tools.get('hive_read_review')
        if (!agent || !definition) { sendJson(res, 200, { ok: false, code: 'READ_CALLER_UNAVAILABLE', message: 'no live native agent or registered hive_read_review definition' }); return }
        try {
          const value = await definition.execute(body.args ?? {}, { agent, signal: AbortSignal.timeout(30_000) })
          sendJson(res, 200, { ok: true, value })
        } catch (error) {
          sendJson(res, 200, { ok: false, code: error?.code ?? null, message: compact(error?.message ?? error, 800) })
        }
        return
      }
      if (req.method === 'POST' && url.pathname === '/review/repeat-fix') {
        const record = reviewStore.getById(activeReviews.get(issueNumber))
        const settledRound = record.rounds.find(round => round.fixRequest)
        let deliverCalled = false
        const result = await requestExecutorFix({
          reviewStore, reviewId: record.id, deliveryId: settledRound.fixRequest.deliveryId,
          deliver: async () => { deliverCalled = true; throw new Error('a settled delivery must not be sent again') },
        })
        sendJson(res, 200, { resent: result.resent, deliverCalled, fixRequest: result.fixRequest })
        return
      }
      if (req.method === 'POST' && url.pathname === '/adjudication/run') { sendJson(res, 200, await adjudicationScenario({ conclusion: 'misjudged', reviewRound: 1, issue: issueNumber })); return }
      if (req.method === 'POST' && url.pathname === '/adjudication/return-fix') { sendJson(res, 200, await adjudicationScenario({ conclusion: 'missed-fix', reviewRound: 2, issue: issueNumber })); return }
      if (req.method === 'POST' && url.pathname === '/adjudication/infeasible') { sendJson(res, 200, await adjudicationScenario({ conclusion: 'infeasible', reviewRound: 3, issue: issueNumber })); return }
      if (req.method === 'POST' && url.pathname === '/adjudication/ambiguous') {
        // 需求歧义必须使用独立已登记合成工单：同工单上 escalated 不再允许重新开审。
        if (secondIssueNumber === null) { sendJson(res, 500, { error: 'secondIssueNumber is required for the isolated ambiguous scenario' }); return }
        sendJson(res, 200, await adjudicationScenario({ conclusion: 'ambiguous', reviewRound: 1, issue: secondIssueNumber }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/eligibility/run') { sendJson(res, 200, await eligibilityScenario()); return }
      if (req.method === 'POST' && url.pathname === '/adjudication/reconcile') {
        sendJson(res, 200, await reconciliationScenario())
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      ctx.logger.warn(`hive-review-probe: ${error?.stack ?? error}`)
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
      ctx.logger.info(`hive-review-probe: control server listening on 127.0.0.1:${address.port}`)
    }
    server.on('listening', onListening)
    return () => { server.off('listening', onListening); server.close() }
  })
}
