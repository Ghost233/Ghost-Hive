// Targeted repeatable assertions for sanitizeText / sanitizeEvidence.
// Uses synthetic placeholder markers only (no real credentials).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  sanitizeText,
  sanitizeEvidence,
  classifyStartReviewOutcome,
  summarizeDevSeedBashResults,
  summarizeReviewState,
  writeReviewFailureFile,
  runReviewAdjudicationChecks,
} from './277-review-host.mjs'

const MARKER = 'fixtureOnlyTestMarker'

test('sanitizeEvidence redacts exact sensitive object keys across nesting, arrays, case, hyphen, and underscore', () => {
  const input = {
    nested: [
      {
        authorization: MARKER,
        api_key: MARKER,
        'x-probe-token': MARKER,
        token: MARKER,
      },
      {
        Authorization: { scheme: 'fixture', value: MARKER },
        'API-KEY': [MARKER, 'secondary-fixture-value'],
        apiKey: 123456,
        X_PROBE_TOKEN: true,
        access_token: MARKER,
        'access-token': MARKER,
        mockKey: MARKER,
        PASSWORD: MARKER,
        client_secret: MARKER,
      },
    ],
    hasToken: true,
    has_token: false,
    'has-token': true,
    hasApiKey: false,
    hasAuthorization: true,
    queryToken: 0,
    ghToken: 0,
    tokenCount: 2,
    authOk: true,
    authorized: true,
    mergeAuthorized: false,
    releaseAuthorized: false,
    deep: [{ ok: true, token: { raw: MARKER, nested: [MARKER] } }],
  }

  const out = sanitizeEvidence(input)
  const serialized = JSON.stringify(out)

  assert.equal(out.nested[0].authorization, '[REDACTED]')
  assert.equal(out.nested[0].api_key, '[REDACTED]')
  assert.equal(out.nested[0]['x-probe-token'], '[REDACTED]')
  assert.equal(out.nested[0].token, '[REDACTED]')

  assert.equal(out.nested[1].Authorization, '[REDACTED]')
  assert.equal(out.nested[1]['API-KEY'], '[REDACTED]')
  assert.equal(out.nested[1].apiKey, '[REDACTED]')
  assert.equal(out.nested[1].X_PROBE_TOKEN, '[REDACTED]')
  assert.equal(out.nested[1].access_token, '[REDACTED]')
  assert.equal(out.nested[1]['access-token'], '[REDACTED]')
  assert.equal(out.nested[1].mockKey, '[REDACTED]')
  assert.equal(out.nested[1].PASSWORD, '[REDACTED]')
  assert.equal(out.nested[1].client_secret, '[REDACTED]')

  assert.equal(out.deep[0].ok, true)
  assert.equal(out.deep[0].token, '[REDACTED]')

  // Non-sensitive status booleans and counters must remain untouched.
  assert.equal(out.hasToken, true)
  assert.equal(out.has_token, false)
  assert.equal(out['has-token'], true)
  assert.equal(out.hasApiKey, false)
  assert.equal(out.hasAuthorization, true)
  assert.equal(out.queryToken, 0)
  assert.equal(out.ghToken, 0)
  assert.equal(out.tokenCount, 2)
  assert.equal(out.authOk, true)
  assert.equal(out.authorized, true)
  assert.equal(out.mergeAuthorized, false)
  assert.equal(out.releaseAuthorized, false)

  assert.ok(!serialized.includes(MARKER), 'sensitive marker leaked in sanitized output')
  assert.ok(!serialized.includes('secondary-fixture-value'), 'nested sensitive array leaked')
  assert.ok(!serialized.includes('123456'), 'numeric sensitive value leaked')
})

