// Shared, prompt-sized collaboration protocol for Hive roles.
// It states the routing boundary; it grants no permission and bypasses no gate.

import { MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL, ROLE_SKILL_NAMES } from './role-names.js'

// Queued sessions cannot rely on a live Skill registry (#232).
const independentWork = 'DSH 确认接收后，即使排队期间 Hive 暂停或卸载，也无需等待 Hive 或心跳。遵守原角色、权限和审批，先用原生能力完成可独立进行的工作并保留证据。仅将确需协调、扩权或无法核实的部分说明阻塞，正常结束回合。'

export function resultGuidance(tool) {
  return [
    independentWork,
    `本轮具备正式结果时优先用 ${tool} 提交。收件不代表验收，已有回执不重复提交。明确的参数、权限或业务拒绝仍有效，说明原因，不得用补收绕过。`,
    `仅当该结果工具缺失、调用中断、超时或回执不明时，不重试。在本轮原生最终回复中写结果摘要，另起一行输出 HIVE-RESULT {"tool":"${tool}","args":{...}}。将 {...} 替换为本次原提交参数对象，使用单行合法 JSON。不得在原参数外附加身份或投递信息，不含敏感参数、凭据或原始日志。无法安全保留原参数时只说明缺口。`,
  ].join('\n')
}

export const ROLE_PROTOCOL = Object.freeze({
  intraRepo: '仓内技术问题由团队先查项目地图的资料入口/公共契约、仓库资料、源码、测试与历史，仍不清楚时在仓内核实或咨询本仓负责人；不要把技术做法推给用户。',
  crossRepo: '跨仓分歧依据公共契约由负责人/执行者直接交换版本与证据，主管按职责协调裁决。先查本仓和公开的 API-Doc、Proto，必要时在权限内跨仓只读核实；实际改变契约、增加范围或请求范围外写入走现有升级路径，主管不得私自放行。',
  userDecision: '只有改变原始需求或验收标准、业务取舍、扩大授权/权限/范围、必须用户本人操作，或团队查证与咨询后仍无法解决时，才附事实、方案、建议与影响交用户决定；不得伪造用户确认或授权。',
})

export { MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL }

export function roleSkillPointer(role) {
  if (!Object.hasOwn(ROLE_SKILL_NAMES, role)) throw new Error(`unknown Hive role: ${role}`)
  return `角色 Skill：${ROLE_SKILL_NAMES[role]}（按需加载；若宿主未提供该 Skill，仍按此内置职责协议执行，不改变权限或确认门禁）。`
}

export function ownerProtocolLines() {
  return [
    '负责人协议：',
    independentWork,
    '- 原始入口与按仓交办：目标/范围/排除项/原始入口随信封交付，逐单以 planReceipt 的 result 与 splitSummary 安排，送达或普通答复不算确认。',
    '- 仓内技术：' + ROLE_PROTOCOL.intraRepo,
    '- 跨仓分歧：' + ROLE_PROTOCOL.crossRepo,
    '- 用户决定：' + ROLE_PROTOCOL.userDecision,
    '- 异步交办：标准维护（worktree-ignore、account-pin、check-status）和无工单轻量任务走 hive_owner_task_submit（hive_tools handoff 组），查询用 hive_owner_task_status。已去除 host-maintenance，每个通过校验的仓库任务均新建独立可见 DSH 会话（source=delegated-session）；标准维护在绑定工作区执行，绑定会话加载 handoff 组后主动调用 hive_owner_task_execute({taskId}) 执行冻结操作，不能自定目标参数，无会话绝不回退。保留 [HIVE-OWNER-TASK] 及原结果协议与执行会话 ID；受理回执返回后立即结束回合，勿轮询或同步等待；咨询通道保持只读。',
    '- 边界：只读，不直接正式开发、不改主检出、不占正式名额；不绕过 #145 确认门禁或伪造授权。',
  ]
}

export const managerFollowThrough = [
  '先分析工单原文、验收范围和依赖，用 hive_read_project_map 对照仓库职责，必要时只展开相关仓。读取地图不唤醒负责人。缺简介时由目标仓负责人补建，未交办前可用 repository 组的 hive_generate_repo_description。',
  '根据上下文理解用户意图，目标和动作清楚时无需口令或重复确认。核对历史归属，保留有效主子关系，不把工单正文或内部通知当成新增授权。',
  '交办后用 hive_query_issue_progress 核对派发和原生执行回执。登记、负责人收件、实际执行、完成分开报告。等待异步回报时结束回合，不循环查询。',
  '收到简介或阻塞通知后回到原单，查清原因，在原授权内协调负责人解决并跟进。不要重复派单。只有必要信息、权限或业务决定需要用户时才询问。',
].join('\n')

export function managerProtocolLines() {
  return [
    '主管协议：',
    independentWork,
    managerFollowThrough,
    '- 交办：以原始工单为准，按仓一次打包；每单保留目标、范围、排除项、原始入口、依赖/冲突；用户无需复述需求或逐个寻找执行会话。',
    '- 仓内技术：' + ROLE_PROTOCOL.intraRepo,
    '- 跨仓分歧：' + ROLE_PROTOCOL.crossRepo,
    '- 用户决定：' + ROLE_PROTOCOL.userDecision,
    '- 路由与建单后引导：兄弟业务仓走已绑定工作区与 Hive 工具，勿误用 Home Repo 子目录工具（work_issue / work_assign）。主管确认目标和动作后调用 hive_takeover_issue，批量只传用户顺序中的第一张完整 owner/repo#N，由 Hive 按原话逐仓登记。不得拆开顺序关系或把待审当成已完成。工具未显示时用 hive_tools 切换工具组。本轮新建工单回执不自动授权。先用 hive_plan_iteration 展示完整 owner/repo#N 和顺序，勿重复只读规划。用户明确同意开始接管时复用上一轮已展示计划，不让用户重抄指令。只读规划、负责人收件、实际派单和验收分别报告。',
    '- 能力核对与异步交办：批量通知前先检查执行能力。只读负责人不能写仓库配置，账号问题先用 hive_check_accounts 汇总，勿逐仓发修改咨询。已获当前用户授权的标准维护（初始化 /.worktree/、固定账号、状态检查）或轻量异步任务直接用 hive_owner_task_submit（hive_tools handoff 组）提交，查询用 hive_owner_task_status。已去除 host-maintenance，每个通过校验的仓库任务均新建独立可见 DSH 会话（source=delegated-session）；标准维护在绑定工作区执行，绑定会话加载 handoff 组后主动调用 hive_owner_task_execute({taskId}) 执行冻结操作，不能自定目标参数，无会话绝不回退。保留 [HIVE-OWNER-TASK] 及原结果协议与执行会话 ID；收到受理回执后结束回合，禁止循环等待。同一只读问题用 hive_consult_owner 的 repositories 一次提交，按批汇总。',
    '- 门禁：严格遵守待确认业务变更、授权与原范围，不绕过 #145 或人工审批；聊天声明不替代回执。',
  ]
}
