// Ghost Hive T53b local degradation (#72): pure impact/remedy formatting and
// bounded supervision model probe. Read-only: this module never writes stores,
// never spawns processes and never gates unrelated actions.

import { nextWithSignal } from './supervisor.js'

const LABELS = {
  externalSkills: '外部技能',
  githubAuth: 'GitHub 授权',
  executionModel: '执行模型',
  workspace: '工作区',
  supervision: '监督',
  memory: '外部记忆',
}

function rollupSpaceStatus(entries) {
  if (!entries.length) return 'ok'
  const bad = entries.filter(entry => entry.status === 'unavailable' || entry.status === 'degraded').length
  if (bad === 0) return entries.some(entry => entry.status === 'unknown') ? 'unknown' : 'ok'
  return bad === entries.length ? 'unavailable' : 'degraded'
}

function buildExternalSkills(input = {}) {
  const servicePresent = Boolean(input.available)
  const skillCount = Number.isSafeInteger(input.skillCount) ? input.skillCount : null
  if (!servicePresent) {
    return {
      id: 'externalSkills',
      label: LABELS.externalSkills,
      status: 'unavailable',
      optional: false,
      required: false,
      available: false,
      skillCount: null,
      affectedActions: ['外部技能检索与加载', 'DSH 原生会话创建/恢复（平台级影响：原生预设 skill-filesystem 与 tool-skill 声明 inject=["skills"]，skills 服务缺失时原生会话引导在 DSH 平台层失败，并非 Hive 门禁）'],
      unaffectedActions: ['空间绑定记录快照（snapshot）', '任务看板读取（board）', '模型目录读取与设置查看'],
      impact: '宿主 skills 服务被移除/禁用：超出“仅缺外部技能内容”的范围——DSH 原生预设的 skill-filesystem/tool-skill 等待 skills 服务，原生会话创建/恢复会在平台层报 waiting for skills，两个空间的原生执行会话都受影响；Hive 未添加任何技能门禁。',
      remedy: '在宿主 Cordis 配置中恢复 skill（@deepseek-ai/dsh-skill）行并重启宿主。若只是想停用外部技能内容，不要删除 skill 服务本身，改用空技能目录或关闭上游技能来源（upstream-skills）。',
      detail: '宿主 skills 服务未挂载（ctx.get("skills") 为空）；原生会话引导依赖该服务的边界由隔离 Host 实测记录',
      spaces: [],
    }
  }
  return {
    id: 'externalSkills',
    label: LABELS.externalSkills,
    status: 'ok',
    optional: true,
    required: false,
    available: true,
    skillCount,
    affectedActions: skillCount === 0 ? ['外部技能包内容的使用（当前 0 个可见技能；Hive 不依赖）'] : [],
    unaffectedActions: ['接管 GitHub 工单', '就绪队列与进度查询', '工作树准备与执行派单', '原生模型回合执行', '任务看板与空间设置'],
    impact: skillCount === 0
      ? '当前未安装/未发现外部技能内容（skills 服务正常，可见技能 0 个）。外部技能为可选项（Hive 声明 externalSkillsRequired=false），接管、派单与原生执行均不受限制。'
      : 'skills 服务可用（当前可见技能 ' + (skillCount ?? '若干') + ' 个）；外部技能为可选项，即使为空 Hive 核心流程也不受限制。',
    remedy: '无需修复（外部技能为可选项）。如需外部技能包，放入已登记的技能目录或开启上游技能来源后点击重新检查；请勿直接禁用根 skill 服务，原生预设的 skill-filesystem/tool-skill 依赖它。',
    detail: '宿主 skills 服务已挂载，当前目录可见技能 ' + (skillCount === null ? '未读取' : skillCount) + ' 个',
    spaces: [],
  }
}

