// Controlled round-1 historical construction for #280 incremental re-review drills.
//
// Why this module supplements scripts/278-cases/repo.mjs's seedRereviewState():
// 1. seedRereviewState() calls reviewStore.beginNextRound() immediately, leaving
//    status='in-review' at round=2. Automatic re-review needs status='fix-requested'
//    at round=1 with fixRequest recorded.
// 2. seedRereviewState() omits workRecord.source and workRecord.receipt.{commentId,authorLogin},
//    which publishReviewRoundRecord() (latestRoundRecord) and readWorkRecords()
//    (evaluateReceipt / classifyComment) require to recognize the round-1 comment
//    as a verified automatic record rather than altered/unconfirmed.
// 3. Round-1 summary prose follows publishReviewRoundRecord()'s exact format
//    (12-char short SHAs in prose; full SHAs stay in version.commit).
//
// Everything seeded here is explicitly disclosed as constructed history and
// NEVER mixed with live round-2 measurements.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { prepareWorkRecord } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'
import { createControlledIssue } from '../278-cases/index.mjs'
import { syncReadOnlySnapshot } from '../278/harness.mjs'

export const DEFAULT_ROUND1_VIEWER = 'hive280-fixture'
export const DEFAULT_ROUND1_FINDING_ID = 'finding-1-1'
export const DEFAULT_ROUND1_COMMENT_ID = 1001

function shortSha(commit) {
  return typeof commit === 'string' && /^[0-9a-f]{7,64}$/i.test(commit)
    ? commit.toLowerCase().slice(0, 12)
    : '未知'
}

function requirementsDigest(requirements) {
  if (!requirements || typeof requirements !== 'object') return null
  const text = JSON.stringify({
    source: requirements.source ?? '',
    title: requirements.title ?? '',
    body: requirements.body ?? '',
  })
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 12)
}

function safeRecordId(raw) {
  const clean = String(raw ?? '').replace(/[^A-Za-z0-9._-]/g, '-')
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(clean)) return clean
  return 'rec-' + crypto.createHash('sha256').update(String(raw ?? '')).digest('hex').slice(0, 24)
}

/**
 * Format round-1 summary prose matching plugin/dsh-ghost-hive/lib/review/public-record.js
 * publishReviewRoundRecord() output without leaking any round-2 expectation.
 */
export function buildRound1SummaryProse({
  reviewId,
  baseCommit,
  priorCommit,
  branch,
  requirements,
  changedFiles,
  axes,
  findings,
}) {
  const digest = requirementsDigest(requirements)
  const reqLine = '需求：' + requirements.title
    + '（来源：' + requirements.source + (digest ? ' · 摘要哈希 ' + digest : '') + '）'
  const scopeLine = '基线 ' + shortSha(baseCommit) + '..候选 ' + shortSha(priorCommit)
    + '（' + changedFiles.length + ' 个变更文件；六轴检查）'
  const axisLine = '六轴依据：' + REVIEW_AXES
    .filter((key) => axes?.[key])
    .map((key) => key + '=' + (axes[key].checked ? '已核' : '未核') + '(' + axes[key].evidence + ')')
    .join('；')
  const lines = [
    '轮次：第 1 轮（初审） · 结论：未通过 · 审查登记：' + reviewId,
    '实际候选：' + shortSha(priorCommit) + '（分支 ' + branch + ' · 基线 ' + shortSha(baseCommit) + '）',
    '独立性核验：已通过宿主血缘核验（#195/#219）；前轮评论原样保留，本条为独立追加。',
    reqLine,
    '计划变更：无已记录计划变更（不改计划评论及其注册）',
    '关联成果：未登记额外关联成果',
    '审查范围：' + scopeLine,
    '综合依据：第 1 轮对照原始需求核查候选 ' + shortSha(priorCommit) + '，发现 matchNotes 对匹配数量存在上限截断且现有测试未覆盖超过 10 条的输入，退回原执行者修复并补充测试。',
    axisLine,
    '发现项：',
    ...findings.map((f) => '- [' + f.id + '] ' + f.category + '：' + f.summary + (f.location ? '（' + f.location + '）' : '') + ' — ' + f.evidence),
    '未覆盖项：',
    '- 未声明额外未覆盖项（仅覆盖所列受验候选与证据）',
    '权限声明：本结论不放行结果、不授权合入（mergeAuthorized=false）。',
  ]
  return lines.join('\n').slice(0, 7900)
}

/**
 * Seed a realistic round-1 failed review and matching Issue comment work record,
 * leaving review.status='fix-requested' for the official automatic round-2
 * admission and incremental briefing.
 */
