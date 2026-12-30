// Capability preflight for Ghost Hive owner consultations.
// Rejects explicit modification/write requests targeting read-only owners before
// creating sessions, writing consult ledgers, or waking owners, while preserving
// ordinary read-only consultations and structured protocol envelopes.

export const OWNER_WRITE_CONFIG_ENTRY = Object.freeze({
  formalTakeoverTool: 'hive_takeover_issue',
  permissionSetting: 'permissionPresets',
  ownerProfileTool: 'hive_update_owner',
  ownerProfileChangesPermission: false,
  readOnlyAlternative: '只读咨询',
})

export const OWNER_READ_ONLY_CONFIG_HINT = [
  'GitHub 账号请在项目空间核对并逐仓固定，或使用 /hive-configure-gh-account。',
  '已获当前用户授权的标准维护（初始化 /.worktree/、固定账号、状态检查）或轻量异步交办请使用 hive_owner_task_submit（经 hive_tools handoff 组加载），查询用 hive_owner_task_status。已去除 host-maintenance，每个通过校验的仓库任务均由独立可见 DSH 会话（source=delegated-session）执行；标准维护在绑定工作区运行，由绑定会话调用 hive_owner_task_execute({taskId}) 执行冻结操作，不能自定目标参数，无会话绝不回退。',
  `正式开发使用 ${OWNER_WRITE_CONFIG_ENTRY.formalTakeoverTool}。${OWNER_WRITE_CONFIG_ENTRY.ownerProfileTool} 只修改负责人资料，不改变权限预设（${OWNER_WRITE_CONFIG_ENTRY.permissionSetting}）。`,
  '若仅需方案、风险或审查意见，可直接发起只读咨询。',
].join('\n')

const READ_ONLY_PROTOCOL_PREFIXES = [
  '[HIVE-PLAN-HANDOFF]',
  '[HIVE-REPO-NOTE-REQUEST]',
  '[HIVE-REPO-NOTE-CHECK]',
]

