// Asynchronous owner/manager handoff service for Ghost Hive.
// Keeps permanent manager and read-only owner sessions responsive while standard
// maintenance (worktree-ignore, account-pin, check-status) and bounded lightweight
// delegated tasks run in separate native DSH sessions. The queue only dispatches.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { allSpaceRepos, displayRepository, repositoryKey, resolveRepository } from './multi-repo.js'
import { spaceLifecycleOf } from './store.js'
import { isBusinessRepo } from './standalone/model.js'
import { assertExecutionWorkspace, assertGroupedSession, matchesBinding, workspaceDirectory } from './workspace.js'
import { inspectRepository, sanitizeRemoteUrl } from './inspect.js'
import { accountPlan, pinAccount } from './repository-account.js'
import { assertMainCheckoutUnchanged, initializeWorktreeIgnore, repositoryGitEnv, pendingRepoWrite, repoWriteLockStatus, snapshotMainCheckout, withRepoWriteLock } from './worktree.js'
import { assertWorkspaceMembership, createExecutionSession, readSessionEvents, summarizeDelivery } from './execution.js'
import { redactSensitiveText } from './redact.js'

const execFileAsync = promisify(execFile)

export const OWNER_TASK_BATCH_PREFIX = '[HIVE-OWNER-TASK-BATCH] '
export const OWNER_TASK_RESULT_PREFIX = '[HIVE-OWNER-TASK-RESULT] '
export const OWNER_TASK_OPERATIONS = Object.freeze([
  'worktree-ignore',
  'account-pin',
  'check-status',
  'delegate-investigation',
  'delegate-maintenance',
])
export const OWNER_TASK_ACTIONS = Object.freeze([
  'submit',
  'pause',
  'resume',
  'revoke',
  'retry-notification',
  'escalate',
])

const WRITE_OPS = new Set(['worktree-ignore', 'account-pin', 'delegate-maintenance'])
const DELEGATE_OPS = new Set(['delegate-investigation', 'delegate-maintenance'])
const TERMINAL_STATUSES = new Set(['succeeded', 'already-satisfied', 'blocked', 'failed', 'unknown', 'revoked', 'escalated'])
const EXCEPTION_STATUSES = new Set(['blocked', 'failed', 'unknown', 'escalated'])
const FORBIDDEN_KEYS = new Set([
  'script', 'command', 'cmd', 'shell', 'cwd', 'path', 'workspacePath', 'repoPath',
  'permissionPreset', 'permission', 'sandbox', 'env', 'execPath', 'args', 'argv',
])
const SECRET_KEYS = new Set([
  'token', 'password', 'passwd', 'secret', 'credential', 'credentials',
  'apikey', 'api_key', 'ghtoken', 'gh_token', 'githubtoken', 'github_token',
  'authorizationheader', 'privatekey', 'private_key',
])
const DEFAULT_MAX_MAINTENANCE_CONCURRENCY = 4
const DEFAULT_MAX_DELEGATE_CONCURRENCY = 2
const DEFAULT_STALL_THRESHOLD_MS = 10 * 60 * 1000
const MAX_STORE_HISTORY = 500

export class OwnerAsyncError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'OwnerAsyncError'
    this.code = code
    if (details !== null && details !== undefined) this.details = details
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function safeText(value, maxLen = 500) {
  const text = redactSensitiveText(String(value ?? '')).trim()
  return text.length > maxLen ? text.slice(0, maxLen) : text
}

function canonicalizePath(dir) {
  try { return fs.realpathSync(dir) } catch { return path.resolve(String(dir ?? '')) }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

function assertSafeObject(value, label = 'params', seen = new Set()) {
  if (value === null || value === undefined || typeof value !== 'object') return
  if (seen.has(value)) throw new OwnerAsyncError('OWNER_TASK_INVALID_PARAMS', `${label} 包含循环引用。`)
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) assertSafeObject(item, label, seen)
    return
  }
  for (const key of Object.keys(value)) {
    const lower = key.toLowerCase()
    if (FORBIDDEN_KEYS.has(key) || FORBIDDEN_KEYS.has(lower)) {
      throw new OwnerAsyncError('OWNER_TASK_FORBIDDEN_FIELD', `禁止通过 ${label}.${key} 指定任意脚本、路径、环境或权限。`)
    }
    if (SECRET_KEYS.has(lower)) {
      throw new OwnerAsyncError('OWNER_TASK_SECRET_FORBIDDEN', `禁止在 ${label}.${key} 中传入凭据或密钥。`)
    }
    assertSafeObject(value[key], `${label}.${key}`, seen)
  }
}

function extractMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function parseEventTimeIso(event) {
  if (typeof event?.time === 'number' && Number.isFinite(event.time)) return new Date(event.time).toISOString()
  if (typeof event?.time === 'string' && !Number.isNaN(Date.parse(event.time))) return new Date(event.time).toISOString()
  return null
}

/**
 * Read the latest human user/message inside the still-running current turn.
 * Mirrors lib/final-merge.js readNativeApprovalTurn: stops at turn/start or
 * turn/end and skips non-user sources. Never accepts model arguments as proof.
 */
export async function readNativeUserTurn(agent, ctx = null) {
  const sessionId = typeof agent?.session?.id === 'string' && agent.session.id.trim() !== ''
    ? agent.session.id.trim()
    : (typeof agent?.id === 'string' && agent.id.trim() !== '' ? agent.id.trim() : null)
  if (!sessionId) {
    throw new OwnerAsyncError('AUTHORIZATION_SOURCE_REQUIRED', '缺少原生调用会话身份，无法验证用户授权。')
  }
  let raw = null
  if (typeof agent?.session?.readEvents === 'function') {
    raw = await agent.session.readEvents()
  } else if (typeof agent?.session?.snapshotEvents === 'function') {
    raw = agent.session.snapshotEvents()
  } else if (typeof agent?.snapshotEvents === 'function') {
    raw = agent.snapshotEvents()
  } else {
    const live = typeof ctx?.sessions?.get === 'function' ? ctx.sessions.get(sessionId) : null
    if (typeof live?.readEvents === 'function') raw = await live.readEvents()
    else if (typeof live?.snapshotEvents === 'function') raw = live.snapshotEvents()
  }
  if (!Array.isArray(raw)) {
    throw new OwnerAsyncError('AUTHORIZATION_SOURCE_REQUIRED', '没有真实原生会话事件流；工具参数或模型声明不构成授权。')
  }
  const events = raw
    .map(record => (record?.type === 'event' ? record.event : record))
    .filter(event => event && Number.isSafeInteger(event.seq) && typeof event.type === 'string')
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event.type === 'turn/end' || event.type === 'turn/start') {
      throw new OwnerAsyncError('AUTHORIZATION_SOURCE_REQUIRED', '当前回合没有真实用户授权消息（旧回合或已结束回合不能授权写入）。')
    }
    if (event.type !== 'user/message') continue
    const message = event.data
    if (!message || message.role !== 'user' || message.source?.kind !== 'user') continue
    const at = parseEventTimeIso(event)
    if (!at) throw new OwnerAsyncError('AUTHORIZATION_SOURCE_REQUIRED', '原生用户消息缺少有效时间戳。')
    const text = extractMessageText(message).trim()
    if (!text) throw new OwnerAsyncError('AUTHORIZATION_SOURCE_REQUIRED', '当前用户消息为空。')
    if (/^\s*\[HIVE-/i.test(text)) {
      throw new OwnerAsyncError('AUTHORIZATION_SOURCE_FORBIDDEN', 'Hive 协议信封或咨询内容不构成用户写入授权。')
    }
    return { sessionId, seq: event.seq, at, source: 'user', text }
  }
  throw new OwnerAsyncError('AUTHORIZATION_SOURCE_REQUIRED', '当前回合没有真实用户消息；模型自拟、咨询文本或外部评论不能授权写入。')
}

