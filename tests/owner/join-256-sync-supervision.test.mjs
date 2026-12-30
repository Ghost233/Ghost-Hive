import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { openParticipationStore } from '../../plugin/dsh-ghost-hive/lib/participation.js'
import { prepareIssuePlan, parseIssuePlan, planSyncWorkKey } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { executeExecutorSplitIssue } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { executeOwnerConvert } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { evaluateCompleteHandover, isSummaryIntake } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'
import { evaluateIssuePlanContinuation } from '../../plugin/dsh-ghost-hive/lib/supervision/plan-continuation.js'
import { classifyHandoffOmission } from '../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'
import { supervisionTargetState } from '../../plugin/dsh-ghost-hive/lib/supervisor.js'
import { createSupervisionService } from '../../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'

const OWNER = 'acme-org'
const REPO = 'service-alpha'
const REPO_KEY = 'github.com/' + OWNER + '/' + REPO
const MAIN_SESSION = 'session-main-1'
const OWNER_SESSION = 'session-owner-1'
const EXEC_SESSION = 'session-exec-1'
const PARENT_REF = OWNER + '/' + REPO + '#50'
const refOf = n => parseIssueReference(OWNER + '/' + REPO + '#' + n)
const keyOf = n => REPO_KEY + '#' + n
const agentOf = (sid, cwd = '/repo/service-alpha') => ({
  session: { id: sid, header: { id: sid, cwd }, readEvents: async () => [] },
  model: { current: () => ({ provider: 'mock', model: 'mock' }) },
})

function makeSplitMarker(parentKey, stepId, dedupeKey, depth = 1) {
  return '<!-- ghost-hive-executor-split v1 parent=' + parentKey + ' step=' + stepId + ' key=' + dedupeKey + ' depth=' + depth + ' -->'
}

function makePlanResult(number, steps) {
  const ref = refOf(number)
  const prepared = prepareIssuePlan(ref, { goal: '实现服务适配', steps })
  const parsed = parseIssuePlan(prepared.markdown, ref.key)
  return {
    status: 'unique',
    comment: { rawId: 101, url: ref.url + '#issuecomment-101', author: 'alice', body: prepared.markdown, digest: prepared.digest },
    plan: parsed,
  }
}