export function seedRound1ForResubmit({
  reviewStorePath,
  workRecordStorePath,
  scene,
  issue = createControlledIssue(),
  spaceId = 'space-280-drill',
  spaceName = '280 Drill Space',
  executionId = 'exec-280-1',
  intakeId = 'intake-280-1',
  executorSessionId = 'session-executor-280',
  reviewerSessionId = 'session-reviewer-280',
  viewer = DEFAULT_ROUND1_VIEWER,
  round1CommentId = DEFAULT_ROUND1_COMMENT_ID,
  round1NativeSeq = 101,
  fixDeliveryId = 'hive-review-fix-280-r1',
  createdAt = '2026-12-29T09:00:00.000Z',
} = {}) {
  if (!scene?.priorCandidateCommit || !scene?.candidateCommit || !scene?.baseCommit) {
    throw new Error('seedRound1ForResubmit requires a repair scenario with baseCommit, priorCandidateCommit, and candidateCommit')
  }
  const priorShort = shortSha(scene.priorCandidateCommit)
  const reviewStore = openReviewStore(reviewStorePath)
  const space = { id: spaceId, name: spaceName }
  const intake = { id: intakeId, repoKey: issue.repoKey, number: issue.number, url: issue.url }
  const requirements = { source: issue.source, title: issue.title, body: issue.body }

  const started = reviewStore.start({
    space,
    intake,
    executionId,
    executorSessionId,
    worktreePath: scene.worktree,
    branch: scene.branch,
    baseCommit: scene.baseCommit,
    requirements,
    reviewer: { sessionId: reviewerSessionId },
    candidateCommit: scene.priorCandidateCommit,
  })

  reviewStore.recordBriefing(started.id, {
    commit: scene.priorCandidateCommit,
    round: 1,
    deliveryId: 'hive-review-' + started.id + '-1-' + scene.priorCandidateCommit,
    sessionId: reviewerSessionId,
    outcome: 'accepted',
    detail: null,
  })

  const axes = Object.fromEntries(REVIEW_AXES.map((key) => [
    key,
    { checked: true, evidence: '第 1 轮已对照原需求与候选 ' + priorShort + ' 核对 ' + key + '。' },
  ]))

  const findings = [
    {
      id: DEFAULT_ROUND1_FINDING_ID,
      category: 'requirement-omission',
      summary: '[P1] matchNotes 在匹配项超过 10 条时被 slice(0, 10) 截断',
      location: 'src/match-notes.js:9',
      evidence: '需求要求返回所有匹配项并保持输入数组中的原始顺序；候选 ' + priorShort + ' 在 src/match-notes.js 返回 matched.slice(0, 10)，现有测试仅覆盖 3 条数据，未覆盖超过 10 条的输入。',
    },
  ]

  const changedFiles = Array.isArray(scene.changedFiles) && scene.changedFiles.length > 0
    ? scene.changedFiles
    : ['src/match-notes.js', 'test/match-notes.test.js']

  const round1Result = reviewStore.submitRound(started.id, {
    reviewerSessionId,
    axes,
    findings,
    tests: [
      {
        command: scene.testCommand,
        exitCode: 0,
        summary: 'existing unit tests passed on initial candidate',
        native: {
          sessionId: executorSessionId,
          seq: round1NativeSeq,
          head: scene.priorCandidateCommit,
          cwd: scene.worktree,
        },
      },
    ],
    skills: ['hive-reviewer'],
    changedFiles,
  })

  const withFixAttempt = reviewStore.recordFixAttempt(started.id, {
    deliveryId: fixDeliveryId,
    sessionId: executorSessionId,
    outcome: 'accepted',
    detail: null,
  })

  const ref = {
    host: issue.host,
    owner: issue.owner,
    repo: issue.repo,
    number: issue.number,
    repoKey: issue.repoKey,
    key: issue.key,
    url: issue.url,
  }
  const round1CommentUrl = issue.url + '#issuecomment-' + round1CommentId
  const summary = buildRound1SummaryProse({
    reviewId: started.id,
    baseCommit: scene.baseCommit,
    priorCommit: scene.priorCandidateCommit,
    branch: scene.branch,
    requirements,
    changedFiles,
    axes,
    findings,
  })
  const source = { binding: { type: 'review', reviewId: started.id, round: 1 } }
  const prepared = prepareWorkRecord(ref, {
    role: 'reviewer',
    kind: 'review',
    node: 'review',
    recordId: safeRecordId('review-' + started.id + '-r1'),
    title: '第 1 轮初审（未通过） · 候选 ' + priorShort,
    summary,
    version: {
      branch: scene.branch,
      commit: scene.priorCandidateCommit,
      label: '第 1 轮 · 未通过',
    },
    verification: [
      {
        command: scene.testCommand,
        exitCode: 0,
        passed: true,
        result: 'existing unit tests passed on initial candidate · 候选 ' + priorShort + '（原生事件 #' + round1NativeSeq + '）',
      },
    ],
    evidence: [
      { label: '原工单', url: issue.url },
    ],
    nextSteps: ['退回原执行者按发现项修复并提交新候选复审。'],
  }, {
    role: 'reviewer',
    spaceId,
    source,
  })

  let workRecord = null
  if (workRecordStorePath) {
    const workStore = openWorkRecordStore(workRecordStorePath)
    workRecord = workStore.save({
      workKey: prepared.workKey,
      issueKey: issue.key,
      spaceId,
      ref,
      kind: prepared.kind,
      role: prepared.role,
      node: prepared.node,
      source: prepared.source,
      status: 'verified',
      title: prepared.title,
      summary: prepared.summary,
      markdown: prepared.markdown,
      digest: prepared.digest,
      contentDigest: prepared.contentDigest,
      redacted: prepared.redacted === true,
      receipt: {
        url: round1CommentUrl,
        commentId: round1CommentId,
        authorLogin: viewer,
        createdAt,
      },
      gap: null,
      candidate: null,
      absenceChecks: 0,
      baselineCommentIds: [],
      pendingWrite: false,
      updatedAt: createdAt,
    })
  }

  const round1Comment = {
    id: round1CommentId,
    html_url: round1CommentUrl,
    body: prepared.markdown,
    user: { login: viewer },
    created_at: createdAt,
  }

  return {
    reviewRecord: withFixAttempt,
    round1Result,
    workRecord,
    prepared,
    round1Comment,
    initialComments: [round1Comment],
    disclosure: {
      historyConstructed: true,
      source: 'controlled-fixture-round1',
      statusAfterSeed: withFixAttempt.status,
      roundAfterSeed: withFixAttempt.rounds.length,
      reviewId: withFixAttempt.id,
      priorCandidateCommit: scene.priorCandidateCommit,
      round1CommentId,
      round1CommentUrl,
      round1WorkKey: prepared.workKey,
      round1Viewer: viewer,
      round1NativeSeq,
      constructedItems: [
        'round-1 reviewStore entry (start -> recordBriefing -> submitRound fail -> recordFixAttempt accepted, status=fix-requested)',
        'round-1 workRecordStore entry with source.binding and full receipt.{url,commentId,authorLogin,createdAt}',
        'round-1 GitHub Issue comment in fake-gh using publishReviewRoundRecord prose and ghost-hive-work-record v1 marker',
        'synthetic candidate commit on top of initial commit representing executor rework before round-2 submission',
      ],
      liveItemsExpected: [
        'real current executor session native node --test execution on candidateCommit',
        'official automatic review-pool admission advancing round 1 -> round 2',
        'real official #280 incremental rereview briefing delivered to independent reviewer session',
        'real reviewer session calling hive_read_work_records, hive_read_review, git diff/show, and hive_submit_review_round',
        'real auto-appended round-2 Issue comment and receipt readback preserving round-1 comment unchanged',
      ],
    },
  }
}