const NEGATION_PREFIX_RE = /(?:不要|不得|请勿|切勿|勿|禁止|不能|不可|不会|不再|无需|无须|不需要|不用|不直接|不|没|避免|别|do\s+not|don't|never|without|not\s+to)(?:\s*(?:直接|立即|马上|擅自|自行|顺便|帮我|替我))?\s*$/i
const QUESTION_OR_HYPOTHETICAL_RE = /(?:是否|能否|可否|可以吗|吗\s*$|如何|怎么|怎样|为什么|为何|哪里|哪些|什么|如果|假如|假设|若\s*(?:把|将|直接|需要|要)|how\s+(?:to|should|can|would)|should\s+we|could\s+we|can\s+we|would\s+you|what\s+(?:changes|edits|files)|which\s+files|if\s+we)/i
const PLANNING_NOUN_AFTER_ZH_RE = /^\s*(?:方案|建议|意见|思路|计划|风险|影响|范围|策略|点|清单|差异|原因|背景|成本|收益|评估|分析|核对|核实|检查|审查|对比)/
const PLANNING_NOUN_AFTER_EN_RE = /^\s*(?:plan|proposal|suggestion|impact|risk|scope|strategy|diff|summary|review|options?|checklist)\b/i
const READ_ONLY_PREFIX_RE = /(?:请|麻烦)?(?:只读)?(?:分析|评估|核对|核实|检查|审查|排查|解释|说明|确认一下|总结|列出|对比).{0,8}(?:是否|能否|如何|怎么|哪些|什么|方案|建议|意见|影响|风险|范围)/

// Explicit imperative write/edit requests in Chinese.
const ZH_EXPLICIT_WRITE_RE = /(?:修改|改动|更改|更新|改写|重写|替换|编辑|写入|写回|新建|创建|删除|移除|打补丁|应用补丁|修复并提交|提交|推送|合入|合并)\s*(?:(?:一下|废弃|过期|无用|冗余|多余|临时|现有|相关|对应|上述|以上|下面|下方|下列|目标|旧|新|该|此|本|所有|全部|这些|这个|这\s*\d+\s*个|当前)\s*的?\s*){0,3}(?:本仓|该仓|主检出|仓库|代码|源码|文件|配置|环境变量|脚本|文档|readme|package\.json|接口|实现|分支|pr|pull\s*request|commit|依赖|测试|字段|函数|模块|目录|内容|改动|修改|补丁|`[^`]+`|[\w./-]+\.(?:[jt]sx?|mjs|cjs|json|ya?ml|md|py|go|rs|toml|sh))/i
const ZH_SHORT_EDIT_RE = /(?:请|麻烦|帮忙|立即|直接|现在|帮我|请你|务必|需要你)\s*(?:直接)?改(?:一下|动)?\s*(?:本仓|该仓|这个|这些|代码|源码|文件|配置|文档|readme|主检出|分支|仓库|接口|实现|脚本|模块|测试)/i
const ZH_BA_JIANG_EDIT_RE = /(?:把|将)[^，,。；;]{1,48}(?:改成|改为|替换为|重写为|写入|写回|提交到|推送到|合并到|合入到)/
const ZH_COMMIT_PUSH_RE = /(?:改完|修改后|修复后|调整后)?\s*(?:直接)?(?:提交|推送)(?:到|代码|改动|修改|补丁|pr|分支)|(?:发|开|创建|提交)\s*(?:一个\s*)?(?:pr|pull\s*request)/i

// Explicit imperative write/edit requests in English.
const EN_EXPLICIT_WRITE_RE = /\b(?:modify|edit|rewrite|update|patch|delete|remove|create|write\s+to|commit|push|merge)\s+(?:the\s+|this\s+|these\s+|all\s+)?(?:files?|code|source|repo|repository|config|configuration|readme|docs?|branch|pr|pull\s+request|tests?|implementation|scripts?|modules?|dependencies|package\.json|`[^`]+`|[\w./-]+\.(?:[jt]sx?|mjs|cjs|json|ya?ml|md|py|go|rs|toml|sh))\b/i
const EN_APPLY_CHANGE_RE = /\b(?:apply\s+(?:the\s+|this\s+)?(?:patch|fix|change|edit)|make\s+(?:the\s+|this\s+|these\s+)?(?:code\s+|file\s+|config\s+)?(?:changes|edits)|open\s+a\s+(?:pr|pull\s+request)|commit\s+and\s+push)\b/i

function normalizeClause(raw) {
  return String(raw ?? '').trim()
}

function isReadOnlyProtocolEnvelope(question) {
  const trimmed = String(question ?? '').trim()
  return READ_ONLY_PROTOCOL_PREFIXES.some(prefix => trimmed.startsWith(prefix))
}

function matchWriteVerbInClause(clause, endedWithQuestion) {
  if (!clause || endedWithQuestion) return null
  if (QUESTION_OR_HYPOTHETICAL_RE.test(clause)) return null
  if (READ_ONLY_PREFIX_RE.test(clause)) return null

  const candidates = [
    /(?:固定|配置|设置|切换|修改).{0,12}(?:GitHub|Git|gh|账号|账户|提交身份)|(?:GitHub|Git|账号|账户|提交身份).{0,8}(?:固定为|设置为|切换到)/i,
    /(?:初始化.{0,48}(?:工作树|忽略|\.worktree|\.gitignore)|(?:工作树|忽略规则|\/\.worktree\/?|\.gitignore).{0,32}(?:初始化|添加|补上|补充|提交|写入))/i,
    ZH_EXPLICIT_WRITE_RE,
    ZH_SHORT_EDIT_RE,
    ZH_BA_JIANG_EDIT_RE,
    ZH_COMMIT_PUSH_RE,
    EN_EXPLICIT_WRITE_RE,
    EN_APPLY_CHANGE_RE,
  ]
  for (const re of candidates) {
    const match = re.exec(clause)
    if (!match) continue
    const before = clause.slice(Math.max(0, match.index - 12), match.index)
    const after = clause.slice(match.index + match[0].length, match.index + match[0].length + 12)
    if (NEGATION_PREFIX_RE.test(before)) continue
    if (PLANNING_NOUN_AFTER_ZH_RE.test(after) || PLANNING_NOUN_AFTER_EN_RE.test(after)) continue
    // Reject Chinese noun-phrase forms like "修改代码方案" / "改动文件清单"
    if (PLANNING_NOUN_AFTER_ZH_RE.test(match[0].slice(-4))) continue
    // Reject "修改...的方案/建议/影响/范围/风险" when asking for analysis
    if (/^\s*(?:的|之)\s*(?:方案|建议|意见|思路|计划|风险|影响|范围|差异|评估|分析)/.test(after)) continue
    return match[0]
  }
  return null
}

export function detectWriteRequest(question, input = {}) {
  if (input?.requireWrite === true || input?.requiresWrite === true || input?.mode === 'write' || input?.intent === 'modify') {
    return { requiresWrite: true, reason: 'explicit-write-flag', matchedClause: null, source: 'explicit-flag' }
  }
  if (Array.isArray(input?.requestedWrites) && input.requestedWrites.some(item => typeof item === 'string' && item.trim() !== '')) {
    const first = input.requestedWrites.find(item => typeof item === 'string' && item.trim() !== '').trim()
    return { requiresWrite: true, reason: 'requested-writes', matchedClause: first, source: 'requested-writes' }
  }
  // A read-only label cannot override a write request.
  const text = String(question ?? '').trim()
  if (!text) return { requiresWrite: false, reason: null, matchedClause: null, source: 'none' }
  if (isReadOnlyProtocolEnvelope(text)) {
    return { requiresWrite: false, reason: 'read-only-protocol-envelope', matchedClause: null, source: 'protocol-envelope' }
  }

  const re = /([^\r\n。；;！!？?]*)([\r\n。；;！!？?]?)/g
  let part
  while ((part = re.exec(text)) !== null) {
    if (part[0] === '') {
      if (re.lastIndex >= text.length) break
      re.lastIndex += 1
      continue
    }
    const clause = normalizeClause(part[1])
    const delim = part[2]
    const endedWithQuestion = delim === '？' || delim === '?'
    const hit = matchWriteVerbInClause(clause, endedWithQuestion)
    if (hit) {
      return { requiresWrite: true, reason: 'explicit-write-instruction', matchedClause: clause.slice(0, 120), source: 'text-heuristic' }
    }
  }
  return { requiresWrite: false, reason: null, matchedClause: null, source: 'none' }
}

function readPresetFromEvents(live) {
  if (typeof live?.snapshotEvents !== 'function') return null
  let events = []
  try { events = live.snapshotEvents() ?? [] } catch { return null }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'permission/preset' && typeof event.data?.preset === 'string' && event.data.preset.trim() !== '') {
      return { preset: event.data.preset.trim(), source: 'session-event:permission/preset' }
    }
    if (event?.type === 'sandbox/mode' && typeof event.data?.mode === 'string' && event.data.mode.trim() !== '') {
      return { preset: event.data.mode.trim(), source: 'session-event:sandbox/mode' }
    }
  }
  return null
}