function buildGithubAuth(entries) {
  const status = rollupSpaceStatus(entries)
  return {
    id: 'githubAuth',
    label: LABELS.githubAuth,
    status,
    optional: false,
    required: true,
    affectedActions: ['需要实时 GitHub 认证的绑定核验（inspectWorkspace/bindWorkspace）', '工单只读查询与正式接管（readGitHubIssue，认证失效时报 ISSUE_READ_FAILED）'],
    unaffectedActions: ['查看已保存的空间列表与绑定记录（snapshot）', '查看任务看板（board）', 'GitHub 授权正常的其他空间接管与派单', '本地已持久化接管记录的读取'],
    impact: status === 'ok'
      ? '当前已绑定仓库的只读 GitHub 认证均通过实时核对。'
      : '仅 GitHub 认证失效的空间仓库无法完成新的只读工单查询/接管与绑定核验；已保存的空间与看板仍可读，GitHub 授权正常的空间继续正常接管与执行。',
    remedy: '在宿主环境完成只读 gh auth login，或为对应仓库配置受支持的凭据路由（!env GH_CONFIG_DIR=... gh auth git-credential），确保只读 gh 可调用后点击重新检查；请勿把 token 写入仓库配置。',
    detail: entries.length === 0 ? '尚未绑定仓库' : `${entries.filter(e => e.status === 'ok').length}/${entries.length} 个绑定仓库通过只读认证`,
    spaces: entries,
  }
}

function buildExecutionModel(entries) {
  const status = rollupSpaceStatus(entries)
  return {
    id: 'executionModel',
    label: LABELS.executionModel,
    status,
    optional: false,
    required: true,
    affectedActions: ['执行模型不可用空间的执行派单模型调用与回合执行', '将不在宿主目录中的模型配置为角色的新选择（报 MODEL_UNAVAILABLE）'],
    unaffectedActions: ['已接管工单的范围与记录查看', '任务看板与空间列表', '执行模型可用空间的原生执行会话与派单', '在模型目录中选择其他可用模型（hive_configure_model）'],
    impact: status === 'ok'
      ? '各空间执行角色解析到的模型均在宿主可用目录中（或未单独指定而使用宿主默认）。'
      : '仅执行模型失效的空间在派单回合模型调用处失败；其已接管记录、任务板和其他空间的执行派单不受影响，可在设置中改选可用模型恢复。',
    remedy: '在设置或调用 hive_configure_model 为该空间/仓库重新选择宿主模型目录中可用的 provider/model；若 provider 整体被移除，先在宿主模型配置中恢复 provider 再改选。',
    detail: entries.length === 0 ? '尚无绑定仓库的执行模型配置' : `${entries.filter(e => e.status === 'ok').length}/${entries.length} 个空间执行模型可用`,
    spaces: entries,
  }
}

function buildWorkspace(entries) {
  const status = rollupSpaceStatus(entries)
  return {
    id: 'workspace',
    label: LABELS.workspace,
    status,
    optional: false,
    required: true,
    affectedActions: ['工作区缺失空间的工单工作树准备与派单（目录缺失报 ENOENT/preparation-failed 并释放名额，非 Git 根目录报 WORKSPACE_NOT_ROOT）', '依赖该工作区归属的原生会话绑定校验'],
    unaffectedActions: ['空间绑定记录的持久化快照（snapshot 仍列出该空间）', '任务看板查看', '工作区正常空间的工作树准备、接管与执行'],
    impact: status === 'ok'
      ? '所有绑定工作区均已登记在原生工作区注册表且目录与 Git 标记存在。'
      : '仅工作区目录丢失或未登记的空间无法准备工单工作树与派单；绑定信息仍保留在快照中，其他空间可正常使用。',
    remedy: '恢复绑定路径下的本地 Git 仓库目录，或在原生侧重新登记该目录后，在空间设置中使用已有开发分支重新绑定（hive_bind_workspace）。',
    detail: entries.length === 0 ? '尚无绑定工作区' : `${entries.filter(e => e.status === 'ok').length}/${entries.length} 个绑定工作区可用`,
    spaces: entries,
  }
}