const QUESTION_RE = /(?:是否|能否|可否|可以吗|如何|怎么|怎样|要不要|为什么|为何|\b(?:should|could|can|would)\s+we\b|\bhow\s+(?:to|should|can)\b|[？?]\s*$)/i
const REPORTED_SPEECH_RE = /(?:(?:^|[\r\n])\s*>|(?:有人|他|她|他们|她们|别人|同事|对方|用户|某人|模型|助手|AI)\s*(?:刚|曾|刚才|之前|刚刚)?\s*(?:说(?!明)|问|写|提到|要求|建议|称|声称|表示|发来|转述)|(?:评论|工单|issue|PR|文档|日志|邮件|群里)\s*(?:里|中)?\s*(?:说(?!明)|问|写着?|提到|声称|表示|记录)|(?:转述|引用|转发|原话|举例|示例|例如|比如|譬如|草稿|仅讨论|只讨论|讨论一下|只检查|仅检查|只读|先检查|只看|仅看|不要提交|不提交|别提交|如果|假如|假设|要是|万一)|\b(?:said|asked|wrote|mentioned|claimed|quoted?|for\s+example|e\.g\.|hypothetical|what\s+if|suppose|if\s+we|only\s+check|just\s+check|read[- ]?only|do\s+not\s+commit|don't\s+commit|no\s+commit|discuss(?:ing)?|draft)\b|[?？])/i
const QUOTED_COMMAND_RE = /^\s*[“"「『`][\s\S]*[”"」』`]\s*[。！!]?$/
const NEGATION_WORD_RE = /(?:不要|不得|请勿|切勿|禁止|不能|不可|先别|(?:^|[\s，,。；;、]|请|先|就|可|千万|一定|再|也|都|但|却|还是|最好)别(?![人墅致样])|取消|撤销|撤回|暂停|暂不|暂时不|暂缓|不必|不用|无需|不需要|避免|\b(?:do\s+not|don't|never|avoid|cancel|revoke|pause)\b)/i
const WRITE_VERB_RE = /(?:初始化|配置|固定|修改|写入|添加|补上|补充|提交|设置|绑定|切换|维护|更新|调整|修复|动|改|碰|init(?:ialize)?|pin|configure|set|update|fix|modify|write|commit|touch)/i
const EXCLUSION_SPLIT_RE = /^(.*?)(?:除了|除去|排除|不含|不包括|跳过|不涉及|不包含|\b(?:excluding|except|skip|without|omit)\b)\s*(.*)$/i
const EXCLUSION_END_PIVOT_RE = /^(.*?)(?:以外|之外)\s*[，,、\s]*(.*)$/
const POSITIVE_RESUME_RE = /^(?:请|帮我|请帮我|替我|但|不过|但是|而是|改为|其他|其余|剩下|其余仓(?:库)?|其他仓(?:库)?|(?:全部|所有)\s*(?:业务)?仓(?:库)?|再|另外|同时|以及|然后|接着|的)*\s*(?:初始化|固定|配置|设置|绑定|切换|维护|更新|修改|调整|修复|\b(?:init(?:ialize)?|pin|configure|set|update|fix)\b)/i
const ALL_REPOS_RE = /(?:(?:全部|所有)\s*(?:业务)?仓(?:库)?|全仓|各仓|每个仓|\ball\s+(?:business\s+)?repos?(?:itories)?\b)/i
const WORKTREE_INIT_INTENT_RE = /(?:初始化.{0,80}(?:工作树|忽略|\.worktree|\.gitignore)|(?:工作树|忽略规则|\/.worktree\/?|\.gitignore).{0,80}(?:初始化|添加|补上|补充|提交|写入)|init(?:ialize)?\s+.{0,80}(?:worktree|ignore|\.worktree))/i
const ACCOUNT_PIN_INTENT_RE = /(?:固定|配置|设置|绑定|切换).{0,24}(?:GitHub|Git|gh|账号|账户|提交身份)|(?:GitHub|Git|gh|账号|账户|提交身份).{0,16}(?:固定|配置|设置|绑定|切换)|\b(?:pin|configure|set)\s+.{0,24}(?:github|git|account)\b/i
const MAINT_WRITE_INTENT_RE = /(?:维护|配置|更新|修改|调整|修复).{0,24}(?:非业务|配置|规则|忽略|脚本|环境|文档|说明|工作树)|\b(?:maintain|update|fix|configure)\s+.{0,24}(?:config|ignore|env|docs?|workflow|non-business)\b/i
const TARGET_INTRODUCER_RE = /^(?:另外|同时|以及|还有|而|但|至于|并(?:且)?|再(?:把|将|为|给|对)?|为|给|对|将|把)\s*/
const GENERIC_REPO_REF_RE = /(?<![a-z0-9_./@-])[a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?(?![a-z0-9_./@-])/gi
const EMAIL_TOKEN_RE = /(?<![a-z0-9._%+-])([a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?![a-z0-9_%+-]|\.[a-z0-9])/gi
const LOGIN_LABEL_RE = /(?:(?<![a-z0-9_-])(?:GitHub|Git|gh)\s*)?(?:账号|账户|用户名|(?<![a-z0-9_-])(?:login|account)(?![a-z0-9_-]))\s*(?:(?:固定|设置|配置|绑定|切换|改)?(?:为|是)|[:：=])?\s*[`"'“”‘’]?([a-z0-9][a-z0-9_.-]*)[`"'“”‘’]?(?=$|[，,、。；;\s）)>"'`”’（(\r\n])/gi
const NAME_LABEL_RE = /(?:(?:提交|作者|(?<![a-z0-9_-])Git\s*)(?:姓名|作者名?|名字|提交人|提交名|user\.name|commit\s+name|name)|姓名|作者名|提交名|(?<![a-z0-9_-])(?:user\.name|commit\s+name|name)(?![a-z0-9_-]))\s*(?:(?:固定|设置|配置|绑定|切换|改)?(?:为|是)|[:：=])?\s*(?:[`"'“‘]([^`"'”’\r\n]+)[`"'”’]|([^，,、。；;\r\n<>（）()@]+?))(?=$|[，,、。；;\r\n<>（）()]|\s+(?:(?:提交)?(?:邮箱|邮件|电邮|账号|账户|用户名)|(?:user\.email|e-?mail|login|account|GitHub|Git)(?=$|[\s:：=，,、。；;（(])))/gi
const IDENTITY_HINT_RE = /(?:账号|账户|用户名|姓名|作者名|提交名|邮箱|邮件|电邮|@|\b(?:login|account|user\.name|user\.email|commit\s+name|name|e-?mail)\b)/i

function repoAliases(repo) {
  const aliases = new Set()
  const add = value => {
    if (!nonEmpty(value)) return
    const v = value.trim().toLowerCase()
    aliases.add(v)
  }
  const owner = repo?.remote?.owner
  const name = repo?.remote?.repo
  if (owner && name) add(`${owner}/${name}`)
  if (name) add(name)
  if (repo?.repoName) add(repo.repoName)
  if (repo?.displayName) add(repo.displayName)
  if (repo?.workspaceId) add(repo.workspaceId)
  return [...aliases]
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textMentionsAlias(text, alias) {
  if (!alias) return false
  return new RegExp(`(?<![a-z0-9_./@-])${escapeRegex(alias)}(?![a-z0-9_./@-])`, 'i').test(text)
}

function mentionsKnownRepoOrSlug(text, allRepos = []) {
  GENERIC_REPO_REF_RE.lastIndex = 0
  if (GENERIC_REPO_REF_RE.test(text)) return true
  return allRepos.some(repo => repoAliases(repo).some(alias => textMentionsAlias(text, alias)))
}

function analyzeAuthorizationText(text, allRepos = []) {
  const positiveSegments = []
  const excludedSegments = []
  let hasGlobalNegation = false
  const sentences = String(text ?? '').split(/[\r\n；;。]+/).map(s => s.trim()).filter(Boolean)
  for (const sentence of sentences) {
    const parts = sentence.split(/[，,]+/).map(s => s.trim()).filter(Boolean)
    let mode = 'positive'
    for (const part of parts) {
      const excl = EXCLUSION_SPLIT_RE.exec(part)
      if (excl) {
        const prefix = excl[1].trim()
        const rest = excl[2].trim()
        if (prefix && mode === 'positive' && !/^(?:但|不过|但是|且|并且|同时|以及)$/.test(prefix)) {
          positiveSegments.push(prefix)
        }
        const pivot = EXCLUSION_END_PIVOT_RE.exec(rest)
        if (pivot) {
          if (pivot[1].trim()) {
            excludedSegments.push(pivot[1].trim())
            if (ALL_REPOS_RE.test(pivot[1])) hasGlobalNegation = true
          }
          const after = pivot[2].trim()
          if (after) {
            mode = 'positive'
            positiveSegments.push(after)
          } else {
            mode = 'exclusion'
          }
          continue
        }
        if (rest) {
          excludedSegments.push(rest)
          if (ALL_REPOS_RE.test(rest)) hasGlobalNegation = true
        }
        mode = 'exclusion'
        continue
      }
      if (NEGATION_WORD_RE.test(part)) {
        const mentionsRepo = mentionsKnownRepoOrSlug(part, allRepos)
        const mentionsAll = ALL_REPOS_RE.test(part)
        if (WRITE_VERB_RE.test(part) || mentionsRepo || mentionsAll) {
          excludedSegments.push(part)
          if (mentionsAll || !mentionsRepo) hasGlobalNegation = true
          mode = 'negation'
          continue
        }
      }
      if (mode === 'exclusion' || mode === 'negation') {
        const resumesPositive = POSITIVE_RESUME_RE.test(part)
        if (resumesPositive) {
          mode = 'positive'
          positiveSegments.push(part)
        } else {
          excludedSegments.push(part)
          if (ALL_REPOS_RE.test(part)) hasGlobalNegation = true
        }
        continue
      }
      positiveSegments.push(part)
    }
  }
  return {
    positiveSegments,
    positiveText: positiveSegments.join('，'),
    excludedSegments,
    hasGlobalNegation,
  }
}

function isRepoExcludedInText(text, repo, allRepos = []) {
  const aliases = repoAliases(repo)
  const { excludedSegments } = analyzeAuthorizationText(text, allRepos)
  return excludedSegments.some(seg => aliases.some(alias => textMentionsAlias(seg, alias)))
}

function isRepoAuthorizedInText(text, repo, allRepos = []) {
  const analyzed = analyzeAuthorizationText(text, allRepos)
  const aliases = repoAliases(repo)
  if (analyzed.excludedSegments.some(seg => aliases.some(alias => textMentionsAlias(seg, alias)))) {
    return { ok: false, code: 'AUTHORIZATION_EXCLUDED', reason: '用户原文显式排除了该仓库。' }
  }
  if (aliases.some(alias => textMentionsAlias(analyzed.positiveText, alias))) return { ok: true, match: 'explicit-repo' }
  if (ALL_REPOS_RE.test(analyzed.positiveText)) return { ok: true, match: 'all-repos' }
  return { ok: false, code: 'AUTHORIZATION_TARGET_MISMATCH', reason: '用户原文未授权操作该仓库。' }
}

function accountPinParamsForRepo(params, repoKey) {
  if (params?.byRepo && typeof params.byRepo === 'object' && !Array.isArray(params.byRepo)) {
    const entry = params.byRepo[repoKey]
    if (entry && typeof entry === 'object') return entry
    return null
  }
  if (nonEmpty(params?.login)) return params
  return null
}

function extractRepoTokensFromSegment(segment, allRepos = []) {
  const tokens = new Set()
  GENERIC_REPO_REF_RE.lastIndex = 0
  let match
  while ((match = GENERIC_REPO_REF_RE.exec(segment)) !== null) {
    tokens.add(match[0].toLowerCase())
  }
  for (const repo of allRepos) {
    for (const alias of repoAliases(repo)) {
      if (textMentionsAlias(segment, alias)) tokens.add(alias)
    }
  }
  return [...tokens]
}

function splitAccountAssignmentGroups(text, targetRepo, allRepos = []) {
  const knownRepos = targetRepo ? [targetRepo, ...allRepos] : [...allRepos]
  const sentences = String(text ?? '').split(/[\r\n；;。]+/).map(s => s.trim()).filter(Boolean)
  const groups = []
  for (const sentence of sentences) {
    const parts = sentence.split(/[，,]+/).map(s => s.trim()).filter(Boolean)
    let current = null
    for (const part of parts) {
      if (NEGATION_WORD_RE.test(part) || EXCLUSION_SPLIT_RE.test(part)) {
        current = null
        continue
      }
      const tokens = extractRepoTokensFromSegment(part, knownRepos)
      const mentionsAll = ALL_REPOS_RE.test(part)
      const hasIdentity = IDENTITY_HINT_RE.test(part)
      const hasTarget = tokens.length > 0 || mentionsAll
      const startsNew = !current
        || (hasTarget && current.hasIdentity)
        || (hasTarget && current.hasTarget && TARGET_INTRODUCER_RE.test(part))
      if (startsNew) {
        current = {
          parts: [part],
          tokens: new Set(tokens),
          allRepos: mentionsAll,
          hasTarget,
          hasIdentity,
        }
        groups.push(current)
      } else {
        current.parts.push(part)
        for (const tok of tokens) current.tokens.add(tok)
        if (mentionsAll) current.allRepos = true
        if (hasTarget) current.hasTarget = true
        if (hasIdentity) current.hasIdentity = true
      }
    }
  }
  return groups.map(g => ({ ...g, text: g.parts.join('，') }))
}

function spansOverlap(a, b) {
  return a.start < b.end && b.start < a.end
}

function normalizeIdentityText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function extractAccountIdentityFields(segment) {
  const emails = []
  EMAIL_TOKEN_RE.lastIndex = 0
  let m
  while ((m = EMAIL_TOKEN_RE.exec(segment)) !== null) {
    emails.push({ value: m[1].trim(), start: m.index, end: m.index + m[0].length })
  }
  const logins = []
  LOGIN_LABEL_RE.lastIndex = 0
  while ((m = LOGIN_LABEL_RE.exec(segment)) !== null) {
    const val = m[1].trim()
    const rel = m[0].lastIndexOf(val)
    const span = { value: val, start: m.index + rel, end: m.index + rel + val.length }
    if (emails.some(em => spansOverlap(span, em))) continue
    logins.push(span)
  }
  const names = []
  NAME_LABEL_RE.lastIndex = 0
  while ((m = NAME_LABEL_RE.exec(segment)) !== null) {
    const rawVal = m[1] ?? m[2] ?? ''
    const val = rawVal.trim()
    if (!val) continue
    const rel = m[0].lastIndexOf(rawVal)
    const span = { value: val, start: m.index + rel, end: m.index + rel + rawVal.length }
    if (emails.some(em => spansOverlap(span, em))) continue
    if (logins.some(lg => spansOverlap(span, lg))) continue
    names.push(span)
  }
  return { logins, names, emails }
}

function checkWriteIntent(operation, text, params, repoKey, spaceName, repo = null, allRepos = []) {
  const initArgs = /^\s*\/hive-init(?:\s+|$)/u.exec(text)
  const target = initArgs ? text.slice(initArgs[0].length).trim() : null
  if (target?.startsWith('检查')) {
    return { ok: false, code: 'AUTHORIZATION_NOT_IMPERATIVE', reason: '当前 /hive-init 仅检查，不授权写入。' }
  }
  if (QUESTION_RE.test(text) || REPORTED_SPEECH_RE.test(text) || QUOTED_COMMAND_RE.test(text)) {
    return { ok: false, code: 'AUTHORIZATION_NOT_IMPERATIVE', reason: '当前用户消息是疑问句、转述或非指令文本，不构成写入授权。' }
  }
  const knownRepos = repo ? [repo, ...allRepos] : allRepos
  const analyzed = analyzeAuthorizationText(text, knownRepos)
  if (analyzed.hasGlobalNegation || (analyzed.excludedSegments.length > 0 && analyzed.positiveSegments.length === 0)) {
    return { ok: false, code: 'AUTHORIZATION_DENIED_BY_TEXT', reason: '当前用户消息包含拒绝/取消/暂停指令，拒绝写入。' }
  }
  const positiveText = analyzed.positiveText
  const targetRepo = repo ?? { repoName: repoKey.split('/').pop(), displayName: repoKey.split('/').slice(1).join('/') }
  if (isRepoExcludedInText(text, targetRepo, knownRepos)) {
    return { ok: false, code: 'AUTHORIZATION_EXCLUDED', reason: '用户原文显式排除了该仓库。' }
  }
  if (operation === 'worktree-ignore' || operation === 'account-pin') {
    const scopedSpaceMatch = /(?:初始化|为|给|对|将|把)\s*([^\s，,。；;]{1,40})\s*(?:下的|中的|里的)\s*(?:全部|所有)(?:业务)?仓(?:库)?/u.exec(positiveText)
    if (scopedSpaceMatch?.[1] && !/^(?:请|帮我|请帮我|替我|初始化)$/.test(scopedSpaceMatch[1]) && scopedSpaceMatch[1].trim() !== spaceName) {
      return { ok: false, code: 'AUTHORIZATION_TARGET_MISMATCH', reason: '空间名称与用户指定的目标不一致。' }
    }
  }
  if (operation === 'worktree-ignore') {
    if (target !== null) {
      if (target.toLowerCase() === repoKey.split('/').slice(1).join('/').toLowerCase() || target === `${spaceName} 全部业务仓` || target === `${spaceName} 全部业务仓库`) return { ok: true }
      return { ok: false, code: 'AUTHORIZATION_TARGET_MISMATCH', reason: '手动命令没有指定当前仓库或当前空间全部业务仓。' }
    }
    const batchInit = /^(?:请|帮我|请帮我)?初始化\s*(?:(.+?)\s*(?:下的|中的|的))?(?:全部|所有)(?:业务)?仓(?:库)?[。！!]?$/u.exec(positiveText)
    if (batchInit?.[1] && batchInit[1].trim() !== spaceName) return { ok: false, code: 'AUTHORIZATION_TARGET_MISMATCH', reason: '空间名称与用户指定的目标不一致。' }
    if (!batchInit && !WORKTREE_INIT_INTENT_RE.test(positiveText)) {
      return { ok: false, code: 'AUTHORIZATION_INTENT_MISMATCH', reason: '当前用户消息未明确授权初始化工作树忽略规则。' }
    }
    return { ok: true }
  }
  if (operation === 'account-pin') {
    if (target !== null) {
      const firstClause = target.split(/[，,。；;\r\n]/)[0].trim()
      const initBatchMatch = /^(?:(.+?)\s*(?:下的|中的|的)?\s*)?(?:全部|所有)(?:业务)?仓(?:库)?(?:$|\s|(?=固定|配置|设置|绑定|切换))/u.exec(firstClause)
      if (initBatchMatch) {
        const namedSpace = initBatchMatch[1]?.trim() ?? ''
        if (!namedSpace || namedSpace !== spaceName) {
          return { ok: false, code: 'AUTHORIZATION_TARGET_MISMATCH', reason: '空间名称与用户指定的目标不一致。' }
        }
      }
    }
    if (!ACCOUNT_PIN_INTENT_RE.test(positiveText)) {
      return { ok: false, code: 'AUTHORIZATION_INTENT_MISMATCH', reason: '当前用户消息未明确授权固定或配置 GitHub 账号。' }
    }
    const acct = accountPinParamsForRepo(params, repoKey)
    if (!acct || !nonEmpty(acct.login) || !nonEmpty(acct.name) || !nonEmpty(acct.email)) {
      return { ok: false, code: 'ACCOUNT_PARAMS_REQUIRED', reason: '固定账号必须同时提供 login、提交姓名 name 和邮箱 email，禁止模型补填。' }
    }
    const login = acct.login.trim()
    const name = acct.name.trim()
    const email = acct.email.trim()
    const aliases = repoAliases(targetRepo)
    const groups = splitAccountAssignmentGroups(text, targetRepo, allRepos)
    const explicitGroups = groups.filter(g => aliases.some(alias => textMentionsAlias(g.text, alias)))
    const pool = explicitGroups.length > 0 ? explicitGroups : groups.filter(g => g.allRepos)
    const matchesAllThree = pool.some(group => {
      const fields = extractAccountIdentityFields(group.text)
      if (fields.logins.length !== 1 || fields.names.length !== 1 || fields.emails.length !== 1) return false
      const [lg] = fields.logins
      const [nm] = fields.names
      const [em] = fields.emails
      if (spansOverlap(lg, nm) || spansOverlap(lg, em) || spansOverlap(nm, em)) return false
      return lg.value.toLowerCase() === login.toLowerCase()
        && normalizeIdentityText(nm.value) === normalizeIdentityText(name)
        && em.value.toLowerCase() === email.toLowerCase()
    })
    if (!matchesAllThree) {
      return {
        ok: false,
        code: 'AUTHORIZATION_IDENTITY_MISMATCH',
        reason: `用户原文未针对同一仓库同时明确指定账号（${login}）、提交姓名（${name}）和邮箱（${email}）；拒绝使用模型补写或跨仓混用身份。`,
      }
    }
    return { ok: true }
  }
  if (operation === 'delegate-maintenance') {
    if (!MAINT_WRITE_INTENT_RE.test(positiveText)) {
      return { ok: false, code: 'AUTHORIZATION_INTENT_MISMATCH', reason: '当前用户消息未明确授权执行受限非业务维护写入。' }
    }
    return { ok: true }
  }
  return { ok: false, code: 'AUTHORIZATION_INTENT_MISMATCH', reason: '不支持的写操作授权类型。' }
}
function validateAuthorizationEnvelope(authorization, requiresWrite) {
  if (authorization === undefined || authorization === null) {
    if (requiresWrite) {
      throw new OwnerAsyncError('AUTHORIZATION_REQUIRED', '写操作必须提供 authorization: { source: "user-turn" } 并通过当前真实用户消息校验。')
    }
    return null
  }
  if (typeof authorization !== 'object' || Array.isArray(authorization)) {
    throw new OwnerAsyncError('AUTHORIZATION_INVALID', 'authorization 必须是对象，且仅支持 { source: "user-turn" }。')
  }
  for (const key of Object.keys(authorization)) {
    if (key !== 'source') {
      throw new OwnerAsyncError('AUTHORIZATION_SPOOFED_FIELD', `authorization 不接受模型传入字段 ${key}；服务端只从真实当前用户回合验证授权。`)
    }
  }
  if (authorization.source !== 'user-turn') {
    throw new OwnerAsyncError('AUTHORIZATION_SOURCE_INVALID', `不支持的授权来源 ${String(authorization.source)}；仅接受 user-turn（拒绝 consult/external-comment/model-claim/space-setting/delegated-policy）。`)
  }
  return { source: 'user-turn' }
}

function callerSessionIdOf(agent) {
  const id = typeof agent?.session?.id === 'string' && agent.session.id.trim() !== ''
    ? agent.session.id.trim()
    : (typeof agent?.id === 'string' && agent.id.trim() !== '' ? agent.id.trim() : '')
  return id
}

function resolveCallerAccess({ space, sessionId, workspaceRegistry, managerHandoverStore = null }) {
  if (!sessionId) throw new OwnerAsyncError('OWNER_TASK_UNAUTHORIZED', '缺少原生调用会话身份。')
  const managerLedger = managerHandoverStore && typeof managerHandoverStore.getSpace === 'function'
    ? managerHandoverStore.getSpace(space.id)
    : null
  const ledgerCurrent = nonEmpty(managerLedger?.current?.sessionId) ? managerLedger.current.sessionId.trim() : null
  const isCurrentManager = ledgerCurrent
    ? ledgerCurrent === sessionId
    : space.managerSessionId === sessionId
  if (isCurrentManager) {
    const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
    if (primary && workspaceRegistry && typeof workspaceRegistry.list === 'function') {
      const ws = workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
      if (!ws || !matchesBinding(workspaceRegistry, ws, primary)) {
        throw new OwnerAsyncError('SOURCE_WORKSPACE_MISMATCH', '主管会话所属工作区与空间绑定不一致。')
      }
    }
    return { role: 'manager', sessionId, allowedRepoKeys: null }
  }
  const repos = allSpaceRepos(space)
  const ownedRepo = repos.find(repo => repo.owner?.sessionId === sessionId)
  if (ownedRepo) {
    if (typeof workspaceRegistry?.list === 'function') {
      const ws = workspaceRegistry.list().find(w => w.id === ownedRepo.workspaceId && w.sessionIds?.includes(sessionId))
      if (!ws || !matchesBinding(workspaceRegistry, ws, ownedRepo)) throw new OwnerAsyncError('SOURCE_WORKSPACE_MISMATCH', '负责人会话不在当前绑定仓库内。')
    }
    return { role: 'owner', sessionId, allowedRepoKeys: [repositoryKey(ownedRepo)], repo: ownedRepo }
  }
  throw new OwnerAsyncError('OWNER_TASK_UNAUTHORIZED', '只有当前空间主管或已绑定业务仓负责人可提交或查询异步交办任务。')
}

function resolveCurrentRecipient({ space, repoKey, preferRole = 'manager', fallbackSessionId = null }) {
  if (!space) return { role: preferRole, sessionId: fallbackSessionId, ownerId: null }
  const repo = allSpaceRepos(space).find(item => repositoryKey(item) === repoKey) ?? null
  if (preferRole === 'owner' && repo?.owner?.sessionId) {
    return { role: 'owner', sessionId: repo.owner.sessionId, ownerId: repo.owner.id ?? null }
  }
  if (preferRole === 'manager' && space.managerSessionId) {
    return { role: 'manager', sessionId: space.managerSessionId, ownerId: null }
  }
  if (repo?.owner?.sessionId) {
    return { role: 'owner', sessionId: repo.owner.sessionId, ownerId: repo.owner.id ?? null }
  }
  if (space.managerSessionId) {
    return { role: 'manager', sessionId: space.managerSessionId, ownerId: null }
  }
  return { role: preferRole, sessionId: fallbackSessionId, ownerId: repo?.owner?.id ?? null }
}

async function gitExec(exec, cwd, args, timeout = 30_000) {
  try {
    const res = await exec('git', ['-C', cwd, ...args], { timeout, maxBuffer: 4 * 1024 * 1024 })
    const code = res?.code ?? 0
    return { ok: code === 0, code, stdout: String(res?.stdout ?? '').trim(), stderr: String(res?.stderr ?? '').trim() }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: String(error?.stdout ?? '').trim(),
      stderr: safeText(error?.stderr ?? error?.message ?? '', 400),
    }
  }
}

function parseCommitFromInitOutput(text) {
  const match = /^已提交\s+([0-9a-f]{40,64})$/i.exec(String(text ?? '').trim())
  return match ? match[1] : null
}

function parseTaskResultMarker(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line.startsWith(OWNER_TASK_RESULT_PREFIX.trim())) continue
    const raw = line.slice(OWNER_TASK_RESULT_PREFIX.trim().length).trim()
    if (!raw.startsWith('{')) continue
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* ignore malformed marker */ }
  }
  return null
}

function emptyLedger() {
  return { version: 1, batches: {}, tasks: {}, authorizations: {}, deliveries: {} }
}

function validateLedger(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== 1) return emptyLedger()
  return {
    version: 1,
    batches: raw.batches && typeof raw.batches === 'object' ? raw.batches : {},
    tasks: raw.tasks && typeof raw.tasks === 'object' ? raw.tasks : {},
    authorizations: raw.authorizations && typeof raw.authorizations === 'object' ? raw.authorizations : {},
    deliveries: raw.deliveries && typeof raw.deliveries === 'object' ? raw.deliveries : {},
  }
}

// Derive readiness from evidence. A successful check can still find an unconfigured repository.
function initReadiness(task) {
  if (!['worktree-ignore', 'account-pin', 'check-status'].includes(task.operation)) return null
  if (['blocked', 'failed', 'escalated'].includes(task.status)) return 'blocked'
  if (!['succeeded', 'already-satisfied'].includes(task.status)) return 'unknown'
  return evidenceReadiness(task.verification ?? {})
}

