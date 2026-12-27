// Shared, prompt-sized collaboration protocol for Hive's manager and owner roles.
// It states the routing boundary; it grants no permission and bypasses no gate.

import { MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL } from './role-names.js'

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
    '- 定位：先看项目地图总览的真实仓库名与简介，按职责选仓；仅当简介不足时展开目标仓详情，读取和展开不唤醒负责人，不无故唤醒无关负责人。',
    '- 交办：以原始工单为准，按仓一次打包；每单保留目标、范围、排除项、原始入口、依赖/冲突；用户无需复述需求或逐个寻找执行会话。',
    '- 仓内技术：' + ROLE_PROTOCOL.intraRepo,
    '- 跨仓分歧：' + ROLE_PROTOCOL.crossRepo,
    '- 用户决定：' + ROLE_PROTOCOL.userDecision,
    '- 门禁：严格遵守待确认业务变更、授权与原范围，不绕过 #145 或人工审批；聊天声明不替代回执。',
  ]
}
