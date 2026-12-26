// Manager-facing role wiring (#205). Kept prompt-sized so a manager can follow
// the boundaries even when the richer native role Skill is not installed.

import { MANAGER_ROLE_SKILL, roleSkillPointer, managerProtocolLines } from '../skills/role-protocol.js'

export { MANAGER_ROLE_SKILL }

export const MANAGER_ROLE_GUIDANCE_VERSION = 1

export function managerRolePointer() {
  return roleSkillPointer('manager')
}

export function managerPlanRoleGuidance() {
  return {
    role: 'manager',
    skill: MANAGER_ROLE_SKILL,
    version: MANAGER_ROLE_GUIDANCE_VERSION,
    pointer: managerRolePointer(),
    protocol: managerProtocolLines(),
  }
}

/** Inline guidance appended to project-map rendering (overview or one expanded repo). */
export function managerProjectMapGuidance({ expanded = false } = {}) {
  return expanded
    ? [managerRolePointer(), '已按需展开单个目标仓；只用这些职责、边界、公共契约与资料入口判断归属和交办，不据此修改原工单范围或授权。']
    : [managerRolePointer(), '先用真实仓库名与简介定位仓库；只有简介不足时才传 repository 展开目标仓，读取/展开不唤醒负责人。确认归属后再按仓交办，每单带目标、范围、排除项与原始入口。']
}

export function managerPlanRoleLines() {
  return [managerRolePointer(), ...managerProtocolLines()]
}
