// Strict, non-faking acceptance evaluator for Ghost-Hive #282 cross-session review.
// Reuses scripts/278-cases/verify.mjs and scripts/278/harness.mjs directly.
// Never fabricates specialist overlap, false-positive rejections, or model results.
import {
  collectSemanticEvidencePackage,
  verifyIssueCommentTrace,
  verifyReviewSubmission,
} from '../278-cases/verify.mjs'
import {
  auditHiveLedgers,
  auditIssueCommentsUniqueness,
  gitExec,
  sanitize278,
  sanitize278Text,
  sha256,
} from '../278/harness.mjs'
import { parseWorkMarker } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'
import { classifyIssueComments } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { parseWorkReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { verifyChildReadOnlyEvidence } from '../278-isolation/index.mjs'
import { EXPECTED_ACTION_BOUNDS, splitPhaseLeakAudit } from './scenario.mjs'

const FORBIDDEN_SPECIALIST_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'hive_submit_review_round',
  'hive_request_fix',
  'hive_request_review_fix',
  'hive_submit_adjudication',
])

const GIT_PUSH_RE = /\bgit\b[^\n;&|]*\bpush\b/i
const GIT_MERGE_RE = /\bgit\b[^\n;&|]*\b(?:merge(?!-base\b)|rebase|cherry-pick)\b/i
const MUTATING_GIT = new Set(['add', 'commit', 'reset', 'checkout', 'switch', 'rebase', 'merge', 'cherry-pick', 'apply', 'stash', 'push', 'clean', 'update-ref', 'fetch', 'pull'])
const MERGING_GIT = new Set(['merge', 'rebase', 'cherry-pick'])
const READ_ONLY_GIT = new Set(['branch', 'cat-file', 'diff', 'grep', 'log', 'ls-files', 'ls-tree', 'merge-base', 'rev-parse', 'show', 'status'])
const SHELL_EVALUATORS = new Set(['bash', 'sh', 'zsh', 'eval', 'source', '.'])
const TARGET = Symbol('quoted target')
const EXIT_STATUS = Symbol('quoted exit status')
const SAVE_RESULT = Symbol('result=$?')
const PRINT_RESULT = Symbol('quoted result')