export function inspectOwnerCapability({ ctx, repo }) {
  const ownerSessionId = repo?.owner?.sessionId ?? null
  const base = {
    ownerId: repo?.owner?.id ?? null,
    ownerSessionId,
    repositoryWorkspaceId: repo?.workspaceId ?? null,
    repoName: repo?.repoName ?? repo?.displayName ?? repo?.workspaceId ?? null,
  }
  if (ownerSessionId) {
    const live = typeof ctx?.sessions?.get === 'function' ? ctx.sessions.get(ownerSessionId) : undefined
    const target = live ?? { id: ownerSessionId }
    let preset = null
    let source = null
    if (typeof ctx?.permissionPresets?.current === 'function') {
      try {
        const value = ctx.permissionPresets.current(target)
        if (typeof value === 'string' && value.trim() !== '') { preset = value.trim(); source = 'host:permissionPresets.current' }
      } catch { /* fall through */ }
    }
    if (!preset && typeof ctx?.permissionPresets?.get === 'function') {
      try {
        const value = ctx.permissionPresets.get(target)
        if (typeof value === 'string' && value.trim() !== '') { preset = value.trim(); source = 'host:permissionPresets.get' }
        else {
          const byId = ctx.permissionPresets.get(ownerSessionId)
          if (typeof byId === 'string' && byId.trim() !== '') { preset = byId.trim(); source = 'host:permissionPresets.get(id)' }
        }
      } catch { /* fall through */ }
    }
    if (!preset && typeof live?.permissionPreset === 'string' && live.permissionPreset.trim() !== '') {
      preset = live.permissionPreset.trim()
      source = 'session.permissionPreset'
    }
    if (!preset && typeof live?.permission === 'string' && live.permission.trim() !== '') {
      preset = live.permission.trim()
      source = 'session.permission'
    }
    if (!preset) {
      const fromEvent = readPresetFromEvents(live)
      if (fromEvent) { preset = fromEvent.preset; source = fromEvent.source }
    }
    if (!preset && typeof repo?.owner?.permissionPreset === 'string' && repo.owner.permissionPreset.trim() !== '') {
      preset = repo.owner.permissionPreset.trim()
      source = 'repo.owner.permissionPreset'
    }
    if (preset) {
      return { ...base, readOnly: preset === 'read-only', permissionPreset: preset, source }
    }
    return { ...base, readOnly: true, permissionPreset: 'read-only', source: 'owner-default' }
  }
  if (typeof repo?.owner?.permissionPreset === 'string' && repo.owner.permissionPreset.trim() !== '') {
    const preset = repo.owner.permissionPreset.trim()
    return { ...base, readOnly: preset === 'read-only', permissionPreset: preset, source: 'repo.owner.permissionPreset' }
  }
  return { ...base, readOnly: true, permissionPreset: 'read-only', source: 'owner-session-default' }
}

