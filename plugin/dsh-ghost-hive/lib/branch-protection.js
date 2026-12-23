/**
 * Shared branch-protection assessment for protected merge paths. T37 final
 * delivery and #41 protected integration merge consume THIS single
 * implementation — extracted verbatim from #41 candidate 0a33745 (the private
 * copy in integration-merge.js is deleted; it only wraps errors back into
 * IntegrationMergeError with the same codes). #41's conservative semantics are
 * preserved exactly: an "empty" rule value is only null/undefined/false (an
 * empty object such as required_signatures:{} is NOT proven satisfied);
 * unknown non-empty rules refuse; a 404 never proves unprotected (the trusted
 * adapter throws before this is reached).
 *
 * Outward error codes (#41): PROTECTION_UNREADABLE, PROTECTION_REQUIRES_APPROVAL,
 * PROTECTION_RULE_UNSUPPORTED; callers raise PROTECTION_CHECK_UNSATISFIED after
 * comparing required check conclusions.
 */
export class BranchProtectionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BranchProtectionError'
    this.code = code
  }
}

// Rule keys GitHub branch protection documents today; anything else (or any KNOWN rule whose
// effect on a merge we cannot prove) keeps the merge disposition-pending — never assumed pass.
const KNOWN_PROTECTION_RULE_KEYS = new Set([
  'required_status_checks',
  'required_pull_request_reviews',
  'required_signatures',
  'required_linear_history',
  'required_conversation_resolution',
  'enforce_admins',
  'restrictions',
  'block_creations',
  'allow_fork_syncing',
  'required_deployments',
  'pull_request_review_enforcement_level',
  'require_last_push_approval',
  'allowed_merge_methods',
])

function isEmptyRuleValue(value) {
  return value === null || value === undefined || value === false
}

function unsupportedProtection(branch, detail) {
  return new BranchProtectionError('PROTECTION_RULE_UNSUPPORTED', '分支 ' + branch + ' 的保护规则含无法核对满足性的规则（' + detail + '）；未知/未支持规则按待核实处理，不写。')
}

/**
 * Assess raw branch protection against the merge we are about to perform. Only a fully
 * readable, fully understood and verifiably satisfied rule set passes; a 404 (handled by
 * the adapter) never proves "unprotected".
 */
export function assessBranchProtection(protection, { branch }) {
  if (!protection || typeof protection !== 'object' || Array.isArray(protection)) {
    throw new BranchProtectionError('PROTECTION_UNREADABLE', '远端分支保护规则返回结构无效；无法核对不写。')
  }
  for (const [key, value] of Object.entries(protection)) {
    if (isEmptyRuleValue(value)) continue
    if (!KNOWN_PROTECTION_RULE_KEYS.has(key)) throw unsupportedProtection(branch, '未知规则 ' + key)
  }
  if (!isEmptyRuleValue(protection.required_pull_request_reviews)) {
    throw new BranchProtectionError('PROTECTION_REQUIRES_APPROVAL', '分支 ' + branch + ' 的保护规则要求审查批准；Hive 从不自我批准，不写。')
  }
  if (!isEmptyRuleValue(protection.required_signatures) && protection.required_signatures?.enabled !== false) {
    throw unsupportedProtection(branch, 'required_signatures 要求提交签名')
  }
  if (protection.required_linear_history === true) {
    throw unsupportedProtection(branch, 'required_linear_history 要求线性历史，而合并提交含双父')
  }
  if (protection.required_conversation_resolution === true || protection.require_last_push_approval === true) {
    throw unsupportedProtection(branch, 'required_conversation_resolution / require_last_push_approval 需要交互式审查动作')
  }
  if (protection.enforce_admins === true) {
    throw unsupportedProtection(branch, 'enforce_admins：无法证明绑定账号的合入被允许')
  }
  if (!isEmptyRuleValue(protection.restrictions)) {
    throw unsupportedProtection(branch, 'restrictions 推送限制：无法证明合入被允许')
  }
  for (const key of ['block_creations', 'allow_fork_syncing', 'required_deployments', 'pull_request_review_enforcement_level', 'allowed_merge_methods']) {
    if (!isEmptyRuleValue(protection[key])) throw unsupportedProtection(branch, key + ' 对合并的影响无法核对')
  }
  const statusChecks = protection.required_status_checks
  if (isEmptyRuleValue(statusChecks)) return { requiredChecks: [] }
  if (typeof statusChecks !== 'object' || Array.isArray(statusChecks)) {
    throw unsupportedProtection(branch, 'required_status_checks 结构无法核对')
  }
  if (statusChecks.strict === true) {
    throw unsupportedProtection(branch, 'required_status_checks.strict 要求分支 up-to-date，REST 合并且前无法证明')
  }
  if (!Array.isArray(statusChecks.contexts)) {
    throw unsupportedProtection(branch, 'required_status_checks 使用无法核对的检查标识（非 contexts）')
  }
  return { requiredChecks: statusChecks.contexts.filter(item => typeof item === 'string' && item.trim() !== '') }
}