const FAKE_GH_LINES = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  'const stateFile = process.env.HIVE_FAKE_GH_STATE',
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const save = () => { const tmp = stateFile + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state, null, 2)); fs.renameSync(tmp, stateFile) }",
  'const argVal = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined }',
  'const fieldVal = (prefix) => { const hit = args.find(v => v.startsWith(prefix)); return hit ? hit.slice(prefix.length) : undefined }',
  'const issueByNum = (n) => state.issues[String(n)]',
  "const linkedNode = (iss) => ({ number: iss.number, title: iss.title, state: iss.state, url: iss.url, repository: { nameWithOwner: state.owner + '/' + state.repo } })",
  "const out = (obj) => { process.stdout.write(JSON.stringify(obj) + '\\n'); process.exit(0) }",
  "if (args[0] !== 'api' || args.includes('PATCH') || args.includes('POST') || args.includes('graphql')) { state.calls.push(args.slice(0, 4)); save() }",
  "if (args[0] === 'issue' && args[1] === 'edit') { state.bodyEdits += 1; save(); process.exit(9) }",
  "if (args[0] === 'api' && args.includes('user')) { process.stdout.write(state.viewer + '\\n'); process.exit(0) }",
  "if (args[0] === 'issue' && args[1] === 'view') {",
  '  const num = Number(args[2])',
  '  if (Array.isArray(state.failViewIssues) && state.failViewIssues.includes(num)) { process.stderr.write("simulated read failure\\n"); process.exit(1) }',
  '  const iss = issueByNum(num)',
  "  if (!iss) { process.stderr.write('not found\\n'); process.exit(1) }",
  '  const subs = (iss.subIssues || []).map(n => issueByNum(n)).filter(Boolean).map(linkedNode)',
  '  const blocked = (iss.blockedBy || []).map(n => issueByNum(n)).filter(Boolean).map(linkedNode)',
  '  const parent = iss.parent ? issueByNum(iss.parent) : null',
  '  const truncatedNoCursor = state.truncateSubIssuesNoCursor === num',
  '  out({',
  '    number: iss.number, title: iss.title, body: iss.body, state: iss.state, stateReason: null,',
  '    labels: iss.labels || [], url: iss.url, author: { login: iss.author || state.viewer },',
  '    createdAt: iss.createdAt, updatedAt: iss.updatedAt, closedAt: null,',
  '    subIssues: { nodes: subs, totalCount: truncatedNoCursor ? subs.length + 1 : subs.length, pageInfo: { hasNextPage: truncatedNoCursor, endCursor: null } },',
  '    parent: parent ? linkedNode(parent) : null,',
  '    blockedBy: { nodes: blocked, totalCount: blocked.length, pageInfo: { hasNextPage: false, endCursor: null } },',
  '    closedByPullRequestsReferences: [],',
  '  })',
  '}',
  "if (args[0] === 'issue' && args[1] === 'create') {",
  "  const title = argVal('--title') || ''",
  "  const body = argVal('--body') || ''",
  '  const num = state.nextIssue++',
  "  const url = 'https://github.com/' + state.owner + '/' + state.repo + '/issues/' + num",
  '  state.issues[String(num)] = {',
  "    id: 'ISSUE_NODE_' + num, number: num, title, body, state: 'OPEN', url,",
  "    author: state.viewer, labels: [], createdAt: '2026-12-29T05:00:00Z', updatedAt: '2026-12-29T05:00:00Z',",
  '    parent: null, subIssues: [], blockedBy: [], comments: [],',
  '  }',
  '  state.createdIssues.push(num)',
  '  if (state.pauseLifecycleAfterCreate) {',
  '    const lf = state.pauseLifecycleAfterCreate',
  '    state.pauseLifecycleAfterCreate = null',
  "    const cur = JSON.parse(fs.readFileSync(lf, 'utf8'))",
  "    cur.phase = 'disabled'; cur.generation = (cur.generation || 1) + 1; cur.disabledAt = '2026-12-29T05:05:00Z'",
  '    fs.writeFileSync(lf, JSON.stringify(cur, null, 2))',
  '    const next = new Date(Date.now() + 5000)',
    '    fs.utimesSync(lf, next, next)',
  '  }',
  '  if (state.dropCreateUrlOnce) {',
  '    state.dropCreateUrlOnce = false',
  '    save()',
  "    process.stdout.write('timeout: receipt lost\\n')",
  '    process.exit(0)',
  '  }',
  '  save()',
  "  process.stdout.write(url + '\\n')",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'api' && args[1] === 'graphql') {",
  "  const query = fieldVal('query=') || ''",
  "  if (query.includes('addSubIssue')) {",
  "    const parentId = fieldVal('issueId=')",
  "    const childId = fieldVal('subIssueId=')",
  '    const parent = Object.values(state.issues).find(x => x.id === parentId)',
  '    const child = Object.values(state.issues).find(x => x.id === childId)',
  "    if (!parent || !child) { process.stderr.write('missing node\\n'); process.exit(1) }",
  '    if (state.failAddSubIssueOnce) { state.failAddSubIssueOnce = false; save(); out({ errors: [{ message: "Maximum sub-issue depth exceeded" }] }) }',
  '    if (!parent.subIssues.includes(child.number)) parent.subIssues.push(child.number)',
    '    child.parent = parent.number',
    '    state.subIssueLinks.push([parent.number, child.number])',
    '    save()',
    '    out({ data: { addSubIssue: { issue: { number: parent.number, subIssues: { totalCount: parent.subIssues.length } } } } })',
  '  }',
  "  if (query.includes('addBlockedBy')) {",
  "    const issueId = fieldVal('issueId=')",
  "    const blockingId = fieldVal('blockingIssueId=')",
  '    const iss = Object.values(state.issues).find(x => x.id === issueId)',
  '    const blocker = Object.values(state.issues).find(x => x.id === blockingId)',
  "    if (!iss || !blocker) { process.stderr.write('missing node\\n'); process.exit(1) }",
  '    if (state.omitBlockedByOnLink) { out({ data: { addBlockedBy: { issue: { number: iss.number }, blockingIssue: { number: blocker.number } } } }) }',
  '    if (!iss.blockedBy.includes(blocker.number)) iss.blockedBy.push(blocker.number)',
  '    state.dependencyLinks.push([iss.number, blocker.number])',
  '    save()',
  '    out({ data: { addBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } })',
  '  }',
  "  if (query.includes('parent:issue') && query.includes('child:issue')) {",
  "    const pNum = Number(fieldVal('issue='))",
  "    const cNum = Number(fieldVal('sub='))",
  '    const parent = issueByNum(pNum)',
  '    const child = issueByNum(cNum)',
  "    if (!parent || !child) { process.stderr.write('missing issue\\n'); process.exit(1) }",
  '    out({ data: { repository: { parent: { id: parent.id }, child: { id: child.id } } } })',
  '  }',
  "  if (query.includes('orderBy:{field:CREATED_AT,direction:DESC}')) {",
  "    if (state.failListIssues) { out({ errors: [{ message: 'simulated list issues failure' }] }) }",
  "    const first = Number(fieldVal('first=') || 50)",
  "    const afterCursor = fieldVal('after=') || null",
  "    const all = Object.values(state.issues).sort((a, b) => (String(b.createdAt || '').localeCompare(String(a.createdAt || ''))) || (b.number - a.number))",
  "    const start = afterCursor ? Number(afterCursor) : 0",
  "    const slice = all.slice(start, start + first)",
  "    const hasNextPage = start + first < all.length",
  "    const nodes = slice.map(iss => {",
  "      const p = iss.parent ? issueByNum(iss.parent) : null",
  "      return { number: iss.number, title: iss.title, state: iss.state, url: iss.url, body: iss.body, createdAt: iss.createdAt, parent: p ? linkedNode(p) : null }",
  "    })",
  "    out({ data: { repository: { issues: { pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + first) : null }, nodes } } } })",
  '  }',
  "  const num = Number(fieldVal('number=') || fieldVal('issue=') || 0)",
  '  const iss = issueByNum(num)',
  "  if (!iss) { process.stderr.write('not found\\n'); process.exit(1) }",
  '  const comments = (iss.comments || []).map(c => ({ id: c.nodeId, databaseId: c.id, url: c.url, body: c.body, author: { login: c.author }, createdAt: c.createdAt, updatedAt: c.updatedAt }))',
  '  out({',
  '    data: {',
  '      viewer: { login: state.viewer },',
  '      repository: {',
  "        viewerPermission: state.viewerPermission || 'WRITE',",
  '        isArchived: false, isDisabled: false, isLocked: false,',
  '        issue: {',
  '          number: iss.number, url: iss.url, state: iss.state, locked: false,',
  '          comments: { totalCount: comments.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: comments },',
  '        },',
  '      },',
  '    },',
  '  })',
  '}',
  "if (args[0] === 'api' && args.includes('PATCH')) {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) || '')",
  "  const m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/comments\\/(\\d+)$/.exec(endpoint)",
  "  if (!m) { state.bodyEdits += 1; save(); process.exit(9) }",
  "  const cid = Number(m[2])",
  "  const inputIdx = args.indexOf('--input')",
  "  const body = inputIdx >= 0 ? JSON.parse(fs.readFileSync(args[inputIdx + 1], 'utf8')).body : (fieldVal('body=') || '')",
  "  for (const iss of Object.values(state.issues)) {",
  "    const hit = (iss.comments || []).find(c => c.id === cid)",
  "    if (hit) { hit.body = body; hit.updatedAt = '2026-12-29T05:10:00Z'; state.commentPatches.push({ issue: iss.number, id: cid }); save(); out({ id: cid, node_id: hit.nodeId, html_url: hit.url, body, user: { login: hit.author } }) }",
  "  }",
  "  process.exit(1)",
  "}",
  "if (args[0] === 'api' && args.includes('POST')) {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) || '')",
  "  const m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)\\/comments$/.exec(endpoint)",
  "  if (!m) { state.bodyEdits += 1; save(); process.exit(9) }",
  "  const iss = issueByNum(Number(m[2]))",
  "  if (!iss) process.exit(1)",
  "  const cid = state.nextComment++",
  "  const inputIdx = args.indexOf('--input')",
  "  const body = inputIdx >= 0 ? JSON.parse(fs.readFileSync(args[inputIdx + 1], 'utf8')).body : (fieldVal('body=') || '')",
  "  const url = iss.url + '#issuecomment-' + cid",
  "  const entry = { id: cid, nodeId: 'IC_' + cid, url, body, author: state.viewer, createdAt: '2026-12-29T05:10:00Z', updatedAt: '2026-12-29T05:10:00Z' }",
  "  iss.comments.push(entry)",
  "  state.commentPosts.push({ issue: iss.number, id: cid })",
  "  save()",
  "  out({ id: cid, node_id: entry.nodeId, html_url: url, body, user: { login: state.viewer } })",
  "}",
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  "  const iss = issueByNum(Number(args[2]))",
  "  if (!iss) process.exit(1)",
  "  const bf = argVal('--body-file')",
  "  const body = bf ? fs.readFileSync(bf, 'utf8') : (argVal('--body') || '')",
  "  const cid = state.nextComment++",
  "  const url = iss.url + '#issuecomment-' + cid",
  "  const entry = { id: cid, nodeId: 'IC_' + cid, url, body, author: state.viewer, createdAt: '2026-12-29T05:10:00Z', updatedAt: '2026-12-29T05:10:00Z' }",
  "  iss.comments.push(entry)",
  "  state.commentPosts.push({ issue: iss.number, id: cid })",
  "  save()",
  "  process.stdout.write(url + '\\n')",
  "  process.exit(0)",
  "}",
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) || '')",
  "  const slug = state.owner + '/' + state.repo",
  "  const tail = endpoint.startsWith('repos/' + slug) ? endpoint.slice(('repos/' + slug).length) : null",
  "  if (tail === null) { process.exit(4) }",
  "  if (tail === '') { out({ permissions: { pull: true, push: state.viewerPermission !== 'READ', maintain: state.viewerPermission === 'ADMIN', admin: state.viewerPermission === 'ADMIN' }, has_issues: true, archived: false, disabled: false, full_name: slug }) }",
  "  const m = /^\\/issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  "  if (m) {",
  "    const iss = issueByNum(Number(m[1]))",
  "    if (!iss) process.exit(4)",
  "    if (m[2]) {",
  "      const all = (iss.comments || []).map(c => ({ id: c.id, node_id: c.nodeId, url: 'https://api.github.com/repos/' + slug + '/issues/comments/' + c.id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt, updated_at: c.updatedAt }))",
  "      out([all])",
  "    }",
  "    out({ number: iss.number, url: 'https://api.github.com/repos/' + slug + '/issues/' + iss.number, html_url: iss.url, state: String(iss.state || 'OPEN').toLowerCase(), title: iss.title, locked: false, body: iss.body, comments: (iss.comments || []).length })",
  "  }",
  "}",
  "process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + '\\n')",
  'process.exit(1)',
]