function buildSupervision(input = {}) {
  const state = input.state ?? 'unavailable'
  const status = state === 'ok' ? 'ok' : state === 'disabled' ? 'disabled' : 'unavailable'
  return {
    id: 'supervision',
    label: LABELS.supervision,
    status,
    optional: true,
    required: false,
    affectedActions: status === 'ok' ? [] : ['本地监督建议生成、进度复核与监督恢复跟踪（superviseIssue）'],
    unaffectedActions: ['正式接管工单', '执行派单与原生模型回合（基础执行）', '任务看板（board 的 supervision 字段独立报告）', '工作树准备与空间管理'],
    impact: status === 'ok'
      ? '监督模型实时流式探测可用，监督建议路径可工作；监督本身也不是基础执行的前置门禁。'
      : status === 'disabled'
        ? '监督被显式关闭：只跳过监督建议与复核（superviseIssue 返回 disabled），不阻断任何空间的基础执行。'
        : '监督模型不可用或探测失败：仅监督调用返回 unavailable（不抛出阻断异常），基础接管、派单与原生模型回合照常执行。',
    remedy: status === 'disabled'
      ? '如需开启监督，将监督配置 enabled 设为 true 并配置可用监督模型；不开启也不影响基础执行。'
      : '如需本地监督，检查并配置可用的监督模型 provider/model 与端点凭据后重新检查；若不需要监督可保持关闭或忽略，基础执行不依赖监督。',
    detail: input.detail ?? '未提供监督状态',
    spaces: [],
  }
}

const MEMORY_STATE_LABELS = {
  verified: '已核实（空间作用域）',
  'not-checked': '未检查',
  offline: '离线',
  unconfigured: '未配置',
  'service-absent': '外部服务缺席',
  unverified: '未核实（降级）',
  'disabled-by-config': '已关闭（工作区配置）',
}

function memoryRemedyFor(memoryState, pluginPresent) {
  switch (memoryState) {
    case 'verified':
      return '无需修复：适配器服务端凭据与隔离探针均已通过。若需关闭，可将 memoryAdapter.enabled 设为 false 或在仓库 .openviking 配置 recall.enabled=false。'
    case 'not-checked':
      return '尚未有该空间的记忆尝试记录。需要核实作用域时发起一次负责人咨询（或调用 hive_space_memory_search 触发检查）后再点重新检查；只读诊断不会主动开通账户、发探针或召回。'
    case 'offline':
      return '检查 OpenViking 服务进程、端口与 memoryAdapter.endpoint/adminKey（个人凭据）是否恢复可达；服务恢复后发起一次负责人咨询或记忆检索完成重新核实，再点重新检查。断连期间无需停业务。'
    case 'unconfigured':
      return '无需记忆可保持默认关闭；如需已核实的跨次记忆，在插件 overlay 配置 memoryAdapter: { endpoint, adminKey }（指向 api_key 模式 OpenViking）后重启宿主。'
    case 'service-absent':
      return pluginPresent
        ? '如需已核实记忆，恢复 memoryAdapter 配置并重启宿主，再发起一次咨询或检索核实；不需要记忆可保持关闭。'
        : '如需外部记忆，重新挂载官方 OpenViking 记忆插件或恢复 memoryAdapter 配置并重启宿主；不需要记忆可忽略，Hive 不会另建替代记忆库。'
    case 'unverified':
      return '将 OpenViking 服务切换为强制 api_key 隔离的服务端模式并确认个人 key 有效（当前服务未拒绝跨 peer/跨用户负向探针），然后发起一次咨询或检索重新核实。'
    case 'disabled-by-config':
      return '工作区配置主动关闭（安全 opt-out）。如需恢复记忆，移除 .openviking/config*.json 中的 recall.enabled=false，并确保 memoryAdapter 已核实后再重新检查。'
    default:
      return '检查 memoryAdapter 配置与外部 OpenViking 服务状态。'
  }
}

