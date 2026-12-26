// #125 / M8 (#184): publish and deploy are separate external actions with
// independent authorization and real readback receipts. Merge authorization
// (merge policy, native merge approval, final-merge records) is never consulted
// here. Hive executes exactly the action requested AND required by the original
// issue AND authorized for that action; nothing here is a generic deployment
// system.
import fs from 'node:fs'
import path from 'node:path'
import { resolveActionPolicy, matchStartAllowlist, isStartRepoKey, isStartTaskKey } from './authorization/start-policy.js'
import { ReleaseError } from './release.js'
import { readNativeApprovalTurn } from './final-merge.js'
import { unfencedLines } from './artifact-dependency.js'

const ACTIONS = ['publish', 'deploy']
const SPECS = {
  publish: { label: '发布', verb: '批准发布', prefix: 'PUBLISH', keyword: '发布' },
  deploy: { label: '部署', verb: '批准部署', prefix: 'DEPLOY', keyword: '部署' },
}
const CANDIDATE_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
const TARGET_RE = /^[^\s@]+$/
const ENV_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const PUBLISH_LINE_RE = /^(?:[-*]\s*(?:\[[ xX]\]\s*)?)?(?:要求)?发布(?:到|至)?\s*[:：]\s*(\S+)\s*$/
const DEPLOY_LINE_RE = /^(?:[-*]\s*(?:\[[ xX]\]\s*)?)?(?:要求)?部署(?:到|至)?\s*[:：]\s*(\S+)\s*$/
const PUBLISH_BODY_NEGATION_RE = /禁止发布|不发布|无需发布|不需要发布|不得发布|不要发布|暂不发布|取消发布|不要求发布/
const DEPLOY_BODY_NEGATION_RE = /禁止部署|不部署|无需部署|不需要部署|不得部署|不要部署|暂不部署|取消部署|不要求部署/
const PUBLISH_NATURAL_RE = /(?:需要|要求|必须)发布/
const DEPLOY_NATURAL_RE = /(?:需要|要求|必须)部署|部署(?:到|至)\s*[A-Za-z0-9]/
const META_CUE_RE = /权限|授权|核权|批准|口令|专用字段|待批准|不得关闭|不追加|分别验证|回执|只要求报告/
const TAG_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const TAG_PATTERNS = [
  /标签\s*(?:为|[：:])\s*([A-Za-z0-9][A-Za-z0-9._/-]*)/,
  /标签\s+([vV]\d[A-Za-z0-9._-]*|\d+\.[A-Za-z0-9._-]*)/,
  /版本标签\s*(?:为|[：:])?\s*([A-Za-z0-9][A-Za-z0-9._/-]*)/,
]
const ENV_PATTERNS = [
  /部署(?:到|至)\s*([A-Za-z0-9][A-Za-z0-9._-]*)/,
  /环境\s*(?:为|[：:])\s*([A-Za-z0-9][A-Za-z0-9._-]*)/,
]

const PUBLISH_TURN_RE = /^批准发布 repo=(\S+) target=(\S+) candidate=([0-9a-f]{40}|[0-9a-f]{64})$/
const DEPLOY_TURN_RE = /^批准部署 repo=(\S+) target=(\S+) candidate=([0-9a-f]{40}|[0-9a-f]{64}) environment=(\S+)$/
const TURN_NEGATION = {
  publish: /(?:不批准|别批准|勿批准|拒绝批准|取消批准|先别|暂不|暂缓|停止|禁止|不要|不得|不|别|勿|拒绝|取消|无需|不需要)(?:任何|真实|对外)?发布/,
  deploy: /(?:不批准|别批准|勿批准|拒绝批准|取消批准|先别|暂不|暂缓|停止|禁止|不要|不得|不|别|勿|拒绝|取消|无需|不需要)(?:任何|真实|对外)?部署/,
}

function fail(code, message) {
  throw new ReleaseError(code, message)
}

/**
 * Parse publish/deploy requirements from the original issue body without
 * forcing Hive-invented directive fields: natural prose (e.g. tag/branch-free
 * release tag and environment named in prose) or an optional explicit
 * 'publish: <tag>' / 'deploy: <env>' line both count. Fenced blocks are skipped
 * via the shared unfencedLines generator (~~~ inside a backtick fence does not
 * close it). Negations override positive cues; meta discussion about
 * authorization/permissions never creates requirements.
 */