function evidenceReadiness(v) {
  if (v.accountProblem) return v.accountFixed == null ? 'unknown' : 'blocked'
  if (v.accountFixed === false) return 'pending'
  if (v.remoteVerified === false) return 'blocked'
  if (v.ignoreActive === false) return 'pending'
  return v.ignoreActive && v.accountFixed && v.remoteVerified ? 'ready' : 'unknown'
}

function attention(task) {
  if (EXCEPTION_STATUSES.has(task.status) || ['delivery-failed', 'delivery-unknown'].includes(task.delivery?.status)) return 0
  const readiness = initReadiness(task)
  return readiness === 'blocked' ? 0 : readiness === 'pending' ? 1 : readiness === 'unknown' ? 2 : 3
}

function readinessSummary({ readiness: r }) {
  return r ? ` 初始化核验：已就绪 ${r.ready}，待配置 ${r.pending}，受阻 ${r.blocked}，未核实 ${r.unknown}。` : ''
}

function summarizeCounts(tasks) {
  const counts = {
    total: tasks.length,
    queued: 0,
    waitingLock: 0,
    running: 0,
    succeeded: 0,
    alreadySatisfied: 0,
    blocked: 0,
    failed: 0,
    unknown: 0,
    paused: 0,
    revoked: 0,
    escalated: 0,
  }
  for (const task of tasks) {
    const readiness = initReadiness(task)
    if (readiness) {
      counts.readiness ??= { ready: 0, pending: 0, blocked: 0, unknown: 0 }
      counts.readiness[readiness] += 1
    }
    if (task.status === 'queued') counts.queued += 1
    else if (task.status === 'waiting-lock') counts.waitingLock += 1
    else if (task.status === 'running' || task.status === 'recovering') counts.running += 1
    else if (task.status === 'succeeded') counts.succeeded += 1
    else if (task.status === 'already-satisfied') counts.alreadySatisfied += 1
    else if (task.status === 'blocked') counts.blocked += 1
    else if (task.status === 'failed') counts.failed += 1
    else if (task.status === 'unknown') counts.unknown += 1
    else if (task.status === 'paused') counts.paused += 1
    else if (task.status === 'revoked') counts.revoked += 1
    else if (task.status === 'escalated') counts.escalated += 1
  }
  return counts
}

function deriveBatchStatus(tasks) {
  if (tasks.length === 0) return 'blocked'
  const counts = summarizeCounts(tasks)
  if (counts.running > 0) return 'running'
  if (counts.waitingLock > 0) return 'waiting-lock'
  if (counts.queued > 0) return 'queued'
  if (counts.paused > 0 && counts.succeeded + counts.alreadySatisfied + counts.blocked + counts.failed + counts.unknown + counts.revoked + counts.escalated === 0) return 'paused'
  if (counts.revoked === counts.total) return 'cancelled'
  const ok = counts.succeeded + counts.alreadySatisfied
  if (ok === counts.total) return 'completed'
  if (ok > 0) return 'partial'
  if (counts.escalated > 0) return 'escalated'
  return 'blocked'
}

function sanitizeTaskView(task, auth) {
  return {
    taskId: task.taskId,
    batchId: task.batchId,
    requestId: task.requestId,
    spaceId: task.spaceId,
    repoKey: task.repoKey,
    workspaceId: task.workspaceId,
    displayName: task.displayName,
    operation: task.operation,
    source: task.source,
    sessionId: task.delegate?.sessionId ?? null,
    status: task.status,
    queueReason: task.queueReason ?? null,
    errorCode: task.errorCode ?? null,
    reason: task.reason ?? null,
    ticket: task.ticket ?? null,
    createdAt: task.createdAt,
    startedAt: task.startedAt ?? null,
    finishedAt: task.finishedAt ?? null,
    updatedAt: task.updatedAt,
    recovered: task.recovered === true,
    suspectStall: task.suspectStall === true,
    resultDestination: task.resultDestination ? structuredClone(task.resultDestination) : null,
    readiness: initReadiness(task),
    verification: task.verification ? structuredClone(task.verification) : null,
    evidence: Array.isArray(task.evidence) ? [...task.evidence] : [],
    delegate: task.delegate ? {
      sessionId: task.delegate.sessionId ?? null,
      deliveryId: task.delegate.deliveryId ?? null,
      permissionPreset: task.delegate.permissionPreset ?? null,
      worktreePath: task.delegate.worktreePath ?? null,
      verifiedByOwner: task.delegate.verifiedByOwner === true,
    } : null,
    escalation: task.escalation ? structuredClone(task.escalation) : null,
    delivery: task.delivery ? structuredClone(task.delivery) : null,
    authorization: auth ? {
      id: auth.id,
      source: auth.source,
      sessionId: auth.sessionId ?? null,
      seq: auth.seq ?? null,
      at: auth.at ?? null,
      status: task.status === 'revoked' ? 'revoked' : auth.status,
      revokedReason: auth.revokedReason ?? null,
    } : null,
  }
}

export function projectOwnerTaskExceptions(tasks = [], spaces = []) {
  const spaceMap = new Map((Array.isArray(spaces) ? spaces : []).map(s => [s.id, s]))
  const rows = []
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const deliveryException = task.delivery && ['delivery-failed', 'delivery-unknown'].includes(task.delivery.status)
    if (!EXCEPTION_STATUSES.has(task.status) && !deliveryException) continue
    const space = spaceMap.get(task.spaceId)
    const reason = deliveryException && !EXCEPTION_STATUSES.has(task.status)
      ? `结果已登记，但回执投递状态为 ${task.delivery.status}（仅需补发通知，不重做写入）`
      : (task.reason ?? task.errorCode ?? task.status)
    rows.push({
      id: `owner-task:${task.taskId}`,
      at: task.updatedAt ?? task.finishedAt ?? task.createdAt,
      lane: 'action',
      current: true,
      type: 'owner-task-exception',
      issueKey: task.displayName ?? task.repoKey,
      repoKey: task.repoKey,
      spaceId: task.spaceId,
      spaceName: space?.name ?? task.spaceId,
      sessionId: task.resultDestination?.sessionId ?? null,
      title: `[异步交办异常] ${task.displayName ?? task.repoKey} · ${task.operation}`,
      major: {
        expectation: '异步交办应按授权独立完成并逐仓回传可核验证据。',
        change: `${space?.name ?? task.spaceId} · ${task.displayName ?? task.repoKey}（${task.operation}）：${task.status}${deliveryException ? ` / 通知:${task.delivery.status}` : ''}`,
        action: reason,
        evidence: Array.isArray(task.evidence) ? task.evidence : [],
      },
      ownerTask: {
        source: task.source,
        sessionId: task.delegate?.sessionId ?? null,
        taskId: task.taskId,
        batchId: task.batchId,
        requestId: task.requestId,
        operation: task.operation,
        status: task.status,
        errorCode: task.errorCode ?? null,
        reason,
        deliveryStatus: task.delivery?.status ?? null,
        canRetryNotification: Boolean(deliveryException),
        escalation: task.escalation ?? null,
      },
    })
  }
  return rows
}

