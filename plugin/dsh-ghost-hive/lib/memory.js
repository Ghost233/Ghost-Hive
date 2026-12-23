// Ghost Hive cross-consultation memory gate (T26b / Q36, 101).
//
// Ghost Hive does not implement a memory system and does not modify the
// external OpenViking memory plugin. It only:
//   1. inspects the plugin's workspace configuration for diagnostics,
//   2. asks the adapter whether it can attest a scope (independent account or
//      server-enforced strict peer scope); workspace files are user-writable
//      and never authorize recall by themselves,
//   3. narrows the owner session policy through the plugin's own documented
//      service (`registerPolicyResolver`, falling back to `setSessionPolicy`).
// Unless the adapter attests scope, recall is degraded to `off`; the
// consultation still runs for ordinary (memory-less) advice. User-root self
// memories are shared by every peer of one account (#15 probe), so even an
// explicit peer + actor recall is not proof of space isolation.

import fs from 'node:fs'
import path from 'node:path'

export const MEMORY_SERVICE_NAME = 'openvikingMemory'
export const MEMORY_CONFIG_DIR = '.openviking'

const CONFIG_LAYERS = [
  { file: 'config.json', layer: 'team' },
  { file: 'config.local.json', layer: 'local' },
]
const MAX_CONFIG_BYTES = 64 * 1024

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readLayer(workspacePath, entry, warnings) {
  const file = path.join(workspacePath, MEMORY_CONFIG_DIR, entry.file)
  let stat
  try { stat = fs.statSync(file) } catch { return null }
  if (!stat.isFile()) { warnings.push(`${entry.file} 不是普通文件，已忽略`); return null }
  if (stat.size > MAX_CONFIG_BYTES) { warnings.push(`${entry.file} 超过 ${MAX_CONFIG_BYTES} 字节，已忽略`); return null }
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) { warnings.push(`${entry.file} 不是有效 JSON（${error?.message ?? error}），已忽略`); return null }
  if (!isPlainObject(parsed)) { warnings.push(`${entry.file} 不是 JSON 对象，已忽略`); return null }
  if (parsed.version !== 1) { warnings.push(`${entry.file} 声明 version=${JSON.stringify(parsed.version)}，本插件只理解 version 1，已忽略`); return null }
  return { file, layer: entry.layer, data: parsed }
}

function pick(object, section, key) {
  return isPlainObject(object?.[section]) ? object[section][key] : undefined
}

// Diagnostic only: what the memory plugin would read for this workspace. This
// is NOT an authorization input, because the repository can rewrite these files.
export function readWorkspaceMemoryConfig(workspacePath) {
  const warnings = []
  const merged = {}
  const files = []
  for (const entry of CONFIG_LAYERS) {
    const layer = readLayer(workspacePath, entry, warnings)
    if (!layer) continue
    files.push({ file: layer.file, layer: layer.layer })
    for (const section of ['peer', 'recall']) {
      if (!isPlainObject(layer.data[section])) continue
      merged[section] = { ...(merged[section] ?? {}), ...layer.data[section] }
    }
  }
  const peerId = typeof pick(merged, 'peer', 'id') === 'string' ? merged.peer.id.trim() : ''
  const peerSource = typeof pick(merged, 'peer', 'source') === 'string' ? merged.peer.source.trim() : null
  const peerScope = pick(merged, 'recall', 'peer_scope')
  const recallEnabled = pick(merged, 'recall', 'enabled')
  return {
    workspacePath: path.resolve(workspacePath),
    files,
    peer: { id: peerId, source: peerSource },
    recall: {
      peerScope: peerScope === 'actor' || peerScope === 'all' ? peerScope : null,
      enabled: typeof recallEnabled === 'boolean' ? recallEnabled : null,
    },
    warnings,
  }
}

// A mounted service counts as PRESENT even when it cannot apply a policy: saying
// "no memory plugin" would otherwise let a recall-capable service keep running.
// Policy capability is checked when the policy is applied, and failure is fatal
// for that consultation (see consult.js).
function servicePresent(memoryService) {
  return Boolean(memoryService) && typeof memoryService === 'object'
}