test('sanitizeText and sanitizeEvidence redact URL query tokens, Bearer, and local paths in nested values', () => {
  const input = {
    url: `http://127.0.0.1:41234/?token=${MARKER}&api_key=fixtureKeyVal&access_token=fixtureAccessVal`,
    header: `Bearer ${MARKER}`,
    paths: [
      '/private/var/folders/xx/yy/T/hive-fixture-99/state.json',
      '/var/folders/xx/yy/T/hive-fixture-99/log.txt',
      '/tmp/fixture-run-42/work',
      '/Users/fixtureuser/repo/file.mjs',
      '/home/fixtureuser/project/file.mjs',
    ],
    note: `nested err at /Users/fixtureuser/custom with x-probe-token=${MARKER} and Bearer ${MARKER}`,
    nestedKeys: {
      '/Users/fixtureuser/key': 'ok',
    },
  }

  const out = sanitizeEvidence(input, { tempDir: '/tmp/fixture-run-42', homeDir: '/Users/fixtureuser' })
  const serialized = JSON.stringify(out)

  assert.ok(!serialized.includes(MARKER), 'marker leaked in URL/Bearer/header text')
  assert.ok(!serialized.includes('fixtureKeyVal'), 'URL api_key leaked')
  assert.ok(!serialized.includes('fixtureAccessVal'), 'URL access_token leaked')
  assert.ok(!serialized.includes('/var/folders/'), 'macOS temp dir leaked')
  assert.ok(!serialized.includes('/tmp/fixture-run-42'), 'tempDir leaked')
  assert.ok(!serialized.includes('/Users/fixtureuser'), 'macOS homeDir leaked')
  assert.ok(!serialized.includes('/home/fixtureuser'), 'Linux homeDir leaked')
  assert.ok(out.url.includes('token=[REDACTED]'))
  assert.ok(out.url.includes('api_key=[REDACTED]'))
  assert.ok(out.url.includes('access_token=[REDACTED]'))
  assert.equal(out.header, 'Bearer [REDACTED]')
  assert.equal(out.paths[0], '<TEMP>')
  assert.equal(out.paths[1], '<TEMP>')
  assert.equal(out.paths[2], '<TEMP>/work')
  assert.equal(out.paths[3], '<HOME>/repo/file.mjs')
  assert.equal(out.paths[4], '<HOME>/project/file.mjs')
  assert.equal(out.nestedKeys['<HOME>/key'], 'ok')
  assert.equal(sanitizeText('plain status ok'), 'plain status ok')
})