export function parseOriginalRequirements(body) {
  const lines = [...unfencedLines(body)]
  const tags = []
  const envs = []
  let pubRequired = false
  let depRequired = false
  let negPub = false
  let negDep = false
  const cleanToken = value => String(value).replace(/[。；;，,、）)\]】]+$/, '')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (PUBLISH_BODY_NEGATION_RE.test(line)) negPub = true
    if (DEPLOY_BODY_NEGATION_RE.test(line)) negDep = true
    const meta = META_CUE_RE.test(line)
    const pubDirective = PUBLISH_LINE_RE.exec(line)
    if (pubDirective) {
      const tag = cleanToken(pubDirective[1])
      if (!TAG_TOKEN_RE.test(tag)) fail('RELEASE_REQUIREMENT_INVALID', '原单发布标签格式无效：' + pubDirective[1])
      tags.push(tag)
      pubRequired = true
    } else if (PUBLISH_NATURAL_RE.test(line) && !meta) {
      pubRequired = true
      for (const pattern of TAG_PATTERNS) {
        const m = pattern.exec(line)
        if (m) { tags.push(cleanToken(m[1])); break }
      }
    }
    const depDirective = DEPLOY_LINE_RE.exec(line)
    if (depDirective) {
      const env = cleanToken(depDirective[1])
      if (!ENV_RE.test(env)) fail('RELEASE_REQUIREMENT_INVALID', '原单部署环境格式无效：' + depDirective[1])
      envs.push(env)
      depRequired = true
    } else if (DEPLOY_NATURAL_RE.test(line) && !meta) {
      depRequired = true
      for (const pattern of ENV_PATTERNS) {
        const m = pattern.exec(line)
        if (m) { envs.push(cleanToken(m[1])); break }
      }
    }
  }
  const pubTags = [...new Set(tags)]
  const depEnvs = [...new Set(envs)]
  if (!negPub && pubTags.length > 1) {
    fail('RELEASE_REQUIREMENT_AMBIGUOUS', '原单对发布给出了多个不同标签（' + pubTags.join('、') + '），无法唯一确定；拒绝执行。')
  }
  if (!negDep && depEnvs.length > 1) {
    fail('RELEASE_REQUIREMENT_AMBIGUOUS', '原单对部署给出了多个不同环境（' + depEnvs.join('、') + '），无法唯一确定；拒绝执行。')
  }
  return {
    publish: negPub || !pubRequired ? { required: false, target: null } : { required: true, target: pubTags[0] ?? null },
    deploy: negDep || !depRequired ? { required: false, target: null } : { required: true, target: depEnvs[0] ?? null },
  }
}
/** Resolve one action's policy only (never inherits another action's rule). Forbidden always wins. */
export function evaluateReleaseActionPolicy(policy, target = {}, action = 'publish') {
  if (!ACTIONS.includes(action)) fail('RELEASE_ACTION_INVALID', '未知动作：' + String(action))
  const resolved = resolveActionPolicy(policy, target, action)
  const mode = typeof resolved.mode === 'string' ? resolved.mode : 'manual'
  const allowlist = Array.isArray(resolved.allowlist) ? resolved.allowlist : []
  const hit = matchStartAllowlist(target, allowlist)
  return {
    action,
    mode,
    modeSource: resolved.modeSource ?? null,
    forbidden: resolved.forbidden === true,
    forbiddenSource: resolved.forbiddenSource ?? null,
    effective: resolved.forbidden === true ? 'forbidden' : mode,
    allowlist,
    allowlistHit: hit.hit,
    matched: hit.matched,
    allowlistKind: hit.kind,
  }
}

/**
 * Parse the current native user turn for one action's fixed approval directive.
 * Returns null when the message is not about this action (e.g. a merge approval
 * or another action's approval never authorizes this one). Throws on negated,
 * malformed or mismatched directives for this action.
 */
export function extractReleaseApproval(turn, action, context = {}) {
  if (!ACTIONS.includes(action)) fail('RELEASE_ACTION_INVALID', '未知动作：' + String(action))
  if (!turn || typeof turn.text !== 'string') return null
  const text = turn.text.trim()
  const spec = SPECS[action]
  if (text === '' || !text.includes(spec.keyword)) return null
  if (TURN_NEGATION[action].test(text)) fail('RELEASE_APPROVAL_NEGATED', '指令含否定/暂缓语义，不构成' + spec.label + '批准；零登记零写。')
  if (/[？?]/.test(text) || /\n/.test(text)) fail('RELEASE_APPROVAL_FORMAT_INVALID', '问句或多行文本不是有效的' + spec.label + '批准指令；零写。')
  const regex = action === 'publish' ? PUBLISH_TURN_RE : DEPLOY_TURN_RE
  const match = regex.exec(text)
  if (!match) {
    fail('RELEASE_APPROVAL_FORMAT_INVALID', '指令不符合固定格式「' + spec.verb + ' repo=<host/owner/repo> target=<正式目标分支> candidate=<40或64位SHA>' + (action === 'deploy' ? ' environment=<部署环境>' : '') + '」；须为整条用户的明确指令，转述、组合发布与部署或尾随其他内容都不构成批准。')
  }
  const repo = match[1]
  const target = match[2]
  const candidateCommit = match[3]
  const environment = action === 'deploy' ? match[4] : null
  if (repo !== context.repoKey) fail('RELEASE_APPROVAL_MISMATCH', '指令所写仓库 ' + repo + ' 与本次目标仓库 ' + String(context.repoKey) + ' 不一致；零写。')
  if (target !== context.targetBranch) fail('RELEASE_APPROVAL_MISMATCH', '指令所写目标 ' + target + ' 与绑定正式目标分支 ' + String(context.targetBranch) + ' 不一致；零写。')
  if (action === 'deploy' && environment !== context.environment) fail('RELEASE_APPROVAL_MISMATCH', '指令所写部署环境 ' + environment + ' 与本次目标环境 ' + String(context.environment) + ' 不一致；零写。')
  return { candidateCommit }
}

