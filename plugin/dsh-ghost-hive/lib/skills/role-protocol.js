// Shared, prompt-sized collaboration protocol for Hive's manager and owner roles.
// It states the routing boundary; it grants no permission and bypasses no gate.

import { MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL } from './role-names.js'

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
  const name = role === 'manager' ? MANAGER_ROLE_SKILL : role === 'owner' ? OWNER_ROLE_SKILL : null
  if (!name) throw new Error(`unknown Hive role: ${role}`)
  return `角色 Skill：${name}（按需加载；若宿主未提供该 Skill，仍按此内置职责协议执行，不改变权限或确认门禁）。`
}

export function ownerProtocolLines() {
  return [
    '负责人协议：',
    independentWork,
    '- 原始入口与按仓交办：目标/范围/排除项/原始入口随信封交付，逐单以 planReceipt 的 result 与 splitSummary 安排，送达或普通答复不算确认。',
    '- 仓内技术：' + ROLE_PROTOCOL.intraRepo,
    '- 跨仓分歧：' + ROLE_PROTOCOL.crossRepo,
    '- 用户决定：' + ROLE_PROTOCOL.userDecision,
    '- 边界：只读，不直接正式开发、不改主检出、不占正式名额；不绕过 #145 确认门禁或伪造授权。',
  ]
}

export function managerProtocolLines() {
  return [
    '主管协议：',
    independentWork,
    '- 定位：先看项目地图总览的真实仓库名与简介，按职责选仓；仅当简介不足时展开目标仓详情，读取和展开不唤醒负责人，不无故唤醒无关负责人。',
    '- 交办：以原始工单为准，按仓一次打包；每单保留目标、范围、排除项、原始入口、依赖/冲突；用户无需复述需求或逐个寻找执行会话。',
    '- 仓内技术：' + ROLE_PROTOCOL.intraRepo,
    '- 跨仓分歧：' + ROLE_PROTOCOL.crossRepo,
    '- 用户决定：' + ROLE_PROTOCOL.userDecision,
    '- 路由与建单后引导：兄弟业务仓走已绑定工作区与 Hive 工具，勿误用 Home Repo 子目录工具（work_issue / work_assign）；未显示的 Hive 操作用 hive_tools 选择对应组，下一步可用。本轮新建工单回执不自动授权，若规划仍为只读讨论或待开工，勿重复只读规划，直接给出一条带完整 owner/repo#N 的最直接指令交用户确认。',
    '- 门禁：严格遵守待确认业务变更、授权与原范围，不绕过 #145 或人工审批；聊天声明不替代回执。',
  ]
}