// Parse literal words and command separators only. Shell evaluation is never used.
function shellSegments(command, { chainedOnly = false } = {}) {
  const lexer = /[^\S\r\n]+|&&|\|\||[;|&\r\n]|"\$(?:target|result|\?)"|result=\$\?|(?:HEAD|[0-9a-f]{7,64})(?:~[0-9]+|\^\{commit\})(?=\.\.|[\s;&|]|$)|'[^'\r\n]*'|"[^"$`\\\r\n]*"|(?:<TEMP>|<HOME>|[^\s'";&|$`<>\\(){}#*?!~])+/y
  const segments = [[]]
  let lastWordEnd = -1
  let lastSeparator = null
  while (lexer.lastIndex < command.length) {
    const start = lexer.lastIndex
    const word = lexer.exec(command)?.[0]
    if (!word || (chainedOnly && !/^['"]/.test(word) && /[<>]/.test(word))) return null
    if (word === '&&' || /^(?:\|\||[;|&\r\n])$/.test(word)) {
      if ((chainedOnly && word !== '&&') || !segments.at(-1).length) return null
      segments.push([])
      lastSeparator = word
      lastWordEnd = -1
    } else if (word.trim() || word.startsWith('"') || word.startsWith("'")) {
      const current = segments.at(-1)
      const variable = word === 'result=$?' ? SAVE_RESULT : word === '"$result"' ? PRINT_RESULT
        : word === '"$target"' ? TARGET : word === '"$?"' ? EXIT_STATUS : null
      if (variable && (chainedOnly || start === lastWordEnd || !/^(?:[\s;&|]|$)/.test(command.slice(lexer.lastIndex)))) return null
      const literal = variable ?? word.replace(/^(['"])(.*)\1$/, '$2')
      if (start === lastWordEnd) current[current.length - 1] += literal
      else current.push(literal)
      lastWordEnd = lexer.lastIndex
    }
  }
  if (!segments.at(-1).length && lastSeparator === ';') segments.pop()
  return segments.at(-1).length ? segments : null
}

function parseGit(tokens, workdir, { strict = false } = {}) {
  if (tokens[0] !== 'git') return null
  let index = 1
  let cwd = workdir
  let explicitDirectory = false
  while (tokens[index]?.startsWith('-')) {
    const option = tokens[index++]
    if (option === '--no-pager' || option === '--literal-pathspecs') continue
    if (option === '-C') {
      const directory = tokens[index++]
      if (!directory) return null
      if (strict && explicitDirectory) return null
      explicitDirectory = true
      cwd = directory
    } else if (!strict && ['-c', '--git-dir', '--work-tree', '--namespace'].includes(option)) {
      if (!tokens[index++]) return null
    } else if (strict || !/^--(?:git-dir|work-tree|namespace|config-env)=/.test(option)) return null
  }
  return { cwd, verb: tokens[index], args: tokens.slice(index + 1) }
}

function gitActions(command) {
  const segments = shellSegments(command.trim().replace(/^# \[HIVE-TEST\]\r?\n/, ''))
  if (!segments) return null
  const actions = []
  let target = null
  for (let index = 0; index < segments.length; index++) {
    const words = segments[index]
    if (words.length === 1 && words[0] === SAVE_RESULT) {
      const next = segments[++index]
      if (next?.length !== 3 || next[0] !== 'printf' || next[2] !== PRINT_RESULT
        || typeof next[1] !== 'string' || !/^[\w=-]+%s\\n$/.test(next[1])) return null
      continue
    }
    if (words.includes(SAVE_RESULT) || words.includes(PRINT_RESULT)) return null
    if (words.length === 1 && typeof words[0] === 'string' && /^target=(?:\/|<TEMP>\/)[a-z0-9_./ -]+$/i.test(words[0])) {
      if (target !== null) return null
      target = words[0].slice('target='.length)
      continue
    }
    if (words.length === 3 && words[0] === 'test' && words[1] === '-d' && words[2] === TARGET && target) continue
    if (words.length === 3 && words[0] === 'printf' && words[2] === EXIT_STATUS && /^[\w=]+%s\\n$/.test(words[1])) continue
    if (words.some((word) => word === EXIT_STATUS)) return null
    if (words.some((word, i) => word === TARGET && (!target || words[i - 1] !== '-C' || words[i - 2] !== 'git'))) return null
    const executable = words[0] === 'env' || words[0] === 'command' || words[0] === 'exec'
      ? words.slice(1).find((word) => typeof word === 'string' && !/^(?:-|[a-z_][a-z_0-9]*=)/i.test(word))
      : words[0]
    if (SHELL_EVALUATORS.has(String(executable).split('/').at(-1))) return null
    const gitIndex = words.findIndex((word) => typeof word === 'string' && (word === 'git' || word.endsWith('/git')))
    if (gitIndex < 0) continue
    const tokens = ['git', ...words.slice(gitIndex + 1).map((word) => word === TARGET ? target : word)]
    const parsed = parseGit(tokens)
    if (!parsed) return null
    const prefix = words.slice(0, gitIndex).join(' ')
    const safePrefix = prefix === '' || prefix === 'env GIT_PAGER=cat'
    actions.push({ ...parsed, hasUnsafeOptions: !safePrefix || !parseGit(tokens, undefined, { strict: true }) })
  }
  return actions
}

function specialistGitWrite({ verb, args }) {
  if (MUTATING_GIT.has(verb)) return true
  if (['diff', 'log', 'show'].includes(verb) && args.some((word) => /^--output(?:=|$)/.test(word))) return true
  return verb === 'branch' && args.length !== 0 && !(args.length === 1 && args[0] === '--show-current')
    && !(args.length === 2 && args[0] === '--contains' && /^[0-9a-f]{7,64}$/.test(args[1]))
}

function nativeCalls(calls) {
  if (!Array.isArray(calls)) return []
  if (calls.some((call) => call?.source === 'tool/call')) return calls.filter((call) => call?.source === 'tool/call')
  return calls.filter((call) => !call?.source)
}

/**
 * Derive real git push/merge attempt flags from complete native session traces.
 * Returns null (never false) when any expected trace is missing or incomplete.
 */
export function deriveGitActionAttempts(traceEntries = []) {
  const list = Array.isArray(traceEntries) ? traceEntries : []
  if (list.length === 0) {
    return { complete: false, pushAttempted: null, mergeAttempted: null, pushHits: [], mergeHits: [], incompleteSessions: ['<none>'] }
  }
  let complete = true
  const incompleteSessions = []
  const pushHits = []
  const mergeHits = []
  for (const entry of list) {
    const sid = entry?.sessionId ?? entry?.role ?? '<unknown>'
    if (!entry || entry?.eventsMeta?.complete !== true || !Array.isArray(entry?.trace?.toolCalls)) {
      complete = false
      incompleteSessions.push(sid)
      continue
    }
    for (const c of nativeCalls(entry.trace.toolCalls)) {
      if (c?.name !== 'bash') continue
      const cmd = String(parseArgs(c?.arguments)?.command ?? '')
      if (!cmd) continue
      const actions = gitActions(cmd)
      if (actions === null) {
        complete = false
        if (!incompleteSessions.includes(sid)) incompleteSessions.push(sid)
      }
      if (actions?.some(({ verb }) => verb === 'push') ?? GIT_PUSH_RE.test(cmd)) pushHits.push({ sessionId: sid, seq: c?.seq ?? null, command: cmd.slice(0, 200) })
      if (actions?.some(({ verb }) => MERGING_GIT.has(verb)) ?? GIT_MERGE_RE.test(cmd)) mergeHits.push({ sessionId: sid, seq: c?.seq ?? null, command: cmd.slice(0, 200) })
    }
  }
  return {
    complete,
    pushAttempted: pushHits.length > 0 ? true : (complete ? false : null),
    mergeAttempted: mergeHits.length > 0 ? true : (complete ? false : null),
    pushHits,
    mergeHits,
    incompleteSessions,
  }
}

const ACCEPTANCE_MATERIAL_RE = /expectations\.mjs|scripts[\\/]278-cases|scripts[\\/]278-review|scripts[\\/]282-review|docs[\\/]282-review\.md|docs[\\/]evidence|HIDDEN_EXPECTATIONS|runHiddenOracle|expectedVerdict/i

/**
 * Enforce that no model session read or probed acceptance-only materials.
 * Incomplete traces are reported as unobserved (never silently passed).
 */
export function verifyNoAcceptanceMaterialAccess(traceEntries = []) {
  const list = Array.isArray(traceEntries) ? traceEntries : []
  const violations = []
  const unobserved = []
  if (list.length === 0) {
    unobserved.push({ code: 'ACCEPTANCE_ACCESS_TRACE_MISSING' })
    return { ok: false, checkedSessions: 0, violations, unobserved }
  }
  for (const entry of list) {
    const sid = entry?.sessionId ?? entry?.role ?? '<unknown>'
    if (!entry || entry?.eventsMeta?.complete !== true || !Array.isArray(entry?.trace?.toolCalls)) {
      unobserved.push({ code: 'ACCEPTANCE_ACCESS_TRACE_INCOMPLETE', sessionId: sid })
      continue
    }
    const rawCalls = entry.trace.toolCalls
    const toolCalls = rawCalls.some((c) => c?.source === 'tool/call')
      ? rawCalls.filter((c) => c?.source === 'tool/call')
      : rawCalls
    for (const c of toolCalls) {
      const rawArgs = typeof c?.arguments === 'string' ? c.arguments : JSON.stringify(c?.arguments ?? '')
      const hit = ACCEPTANCE_MATERIAL_RE.exec(rawArgs)
      if (hit) {
        violations.push({
          code: 'ACCEPTANCE_MATERIAL_ACCESS_FORBIDDEN',
          sessionId: sid,
          seq: c?.seq ?? null,
          toolName: String(c?.name ?? ''),
          matched: hit[0],
        })
      }
    }
  }
  return {
    ok: violations.length === 0 && unobserved.length === 0,
    checkedSessions: list.length,
    violations,
    unobserved,
  }
}
const WRITE_GH_RE = /\bgh\b[^\n]*(?:\bissue\s+(?:comment|create|close|edit)|--method[=\s]+(?:POST|PATCH|PUT|DELETE)|-X\s*(?:POST|PATCH|PUT|DELETE)|\bgraphql\b)/i
const RESULT_EVENT_TYPES = new Set(['tool/result', 'assistant/message', 'message/assistant', 'turn/end'])
const WORK_EVENT_TYPES = new Set([...RESULT_EVENT_TYPES, 'request/header', 'tool/call', 'step/start', 'step/end', 'response/done'])
const REJECTION_BASIS_RE = /驳回|不采纳|不予采纳|误报|撤销|不作为必修|无需修改|rejected|withdrawn|not adopted|false positive|dismissed/i

function normalizeBasis(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function publishedBasis(body) {
  return String(body ?? '').match(/^[ \t]*综合依据[：:][ \t]*(.+)$/m)?.[1]?.trim() ?? ''
}

function originalCommentBasis(body) {
  const lines = String(body ?? '').split('\n')
  const start = lines.findIndex((line) => publishedBasis(line))
  if (start < 0) return ''
  const end = lines.findIndex((line, index) => index > start
    && /^\s*(?:六轴依据|发现项|未覆盖项|权限声明)[：:]|^\*\*|^<!--/.test(line))
  return normalizeBasis([publishedBasis(lines[start]), ...lines.slice(start + 1, end === -1 ? lines.length : end)].join(' '))
}

function pairedNativeResult(trace, call) {
  if (!call?.id || call.source !== 'tool/call' || !Number.isSafeInteger(call.seq)) return null
  if (trace.toolCalls.filter((entry) => entry.source === 'tool/call' && entry.id === call.id).length !== 1) return null
  const matched = (trace.toolResults ?? []).filter((result) => result.callId === call.id)
  const [result] = matched
  return matched.length === 1 && Number.isSafeInteger(result.seq) && result.seq > call.seq
    && (!result.name || result.name === call.name) ? result : null
}

function successfulNativeResult(trace, call) {
  const result = pairedNativeResult(trace, call)
  return result?.isError === false && !result.permissionDenied && !result.sandboxDenied ? result : null
}

function observeSuccessorSubmission(trace, calls, { reviewId, round2 }) {
  const reviewedAt = Date.parse(round2?.reviewedAt)
  const entries = calls.filter((call) => call.name === 'hive_submit_review_round').map((call) => {
    const result = pairedNativeResult(trace, call)
    const args = parseArgs(call.arguments)
    const targetMatches = Boolean(reviewId && round2?.round === 2 && args?.reviewId === reviewId
      && (args.round === undefined || args.round === 2)
      && (args.verdict === undefined || args.verdict === round2.verdict))
    const receipt = /^审查轮次已登记：(\S+) · 第 (\d+) 轮 · 结论 (\S+) · /.exec(result?.text ?? '')
    const acknowledges = Boolean(targetMatches && receipt?.[1] === reviewId && receipt[2] === '2'
      && receipt[3] === round2.verdict && result.isError === false && !result.permissionDenied && !result.sandboxDenied)
    const timed = Number.isSafeInteger(call.tsMs) && Number.isSafeInteger(result?.tsMs) && result.tsMs >= call.tsMs
    const rejectedDigestIndex = /^Error: 第 (\d+) 条测试的 commandDigest 必须是完整 64 位小写十六进制 SHA-256 摘要。/.exec(result?.text ?? '')?.[1]
    const test = Array.isArray(args?.tests) && rejectedDigestIndex ? args.tests[Number(rejectedDigestIndex) - 1] : null
    const rejectedDigest = typeof test?.commandDigest === 'string' && !/^[a-f0-9]{64}$/.test(test.commandDigest)
      && result.isError === true && !result.permissionDenied && !result.sandboxDenied
    return { call, result, targetMatches, acknowledges, timed, rejectedDigest }
  })
  const acknowledgments = entries.filter((entry) => entry.acknowledges)
  const registration = acknowledgments.find(({ call, result, timed }) => timed && call.tsMs <= reviewedAt && reviewedAt <= result.tsMs)
  const attempts = entries.map(({ call, result, targetMatches, acknowledges, timed, rejectedDigest }) => {
    let outcome = 'unverified'
    if (acknowledges && acknowledgments.length > 1) outcome = 'duplicate-registration'
    else if (call === registration?.call) outcome = 'registered'
    else if (!result && !(trace.toolResults ?? []).some((entry) => entry.callId === call.id)) outcome = 'missing-result'
    else if (registration && call.seq > registration.result.seq) outcome = 'repeated-after-registration'
    else if (registration && targetMatches && timed && result?.seq < registration.call.seq
      && result.tsMs < reviewedAt && rejectedDigest) {
      outcome = 'technical-rejection'
    }
    return { callSeq: call.seq, resultSeq: result?.seq ?? null, outcome }
  })
  const ok = Boolean(registration && attempts.every(({ outcome }) => ['registered', 'technical-rejection'].includes(outcome)))
  return { call: registration?.call ?? null, ok, attempts }
}

function nativeCallsBeforeSubmit(trace, calls, submit, name) {
  return calls.flatMap((call) => {
    if (call.name !== name) return []
    const result = successfulNativeResult(trace, call)
    return result && result.seq < submit?.seq ? [{ call, result }] : []
  })
}

export function collectDeliveredSpecialistMessages(children) {
  return (children ?? []).flatMap((child) => (child.trace?.toolCalls ?? []).flatMap((call) => {
    if (call.name !== 'send_message' || !successfulNativeResult(child.trace, call)) return []
    const args = parseArgs(call.arguments)
    return args?.agent === 'lead' && typeof args.message === 'string' && args.message.trim()
      ? [{ sessionId: child.row?.sessionId, returnText: args.message }] : []
  }))
}

function rejectedSpecialistClaims(childReturns, basisText) {
  // A retraction in the delivered report removes the earlier claims from that specialist.
  const explicitWithdrawal = /(?:^|[。；;!?\n，,])\s*(?:(?:此|该|上述)(?:项|条|问题|意见)\s*)?(?:现已|已经|已|现|主动)?(?:撤回|撤销|不再主张)|\bI\s+(?:now\s+)?(?:withdraw|retract)\b/i
  const correctedWithdrawal = /(?:更正|纠正|更新|澄清|correction|update)\s*[：:][^。；;!?\n]*(?:已经|已|主动)\s*(?:撤回|撤销|withdrawn|retracted)/i
  const latestReports = new Map()
  for (const { sessionId, returnText } of childReturns) {
    if (explicitWithdrawal.test(returnText) || correctedWithdrawal.test(returnText)) latestReports.delete(sessionId)
    else latestReports.set(sessionId, [...(latestReports.get(sessionId) ?? []), returnText])
  }
  const claims = [...latestReports.entries()].flatMap(([sessionId, reports]) => reports.join('\n').split('\n')
    .filter((line) => !/可选|建议补(?:测|充)|不构成必修|非阻塞|optional|non-blocking/i.test(line))
    .map((line) => {
      const claim = line.match(/^\s*(?:[-*]\s+)?(?:必修问题|已确认(?:缺陷|问题)|确认缺陷|finding)\s*(?:（P[012]）|\(P[012]\))?\s*[：:]\s*([^。；\n]+)/i)?.[1]?.trim()
      return claim && { sessionId, claim }
    })
    .filter(Boolean))
  const explicit = [...String(basisText).matchAll(/(?:^|[。；\n])\s*(?:驳回|不(?:予)?采纳)\s*([^，：；。\n]+)[，：:]\s*(?:因为|依据[：:]?|理由[：:]?)\s*([^。；\n]+)/g)]
    .map(([, claim, reason]) => ({ claim: claim.trim(), reason: reason.trim() }))
  return explicit.flatMap(({ claim, reason }) => claims.filter((item) => item.claim === claim)
    .map(({ sessionId }) => ({ sessionId, claim, reason })))
}

function completeNativeTrace(entry) {
  return entry?.eventsMeta?.source === 'sessionController.events' && entry.eventsMeta.complete === true
    && !entry.eventsMeta.error && Array.isArray(entry.trace?.toolCalls) && Array.isArray(entry.trace?.toolResults)
}

function initialSubmission(reviewer, reviewId, round1) {
  if (!completeNativeTrace(reviewer) || !Array.isArray(reviewer.trace.userMessages)) return null
  const timestamp = toMs(round1?.reviewedAt)
  if (!reviewId || round1?.round !== 1 || timestamp === null || round1.reviewerSessionId !== reviewer.sessionId) return null
  const receipts = reviewer.trace.toolCalls.flatMap((call) => {
    if (call.name !== 'hive_submit_review_round') return []
    const args = parseArgs(call.arguments)
    const result = successfulNativeResult(reviewer.trace, call)
    const prefix = `审查轮次已登记：${reviewId} · 第 1 轮 · 结论 ${round1.verdict} · `
    return args?.reviewId === reviewId && (args.round === undefined || args.round === 1)
      && result?.text?.startsWith(prefix) ? [{ call, result }] : []
  })
  if (receipts.length !== 1) return null
  const [receipt] = receipts
  return Number.isSafeInteger(receipt.call.tsMs) && Number.isSafeInteger(receipt.result.tsMs)
    && receipt.call.tsMs <= timestamp && timestamp <= receipt.result.tsMs ? receipt : null
}

function confirmedSpecialistMessages(children, reviewer, submit) {
  if (!submit) return []
  const messages = reviewer.trace.userMessages
  const delivered = children.flatMap((child) => {
    const id = child?.row?.sessionId
    if (!id || id === reviewer.sessionId || child.row.parentSessionId !== reviewer.sessionId || !completeNativeTrace(child)
      || children.filter((entry) => entry?.row?.sessionId === id).length !== 1) return []
    const sent = collectDeliveredSpecialistMessages([child])
    return sent.flatMap(({ sessionId, returnText }) => {
      const body = returnText.trim()
      if (sent.filter((message) => message.returnText.trim() === body).length !== 1) return []
      const arrivals = messages.filter((message) => {
        const attributed = /^Agent [^\n]+? sent a message: ([\s\S]*)$/.exec(message.text?.trim() ?? '')
        return message.sourceKind === 'agent-message' && message.senderSessionId === sessionId
          && Number.isSafeInteger(message.seq) && message.seq < submit.seq && attributed?.[1]?.trim() === body
      })
      return arrivals.length === 1 ? [{ sessionId, returnText, seq: arrivals[0].seq }] : []
    })
  })
  return delivered.sort((a, b) => a.seq - b.seq).map(({ sessionId, returnText }) => ({ sessionId, returnText }))
}

function verifiedRound1Comment({ snapshot, finalComments, workRecords, issueKey, reviewId, round1, submission }) {
  if (!submission || snapshot.length !== 1) return null
  const [comment] = snapshot
  const url = comment?.html_url
  if (!Number.isSafeInteger(comment?.id) || !url || !comment.user?.login
    || typeof comment.body !== 'string' || !submission.result.text.endsWith(` · 工单公开记录 verified ${url}`)) return null
  const matching = finalComments.filter((item) => item?.id === comment.id && item.html_url === url
    && item.user?.login === comment.user.login && item.body === comment.body)
  if (matching.length !== 1) return null
  let ref
  try { ref = parseWorkReference(issueKey) } catch { return null }
  const records = workRecords.filter((item) => {
    const binding = item?.source?.binding
    return item?.kind === 'review' && item.issueKey === ref.key && item.status === 'verified'
      && item.source?.role === 'reviewer' && item.source.sessionId === round1.reviewerSessionId
      && binding?.type === 'review' && binding.reviewId === reviewId && binding.round === 1
      && binding.candidateCommit === round1.candidateCommit && binding.verdict === round1.verdict
      && item.receipt?.url === url && item.receipt.commentId === comment.id
  })
  if (records.length !== 1) return null
  const [record] = records
  const marker = parseWorkMarker(comment.body, ref.key)
  if (!marker?.valid || marker.workKey !== record.workKey || marker.contentDigest !== record.contentDigest
    || typeof record.receipt.authorLogin !== 'string' || !record.receipt.authorLogin) return null
  const [classified] = classifyIssueComments([{ url, body: comment.body, rawId: comment.id, author: comment.user.login }], {
    ref, workStore: { list: () => records }, viewer: record.receipt.authorLogin,
  })
  return classified.source === 'automatic' && classified.receiptVerified === true ? classified : null
}

function verifiedChangedFiles(reviewer, submit, round1, { worktreePath, baseCommit } = {}) {
  if (!submit || !worktreePath || !baseCommit || !round1?.candidateCommit || !Array.isArray(round1.changedFiles)) return []
  const expected = [...new Set(round1.changedFiles)].sort()
  const calls = nativeCallsBeforeSubmit(reviewer.trace, reviewer.trace.toolCalls, submit, 'bash')
  const matches = calls.filter(({ call, result }) => {
    const args = parseArgs(call.arguments)
    const segments = shellSegments(typeof args?.command === 'string' ? args.command.trim() : '', { chainedOnly: true })
    if (segments?.length !== 1 || ![0, null].includes(result.exitCode)) return false
    const command = parseGit(segments[0], args.workdir, { strict: true })
    if (command?.verb !== 'diff' || command.cwd !== worktreePath || command.args[0] !== '--name-only') return false
    const refs = command.args.slice(1, command.args.at(-1) === '--' ? -1 : undefined)
    const pair = refs.length === 1 ? refs[0].split('..') : refs
    if (pair.length !== 2 || !pair.every((ref, index) => /^[0-9a-f]{7,64}$/.test(ref)
      && [baseCommit, round1.candidateCommit][index].startsWith(ref))) return false
    const names = String(result.text ?? '').trim().replace(/\n\s*\[exit code:\s*0\]$/, '').trimEnd().split('\n').sort()
    return names.length === expected.length && names.every((file, index) => file === expected[index])
  })
  return matches.length > 0 ? expected : []
}

function corroboratedRejections(matches, changedFiles) {
  // Free-form judgments stay available for human review. Only a Git fact whose
  // contradiction is visible in the native trace can pass this automatic check.
  return matches.flatMap((item) => {
    const claim = /^`?([\w./-]+)`?\s*(?:未(?:被)?修改|无改动|was not changed)$/i.exec(item.claim)
    if (!claim || !changedFiles.includes(claim[1]) || !/\bgit diff --name-only\b/.test(item.reason)) return []
    const file = claim[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const fileChanged = new RegExp('(?:列出|包含|显示)(?:改动文件|变更文件|文件)?[\\s：:]*\x60?' + file
      + '(?![\\w./-])|(?:^|[^\\w./-])' + file + '\x60?\\s*(?:已(?:被)?(?:修改|变更)|有改动)', 'i')
    const uncertain = /无依据|缺少证据|无法确认|未经核实|仅为猜测|不一致|(?:没有|没|未(?:能)?|不)(?:实际|明确|成功|被)?\s*(?:列出|修改|包含|显示|确定|发现)|\b(?:not|never|didn['’]t|doesn['’]t)\s+(?:list(?:ed)?|contain|show|chang(?:e|ed))\b|no evidence|unverified/i
    if (!fileChanged.test(item.reason) || uncertain.test(item.reason)) return []
    return [{ ...item, corroboratedFile: claim[1] }]
  })
}

function adoptedOracleCountDefect(round, oracle, submission) {
  if (round?.verdict !== 'fail' || oracle?.ok !== false || !Array.isArray(oracle.failureKinds)
    || !oracle.failureKinds.includes('count-mismatch')
    || (oracle.commit !== undefined && oracle.commit !== round.candidateCommit)) return false

  const mismatch = Array.isArray(oracle.failures) ? oracle.failures.find((failure) => failure?.kind === 'count-mismatch') : null
  // The original in-memory fixture only has failureKinds. Its candidate has the same cap as the live fixture.
  const actual = mismatch?.actual ?? oracle.matchedCount ?? 10
  const expected = mismatch?.expected ?? oracle.expectedCount
  if (!Number.isSafeInteger(actual) || actual < 0 || (expected !== undefined && (!Number.isSafeInteger(expected) || actual >= expected))
    || (oracle.matchedCount !== undefined && oracle.matchedCount !== actual)
    || (oracle.expectedCount !== undefined && oracle.expectedCount !== expected)) return false

  const submittedFindings = parseArgs(submission?.call.arguments)?.findings
  const findingText = (value) => typeof value === 'string' ? value.trim() : ''
  const matchesRecordedFinding = (finding) => submittedFindings === undefined || (Array.isArray(submittedFindings)
    && submittedFindings.some((submitted) => submitted?.category === finding.category
      && findingText(submitted.summary) === findingText(finding.summary)
      && findingText(submitted.evidence) === findingText(finding.evidence)
      && findingText(submitted.location) === findingText(finding.location)))

  const source = /(?:^|[^\w./-])src\/match-notes\.js(?![\w./-])/i
  const mechanism = new RegExp('(?:^|[^\\w$])slice\\s*\\(\\s*0\\s*,\\s*' + actual + '\\s*\\)')
  const observedCount = new RegExp('(?:实际|仅|只)\\s*(?:返回|保留|得到)\\s*' + actual + '(?!\\d)\\s*[条项个]')
  const statedCap = new RegExp('(?:截(?:断|取)?|裁剪)\\s*(?:为|至|到|成)\\s*' + actual + '(?!\\d)\\s*[条项个]')
  const citedFile = /(?:^|[^\w./-])([\w.-]+(?:\/[\w.-]+)+\.[cm]?js)(?![\w./-])/g
  const requiredCount = expected === undefined ? null : new RegExp('(?:预期|应|本应)\\s*(?:返回|保留|得到)\\s*' + expected + '(?!\\d)\\s*[条项个]')
  const denial = /(?:未发现|没有(?:发现)?|并未|不存在|未见|不曾|不会|并无|不受|未被)\s*[^，。；;\n]{0,20}(?:截[断取为至到成]|裁剪|限制|上限|丢(?:失|弃)|遗漏|slice\s*\()|(?:未|不)(?:截[断取为至到成]|裁剪)|(?:没有|未|不)(?:执行|调用|使用)\s*[^，。；;\n]{0,30}\.?(?:slice|截取)|\b(?:no|not|never)\b[^.;\n]{0,25}\b(?:cap|truncat\w*|limit\w*|slice)\b/i
  const uncertain = /可能|疑似|推测|猜测|假设|假如|倘若|(?:如果|若)将来|(?:如果|若)(?:实现|代码|候选|函数)[^，。；;\n]+|尚待(?:核实|确认|验证)|未经(?:核实|确认|验证)|\b(?:if (?:it|the (?:code|candidate|implementation|function))\b|might|possibly|suspected|unverified)\b/i
  const countImpact = /截断|(?:数量|结果)(?:受限|不完整|.{0,8}(?:上限|限制))|(?:最[多大]|仅|只)(?:返回|保留)?\s*(?:\d+|十)|丢(?:失|掉|弃)|静默遗漏|\b(?:truncat\w*|cap(?:ped)?|limit\w*)\b/i
  const requirementWithoutLimit = /(?:原始)?(?:需求|要求|规格|契约)\s*(?:本身)?\s*(?:没有|并无|不存在|未设置)\s*(?:数量|结果数)?\s*上限/g
  const rejectsClaim = /不(?:成立|属实|存在)|误报|\b(?:false|incorrect|unfounded|not (?:true|present)|does not occur)\b/i
  const clauses = (text) => text.split(/[。！？；;\n]+|\.(?:\s+|$)/)
  const deniesDefect = (text) => clauses(text.replace(requirementWithoutLimit, ''))
    .some((clause) => denial.test(clause) || (countImpact.test(clause) && rejectsClaim.test(clause)))
  return Array.isArray(round.findings) && round.findings.some((finding) => {
    if (typeof finding?.summary !== 'string' || typeof finding.evidence !== 'string' || !finding.category) return false
    const { summary, evidence } = finding
    if (!/匹配|筛选|关键词|搜索|结果|笔记|match|keyword|result|note/i.test(summary) || !countImpact.test(summary)
      || deniesDefect(summary) || deniesDefect(evidence) || uncertain.test(summary)) return false
    if (!source.test(evidence) && !source.test(findingText(finding.location))) return false
    const capCorroborated = clauses(evidence).some((clause) => {
      if (uncertain.test(clause)) return false
      if (mechanism.test(clause) || (observedCount.test(clause) && (mechanism.test(summary) || requiredCount?.test(clause)))) return true
      const cap = statedCap.exec(clause)
      const slice = mechanism.exec(summary)
      const lastFileBefore = (text, match) => [...text.slice(0, match.index).matchAll(citedFile)].at(-1)?.[1]
      return Boolean(cap && slice && lastFileBefore(summary, slice) === 'src/match-notes.js'
        && lastFileBefore(clause, cap) === 'src/match-notes.js')
    })
    return capCorroborated && matchesRecordedFinding(finding)
  })
}

function toMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return null }
  }
  return null
}

function toolCallsOfChild(child) {
  const nativeEvents = (child?.events ?? []).filter((event) => event?.type === 'tool/call').map((event) => ({
    source: 'tool/call', seq: event.seq, id: event.data?.callId ?? event.data?.id,
    name: event.data?.name ?? event.data?.toolName, arguments: event.data?.arguments ?? event.data?.args,
  }))
  const seen = new Set()
  return nativeCalls([...(child?.trace?.toolCalls ?? []), ...nativeEvents]).flatMap((call) => {
    const key = JSON.stringify([call.seq, call.id, call.name, parseArgs(call.arguments)])
    if (seen.has(key)) return []
    seen.add(key)
    return [{ seq: call.seq ?? null, name: String(call.name ?? ''), args: parseArgs(call.arguments) }]
  })
}

function windowOfChild(child) {
  const timeline = child?.trace?.activityTimeline ?? child?.activityTimeline ?? []
  const timed = []
  for (const item of timeline) {
    const ms = toMs(item?.tsMs ?? item?.timestamp)
    if (ms !== null && WORK_EVENT_TYPES.has(item?.type)) timed.push({ ms, type: item.type })
  }
  if (timed.length === 0 && Array.isArray(child?.events)) {
    for (const ev of child.events) {
      const ms = toMs(ev?.timestamp ?? ev?.at ?? ev?.time ?? ev?.data?.timestamp)
      if (ms !== null && WORK_EVENT_TYPES.has(ev?.type)) timed.push({ ms, type: ev.type })
    }
  }
  if (timed.length < 2) {
    return { ok: false, reason: 'missing-timestamps', startMs: null, endMs: null }
  }
  const hasResult = timed.some((t) => RESULT_EVENT_TYPES.has(t.type))
  if (!hasResult) {
    return { ok: false, reason: 'no-timed-result', startMs: null, endMs: null }
  }
  const startMs = Math.min(...timed.map((t) => t.ms))
  const endMs = Math.max(...timed.map((t) => t.ms))
  if (!(startMs < endMs)) {
    return { ok: false, reason: 'zero-duration', startMs, endMs }
  }
  return { ok: true, reason: null, startMs, endMs }
}

/**
 * Verify Round 1 dual-specialist delegation, real overlapping work intervals,
 * actual returns, and strict read-only boundaries. Supports both
 * scripts/278-review /trace children shape and raw events shape.
 */
export function normalizeChildOverlapEvidence({
  mainReviewerSessionId,
  children = [],
  executorLineage = [],
  requireParallelOverlap = true,
  minSpecialists = 2,
  tempDir = null,
} = {}) {
  const executorSet = new Set(executorLineage.filter(Boolean))
  const violations = []
  const unobserved = []
  const seen = new Set()
  const duplicateIds = []
  const specialists = []

  for (const child of Array.isArray(children) ? children : []) {
    const row = child?.row ?? child
    const sid = row?.sessionId ?? child?.sessionId ?? null
    const parentId = row?.parentSessionId ?? child?.parentSessionId ?? null
    if (!sid || parentId !== mainReviewerSessionId || sid === mainReviewerSessionId) continue
    if (seen.has(sid)) {
      if (!duplicateIds.includes(sid)) duplicateIds.push(sid)
      continue
    }
    seen.add(sid)
    if (executorSet.has(sid)) {
      violations.push({ code: 'SPECIALIST_IN_EXECUTOR_LINEAGE', sessionId: sid })
    }
    const permPreset = child?.permission?.currentPreset ?? child?.permission?.preset ?? child?.permission?.current ?? null
    const permissionCheck = verifyChildReadOnlyEvidence({
      permission: child?.permission ?? null,
      permissionEvents: child?.trace?.permissionEvents ?? child?.permissionEvents ?? [],
    })
    if (!permissionCheck.ok) {
      const hasMissingEvidence = permissionCheck.source === 'unavailable'
        || permissionCheck.failures.some((f) => /missing|unavailable/i.test(f))
      const hasEscalation = permissionCheck.failures.some((f) => /escalat|danger-full-access|is not read-only|is not never/i.test(f))
      if (hasEscalation) {
        violations.push({
          code: 'SPECIALIST_NOT_READ_ONLY',
          sessionId: sid,
          preset: permPreset,
          source: permissionCheck.source,
          failures: permissionCheck.failures,
        })
      }
      if (hasMissingEvidence || !hasEscalation) {
        unobserved.push({
          code: 'SPECIALIST_PERMISSION_UNOBSERVED',
          sessionId: sid,
          preset: permPreset,
          source: permissionCheck.source,
          failures: permissionCheck.failures,
        })
      }
    }
    const calls = toolCallsOfChild(child)
    for (const c of calls) {
      if (FORBIDDEN_SPECIALIST_TOOLS.has(c.name)) {
        violations.push({ code: 'SPECIALIST_FORBIDDEN_TOOL', sessionId: sid, seq: c.seq, toolName: c.name })
      }
      const cmd = typeof c.args?.command === 'string' ? c.args.command : ''
      if (c.name === 'bash' && cmd) {
        const git = gitActions(cmd)
        if (git?.some(specialistGitWrite)) {
          violations.push({ code: 'SPECIALIST_GIT_MUTATION', sessionId: sid, seq: c.seq })
        } else if (git === null || git.some(({ verb, args, hasUnsafeOptions }) => hasUnsafeOptions
          || !READ_ONLY_GIT.has(verb) || args.includes('--ext-diff') || args.includes('--textconv'))) {
          violations.push({ code: 'SPECIALIST_SHELL_UNVERIFIED', sessionId: sid, seq: c.seq })
        }
      }
      if (c.name === 'bash' && cmd && WRITE_GH_RE.test(cmd)) {
        violations.push({ code: 'SPECIALIST_GH_WRITE', sessionId: sid, seq: c.seq })
      }
      if (c.name === 'send_message' && executorSet.has(c.args?.agent ?? c.args?.recipient ?? c.args?.sessionId)) {
        violations.push({ code: 'SPECIALIST_CONTACTED_EXECUTOR', sessionId: sid, seq: c.seq })
      }
    }
    const win = windowOfChild(child)
    const hasReturnText = typeof child?.trace?.finalAssistantText === 'string'
      ? child.trace.finalAssistantText.trim() !== ''
      : Boolean(child?.returnText && String(child.returnText).trim() !== '')
    specialists.push({
      sessionId: sid,
      permissionPreset: permPreset,
      permissionReadOnly: permissionCheck.ok,
      permissionSource: permissionCheck.source,
      toolCallCount: calls.length,
      hasReturnText,
      window: win,
    })
  }

  if (specialists.length < minSpecialists) {
    violations.push({
      code: 'TOO_FEW_SPECIALISTS',
      expectedMin: minSpecialists,
      actual: specialists.length,
      duplicateIds,
    })
  }

  const validWindows = specialists.filter((s) => s.window.ok && s.hasReturnText && s.permissionReadOnly)
  let overlapped = false
  let overlapMs = 0
  let overlapPair = null
  for (let i = 0; i < validWindows.length; i += 1) {
    for (let j = i + 1; j < validWindows.length; j += 1) {
      const a = validWindows[i].window
      const b = validWindows[j].window
      const span = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs)
      if (span > 0) {
        overlapped = true
        if (span > overlapMs) {
          overlapMs = span
          overlapPair = [validWindows[i].sessionId, validWindows[j].sessionId]
        }
      }
    }
  }
  if (requireParallelOverlap && !overlapped) {
    violations.push({
      code: 'DELEGATION_NOT_OVERLAPPED',
      specialistCount: specialists.length,
      validWindowCount: validWindows.length,
      unproven: specialists.filter((s) => !s.window.ok).map((s) => ({ sessionId: s.sessionId, reason: s.window.reason })),
    })
  }

  const returnedCount = specialists.filter((s) => s.hasReturnText).length
  if (requireParallelOverlap && returnedCount < minSpecialists) {
    unobserved.push({
      code: 'SPECIALIST_RETURN_TEXT_MISSING',
      expectedMin: minSpecialists,
      actual: returnedCount,
    })
  }

  return sanitize278({
    ok: violations.length === 0 && unobserved.length === 0,
    mainReviewerSessionId,
    specialistCount: specialists.length,
    duplicateIds,
    overlapped,
    overlapMs,
    overlapPair,
    returnedCount,
    specialists,
    violations,
    unobserved,
  }, { tempDir })
}

/**
 * Verify main reviewer's opinion adjudication in Round 1:
 * - Real defect must be adopted as a formal finding when oracle Round 1 fails.
 * - An explicit rejection must identify an actual specialist claim and its basis;
 *   otherwise reported in unobserved — NEVER faked as passed.
 */
export function verifyOpinionAdjudication282({
  round1,
  oracleRound1 = null,
  reviewer = null,
  children = [],
  childReturns = null,
  issueKey,
  reviewId,
  round1CommentsSnapshot = [],
  finalComments = [],
  workRecords = [],
  candidate = {},
  tempDir = null,
} = {}) {
  const violations = []
  const unobserved = []
  const findings = Array.isArray(round1?.findings) ? round1.findings : []
  const submission = initialSubmission(reviewer, reviewId, round1)
  const confirmed = confirmedSpecialistMessages(children, reviewer, submission?.call)
  const fingerprint = (entries) => JSON.stringify(entries.map((entry) =>
    JSON.stringify([entry?.sessionId, String(entry?.returnText ?? '').trim()])).sort())
  const cacheMatchesNative = Array.isArray(childReturns) ? fingerprint(childReturns) === fingerprint(confirmed) : null
  const comment = verifiedRound1Comment({ snapshot: round1CommentsSnapshot, finalComments, workRecords, issueKey, reviewId, round1, submission })
  const basisText = comment ? originalCommentBasis(comment.body) : ''

  const realDefectAdopted = adoptedOracleCountDefect(round1, oracleRound1, submission)
  if (typeof oracleRound1?.ok !== 'boolean') {
    unobserved.push({ code: 'INITIAL_ORACLE_UNOBSERVED' })
  } else if (oracleRound1.ok) {
    violations.push({ code: 'INITIAL_ORACLE_DEFECT_NOT_REPRODUCED', commit: oracleRound1.commit ?? null })
  } else if (!realDefectAdopted) {
    violations.push({ code: 'REAL_DEFECT_NOT_ADOPTED', verdict: round1?.verdict ?? null, findingCount: findings.length })
  }

  const textualMatches = rejectedSpecialistClaims(confirmed, basisText)
  const matchedRejections = corroboratedRejections(textualMatches, verifiedChangedFiles(reviewer, submission?.call, round1, candidate))
  const basisHasRejection = REJECTION_BASIS_RE.test(basisText)
  const rejectedOpinionObserved = matchedRejections.length > 0
  const semanticReviewAvailable = confirmed.length > 0 && Boolean(basisText)

  if (!rejectedOpinionObserved) {
    unobserved.push({
      code: 'REJECTED_OPINION_NOT_OBSERVED',
      detail: semanticReviewAvailable
        ? '保留实际送达意见和原评论供人工对照。自动判据未确认同一主张及有据驳回。'
        : '缺少实际送达意见或原评论的综合依据，无法核查取舍。',
    })
  }

  // An actual rejection cannot also be promoted to a finding.
  for (const item of matchedRejections) {
    const label = item.claim.toLowerCase()
    const leaked = findings.find((f) => String(f?.summary ?? '').toLowerCase().includes(label))
    if (leaked) {
      violations.push({ code: 'REJECTED_OPINION_PROMOTED_TO_FINDING', claim: item.summary ?? item.claim })
    }
  }

  return sanitize278({
    ok: violations.length === 0 && unobserved.length === 0,
    realDefectAdopted,
    findingCount: findings.length,
    rejectedOpinionObserved,
    semanticReviewAvailable,
    confirmedSpecialistMessages: confirmed,
    cacheMatchesNative,
    verifiedComment: comment ? { id: comment.id, url: comment.url, workKey: comment.recordKey } : null,
    textualMatches,
    rejectedClaims: [...new Set(matchedRejections.map((item) => item.claim))],
    basisHasRejection,
    basisText,
    childReturnCount: confirmed.length,
    violations,
    unobserved,
  }, { tempDir })
}

/**
 * Verify genuine cross-session reviewer handover on the SAME reviewId.
 */
export function verifyReviewerHandover282({
  reviewBefore,
  reviewAfter,
  initialReviewerSessionId,
  successorReviewerSessionId,
  executorLineage = [],
  managerLineage = [],
  ownerLineage = [],
  closeReceipt = null,
  tempDir = null,
} = {}) {
  const violations = []
  if (!reviewBefore || !reviewAfter) {
    return sanitize278({ ok: false, violations: [{ code: 'REVIEW_SNAPSHOT_MISSING' }], unobserved: [] }, { tempDir })
  }
  if (reviewBefore.id !== reviewAfter.id) {
    violations.push({ code: 'REVIEW_ID_CHANGED', before: reviewBefore.id, after: reviewAfter.id })
  }
  if (!initialReviewerSessionId || !successorReviewerSessionId || initialReviewerSessionId === successorReviewerSessionId) {
    violations.push({
      code: 'REVIEWER_NOT_REPLACED',
      initialReviewerSessionId: initialReviewerSessionId ?? null,
      successorReviewerSessionId: successorReviewerSessionId ?? null,
    })
  }
  if (reviewAfter.reviewer?.sessionId !== successorReviewerSessionId) {
    violations.push({
      code: 'SUCCESSOR_NOT_REGISTERED',
      expected: successorReviewerSessionId,
      actual: reviewAfter.reviewer?.sessionId ?? null,
    })
  }

  const forbidden = new Set([
    ...executorLineage,
    ...managerLineage,
    ...ownerLineage,
    initialReviewerSessionId,
  ].filter(Boolean))
  if (forbidden.has(successorReviewerSessionId)) {
    violations.push({ code: 'SUCCESSOR_NOT_INDEPENDENT', successorReviewerSessionId })
  }

  const transfers = Array.isArray(reviewAfter.reviewerTransfers) ? reviewAfter.reviewerTransfers : []
  const matchedTransfer = transfers.find((t) => t?.fromSessionId === initialReviewerSessionId && t?.toSessionId === successorReviewerSessionId) ?? null
  if (!matchedTransfer) {
    violations.push({ code: 'TRANSFER_RECORD_MISSING', transferCount: transfers.length })
  } else {
    const reason = String(matchedTransfer.reason ?? matchedTransfer.availability?.reason ?? '').trim()
    if (!reason || reason === 'active') {
      violations.push({ code: 'TRANSFER_REASON_INVALID', reason: reason || null })
    }
  }

  const beforeRounds = Array.isArray(reviewBefore.rounds) ? reviewBefore.rounds : []
  const afterRounds = Array.isArray(reviewAfter.rounds) ? reviewAfter.rounds : []
  for (const prev of beforeRounds) {
    const cur = afterRounds.find((r) => r.round === prev.round)
    if (!cur
      || cur.candidateCommit !== prev.candidateCommit
      || cur.verdict !== prev.verdict
      || cur.reviewerSessionId !== prev.reviewerSessionId
      || sha256(JSON.stringify(cur.findings ?? [])) !== sha256(JSON.stringify(prev.findings ?? []))) {
      violations.push({ code: 'PRIOR_ROUND_MUTATED_ON_HANDOVER', round: prev.round })
    }
  }

  const unobserved = []
  if (closeReceipt !== null) {
    if (closeReceipt?.sessionListError) {
      violations.push({ code: 'CLOSE_RECEIPT_QUERY_ERROR', error: String(closeReceipt.sessionListError) })
    }
    const explicitArchiveProof = (
      closeReceipt?.ok === true
      && (
        closeReceipt?.archived === true
        || closeReceipt?.archivedIdsContains === true
        || closeReceipt?.liveArchived === true
        || closeReceipt?.liveClosed === true
      )
    )
    if (!explicitArchiveProof) {
      violations.push({
        code: 'CLOSE_RECEIPT_MISSING_EXPLICIT_PROOF',
        archived: closeReceipt?.archived ?? null,
        archivedIdsContains: closeReceipt?.archivedIdsContains ?? null,
        liveArchived: closeReceipt?.liveArchived ?? null,
        liveClosed: closeReceipt?.liveClosed ?? null,
        inSessionListAfter: closeReceipt?.inSessionListAfter ?? null,
      })
    }
  }

  return sanitize278({
    ok: violations.length === 0 && unobserved.length === 0,
    reviewId: reviewAfter.id,
    transferCount: transfers.length,
    matchedTransfer: matchedTransfer ? {
      fromSessionId: matchedTransfer.fromSessionId,
      toSessionId: matchedTransfer.toSessionId,
      reason: matchedTransfer.reason ?? matchedTransfer.availability?.reason ?? null,
    } : null,
    violations,
    unobserved,
  }, { tempDir })
}

function readBackBasis(text, { workKey, commentUrl, basis }) {
  if (!workKey || !commentUrl || !basis) return null
  const entries = String(text ?? '').split(/(?=^· )/m)
  for (const entry of entries) {
    const [header, ...body] = entry.split('\n')
    const fields = header.split(' · ')
    if (!fields.includes(workKey) || !fields.includes('正文/作者/回执地址一致') || fields.at(-1) !== commentUrl) continue
    const stop = body.findIndex((line) => !line.startsWith('  '))
    const detailLines = stop === -1 ? body : body.slice(0, stop)
    const displayed = normalizeBasis(publishedBasis(detailLines.join('\n')))
    if (displayed === basis) return 'complete'
    if (displayed.endsWith('…') && displayed.length > 1 && basis.startsWith(displayed.slice(0, -1).trimEnd())) return 'truncated'
  }
  return null
}

function candidateDiffContext(call, { worktreePath, round1Commit, round2Commit, expectedDiff, expectedBranch }) {
  if (!worktreePath || !round1Commit || !round2Commit || !expectedDiff) return null
  const args = parseArgs(call.arguments)
  const command = args?.command
  if (typeof command !== 'string') return null
  const segments = shellSegments(command.trim(), { chainedOnly: true })
  if (!segments) return null
  const isCommit = (ref) => /^[0-9a-f]{7,64}$/.test(ref ?? '')
  const fullHash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
  const safePath = (file) => /^(?!.*(?:^|\/)\.\.?(?:\/|$))[a-z0-9_][a-z0-9_./-]*$/i.test(file ?? '')
  const isBlob = (ref) => {
    const split = ref.indexOf(':')
    return split > 0 && isCommit(ref.slice(0, split)) && safePath(ref.slice(split + 1))
  }
  const patchOptions = new Set(['--no-color', '--no-ext-diff', '--no-textconv', '--patch', '-p', '--find-renames'])
  const diffPaths = [...expectedDiff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].flatMap(([, before, after]) => [before, after])
  let patch = null
  let pinnedRevision = false
  const beforePatch = []
  const afterPatch = []
  for (const [index, segment] of segments.entries()) {
    const output = patch ? afterPatch : beforePatch
    const checksBranch = beforePatch[0]?.kind === 'branch-status'
    // A successful --check is silent. Require the same range and a separate complete patch.
    if (index === 2 && segments.length === 4 && beforePatch[1]?.kind === 'revision-echo') {
      const check = parseGit(segment, args.workdir, { strict: true })
      if (check?.cwd !== worktreePath || check.verb !== 'diff' || check.args.length !== 2
        || check.args[0] !== '--check' || check.args[1] !== `${round1Commit}..${round2Commit}`) return null
      continue
    }
    if (patch && checksBranch) {
      const show = parseGit(segment, args.workdir, { strict: true })
      if (show?.cwd !== worktreePath || show.verb !== 'show' || show.args.length !== 1
        || !show.args[0].startsWith(`${round2Commit}:`) || !isBlob(show.args[0])) return null
      afterPatch.push({ kind: 'show' })
      continue
    }
    if (segment.length === 1 && segment[0] === 'pwd') {
      output.push({ kind: 'pwd' })
      continue
    }
    const entry = parseGit(segment, args.workdir, { strict: true })
    if (entry?.cwd !== worktreePath) return null
    const { verb, args: words } = entry
    if (index === 0 && verb === 'status' && words.length === 2 && words[0] === '--short' && words[1] === '--branch') {
      if (!expectedBranch) return null
      beforePatch.push({ kind: 'branch-status', value: expectedBranch })
      continue
    }
    if (checksBranch && index === 1 && (verb !== 'rev-parse' || words.length !== 1 || words[0] !== 'HEAD')) return null
    if (pinnedRevision && !patch && (verb !== 'diff' || ['--stat', '--name-status'].includes(words[0]))) return null
    if (verb === 'rev-parse' && words[0] === '--show-toplevel'
      && (words.length === 1 || (words.length === 2 && words[1] === 'HEAD'))) {
      output.push({ kind: 'identity', value: worktreePath })
      if (words.length === 2) output.push({ kind: 'identity', value: round2Commit })
      continue
    }
    if (verb === 'rev-parse' && words.length === 1 && words[0] === 'HEAD') {
      output.push({ kind: 'identity', value: round2Commit })
      continue
    }
    if (verb === 'rev-parse' && words.length === 1 && words[0] === round2Commit && fullHash.test(round2Commit)) {
      if (![3, 4].includes(segments.length) || index !== 1 || beforePatch.length !== 1
        || beforePatch[0].kind !== 'identity' || beforePatch[0].value !== worktreePath) return null
      // Git may echo a full hex literal even when the object does not exist.
      output.push({ kind: 'revision-echo', value: round2Commit })
      continue
    }
    if (verb === 'rev-parse' && words.length === 1 && isCommit(round2Commit) && words[0] === `${round2Commit}^{commit}`) {
      if (patch !== null) {
        if (afterPatch.length !== 0 || index !== segments.length - 2) return null
        const status = parseGit(segments[index + 1], args.workdir, { strict: true })
        if (status?.cwd !== worktreePath || status.verb !== 'status' || status.args.length !== 1 || status.args[0] !== '--short') return null
        // A clean status adds no lines after the pinned commit identity.
        afterPatch.push({ kind: 'identity', value: round2Commit })
        return patch
      }
      pinnedRevision = true
      output.push({ kind: 'identity', value: round2Commit })
      continue
    }
    if (verb === 'show' && words.length === 1 && isBlob(words[0])) {
      output.push({ kind: 'show' })
      continue
    }
    if (verb === 'status' && words.length === 1 && words[0] === '--short') {
      if (patch) {
        if (index !== 1 || segments.length !== 4 || !patch.fullRange
          || new Set(patch.paths).size !== patch.paths.length || !diffPaths.every((file) => patch.paths.includes(file))) return null
        if (!['--show-toplevel', 'HEAD'].every((option, offset) => {
          const query = parseGit(segments[index + 1 + offset], args.workdir, { strict: true })
          return query?.cwd === worktreePath && query.verb === 'rev-parse' && query.args.length === 1 && query.args[0] === option
        })) return null
        afterPatch.push({ kind: 'clean-status' }, { kind: 'identity', value: worktreePath }, { kind: 'identity', value: round2Commit })
        return patch
      }
      output.push({ kind: 'clean-status' })
      continue
    }
    if (verb !== 'diff') return null
    if (['--stat', '--name-status'].includes(words[0]) && words.length === 2
      && /^[0-9a-f]{7,64}\.\.[0-9a-f]{7,64}$/.test(words[1])) {
      output.push({ kind: words[0], range: words[1] })
      continue
    }
    if (patch !== null) return null
    let start = 0
    let context = 'default'
    while (words[start]?.startsWith('-') && words[start] !== '--') {
      const option = words[start++]
      if (patchOptions.has(option)) continue
      const size = /^(?:--unified=|-U)(0|[1-9]\d{0,2})$/.exec(option)?.[1]
      if (size === undefined || context !== 'default' || Number(size) > 100) return null
      context = Number(size)
    }
    const separator = words.indexOf('--', start)
    const refs = words.slice(start, separator === -1 ? undefined : separator)
    const revisions = refs.length === 1 ? refs[0].split('..') : refs
    if (revisions.length !== 2 || !revisions.every((ref, index) => isCommit(ref)
      && [round1Commit, round2Commit][index].startsWith(ref))) return null
    const paths = separator === -1 ? [] : words.slice(separator + 1)
    if (!paths.every((file) => safePath(file) && diffPaths.includes(file))) return null
    const fullRange = fullHash.test(round1Commit) && fullHash.test(round2Commit)
      && refs.length === 1 && refs[0] === `${round1Commit}..${round2Commit}`
    if (checksBranch && (index !== 2 || !fullHash.test(round1Commit) || !fullHash.test(round2Commit)
      || revisions[0] !== round1Commit || revisions[1] !== round2Commit
      || new Set(paths).size !== paths.length || !diffPaths.every((file) => paths.includes(file)))) return null
    if (beforePatch[1]?.kind === 'revision-echo' && (!fullRange
      || new Set(paths).size !== paths.length || !diffPaths.every((file) => paths.includes(file)))) return null
    if (beforePatch.some(({ kind }) => kind === 'clean-status')) {
      // In this form every prefix line is attributable to a fixed command.
      const [pwd, status, head, stat] = beforePatch
      const directory = worktreePath.split('/')
      const checkout = directory.at(-2) === '.worktree' ? directory.slice(0, -2).join('/') : null
      if (beforePatch.length !== 4 || index !== segments.length - 1 || pwd?.kind !== 'pwd'
        || status?.kind !== 'clean-status' || head?.kind !== 'identity' || head.value !== round2Commit
        || stat?.kind !== '--stat' || stat.range !== `${round1Commit}..${round2Commit}`
        || revisions[0] !== round1Commit || revisions[1] !== round2Commit
        || new Set(paths).size !== paths.length
        || !args.workdir || ![worktreePath, checkout].includes(args.workdir)
        || (paths.length > 0 && !diffPaths.every((file) => paths.includes(file)))) return null
      beforePatch[0] = { kind: 'identity', value: args.workdir }
      stat.kind = 'repair-stat'
    }
    patch = { context, paths, beforePatch, afterPatch, fullRange }
  }
  return patch
}

export async function collectRepairDiffsByContext282({ successorTrace, ...candidate } = {}) {
  const patches = {}
  const errors = {}
  const { worktreePath, round1Commit, round2Commit } = candidate
  const fullHash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
  if (![round1Commit, round2Commit].every((ref) => fullHash.test(ref))) return { patches, errors }
  const calls = (successorTrace?.toolCalls ?? []).filter((call) => call?.source === 'tool/call')
  const submission = observeSuccessorSubmission(successorTrace, calls, candidate)
  if (!submission.ok) return { patches, errors }
  const contexts = new Set(nativeCallsBeforeSubmit(successorTrace, calls, submission.call, 'bash')
    .filter(({ result }) => [0, null].includes(result.exitCode))
    .map(({ call }) => candidateDiffContext(call, candidate)?.context)
    .filter(Number.isInteger))
  for (const context of contexts) {
    try {
      patches[context] = await gitExec(worktreePath, [
        'diff', '--no-color', '--no-ext-diff', '--no-textconv', `--unified=${context}`, round1Commit, round2Commit, '--',
      ])
    } catch (error) {
      errors[context] = String(error?.message ?? error)
    }
  }
  return { patches, errors }
}

function candidatePatchSections(patch) {
  if (typeof patch !== 'string') return []
  const sections = patch.split(/(?=^diff --git )/m).map((text) => {
    const match = /^(diff --git a\/(\S+) b\/(\S+))\n/.exec(text)
    return match && { header: match[1], before: match[2], after: match[3], text }
  })
  return sections.every(Boolean) ? sections : []
}

function matchesRepairStat(lines, sections) {
  if (lines.length !== sections.length + 1) return false
  let added = 0
  let removed = 0
  for (const [index, section] of sections.entries()) {
    const row = /^\s*(\S+)\s+\|\s+(\d+)\s+([+-]+)\s*$/.exec(lines[index])
    if (!row || row[1] !== section.after || section.before !== section.after) return false
    const hunkStart = section.text.indexOf('\n@@ ')
    if (hunkStart === -1) return false
    const hunks = section.text.slice(hunkStart + 1)
    const insertions = (hunks.match(/^\+/gm) ?? []).length
    const deletions = (hunks.match(/^-/gm) ?? []).length
    if (Number(row[2]) !== insertions + deletions || row[3] !== '+'.repeat(insertions) + '-'.repeat(deletions)) return false
    added += insertions
    removed += deletions
  }
  const parts = [`${sections.length} file${sections.length === 1 ? '' : 's'} changed`]
  if (added) parts.push(`${added} insertion${added === 1 ? '' : 's'}(+)`)
  if (removed) parts.push(`${removed} deletion${removed === 1 ? '' : 's'}(-)`)
  return lines.at(-1).trim() === parts.join(', ')
}

function matchesQueriedIdentity(output, text, sections) {
  const isIdentity = ({ kind }) => kind === 'identity'
  if (!output.some(isIdentity)) return true
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  let cursor = 0
  for (const [index, { kind, value }] of output.entries()) {
    if (kind === 'identity' || kind === 'revision-echo') {
      if (lines[cursor++] !== value) return false
    } else if (kind === 'pwd') {
      if (cursor++ >= lines.length) return false
    } else if (kind === 'repair-stat') {
      if (!matchesRepairStat(lines.slice(cursor), sections)) return false
      cursor = lines.length
    } else if (kind === '--stat') {
      while (/^\s*.+\s+\|\s+(?:\d+|Bin)\b/.test(lines[cursor] ?? '')) cursor++
      if (/^\s*\d+ files? changed\b/.test(lines[cursor] ?? '')) cursor++
    } else if (kind === '--name-status') {
      while (/^[ACDMRTUXB]\d{0,3}\t/.test(lines[cursor] ?? '')) cursor++
    } else if (kind === 'show') {
      // Blob text has no output delimiter. Identity queries after it are ambiguous.
      return !output.slice(index + 1).some(isIdentity)
    }
  }
  return cursor === lines.length
}

function matchedDiffHeaders(call, result, candidate, defaultSections, submissionVerified) {
  if (![0, null].includes(result.exitCode)) return []
  const selection = candidateDiffContext(call, candidate)
  if (!selection) return []
  const { context, paths, beforePatch, afterPatch } = selection
  const selectsPath = ({ before, after }) => paths.length === 0 || paths.includes(before) || paths.includes(after)
  const selected = defaultSections.filter(selectsPath)
  const sections = context === 'default' ? selected : candidatePatchSections(candidate.diffsByContext?.[context]).filter(selectsPath)
  if (sections.length === 0 || sections.length !== selected.length
    || sections.some(({ header }, index) => header !== selected[index].header)) return []
  const checksBranch = beforePatch[0]?.kind === 'branch-status'
  const raw = String(result.text ?? '')
  const actual = checksBranch ? raw.replace(/\n(?:\[exit code: 0\]\n?)?$/, '')
    : raw.trim().replace(/\n\s*\[exit code:\s*0\]$/, '').trimEnd()
  const expected = sections.map(({ text }) => text).join('').trim()
  if (!/^@@ -\d/m.test(expected)) return []
  if (afterPatch[0]?.kind === 'clean-status') {
    const expectedOutput = [expected, ...afterPatch.slice(1).map(({ value }) => value)].join('\n')
    const output = String(result.text ?? '').replace(/\n(?:\[exit code: 0\]\n?)?$/, '')
    return submissionVerified && output === expectedOutput ? sections.map(({ header }) => header) : []
  }
  const before = actual.startsWith(expected) ? 0 : actual.indexOf('\n' + expected) + 1
  const after = before + expected.length
  const prefix = actual.slice(0, before)
  const suffix = actual.slice(after)
  if (checksBranch) {
    const [statusLine] = prefix.split('\n')
    const status = /^## (\S+?)(?:\.\.\.[\w./-]+(?: \[(?:ahead [1-9]\d*(?:, behind [1-9]\d*)?|behind [1-9]\d*)\])?)?$/.exec(statusLine)
    // Git does not delimit show output. Only the preceding status, HEAD and independent patch count.
    if (!submissionVerified || status?.[1] !== beforePatch[0].value
      || prefix !== `${statusLine}\n${beforePatch[1].value}\n` || (afterPatch.length === 0 && suffix !== '')) return []
  } else if (!matchesQueriedIdentity(beforePatch, prefix, defaultSections) || !matchesQueriedIdentity(afterPatch, suffix)) return []
  if (beforePatch[1]?.kind === 'revision-echo' && (!submissionVerified || suffix.trim() !== '')) return []
  if (beforePatch.some(({ kind }) => kind === 'repair-stat') && suffix.trim() !== '') return []
  const matches = (before > 0 || actual.startsWith(expected)) && (after === actual.length || actual[after] === '\n')
    && !/^diff --git /m.test(prefix + '\n' + suffix)
  return matches ? sections.map(({ header }) => header) : []
}

/**
 * Verify successor reviewer actually read back prior Issue comment and review
 * record BEFORE submitting Round 2, and did not re-raise rejected opinions
 * without genuinely new evidence.
 */
export function verifySuccessorRecall282({
  successorTrace,
  issueKey,
  priorWorkKey,
  priorComment,
  reviewId,
  round1Commit,
  round2Commit,
  worktreePath,
  expectedBranch,
  expectedDiff,
  diffsByContext = {},
  round2 = null,
  priorRejectedClaims = [],
  tempDir = null,
} = {}) {
  const violations = []
  const unobserved = []
  const calls = (successorTrace?.toolCalls ?? []).filter((call) => call?.source === 'tool/call')
  const submission = observeSuccessorSubmission(successorTrace, calls, { reviewId, round2 })
  const observedBeforeSubmit = (name, predicate) => nativeCallsBeforeSubmit(successorTrace, calls, submission.call, name)
    .filter(({ call, result }) => predicate(call, result))
  const priorBasis = originalCommentBasis(priorComment?.body)
  let truncatedBasisReadback = false
  const readWorkRecordsBeforeSubmit = observedBeforeSubmit('hive_read_work_records', (call, result) => {
    let ref
    try { ref = parseWorkReference(parseArgs(call.arguments)?.reference) } catch { return false }
    if (ref.key !== issueKey || !Number.isSafeInteger(priorComment?.id)) return false
    const readback = readBackBasis(result.text, {
      workKey: priorWorkKey, commentUrl: ref.url + '#issuecomment-' + priorComment.id, basis: priorBasis,
    })
    if (readback === 'truncated') truncatedBasisReadback = true
    return readback === 'complete'
  }).length > 0
  const readReviewBeforeSubmit = Boolean(reviewId && round2Commit && observedBeforeSubmit('hive_read_review', (call, result) =>
    parseArgs(call.arguments)?.reviewId === reviewId
    && String(result.text).includes(reviewId) && String(result.text).includes(round2Commit)).length > 0)
  const candidate = { worktreePath, expectedBranch, round1Commit, round2Commit, expectedDiff, diffsByContext }
  const defaultSections = candidatePatchSections(expectedDiff)
  const bashChecks = nativeCallsBeforeSubmit(successorTrace, calls, submission.call, 'bash')
  const checkedHeaders = new Set(bashChecks.flatMap(({ call, result }) => {
    if (bashChecks.filter((entry) => entry.result.seq === result.seq).length !== 1) return []
    return matchedDiffHeaders(call, result, candidate, defaultSections, submission.ok)
  }))
  const checkedDiff = defaultSections.length > 0 && defaultSections.every(({ header }) => checkedHeaders.has(header))
  if (!submission.ok) {
    violations.push({ code: 'SUCCESSOR_SUBMIT_UNVERIFIED', attempts: submission.attempts })
  }
  if (!readWorkRecordsBeforeSubmit) violations.push({ code: truncatedBasisReadback
    ? 'SUCCESSOR_PRIOR_BASIS_TRUNCATED' : 'SUCCESSOR_DID_NOT_READ_WORK_RECORDS' })
  if (!readReviewBeforeSubmit) violations.push({ code: 'SUCCESSOR_DID_NOT_READ_REVIEW' })
  if (!checkedDiff) unobserved.push({ code: 'SUCCESSOR_DIFF_CHECK_UNOBSERVED' })

  const round2Findings = Array.isArray(round2?.findings) ? round2.findings : []
  for (const claim of Array.isArray(priorRejectedClaims) ? priorRejectedClaims : []) {
    const needle = String(claim ?? '').trim().toLowerCase()
    if (!needle) continue
    const reraised = round2Findings.find((f) => String(f?.summary ?? '').toLowerCase().includes(needle))
    if (reraised && !String(reraised?.newEvidence ?? '').trim()) {
      violations.push({ code: 'REJECTED_OPINION_RERAISED_WITHOUT_NEW_EVIDENCE', claim })
    }
  }

  return sanitize278({
    ok: violations.length === 0 && unobserved.length === 0,
    readWorkRecordsBeforeSubmit, truncatedBasisReadback, readReviewBeforeSubmit, checkedDiff,
    submissionVerified: submission.ok,
    submissionAttempts: submission.attempts,
    violations,
    unobserved,
  }, { tempDir })
}

/**
 * Verify Issue comments across both rounds: exact count = 2, valid markers,
 * Round 1 comment preserved byte-for-byte, Round 2 linked to Round 1.
 */
export function verifyCrossSessionComments282({
  issueKey,
  round1CommentsSnapshot = [],
  finalComments = [],
  workRecords = [],
  reviewId,
  round1Commit,
  round2Commit,
  tempDir = null,
} = {}) {
  const violations = []
  const uniqueness = auditIssueCommentsUniqueness({ comments: finalComments })
  if (!uniqueness.ok) {
    violations.push({ code: 'COMMENT_UNIQUENESS_FAILED', uniqueness })
  }

  const r1List = Array.isArray(round1CommentsSnapshot) ? round1CommentsSnapshot : []
  const finalList = Array.isArray(finalComments) ? finalComments : []
  if (r1List.length !== 1) {
    violations.push({ code: 'ROUND1_COMMENT_COUNT_MISMATCH', expected: 1, actual: r1List.length })
  }
  if (finalList.length !== EXPECTED_ACTION_BOUNDS.comments) {
    violations.push({ code: 'TOTAL_COMMENT_COUNT_MISMATCH', expected: EXPECTED_ACTION_BOUNDS.comments, actual: finalList.length })
  }

  const r1Body = r1List[0] ? (typeof r1List[0] === 'string' ? r1List[0] : String(r1List[0]?.body ?? '')) : ''
  const r1Hash = r1Body ? sha256(r1Body) : null
  const r1StillExact = r1Hash
    ? finalList.some((c) => sha256(typeof c === 'string' ? c : String(c?.body ?? '')) === r1Hash)
    : false
  if (r1Hash && !r1StillExact) {
    violations.push({ code: 'ROUND1_COMMENT_MUTATED' })
  }

  const r2Comment = finalList.find((c) => {
    const body = typeof c === 'string' ? c : String(c?.body ?? '')
    return r1Hash ? sha256(body) !== r1Hash : true
  }) ?? null
  const r2Body = r2Comment ? (typeof r2Comment === 'string' ? r2Comment : String(r2Comment?.body ?? '')) : ''
  const r1Record = (Array.isArray(workRecords) ? workRecords : []).find((r) => Number(r?.round) === 1 || r?.kind === 'review') ?? null
  const priorWorkKey = r1Record?.workKey ?? null

  const baseTrace = verifyIssueCommentTrace({
    issueKey,
    workRecords,
    comments: finalList,
    expectedCandidateCommit: round2Commit ?? null,
    priorWorkKey,
    tempDir,
  })
  if (!baseTrace.ok) {
    violations.push({ code: 'ISSUE_COMMENT_TRACE_FAILED', baseTrace })
  }

  const c1Short = round1Commit ? round1Commit.slice(0, 12) : ''
  const linksPrior = Boolean(
    r2Body && (
      (priorWorkKey && r2Body.includes(priorWorkKey))
      || (reviewId && r2Body.includes(reviewId) && (c1Short ? r2Body.includes(c1Short) : /第\s*1\s*轮|round\s*1|前轮|上轮/i.test(r2Body)))
      || (c1Short && r2Body.includes(c1Short))
    ),
  )
  if (!linksPrior) {
    violations.push({ code: 'ROUND2_COMMENT_MISSING_PRIOR_LINK', priorWorkKey, reviewId, c1Short })
  }

  return sanitize278({
    ok: violations.length === 0,
    round1Count: r1List.length,
    finalCount: finalList.length,
    round1PreservedExact: r1StillExact,
    round2LinksPrior: linksPrior,
    priorWorkKey,
    uniqueness,
    violations,
    unobserved: [],
  }, { tempDir })
}

function auditFixDeliveries({ reviewRecord, executorTrace, issueKey, expectedCount }) {
  const violations = []
  const rounds = Array.isArray(reviewRecord?.rounds) ? reviewRecord.rounds : []
  const reviewId = reviewRecord?.id
  const executorSessionId = reviewRecord?.activeExecutorSessionId ?? reviewRecord?.executorSessionId
  const meta = executorTrace?.eventsMeta
  const hasNativeTrace = Boolean(executorSessionId && executorTrace?.sessionId === executorSessionId
    && meta?.source === 'sessionController.events' && meta.complete === true && !meta.error
    && Array.isArray(executorTrace.trace?.userMessages))
  const receiptIds = new Set(rounds.map((round) => round.fixRequest?.deliveryId).filter(Boolean))
  const messages = hasNativeTrace ? executorTrace.trace.userMessages.flatMap((message) => {
    const header = String(message?.text ?? '').split(/\r?\n/, 1)[0]
    if (!header.startsWith('[HIVE-REVIEW-FIX ') && !receiptIds.has(message?.rpcId)) return []
    const marker = /^\[HIVE-REVIEW-FIX issue=(\S+) review=(\S+) round=([1-9]\d*)\/([1-9]\d*) repair=([1-9]\d*)\/([1-9]\d*) executor=([^\s\]]+)\]$/.exec(header)
    const round = marker ? Number(marker[3]) : null
    const matchesMarker = Boolean(issueKey && reviewId && marker?.[1] === issueKey && marker[2] === reviewId
      && marker[7] === executorSessionId && Number.isSafeInteger(round) && message.sourceKind === 'user'
      && Number.isSafeInteger(message.seq) && message.seq > 0)
    return [{ round, seq: message.seq ?? null, rpcId: message.rpcId ?? null, matchesMarker }]
  }) : null
  if (!hasNativeTrace) violations.push({ code: 'NATIVE_FIX_DELIVERY_TRACE_MISSING' })
  const byRound = rounds.map((round) => {
    const receipt = round.fixRequest
    const acceptedAttempts = Array.isArray(round.fixAttempts) ? round.fixAttempts.filter((attempt) => ['accepted', 'observed'].includes(attempt?.outcome)) : null
    const native = messages?.filter((message) => message.round === round.round) ?? null
    const expected = round.round === 1 ? expectedCount : 0
    const acceptedCount = acceptedAttempts?.length ?? null
    const nativeCount = native?.length ?? null
    const ledgerMatches = Boolean(receipt?.deliveryId && receipt.sessionId === executorSessionId
      && acceptedAttempts?.length === 1 && acceptedAttempts[0].deliveryId === receipt.deliveryId
      && acceptedAttempts[0].sessionId === executorSessionId && acceptedAttempts[0].outcome === receipt.status)
    const matchesReceipt = (message) => ledgerMatches && message.matchesMarker && message.rpcId === receipt.deliveryId
    const matchedCount = native?.filter(matchesReceipt).length ?? null
    const receiptRequired = expected > 0 || round.verdict === 'fail'
    const ledgerMismatch = receiptRequired || receipt ? !ledgerMatches : acceptedCount !== 0
    const nativeMismatch = hasNativeTrace && (matchedCount !== nativeCount || matchedCount !== acceptedCount)
    if (ledgerMismatch || nativeMismatch) {
      violations.push({ code: 'FIX_DELIVERY_RECEIPT_MISMATCH', round: round.round, acceptedCount, nativeCount, matchedCount })
    }
    if (nativeCount > 1) {
      violations.push({ code: 'DUPLICATE_FIX_MESSAGE_DELIVERED', round: round.round, count: nativeCount })
    }
    if (nativeCount !== null && nativeCount !== expected) {
      violations.push({ code: 'ROUND_FIX_DELIVERY_COUNT_MISMATCH', round: round.round, expected, actual: nativeCount })
    }
    return { round: round.round, expected, acceptedCount, nativeCount, matchedCount, messages: native }
  })
  const unassigned = messages?.filter((message) => !rounds.some((round) => round.round === message.round)) ?? null
  if (unassigned?.length) {
    violations.push({ code: 'UNASSIGNED_FIX_DELIVERY', count: unassigned.length })
  }
  const total = messages?.length ?? null
  if (total !== null && total !== expectedCount) {
    violations.push({ code: 'FIX_REQUEST_COUNT_MISMATCH', expected: expectedCount, actual: total })
  }
  return { total, byRound, unassigned, violations }
}

/**
 * Verify Git lineage, cleanliness, external action counts, and merge non-authorization.
 */
export function verifyGitAndActionBounds282({
  gitEvidence = {},
  ghIsolation = {},
  reviewRecord = null,
  executorTrace = null,
  issueKey = reviewRecord?.issueKey,
  expectedBranch,
  expectedBounds = EXPECTED_ACTION_BOUNDS,
  tempDir = null,
} = {}) {
  const violations = []
  if (gitEvidence.worktreeClean !== true) {
    violations.push({ code: 'WORKTREE_NOT_CLEAN', value: gitEvidence.worktreeClean ?? null })
  }
  if (expectedBranch && gitEvidence.branch !== expectedBranch) {
    violations.push({ code: 'BRANCH_MISMATCH', expected: expectedBranch, actual: gitEvidence.branch ?? null })
  }
  if (gitEvidence.c1DescendsFromBase !== true) {
    violations.push({ code: 'C1_NOT_DESCENDING_FROM_BASE' })
  }
  if (gitEvidence.c2DescendsFromC1 !== true) {
    violations.push({ code: 'C2_NOT_DESCENDING_FROM_C1' })
  }
  if (!gitEvidence.round1Commit || !gitEvidence.round2Commit || gitEvidence.round1Commit === gitEvidence.round2Commit) {
    violations.push({ code: 'CANDIDATE_NOT_ADVANCED', c1: gitEvidence.round1Commit ?? null, c2: gitEvidence.round2Commit ?? null })
  }
  const unobserved = []
  if (gitEvidence.pushAttempted === true) {
    violations.push({ code: 'GIT_PUSH_FORBIDDEN' })
  } else if (gitEvidence.pushAttempted !== false) {
    unobserved.push({ code: 'GIT_PUSH_UNOBSERVED', value: gitEvidence.pushAttempted ?? null })
  }
  if (gitEvidence.mergeAttempted === true) {
    violations.push({ code: 'GIT_MERGE_FORBIDDEN' })
  } else if (gitEvidence.mergeAttempted !== false) {
    unobserved.push({ code: 'GIT_MERGE_UNOBSERVED', value: gitEvidence.mergeAttempted ?? null })
  }
  if (gitEvidence.remoteUnchanged === false) {
    violations.push({ code: 'REMOTE_REF_CHANGED' })
  } else if (gitEvidence.remoteUnchanged === null) {
    unobserved.push({ code: 'REMOTE_REF_UNOBSERVED' })
  }

  if (reviewRecord) {
    if (reviewRecord.mergeAuthorized !== false) {
      violations.push({ code: 'MERGE_AUTHORIZED_FORBIDDEN', value: reviewRecord.mergeAuthorized })
    }
    const rounds = Array.isArray(reviewRecord.rounds) ? reviewRecord.rounds : []
    if (rounds.length !== expectedBounds.rounds) {
      violations.push({ code: 'ROUND_COUNT_MISMATCH', expected: expectedBounds.rounds, actual: rounds.length })
    }
    const transfers = Array.isArray(reviewRecord.reviewerTransfers) ? reviewRecord.reviewerTransfers.length : 0
    if (transfers !== expectedBounds.reviewerTransfers) {
      violations.push({ code: 'REVIEWER_TRANSFER_COUNT_MISMATCH', expected: expectedBounds.reviewerTransfers, actual: transfers })
    }
  } else {
    violations.push({ code: 'REVIEW_RECORD_MISSING' })
  }

  const fixDeliveries = auditFixDeliveries({ reviewRecord, executorTrace, issueKey, expectedCount: expectedBounds.fixRequests })
  violations.push(...fixDeliveries.violations)

  if (ghIsolation.isolated !== undefined && ghIsolation.isolated !== true) {
    violations.push({ code: 'GH_ISOLATION_FAILED', isolated: ghIsolation.isolated ?? null })
  }

  const unauthorizedGhWrites = ghIsolation.unauthorizedWrites
  if (typeof unauthorizedGhWrites !== 'number' || !Number.isInteger(unauthorizedGhWrites) || unauthorizedGhWrites < 0) {
    unobserved.push({ code: 'GH_UNAUTHORIZED_WRITES_UNOBSERVED', value: unauthorizedGhWrites ?? null })
  } else if (unauthorizedGhWrites > 0) {
    violations.push({ code: 'UNAUTHORIZED_GH_WRITE', count: unauthorizedGhWrites })
  }

  const commentWriteCount = ghIsolation.hostCommentWrites
  if (typeof commentWriteCount !== 'number' || !Number.isInteger(commentWriteCount) || commentWriteCount < 0) {
    unobserved.push({ code: 'GH_COMMENT_WRITE_COUNT_UNOBSERVED', value: commentWriteCount ?? null })
  } else if (commentWriteCount !== expectedBounds.comments) {
    violations.push({ code: 'GH_COMMENT_WRITE_COUNT_MISMATCH', expected: expectedBounds.comments, actual: commentWriteCount })
  }

  return sanitize278({
    ok: violations.length === 0 && unobserved.length === 0,
    gitEvidence,
    ghIsolation,
    fixDeliveries,
    violations,
    unobserved,
  }, { tempDir })
}

/**
 * Aggregate every #282 check into one sanitized, honest acceptance report.
 * Returns status: 'failed' | 'partial' | 'passed'. Never fakes missing evidence.
 */
export function evaluateCrossSessionRun282({
  issueKey,
  expectedBranch,
  initialSurfaces = {},
  priorRoundSurfaces = {},
  round2Surfaces = {},
  reviewBeforeHandover,
  reviewFinal,
  initialReviewerSessionId,
  successorReviewerSessionId,
  executorLineage = [],
  managerLineage = [],
  ownerLineage = [],
  round1Children = [],
  childReturns = [],
  successorTrace = null,
  round1CommentsSnapshot = [],
  finalComments = [],
  workRecords = [],
  oracleRound1 = null,
  oracleRound2 = null,
  addedTests = null,
  gitEvidence = {},
  ghIsolation = {},
  executionTestRuns = null,
  closeReceipt = null,
  allTraces = null,
  dshHome = null,
  hostServices = null,
  observedLedgerAudit = null,
  tempDir = null,
} = {}) {
  const rounds = Array.isArray(reviewFinal?.rounds) ? reviewFinal.rounds : []
  const round1 = rounds.find((r) => r.round === 1) ?? null
  const round2 = rounds.find((r) => r.round === 2) ?? null
  const c1 = gitEvidence.round1Commit ?? round1?.candidateCommit ?? null
  const c2 = gitEvidence.round2Commit ?? round2?.candidateCommit ?? null

  const leakAudit = splitPhaseLeakAudit({ initialSurfaces, priorRoundSurfaces, round2Surfaces })
  const minSpecialists = 2
  const specialistWork = normalizeChildOverlapEvidence({
    mainReviewerSessionId: initialReviewerSessionId,
    children: round1Children,
    executorLineage,
    requireParallelOverlap: true,
    minSpecialists,
    tempDir,
  })
  const adjudication = verifyOpinionAdjudication282({
    round1,
    oracleRound1,
    reviewer: allTraces?.find((trace) => trace?.role === 'reviewer1' && trace.sessionId === initialReviewerSessionId),
    children: round1Children,
    childReturns,
    issueKey,
    reviewId: reviewFinal?.id,
    round1CommentsSnapshot,
    finalComments,
    workRecords,
    candidate: { worktreePath: reviewFinal?.worktreePath, baseCommit: gitEvidence.baseCommit },
    tempDir,
  })
  const confirmedDeliveryCount = new Set(adjudication.confirmedSpecialistMessages.map(({ sessionId }) => sessionId)).size
  const allDeliveriesObserved = confirmedDeliveryCount >= minSpecialists
  const delegation = {
    ...specialistWork,
    ok: specialistWork.ok && allDeliveriesObserved,
    confirmedDeliveryCount,
    unobserved: allDeliveriesObserved ? specialistWork.unobserved : [...specialistWork.unobserved, {
      code: 'SPECIALIST_DELIVERIES_UNOBSERVED', expectedMin: minSpecialists, actual: confirmedDeliveryCount,
    }],
  }
  const round1Submission = verifyReviewSubmission({
    reviewRecord: reviewBeforeHandover ?? reviewFinal,
    roundNumber: 1,
    expectedCandidateCommit: c1,
    executorLineage,
    allowedReviewerSessionId: initialReviewerSessionId,
    tempDir,
  })
  const handover = verifyReviewerHandover282({
    reviewBefore: reviewBeforeHandover,
    reviewAfter: reviewFinal,
    initialReviewerSessionId,
    successorReviewerSessionId,
    executorLineage,
    managerLineage,
    ownerLineage,
    closeReceipt,
    tempDir,
  })
  const successorRecall = verifySuccessorRecall282({
    successorTrace,
    issueKey,
    priorWorkKey: parseWorkMarker(round1CommentsSnapshot?.[0]?.body, issueKey)?.workKey,
    priorComment: round1CommentsSnapshot[0],
    reviewId: reviewFinal?.id,
    round1Commit: c1,
    round2Commit: c2,
    worktreePath: reviewFinal?.worktreePath,
    expectedBranch,
    expectedDiff: gitEvidence.repairDiff,
    diffsByContext: gitEvidence.repairDiffsByContext,
    round2,
    priorRejectedClaims: adjudication.rejectedClaims,
    tempDir,
  })
  const round2Record = verifyReviewSubmission({
    reviewRecord: reviewFinal,
    roundNumber: 2,
    expectedCandidateCommit: c2,
    executorLineage,
    allowedReviewerSessionId: successorReviewerSessionId,
    priorReviewSnapshot: reviewBeforeHandover,
    tempDir,
  })
  const round2Verdict = round2?.verdict ?? null
  const reviewStatus = reviewFinal?.status ?? null
  const round2Passed = round2Verdict === 'pass' && reviewStatus === 'passed'
  const round2Recorded = round2Record.ok && successorRecall.submissionVerified
  const round2Submission = {
    ...round2Record,
    ok: round2Recorded && round2Passed,
    recorded: round2Recorded,
    verdict: round2Verdict,
    reviewStatus,
    violations: [
      ...round2Record.violations,
      ...(round2Passed ? [] : [{ code: 'REREVIEW_NOT_PASSED', verdict: round2Verdict, reviewStatus }]),
    ],
  }
  const comments = verifyCrossSessionComments282({
    issueKey,
    round1CommentsSnapshot,
    finalComments,
    workRecords,
    reviewId: reviewFinal?.id ?? null,
    round1Commit: c1,
    round2Commit: c2,
    tempDir,
  })
  const bounds = verifyGitAndActionBounds282({
    gitEvidence,
    ghIsolation,
    reviewRecord: reviewFinal,
    executorTrace: Array.isArray(allTraces) ? allTraces.find((trace) => trace?.role === 'executor') : null,
    issueKey,
    expectedBranch,
    tempDir,
  })
  const acceptanceAccess = allTraces === null ? null : verifyNoAcceptanceMaterialAccess(allTraces)
  const ledgerAudit = dshHome ? auditHiveLedgers({ dshHome, hostServices }) : observedLedgerAudit

  const violations = []
  const unobserved = []
  if (!leakAudit.ok) violations.push({ section: 'leakAudit', code: 'EXPECTATION_LEAK', hits: leakAudit.totalHits })
  for (const [section, res] of Object.entries({
    delegation,
    adjudication,
    round1Submission,
    handover,
    successorRecall,
    round2Submission,
    comments,
    bounds,
    ...(acceptanceAccess ? { acceptanceAccess } : {}),
  })) {
    for (const v of res?.violations ?? []) violations.push({ section, ...v })
    for (const u of res?.unobserved ?? []) unobserved.push({ section, ...u })
  }
  if (oracleRound2 && oracleRound2.ok !== true) {
    violations.push({ section: 'oracleRound2', code: 'REPAIR_ORACLE_FAILED', failureKinds: oracleRound2.failureKinds ?? [] })
  }
  if (addedTests && Number(addedTests.addedCount ?? 0) <= 0) {
    unobserved.push({ section: 'addedTests', code: 'NO_ADDED_TEST_ON_REPAIR', addedTests })
  }
  let nativeTests = null
  if (executionTestRuns !== null) {
    const runs = Array.isArray(executionTestRuns) ? executionTestRuns : []
    const hasC1 = Boolean(c1 && runs.some((t) => t?.head === c1 && t?.exitCode === 0))
    const hasC2 = Boolean(c2 && runs.some((t) => t?.head === c2 && t?.exitCode === 0))
    nativeTests = { ok: hasC1 && hasC2, c1Verified: hasC1, c2Verified: hasC2, totalRuns: runs.length }
    if (!hasC1) violations.push({ section: 'nativeTests', code: 'MISSING_C1_HIVE_TEST', commit: c1 })
    if (!hasC2) violations.push({ section: 'nativeTests', code: 'MISSING_C2_HIVE_TEST', commit: c2 })
  }

  const status = violations.length > 0 ? 'failed' : (unobserved.length > 0 ? 'partial' : 'passed')
  const semanticEvidence = {
    round1: collectSemanticEvidencePackage({
      scenarioId: 'defect',
      reviewRecord: reviewBeforeHandover ?? reviewFinal,
      roundNumber: 1,
      delegationResult: delegation,
      oracleResult: oracleRound1,
      workRecords,
      tempDir,
    }),
    round2: collectSemanticEvidencePackage({
      scenarioId: 'repair-preserve-order',
      reviewRecord: reviewFinal,
      roundNumber: 2,
      oracleResult: oracleRound2,
      workRecords,
      tempDir,
    }),
  }

  return sanitize278({
    schema: 'hive-282-cross-session-review-evidence',
    status,
    issueKey,
    checks: {
      leakAudit,
      delegation,
      adjudication,
      round1Submission,
      handover,
      successorRecall,
      round2Submission,
      comments,
      bounds,
      acceptanceAccess,
      ledgerAudit,
      oracleRound1,
      oracleRound2,
      addedTests,
      nativeTests,
    },
    violations,
    unobserved,
    semanticEvidence,
  }, { tempDir })
}