function classifySpaceMemory(entry, adapterConfigured, pluginPresent) {
  const assessment = entry.assessment ?? {}
  const ls = entry.lastStatus ?? null
  const ledger = entry.ledger ?? null
  const inMemory = entry.inMemory ?? null
  const base = {
    spaceId: entry.spaceId,
    spaceName: entry.spaceName,
    repoKey: entry.repoKey ?? null,
    workspaceId: entry.workspaceId ?? null,
    diagnosticPeerId: assessment.diagnosticPeerId ?? null,
    diagnosticRecallPeerScope: assessment.diagnosticRecallPeerScope ?? null,
    recallEnabled: assessment.recallEnabled ?? null,
  }
  if (assessment.verdict === 'memory-disabled' || assessment.recallEnabled === false) {
    return {
      ...base,
      memoryState: 'disabled-by-config',
      status: 'disabled',
      stateLabel: MEMORY_STATE_LABELS['disabled-by-config'],
      policyMode: assessment.policyMode ?? (pluginPresent ? 'off' : null),
      adapterRecall: false,
      sharedUserRootRisk: 'cannot-rule-out',
      attemptAt: ledger?.at ?? null,
      detail: '工作区 .openviking 配置 recall.enabled=false，已显式关闭长期记忆召回（安全 opt-out）。',
      remedy: memoryRemedyFor('disabled-by-config', pluginPresent),
    }
  }
  const lastRecall = inMemory?.lastRecall ?? null
  let memoryState, status, attemptAt = ls?.at ?? ledger?.at ?? null, stateReason = ''
  const probes = ls?.probes ?? ledger?.scopeProbes ?? null
  let adapterScope = ledger?.adapterScope ?? null
  if (!adapterConfigured) {
    if (!ls && !ledger && !inMemory) {
      memoryState = 'unconfigured'
      status = 'disabled'
      stateReason = pluginPresent
        ? '未配置外部记忆适配器（默认关闭）；已挂载官方记忆插件，负责人会话官方策略固定为 off，不召回共享用户根。'
        : '未配置外部记忆适配器且宿主未挂载官方记忆插件（无外部记忆入口的默认关闭态）；无外部记忆召回。'
    } else {
      memoryState = 'service-absent'
      status = pluginPresent ? 'degraded' : 'unavailable'
      stateReason = pluginPresent
        ? `外部服务缺席/已停用：memoryAdapter 当前未配置或已禁用（lastStatus=${ls?.state ?? 'none'}，ledger=${ledger?.verdict ?? 'none'}）；适配器召回已关闭，官方策略固定为 off。`
        : `外部服务缺席：memoryAdapter 当前未配置/已禁用且官方记忆插件未挂载（上次状态 lastStatus=${ls?.state ?? 'none'}，ledger=${ledger?.verdict ?? 'none'}）。`
    }
  } else if (ls?.state === 'unavailable' || (ls?.state === 'verified' && lastRecall && lastRecall.ok === false && Date.parse(lastRecall.at) > (Date.parse(ls.at) || 0))) {
    memoryState = 'offline'
    status = 'unavailable'
    attemptAt = lastRecall && lastRecall.ok === false && ls?.state !== 'unavailable' ? lastRecall.at : ls?.at
    stateReason = `离线：OpenViking 服务不可达或鉴权/绑定读取失败（${ls?.reason ?? lastRecall?.reason ?? '连接失败'}）。普通咨询不注入召回并照常进行。`
  } else if (ls?.state === 'unverified') {
    memoryState = 'unverified'
    status = 'degraded'
    stateReason = `作用域探针未通过（HTTP own=${probes?.own ?? '?'} crossPeer=${probes?.crossPeer ?? '?'} crossUser=${probes?.crossUserWithSpoofedHeaders ?? '?'}）：${ls.reason ?? '服务器未强制空间隔离'}。召回保持关闭。`
  } else if (ls?.state === 'verified' || (!ls && ledger?.verdict === 'space-scoped-adapter' && ledger?.adapterRecall === true)) {
    memoryState = 'verified'
    status = 'ok'
    attemptAt = ls?.at ?? ledger?.at ?? null
    adapterScope = adapterScope ?? (ls ? { peerId: ls.peerId, accountId: ls.accountId, userId: ls.userId } : null)
    stateReason = `已核实：api_key 个人凭据绑定 (account=${adapterScope?.accountId ?? ls?.accountId ?? '?'}, user=${adapterScope?.userId ?? ls?.userId ?? '?'}, peer=${adapterScope?.peerId ?? '?'})，peer_scope=actor 且 exclude_uris 排除共享用户根；官方 openvikingMemory 策略保持 off。`
  } else if (!ls && ledger) {
    memoryState = ledger.verdict === 'memory-unavailable' ? 'service-absent' : 'unverified'
    status = memoryState === 'service-absent' ? (pluginPresent ? 'degraded' : 'unavailable') : 'degraded'
    stateReason = ledger.reason ?? '最近一次咨询记忆评估未核实适配器作用域，召回保持关闭。'
  } else {
    memoryState = 'not-checked'
    status = 'unknown'
    attemptAt = null
    stateReason = '未检查：适配器已配置，但该空间还没有任何核实或召回尝试记录；诊断只读取已有尝试事实，不主动初始化账户或发请求。'
  }
  return {
    ...base,
    memoryState,
    status,
    stateLabel: MEMORY_STATE_LABELS[memoryState],
    policyMode: pluginPresent ? 'off' : null,
    adapterRecall: memoryState === 'verified',
    isolation: memoryState === 'verified' ? 'server-enforced-peer-scope' : 'unverified',
    sharedUserRootRisk: memoryState === 'verified' ? 'excluded-from-recall-query' : 'cannot-rule-out',
    attemptAt: attemptAt ?? null,
    probes,
    detail: `[${MEMORY_STATE_LABELS[memoryState]}] ${stateReason}`,
    remedy: memoryRemedyFor(memoryState, pluginPresent),
  }
}