// `sharedUserRootRisk` is never 'none': one user root exists per account/user,
// and #15 measured that every peer of that user can read it.
export function assessMemoryScope({ workspacePath, memoryService = null, adapterScope = undefined } = {}) {
  const config = readWorkspaceMemoryConfig(workspacePath)
  const available = servicePresent(memoryService)
  const base = {
    available,
    workspacePath: config.workspacePath,
    diagnosticPeerId: config.peer.id || null,
    diagnosticPeerSource: config.peer.source,
    diagnosticRecallPeerScope: config.recall.peerScope,
    recallEnabled: config.recall.enabled,
    configFiles: config.files,
    warnings: config.warnings,
    sharedUserRootRisk: 'cannot-rule-out',
  }
  // Workspace files may opt OUT (safe direction); they never opt IN.
  if (config.recall.enabled === false) {
    return { ...base, verdict: 'memory-disabled', policyMode: available ? 'off' : null, isolation: 'disabled', adapterRecall: false, reason: '工作区配置已关闭记忆召回（recall.enabled=false）。' }
  }
  if (adapterScope !== undefined) {
    // Operator-configured external adapter path. Recall only runs through the
    // adapter after its server-enforced probes pass; official plugin stays off.
    if (adapterScope.verdict === 'verified') {
      return {
        ...base,
        verdict: 'space-scoped-adapter',
        policyMode: available ? 'off' : null,
        adapterRecall: true,
        isolation: 'server-enforced-peer-scope',
        adapterScope: adapterScope.publicBinding ?? null,
        scopeProbes: adapterScope.probes ?? null,
        sharedUserRootRisk: 'excluded-from-recall-query',
        reason: `适配器已对实时 OpenViking 服务器核实本空间作用域（api_key 个人凭据、actor peer=${adapterScope.publicBinding?.peerId}、负向跨 peer/跨用户探针被拒绝，召回排除用户根共享记忆）。官方记忆插件策略保持 off，仅由适配器提供已核实范围的上下文。`,
      }
    }
    if (adapterScope.verdict === 'unconfigured' && !available) {
      return { ...base, verdict: 'memory-unavailable', policyMode: null, adapterRecall: false, isolation: 'unavailable', reason: '未配置外部记忆适配器且宿主未挂载记忆插件（默认关闭），普通咨询照常进行。' }
    }
    const reason = adapterScope.verdict === 'unconfigured'
      ? '未配置外部记忆适配器（默认关闭）；官方记忆插件策略设为 off，普通咨询照常进行。'
      : `外部记忆适配器当前无法提供已核实作用域：${adapterScope.reason ?? adapterScope.verdict}。普通咨询照常进行。`
    return { ...base, verdict: 'memory-degraded', policyMode: available ? 'off' : null, adapterRecall: false, isolation: 'unverified', adapterDetail: adapterScope.verdict, reason }
  }
  if (!available) {
    return { ...base, verdict: 'memory-unavailable', policyMode: null, isolation: 'unavailable', adapterRecall: false, reason: '宿主未挂载 OpenViking 记忆插件，无外部记忆入口。' }
  }
  return {
    ...base,
    verdict: 'memory-degraded',
    policyMode: 'off',
    adapterRecall: false,
    isolation: 'unverified',
    reason: '外部记忆适配器没有公开的可核实独立账户或严格作用域能力；工作区 peer.id + recall.peer_scope=actor 可由仓库自行改写，不足以证明空间隔离，且同账号用户根记忆仍可能共享。',
  }
}

// Preferred entry: a resolver is consulted for every session, including the
// owner speaking directly from the native list and after a Host restart.
export function registerMemoryPolicyResolver({ memoryService, resolve }) {
  if (!memoryService || typeof memoryService.registerPolicyResolver !== 'function') {
    return { applied: false, via: null, error: '记忆服务不支持 registerPolicyResolver' }
  }
  try {
    const dispose = memoryService.registerPolicyResolver(resolve)
    return { applied: true, via: 'registerPolicyResolver', dispose: typeof dispose === 'function' ? dispose : null }
  } catch (error) {
    return { applied: false, via: null, error: String(error?.message ?? error) }
  }
}

// Fallback entry (in-process LRU override). Never throws.
export function applyMemoryPolicy({ memoryService, sessionId, assessment }) {
  if (!assessment?.policyMode) return { applied: false, mode: 'unavailable' }
  if (!memoryService || typeof memoryService.setSessionPolicy !== 'function') return { applied: false, mode: 'degraded', error: '记忆服务不支持 setSessionPolicy' }
  try {
    const actual = memoryService.setSessionPolicy(sessionId, assessment.policyMode)
    // The plugin normalizes the mode; anything short of the required mode (or no
    // answer at all) means the policy is not in force and recall may continue.
    if (actual !== assessment.policyMode) {
      return { applied: false, mode: typeof actual === 'string' && actual !== '' ? actual : 'unknown', error: `setSessionPolicy 实际模式 ${JSON.stringify(actual)} 未达到要求的 ${assessment.policyMode}` }
    }
    return { applied: true, mode: actual }
  } catch (error) {
    return { applied: false, mode: 'degraded', error: String(error?.message ?? error) }
  }
}

export function memoryCharterText(assessment, enforcement) {
  if (assessment.verdict === 'memory-unavailable') {
    return '外部长期记忆不可用：本宿主未挂载记忆插件。普通咨询照常进行，不另建记忆系统。'
  }
  if (assessment.verdict === 'memory-disabled') {
    return '外部长期记忆已按工作区配置关闭。普通咨询照常进行。'
  }
  if (assessment.verdict === 'space-scoped-adapter' && assessment.adapterRecall === true) {
    return `外部长期记忆（已核实空间作用域）：仅通过适配器召回本空间 peer（${assessment.adapterScope?.peerId ?? '本空间'}）的记忆，已排除共享用户根记忆；上下文以 <hive-memory-context> 标记注入，需要时可调用 hive_space_memory_search（仅限本空间）。历史结论只是线索，与当前仓库文件或命令输出冲突时必须以当前仓库最新证据为准，并说明纠正了哪条旧结论。`
  }

  const applied = enforcement?.applied === true
  const how = applied ? `已通过 ${enforcement.via ?? '记忆服务'} 将负责人会话记忆策略设为 off。` : '未能写入记忆策略，已停止可能召回共享根记忆的路径。'
  return `外部长期记忆已降级：无法证明召回仅限本空间。${how}普通咨询照常进行${applied ? '' : '，但不得依赖长期记忆'}。历史结论不得当作事实，只能作为待核对的线索；与当前仓库证据冲突时以当前仓库为准。`
}

export function memoryEnvelope(assessment, enforcement) {
  return {
    isolation: assessment.isolation,
    adapterRecall: assessment.adapterRecall === true,
    verdict: assessment.verdict,
    policyMode: enforcement?.mode ?? assessment.policyMode ?? null,
    policyApplied: enforcement?.applied === true,
    policyVia: enforcement?.via ?? null,
    sharedUserRootRisk: assessment.sharedUserRootRisk,
    historicalMemoriesAreLeads: true,
    conflictRule: 'current-repo-evidence-wins',
  }
}
