// Native DSH runtime skills for Hive management and review roles.
// The Skill files ship with the plugin; registration uses ctx.skills.register()
// so native catalogs, on-demand loading, invocation policy and disposal apply.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROLE_SKILL_NAMES, MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL, REVIEWER_ROLE_SKILL } from './role-names.js'
import { installRuntimeSkills } from './runtime-skill-installer.js'

const SKILLS_ROOT = fileURLToPath(new URL('../../skills/', import.meta.url))

const ROLE_META = Object.freeze({
  manager: Object.freeze({
    dir: 'hive-manager',
    description: 'Ghost Hive 项目主管（空间总管）角色指引：按项目地图定位仓库、按需读取详情，按仓交办目标、范围、排除项与原始入口，并区分团队协作与用户决定。',
    whenToUse: '当你担任 Hive 空间主管，需要定位仓库、读取项目地图、制定按仓交办计划或协调跨仓分歧时加载。',
  }),
  owner: Object.freeze({
    dir: 'hive-repo-owner',
    description: 'Ghost Hive 仓库负责人角色指引：从原始入口逐单安排，按协议回复咨询与 planReceipt，仓内技术问题先查证/咨询，只在变更需求或扩权时提交用户。',
    whenToUse: '当你作为 Hive 仓库负责人收到按仓交办、仓库说明请求或咨询，需要安排工单、答复或协调跨仓分歧时加载。',
  }),
  reviewer: Object.freeze({
    dir: REVIEWER_ROLE_SKILL,
    description: 'Ghost Hive 主审角色指引：组织固定候选的独立审查，核实并合并意见，统一提交一轮结论。',
    whenToUse: '当你是审查简报指定的主审，需独立审查固定候选或组织需求、代码专项检查时加载。',
  }),
})

export { ROLE_SKILL_NAMES, MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL, REVIEWER_ROLE_SKILL, SKILLS_ROOT }

/** Build native SkillRegistration objects from the packaged markdown files. */
export function loadRoleSkills({ root = SKILLS_ROOT } = {}) {
  const list = []
  for (const [role, meta] of Object.entries(ROLE_META)) {
    const file = path.join(root, meta.dir, 'SKILL.md')
    const content = fs.readFileSync(file, 'utf8')
    if (!content.trim()) throw new Error(`Hive role skill is empty: ${file}`)
    list.push({
      name: ROLE_SKILL_NAMES[role],
      description: meta.description,
      whenToUse: meta.whenToUse,
      content,
      path: file,
      source: 'bundled',
      resourceBase: { kind: 'directory', path: path.dirname(file) },
      invocation: { modelInvocable: true, userInvocable: true },
    })
  }
  return list
}

/** Register loaded role skills into a native skill registry. Returns exact disposers. */
export function registerRoleSkills(skills, { root = SKILLS_ROOT, logger = null, entries = loadRoleSkills({ root }) } = {}) {
  if (!skills || typeof skills.register !== 'function') throw new Error('native skills service is unavailable')
  const disposers = []
  for (const skill of entries) {
    try {
      const dispose = skills.register(skill)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      logger?.warn?.('dsh-ghost-hive: role skill registration failed: ' + String(error?.message ?? error))
    }
  }
  return disposers
}

/**
 * Bind role skills to the plugin's native Cordis context. Supports both a
 * service already available during apply and late availability through
 * ctx.inject(['skills']). Disposal removes only our runtime contributions.
 */
export function installMaintenanceSkills(ctx, { stateDir, logger = null }) {
  const loadSkills = () => [
    ['hive-configure-gh-account', '检查 Hive 工作区的 GitHub 账号，按仓库固定提交身份和 HTTPS 凭据。'],
    ['hive-init', '为 Hive 已绑定业务仓库检查或初始化工作树忽略规则，缺失时单独提交。'],
  ].map(([name, description]) => {
    const file = path.join(SKILLS_ROOT, name, 'SKILL.md')
    const content = fs.readFileSync(file, 'utf8').replace('{{spacesFile}}', () => JSON.stringify(path.resolve(stateDir, 'spaces.json')))
    return { name, description, path: file, content, source: 'bundled',
      resourceBase: { kind: 'directory', path: path.dirname(file) },
      invocation: { modelInvocable: false, userInvocable: true } }
  })
  return installRuntimeSkills(ctx, { loadSkills, registerSkills: skills => registerRoleSkills(skills, { entries: loadSkills(), logger }), logger, label: 'maintenance skills' })
}

export function installRoleSkills(ctx, { logger = null } = {}) {
  return installRuntimeSkills(ctx, {
    loadSkills: () => loadRoleSkills(),
    registerSkills: skills => registerRoleSkills(skills, { logger }),
    logger,
    label: 'role skills',
  })
}