function rollupMemoryStatus(entries) {
  if (!entries.length) return 'disabled'
  if (entries.every(entry => entry.status === 'disabled')) return 'disabled'
  const active = entries.filter(entry => entry.status !== 'disabled')
  if (active.every(entry => entry.status === 'ok')) return 'ok'
  if (active.every(entry => entry.status === 'unavailable')) return 'unavailable'
  if (active.every(entry => entry.status === 'unknown')) return 'unknown'
  return 'degraded'
}

function buildMemory(input = {}) {
  const adapterConfigured = input.adapterConfigured === true
  const pluginPresent = input.pluginPresent === true
  const spaces = (input.spaces ?? []).map(entry => classifySpaceMemory(entry, adapterConfigured, pluginPresent))
  const status = rollupMemoryStatus(spaces)
  const affected = status === 'ok'
    ? []
    : ['已核实空间作用域的长期记忆召回（<hive-memory-context> 注入）', 'hive_space_memory_search 已核实记忆检索（降级/离线时返回不可用原因，不返回共享根内容）']
  const policyCaveat = pluginPresent
    ? '官方 openvikingMemory 在负责人会话上的策略固定为 off（官方策略若无法固定为 off，该次负责人咨询按 #32 报 MEMORY_POLICY_UNAVAILABLE 失败关闭以防共享根召回，不影响其他空间与基础执行）。'
    : '当前未挂载官方记忆插件，不存在官方插件自动注入共享根上下文的路径。'
  const impact = status === 'ok'
    ? '各空间记忆均处于已核实空间作用域（个人 key 绑定、peer_scope=actor、排除共享用户根、官方插件策略 off）或已按配置安全关闭；跨空间共享根不会被召回。'
    : `外部记忆状态分布：${spaces.length ? spaces.map(s => `${s.spaceName}：${s.stateLabel}`).join('；') : '无已绑定空间'}。仅上述长期记忆召回/记忆检索受限或关闭，普通负责人咨询在无记忆上下文时照常送达与回投。Hive 不自建替代记忆库，仓库内 peer.id/peer_scope 配置从不作为授权依据。${policyCaveat}`
  const remedies = [...new Set(spaces.filter(s => s.memoryState !== 'verified' && s.memoryState !== 'disabled-by-config').map(s => s.remedy))]
  const remedy = status === 'ok'
    ? '无需修复（已核实作用域由服务端凭据强制；如需关闭可设 memoryAdapter.enabled=false 或工作区 recall.enabled=false）。'
    : remedies.length ? remedies.join(' ') : '无需修复（记忆按工作区配置关闭，普通咨询照常）。'
  const detail = `适配器${adapterConfigured ? '已配置' : '未配置/未启用'}，官方记忆插件${pluginPresent ? '已挂载（负责人策略 off）' : '未挂载'}；诊断仅读取本地配置、lastStatus 缓存与已持久化评估记录，未初始化账户、未调模型、未发起检索召回。`
  return {
    id: 'memory',
    label: LABELS.memory,
    status,
    optional: true,
    required: false,
    adapterConfigured,
    pluginPresent,
    affectedActions: affected,
    unaffectedActions: ['无长期记忆时的普通负责人咨询与答复回投', '正式工单接管与进度查看', '执行派单与原生模型回合执行', '任务看板与空间绑定快照查看'],
    impact,
    remedy,
    detail,
    spaces,
  }
}