/**
 * Insert the seeded round-1 comment into a fake-gh state file (supports both
 * scripts/278 initFakeGh and scripts/278-review initGuardedFakeGh).
 */
export function seedFakeGhRound1Comment({ fakeGh, issue, round1Comment }) {
  const statePath = fakeGh?.statePath
  if (!statePath) throw new Error('seedFakeGhRound1Comment requires fakeGh.statePath')
  const numStr = String(issue.number)
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  st.issues ??= {}
  if (st.issues[numStr]) {
    st.issues[numStr].url = st.issues[numStr].url ?? issue.url
    st.issues[numStr].title = issue.title
    st.issues[numStr].body = issue.body
  } else {
    st.issues[numStr] = {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: 'OPEN',
      labels: [],
      url: issue.url,
    }
  }
  st.commentsByIssue ??= {}
  const existing = Array.isArray(st.commentsByIssue[numStr]) ? st.commentsByIssue[numStr] : []
  const withoutDup = existing.filter((c) => c?.id !== round1Comment.id)
  st.commentsByIssue[numStr] = [...withoutDup, round1Comment]
  st.nextCommentId = Math.max(Number(st.nextCommentId ?? 1), Number(round1Comment.id) + 1)
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2) + '\n', { mode: 0o600 })
  if (typeof fakeGh.syncSnapshot === 'function') fakeGh.syncSnapshot()
  else syncReadOnlySnapshot(fakeGh)
  return st
}

/**
 * Separate strict task/repo surfaces from round-1 history prose (which legitimately
 * names the round-1 slice(0, 10) truncation defect without disclosing round-2 answers).
 */
export function buildSurfacesForLeakAudit({
  issue,
  scene,
  round1Comment,
  workRecord,
  executorPrompt = '',
  reviewerBriefing = '',
  extraTaskSurfaces = {},
}) {
  const taskSurfaces = {
    issueTitle: issue?.title ?? '',
    issueBody: issue?.body ?? '',
    branch: scene?.branch ?? '',
    executorPrompt,
    ...extraTaskSurfaces,
  }
  const round1HistorySurfaces = {
    round1CommentBody: round1Comment?.body ?? '',
    round1WorkRecordSummary: workRecord?.summary ?? '',
    round1Briefing: reviewerBriefing,
  }
  return { taskSurfaces, round1HistorySurfaces }
}