function requireArgs(action, args) {
  if (!args || typeof args !== 'object') fail('RELEASE_ARGS_INVALID', '缺少调用参数。')
  for (const key of ['main', 'repo', 'target', 'candidate']) {
    if (typeof args[key] !== 'string' || args[key].trim() === '') fail('RELEASE_ARGS_INVALID', '缺少必填参数 ' + key + '。')
  }
  if (!isStartRepoKey(args.repo)) fail('RELEASE_ARGS_INVALID', 'repo 必须是完整 host/owner/repo 标识。')
  if (!CANDIDATE_RE.test(args.candidate)) fail('RELEASE_ARGS_INVALID', 'candidate 必须是精确的 40 或 64 位小写提交 SHA。')
  if (!TARGET_RE.test(args.target)) fail('RELEASE_ARGS_INVALID', 'target 必须是精确的目标分支名（不含空白或 @）。')
  if (action === 'deploy' && (typeof args.environment !== 'string' || !ENV_RE.test(args.environment))) fail('RELEASE_ARGS_INVALID', '部署必须显式给出合法的 environment（不含空白）。')
  if (args.issue !== undefined && (typeof args.issue !== 'string' || !isStartTaskKey(args.issue))) fail('RELEASE_ARGS_INVALID', 'issue 必须是完整 host/owner/repo#编号。')
  if (args.tag !== undefined && (typeof args.tag !== 'string' || !TARGET_RE.test(args.tag))) fail('RELEASE_ARGS_INVALID', 'tag 必须是精确标签名（不含空白或 @）。')
}

function decisionFor({ action, policy, revision, resolved, turn }) {
  const spec = SPECS[action]
  if (resolved.forbidden) {
    fail(spec.prefix + '_FORBIDDEN_BY_POLICY', '当前预设授权策略明确禁止' + spec.label + '（来源：' + String(resolved.forbiddenSourceRule ?? resolved.forbiddenSource ?? 'policy') + '）；禁止优先，人工确认不能覆盖；零写入。')
  }
  if (resolved.mode === 'full') {
    return { source: 'preset-policy', mode: 'full', policyRevision: revision, evaluatedAt: new Date().toISOString() }
  }
  if (resolved.mode === 'allowlist' && resolved.allowlistHit) {
    return { source: 'preset-policy', mode: 'allowlist', matched: resolved.matched, policyRevision: revision, evaluatedAt: new Date().toISOString() }
  }
  if (resolved.mode === 'model') return null // handled asynchronously by the model authorizer
  // manual (or allowlist miss): only the current native user turn can approve.
  if (!turn) fail(spec.prefix + '_APPROVAL_MISSING', '策略为人工确认（' + spec.label + '）且当前原生用户回合没有有效' + spec.label + '批准；零写。')
  const parsed = extractReleaseApproval(turn, action, { repoKey: resolved.repoKey, targetBranch: resolved.targetBranch, environment: resolved.environment })
  if (parsed === null) fail(spec.prefix + '_APPROVAL_MISSING', '当前原生用户回合没有' + spec.label + '批准指令；' + (action === 'publish' ? '合入批准或部署批准不能代替发布授权' : '合入批准或发布批准不能代替部署授权') + '；零写。')
  return { source: 'native-user-turn', sessionId: turn.sessionId, seq: turn.seq, at: turn.at, candidateCommit: parsed.candidateCommit }
}

function resolveIssueKey(args, mainIntake) {
  const mainKey = mainIntake.repoKey + '#' + mainIntake.number
  const reqKey = args.issue ?? mainKey
  if (!isStartTaskKey(reqKey)) fail('RELEASE_ARGS_INVALID', '原单标识必须是完整 host/owner/repo#编号。')
  const hash = reqKey.lastIndexOf('#')
  const repoKey = reqKey.slice(0, hash)
  const number = Number(reqKey.slice(hash + 1))
  if (!Number.isSafeInteger(number) || number <= 0) fail('RELEASE_ARGS_INVALID', '原单编号无效。')
  return { mainKey, reqKey, repoKey, number }
}

