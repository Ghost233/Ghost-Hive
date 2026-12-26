// Role Skill loading for Hive read-only supervision and independent diagnosis.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

export const ROLE_SKILLS = Object.freeze({
  supervisor: 'hive-supervisor',
  diagnostician: 'hive-sol-diagnostician',
})

const SKILL_ROOT = fileURLToPath(new URL('../skills/', import.meta.url))
const cache = new Map()

export function loadRoleSkill(role) {
  const name = ROLE_SKILLS[role]
  if (!name) throw new Error('dsh-ghost-hive: unknown role skill: ' + String(role))
  if (!cache.has(role)) cache.set(role, fs.readFileSync(SKILL_ROOT + name + '/SKILL.md', 'utf8').trim())
  return cache.get(role)
}

export function roleSkillPrompt(role) {
  return `[HIVE-ROLE-SKILL ${ROLE_SKILLS[role]}]
${loadRoleSkill(role)}`
}

export default { ROLE_SKILLS, loadRoleSkill, roleSkillPrompt }