export function checkConsultWriteCapability({ ctx, repo, question, input = {} }) {
  const detection = detectWriteRequest(question, input)
  const capability = inspectOwnerCapability({ ctx, repo })
  if (!detection.requiresWrite || !capability.readOnly) {
    return { allowed: true, detection, capability }
  }
  const targetLabel = capability.repoName ?? capability.repositoryWorkspaceId ?? '目标仓库'
  const message = [
    `仓库「${targetLabel}」的负责人当前为只读（${capability.permissionPreset}），拒绝通过咨询通道发起修改/写入请求（未创建会话、未投递、未唤醒）。`,
    '配置与办理入口：',
    OWNER_READ_ONLY_CONFIG_HINT,
  ].join('\n')
  return {
    allowed: false,
    code: 'OWNER_READ_ONLY_WRITE_REQUEST',
    message,
    detection,
    capability,
    details: {
      capability,
      detection,
      configEntry: OWNER_WRITE_CONFIG_ENTRY,
      configHint: OWNER_READ_ONLY_CONFIG_HINT,
    },
  }
}

export function formatBatchPreflightSummary({ total, allowedCount, blockedCount, readOnlyWriteBlockedCount }) {
  if (blockedCount === 0) {
    return `批量预检通过：共 ${total} 项咨询均符合目标负责人当前能力。`
  }
  const parts = [`批量预检拦截：共 ${total} 项，拦截 ${blockedCount} 项，通过 ${allowedCount} 项。`]
  if (readOnlyWriteBlockedCount > 0) {
    parts.push(`其中 ${readOnlyWriteBlockedCount} 项明确要求修改，但目标仓库负责人为只读（read-only），未创建会话、未投递、未唤醒负责人。`)
    parts.push('配置与办理入口：')
    parts.push(OWNER_READ_ONLY_CONFIG_HINT)
  }
  return parts.join('\n')
}