function makeFakeGh(t, initialState) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-gh-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stateFile = path.join(dir, 'state.json')
  const ghPath = path.join(dir, 'gh')
  fs.writeFileSync(stateFile, JSON.stringify(initialState, null, 2))
  fs.writeFileSync(ghPath, FAKE_GH_LINES.join('\n'), { mode: 0o755 })
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir)
  fs.symlinkSync(ghPath, path.join(binDir, 'gh'))
  return {
    ghPath,
    binDir,
    stateFile,
    readState: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    env: () => ({ ...process.env, HIVE_FAKE_GH_STATE: stateFile, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: binDir + path.delimiter + (process.env.PATH || '') }),
  }
}

function seedUnitFixture(t, { steps, body = '## 验收\n- [x] 基础协议已对齐\n', subIssues = null, children = null, ownerSplits = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-unit-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const space = {
    id: 'space-1', name: 'Alpha', multiRepoMode: false, lifecycle: { state: 'active' },
    repo: {
      workspaceId: 'ws-alpha', workspacePath: dir, repoName: REPO, displayName: REPO,
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO + '.git', host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'alpha owner', sessionId: OWNER_SESSION },
    },
  }
  const ws = { id: 'ws-alpha', path: dir, title: REPO, sessionIds: [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION] }
  const registry = { get: id => id === 'ws-alpha' ? ws : undefined, list: () => [ws] }
  const intakeFile = path.join(dir, 'intakes.json')
  let intakeStore = openIntakeStore(intakeFile)
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const workStore = openWorkRecordStore(path.join(dir, 'work-records.json'))
  const participationStore = openParticipationStore(path.join(dir, 'participations.json'))
  const ref = refOf(50)
  intakeStore.takeOver({
    space, ref,
    issue: { key: ref.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO, number: 50, title: '实现服务适配', state: 'OPEN', url: ref.url, labels: [], bodyExcerpt: body, bodyTruncated: false, createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z' },
    sessionId: MAIN_SESSION, model: null, startRequested: true,
    startSource: { userSeq: 1, turnSeq: 1, turn: 1 }, startSessionId: MAIN_SESSION,
    queue: { ready: true, readyAt: '2026-12-28T00:00:00Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    claimMainSession: true,
  })
  if (ownerSplits) {
    const raw = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
    raw.intakes[0].plan = { version: 1, items: [], ownerSplits }
    fs.writeFileSync(intakeFile, JSON.stringify(raw, null, 2))
    intakeStore = openIntakeStore(intakeFile)
  }
  const intake50 = intakeStore.getTakeover(ref)
  const acq = executionStore.acquireSeat({ space, intake: intake50, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: keyOf(50), resources: [] } })
  executionStore.update(acq.record.id, next => {
    next.status = 'settled'
    next.deliveries = [{ id: 'del-1', sessionId: EXEC_SESSION, status: 'observed', endKind: 'completed', at: '2026-12-28T01:00:00Z' }]
    next.safeWait = { kind: 'plan', active: true, planDigest: 'd1', blockers: ['step-2'], blockedStepIds: ['step-2'], createdAt: '2026-12-28T01:00:00Z' }
    next.handoffRecall = { status: 'requested', fingerprint: 'fp-1', deliveryId: 'recall-1', targetSessionId: EXEC_SESSION, attempts: 1, requestedAt: '2026-12-28T01:00:00Z' }
  })
  const defaultChildren = children ?? [
    { number: 60, body: makeSplitMarker(keyOf(50), 'step-2', 'k60') },
    { number: 61, body: makeSplitMarker(keyOf(50), 'step-2', 'k61') },
  ]
  const issues = new Map()
  const parentSubs = subIssues ?? defaultChildren.map(c => ({ key: keyOf(c.number), repoKey: REPO_KEY, number: c.number, url: refOf(c.number).url, state: 'OPEN', stateReason: null }))
  issues.set(keyOf(50), { key: keyOf(50), repoKey: REPO_KEY, number: 50, url: ref.url, title: '实现服务适配', state: 'OPEN', body, bodyTruncated: false, subIssues: parentSubs, subIssuesTruncated: false, subIssuesTotal: parentSubs.length })
  for (const c of defaultChildren) {
    issues.set(keyOf(c.number), { key: keyOf(c.number), repoKey: REPO_KEY, number: c.number, url: refOf(c.number).url, title: '子单 #' + c.number, state: 'OPEN', stateReason: null, body: c.body, parent: { key: keyOf(50) } })
  }
  const planResult = makePlanResult(50, steps ?? [
    { id: 'step-1', title: '确认协议', status: 'completed' },
    { id: 'step-2', title: '拆出模块实现', status: 'split', link: OWNER + '/' + REPO + '#60', children: [
      { id: 'step-2-s1', title: '承接子单 #60', status: 'split', link: OWNER + '/' + REPO + '#60' },
      { id: 'step-2-s2', title: '承接子单 #61', status: 'split', link: OWNER + '/' + REPO + '#61' },
    ] },
  ])
  const completeHandover = {
    verified: true,
    remainingResponsibility: { none: true },
    recipients: [
      { reference: OWNER + '/' + REPO + '#60', stepIds: ['step-2'], verified: true },
      { reference: OWNER + '/' + REPO + '#61', stepIds: ['step-2'], verified: true },
    ],
    acceptance: [{ text: '基础协议已对齐', status: 'completed', evidence: '已提交并复核' }],
  }
  return { dir, space, registry, intakeStore, executionStore, worktreeStore, workStore, participationStore, execId: acq.record.id, issues, planResult, completeHandover, ref }
}

const makeWorkRec = (hexId, { kind = 'plan', node = 'plan', status, gap = null, pendingParticipantReports = undefined }) => ({
  workKey: 'wr-' + hexId,
  issueKey: keyOf(50),
  ref: { host: 'github.com', owner: OWNER, repo: REPO, number: 50, repoKey: REPO_KEY, key: keyOf(50), url: refOf(50).url },
  spaceId: 'space-1',
  kind,
  node,
  status,
  gap,
  markdown: kind === 'plan'
    ? '### 执行计划\n<!-- ghost-hive-issue-plan v1 issue=' + keyOf(50) + ' -->\n'
    : '### 工作记录\n<!-- ghost-hive-work-record v1 issue=' + keyOf(50) + ' -->\n',
  ...(pendingParticipantReports ? { pendingParticipantReports } : {}),
})

test('workStore 离线未同步、未知写回及 pendingParticipantReports 均阻止转纯汇总，自报 verified 不可覆盖', async t => {
  const cases = [
    { name: 'deferred plan', rec: makeWorkRec('0000000000000001', { kind: 'plan', node: 'plan', status: 'deferred', gap: { message: 'offline' } }) },
    { name: 'unverified writeback', rec: makeWorkRec('0000000000000002', { kind: 'plan', node: 'plan', status: 'unverified', gap: { message: 'unknown writeback' } }) },
    { name: 'writing in-flight', rec: makeWorkRec('0000000000000003', { kind: 'note', node: 'execution', status: 'writing', gap: { message: 'writing' } }) },
    { name: 'verified with pendingParticipantReports', rec: makeWorkRec('0000000000000004', { kind: 'plan', node: 'plan', status: 'verified', pendingParticipantReports: [{ assignmentId: 'pa-0000000000000009', steps: [{ id: 'step-1', status: 'completed' }] }] }) },
  ]
  for (const item of cases) {
    const fx = seedUnitFixture(t)
    fx.workStore.save(item.rec)
    await assert.rejects(
      () => executeOwnerConvert({
        listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
        intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
        workStore: fx.workStore, participationStore: fx.participationStore,
        agent: agentOf(OWNER_SESSION, fx.dir), reference: PARENT_REF,
        mode: 'handover-summary', handover: fx.completeHandover,
        readIssue: async ({ ref }) => fx.issues.get(ref.key),
        readPlan: async () => fx.planResult,
        sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
      }),
      err => err.code === 'OWNER_CONVERT_WORK_RECORD_PENDING' && err.details?.partial === true,
      item.name + ' must block handover-summary',
    )
    assert.equal(isSummaryIntake(fx.intakeStore.getTakeover(fx.ref)), false)
  }
})

test('participationStore 未交还在途职责、未知派单与未收口上报均阻止转纯汇总，已收口则允许', async t => {
  const blockedAssignments = [
    { name: 'assigned in-flight', assignment: { assignmentId: 'pa-0000000000000001', kind: 'participant', contextMode: 'isolated', sessionId: 'p-1', status: 'assigned', stepIds: ['step-1'] } },
    { name: 'dispatch-unknown', assignment: { assignmentId: 'pa-0000000000000002', kind: 'participant', contextMode: 'isolated', sessionId: 'p-2', status: 'dispatch-unknown', stepIds: ['step-1'] } },
    { name: 'reported mismatch', assignment: { assignmentId: 'pa-0000000000000003', kind: 'participant', contextMode: 'isolated', sessionId: 'p-3', status: 'reported', stepIds: ['step-1'], lastReport: { steps: [{ id: 'step-1', status: 'in_progress' }] } } },
    { name: 'reported missing step despite live completed', assignment: { assignmentId: 'pa-0000000000000004', kind: 'participant', contextMode: 'isolated', sessionId: 'p-4', status: 'reported', stepIds: ['step-1', 'step-2'], lastReport: { steps: [{ id: 'step-2', status: 'split' }] } } },
    { name: 'reported without lastReport', assignment: { assignmentId: 'pa-0000000000000005', kind: 'participant', contextMode: 'isolated', sessionId: 'p-5', status: 'reported', stepIds: ['step-1'], lastReport: null } },
    { name: 'reported empty stepIds', assignment: { assignmentId: 'pa-0000000000000006', kind: 'participant', contextMode: 'isolated', sessionId: 'p-6', status: 'reported', stepIds: [], lastReport: { steps: [] } } },
  ]
  for (const item of blockedAssignments) {
    const fx = seedUnitFixture(t)
    fx.participationStore.saveIssue({ issueKey: keyOf(50), assignments: [item.assignment] })
    await assert.rejects(
      () => executeOwnerConvert({
        listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
        intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
        workStore: fx.workStore, participationStore: fx.participationStore,
        agent: agentOf(OWNER_SESSION, fx.dir), reference: PARENT_REF,
        mode: 'handover-summary', handover: fx.completeHandover,
        readIssue: async ({ ref }) => fx.issues.get(ref.key),
        readPlan: async () => fx.planResult,
        sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
      }),
      err => err.code === 'OWNER_CONVERT_PARTICIPATION_PENDING' && err.details?.partial === true,
      item.name + ' must block handover-summary',
    )
    assert.equal(isSummaryIntake(fx.intakeStore.getTakeover(fx.ref)), false)
  }

  // Reconciled reported assignment (matches live completed step) + verified workStore -> succeeds!
  const okFx = seedUnitFixture(t)
  okFx.workStore.save({ ...makeWorkRec('0000000000000010', { kind: 'plan', node: 'plan', status: 'verified' }), workKey: planSyncWorkKey(okFx.space.id, keyOf(50)) })
  okFx.participationStore.saveIssue({
    issueKey: keyOf(50),
    assignments: [{ assignmentId: 'pa-0000000000000010', kind: 'participant', contextMode: 'isolated', sessionId: 'p-done', status: 'reported', stepIds: ['step-1'], lastReport: { steps: [{ id: 'step-1', status: 'completed' }] } }],
  })
  const res = await executeOwnerConvert({
    listSpaces: () => [okFx.space], workspaceRegistry: okFx.registry,
    intakeStore: okFx.intakeStore, executionStore: okFx.executionStore, worktreeStore: okFx.worktreeStore,
    workStore: okFx.workStore, participationStore: okFx.participationStore,
    agent: agentOf(OWNER_SESSION, okFx.dir), reference: PARENT_REF,
    mode: 'handover-summary', handover: okFx.completeHandover,
    readIssue: async ({ ref }) => okFx.issues.get(ref.key),
    readPlan: async () => okFx.planResult,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
  })
  assert.equal(res.changed, true)
  assert.equal(res.summaryOnly, true)
  assert.equal(res.issueClosed, false)
  const afterExec = okFx.executionStore.getById(okFx.execId)
  assert.equal(afterExec.seats.at(-1).status, 'released')
  assert.equal(afterExec.autoResendBlocked, true)
  assert.equal(afterExec.safeWait.active, false)
  assert.equal(afterExec.handoffRecall.status, 'resolved')
})

test('多子单真实拆单范围核验：错报来源步骤、漏报 ownerSplits 子单、标记冲突均拒绝；#253 监督不误唤醒', async t => {
  const fx = seedUnitFixture(t, {
    ownerSplits: [
      { key: keyOf(60), parentKey: keyOf(50), splitMeta: { originPlanStepId: 'step-2', dedupeKey: 'k60' } },
      { key: keyOf(61), parentKey: keyOf(50), splitMeta: { originPlanStepId: 'step-2', dedupeKey: 'k61' } },
    ],
  })
  // Mismatched claimed stepIds (claiming step-1 instead of real origin step-2)
  const badStepClaim = {
    ...fx.completeHandover,
    recipients: [
      { reference: OWNER + '/' + REPO + '#60', stepIds: ['step-2'], verified: true },
      { reference: OWNER + '/' + REPO + '#61', stepIds: ['step-1'], verified: true },
    ],
  }
  const badVerdict = evaluateCompleteHandover({
    ref: fx.ref, record: fx.intakeStore.getTakeover(fx.ref), rootRecord: fx.intakeStore.getTakeover(fx.ref),
    parentIssue: fx.issues.get(keyOf(50)), parentPlan: fx.planResult.plan, planStatus: 'unique',
    childIssuesByKey: fx.issues, intakeRecords: fx.intakeStore.listTakeovers(), handover: badStepClaim,
    workStore: fx.workStore, spaceId: fx.space.id, participation: null,
  })
  assert.equal(badVerdict.complete, false)
  assert.equal(badVerdict.code, 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED')

  // Extra recorded split child omitted from plan comment
  const fxOmit = seedUnitFixture(t, {
    ownerSplits: [
      { key: keyOf(60), parentKey: keyOf(50), splitMeta: { originPlanStepId: 'step-2', dedupeKey: 'k60' } },
      { key: keyOf(61), parentKey: keyOf(50), splitMeta: { originPlanStepId: 'step-2', dedupeKey: 'k61' } },
      { key: keyOf(62), parentKey: keyOf(50), splitMeta: { originPlanStepId: 'step-2', dedupeKey: 'k62' } },
    ],
  })
  const omitVerdict = evaluateCompleteHandover({
    ref: fxOmit.ref, record: fxOmit.intakeStore.getTakeover(fxOmit.ref), rootRecord: fxOmit.intakeStore.getTakeover(fxOmit.ref),
    parentIssue: fxOmit.issues.get(keyOf(50)), parentPlan: fxOmit.planResult.plan, planStatus: 'unique',
    childIssuesByKey: fxOmit.issues, intakeRecords: fxOmit.intakeStore.listTakeovers(), handover: fxOmit.completeHandover,
    workStore: fxOmit.workStore, spaceId: fxOmit.space.id, participation: null,
  })
  assert.equal(omitVerdict.complete, false)
  assert.equal(omitVerdict.code, 'OWNER_CONVERT_UNACCOUNTED_SUBISSUE')

  // Convert cleanly, then verify EVERY #253 supervision & plan-continuation path skips without waking
  const converted = await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    workStore: fx.workStore, participationStore: fx.participationStore,
    agent: agentOf(OWNER_SESSION, fx.dir), reference: PARENT_REF,
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => fx.planResult,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
  })
  assert.equal(converted.summaryOnly, true)
  const summaryIntake = fx.intakeStore.getTakeover(fx.ref)
  const summaryExec = fx.executionStore.getById(fx.execId)
  // Even if autoResendBlocked were cleared, isSummaryIntake(intake) still stops #253 wakeups.
  const staleExec = { ...summaryExec, autoResendBlocked: false }

  const planEval = evaluateIssuePlanContinuation({
    issuePlan: makePlanResult(50, [{ id: 'step-9', title: '遗留可执行步骤', status: 'pending' }]),
    record: staleExec,
    intake: summaryIntake,
    evidence: { issueState: 'OPEN', nativeRunning: false, queueLength: 0, pendingInput: [] },
  })
  assert.equal(planEval.action, 'skip')
  assert.equal(planEval.state, 'summary-only')

  const handoffEval = classifyHandoffOmission({
    record: staleExec,
    intake: summaryIntake,
    evidence: { issueState: 'OPEN', nativeRunning: false, queueLength: 0, pendingInput: [], issuePlan: makePlanResult(50, [{ id: 'step-9', title: '遗留', status: 'pending' }]) },
  })
  assert.equal(handoffEval.action, 'skip')
  assert.equal(handoffEval.state, 'summary-only')

  const targetState = supervisionTargetState({ record: staleExec, intake: summaryIntake, space: fx.space })
  assert.equal(targetState.checkable, false)
  assert.equal(targetState.state, 'summary-only')

  let readPlanCalls = 0
  const sup = createSupervisionService({
    ctx: { get: () => undefined },
    stateDir: fx.dir,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    worktreeStore: fx.worktreeStore,
    reviewStore: null,
    spaces: { getSpace: () => fx.space },
    config: { enabled: true },
    readIssuePlan: async () => { readPlanCalls += 1; throw new Error('must not read plan for summary ticket') },
    participationStore: fx.participationStore,
  })
  t.after(() => sup.dispose())
  await sup.scan({ reason: 'manual' })
  assert.equal(readPlanCalls, 0)

  fx.executionStore.update(fx.execId, next => {
    next.autoResendBlocked = false
    next.safeWait = { kind: 'plan', active: true, planDigest: 'd1', blockers: ['step-2'], blockedStepIds: ['step-2'], createdAt: '2026-12-28T01:00:00Z' }
  })
  const dispatched = []
  const { capacityService } = createCapacityService(
    {},
    {
      store: { getSpace: () => fx.space, listSpaces: () => [fx.space] },
      intakeStore: fx.intakeStore,
      executionStore: fx.executionStore,
      worktreeStore: fx.worktreeStore,
      readIssuePlan: async () => { readPlanCalls += 1; throw new Error('must not refresh plan for summary ticket') },
      resolveSpace: () => fx.space,
      resolveSpaceLifecycle: () => 'active',
    },
    {
      capacity: 1,
      capacityDispatchOverride: async ({ intake }) => { dispatched.push(intake.repoKey + '#' + intake.number); return { sessionId: null, seats: [] } },
    },
  )
  assert.equal(capacityService.backfill.preview().wouldGrant.includes(keyOf(50)), false)
  const capTick = await capacityService.tick()
  assert.equal(capTick.granted.includes(keyOf(50)), false)
  assert.equal(dispatched.includes(keyOf(50)), false)
  assert.equal(readPlanCalls, 0)
})