test('classifyStartReviewOutcome enforces formal self-review and lineage-fork wording and error codes', () => {
  const devId = 'session-dev-1'
  const forkId = 'session-fork-1'

  const selfMsg = `Error: 审查者 ${devId} 是现任开发者 ${devId}，不能独立审查。`
  const selfPrevMsg = `Error: 审查者 ${devId} 是历任开发者 ${devId}，不能独立审查。`
  const forkMsg = `Error: 审查者 ${forkId} 位于现任开发者 ${devId} 的血缘中（临时子代理或同一会话链），不能独立审查。`
  const forkPrevMsg = `Error: 审查者 ${forkId} 位于历任开发者 ${devId} 的血缘中（临时子代理或同一会话链），不能独立审查。`

  // Formal message without exposed code (as rendered by dsh-tools for ReviewError).
  const selfRendered = classifyStartReviewOutcome({ isError: true, content: [{ type: 'text', text: selfMsg }] }, { kind: 'self', candidateId: devId, devSessionId: devId })
  assert.equal(selfRendered.rejected, true)
  assert.equal(selfRendered.reasonMatched, true)
  assert.equal(selfRendered.observedErrorCode, null)
  assert.equal(selfRendered.codeSource, 'absent')
  assert.equal(selfRendered.outcome, 'independence-rejected')

  // Formal message with explicit REVIEWER_NOT_INDEPENDENT code.
  const selfWithCode = classifyStartReviewOutcome({ isError: true, code: 'REVIEWER_NOT_INDEPENDENT', content: [{ type: 'text', text: selfPrevMsg }] }, { kind: 'self', candidateId: devId, devSessionId: devId })
  assert.equal(selfWithCode.rejected, true)
  assert.equal(selfWithCode.observedErrorCode, 'REVIEWER_NOT_INDEPENDENT')
  assert.equal(selfWithCode.codeSource, 'res.code')

  // Lineage fork formal wording (both current and former developer labels).
  const forkRendered = classifyStartReviewOutcome({ isError: true, error: { info: { code: 'REVIEWER_NOT_INDEPENDENT' }, message: forkMsg } }, { kind: 'lineage-fork', candidateId: forkId, devSessionId: devId })
  assert.equal(forkRendered.rejected, true)
  assert.equal(forkRendered.observedErrorCode, 'REVIEWER_NOT_INDEPENDENT')
  assert.equal(forkRendered.codeSource, 'res.error.info.code')
  const forkPrev = classifyStartReviewOutcome({ isError: true, content: [{ type: 'text', text: forkPrevMsg }] }, { kind: 'lineage-fork', candidateId: forkId, devSessionId: devId })
  assert.equal(forkPrev.rejected, true)

  // Cross-kind mismatch must fail.
  assert.equal(classifyStartReviewOutcome({ isError: true, content: [{ type: 'text', text: selfMsg }] }, { kind: 'lineage-fork', candidateId: forkId, devSessionId: devId }).rejected, false)
  assert.equal(classifyStartReviewOutcome({ isError: true, content: [{ type: 'text', text: forkMsg }] }, { kind: 'self', candidateId: devId, devSessionId: devId }).rejected, false)

  // Wrong formal code must fail even if wording looks similar.
  const wrongCode = classifyStartReviewOutcome({ isError: true, code: 'REVIEWER_WORKSPACE_MISMATCH', content: [{ type: 'text', text: selfMsg }] }, { kind: 'self', candidateId: devId, devSessionId: devId })
  assert.equal(wrongCode.rejected, false)
  assert.equal(wrongCode.outcome, 'tool-error')

  // Queued response must never be treated as rejected.
  const queued = classifyStartReviewOutcome({ isError: false, content: [{ type: 'text', text: '独立审查已登记全局队列（workKey=review:r#1），尚未投递给审查者。' }] }, { kind: 'self', candidateId: devId, devSessionId: devId })
  assert.equal(queued.queued, true)
  assert.equal(queued.rejected, false)
  assert.equal(queued.outcome, 'queued')

  // Output schema error and workspace mismatch must never be treated as independence rejection.
  const schemaErr = classifyStartReviewOutcome({ isError: true, content: [{ type: 'text', text: 'Error: tool "hive_start_issue_review" returned invalid output: "value.record" must be an object' }] }, { kind: 'self', candidateId: devId, devSessionId: devId })
  assert.equal(schemaErr.hitOutputSchemaError, true)
  assert.equal(schemaErr.rejected, false)
  assert.equal(schemaErr.outcome, 'output-schema-error')

  const wsMismatch = classifyStartReviewOutcome({ isError: true, content: [{ type: 'text', text: 'Error: 审查者会话不在该工单绑定的工作区，未发送需求与候选。' }] }, { kind: 'self', candidateId: devId, devSessionId: devId })
  assert.equal(wsMismatch.rejected, false)
  assert.equal(wsMismatch.outcome, 'tool-error')

  // Long prefix (>300 chars) still matches exact formal wording while bounding detail to 300 chars.
  const longPrefix = 'x'.repeat(320) + ' '
  const longMatch = classifyStartReviewOutcome({ isError: true, content: [{ type: 'text', text: longPrefix + selfMsg }] }, { kind: 'self', candidateId: devId, devSessionId: devId })
  assert.equal(longMatch.rejected, true)
  assert.equal(longMatch.detail.length, 300)
})