/**
 * Execute exactly one independently authorized publish or deploy action against
 * the injected isolated adapter. Never consults merge policy/approval records,
 * never invokes any adapter before target, requirement, policy and approval all
 * pass, and never writes to a real target unless the production adapter is used.
 */
const inflightByStore = new WeakMap()

/** Coalesce concurrent identical publish/deploy calls onto one execution promise. */
export function runReleaseAction(params) {
  const { recordStore, action, args } = params
  const holder = recordStore ?? params
  let inflight = inflightByStore.get(holder)
  if (!inflight) { inflight = new Map(); inflightByStore.set(holder, inflight) }
  const key = [action, args?.main ?? '', args?.issue ?? '', args?.repo ?? '', args?.target ?? '', args?.candidate ?? '', args?.environment ?? '', args?.tag ?? ''].join('|')
  if (inflight.has(key)) return inflight.get(key)
  const promise = executeReleaseAction(params).finally(() => { if (inflight.get(key) === promise) inflight.delete(key) })
  inflight.set(key, promise)
  return promise
}

async function executeReleaseAction({
  action, args, space, mainIntake, agent, intakeStore, policyStore, recordStore, adapters, allSpaceRepos, checkCurrent = null,
}) {
  if (!ACTIONS.includes(action)) fail('RELEASE_ACTION_INVALID', '未知动作：' + String(action))
  const spec = SPECS[action]
  requireArgs(action, args)
  if (!space || !mainIntake) fail('RELEASE_TARGET_UNBOUND', '缺少已核实的空间/主单上下文；零写。')
  if (!policyStore || typeof policyStore.policy !== 'function') fail('RELEASE_POLICY_UNAVAILABLE', '缺少授权策略存储；零写。')
  if (!recordStore || typeof recordStore.findByOperation !== 'function' || typeof recordStore.begin !== 'function') fail('RELEASE_STORE_UNAVAILABLE', '缺少发布/部署台账；零写。')

  const { mainKey, reqKey, repoKey: reqRepoKey, number } = resolveIssueKey(args, mainIntake)
  if (reqRepoKey !== args.repo) fail('RELEASE_ISSUE_REPO_MISMATCH', '原单 ' + reqKey + ' 与本次操作目标仓库 ' + args.repo + ' 不一致；不能用其他仓库的原单要求授权本次' + spec.label + '。')
  const reqIntake = intakeStore?.getTakeover?.({ repoKey: reqRepoKey, number: number })
  if (!reqIntake || reqIntake.spaceId !== space.id) fail('RELEASE_ISSUE_NOT_IN_SPACE', '原单 ' + reqKey + ' 不在当前空间接管台账中；零写。')
  const assertScope = () => {
    const current = intakeStore.getTakeover({ repoKey: reqRepoKey, number })
    if (!current || current.id !== reqIntake.id || current.spaceId !== space.id || current.scope?.state === 'cancelled'
      || (reqKey !== mainKey && (current.parentKey !== mainKey || !mainIntake.plan?.items?.some(item => item.key === reqKey && item.included && !item.cancelled)))) {
      fail('RELEASE_ISSUE_OUT_OF_SCOPE', '原单不属于当前主单的有效交付范围。')
    }
  }
  assertScope()
  const binding = (typeof allSpaceRepos === 'function' ? allSpaceRepos(space) : []).find(repo => repo && repoKeyOf(repo) === args.repo)
  if (!binding) fail('RELEASE_TARGET_UNBOUND', '仓库 ' + args.repo + ' 未绑定到当前空间；零写。')
  const targetBranch = String(binding.devBranch?.name ?? '').trim()
  if (targetBranch === '') fail('TARGET_BRANCH_REQUIRED', '仓库 ' + args.repo + ' 未配置绑定正式目标分支；零写。')
  if (args.target !== targetBranch) fail('RELEASE_TARGET_MISMATCH', '本次目标分支 ' + args.target + ' 与绑定正式目标 ' + targetBranch + ' 不一致；零写。')
  const target = { repoKey: args.repo, issueKey: reqKey, spaceId: space.id, targetBranch, environment: action === 'deploy' ? args.environment : null }

  const actionAdapter = adapters?.[action]
  if (!actionAdapter || typeof actionAdapter.readTarget !== 'function' || typeof (action === 'publish' ? actionAdapter.publish : actionAdapter.deploy) !== 'function') fail('RELEASE_ADAPTER_UNAVAILABLE', '未配置' + spec.label + '适配器；零写（Hive 不内建通用部署系统）。')
  if (!adapters?.ghIssue || typeof adapters.ghIssue.readIssue !== 'function') fail('RELEASE_REQUIREMENT_UNREADABLE', '缺少原单读取入口，无法核实原单是否要求' + spec.label + '；零写。')

  // 1) Re-read the live original issue body and require an explicit directive.
  let live
  try {
    live = await adapters.ghIssue.readIssue({ repoKey: args.repo, number, issueKey: reqKey })
  } catch (error) {
    fail('RELEASE_REQUIREMENT_UNREADABLE', '读取原单 ' + reqKey + ' 正文失败（' + String(error?.message ?? error) + '），无法核实' + spec.label + '要求；零写。')
  }
  if (!live || typeof live.body !== 'string') fail('RELEASE_REQUIREMENT_UNREADABLE', '原单 ' + reqKey + ' 返回正文无效，无法核实' + spec.label + '要求；零写。')
  const requirements = parseOriginalRequirements(live.body)
  const requirement = requirements[action]
  if (!requirement.required) fail(spec.prefix + '_NOT_REQUIRED_BY_ISSUE', '原单 ' + reqKey + ' 没有明确要求' + spec.label + '（或已明确否定）；不执行未要求的动作。')
  if (action === 'publish') {
    if (requirement.target === null || requirement.target === undefined) fail('PUBLISH_TAG_UNRESOLVED', '原单 ' + reqKey + ' 要求发布但未写明明确 Release 标签；禁止猜分支名作为标签，零写。')
    if (args.tag !== undefined && args.tag !== requirement.target) fail('RELEASE_TARGET_MISMATCH', '传入发布标签 ' + args.tag + ' 与原单明确标签 ' + requirement.target + ' 不一致；零写。')
  } else if (requirement.target !== args.environment) {
    fail('RELEASE_TARGET_MISMATCH', '原单 ' + reqKey + ' 要求的部署环境 ' + requirement.target + ' 与本次环境 ' + args.environment + ' 不一致；零写。')
  }
  const opTarget = action === 'publish' ? requirement.target : args.environment

  // 2) Already verified actions are never replayed; pending/uncertain outcomes stay closed.
  const opKey = { repoKey: args.repo, issueKey: mainKey, action, target: opTarget, candidateCommit: args.candidate }
  const existing = recordStore.findByOperation(opKey)
  if (existing?.status === 'verified') {
    return { ok: true, state: 'verified', action, replayed: true, operationId: existing.id, receipt: existing.receipt, approval: existing.approval, requirement: { issueKey: reqKey, required: true, target: opTarget } }
  }
  if (existing && existing.status !== 'verified') {
    fail('RELEASE_OUTCOME_UNCERTAIN', '同一' + spec.label + '动作（' + opTarget + ' @ ' + args.candidate + '）已有未核实的登记（' + existing.status + '）；不自动重放，先人工核实实际结果。')
  }

  // 3) Effective policy for THIS action only (forbidden wins).
  async function decide(currentTurn) {
    const policy = policyStore.policy()
    const revision = typeof policyStore.revision === 'function' ? policyStore.revision() : null
    const resolved = evaluateReleaseActionPolicy(policy, target, action)
    if (resolved.mode === 'model' && !resolved.forbidden) {
      if (typeof adapters.authorizeReleaseModel !== 'function') fail(spec.prefix + '_MODEL_UNAVAILABLE', '策略为监督模型判定，但未配置独立监督模型入口；拒绝执行，零写。')
      const verdict = await adapters.authorizeReleaseModel({ action, repoKey: args.repo, issueKey: reqKey, targetBranch, target: opTarget, candidateCommit: args.candidate, requirement, issue: { title: live.title ?? '', body: live.body } })
      const decision = typeof verdict === 'string' ? verdict : verdict?.decision
      if (decision === 'allow' || decision === 'approve') return { approval: { source: 'preset-policy', mode: 'model', policyRevision: revision, evaluatedAt: new Date().toISOString() }, resolved, revision }
      if (decision === 'deny' || decision === 'reject') fail(spec.prefix + '_DENIED_BY_MODEL', '独立监督模型拒绝对本次' + spec.label + '授权；零写。')
      fail(spec.prefix + '_MODEL_UNCERTAIN', '独立监督模型结果不明确；不执行，零写。')
    }
    const approval = decisionFor({ action, policy, revision, resolved: { ...resolved, repoKey: args.repo, targetBranch, environment: action === 'deploy' ? args.environment : null }, turn: currentTurn })
    if (approval?.source === 'native-user-turn' && approval.candidateCommit !== args.candidate) {
      fail('RELEASE_APPROVAL_MISMATCH', spec.label + '批准指令中的候选 ' + approval.candidateCommit + ' 与本次候选 ' + args.candidate + ' 不一致；零写。')
    }
    return { approval, resolved, revision }
  }
  const needsManualTurn = resolvedPolicy => !resolvedPolicy.forbidden && (resolvedPolicy.mode === 'manual' || (resolvedPolicy.mode === 'allowlist' && !resolvedPolicy.allowlistHit))
  const turn = needsManualTurn(evaluateReleaseActionPolicy(policyStore.policy(), target, action))
    ? await readNativeApprovalTurn(agent).catch(() => null)
    : null
  const decided = await decide(turn)
  let approval = decided.approval

  // 4) Verify the real target before any write.
  let remote
  if (action === 'publish') {
    try {
      remote = await actionAdapter.readTarget({ repoKey: args.repo, target: args.target, tag: opTarget, candidateCommit: args.candidate })
    } catch (error) {
      fail('RELEASE_TARGET_UNREADABLE', '发布前读取远端目标失败（' + String(error?.message ?? error) + '）；零写。')
    }
    if (!remote || remote.repoKey !== args.repo || remote.target !== args.target) fail('RELEASE_TARGET_MISMATCH', '远端发布的实际分支目标与获准目标（' + args.repo + '@' + args.target + '）不一致；零写。')
    if (remote.tag !== undefined && remote.tag !== null && remote.tag !== opTarget) fail('RELEASE_TARGET_MISMATCH', '远端返回的标签 ' + remote.tag + ' 与原单标签 ' + opTarget + ' 不一致；零写。')
    if (remote.tagExists === true) {
      if ((remote.tagCommit ?? remote.commit) !== args.candidate) fail('RELEASE_TARGET_MISMATCH', '标签 ' + opTarget + ' 已存在且指向 ' + String(remote.tagCommit ?? remote.commit) + '，与待发布候选 ' + args.candidate + ' 不一致；零写。')
    } else if ((remote.branchCommit ?? remote.commit) !== args.candidate) {
      fail('RELEASE_TARGET_MISMATCH', '远端分支 ' + args.target + ' 当前提交 ' + String(remote.branchCommit ?? remote.commit) + ' 与待发布候选 ' + args.candidate + ' 不一致；零写。')
    }
    if (remote.exists === true) fail('RELEASE_TARGET_ALREADY_PUBLISHED', '远端标签 ' + args.repo + '/' + opTarget + ' 已存在发布记录，但台账没有已核实回执；不重复写入，待人工核实。')
  } else {
    try {
      remote = await actionAdapter.readTarget({ repoKey: args.repo, environment: args.environment, target: args.target, candidateCommit: args.candidate })
    } catch (error) {
      fail('RELEASE_TARGET_UNREADABLE', '部署前读取远端目标失败（' + String(error?.message ?? error) + '）；零写。')
    }
    if (!remote || remote.repoKey !== args.repo || remote.target !== args.environment) fail('RELEASE_TARGET_MISMATCH', '远端部署的实际环境与获准环境（' + args.repo + '@' + args.environment + '）不一致；零写。')
  }

  const writer = actionAdapter.prepareWrite ? await actionAdapter.prepareWrite(args.repo) : actionAdapter
  // 5) Last synchronous re-check after the final await: tightening wins before any write.
  {
    const latestResolved = evaluateReleaseActionPolicy(policyStore.policy(), target, action)
    const latestRevision = typeof policyStore.revision === 'function' ? policyStore.revision() : null
    if (latestResolved.forbidden) fail(spec.prefix + '_FORBIDDEN_BY_POLICY', '写前同步复核：当前预设授权策略明确禁止' + spec.label + '（来源：' + String(latestResolved.forbiddenSource ?? 'policy') + '）；禁止优先，零写入。')
    if (latestResolved.mode === 'full') {
      approval = { source: 'preset-policy', mode: 'full', policyRevision: latestRevision, evaluatedAt: new Date().toISOString() }
    } else if (latestResolved.mode === 'allowlist' && latestResolved.allowlistHit) {
      approval = { source: 'preset-policy', mode: 'allowlist', matched: latestResolved.matched, policyRevision: latestRevision, evaluatedAt: new Date().toISOString() }
    } else if (approval.source === 'preset-policy' && !(approval.mode === 'model' && latestResolved.mode === 'model' && latestRevision === approval.policyRevision)) {
      fail(spec.prefix + '_APPROVAL_MISSING', '写前同步复核：策略已收紧为人工确认，不能再以先前预设授权写入；零写。')
    }
  }

  // 6) Record intent before the single external call; uncertain outcomes are never auto-replayed.
  checkCurrent?.()
  assertScope()
  const record = recordStore.begin({ ...opKey, approval })
  if (record.status === 'verified') return { ok: true, state: 'verified', action, replayed: true, operationId: record.id, receipt: record.receipt, approval: record.approval, requirement: { issueKey: reqKey, required: true, target: opTarget } }
  let raw
  try {
    raw = action === 'publish'
      ? await writer.publish({ repoKey: args.repo, target: args.target, tag: opTarget, candidateCommit: args.candidate, issueKey: reqKey, issue: { title: live.title ?? '', number, repoKey: args.repo }, approval })
      : await writer.deploy({ repoKey: args.repo, environment: args.environment, target: args.target, candidateCommit: args.candidate, issueKey: reqKey, issue: { title: live.title ?? '', number, repoKey: args.repo }, approval })
  } catch (error) {
    recordStore.markUncertain(record.id, { code: spec.prefix + '_OUTCOME_UNCERTAIN', detail: String(error?.message ?? error) })
    fail(spec.prefix + '_OUTCOME_UNCERTAIN', spec.label + '调用结果不确定（' + String(error?.message ?? error) + '）；已登记待核实，不自动重试。')
  }
  if (!raw || typeof raw !== 'object') {
    recordStore.markUncertain(record.id, { code: spec.prefix + '_RECEIPT_UNVERIFIED', detail: 'adapter returned no receipt object' })
    fail(spec.prefix + '_RECEIPT_UNVERIFIED', spec.label + '适配器未返回回执；结果待核实。')
  }
  if (action === 'publish' && (raw.tag ?? raw.target) !== opTarget) {
    recordStore.markUncertain(record.id, { code: 'RELEASE_TARGET_MISMATCH', detail: 'receipt tag ' + String(raw.tag ?? raw.target) })
    fail('RELEASE_TARGET_MISMATCH', '发布回执的实际标签 ' + String(raw.tag ?? raw.target) + ' 与原单获准标签 ' + opTarget + ' 不一致；结果待核实，不自动重试。')
  }
  if (action === 'deploy' && raw.environment !== args.environment) {
    recordStore.markUncertain(record.id, { code: 'RELEASE_TARGET_MISMATCH', detail: 'receipt environment ' + String(raw.environment) })
    fail('RELEASE_TARGET_MISMATCH', '部署回执的实际环境 ' + String(raw.environment) + ' 与获准环境 ' + args.environment + ' 不一致；结果待核实，不自动重试。')
  }

  // 7) Read the real target back and only then mark the action verified.
  let receipt
  if (action === 'publish') {
    let back
    try {
      back = await actionAdapter.readTarget({ repoKey: args.repo, target: args.target, tag: opTarget, candidateCommit: args.candidate, releaseId: raw.id ?? null, url: raw.url ?? null })
    } catch (error) {
      recordStore.markUncertain(record.id, { code: 'PUBLISH_RECEIPT_UNVERIFIED', detail: String(error?.message ?? error) })
      fail('PUBLISH_RECEIPT_UNVERIFIED', '发布后读回失败（' + String(error?.message ?? error) + '）；已登记待核实。')
    }
    const verified = Boolean(back) && back.exists !== false && back.repoKey === args.repo && back.target === args.target
      && (back.tag ?? opTarget) === opTarget && (back.tagCommit ?? back.commit) === args.candidate
      && back.releaseTag === opTarget && back.isDraft !== true
      && ((raw.id && back.releaseId === raw.id) || (raw.url && back.releaseUrl === raw.url))
    if (!verified) {
      recordStore.markUncertain(record.id, { code: 'PUBLISH_RECEIPT_UNVERIFIED', detail: 'readback did not match the requested release tag/candidate' })
      fail('PUBLISH_RECEIPT_UNVERIFIED', '发布后读回的标签、标签提交或回执与本次获准操作不一致；结果待核实。')
    }
    const tagCommit = back.tagCommit ?? back.commit
    receipt = { kind: 'publish', issueKey: reqKey, repoKey: args.repo, target: opTarget, tag: opTarget, branch: args.target, candidateCommit: tagCommit, commit: tagCommit, releaseId: raw.id ?? back.releaseId ?? null, releaseUrl: raw.url ?? back.releaseUrl ?? null, url: raw.url ?? back.releaseUrl ?? null, verifiedAt: new Date().toISOString(), observed: { exists: back.exists ?? null, tagCommit, releaseTag: back.releaseTag, releaseId: back.releaseId ?? null, releaseUrl: back.releaseUrl ?? null } }
  } else {
    let back
    try {
      back = await actionAdapter.readTarget({ repoKey: args.repo, environment: args.environment, target: args.target, candidateCommit: args.candidate, deploymentId: raw.deploymentId ?? null, url: raw.url ?? null })
    } catch (error) {
      recordStore.markUncertain(record.id, { code: 'DEPLOY_RECEIPT_UNVERIFIED', detail: String(error?.message ?? error) })
      fail('DEPLOY_RECEIPT_UNVERIFIED', '部署后读回失败（' + String(error?.message ?? error) + '）；已登记待核实。')
    }
    const verified = Boolean(back) && back.repoKey === args.repo && back.target === args.environment && back.candidateCommit === args.candidate
      && raw.deploymentId && back.deploymentId === raw.deploymentId && (!raw.url || back.url === raw.url)
    if (!verified) {
      recordStore.markUncertain(record.id, { code: 'DEPLOY_RECEIPT_UNVERIFIED', detail: 'readback did not match the requested deploy environment/candidate' })
      fail('DEPLOY_RECEIPT_UNVERIFIED', '部署后读回的环境、候选或部署编号与本次获准操作不一致；结果待核实。')
    }
    receipt = { kind: 'deploy', issueKey: reqKey, repoKey: args.repo, target: args.target, environment: args.environment, candidateCommit: back.candidateCommit, deploymentId: raw.deploymentId, url: raw.url ?? back.url ?? null, previousCommit: remote?.candidateCommit ?? null, verifiedAt: new Date().toISOString(), observed: { deploymentId: back.deploymentId ?? null, url: back.url ?? null } }
  }
  recordStore.markVerified(record.id, { receipt, approval })
  return { ok: true, state: 'verified', action, replayed: false, operationId: record.id, receipt, approval, requirement: { issueKey: reqKey, required: true, target: opTarget } }
}