export function buildCapabilityDiagnostics({ checkedAt, externalSkills, githubAuth = [], executionModel = [], workspace = [], supervision, memory } = {}) {
  const capabilities = [
    buildExternalSkills(externalSkills),
    buildGithubAuth(githubAuth),
    buildExecutionModel(executionModel),
    buildWorkspace(workspace),
    buildSupervision(supervision),
    buildMemory(memory),
  ]
  const degraded = capabilities.filter(item => item.status !== 'ok' && item.status !== 'disabled')
  const overall = degraded.length === 0 ? 'ok' : 'degraded'
  const summary = degraded.length === 0
    ? '外部技能、GitHub 授权、执行模型、工作区、监督与外部记忆当前检查均正常（监督或记忆关闭亦不影响基础执行与普通咨询）。'
    : `受影响能力：${degraded.map(item => item.label).join('、')}。各项影响范围与修复办法见下，未列出的能力及空间不受限制。`
  return { version: 1, checkedAt: checkedAt ?? new Date().toISOString(), overall, summary, capabilities }
}

/** Bounded read-only live ping of the configured supervision model via Host llm.stream. */
export async function checkSupervisionModel(llm, { provider, model, timeoutMs = 8000 } = {}) {
  if (!llm || typeof llm.stream !== 'function') return { ok: false, error: '宿主 llm 流式服务不可用', code: 'llm-unavailable' }
  const ms = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000
  const timeout = AbortSignal.timeout(ms)
  let iterator = null
  try {
    const stream = llm.stream({
      provider,
      model,
      system: 'You are a read-only capability health check. Reply with OK only.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK for capability health check.' }] }],
      signal: timeout,
    })
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return { ok: false, error: '监督模型未返回异步流', code: 'invalid-response' }
    iterator = stream[Symbol.asyncIterator]()
    let text = ''
    while (true) {
      const { value, done } = await nextWithSignal(iterator, timeout)
      if (done) break
      if (value?.type === 'text-delta' && typeof value.text === 'string') text = (text + value.text).trimStart().slice(0, 80)
      else if (value?.type === 'finish' && value.reason?.kind === 'error') {
        const failure = value.reason.failure
        return { ok: false, error: String(failure?.message ?? failure?.code ?? 'model stream failed').slice(0, 300), code: failure?.code ?? 'llm-error' }
      } else if (value?.type === 'finish' && value.reason?.kind === 'aborted') {
        return { ok: false, error: 'model stream aborted', code: 'aborted' }
      }
    }
    const trimmed = text.trim()
    if (!trimmed) return { ok: false, error: '监督模型返回空响应', code: 'invalid-response' }
    return { ok: true, sample: trimmed.slice(0, 80) }
  } catch (error) {
    if (timeout.aborted) return { ok: false, error: '监督模型探测超时', code: 'timeout' }
    return { ok: false, error: String(error?.message ?? error).slice(0, 300), code: error?.code ?? null }
  } finally {
    if (iterator && typeof iterator.return === 'function') {
      try { void Promise.resolve(iterator.return()).catch(() => {}) } catch { /* already closed */ }
    }
  }
}