test('summarizeDevSeedBashResults, summarizeReviewState, and writeReviewFailureFile keep whitelist only and redact', t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-277-sanitize-'))
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

  const rawPreview = `raw output token=${MARKER} at ${tempRoot}/secret.txt`
  const summarizedBash = summarizeDevSeedBashResults([
    { seq: 1, name: 'bash', isError: true, preview: 'SandboxUnavailableError: SANDBOX_UNAVAILABLE ' + rawPreview },
    { seq: 2, name: 'bash', isError: false, preview: rawPreview },
  ])
  assert.deepEqual(summarizedBash, [
    { seq: 1, name: 'bash', isError: true, resultKind: 'SANDBOX_UNAVAILABLE' },
    { seq: 2, name: 'bash', isError: false, resultKind: 'present' },
  ])
  assert.ok(!JSON.stringify(summarizedBash).includes(MARKER))

  const summarizedState = summarizeReviewState({
    reviews: [{ id: 'r1', status: 'in-review', currentCandidate: { commit: 'abc' }, reviewer: { sessionId: 'rev-1' }, rounds: [{ raw: MARKER }], mergeAuthorized: false, briefings: [{ text: MARKER }] }],
    adjudications: [],
    pool: { capacity: 1, active: ['r1'], entries: [{ workKey: 'review:x#1', kind: 'initial-review', status: 'queued', auto: true, deferred: true, deferReasonCode: 'CANDIDATE_UNCHANGED', payload: { raw: MARKER } }] },
  })
  assert.ok(!JSON.stringify(summarizedState).includes(MARKER))
  assert.equal(summarizedState.pool.entries[0].auto, true)
  assert.equal(summarizedState.pool.entries[0].deferReasonCode, 'CANDIDATE_UNCHANGED')

  const failPath = path.join(tempRoot, '277-review-host-failure.json')
  fs.writeFileSync(failPath, JSON.stringify({ stale: true, firstBlocker: { code: 'OLD_SANDBOX_ERROR' } }))
  writeReviewFailureFile(failPath, {
    schemaVersion: 1,
    runId: 'run-new',
    startedAt: '2026-12-29T11:00:00.000Z',
    generatedAt: '2026-12-29T11:01:00.000Z',
    passed: false,
    status: 'blocked',
    head: 'head-new',
    productCandidate: 'prod-new',
    firstBlocker: { stage: 'phase7-2-self-review-negative', code: 'SELF_REVIEW_NOT_REJECTED', message: rawPreview },
  }, { tempDir: tempRoot })
  const written = JSON.parse(fs.readFileSync(failPath, 'utf8'))
  assert.equal(written.stale, undefined)
  assert.equal(written.runId, 'run-new')
  assert.equal(written.head, 'head-new')
  assert.equal(written.productCandidate, 'prod-new')
  assert.equal(written.firstBlocker.code, 'SELF_REVIEW_NOT_REJECTED')
  assert.ok(!JSON.stringify(written).includes(MARKER))
  assert.ok(!JSON.stringify(written).includes(tempRoot))
})