export function createOwnerAsyncService({
  ctx = null,
  store,
  stateDir,
  executionStore = null,
  ownerHandoverStore = null,
  managerHandoverStore = null,
  canActInSpace = null,
  exec = execFileAsync,
  inspectRepo = inspectRepository,
  planAccount = accountPlan,
  applyPinAccount = pinAccount,
  onRepositoryReady = null,
  initWorktreeIgnore = initializeWorktreeIgnore,
  maxMaintenanceConcurrency = DEFAULT_MAX_MAINTENANCE_CONCURRENCY,
  maxDelegateConcurrency = DEFAULT_MAX_DELEGATE_CONCURRENCY,
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
  notifyDebounceMs = 80,
  now = () => Date.now(),
} = {}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const ledgerPath = path.join(stateDir, 'owner-tasks.json')
  let ledger = fs.existsSync(ledgerPath)
    ? validateLedger(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')))
    : emptyLedger()
  let epoch = 0
  let disposed = false
  let reconciling = false
  let reconcilePromise = null
  let reconcilePromiseEpoch = null
  let needsReconcile = Object.values(ledger.tasks).some(
    t => t.status === 'running' || t.status === 'recovering' || t.delivery?.status === 'sending',
  )
  let activeMaintenance = 0
  let activeDelegate = 0
  const activeControllers = new Map()
  const notifyTimers = new Map()
  const waitingWrites = new Map()
  const inFlightTasks = new Set()

  function nowIso() {
    return new Date(now()).toISOString()
  }

  function persist() {
    if (disposed) return
    pruneOldHistory()
    const temp = `${ledgerPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
    fs.writeFileSync(temp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, ledgerPath)
  }

  function pruneOldHistory() {
    const ids = Object.keys(ledger.batches)
    if (ids.length <= MAX_STORE_HISTORY) return
    const sorted = ids.sort((a, b) => String(ledger.batches[a].createdAt).localeCompare(String(ledger.batches[b].createdAt)))
    const removable = sorted.filter(id => {
      const tasks = Object.values(ledger.tasks).filter(t => t.batchId === id)
      return tasks.every(t => TERMINAL_STATUSES.has(t.status))
    })
    const excess = ids.length - MAX_STORE_HISTORY
    for (const batchId of removable.slice(0, excess)) {
      const authId = ledger.batches[batchId]?.authorizationId
      delete ledger.batches[batchId]
      for (const [tid, task] of Object.entries(ledger.tasks)) {
        if (task.batchId === batchId) delete ledger.tasks[tid]
      }
      if (authId && !Object.values(ledger.batches).some(b => b.authorizationId === authId)) {
        delete ledger.authorizations[authId]
      }
    }
  }

  function spaceCanAct(spaceId) {
    const space = store.getSpace(spaceId)
    if (!space || spaceLifecycleOf(space) !== 'active') return false
    if (typeof canActInSpace === 'function' && canActInSpace(spaceId) !== true) return false
    return true
  }

  function assertTaskRunnable(task, { checkLock = false } = {}) {
    if (disposed) throw new OwnerAsyncError('SERVICE_DISPOSED', 'Hive 服务已卸载。')
    if (task.status === 'paused') throw new OwnerAsyncError('TASK_PAUSED', '任务已暂停。')
    if (task.status === 'revoked' || task.status === 'escalated') throw new OwnerAsyncError('AUTHORIZATION_REVOKED', '任务授权已撤销。')
    if (!spaceCanAct(task.spaceId)) {
      throw new OwnerAsyncError('SPACE_INACTIVE', '空间当前非活跃或 Hive 已暂停，未继续写入。')
    }
    const auth = task.authorizationId ? ledger.authorizations[task.authorizationId] : null
    if (auth && auth.status !== 'active') {
      throw new OwnerAsyncError('AUTHORIZATION_REVOKED', auth.revokedReason ?? '授权已撤销或失效。')
    }
    const space = store.getSpace(task.spaceId)
    if (!space) throw new OwnerAsyncError('SPACE_NOT_FOUND', '空间不存在。')
    const repo = allSpaceRepos(space).find(item => item.workspaceId === task.workspaceId) ?? null
    if (!repo) throw new OwnerAsyncError('REPO_NOT_BOUND', '目标仓库已解绑，停止执行。')
    if (repositoryKey(repo) !== task.repoKey || canonicalizePath(repo.workspacePath) !== canonicalizePath(task.workspacePath)) {
      throw new OwnerAsyncError('REPO_BINDING_CHANGED', '目标仓库绑定路径或远端已漂移，停止执行。')
    }
    if (checkLock && WRITE_OPS.has(task.operation) && task.params?.check !== true && repoWriteLockStatus(repo.workspacePath).locked) {
      return { space, repo, locked: true }
    }
    return { space, repo, locked: false }
  }

  const isSetupWrite = task => ['account-pin', 'worktree-ignore'].includes(task.operation) && task.params?.check !== true

  // A maintenance receipt can clear only an earlier fetch failure. The scheduler still
  // checks the original start permission. A failed retry releases a newer seat.
  function canRetryFetch(record, failure) {
    if (disposed || failure?.code !== 'FETCH_FAILED' || !spaceCanAct(record.spaceId)) return false
    const released = Date.parse(failure.at)
    // A read-only success neither grants a retry nor supersedes the last write.
    // A later failed check is evidence the repo is no longer ready.
    const task = Object.values(ledger.tasks).findLast(t => {
      if (t.spaceId !== record.spaceId || t.repoKey !== record.repoKey) return false
      if (isSetupWrite(t)) return true
      return t.finishedAt && ['check-status', 'worktree-ignore'].includes(t.operation) && initReadiness(t) !== 'ready'
    })
    if (!task || !isSetupWrite(task) || task.source !== 'delegated-session'
      || !task.delegate?.sessionId || initReadiness(task) !== 'ready' || task.verification?.verified !== true
      || !(Date.parse(task.startedAt) > released && Date.parse(task.finishedAt) >= Date.parse(task.startedAt))
      || (record.standalone && record.standalone.workspaceId !== task.workspaceId)) return false
    const auth = ledger.authorizations[task.authorizationId]
    if (auth?.operation !== task.operation || !auth.targetRepoKeys?.includes(task.repoKey)) return false
    try {
      const { repo, locked } = assertTaskRunnable(task, { checkLock: true })
      const { remote, branch } = developmentTarget(repo)
      return !locked && remote === repo.remote?.name && !!task.verification.branch
        && branch === task.verification.branch
        && (!repo.boundAt || Date.parse(repo.boundAt) <= Date.parse(task.startedAt))
    } catch { return false }
  }

  function resolveRecipientForTask(task) {
    const space = store.getSpace(task.spaceId)
    const isException = EXCEPTION_STATUSES.has(task.status)
    const localException = isException && !task.errorCode?.startsWith('AUTHORIZATION_')
    const preferRole = localException || task.submittedRole === 'owner' ? 'owner' : 'manager'
    return resolveCurrentRecipient({
      space,
      repoKey: task.repoKey,
      preferRole,
      fallbackSessionId: null,
    })
  }

  function markTask(taskId, patch) {
    const task = ledger.tasks[taskId]
    if (!task) return null
    Object.assign(task, patch, { updatedAt: nowIso() })
    persist()
    return task
  }

  function enqueueNotification(task) {
    const recipient = resolveRecipientForTask(task)
    task.resultDestination = recipient
    task.delivery = {
      status: 'pending',
      toSessionId: recipient.sessionId,
      ownerId: recipient.ownerId ?? null,
      role: recipient.role,
      attempts: task.delivery?.attempts ?? 0,
      lastError: null,
      deliveredAt: null,
      envelopeId: task.delivery?.envelopeId ?? null,
    }
    persist()
    if (!recipient.sessionId || disposed) return
    scheduleFlush(recipient.sessionId)
  }

  function scheduleFlush(sessionId) {
    if (disposed || notifyTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      notifyTimers.delete(sessionId)
      if (disposed) return
      flushNotifications(sessionId).catch(error => {
        ctx?.logger?.warn?.('dsh-ghost-hive owner-async notify: ' + String(error?.message ?? error))
      })
    }, notifyDebounceMs)
    timer.unref?.()
    notifyTimers.set(sessionId, timer)
  }

  const onOwnerIdle = (session, event) => {
    if (event?.type === 'turn/end' && Object.values(ledger.tasks).some(t => t.delivery?.status === 'waiting-idle' && t.delivery.toSessionId === session.id)) scheduleFlush(session.id)
  }
  ctx?.on?.('session/event', onOwnerIdle)

  async function flushNotifications(targetSessionId = null) {
    const deliveryEpoch = epoch
    if (disposed) return []
    const bySession = new Map()
    for (const task of Object.values(ledger.tasks)) {
      if (!task.delivery || !['pending', 'waiting-idle'].includes(task.delivery.status)) continue
      const recipient = resolveRecipientForTask(task)
      task.resultDestination = recipient
      task.delivery.toSessionId = recipient.sessionId
      task.delivery.ownerId = recipient.ownerId ?? null
      task.delivery.role = recipient.role
      if (!recipient.sessionId || !spaceCanAct(task.spaceId)) continue
      if (task.crossRepo && Object.values(ledger.tasks).some(other => other.batchId === task.batchId && ['queued', 'running', 'recovering', 'waiting-lock'].includes(other.status))) continue
      if (targetSessionId && recipient.sessionId !== targetSessionId) { scheduleFlush(recipient.sessionId); continue }
      const group = JSON.stringify([task.spaceId, recipient.sessionId])
      const list = bySession.get(group) ?? []
      list.push(task)
      bySession.set(group, list)
    }
    const outcomes = []
    for (const group of bySession.values()) {
      if (disposed || deliveryEpoch !== epoch) break
      const sessionId = group[0].delivery.toSessionId
      const tasks = group.filter(t => ['pending', 'waiting-idle'].includes(t.delivery?.status) && spaceCanAct(t.spaceId) && resolveRecipientForTask(t).sessionId === sessionId)
      if (!tasks.length) continue
      const liveAgent = typeof ctx?.agents?.get === 'function' ? ctx.agents.get(sessionId) : null
      const sessionController = typeof ctx?.get === 'function' ? (ctx.get('sessionController') ?? ctx.sessionController) : ctx?.sessionController
      const envelopeId = `otd-${randomUUID().slice(0, 12)}`
      const batchIds = new Set(tasks.filter(t => t.crossRepo && t.resultDestination.role === 'manager').map(t => t.batchId))
      const totals = [...batchIds].map(batchId => ({ batchId, counts: summarizeCounts(Object.values(ledger.tasks).filter(t => t.batchId === batchId)) }))
      const payload = {
        envelopeId,
        totals,
        spaceId: tasks[0].spaceId,
        toSessionId: sessionId,
        count: tasks.length,
        items: tasks.map(t => ({
          taskId: t.taskId,
          batchId: t.batchId,
          requestId: t.requestId,
          repoKey: t.repoKey,
          displayName: t.displayName,
          operation: t.operation,
          status: t.status,
          source: t.source,
          sessionId: t.delegate?.sessionId ?? null,
          readiness: initReadiness(t),
          verification: t.verification ?? null,
          evidence: t.evidence ?? [],
          errorCode: t.errorCode ?? null,
          reason: t.reason ?? null,
        })),
      }
      const text = OWNER_TASK_BATCH_PREFIX + JSON.stringify(payload)
      // Busy sessions hold & coalesce pending notices until idle; never force-interrupt or duplicate writes.
      if (!sessionController?.prompt && liveAgent && liveAgent.status && liveAgent.status !== 'idle') {
        for (const t of tasks) t.delivery.status = 'waiting-idle'
        persist()
        outcomes.push({ sessionId, status: 'waiting-idle', count: tasks.length })
        continue
      }
      if (!sessionController?.prompt && liveAgent && typeof liveAgent.inject === 'function') {
        for (const t of tasks) {
          t.delivery.status = 'sending'
          t.delivery.attempts = (t.delivery.attempts ?? 0) + 1
          t.delivery.envelopeId = envelopeId
        }
        persist()
        try {
          const injected = await liveAgent.inject(Object.freeze({
            id: envelopeId,
            role: 'user',
            content: Object.freeze([{ type: 'text', text }]),
            source: Object.freeze({ kind: 'hive-owner-task', form: 'notice', summary: `异步交办回执（${tasks.length} 项）` }),
          }))
          const ok = injected === true || injected?.accepted === true
          for (const t of tasks) {
            t.delivery.status = ok ? 'delivered' : 'delivery-failed'
            if (ok) t.delivery.deliveredAt = nowIso()
            else t.delivery.lastError = '目标会话未接受回执'
          }
          persist()
          outcomes.push({ sessionId, envelopeId, status: ok ? 'delivered' : 'delivery-failed', count: tasks.length })
        } catch (error) {
          for (const t of tasks) {
            t.delivery.status = 'delivery-unknown'
            t.delivery.lastError = safeText(error?.message ?? error, 300)
          }
          persist()
          outcomes.push({ sessionId, envelopeId, status: 'delivery-unknown', count: tasks.length })
        }
        continue
      }
      if (typeof sessionController?.prompt === 'function') {
        for (const t of tasks) {
          t.delivery.status = 'sending'
          t.delivery.attempts = (t.delivery.attempts ?? 0) + 1
          t.delivery.envelopeId = envelopeId
        }
        persist()
        try {
          const promptRes = await sessionController.prompt({
            sessionId,
            requestId: envelopeId,
            mode: 'queue', content: [{ type: 'text', text }],
          }, AbortSignal.timeout(10_000))
          const ok = promptRes?.accepted === true
          for (const t of tasks) {
            t.delivery.status = ok ? 'delivered' : 'delivery-failed'
            if (ok) t.delivery.deliveredAt = nowIso()
            else t.delivery.lastError = '目标会话拒绝回执投递'
          }
          persist()
          outcomes.push({ sessionId, envelopeId, status: ok ? 'delivered' : 'delivery-failed', count: tasks.length })
        } catch (error) {
          for (const t of tasks) {
            t.delivery.status = 'delivery-unknown'
            t.delivery.lastError = safeText(error?.message ?? error, 300)
          }
          persist()
          outcomes.push({ sessionId, envelopeId, status: 'delivery-unknown', count: tasks.length })
        }
        continue
      }
      // No live delivery channel (e.g., offline host); keep durable pending receipt.
      for (const t of tasks) t.delivery.status = 'waiting-idle'
      persist()
      outcomes.push({ sessionId, status: 'waiting-idle', count: tasks.length })
    }
    return outcomes
  }

  // Only a tool call in the original, still-running native turn may consume this capability.
  const actions = new Map()
  async function executeMaintenance({ taskId }, { agent, signal } = {}) {
    const sessionId = callerSessionIdOf(agent)
    const action = actions.get(sessionId)
    const task = ledger.tasks[taskId]
    if (!action || action.task !== task || task.delegate?.sessionId !== sessionId || task.status !== 'running') {
      throw new OwnerAsyncError('OWNER_ACTION_FORBIDDEN', '仅绑定的执行会话可办理当前任务。')
    }
    const { sessionController, liveSessions, workspaceRegistry, assertCurrent, controllerSignal } = action
    const events = typeof agent?.session?.snapshotEvents === 'function'
      ? normalizeDelegateEvents(agent.session.snapshotEvents(), sessionId)
      : await readDelegateEvents(sessionController, sessionId, { signal, liveSessions })
    const receipt = summarizeDelivery(events, task.delegate.deliveryId)
    // DSH appends runtime, skill and clock context as user/message records in the same turn.
    const current = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end' ||
      (e.type === 'user/message' && e.data?.source?.kind === 'user'))
    if (!receipt || receipt.endSeq !== null || current?.seq !== receipt.userSeq) {
      throw new OwnerAsyncError('OWNER_ACTION_FORBIDDEN', '当前回合与交办投递不符。')
    }
    const check = () => {
      signal?.throwIfAborted()
      if (action !== actions.get(sessionId) || task.status !== 'running') throw new OwnerAsyncError('OWNER_ACTION_FORBIDDEN', '执行会话已失效。')
      const { repo } = assertCurrent()
      const ws = workspaceRegistry.get(task.workspaceId)
      if (!ws?.sessionIds.includes(sessionId) || !matchesBinding(workspaceRegistry, ws, repo)) throw new OwnerAsyncError('DELEGATE_WORKSPACE_MISMATCH', '执行会话的工作区绑定已变化。')
      assertExecutionWorkspace(workspaceRegistry, ws, task.workspacePath)
      return repo
    }
    const repo = check()
    const auth = ledger.authorizations[task.authorizationId]
    if ((task.operation === 'account-pin' || (task.operation === 'worktree-ignore' && task.params?.check !== true)) &&
        (auth?.operation !== task.operation || !auth.targetRepoKeys?.includes(task.repoKey))) {
      throw new OwnerAsyncError('AUTHORIZATION_SOURCE_REQUIRED', '未找到本仓原始写入授权。')
    }
    if (action.claimed) throw new OwnerAsyncError('OWNER_ACTION_USED', '本次交办已调用，禁止重复执行。')
    action.claimed = true
    const combined = signal ? AbortSignal.any([controllerSignal, signal]) : controllerSignal
    let result
    try {
      switch (task.operation) {
        case 'check-status':
        case 'worktree-ignore': result = await runWorktreeIgnoreTask(task, repo, check, combined); break
        case 'account-pin': result = await runAccountPinTask(task, repo, check, combined); break
        default: throw new OwnerAsyncError('OWNER_TASK_INVALID_OPERATION', '不支持的维护操作。')
      }
    } catch (error) {
      result = { status: 'blocked', errorCode: error?.code ?? 'TASK_FAILED', reason: safeText(error.message, 400), evidence: [] }
    }
    if (ledger.tasks[taskId] !== task || disposed) throw new OwnerAsyncError('SERVICE_DISPOSED', '任务已清除或插件已卸载。')
    task.delegate.result = result
    persist()
    return structuredClone(result)
  }

  function maintenanceOutcome(task, turn) {
    const { sessionId, deliveryId, result } = task.delegate
    const evidence = [`session:${sessionId}`, `delivery:${deliveryId}`]
    if (!result) {
      if (turn.status !== 'succeeded') return turn
      return { status: 'blocked', errorCode: 'OWNER_ACTION_MISSING', reason: '执行会话未调用指定维护工具，无法确认完成。', evidence }
    }
    if (turn.verification?.endKind !== 'completed') return { ...turn, status: 'unknown', evidence: [...evidence, ...result.evidence] }
    return { ...result, evidence: [...result.evidence, ...evidence] }
  }

  function developmentTarget(repo) {
    const remote = repo?.devBranch?.remote || repo?.remote?.name || 'origin'
    const raw = String(repo?.devBranch?.name ?? '').trim()
    const branch = raw.startsWith(remote + '/') ? raw.slice(remote.length + 1) : raw.replace(/^refs\/heads\//, '')
    return { remote, branch }
  }

  async function probeRemoteBranch(repo, signal) {
    const { remote, branch } = developmentTarget(repo)
    const ref = branch ? 'refs/heads/' + branch : null
    if (!ref || remote !== (repo?.remote?.name || 'origin') || remote.startsWith('-') || branch.startsWith('-')) {
      return { remoteVerified: null, branch: branch || null }
    }
    const env = repositoryGitEnv()
    try {
      const result = await exec('git', ['-C', repo.workspacePath, 'ls-remote', '--exit-code', remote, ref], { signal, timeout: 15000, env })
      const matched = (result?.code ?? 0) === 0 && String(result?.stdout ?? '').split('\n').some(line => {
        const [sha, lineRef] = line.split('\t')
        return lineRef?.trim() === ref && /^[0-9a-f]{40,64}$/i.test((sha ?? '').trim())
      })
      return { remoteVerified: matched, branch }
    } catch { signal?.throwIfAborted(); return { remoteVerified: false, branch } }
  }

  function accountHintOf(facts, plan, fallbackOrigin = null) {
    if (!plan || plan.fixed === true) return null
    const candidates = Array.isArray(plan.candidates) ? plan.candidates.filter(nonEmpty).map(v => safeText(v, 80)).filter(Boolean) : []
    const pick = (v, n = 200) => (nonEmpty(v) ? (safeText(v, n) || null) : null)
    const declared = pick(plan.declared, 80)
    const login = pick(plan.login, 80)
    const configuredLogin = pick(facts?.account?.configuredLogin, 80)
    const suggestedLogin = login || declared || configuredLogin || (candidates.length === 1 ? candidates[0] : null)
    const name = pick(plan.name)
    const email = pick(plan.email)
    const rawOrigin = plan.origin || facts?.remote?.url || fallbackOrigin
    const origin = nonEmpty(rawOrigin) ? (safeText(sanitizeRemoteUrl(rawOrigin), 300) || null) : null
    const missing = [['login', suggestedLogin], ['name', name], ['email', email], ['origin', origin]].filter(([, v]) => !v).map(([k]) => k)
    return { candidates, declared, configuredLogin, suggestedLogin, login, name, email, origin, missing }
  }

  function ignoreResult(status) {
    return { ignoreStatus: status || '未核实', ignoreActive: status === '已覆盖' ? true : status === '缺少规则' ? false : null }
  }

  async function checkAccount(repo, signal) {
    try {
      const facts = await inspectRepo(repo.workspacePath)
      const plan = await planAccount(facts, { checkAccess: false, signal })
      return {
        accountFixed: typeof plan.fixed === 'boolean' ? plan.fixed : null,
        accountLogin: safeText(plan.login, 80) || null,
        accountProblem: safeText(plan.problem, 200) || null,
        accountHint: accountHintOf(facts, plan, repo.remote?.url),
      }
    } catch (error) {
      signal?.throwIfAborted()
      return { accountFixed: null, accountLogin: null, accountProblem: safeText(error.message, 200) || '账号状态读取失败', accountHint: null }
    }
  }

  async function enrichMaintenance(result, repo, signal) {
    const v = result.verification
    if ('ignoreActive' in v) {
      const [account, remote] = await Promise.all([checkAccount(repo, signal), probeRemoteBranch(repo, signal)])
      Object.assign(v, account, remote)
      result.evidence.push(`account:${v.accountFixed === true ? 'fixed' : v.accountFixed === false ? 'unpinned' : 'unverified'}`, `remote-verified:${v.remoteVerified}`)
    } else {
      // Account setup already verified the identity and branch. Only read the ignore rule.
      let status
      try { status = await initWorktreeIgnore(repo, { check: true, exec }) }
      catch { signal?.throwIfAborted() }
      Object.assign(v, ignoreResult(status))
      result.evidence.push(`ignore:${v.ignoreStatus}`)
    }
    v.localPinned = v.accountFixed
    if (v.checkOnly) v.verified = evidenceReadiness(v) === 'ready'
    return result
  }

  async function runWorktreeIgnoreTask(task, repo, assertCurrent, signal) {
    const checkOnly = task.operation === 'check-status' || task.params?.check === true
    const output = await initWorktreeIgnore(repo, {
      check: checkOnly,
      assertCurrent,
      exec,
      onBeforeWrite: checkOnly ? null : ({ beforeHead }) => {
        assertCurrent()
        if (!task.beforeHead && beforeHead) {
          task.beforeHead = beforeHead
          persist()
        }
      },
    })
    if (checkOnly) {
      return enrichMaintenance({
        status: 'succeeded',
        verification: { verified: false, checkOnly: true, ...ignoreResult(output), commit: null, changedFiles: [], remoteMatches: true },
        evidence: [`check-ignore: ${output}`],
        reason: null,
      }, repo, signal)
    }
    const commit = parseCommitFromInitOutput(output)
    if (!commit) {
      return enrichMaintenance({
        status: 'already-satisfied',
        verification: { verified: true, checkOnly: false, ignoreActive: true, ignoreStatus: '已覆盖', commit: null, changedFiles: [], remoteMatches: true },
        evidence: ['check-ignore: 已覆盖（无新增提交）'],
        reason: null,
      }, repo, signal)
    }
    const [showRes, checkRes] = await Promise.all([
      gitExec(exec, repo.workspacePath, ['show', '--name-only', '--pretty=format:', commit]),
      gitExec(exec, repo.workspacePath, ['check-ignore', '-q', '--', '.worktree/']),
    ])
    const changedFiles = showRes.ok ? showRes.stdout.split('\n').map(s => s.trim()).filter(Boolean) : []
    const ignoreActive = checkRes.ok ? true : (checkRes.code === 1 ? false : null)
    const ignoreStatus = ignoreActive === true ? '已覆盖' : (ignoreActive === false ? '未生效' : '未核实')
    const onlyGitignore = showRes.ok && changedFiles.length === 1 && changedFiles[0] === '.gitignore'
    const verified = onlyGitignore && ignoreActive === true
    return enrichMaintenance({
      status: verified ? 'succeeded' : 'unknown',
      errorCode: verified ? null : 'VERIFY_MISMATCH',
      reason: verified ? null : '提交已产生，但回读核验未完全通过，请人工核对。',
      verification: { verified, checkOnly: false, ignoreActive, ignoreStatus, commit, changedFiles, remoteMatches: true },
      evidence: [`commit:${commit}`, `files:${changedFiles.join(',') || '(none)'}`, `check-ignore:${ignoreActive === true ? 'ok' : ignoreActive === false ? 'missing' : 'unverified'}`],
    }, repo, signal)
  }

  async function verifyPinnedBranch(repo, login, success, signal) {
    const { remoteVerified, branch } = await probeRemoteBranch(repo, signal)
    const remoteOk = remoteVerified === true
    return enrichMaintenance({
      status: remoteOk ? success : 'blocked',
      errorCode: remoteOk ? null : 'BRANCH_READ_FAILED',
      reason: remoteOk ? null : (remoteVerified === false ? '本地账号已固定，开发分支读取未通过。请核对远端、分支和访问权限。' : '本地账号已固定，开发分支读取未核实。请核对远端和分支配置。'),
      verification: { verified: remoteOk, localPinned: true, accountFixed: true, accountLogin: login, accountProblem: null, accountHint: null, remoteMatches: true, remoteVerified, login, branch },
      evidence: [`account:${login}`, 'local-pinned:true', `remote-verified:${remoteVerified}`],
    }, repo, signal)
  }

  async function runAccountPinTask(task, repo, assertCurrent, signal) {
    const acct = accountPinParamsForRepo(task.params, task.repoKey)
    if (!acct || !nonEmpty(acct.login)) {
      return { status: 'blocked', errorCode: 'ACCOUNT_PARAMS_REQUIRED', reason: '缺少该仓库账号配置参数（login）。', verification: { verified: false, localPinned: null, accountFixed: null, remoteVerified: null, ignoreActive: null }, evidence: [] }
    }
    const facts = await inspectRepo(repo.workspacePath)
    if (repositoryKey(facts) !== task.repoKey) {
      return { status: 'blocked', errorCode: 'REMOTE_MISMATCH', reason: '实际远端与空间绑定不一致。', verification: { verified: false, localPinned: null, accountFixed: null, remoteVerified: null, remoteMatches: false, ignoreActive: null }, evidence: [] }
    }
    const beforePlan = await planAccount(facts, { checkAccess: true, signal })
    if (beforePlan.problem) {
      const accountFixed = typeof beforePlan.fixed === 'boolean' ? beforePlan.fixed : null
      return { status: 'blocked', errorCode: 'ACCOUNT_PLAN_BLOCKED', reason: safeText(beforePlan.problem, 300), verification: { verified: false, localPinned: accountFixed, accountFixed, accountLogin: beforePlan.login || null, accountProblem: safeText(beforePlan.problem, 300), accountHint: accountHintOf(facts, beforePlan, repo.remote?.url), remoteVerified: null, ignoreActive: null }, evidence: [`plan:${safeText(beforePlan.problem, 120)}`] }
    }
    if (beforePlan.fixed && beforePlan.login?.toLowerCase() === acct.login.trim().toLowerCase() && beforePlan.name === acct.name?.trim() && beforePlan.email === acct.email?.trim()) {
      assertCurrent()
      return verifyPinnedBranch(repo, beforePlan.login, 'already-satisfied', signal)
    }
    if (!nonEmpty(acct.name) || !nonEmpty(acct.email) || !nonEmpty(acct.origin)) {
      const accountFixed = typeof beforePlan.fixed === 'boolean' ? beforePlan.fixed : null
      return { status: 'blocked', errorCode: 'ACCOUNT_PARAMS_INCOMPLETE', reason: '缺少提交姓名、邮箱或远端 origin 核对地址。', verification: { verified: false, localPinned: accountFixed, accountFixed, accountLogin: beforePlan.login || null, accountProblem: '缺少提交姓名、邮箱或远端 origin 核对地址。', accountHint: accountHintOf(facts, beforePlan, repo.remote?.url), remoteVerified: null, ignoreActive: null }, evidence: [] }
    }
    assertCurrent()
    // Server verified real user-turn authorization before calling pinAccount.
    const account = await applyPinAccount(facts, {
      login: acct.login.trim(),
      name: acct.name.trim(),
      email: acct.email.trim(),
      origin: acct.origin.trim(),
      confirmed: true,
    }, assertCurrent, signal)
    const afterFacts = await inspectRepo(repo.workspacePath)
    const afterPlan = await planAccount(afterFacts, { checkAccess: true, signal })
    assertCurrent()
    if (!afterPlan.fixed || afterPlan.problem || afterPlan.login?.toLowerCase() !== acct.login.trim().toLowerCase() || afterPlan.name !== acct.name.trim() || afterPlan.email !== acct.email.trim()) {
      const accountFixed = typeof afterPlan.fixed === 'boolean' ? afterPlan.fixed : null
      return enrichMaintenance({
        status: 'unknown',
        errorCode: 'ACCOUNT_VERIFY_FAILED',
        reason: '本地账号或提交身份未通过回读核验。',
        verification: { verified: false, localPinned: accountFixed, accountFixed, accountLogin: afterPlan.login || null, accountProblem: nonEmpty(afterPlan.problem) ? safeText(afterPlan.problem, 300) : '本地账号或提交身份未通过回读核验。', accountHint: accountHintOf(afterFacts, afterPlan, repo.remote?.url), remoteVerified: null },
        evidence: [],
      }, repo, signal)
    }
    if (typeof store.updateRepository === 'function') {
      try { store.updateRepository({ spaceId: task.spaceId, workspaceId: task.workspaceId, account }) } catch { /* keep evidence */ }
    }
    return verifyPinnedBranch(repo, afterPlan.login, 'succeeded', signal)
  }

  function hasFormalExecutionConflict(repoKey) {
    if (!executionStore || typeof executionStore.list !== 'function') return null
    const active = executionStore.list().find(e =>
      e && e.repoKey === repoKey && !['settled', 'failed', 'cancelled'].includes(e.status) && e.seats?.at?.(-1)?.status === 'held',
    )
    return active ? active.issueKey : null
  }

  const DELEGATE_DEFAULT_TIMEOUT_MS = 10 * 60_000
  const DELEGATE_MAX_POLL_MS = 100

  function parseNulList(raw) {
    return String(raw ?? '').split('\0').map(item => item.trim()).filter(Boolean)
  }

  function parsePorcelainZ(raw) {
    const tokens = String(raw ?? '').split('\0')
    const untracked = []
    const tracked = []
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i]
      if (!entry || entry.length < 4) continue
      const status = entry.slice(0, 2)
      const filePath = entry.slice(3)
      if (status === '??') {
        if (filePath) untracked.push(filePath)
        continue
      }
      if (filePath) tracked.push(filePath)
      // Rename/copy entries carry the original path as the next NUL token.
      if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
        const orig = tokens[i + 1]
        if (orig) tracked.push(orig)
        i += 1
      }
    }
    return { untracked, tracked }
  }

  async function gitExecRaw(cwd, args, timeout = 30_000) {
    try {
      const res = await exec('git', ['-C', cwd, ...args], { timeout, maxBuffer: 4 * 1024 * 1024 })
      const code = res?.code ?? 0
      return { ok: code === 0, code, stdout: String(res?.stdout ?? ''), stderr: String(res?.stderr ?? '').trim() }
    } catch (error) {
      return {
        ok: false,
        code: typeof error?.code === 'number' ? error.code : null,
        stdout: String(error?.stdout ?? ''),
        stderr: safeText(error?.stderr ?? error?.message ?? '', 400),
      }
    }
  }

  function sleepWithSignal(ms, signal) {
    if (signal?.aborted) return Promise.resolve()
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      timer.unref?.()
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  function assertSingleDirWriteRoot(workspaceRegistry, environmentId, expectedPath, label) {
    if (environmentId === undefined || environmentId === null) return
    const resources = workspaceRegistry?.environments?.get?.(environmentId)?.resources
    if (!Array.isArray(resources) || resources.length !== 1 || resources[0]?.kind !== 'dir' || canonicalizePath(resources[0].path) !== expectedPath) {
      throw new OwnerAsyncError('DELEGATE_WORKSPACE_MISMATCH', `${label}必须只包含当前目标目录作为写入根，拒绝扩展写入范围。`)
    }
  }

  async function prepareIsolatedDelegateWorktree(task, repo, assertCurrent) {
    const repoPath = canonicalizePath(repo.workspacePath)
    const ignored = await gitExec(exec, repoPath, ['check-ignore', '-q', '--', '.worktree/'])
    if (!ignored.ok) {
      throw new OwnerAsyncError('WORKTREE_NOT_IGNORED', '仓库尚未忽略 /.worktree/，无法创建隔离临时工作树；请先执行 worktree-ignore 标准维护初始化。')
    }
    return withRepoWriteLock(repoPath, async () => {
      assertCurrent()
      const mainBefore = await snapshotMainCheckout(exec, repoPath)
      const beforeHead = task.delegate?.beforeHead ?? mainBefore.head
      const wtRoot = path.join(repoPath, '.worktree')
      fs.mkdirSync(wtRoot, { recursive: true })
      const realRoot = canonicalizePath(wtRoot)
      if (realRoot !== path.join(repoPath, '.worktree')) {
        throw new OwnerAsyncError('INVALID_WORKTREE_PATH', '.worktree 目录异常，拒绝创建临时工作树。')
      }
      const shortId = task.taskId.replace(/[^a-zA-Z0-9-]/g, '').slice(-12) || randomUUID().slice(0, 8)
      const branch = `hive-maint/${shortId}`
      const worktreePath = path.join(realRoot, `maint-${shortId}`)
      if (fs.existsSync(worktreePath)) {
        const realWt = canonicalizePath(worktreePath)
        if (!realWt.startsWith(realRoot + path.sep)) {
          throw new OwnerAsyncError('INVALID_WORKTREE_PATH', '已有临时工作树路径越界，拒绝复用。')
        }
        const wtBranch = await gitExec(exec, realWt, ['rev-parse', '--abbrev-ref', 'HEAD'])
        if (!wtBranch.ok || wtBranch.stdout !== branch) {
          throw new OwnerAsyncError('DELEGATE_WORKTREE_CONFLICT', `已有临时工作树分支不匹配（预期 ${branch}，实际 ${wtBranch.stdout || 'unknown'}）。`)
        }
        return { worktreePath: realWt, branch, beforeHead, mainBefore, reused: true }
      }
      const addRes = await gitExec(exec, repoPath, ['worktree', 'add', '-b', branch, worktreePath, mainBefore.head])
      if (!addRes.ok) {
        throw new OwnerAsyncError('DELEGATE_WORKTREE_FAILED', `创建隔离临时工作树失败：${addRes.stderr}`)
      }
      const realWt = canonicalizePath(worktreePath)
      if (!realWt.startsWith(realRoot + path.sep)) {
        throw new OwnerAsyncError('INVALID_WORKTREE_PATH', '创建的隔离工作树解析路径不在 .worktree 下。')
      }
      const mainAfter = await snapshotMainCheckout(exec, repoPath)
      assertMainCheckoutUnchanged(mainBefore, mainAfter, '创建隔离临时工作树')
      return { worktreePath: realWt, branch, beforeHead: mainBefore.head, mainBefore, reused: false }
    })
  }

  async function inspectIsolatedDelegateChanges(worktreePath, beforeHead, allowedPaths, expectedBranch = null) {
    const [statusRes, diffAllRes, stagedRes, unstagedRes, committedRes, headRes, branchRes, ancestorRes] = await Promise.all([
      gitExecRaw(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
      gitExecRaw(worktreePath, ['diff', '--name-only', '-z', beforeHead]),
      gitExecRaw(worktreePath, ['diff', '--cached', '--name-only', '-z']),
      gitExecRaw(worktreePath, ['diff', '--name-only', '-z']),
      gitExecRaw(worktreePath, ['diff', '--name-only', '-z', `${beforeHead}...HEAD`]),
      gitExec(exec, worktreePath, ['rev-parse', 'HEAD']),
      gitExec(exec, worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']),
      gitExec(exec, worktreePath, ['merge-base', '--is-ancestor', beforeHead, 'HEAD']),
    ])
    if (!statusRes.ok || !diffAllRes.ok || !stagedRes.ok || !unstagedRes.ok || !committedRes.ok || !headRes.ok || !branchRes.ok) {
      const firstErr = [statusRes, diffAllRes, stagedRes, unstagedRes, committedRes, headRes, branchRes].find(r => !r.ok)
      return {
        unreadable: true,
        error: safeText(firstErr?.stderr || '无法完整读取隔离工作树差异', 300),
        changedFiles: [],
        committedFiles: [],
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        outOfScope: [],
        headCommit: null,
        branch: null,
        branchChanged: false,
        historyRewritten: false,
      }
    }
    const { untracked: untrackedFiles, tracked: statusTracked } = parsePorcelainZ(statusRes.stdout)
    const committedFiles = [...new Set(parseNulList(committedRes.stdout))]
    const stagedFiles = [...new Set(parseNulList(stagedRes.stdout))]
    const unstagedFiles = [...new Set(parseNulList(unstagedRes.stdout))]
    const diffAllFiles = parseNulList(diffAllRes.stdout)
    const changedFiles = [...new Set([...statusTracked, ...diffAllFiles, ...committedFiles, ...stagedFiles, ...unstagedFiles, ...untrackedFiles])].sort()
    const headCommit = headRes.stdout && headRes.stdout !== beforeHead ? headRes.stdout : null
    const actualBranch = branchRes.stdout || null
    const branchChanged = Boolean(expectedBranch && actualBranch !== expectedBranch)
    const historyRewritten = !ancestorRes.ok
    let outOfScope = []
    if (Array.isArray(allowedPaths) && allowedPaths.length > 0) {
      const normalized = allowedPaths.map(p => String(p).replace(/^\.?\/+/, '').trim()).filter(Boolean)
      outOfScope = changedFiles.filter(file => {
        if (path.isAbsolute(file) || file.split('/').includes('..')) return true
        return !normalized.some(prefix => file === prefix || file.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'))
      })
    }
    return {
      unreadable: false,
      error: null,
      changedFiles,
      committedFiles,
      stagedFiles,
      unstagedFiles,
      untrackedFiles,
      outOfScope,
      headCommit,
      branch: actualBranch,
      branchChanged,
      historyRewritten,
    }
  }

  function normalizeDelegateEvents(raw, sessionId) {
    if (!Array.isArray(raw)) throw new Error('原生会话事件流返回值无效。')
    const normalized = raw
      .map(record => (record?.type === 'event' ? record.event : record))
      .filter(event => event && Number.isSafeInteger(event.seq) && typeof event.type === 'string')
    if (normalized.some(event => event.sessionId != null && event.sessionId !== sessionId)) {
      throw new Error('原生会话事件流包含其他会话的事件记录。')
    }
    return normalized
  }

  async function readDelegateEvents(sessionController, sessionId, { signal, liveSessions } = {}) {
    if (typeof sessionController?.readEvents === 'function') {
      const res = await sessionController.readEvents({ sessionId })
      if (!res || !Array.isArray(res.events)) {
        throw new Error('原生会话 readEvents({ sessionId }) 返回值缺少有效 events 数组。')
      }
      return normalizeDelegateEvents(res.events, sessionId)
    }
    if (typeof sessionController?.events === 'function') {
      return normalizeDelegateEvents(
        await readSessionEvents(sessionController, sessionId, signal, { strict: true }),
        sessionId,
      )
    }
    const live = liveSessions?.get?.(sessionId) ?? null
    if (typeof live?.readEvents === 'function') {
      return normalizeDelegateEvents(await live.readEvents(), sessionId)
    }
    throw new OwnerAsyncError('DELEGATE_RECEIPT_UNREADABLE', '当前宿主缺少 sessionController.readEvents / sessionController.events 或活跃会话事件读取接口。')
  }

  function evaluateTurnOutcome(events, sessionId, deliveryId, receipt) {
    if (receipt.endKind !== 'completed') {
      const aborted = receipt.endKind === 'aborted' || receipt.endKind === 'interrupted'
      const endEvent = events.find(e => e.seq === receipt.endSeq)
      const rawError = receipt.endError ?? endEvent?.data?.error ?? null
      const errMsg = rawError ? safeText(rawError?.message ?? rawError, 300) : null
      return {
        status: 'failed',
        errorCode: aborted ? 'DELEGATE_TURN_ABORTED' : 'DELEGATE_TURN_FAILED',
        reason: errMsg ?? `临时执行回合未正常完成（${receipt.endKind ?? 'unknown'}）。`,
        verification: { verified: false, verifiedByOwner: false, turn: receipt.turn ?? null, endKind: receipt.endKind ?? null },
        evidence: [`session:${sessionId}`, `delivery:${deliveryId}`, `endKind:${receipt.endKind ?? 'unknown'}`],
      }
    }
    // Strictly inspect assistant messages belonging to THIS correlated turn window only.
    const windowMsgs = events.filter(e =>
      e.type === 'assistant/message'
      && e.seq > receipt.userSeq
      && e.seq <= receipt.endSeq,
    )
    for (let i = windowMsgs.length - 1; i >= 0; i -= 1) {
      const text = extractMessageText(windowMsgs[i].data?.message ?? windowMsgs[i].data)
      const marker = parseTaskResultMarker(text)
      if (!marker) continue
      const st = ['succeeded', 'escalated', 'blocked', 'failed'].includes(marker.status) ? marker.status : 'unknown'
      const evidence = Array.isArray(marker.evidence) ? marker.evidence.map(e => safeText(e, 300)).filter(Boolean) : []
      evidence.push(`session:${sessionId}`, `delivery:${deliveryId}`, `turn:${receipt.turn ?? '?'}`)
      return {
        status: st,
        reason: marker.escalationReason ?? marker.reason ?? marker.summary ?? null,
        verification: { verified: false, verifiedByOwner: false, turn: receipt.turn ?? null, endKind: receipt.endKind, summary: safeText(marker.summary ?? '', 500) },
        evidence,
        escalation: st === 'escalated' ? { reason: safeText(marker.escalationReason ?? marker.summary ?? '需要扩大范围或进入正式工单流程', 300), targetFlow: 'formal-issue', recommendedTool: 'hive_takeover_issue' } : null,
      }
    }
    return {
      status: 'unknown',
      errorCode: 'DELEGATE_RESULT_MISSING',
      reason: '临时会话对应回合已结束但未返回结构化结果标记，禁止自动重试。',
      verification: { verified: false, verifiedByOwner: false, turn: receipt.turn ?? null, endKind: receipt.endKind },
      evidence: [`session:${sessionId}`, `delivery:${deliveryId}`, `turn:${receipt.turn ?? '?'}`],
    }
  }

  async function readDelegateResultFromSession(sessionController, sessionId, deliveryId, options = {}) {
    const {
      signal = undefined,
      liveSessions = null,
      assertCurrent = null,
      wait = false,
      timeoutMs = DELEGATE_DEFAULT_TIMEOUT_MS,
      pollIntervalMs = Math.min(DELEGATE_MAX_POLL_MS, Math.max(15, Math.floor(timeoutMs / 4))),
    } = options
    const deadline = Date.now() + timeoutMs
    while (true) {
      if (typeof assertCurrent === 'function') assertCurrent()
      let events
      try {
        events = await readDelegateEvents(sessionController, sessionId, { signal, liveSessions })
      } catch (error) {
        if (error?.code === 'AUTHORIZATION_REVOKED' || error?.code === 'TASK_PAUSED' || error?.code === 'SERVICE_DISPOSED') throw error
        return {
          status: 'unknown',
          errorCode: 'DELEGATE_RECEIPT_UNREADABLE',
          reason: safeText(error?.message ?? '无法读取临时会话回执，请人工核对。', 300),
          evidence: [`session:${sessionId}`, `delivery:${deliveryId}`],
        }
      }
      const receipt = summarizeDelivery(events, deliveryId)
      if (receipt && receipt.endSeq !== null) {
        return evaluateTurnOutcome(events, sessionId, deliveryId, receipt)
      }
      if (!wait) {
        return {
          status: 'unknown',
          errorCode: receipt ? 'DELEGATE_TURN_PENDING' : 'DELEGATE_REQUEST_MISSING',
          reason: receipt ? '临时执行回合尚未结束，保留待核实。' : '未在原生会话日志中找到对应投递请求，禁止自动重试。',
          evidence: [`session:${sessionId}`, `delivery:${deliveryId}`],
        }
      }
      if (signal?.aborted) {
        return {
          status: 'unknown',
          errorCode: 'DELEGATE_ABORTED',
          reason: '等待临时执行回执期间被中止，禁止自动重试。',
          evidence: [`session:${sessionId}`, `delivery:${deliveryId}`],
        }
      }
      if (Date.now() >= deadline) {
        return {
          status: 'unknown',
          errorCode: 'DELEGATE_TIMEOUT',
          reason: `等待临时执行回合结束超时（${timeoutMs}ms），禁止自动重试，请核对原会话。`,
          evidence: [`session:${sessionId}`, `delivery:${deliveryId}`],
        }
      }
      await sleepWithSignal(Math.min(pollIntervalMs, Math.max(5, deadline - Date.now())), signal)
    }
  }

  async function runDefaultHostDelegate(task, repo, assertCurrent, signal) {
    const sessionController = typeof ctx?.get === 'function' ? (ctx.get('sessionController') ?? ctx.sessionController) : ctx?.sessionController
    const workspaceRegistry = typeof ctx?.get === 'function' ? (ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry) : ctx?.workspaceRegistry
    const permissionPresets = typeof ctx?.get === 'function' ? (ctx.get('permissionPresets') ?? ctx.permissionPresets) : ctx?.permissionPresets
    const liveSessions = typeof ctx?.get === 'function' ? (ctx.get('sessions') ?? ctx.sessions) : ctx?.sessions
    if (typeof sessionController?.create !== 'function' || typeof sessionController?.prompt !== 'function') {
      return { status: 'blocked', errorCode: 'HOST_DELEGATE_UNAVAILABLE', reason: '当前宿主缺少临时执行会话能力（sessionController），未创建任务会话。', evidence: [] }
    }
    if (!workspaceRegistry || typeof workspaceRegistry.get !== 'function' || typeof workspaceRegistry.list !== 'function') {
      return { status: 'blocked', errorCode: 'DELEGATE_WORKSPACE_REGISTRY_REQUIRED', reason: '当前宿主缺少 workspaceRegistry，无法建立并核实隔离工作区。', evidence: [] }
    }
    const requiresWrite = task.operation === 'delegate-maintenance' && task.params?.requiresWrite === true
    const standard = !DELEGATE_OPS.has(task.operation)
    const expectedPreset = requiresWrite ? 'workspace-write' : 'read-only'
    const repoPath = canonicalizePath(repo.workspacePath)
    let targetCwd = repoPath
    let isolated = null
    let mainBefore = null
    if (requiresWrite) {
      if (task.params?.writeMode === 'none') {
        return { status: 'blocked', errorCode: 'MAIN_CHECKOUT_WRITE_FORBIDDEN', reason: 'writeMode=none 与 requiresWrite=true 冲突，拒绝在主检出写入。', evidence: [] }
      }
      if (typeof workspaceRegistry.create !== 'function') {
        return { status: 'blocked', errorCode: 'DELEGATE_WORKSPACE_CREATE_UNAVAILABLE', reason: '当前宿主 workspaceRegistry 不支持创建独立工作区，拒绝在主检出工作区执行写入任务。', evidence: [] }
      }
      isolated = await prepareIsolatedDelegateWorktree(task, repo, assertCurrent)
      targetCwd = isolated.worktreePath
      mainBefore = isolated.mainBefore
    } else if (!standard) {
      mainBefore = await snapshotMainCheckout(exec, repoPath)
    }

    const workingDirectory = ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory
    // Keep maintenance sessions in the bound repo with their own effective cwd.
    let workspace = null
    let sessionId = null
    try {
      if (requiresWrite) {
        const created = await createExecutionSession({
          sessionController,
          workspaceRegistry,
          repo, workingDirectory, agents: ctx?.get?.('agents') ?? ctx?.agents, signal,
          worktreePath: targetCwd,
          issueKey: `maint-${task.taskId}`,
        })
        workspace = created.workspace
        sessionId = created.sessionId ?? null
        if (!workspace || targetCwd === repoPath) throw new OwnerAsyncError('DELEGATE_WORKSPACE_NOT_ISOLATED', '写入任务必须使用独立工作树。')
        assertExecutionWorkspace(workspaceRegistry, workspace, targetCwd)
      } else {
        workspace = workspaceRegistry.get(repo.workspaceId)
        if (!workspace || !matchesBinding(workspaceRegistry, workspace, repo)) {
          throw new OwnerAsyncError('DELEGATE_WORKSPACE_MISMATCH', '目标仓库绑定的原生工作区不存在或目录不一致。')
        }
        const boundDir = workspaceDirectory(workspaceRegistry, workspace)
        if (!boundDir || canonicalizePath(boundDir) !== targetCwd) {
          throw new OwnerAsyncError('DELEGATE_WORKSPACE_MISMATCH', '只读工作区主目录与绑定仓库路径不一致。')
        }
        const created = await sessionController.create({ workspaceId: workspace.id }, signal)
        sessionId = created?.sessionId ?? created?.id ?? null
      }
      if (!sessionId) {
        return { status: 'failed', errorCode: 'DELEGATE_SESSION_CREATE_FAILED', reason: '未能创建临时执行会话。', evidence: isolated ? [`worktree:${isolated.worktreePath}`, `branch:${isolated.branch}`] : [] }
      }
      task.delegate = { sessionId, workspaceId: workspace.id }
      persist()
      await assertWorkspaceMembership({ workspaceRegistry, workspace, sessionId, worktreePath: targetCwd })
    } catch (error) {
      return {
        status: 'blocked',
        errorCode: error?.code ?? 'DELEGATE_WORKSPACE_MISMATCH',
        reason: safeText(error?.message ?? error, 300),
        evidence: isolated ? [`worktree:${isolated.worktreePath}`, `branch:${isolated.branch}`] : [],
      }
    }

    // Verify live session write root and enforce permission preset BEFORE delivery (fail closed).
    const live = liveSessions?.get?.(sessionId) ?? null
    if (!live) {
      return {
        status: 'blocked',
        errorCode: requiresWrite ? 'DELEGATE_PERMISSION_LOCK_REQUIRED' : 'NO_WORKTREE_READONLY_REQUIRED',
        reason: `找不到新建临时会话 ${sessionId} 的活跃实例，无法核实写根与权限预设，拒绝投递。`,
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
      }
    }
    if (live.workspaceId !== undefined && live.workspaceId !== workspace.id) {
      return {
        status: 'blocked',
        errorCode: 'DELEGATE_WORKSPACE_MISMATCH',
        reason: `会话 ${sessionId} 归属工作区 ${live.workspaceId} 与专属工作区 ${workspace.id} 不一致，拒绝投递。`,
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
      }
    }
    const grouped = requiresWrite && workspace.id === repo.workspaceId
    const currentCwd = grouped ? workingDirectory?.get?.(live) : live.cwd
    if ((grouped || typeof currentCwd === 'string') && (!currentCwd || canonicalizePath(currentCwd) !== targetCwd)) {
      return {
        status: 'blocked',
        errorCode: 'DELEGATE_WORKSPACE_MISMATCH',
        reason: `会话 ${sessionId} 工作目录 ${currentCwd} 与目标目录 ${targetCwd} 不一致，拒绝投递。`,
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
      }
    }
    try {
      const initialDir = grouped ? repoPath : targetCwd
      assertSingleDirWriteRoot(workspaceRegistry, live.defaultEnvironmentId, initialDir, '临时会话')
      assertSingleDirWriteRoot(workspaceRegistry, workspace.defaultEnvironmentId, initialDir, '仓库工作区')
    } catch (error) {
      return {
        status: 'blocked',
        errorCode: error?.code ?? 'DELEGATE_WORKSPACE_MISMATCH',
        reason: safeText(error?.message ?? error, 300),
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
      }
    }
    if (typeof permissionPresets?.set !== 'function') {
      return {
        status: 'blocked',
        errorCode: requiresWrite ? 'DELEGATE_PERMISSION_LOCK_REQUIRED' : 'NO_WORKTREE_READONLY_REQUIRED',
        reason: `缺少 permissionPresets.set，拒绝在未锁定 ${expectedPreset} 预设时投递临时任务。`,
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
      }
    }
    try {
      const setRes = await permissionPresets.set(live, expectedPreset)
      if (setRes === false || setRes?.ok === false || setRes?.accepted === false) {
        return {
          status: 'blocked',
          errorCode: 'DELEGATE_PERMISSION_LOCK_FAILED',
          reason: `宿主拒绝将会话 ${sessionId} 锁定为 ${expectedPreset} 预设，已拒绝投递。`,
          evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
        }
      }
      if (typeof permissionPresets.current === 'function') {
        const currentPreset = permissionPresets.current(live)
        if (currentPreset !== expectedPreset) {
          return {
            status: 'blocked',
            errorCode: 'DELEGATE_PERMISSION_LOCK_FAILED',
            reason: `权限预设核验不一致（期望 ${expectedPreset}，实际 ${String(currentPreset ?? 'unknown')}），已拒绝投递。`,
            evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
          }
        }
      }
    } catch (error) {
      return {
        status: 'blocked',
        errorCode: 'DELEGATE_PERMISSION_LOCK_FAILED',
        reason: `锁定 ${expectedPreset} 权限预设失败：${safeText(error?.message ?? error, 300)}，已拒绝投递。`,
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`],
      }
    }

    if (grouped) assertGroupedSession({ workspaceRegistry, workspace: workspaceRegistry.get(workspace.id), session: live, workingDirectory, repo, worktreePath: targetCwd })
    const deliveryId = `otm-${randomUUID().slice(0, 12)}`
    task.delegate = {
      ...task.delegate,
      deliveryId,
      permissionPreset: expectedPreset,
      worktreePath: isolated?.worktreePath ?? null,
      branch: isolated?.branch ?? null,
      beforeHead: isolated?.beforeHead ?? null,
      verifiedByOwner: false,
    }
    persist()
    assertCurrent()
    const allowedPaths = Array.isArray(task.params?.allowedPaths) ? task.params.allowedPaths : []
    const promptText = standard ? [
      `[HIVE-OWNER-TASK] requestId=${task.requestId} taskId=${task.taskId} repo=${task.displayName} op=${task.operation}`,
      `在绑定仓库 ${task.displayName} 执行 ${task.operation}${task.operation === 'worktree-ignore' && task.params?.check === true ? '（仅检查）' : ''}。`,
      '先调用 hive_tools({group:"handoff"})，再调用 hive_owner_task_execute({taskId:"' + task.taskId + '"}) 一次。仅执行已授权的固定操作，不得自行运行命令或修改文件。',
      `按实际结果回复，最后一行用 ${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded|blocked|failed","summary":"..."}，已满足也按 succeeded 报告。`,
    ].join('\n') : [
      `[HIVE-OWNER-TASK] requestId=${task.requestId} taskId=${task.taskId} repo=${task.displayName} op=${task.operation}`,
      `工作目录：${targetCwd}${isolated ? `（独立隔离工作树，分支 ${isolated.branch}）` : '（只读绑定目录）'}`,
      `目标：${task.params?.goal ?? (requiresWrite ? '受限非业务维护' : '只读调查')}`,
      ...(Array.isArray(task.params?.scope) && task.params.scope.length ? [`范围：${task.params.scope.join('；')}`] : []),
      ...(allowedPaths.length ? [`允许修改路径：${allowedPaths.join('、')}`] : []),
      ...(Array.isArray(task.params?.exclusions) && task.params.exclusions.length ? [`排除：${task.params.exclusions.join('；')}`] : []),
      requiresWrite
        ? '权限边界：仅限当前隔离工作树和允许路径内的非业务配置维护；禁止修改主检出、推送、合入、发布或改写业务逻辑。如需扩大范围立即停止并输出 status="escalated"。'
        : '权限边界：仅只读核实，禁止修改文件、推送、合入或发布。若涉及业务逻辑变更或需要扩大范围，立即停止并输出 status="escalated"。',
      `结束时单独输出一行：${OWNER_TASK_RESULT_PREFIX}{"status":"succeeded|escalated|blocked|failed","summary":"...","evidence":["..."],"escalationReason":"..."}`,
    ].join('\n')

    // Deliver using the native queue prompt contract and verify accepted.
    if (standard) actions.set(sessionId, { task, assertCurrent, controllerSignal: signal, sessionController, workspaceRegistry, liveSessions })
    let promptResult
    try {
      promptResult = await sessionController.prompt({
        requestId: deliveryId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
      }, signal)
    } catch (error) {
      return {
        status: 'unknown',
        errorCode: 'DELEGATE_PROMPT_UNKNOWN',
        reason: `原生投递异常，结果未知（禁止自动重试）：${safeText(error?.message ?? error, 300)}`,
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`, `delivery:${deliveryId}`],
      }
    }
    if (promptResult?.accepted === false) {
      return {
        status: 'failed',
        errorCode: 'DELEGATE_PROMPT_REJECTED',
        reason: safeText(promptResult.reason ?? promptResult.message ?? '原生投递被拒绝。', 300),
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`, `delivery:${deliveryId}`],
      }
    }
    if (promptResult?.accepted !== true) {
      return {
        status: 'unknown',
        errorCode: 'DELEGATE_PROMPT_UNCONFIRMED',
        reason: '原生投递未明确返回 accepted: true，禁止自动重试，请核对原会话。',
        evidence: [`session:${sessionId}`, `workspace:${workspace.id}`, `delivery:${deliveryId}`],
      }
    }

    // Background wait for the correlated turn end (never blocks manager/owner turns).
    const timeoutMs = Number.isFinite(task.params?.timeoutMs) && task.params.timeoutMs > 0
      ? Math.min(task.params.timeoutMs, DELEGATE_DEFAULT_TIMEOUT_MS)
      : DELEGATE_DEFAULT_TIMEOUT_MS
    const outcome = await readDelegateResultFromSession(sessionController, sessionId, deliveryId, {
      signal,
      liveSessions,
      assertCurrent,
      wait: true,
      timeoutMs,
    })

    if (standard) return maintenanceOutcome(task, outcome)

    // Verify the main checkout for lightweight delegates.
    try {
      const mainAfter = await snapshotMainCheckout(exec, repoPath)
      assertMainCheckoutUnchanged(mainBefore, mainAfter, '轻量委派执行')
    } catch (error) {
      return {
        ...outcome,
        status: 'escalated',
        errorCode: 'MAIN_CHECKOUT_CHANGED',
        reason: safeText(error?.message ?? '检测到主检出发生变化，已保留现场并转交核实。', 300),
        evidence: [...(outcome.evidence ?? []), `main-checkout:${repoPath}`],
        escalation: {
          reason: safeText(error?.message ?? '主检出发生未授权变化', 300),
          targetFlow: 'formal-issue',
          recommendedTool: 'hive_takeover_issue',
        },
      }
    }

    if (isolated) {
      const diffCheck = await inspectIsolatedDelegateChanges(isolated.worktreePath, isolated.beforeHead, allowedPaths, isolated.branch)
      if (diffCheck.unreadable) {
        return {
          ...outcome,
          status: 'unknown',
          errorCode: 'DELEGATE_DIFF_UNREADABLE',
          reason: `无法完整核验隔离工作树差异：${diffCheck.error}`,
          evidence: [...(outcome.evidence ?? []), `worktree:${isolated.worktreePath}`, `branch:${isolated.branch}`],
        }
      }
      outcome.evidence = [
        ...(outcome.evidence ?? []),
        `worktree:${isolated.worktreePath}`,
        `branch:${diffCheck.branch ?? isolated.branch}`,
        ...(diffCheck.headCommit ? [`commit:${diffCheck.headCommit}`] : []),
        ...(diffCheck.committedFiles.length ? [`committed:${diffCheck.committedFiles.join(',')}`] : []),
        ...(diffCheck.untrackedFiles.length ? [`untracked:${diffCheck.untrackedFiles.join(',')}`] : []),
        ...(diffCheck.changedFiles.length ? [`files:${diffCheck.changedFiles.join(',')}`] : []),
      ]
      outcome.verification = {
        ...(outcome.verification ?? {}),
        worktreePath: isolated.worktreePath,
        branch: diffCheck.branch ?? isolated.branch,
        changedFiles: diffCheck.changedFiles,
        committedFiles: diffCheck.committedFiles,
        stagedFiles: diffCheck.stagedFiles,
        unstagedFiles: diffCheck.unstagedFiles,
        untrackedFiles: diffCheck.untrackedFiles,
        commit: diffCheck.headCommit,
      }
      if (diffCheck.branchChanged || diffCheck.historyRewritten) {
        outcome.status = 'escalated'
        outcome.errorCode = 'DELEGATE_BRANCH_MUTATED'
        outcome.reason = `隔离工作树分支或历史发生变化（期望分支 ${isolated.branch}，实际 ${diffCheck.branch ?? 'detached'}）；已保留现场并转交正式流程。`
        outcome.escalation = {
          reason: outcome.reason,
          targetFlow: 'formal-issue',
          recommendedTool: 'hive_takeover_issue',
        }
      } else if (diffCheck.outOfScope.length > 0) {
        outcome.status = 'escalated'
        outcome.errorCode = 'SCOPE_EXPANSION_DETECTED'
        outcome.reason = `隔离工作树改动超出允许范围：${diffCheck.outOfScope.join('、')}；已保留现场并转交正式流程。`
        outcome.escalation = {
          reason: outcome.reason,
          outOfScope: diffCheck.outOfScope,
          targetFlow: 'formal-issue',
          recommendedTool: 'hive_takeover_issue',
        }
      }
    }
    return outcome
  }

  async function runDelegateTask(task, repo, assertCurrent, signal) {
    const requiresWrite = task.operation === 'delegate-maintenance' && task.params?.requiresWrite === true
    if (requiresWrite) {
      const conflictIssue = hasFormalExecutionConflict(task.repoKey)
      if (conflictIssue) {
        return {
          status: 'blocked',
          errorCode: 'FORMAL_EXECUTION_CONFLICT',
          reason: `该仓库存在运行中的正式工单 ${conflictIssue}，禁止临时任务与正式执行者并行修改同一成果。`,
          evidence: [`formal-execution:${conflictIssue}`],
        }
      }
    }

    return runDefaultHostDelegate(task, repo, assertCurrent, signal)
  }

  async function executeSingleTask(taskId, jobEpoch) {
    if (disposed || jobEpoch !== epoch) return
    const task = ledger.tasks[taskId]
    if (!task || !['queued', 'waiting-lock'].includes(task.status) || inFlightTasks.has(taskId)) return
    const isDelegate = DELEGATE_OPS.has(task.operation)
    if (isDelegate && activeDelegate >= maxDelegateConcurrency) return
    if (!isDelegate && activeMaintenance >= maxMaintenanceConcurrency) return
    let ctxCheck
    try {
      ctxCheck = assertTaskRunnable(task, { checkLock: true })
    } catch (error) {
      const code = error?.code ?? 'PRECHECK_FAILED'
      const st = code === 'AUTHORIZATION_REVOKED' ? 'revoked' : (code === 'TASK_PAUSED' || code === 'SPACE_INACTIVE' ? 'paused' : 'blocked')
      markTask(taskId, { status: st, errorCode: code, reason: safeText(error?.message ?? error, 300), queueReason: null, finishedAt: st === 'paused' ? null : nowIso() })
      if (st !== 'paused') enqueueNotification(ledger.tasks[taskId])
      return
    }
    if (ctxCheck.locked) {
      markTask(taskId, { status: 'waiting-lock', queueReason: `同仓写入互斥占用（等待当前写操作完成）` })
    }
    inFlightTasks.add(taskId)
    if (isDelegate) activeDelegate += 1
    else activeMaintenance += 1
    const controller = new AbortController()
    activeControllers.set(taskId, controller)
    const assertCurrent = () => {
      if (jobEpoch !== epoch || disposed) throw new OwnerAsyncError('SERVICE_DISPOSED', 'Hive 已卸载或数据已清除。')
      controller.signal.throwIfAborted()
      return assertTaskRunnable(ledger.tasks[taskId], { checkLock: false })
    }
    try {
      // Reserve the repo while creating the native session and waiting for its turn.
      const runBody = async () => {
        assertCurrent()
        const currentTask = ledger.tasks[taskId]
        currentTask.status = 'running'
        currentTask.queueReason = null
        currentTask.startedAt = currentTask.startedAt ?? nowIso()
        currentTask.updatedAt = nowIso()
        currentTask.source = 'delegated-session'
        persist()
        return runDelegateTask(currentTask, ctxCheck.repo, assertCurrent, controller.signal)
      }
      const outcome = await runBody()
      if (jobEpoch !== epoch || disposed || ['revoked', 'escalated'].includes(task.status)) return
      const updated = markTask(taskId, {
        status: outcome.status,
        errorCode: outcome.errorCode ?? null,
        reason: outcome.reason ?? null,
        queueReason: null,
        verification: outcome.verification ?? null,
        evidence: outcome.evidence ?? [],
        escalation: outcome.escalation ?? null,
        finishedAt: nowIso(),
      })
      if (updated) enqueueNotification(updated)
    } catch (error) {
      if (jobEpoch !== epoch || disposed || ['revoked', 'escalated'].includes(task.status)) return
      const code = error?.code ?? 'TASK_FAILED'
      const st = code === 'AUTHORIZATION_REVOKED' ? 'revoked' : (code === 'TASK_PAUSED' || code === 'SPACE_INACTIVE' ? 'unknown' : 'blocked')
      const updated = markTask(taskId, {
        status: st,
        errorCode: code,
        reason: safeText(error?.message ?? error, 400),
        queueReason: null,
        finishedAt: st === 'paused' ? null : nowIso(),
      })
      if (updated && st !== 'paused') enqueueNotification(updated)
    } finally {
      if (actions.get(task.delegate?.sessionId)?.task === task) actions.delete(task.delegate.sessionId)
      activeControllers.delete(taskId)
      inFlightTasks.delete(taskId)
      if (isDelegate) activeDelegate = Math.max(0, activeDelegate - 1)
      else activeMaintenance = Math.max(0, activeMaintenance - 1)
      updateBatchAggregate(task.batchId)
      if (!disposed && jobEpoch === epoch) {
        pumpQueue()
        if (onRepositoryReady && isSetupWrite(task) && initReadiness(task) === 'ready') {
          try { onRepositoryReady(task.spaceId, task.repoKey) }
          catch (error) { ctx?.logger?.warn?.('Hive 初始化后调度复查失败：' + safeText(error?.message, 160)) }
        }
      }
    }
  }

  function updateBatchAggregate(batchId) {
    const batch = ledger.batches[batchId]
    if (!batch) return
    const tasks = Object.values(ledger.tasks).filter(t => t.batchId === batchId)
    batch.status = deriveBatchStatus(tasks)
    batch.updatedAt = nowIso()
    persist()
  }

  function pumpQueue() {
    if (disposed || reconciling || needsReconcile) return
    const jobEpoch = epoch
    const queued = Object.values(ledger.tasks)
      .filter(t => (t.status === 'queued' || t.status === 'waiting-lock') && !inFlightTasks.has(t.taskId))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.taskId.localeCompare(b.taskId))
    for (const task of queued) {
      if (disposed || epoch !== jobEpoch || reconciling || needsReconcile) return
      const isDelegate = DELEGATE_OPS.has(task.operation)
      if (isDelegate && activeDelegate >= maxDelegateConcurrency) continue
      if (!isDelegate && activeMaintenance >= maxMaintenanceConcurrency) continue
      if (!spaceCanAct(task.spaceId)) continue
      // Never blindly redispatch a delegate task that already recorded a deliveryId.
      if (task.delegate?.deliveryId) {
        task.status = 'unknown'
        task.recovered = true
        task.errorCode = 'RECOVERY_NEEDS_CHECK'
        task.queueReason = null
        task.reason = '任务已有委派投递记录（deliveryId），禁止自动重派；请先核对原会话。'
        task.finishedAt = nowIso()
        task.updatedAt = nowIso()
        enqueueNotification(task)
        updateBatchAggregate(task.batchId)
        continue
      }
      // Do not launch a second writer for the exact same repo while one is inFlight in our pool;
      // mark waiting-lock immediately so reads see the queue reason without blocking.
      const writesRepo = (task.operation === 'worktree-ignore' && task.params?.check !== true)
        || task.operation === 'account-pin'
        || (task.operation === 'delegate-maintenance' && task.params?.requiresWrite === true)
      if (writesRepo) {
        const lockKey = canonicalizePath(task.workspacePath)
        const sameRepo = other => other && other.taskId !== task.taskId
          && (canonicalizePath(other.workspacePath) === lockKey || other.repoKey === task.repoKey)
        const isWriter = other => (other.operation === 'worktree-ignore' && other.params?.check !== true)
          || other.operation === 'account-pin'
          || (other.operation === 'delegate-maintenance' && other.params?.requiresWrite === true)
        const busySameRepo = [...inFlightTasks].some(id => {
          const other = ledger.tasks[id]
          return sameRepo(other) && isWriter(other)
        })
        const unresolvedDelegateSameRepo = Object.values(ledger.tasks).some(other =>
          sameRepo(other)
          && isWriter(other)
          && Boolean(other.delegate?.deliveryId)
          && ['running', 'recovering', 'unknown', 'paused', 'queued', 'waiting-lock'].includes(other.status),
        )
        const pending = pendingRepoWrite(task.workspacePath)
        if (busySameRepo || unresolvedDelegateSameRepo || pending) {
          if (pending && waitingWrites.get(lockKey) !== pending) {
            waitingWrites.set(lockKey, pending)
            pending.then(() => {
              if (waitingWrites.get(lockKey) !== pending) return
              waitingWrites.delete(lockKey)
              if (!disposed && epoch === jobEpoch) pumpQueue()
            })
          }
          const nextReason = !busySameRepo && unresolvedDelegateSameRepo
            ? '同仓存在已启动但回执未确认的轻量写会话，已阻止自动启动'
            : '同仓写入互斥占用（等待当前写操作完成）'
          if (task.status !== 'waiting-lock' || task.queueReason !== nextReason) {
            task.status = 'waiting-lock'
            task.queueReason = nextReason
            task.updatedAt = nowIso()
            persist()
          }
          continue
        }
      }
      executeSingleTask(task.taskId, jobEpoch).catch(error => ctx?.logger?.warn?.('Hive 会话任务未能保存结果：' + safeText(error.message)))
    }
  }

  function buildBatchReceipt(batch, { duplicate = false } = {}) {
    const tasks = Object.values(ledger.tasks)
      .filter(t => t.batchId === batch.batchId)
      .sort((a, b) => attention(a) - attention(b) || String(a.repoKey).localeCompare(String(b.repoKey)))
    const counts = summarizeCounts(tasks)
    const status = deriveBatchStatus(tasks)
    const auth = batch.authorizationId ? ledger.authorizations[batch.authorizationId] : null
    return {
      accepted: true,
      duplicate,
      batchId: batch.batchId,
      requestId: batch.requestId,
      spaceId: batch.spaceId,
      action: 'submit',
      operation: batch.operation,
      status,
      backgroundStarted: tasks.some(t => ['queued', 'waiting-lock', 'running'].includes(t.status)),
      formalSlotUsed: false,
      frozenTargets: [...batch.frozenTargets],
      counts,
      items: tasks.map(t => sanitizeTaskView(t, auth)),
      summary: `${duplicate ? '重复请求已返回原进度' : '已受理，按仓排队创建 DSH 执行会话'}：${batch.operation}（共 ${counts.total} 仓，排队 ${counts.queued}，等锁 ${counts.waitingLock}，运行 ${counts.running}，阻塞 ${counts.blocked}，已完成 ${counts.succeeded + counts.alreadySatisfied}）。${readinessSummary(counts)}受理回执返回后请结束当前回合，勿循环等待。`,
    }
  }

  async function handleControlAction({ action, spaceId, requestId, batchId, taskId, reason, agent, uiAuthorized }) {
    const space = store.getSpace(spaceId)
    if (!space) throw new OwnerAsyncError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    const sessionId = uiAuthorized ? 'ui:user' : callerSessionIdOf(agent)
    const caller = uiAuthorized ? { role: 'user', sessionId, allowedRepoKeys: null } : resolveCallerAccess({ space, sessionId, workspaceRegistry: ctx?.workspaceRegistry ?? (typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null), managerHandoverStore })
    const targets = Object.values(ledger.tasks).filter(t => {
      if (t.spaceId !== spaceId) return false
      if (caller.allowedRepoKeys && !caller.allowedRepoKeys.includes(t.repoKey)) return false
      if (taskId) return t.taskId === taskId
      if (batchId) return t.batchId === batchId
      if (requestId) return t.requestId === requestId
      return false
    })
    if (targets.length === 0) throw new OwnerAsyncError('OWNER_TASK_NOT_FOUND', '未找到匹配的可操作交办任务。')
    if (action === 'pause' && targets.some(t => t.status === 'running' || t.status === 'recovering' || inFlightTasks.has(t.taskId))) {
      throw new OwnerAsyncError('OWNER_TASK_ALREADY_RUNNING', '仅能暂停尚未开始的任务。已执行的任务请核对原会话进度。')
    }
    if (action === 'resume' && targets.some(t => t.status === 'paused' && (t.delegate?.deliveryId || t.startedAt))) {
      throw new OwnerAsyncError('OWNER_TASK_RECONCILE_REQUIRED', '任务已开始，先核对原执行结果，不重复派发。')
    }
    const cleanReason = safeText(reason ?? '', 300) || null
    for (const task of targets) {
      if (action === 'pause') {
        if (!TERMINAL_STATUSES.has(task.status)) {
          task.status = 'paused'
          task.queueReason = cleanReason ?? '已暂停'
          task.updatedAt = nowIso()
        }
      } else if (action === 'resume') {
        if (task.status === 'paused') {
          const auth = task.authorizationId ? ledger.authorizations[task.authorizationId] : null
          if (auth && auth.status !== 'active') throw new OwnerAsyncError('AUTHORIZATION_REVOKED', '已撤销授权的任务不能恢复。')
          task.status = 'queued'
          task.queueReason = null
          task.updatedAt = nowIso()
        }
      } else if (action === 'revoke') {
        // A batch shares evidence of consent. Revocation is scoped to the selected task.
        if (TERMINAL_STATUSES.has(task.status)) continue
        activeControllers.get(task.taskId)?.abort()
        task.status = 'revoked'
        task.errorCode = 'AUTHORIZATION_REVOKED'
        task.reason = cleanReason ?? '授权已撤销，停止后续写入（已发生的副作用如实保留）。'
        task.queueReason = null
        task.finishedAt = nowIso()
        task.updatedAt = nowIso()
        enqueueNotification(task)
      } else if (action === 'retry-notification') {
        if (['delivery-failed', 'delivery-unknown'].includes(task.delivery?.status)) {
          task.delivery.status = 'pending'
          task.delivery.lastError = null
          task.updatedAt = nowIso()
        }
      } else if (action === 'escalate') {
        if (!['succeeded', 'already-satisfied', 'revoked'].includes(task.status)) {
          task.status = 'escalated'
          task.reason = cleanReason ?? '已转交正式工单流程'
          task.escalation = { reason: cleanReason ?? '需要正式工单或扩大范围', targetFlow: 'formal-issue', recommendedTool: 'hive_takeover_issue', escalatedAt: nowIso() }
          task.finishedAt = nowIso()
          task.updatedAt = nowIso()
        }
      }
      updateBatchAggregate(task.batchId)
    }
    persist()
    if (action === 'resume') pumpQueue()
    if (action === 'retry-notification') {
      await flushNotifications()
    }
    const affectedBatches = [...new Set(targets.map(t => t.batchId))]
    return {
      accepted: true,
      duplicate: false,
      batchId: affectedBatches[0] ?? null,
      requestId: targets[0]?.requestId ?? null,
      spaceId,
      action,
      operation: targets[0]?.operation ?? null,
      status: action === 'revoke' ? 'cancelled' : deriveBatchStatus(targets),
      backgroundStarted: action === 'resume',
      formalSlotUsed: false,
      frozenTargets: targets.map(t => t.repoKey),
      items: targets.map(t => sanitizeTaskView(t, t.authorizationId ? ledger.authorizations[t.authorizationId] : null)),
      summary: `已执行 ${action}（${targets.length} 项）${action === 'retry-notification' ? '，仅补发回执，未重做写入。' : ''}`,
    }
  }

  async function submit(input = {}, { agent = null, uiAuthorized = false } = {}) {
    assertSafeObject(input, 'input')
    const spaceId = nonEmpty(input.spaceId) ? input.spaceId.trim() : ''
    if (!spaceId) throw new OwnerAsyncError('SPACE_REQUIRED', '必须指定 spaceId。')
    const action = nonEmpty(input.action) ? input.action.trim() : 'submit'
    if (!OWNER_TASK_ACTIONS.includes(action)) {
      throw new OwnerAsyncError('OWNER_TASK_INVALID_ACTION', `不支持的动作：${action}`)
    }
    if (action !== 'submit') {
      return handleControlAction({ action, spaceId, requestId: input.requestId, batchId: input.batchId, taskId: input.taskId, reason: input.reason, agent, uiAuthorized })
    }
    const operation = nonEmpty(input.operation) ? input.operation.trim() : ''
    if (!OWNER_TASK_OPERATIONS.includes(operation)) {
      throw new OwnerAsyncError('OWNER_TASK_INVALID_OPERATION', `不支持的操作：${operation}`)
    }
    if (input.repository !== undefined && input.repositories !== undefined) {
      throw new OwnerAsyncError('OWNER_TASK_INVALID_TARGETS', 'repository 与 repositories 互斥，请仅传其一。')
    }
    const space = store.getSpace(spaceId)
    if (!space) throw new OwnerAsyncError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    const sessionId = uiAuthorized ? 'ui:user' : callerSessionIdOf(agent)
    const workspaceRegistry = ctx?.workspaceRegistry ?? (typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null)
    const caller = uiAuthorized ? { role: 'user', sessionId, allowedRepoKeys: null } : resolveCallerAccess({ space, sessionId, workspaceRegistry, managerHandoverStore })
    const params = input.params && typeof input.params === 'object' && !Array.isArray(input.params) ? structuredClone(input.params) : {}
    assertSafeObject(params, 'params')

    const requiresWrite = (operation === 'worktree-ignore' && params.check !== true)
      || operation === 'account-pin'
      || (operation === 'delegate-maintenance' && params.requiresWrite === true)

    if (requiresWrite && !spaceCanAct(spaceId)) {
      throw new OwnerAsyncError('SPACE_INACTIVE', '空间当前非活跃或 Hive 已暂停，拒绝受理写操作。')
    }

    function defaultReposFor(targetSpace, access) {
      if (targetSpace.multiRepoMode) {
        return access.role === 'owner' && access.repo ? [access.repo] : (targetSpace.businessRepos ?? [])
      }
      return targetSpace.repo ? [targetSpace.repo] : []
    }
    const selectors = Array.isArray(input.repositories)
      ? input.repositories
      : (nonEmpty(input.repository) ? [input.repository] : null)
    let resolvedRepos = []
    if (selectors === null) {
      resolvedRepos = defaultReposFor(space, caller)
    } else {
      if (selectors.length === 0) throw new OwnerAsyncError('OWNER_TASK_INVALID_TARGETS', 'repositories 不能为空。')
      const seenKeys = new Set()
      for (const selector of selectors) {
        let repo
        try { repo = resolveRepository(space, String(selector).trim()) } catch {
          throw new OwnerAsyncError('REPO_NOT_BOUND', `目标仓库未绑定到当前空间：${selector}`)
        }
        const key = repositoryKey(repo)
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          resolvedRepos.push(repo)
        }
      }
    }
    if (resolvedRepos.length === 0) throw new OwnerAsyncError('REPO_NOT_BOUND', '当前空间没有可操作的已绑定业务仓库。')
    for (const repo of resolvedRepos) {
      const key = repositoryKey(repo)
      if (requiresWrite && space.multiRepoMode && !isBusinessRepo(space, repo)) {
        throw new OwnerAsyncError('COORDINATION_REPO_NOT_BUSINESS', `协调仓 ${displayRepository(repo)} 不承担业务写入操作。`)
      }
      if (caller.allowedRepoKeys && !caller.allowedRepoKeys.includes(key)) {
        throw new OwnerAsyncError('OWNER_CROSS_REPO_FORBIDDEN', `负责人无权操作其他仓库：${displayRepository(repo)}`)
      }
    }

    const frozenTargets = resolvedRepos.map(repositoryKey).sort()
    const isSafeAllowedPath = value => {
      if (!nonEmpty(value)) return false
      const raw = value.trim()
      if (!raw || raw !== value) return false
      if (/[\x00-\x1f\x7f]/.test(raw)) return false
      if (raw.includes('\\')) return false
      if (/^[a-zA-Z]:/.test(raw)) return false
      if (path.isAbsolute(raw) || path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw)) return false
      const normalized = raw.replace(/\/+$/, '')
      if (!normalized) return false
      return normalized.split('/').every(part => {
        if (!part) return false
        const canonical = part.trim().replace(/\.+$/, '').toLowerCase()
        return canonical !== '' && canonical !== '.' && canonical !== '..' && canonical !== '.git' && canonical !== '.worktree'
      })
    }
    if (operation === 'delegate-maintenance' && requiresWrite && (!Array.isArray(params.allowedPaths) || !params.allowedPaths.length || params.allowedPaths.some(p => !isSafeAllowedPath(p)))) {
      throw new OwnerAsyncError('OWNER_TASK_INVALID_PARAMS', '写入维护需要明确工作树内的相对路径范围。')
    }
    const hasExplicitRequestId = nonEmpty(input.requestId)
    let requestId = hasExplicitRequestId ? input.requestId.trim() : `otr-${randomUUID().slice(0, 12)}`
    if (!hasExplicitRequestId && operation === 'worktree-ignore' && params.check === false) delete params.check
    const payloadDigest = sha256(stableStringify({ spaceId, operation, frozenTargets, params, ticket: input.ticket ?? null }))

    function initRequestId({ sessionId, seq, at }) {
      return `otr-init-${sha256(stableStringify({ spaceId, operation, sessionId, seq, at, frozenTargets, requiresWrite })).slice(0, 24)}`
    }

    function existingReceipt() {
      const previous = Object.values(ledger.batches).find(b => b.spaceId === spaceId && b.requestId === requestId)
      if (!previous) return null
      if (previous.callerRole !== caller.role || previous.payloadDigest !== payloadDigest) {
        throw new OwnerAsyncError('OWNER_TASK_CONFLICT', `requestId ${requestId} 已被不同目标或内容使用，拒绝覆盖。`)
      }
      return buildBatchReceipt(previous, { duplicate: true })
    }
    const duplicate = existingReceipt()
    if (duplicate) return duplicate
    const submissionEpoch = epoch
    function accessAfterTurn() {
      if (disposed || submissionEpoch !== epoch) throw new OwnerAsyncError('SERVICE_DISPOSED', '服务已退出或清空。')
      const current = store.getSpace(spaceId)
      if (!current || (requiresWrite && !spaceCanAct(spaceId))) throw new OwnerAsyncError('SPACE_INACTIVE', '空间已暂停或移除。')
      const access = resolveCallerAccess({ space: current, sessionId, workspaceRegistry, managerHandoverStore })
      if (access.role !== caller.role || access.allowedRepoKeys?.some(key => !frozenTargets.includes(key))) throw new OwnerAsyncError('OWNER_TASK_UNAUTHORIZED', '会话归属已改变。')
      return { current, currentAccess: access }
    }

    // Validate authorization envelope & verify real native user turn for writes.
    let authRecord = null
    const perRepoAuth = new Map()
    if (requiresWrite) {
      if (uiAuthorized) {
        authRecord = {
          id: `auth-${randomUUID().slice(0, 12)}`,
          source: 'ui-user-action',
          sessionId: 'ui:user',
          seq: null,
          at: nowIso(),
          status: 'active',
          targetRepoKeys: frozenTargets,
          operation,
        }
        for (const repo of resolvedRepos) perRepoAuth.set(repositoryKey(repo), { ok: true })
      } else {
        validateAuthorizationEnvelope(input.authorization, true)
        const userTurn = await readNativeUserTurn(agent, ctx)
        const { current, currentAccess } = accessAfterTurn()
        const bare = userTurn.text === '/hive-init'
        if (bare) {
          if (operation !== 'worktree-ignore') throw new OwnerAsyncError('AUTHORIZATION_INTENT_MISMATCH', '初始化不授权修改账号或其他维护操作。')
          const targets = defaultReposFor(current, currentAccess).map(repositoryKey).sort()
          if (targets.length !== frozenTargets.length || targets.some((key, i) => key !== frozenTargets[i])) {
            throw new OwnerAsyncError('AUTHORIZATION_TARGET_MISMATCH', '无参数初始化按当前角色范围执行，请核对仓库绑定。')
          }
        }
        const spaceRepos = allSpaceRepos(current)
        for (const repo of resolvedRepos) {
          const key = repositoryKey(repo)
          if (bare) { perRepoAuth.set(key, { ok: true }); continue }
          const intent = checkWriteIntent(operation, userTurn.text, params, key, current.name, repo, spaceRepos)
          perRepoAuth.set(key, intent.ok ? isRepoAuthorizedInText(userTurn.text, repo, spaceRepos) : intent)
        }
        if (![...perRepoAuth.values()].some(result => result.ok)) {
          const error = perRepoAuth.values().next().value
          throw new OwnerAsyncError(error.code, error.reason)
        }
        if (!hasExplicitRequestId && /^\/hive-init(?:\s|$)/u.test(userTurn.text)) {
          requestId = initRequestId(userTurn)
        }
        const raced = existingReceipt()
        if (raced) return raced
        authRecord = {
          id: `auth-${randomUUID().slice(0, 12)}`,
          source: 'user-turn',
          sessionId: userTurn.sessionId,
          seq: userTurn.seq,
          at: userTurn.at,
          textDigest: sha256(userTurn.text),
          status: 'active',
          targetRepoKeys: frozenTargets.filter(k => perRepoAuth.get(k)?.ok),
          operation,
        }
      }
    } else {
      if (input.authorization !== undefined) validateAuthorizationEnvelope(input.authorization, false)
      if (!uiAuthorized && !hasExplicitRequestId && (operation === 'check-status' || operation === 'worktree-ignore')) {
        const turn = await readNativeUserTurn(agent, ctx).catch(() => null)
        accessAfterTurn()
        if (turn && /^\/hive-init(?:\s|$)/u.test(turn.text)) {
          requestId = initRequestId(turn)
          const raced = existingReceipt()
          if (raced) return raced
        }
      }
      for (const repo of resolvedRepos) perRepoAuth.set(repositoryKey(repo), { ok: true })
    }

    const batchId = `otb-${randomUUID().slice(0, 12)}`
    const createdAt = nowIso()
    if (authRecord) ledger.authorizations[authRecord.id] = authRecord
    const batch = {
      batchId,
      requestId,
      spaceId,
      operation,
      callerSessionId: sessionId,
      callerRole: caller.role,
      authorizationId: authRecord?.id ?? null,
      payloadDigest,
      frozenTargets,
      crossRepo: resolvedRepos.length > 1,
      status: 'queued',
      createdAt,
      updatedAt: createdAt,
    }
    ledger.batches[batchId] = batch

    for (const repo of resolvedRepos) {
      const repoKey = repositoryKey(repo)
      const authCheck = perRepoAuth.get(repoKey)
      const taskId = `ot-${randomUUID().slice(0, 12)}`
      const recipient = resolveCurrentRecipient({ space, repoKey, preferRole: caller.role === 'owner' ? 'owner' : 'manager', fallbackSessionId: sessionId })
      const lockBusy = requiresWrite && (
        repoWriteLockStatus(repo.workspacePath).locked
        || Object.values(ledger.tasks).some(t =>
          t.repoKey === repoKey
          && ['running', 'waiting-lock'].includes(t.status)
          && ((t.operation === 'worktree-ignore' && t.params?.check !== true) || t.operation === 'account-pin' || (t.operation === 'delegate-maintenance' && t.params?.requiresWrite === true)),
        )
      )
      const status = !authCheck.ok ? 'blocked' : (lockBusy ? 'waiting-lock' : 'queued')
      ledger.tasks[taskId] = {
        taskId,
        batchId,
        requestId,
        spaceId,
        repoKey,
        workspaceId: repo.workspaceId,
        workspacePath: canonicalizePath(repo.workspacePath),
        displayName: displayRepository(repo),
        operation,
        source: 'delegated-session',
        submittedRole: caller.role,
        callerSessionId: sessionId,
        crossRepo: resolvedRepos.length > 1,
        authorizationId: authRecord?.id ?? null,
        params: structuredClone(params),
        ticket: nonEmpty(input.ticket) ? input.ticket.trim() : null,
        status,
        queueReason: lockBusy && authCheck.ok ? '同仓写入互斥占用（已受理排队，不阻塞查询和其他仓库）' : null,
        errorCode: !authCheck.ok ? authCheck.code : null,
        reason: !authCheck.ok ? authCheck.reason : null,
        beforeHead: null,
        createdAt,
        startedAt: null,
        finishedAt: !authCheck.ok ? createdAt : null,
        updatedAt: createdAt,
        recovered: false,
        suspectStall: false,
        resultDestination: recipient,
        verification: null,
        evidence: [],
        delegate: null,
        escalation: null,
        delivery: !authCheck.ok ? { status: 'pending', toSessionId: recipient.sessionId, ownerId: recipient.ownerId ?? null, role: recipient.role, attempts: 0, lastError: null, deliveredAt: null } : null,
      }
    }
    updateBatchAggregate(batchId)
    persist()
    for (const task of Object.values(ledger.tasks)) {
      if (task.batchId === batchId && task.delivery?.toSessionId) scheduleFlush(task.delivery.toSessionId)
    }
    // Schedule background work WITHOUT awaiting it so manager/owner turns finish immediately.
    setImmediate(pumpQueue)
    return buildBatchReceipt(batch, { duplicate: false })
  }

  function status(filter = {}, { agent = null, uiAuthorized = false } = {}) {
    const spaceId = nonEmpty(filter.spaceId) ? filter.spaceId.trim() : null
    const allowedBySpace = new Map()
    if (!uiAuthorized) {
      const sessionId = callerSessionIdOf(agent)
      const workspaceRegistry = ctx?.workspaceRegistry ?? (typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null)
      const spaces = spaceId ? [store.getSpace(spaceId)].filter(Boolean) : store.listSpaces({ includeArchived: true })
      if (spaceId && spaces.length === 0) throw new OwnerAsyncError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      for (const s of spaces) {
        try {
          const access = resolveCallerAccess({ space: s, sessionId, workspaceRegistry, managerHandoverStore })
          allowedBySpace.set(s.id, access.allowedRepoKeys)
        } catch { /* skip unauthorized space */ }
      }
      if (!allowedBySpace.size) {
        throw new OwnerAsyncError('OWNER_TASK_UNAUTHORIZED', '当前会话无权查询该空间的异步交办记录。')
      }
    }

    let repoKeyFilter = null
    if (nonEmpty(filter.repository) && spaceId) {
      const space = store.getSpace(spaceId)
      if (space) {
        try { repoKeyFilter = repositoryKey(resolveRepository(space, filter.repository.trim())) } catch { repoKeyFilter = filter.repository.trim().toLowerCase() }
      }
    }
    const statusFilter = nonEmpty(filter.status) ? filter.status.trim() : 'all'
    const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? Math.min(filter.limit, 200) : 50

    const allTasks = Object.values(ledger.tasks)
      .filter(t => {
        if (spaceId && t.spaceId !== spaceId) return false
        if (!uiAuthorized && !allowedBySpace.has(t.spaceId)) return false
        const allowed = allowedBySpace.get(t.spaceId)
        if (allowed && !allowed.includes(t.repoKey)) return false
        if (filter.batchId && t.batchId !== filter.batchId) return false
        if (filter.requestId && t.requestId !== filter.requestId) return false
        if (filter.taskId && t.taskId !== filter.taskId) return false
        if (repoKeyFilter && t.repoKey !== repoKeyFilter && !t.repoKey.toLowerCase().includes(repoKeyFilter)) return false
        if (statusFilter === 'active') return !TERMINAL_STATUSES.has(t.status)
        if (statusFilter !== 'all' && t.status !== statusFilter) return false
        return true
      })
      .sort((a, b) => attention(a) - attention(b) || String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.taskId.localeCompare(b.taskId))

    const counts = summarizeCounts(allTasks)
    const visible = allTasks.slice(0, limit)
    const batchIds = [...new Set(visible.map(t => t.batchId))]
    const batches = batchIds.map(id => ledger.batches[id]).filter(Boolean).map(b => ({
      batchId: b.batchId,
      requestId: b.requestId,
      spaceId: b.spaceId,
      operation: b.operation,
      status: allowedBySpace.get(b.spaceId) ? deriveBatchStatus(allTasks.filter(t => t.batchId === b.batchId)) : b.status,
      frozenTargets: b.frozenTargets.filter(key => allowedBySpace.get(b.spaceId)?.includes(key) ?? true),
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    }))
    const items = visible.map(t => sanitizeTaskView(t, t.authorizationId ? ledger.authorizations[t.authorizationId] : null))
    return {
      checkedAt: nowIso(),
      zeroWrite: true,
      batches,
      items,
      counts,
      summary: `共 ${counts.total} 项任务（排队 ${counts.queued}，等锁 ${counts.waitingLock}，运行 ${counts.running}，成功 ${counts.succeeded}，已满足 ${counts.alreadySatisfied}，阻塞 ${counts.blocked}，失败 ${counts.failed}，待核实 ${counts.unknown}，暂停 ${counts.paused}，撤销 ${counts.revoked}，升级 ${counts.escalated}）。${readinessSummary(counts)}${items.length < counts.total ? ` 明细 ${items.length}/${counts.total}，异常优先。` : ''}`,
    }
  }

  async function reconcileOnRestart({ notify = true, pump = true } = {}) {
    if (disposed) return { recovered: false }
    if (reconcilePromise && reconcilePromiseEpoch === epoch) {
      const waiterEpoch = epoch
      await reconcilePromise
      if (disposed || waiterEpoch !== epoch || reconcilePromiseEpoch !== null) return { recovered: false, awaited: true }
      if (pump && !needsReconcile && !reconciling) pumpQueue()
      return { recovered: false, awaited: true }
    }
    const runEpoch = epoch
    const stale = () => disposed || runEpoch !== epoch
    const queueRecoveredNotification = task => {
      if (stale()) return
      if (notify && spaceCanAct(task.spaceId)) {
        enqueueNotification(task)
        return
      }
      const recipient = resolveRecipientForTask(task)
      task.resultDestination = recipient
      task.delivery = {
        status: 'pending',
        toSessionId: recipient.sessionId,
        ownerId: recipient.ownerId ?? null,
        role: recipient.role,
        attempts: task.delivery?.attempts ?? 0,
        lastError: null,
        deliveredAt: null,
        envelopeId: task.delivery?.envelopeId ?? null,
      }
    }
    reconciling = true
    reconcilePromiseEpoch = runEpoch
    const currentPromise = (async () => {
      let changed = false
      const taskIds = Object.keys(ledger.tasks)
      for (const taskId of taskIds) {
        if (stale()) return { recovered: false }
        const task = ledger.tasks[taskId]
        if (!task || inFlightTasks.has(taskId)) continue
        if (task.delivery?.status === 'sending') {
          task.delivery.status = 'delivery-unknown'
          task.delivery.lastError = '宿主重启前投递回执未知，仅需核对或补发通知，禁止重做写入。'
          changed = true
        }
        const hasDelegateDelivery = Boolean(task.delegate?.deliveryId)
        const pendingDelegateReceipt = hasDelegateDelivery && ['paused', 'queued', 'waiting-lock'].includes(task.status)
        if (task.status !== 'running' && task.status !== 'recovering' && !pendingDelegateReceipt) continue
        changed = true
        task.status = 'recovering'
        task.updatedAt = nowIso()
        // Never infer success from repository state or run Git for interrupted legacy jobs.
        let outcome = { status: 'unknown', errorCode: 'RECOVERY_NEEDS_CHECK', reason: '缺少原始会话或投递记录，不自动重派。' }
        if (hasDelegateDelivery && task.delegate.sessionId) {
          const controller = ctx?.get?.('sessionController') ?? ctx?.sessionController
          const turn = await readDelegateResultFromSession(controller, task.delegate.sessionId, task.delegate.deliveryId)
          if (stale()) return { recovered: false }
          outcome = DELEGATE_OPS.has(task.operation) ? turn : maintenanceOutcome(task, turn)
        }
        Object.assign(task, outcome, { recovered: true, finishedAt: nowIso() })
        queueRecoveredNotification(task)
      }
      if (stale()) return { recovered: false }
      if (changed) {
        for (const batch of Object.values(ledger.batches)) {
          batch.status = deriveBatchStatus(Object.values(ledger.tasks).filter(t => t.batchId === batch.batchId))
        }
        persist()
      }
      needsReconcile = false
      return { recovered: changed }
    })()
    reconcilePromise = currentPromise
    let result
    try {
      result = await currentPromise
    } finally {
      if (reconcilePromise === currentPromise) {
        reconciling = false
        reconcilePromise = null
        reconcilePromiseEpoch = null
      }
    }
    if (pump && !stale() && !needsReconcile && !reconciling) pumpQueue()
    return result
  }

  function inspectStalledTasks(atMs = now()) {
    const stalled = []
    let changed = false
    for (const task of Object.values(ledger.tasks)) {
      if (task.status !== 'running' || !task.startedAt) continue
      const elapsed = atMs - Date.parse(task.startedAt)
      if (Number.isFinite(elapsed) && elapsed >= stallThresholdMs) {
        if (!task.suspectStall) { task.suspectStall = true; changed = true }
        stalled.push({ taskId: task.taskId, repoKey: task.repoKey, operation: task.operation, elapsedMs: elapsed, hint: '超时仅提示核实与转交，禁止直接重复执行。' })
      }
    }
    if (changed) persist()
    return stalled
  }

  function listExceptions(visibleSpaceIds = null) {
    const spaces = store.listSpaces({ includeArchived: true })
    const tasks = Object.values(ledger.tasks).filter(t => !visibleSpaceIds || visibleSpaceIds.has(t.spaceId))
    return projectOwnerTaskExceptions(tasks, spaces)
  }

  function clearAll() {
    epoch += 1
    reconciling = false
    reconcilePromise = null
    reconcilePromiseEpoch = null
    needsReconcile = false
    for (const controller of activeControllers.values()) controller.abort()
    activeControllers.clear()
    actions.clear()
    for (const timer of notifyTimers.values()) clearTimeout(timer)
    notifyTimers.clear()
    waitingWrites.clear()
    inFlightTasks.clear()
    ledger = emptyLedger()
    persist()
  }

  function dispose() {
    ctx?.off?.('session/event', onOwnerIdle)
    disposed = true
    epoch += 1
    reconciling = false
    reconcilePromise = null
    reconcilePromiseEpoch = null
    for (const controller of activeControllers.values()) controller.abort()
    activeControllers.clear()
    actions.clear()
    for (const timer of notifyTimers.values()) clearTimeout(timer)
    notifyTimers.clear()
    waitingWrites.clear()
  }

  return {
    submit,
    canRetryFetch,
    executeMaintenance,
    status,
    listExceptions,
    reconcileOnRestart,
    flushNotifications,
    inspectStalledTasks,
    pumpQueue,
    clearAll,
    dispose,
  }
}
