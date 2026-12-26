// Owner-facing role wiring (#205): charter refresh and per-repo handoff prompt.

import { OWNER_ROLE_SKILL, roleSkillPointer, ownerProtocolLines } from '../skills/role-protocol.js'

export { OWNER_ROLE_SKILL }

// Bump when the role wiring must be re-injected into an existing owner session
// even when the owner profile revision did not change.
export const OWNER_ROLE_GUIDANCE_VERSION = 3

export function ownerRolePointer() {
  return roleSkillPointer('owner')
}

export function ownerCharterRoleLines() {
  return [
    ownerRolePointer(),
    '按仓交办：[HIVE-PLAN-HANDOFF] 已随信封携带每张工单的目标、范围、排除项与原始入口；直接从原单核对并逐单安排，无需用户复述或寻找执行会话。',
    ...ownerProtocolLines(),
  ]
}

export function ownerHandoffRoleLines() {
  return [
    ownerRolePointer(),
    '请按 `hive-repo-owner` 角色 Skill 逐单安排本仓工单：下面是本仓原始入口、目标、范围（验收条件）和排除项；不要要求用户重新叙述，也不要自行越过原始范围或确认门禁。',
    ...ownerProtocolLines(),
  ]
}