test('公开入口联验：多子单拆分、部分验收与全部移交，原单验收随每个真实承接范围收口', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-e2e-state-'))
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-e2e-repo-'))
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-e2e-wt-'))
  execFileSync('git', ['init', '-b', 'issue/50-adapter'], { cwd: wtDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wtDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wtDir, stdio: 'ignore' })
  fs.writeFileSync(path.join(wtDir, 'README.md'), 'init\n')
  execFileSync('git', ['add', 'README.md'], { cwd: wtDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wtDir, stdio: 'ignore' })
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true })
    fs.rmSync(repoDir, { recursive: true, force: true })
    fs.rmSync(wtDir, { recursive: true, force: true })
  })
  const parentBody = '## 验收\n- [x] 基础协议已对齐\n'
  const initPlan = prepareIssuePlan(refOf(50), {
    goal: '实现服务适配',
    steps: [
      { id: 'step-1', title: '确认协议', status: 'completed' },
      { id: 'step-2', title: '整机接口验收', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', blocker: '等待真机', responsibility: 'delegated' },
    ],
  })
  const gh = makeFakeGh(t, {
    viewer: 'alice', owner: OWNER, repo: REPO, viewerPermission: 'WRITE', nextIssue: 60, nextComment: 900,
    bodyEdits: 0, createdIssues: [], subIssueLinks: [], dependencyLinks: [], commentPosts: [], commentPatches: [], calls: [],
    issues: {
      50: {
        id: 'ISSUE_NODE_50', number: 50, title: '实现服务适配', body: parentBody, state: 'OPEN', stateReason: null,
        url: 'https://github.com/' + OWNER + '/' + REPO + '/issues/50', author: 'alice', labels: [],
        createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z', parent: null, subIssues: [], blockedBy: [],
        comments: [{ id: 101, nodeId: 'IC_101', url: 'https://github.com/' + OWNER + '/' + REPO + '/issues/50#issuecomment-101', body: initPlan.markdown, author: 'alice', createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z' }],
      },
    },
  })
  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: repoDir, title: REPO, sessionIds: [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION] }
  const workspaceRegistry = { get: id => id === 'ws-alpha' ? workspace : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO + '.git', host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      repoName: REPO, gitRoot: repoDir,
    },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: OWNER_SESSION })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({
    space: hiveStore.getSpace(created.id), ref: refOf(50),
    issue: { key: keyOf(50), repoKey: REPO_KEY, owner: OWNER, repo: REPO, number: 50, title: '实现服务适配', state: 'OPEN', url: refOf(50).url, labels: [], bodyExcerpt: parentBody, bodyTruncated: false, createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z' },
    sessionId: MAIN_SESSION, model: null, startRequested: true,
    startSource: { userSeq: 2, turnSeq: 1, turn: 1 }, startSessionId: MAIN_SESSION,
    queue: { ready: true, readyAt: '2026-12-28T00:00:00Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    claimMainSession: true,
  })
  const execFile = path.join(stateDir, 'executions.json')
  fs.writeFileSync(execFile, JSON.stringify({
    version: 1,
    executions: [{
      id: 'exec-50', spaceId: created.id, repoKey: REPO_KEY, issueKey: keyOf(50), owner: OWNER, repo: REPO, number: 50,
      dispatchId: 'disp-50', originalSessionId: EXEC_SESSION, sessionId: EXEC_SESSION,
      sessions: [{ sessionId: EXEC_SESSION, replaces: null, reason: 'initial', at: '2026-12-28T00:00:00Z' }],
      status: 'active', worktreePath: wtDir, branch: 'issue/50-adapter',
      manualGate: null, deliveries: [{ id: 'del-1', sessionId: EXEC_SESSION, status: 'observed', endKind: 'completed', at: '2026-12-28T01:00:00Z' }],
      compaction: { count: 0 }, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z',
      seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-28T00:00:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
    }],
  }, null, 2))
  const captured = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, workingDirectory: { get: () => wtDir },
    agents: { get: sid => sid === OWNER_SESSION ? { status: 'idle', inject: noop } : undefined },
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
    sessions: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: fn => { const r = typeof fn === 'function' ? fn() : null; if (typeof r === 'function') disposers.push(r); return r },
    reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry, agents: stubs.agents, inject: (_deps, cb) => cb(ctx),
  }
  const prevPath = process.env.PATH
  const prevState = process.env.HIVE_FAKE_GH_STATE
  const prevHome = process.env.HOME
  const prevXdg = process.env.XDG_CONFIG_HOME
  const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const prevGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.PATH = gh.binDir + path.delimiter + (prevPath || '')
  process.env.HIVE_FAKE_GH_STATE = gh.stateFile
  process.env.HOME = stateDir
  process.env.XDG_CONFIG_HOME = stateDir
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    for (const dispose of disposers.splice(0).reverse()) { try { dispose() } catch {} }
    process.env.PATH = prevPath
    if (prevState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = prevState
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg
    if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal
    if (prevGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevGitNoSystem
  })
  apply(ctx, { stateDir })
  const lifecycleFile = path.join(stateDir, 'lifecycle.json')
  const gate = openLifecycleGate(lifecycleFile)
  gate.recordReconciliation({ report: { entries: [] } })
  gate.manualResume()
  const future = new Date(Date.now() + 2000)
  fs.utimesSync(lifecycleFile, future, future)

  const splitTool = captured.find(d => d.name === 'hive_executor_split_issue')
  const convertTool = captured.find(d => d.name === 'hive_owner_convert')
  const readPlanTool = captured.find(d => d.name === 'hive_read_issue_plan')
  const syncPlanTool = captured.find(d => d.name === 'hive_sync_issue_plan')
  assert.ok(splitTool && convertTool && readPlanTool && syncPlanTool)

  // First split: 2 children (#60, #61)
  const split1 = await splitTool.execute({
    reference: PARENT_REF, stepId: 'step-2',
    children: [
      { title: '模块 A', scope: '拆分模块 A', acceptance: 'A 真机通信通过' },
      { title: '模块 B', scope: '拆分模块 B', acceptance: 'B 真机回传通过' },
    ],
  }, { agent: agentOf(EXEC_SESSION, wtDir) })
  assert.equal(split1.status, 'split')
  assert.equal(split1.verified, true)
  assert.equal(split1.added.length, 2)

  // Second split on the same step (#62) must preserve #60 and #61 links!
  const split2 = await splitTool.execute({
    reference: PARENT_REF, stepId: 'step-2',
    children: [{ title: '模块 C', scope: '拆分模块 C', acceptance: '- [ ] C 真机故障恢复通过\n- [ ] C 真机断线重连通过' }],
  }, { agent: agentOf(EXEC_SESSION, wtDir) })
  assert.equal(split2.status, 'split')
  assert.equal(split2.verified, true)
  const liveComment = gh.readState().issues[50].comments[0].body
  assert.match(liveComment, /#60/)
  assert.match(liveComment, /#61/)
  assert.match(liveComment, /#62/)

  // Verify real workStore now has a verified plan record written by hive_executor_split_issue.
  const wsAfterSplit = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  const planRec = wsAfterSplit.get(keyOf(50), planSyncWorkKey(created.id, keyOf(50)))
  assert.equal(planRec?.status, 'verified')
  const inherited = parseIssuePlan(liveComment, keyOf(50)).steps[1]
  assert.equal(inherited.requirement, 'required')
  assert.equal(inherited.stage, 'close')
  assert.equal(inherited.blockerKind, 'objective')
  assert.equal(inherited.responsibility, 'delegated')

  const owner = { agent: agentOf(OWNER_SESSION, repoDir) }
  const readStage = async () => (await readPlanTool.execute({ reference: PARENT_REF }, owner)).stageReadiness
  const syncChild = (number, steps, expectedCommentDigest) => syncPlanTool.execute({
    reference: keyOf(number), action: expectedCommentDigest ? 'update' : 'create',
    ...(expectedCommentDigest ? { expectedCommentDigest } : {}),
    plan: { steps },
  }, owner)
  const deviceStep = (id, title, status = 'completed') => ({ id, title, status, requirement: 'required', stage: 'close' })
  assert.equal((await syncChild(60, [deviceStep('connect', 'A 真机通信通过')])).verified, true)
  const partial = await syncChild(62, [deviceStep('recover', 'C 真机故障恢复通过')])
  assert.equal(partial.verified, true)
  const unrelated = await syncChild(61, [
    deviceStep('step-2', '整机接口验收'),
    { id: 'secondary', title: 'B 真机回传通过', status: 'completed', requirement: 'supplementary' },
  ])
  assert.equal(unrelated.verified, true)
  let stage = await readStage()
  assert.equal(stage.ready, false)
  assert.equal(stage.stages.merge.ready, true)
  assert.deepEqual(stage.pending.map(entry => [entry.link, entry.code]).sort(), [
    [keyOf(61), 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED'],
    [keyOf(62), 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED'],
  ])
  const fullChecklist = await syncChild(62, [
    deviceStep('recover', 'C 真机故障恢复通过'), deviceStep('reconnect', 'C 真机断线重连通过'),
  ], partial.comment.digest)
  assert.equal(fullChecklist.verified, true)

  const blocked = await syncChild(61, [{
    ...deviceStep('device', 'B 真机回传通过', 'blocked'), blockerKind: 'objective', blocker: '等待 B 真机',
  }], unrelated.comment.digest)
  assert.equal(blocked.verified, true)
  stage = await readStage()
  assert.equal(stage.ready, false)
  assert.equal(stage.reworkCount, 0)
  assert.deepEqual(stage.pending.map(entry => [entry.link, entry.verdict]), [[keyOf(61), 'untested']])

  const summaryRequest = {
    reference: PARENT_REF,
    mode: 'handover-summary',
    handover: {
      verified: true,
      remainingResponsibility: { none: true },
      recipients: [
        { reference: OWNER + '/' + REPO + '#60', stepIds: ['step-2'], verified: true },
        { reference: OWNER + '/' + REPO + '#61', stepIds: ['step-2'], verified: true },
        { reference: OWNER + '/' + REPO + '#62', stepIds: ['step-2'], verified: true },
      ],
      acceptance: [{ text: '基础协议已对齐', status: 'completed', evidence: '已复核' }],
    },
  }
  await assert.rejects(() => convertTool.execute({
    ...summaryRequest, handover: { ...summaryRequest.handover, recipients: summaryRequest.handover.recipients.slice(0, 1) },
  }, owner), { code: 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED' })
  const converted = await convertTool.execute(summaryRequest, owner)
  assert.equal(converted.summaryOnly, true)
  assert.equal(converted.issueClosed, false)
  assert.equal(converted.seatReleased, true)
  assert.equal((await readStage()).ready, false, '转汇总不能将未测验收标为通过')
  const completed = await syncChild(61, [deviceStep('device', 'B 真机回传通过')], blocked.comment.digest)
  assert.equal(completed.verified, true)
  assert.equal((await readStage()).ready, true)
  assert.equal(gh.readState().issues[50].state, 'OPEN')

  // Converted summary ticket cannot be split again by executor.
  await assert.rejects(
    () => splitTool.execute({
      reference: PARENT_REF, stepId: 'step-2',
      children: [{ title: '越界再拆', scope: '不应创建', acceptance: '不应创建' }],
    }, { agent: agentOf(EXEC_SESSION, wtDir) }),
    err => err.code === 'EXECUTOR_SPLIT_SUMMARY_ONLY',
  )
})

function bootRealSplitEnv(t, { steps }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-split-state-'))
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-split-repo-'))
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join256-split-wt-'))
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true })
    fs.rmSync(repoDir, { recursive: true, force: true })
    fs.rmSync(wtDir, { recursive: true, force: true })
  })
  const parentBody = '## 验收\n- [x] 基础协议已对齐\n'
  const initPlan = prepareIssuePlan(refOf(50), { goal: '实现服务适配', steps })
  const gh = makeFakeGh(t, {
    viewer: 'alice', owner: OWNER, repo: REPO, viewerPermission: 'WRITE', nextIssue: 60, nextComment: 900,
    bodyEdits: 0, createdIssues: [], subIssueLinks: [], dependencyLinks: [], commentPosts: [], commentPatches: [], calls: [],
    issues: {
      50: {
        id: 'ISSUE_NODE_50', number: 50, title: '实现服务适配', body: parentBody, state: 'OPEN', stateReason: null,
        url: 'https://github.com/' + OWNER + '/' + REPO + '/issues/50', author: 'alice', labels: [],
        createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z', parent: null, subIssues: [], blockedBy: [],
        comments: [{ id: 101, nodeId: 'IC_101', url: 'https://github.com/' + OWNER + '/' + REPO + '/issues/50#issuecomment-101', body: initPlan.markdown, author: 'alice', createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z' }],
      },
    },
  })
  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: repoDir, title: REPO, sessionIds: [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION] }
  const workspaceRegistry = { get: id => id === 'ws-alpha' ? workspace : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO + '.git', host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      repoName: REPO, gitRoot: repoDir,
    },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: OWNER_SESSION })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({
    space: hiveStore.getSpace(created.id), ref: refOf(50),
    issue: { key: keyOf(50), repoKey: REPO_KEY, owner: OWNER, repo: REPO, number: 50, title: '实现服务适配', state: 'OPEN', url: refOf(50).url, labels: [], bodyExcerpt: parentBody, bodyTruncated: false, createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z' },
    sessionId: MAIN_SESSION, model: null, startRequested: true,
    startSource: { userSeq: 2, turnSeq: 1, turn: 1 }, startSessionId: MAIN_SESSION,
    queue: { ready: true, readyAt: '2026-12-28T00:00:00Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    claimMainSession: true,
  })
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify({
    version: 1,
    executions: [{
      id: 'exec-50', spaceId: created.id, repoKey: REPO_KEY, issueKey: keyOf(50), owner: OWNER, repo: REPO, number: 50,
      dispatchId: 'disp-50', originalSessionId: EXEC_SESSION, sessionId: EXEC_SESSION,
      sessions: [{ sessionId: EXEC_SESSION, replaces: null, reason: 'initial', at: '2026-12-28T00:00:00Z' }],
      status: 'active', worktreePath: wtDir, branch: 'issue/50-adapter',
      manualGate: null, deliveries: [{ id: 'del-1', sessionId: EXEC_SESSION, status: 'observed', endKind: 'completed', at: '2026-12-28T01:00:00Z' }],
      compaction: { count: 0 }, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z',
      seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-28T00:00:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
    }],
  }, null, 2))
  const boot = () => {
    const captured = []
    const disposers = []
    const noop = () => {}
    const stubs = {
      tools: { register: def => captured.push(def) },
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry, workingDirectory: { get: () => wtDir },
      agents: { get: sid => sid === OWNER_SESSION ? { status: 'idle', inject: noop } : undefined },
      sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
      sessions: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
      commands: { register: noop }, userQuestions: {},
    }
    const ctx = {
      get: name => stubs[name], on: noop, emit: noop,
      effect: fn => { const r = typeof fn === 'function' ? fn() : null; if (typeof r === 'function') disposers.push(r); return r },
      reflect: { provide: noop },
      tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
      workspaceRegistry, agents: stubs.agents, inject: (_deps, cb) => cb(ctx),
    }
    const prevPath = process.env.PATH
    const prevState = process.env.HIVE_FAKE_GH_STATE
    const prevHome = process.env.HOME
    const prevXdg = process.env.XDG_CONFIG_HOME
    const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL
    const prevGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
    process.env.PATH = gh.binDir + path.delimiter + (prevPath || '')
    process.env.HIVE_FAKE_GH_STATE = gh.stateFile
    process.env.HOME = stateDir
    process.env.XDG_CONFIG_HOME = stateDir
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    const cleanup = () => {
      for (const dispose of disposers.splice(0).reverse()) { try { dispose() } catch {} }
      process.env.PATH = prevPath
      if (prevState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = prevState
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg
      if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal
      if (prevGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevGitNoSystem
    }
    t.after(cleanup)
    apply(ctx, { stateDir })
    const lifecycleFile = path.join(stateDir, 'lifecycle.json')
    const gate = openLifecycleGate(lifecycleFile)
    gate.recordReconciliation({ report: { entries: [] } })
    gate.manualResume()
    const future = new Date(Date.now() + 2000)
    fs.utimesSync(lifecycleFile, future, future)
    return { tool: name => captured.find(d => d.name === name), cleanup }
  }
  const workKey = planSyncWorkKey(created.id, keyOf(50))
  const savePlanRecord = rec => {
    const ws = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
    ws.save({
      ...makeWorkRec('00000000000000aa', { kind: 'plan', node: 'plan', status: rec.status }),
      workKey,
      spaceId: created.id,
      ...rec,
    })
  }
  const readPlanRecord = () => openWorkRecordStore(path.join(stateDir, 'work-records.json')).get(keyOf(50), workKey)
  return { stateDir, wtDir, spaceId: created.id, workKey, gh, initPlan, boot, savePlanRecord, readPlanRecord }
}

test('真实公开入口 hive_executor_split_issue：离线不同步骤可安全合并保留，不丢失离线成果', async t => {
  const baseSteps = [
    { id: 'step-1', title: '确认协议', status: 'pending' },
    { id: 'step-2', title: '独立模块实现', status: 'in_progress' },
  ]
  const fx = bootRealSplitEnv(t, { steps: baseSteps })
  const basePlan = parseIssuePlan(fx.initPlan.markdown, keyOf(50))
  const offlinePlan = prepareIssuePlan(refOf(50), {
    goal: '实现服务适配',
    explicitOrder: ['step-1', 'step-2'],
    note: '离线已记录协议核对阻塞',
    steps: [
      { id: 'step-1', title: '确认协议', status: 'blocked', requirement: 'required', stage: 'merge', blockerKind: 'objective', blocker: '离线环境不可用', responsibility: 'self' },
      { id: 'step-2', title: '独立模块实现', status: 'in_progress' },
    ],
  })
  fx.savePlanRecord({
    status: 'deferred',
    gap: { code: 'github-unavailable', message: 'offline pending step-1' },
    baseline: { comment: { rawId: 101, url: refOf(50).url + '#issuecomment-101', author: 'alice', digest: fx.initPlan.digest }, plan: basePlan },
    pendingPlan: { action: 'update', plan: offlinePlan, baseDigest: fx.initPlan.digest, basePlan },
  })
  const app = fx.boot()
  const res = await app.tool('hive_executor_split_issue').execute({
    reference: PARENT_REF, stepId: 'step-2',
    children: [{ title: '模块 A', scope: '拆分模块 A', acceptance: 'A 单测通过' }],
  }, { agent: agentOf(EXEC_SESSION, fx.wtDir) })
  assert.equal(res.status, 'split')
  assert.equal(res.verified, true)
  assert.deepEqual(res.constraints.inheritedOrder, ['step-1', 'step-2'])
  const liveComment = fx.gh.readState().issues[50].comments[0].body
  const livePlan = parseIssuePlan(liveComment, keyOf(50))
  const retained = livePlan.steps.find(s => s.id === 'step-1')
  assert.equal(retained.status, 'blocked')
  assert.equal(retained.requirement, 'required')
  assert.equal(retained.stage, 'merge')
  assert.equal(retained.blockerKind, 'objective')
  assert.equal(retained.responsibility, 'self')
  assert.equal(livePlan.steps.find(s => s.id === 'step-2').status, 'split')
  assert.match(liveComment, /#60/)
  assert.match(liveComment, /离线已记录协议核对阻塞/)
  assert.equal(fx.readPlanRecord()?.status, 'verified')
})

test('真实公开入口 hive_executor_split_issue：同步骤冲突及待决/未知回执/无基线均在首写前拦截且不覆盖台账，恢复后可重试', async t => {
  const baseSteps = [
    { id: 'step-1', title: '确认协议', status: 'completed' },
    { id: 'step-2', title: '独立模块实现', status: 'in_progress' },
  ]
  const fx = bootRealSplitEnv(t, { steps: baseSteps })
  const basePlan = parseIssuePlan(fx.initPlan.markdown, keyOf(50))
  const sameStepOffline = prepareIssuePlan(refOf(50), {
    goal: '实现服务适配',
    steps: [
      { id: 'step-1', title: '确认协议', status: 'completed' },
      { id: 'step-2', title: '独立模块实现', status: 'in_progress', requirement: 'required', stage: 'close', responsibility: 'parent' },
    ],
  })

  const blockCases = [
    {
      name: 'same-step deferred conflict',
      expectedStatus: 'conflict',
      record: {
        status: 'deferred',
        gap: { code: 'github-unavailable', message: 'offline step-2 edit' },
        baseline: { comment: { rawId: 101, url: refOf(50).url + '#issuecomment-101', author: 'alice', digest: fx.initPlan.digest }, plan: basePlan },
        pendingPlan: { action: 'update', plan: sameStepOffline, baseDigest: fx.initPlan.digest, basePlan },
      },
    },
    {
      name: 'unverified writeback receipt',
      expectedStatus: 'unverified',
      record: {
        status: 'unverified', pendingWrite: true, expectedDigest: 'deadbeef',
        gap: { code: 'receipt-unconfirmed', message: 'unknown receipt' },
      },
    },
    {
      name: 'writing in-flight',
      expectedStatus: 'unverified',
      record: {
        status: 'writing', pendingWrite: true, expectedDigest: 'cafebabe',
        gap: { code: 'receipt-unconfirmed', message: 'writing now' },
      },
    },
    {
      name: 'needs-decision conflict preserved',
      expectedStatus: 'needs-decision',
      record: {
        status: 'needs-decision',
        gap: { code: 'plan-conflict', message: 'existing conflict' },
        conflict: { baseDigest: fx.initPlan.digest, remoteDigest: 'remote-1', localDigest: 'local-1' },
      },
    },
    {
      name: 'deferred missing basePlan',
      expectedStatus: 'deferred',
      record: {
        status: 'deferred',
        gap: { code: 'github-unavailable', message: 'no base plan' },
        pendingPlan: { action: 'update', plan: sameStepOffline, baseDigest: 'stale-digest', basePlan: null },
      },
    },
    {
      name: 'pendingParticipantReports touching step-2',
      expectedStatus: 'conflict',
      record: {
        status: 'deferred',
        gap: { code: 'github-unavailable', message: 'offline participant report' },
        pendingParticipantReports: [{ assignmentId: 'pa-0000000000000009', steps: [{ id: 'step-2', status: 'completed' }] }],
      },
    },
  ]

  for (const item of blockCases) {
    const caseFx = bootRealSplitEnv(t, { steps: baseSteps })
    caseFx.savePlanRecord(item.record)
    const beforeRecord = caseFx.readPlanRecord()
    const app = caseFx.boot()
    const res = await app.tool('hive_executor_split_issue').execute({
      reference: PARENT_REF, stepId: 'step-2',
      children: [{ title: '不应创建子单', scope: '不应写入', acceptance: '不应写入' }],
    }, { agent: agentOf(EXEC_SESSION, caseFx.wtDir) })
    app.cleanup()
    assert.equal(res.status, item.expectedStatus, item.name)
    assert.equal(res.wrote, false, item.name)
    assert.equal(res.verified, false, item.name)
    assert.deepEqual(caseFx.gh.readState().createdIssues, [], item.name + ' must NOT create child issues')
    assert.deepEqual(caseFx.readPlanRecord(), beforeRecord, item.name + ' must NOT overwrite plan record')
  }

  // Trigger same-step conflict on fx, then recover/resolve to verified on the SAME stateDir, then retry -> succeeds.
  fx.savePlanRecord(blockCases[0].record)
  const conflictBefore = fx.readPlanRecord()
  const conflictApp = fx.boot()
  const blocked = await conflictApp.tool('hive_executor_split_issue').execute({
    reference: PARENT_REF, stepId: 'step-2',
    children: [{ title: '冲突期间不应创建', scope: '不应写入', acceptance: '不应写入' }],
  }, { agent: agentOf(EXEC_SESSION, fx.wtDir) })
  conflictApp.cleanup()
  assert.equal(blocked.status, 'conflict')
  assert.equal(blocked.wrote, false)
  assert.deepEqual(fx.gh.readState().createdIssues, [])
  assert.deepEqual(fx.readPlanRecord(), conflictBefore)

  fx.savePlanRecord({
    status: 'verified', pendingWrite: false, pendingPlan: null, conflict: null, gap: null,
    baseline: { comment: { rawId: 101, url: refOf(50).url + '#issuecomment-101', author: 'alice', digest: fx.initPlan.digest }, plan: basePlan },
  })
  const recoveredApp = fx.boot()
  const retried = await recoveredApp.tool('hive_executor_split_issue').execute({
    reference: PARENT_REF, stepId: 'step-2',
    children: [{ title: '恢复后拆分模块', scope: '独立模块', acceptance: '单测通过' }],
  }, { agent: agentOf(EXEC_SESSION, fx.wtDir) })
  assert.equal(retried.status, 'split')
  assert.equal(retried.verified, true)
  assert.deepEqual(fx.gh.readState().createdIssues, [60])
  assert.equal(fx.readPlanRecord()?.status, 'verified')
})