function repoKeyOf(binding) {
  const remote = binding?.remote
  if (remote?.host && remote?.owner && remote?.repo) {
    const host = remote.host.toLowerCase()
    const foldCase = host === 'github.com'
    return host + '/' + (foldCase ? remote.owner.toLowerCase() : remote.owner) + '/' + (foldCase ? remote.repo.toLowerCase() : remote.repo)
  }
  return 'workspace:' + binding?.workspaceId
}

/** Durable per-action ledger. A same-operation pending/uncertain record is never replayed; verified records are returned as-is. */
export function openReleaseDeployStore(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw Object.assign(new Error('发布/部署台账需要持久化文件路径。'), { code: 'RELEASE_STORE_UNAVAILABLE' })
  let records = []
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8')
    try {
      const parsed = raw.trim() === '' ? [] : JSON.parse(raw)
      if (!Array.isArray(parsed)) throw new Error('not an array')
      records = parsed
    } catch {
      throw Object.assign(new Error('发布/部署台账损坏，无法安全判断已执行动作；拒绝继续。'), { code: 'RELEASE_STORE_UNREADABLE' })
    }
  }
  const clone = value => structuredClone(value)
  function persist(next) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now()
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, filePath)
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* best effort */ }
      throw error
    }
    records = next
  }
  const sameOperation = (record, key) => record.repoKey === key.repoKey && record.issueKey === key.issueKey && record.action === key.action
    && record.target === key.target && record.candidateCommit === key.candidateCommit
  return {
    filePath,
    list() { return clone(records) },
    findByOperation(key) {
      const found = [...records].reverse().find(record => sameOperation(record, key))
      return found ? clone(found) : null
    },
    findVerified(key) {
      const found = [...records].reverse().find(record => sameOperation(record, key) && record.status === 'verified')
      return found ? clone(found) : null
    },
    begin(input) {
      const existing = [...records].reverse().find(record => sameOperation(record, input))
      if (existing) {
        if (existing.status === 'verified') return clone(existing)
        throw Object.assign(new Error('同一动作已有未核实的登记（' + existing.status + '）；不自动重放。'), { code: 'RELEASE_OUTCOME_UNCERTAIN' })
      }
      const now = new Date().toISOString()
      const record = {
        id: 'rd-' + (records.length + 1),
        repoKey: input.repoKey,
        issueKey: input.issueKey,
        action: input.action,
        target: input.target,
        candidateCommit: input.candidateCommit,
        status: 'pending',
        approval: input.approval ?? null,
        receipt: null,
        detail: null,
        createdAt: now,
        updatedAt: now,
      }
      persist([...records, record])
      return clone(record)
    },
    markUncertain(id, detail) {
      const next = records.map(record => record.id === id ? { ...record, status: 'uncertain', detail: detail ?? null, updatedAt: new Date().toISOString() } : record)
      persist(next)
    },
    markVerified(id, { receipt, approval }) {
      const next = records.map(record => record.id === id ? { ...record, status: 'verified', receipt: receipt ?? null, approval: approval ?? record.approval ?? null, detail: null, updatedAt: new Date().toISOString() } : record)
      persist(next)
    },
  }
}