test('runReviewAdjudicationChecks overwrites stale failure file on self-review assertion failure', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-277-early-stop-'))
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

  const wt = path.join(tempRoot, 'wt')
  fs.mkdirSync(wt, { recursive: true })
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' }
  execFileSync('git', ['init', '-b', 'issue/12'], { cwd: wt, env: gitEnv })
  fs.writeFileSync(path.join(wt, 'a.txt'), 'base\n')
  execFileSync('git', ['add', '.'], { cwd: wt, env: gitEnv })
  execFileSync('git', ['commit', '-m', 'base'], { cwd: wt, env: gitEnv })

  const ghStatePath = path.join(tempRoot, 'gh-state.json')
  const ghLogPath = path.join(tempRoot, 'gh-log.jsonl')
  const mockLog = path.join(tempRoot, 'mock-log.jsonl')
  fs.writeFileSync(ghStatePath, JSON.stringify({ commentsByIssue: { '12': [] } }))
  fs.writeFileSync(ghLogPath, '')
  fs.writeFileSync(mockLog, '')

  const reviewEvidenceFile = path.join(tempRoot, '277-review-host-evidence.json')
  const reviewFailureFile = path.join(tempRoot, '277-review-host-failure.json')
  fs.writeFileSync(reviewFailureFile, JSON.stringify({ passed: false, firstBlocker: { code: 'NESTED_SANDBOX_UNAVAILABLE' }, runId: 'stale-run' }))

  let callbackInfo = null
  const evidence = {
    runId: 'run-fresh-self-fail',
    startedAt: '2026-12-29T11:30:00.000Z',
    head: '7efd6ef683ca4786258fc8ecfd4a4feb24ae0f8ad662834b17237116f46f043a',
    productCandidate: '7efd6ef683ca4786258fc8ecfd4a4feb24ae0f8ad662834b17237116f46f043a',
    versions: { nodeVersion: process.version },
    phases: {},
  }

  await assert.rejects(() => runReviewAdjudicationChecks({
    api: async (_fixture, method, pathname) => {
      if (pathname === '/review-state') return { reviews: [], adjudications: [], pool: { capacity: 1, active: [], entries: [] } }
      if (pathname === '/review-prompt') {
        fs.writeFileSync(path.join(wt, 'c1.txt'), 'c1\n')
        execFileSync('git', ['add', '.'], { cwd: wt, env: gitEnv })
        execFileSync('git', ['commit', '-m', 'c1'], { cwd: wt, env: gitEnv })
        return { accepted: true }
      }
      if (pathname === '/session-bash-results') return { results: [{ seq: 1, name: 'bash', isError: false, preview: `raw=${MARKER}` }] }
      if (pathname === '/create-workspace-session') return { sessionId: 'rev-session' }
      throw new Error('unexpected api: ' + method + ' ' + pathname)
    },
    fixture: {},
    direct: async (_sid, toolName) => {
      assert.equal(toolName, 'hive_start_issue_review')
      return { isError: false, content: [{ type: 'text', text: '独立审查已登记全局队列（workKey=review:r#12），尚未投递给审查者。' }] }
    },
    loadGroup: async () => {},
    waitIdle: async () => {},
    waitUntil: async () => { throw new Error('unexpected waitUntil') },
    toolTextOf: () => '',
    getState: async () => ({ executions: [{ sessionId: 'dev-1', worktreePath: wt, branch: 'issue/12' }] }),
    getTurnCounts: async () => ({ humanUserMessages: 1, scriptReviewTriggers: 1 }),
    getGates: async () => ({ held: [] }),
    openGate: async () => {},
    ghStatePath,
    ghLogPath,
    mockLog,
    mgr: { sessionId: 'mgr-1' },
    p1: { sessionId: 'p1-1' },
    devSessionId: 'dev-1',
    issueRef: 'acme/repo#12',
    issueNumber: 12,
    readJson: p => JSON.parse(fs.readFileSync(p, 'utf8')),
    readJsonl: () => [],
    recordPhase: () => {},
    evidence,
    reviewEvidenceFile,
    reviewFailureFile,
    onReviewFailure: info => { callbackInfo = info },
    tempDir: tempRoot,
  }))

  const fresh = JSON.parse(fs.readFileSync(reviewFailureFile, 'utf8'))
  assert.equal(fresh.runId, 'run-fresh-self-fail')
  assert.equal(fresh.startedAt, '2026-12-29T11:30:00.000Z')
  assert.equal(fresh.head, evidence.head)
  assert.equal(fresh.productCandidate, evidence.productCandidate)
  assert.equal(fresh.c1Moved, true)
  assert.equal(fresh.firstBlocker.stage, 'phase7-2-self-review-negative')
  assert.equal(fresh.firstBlocker.code, 'SELF_REVIEW_NOT_REJECTED')
  assert.equal(fresh.negativeChecks.selfReviewRejected.queued, true)
  assert.equal(fresh.negativeChecks.selfReviewRejected.rejected, false)
  assert.equal(fresh.devSeedBashResults[0].resultKind, 'present')
  assert.equal(fresh.devSeedBashResults[0].preview, undefined)
  assert.ok(!JSON.stringify(fresh).includes(MARKER))
  assert.ok(!JSON.stringify(fresh).includes(tempRoot))
  assert.equal(callbackInfo.firstBlocker.code, 'SELF_REVIEW_NOT_REJECTED')
})
