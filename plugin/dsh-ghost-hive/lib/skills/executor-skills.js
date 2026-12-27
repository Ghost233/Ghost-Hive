// Native DSH runtime Skill for the executor role (#206). The markdown ships
// with the plugin; registration goes through ctx.skills.register() so native
// catalogs, on-demand loading, invocation policy and disposal apply.

import fs from 'node:fs'
import path from 'node:path'
import { EXECUTOR_ROLE_SKILL } from './executor-protocol.js'
import { SKILLS_ROOT } from './role-skills.js'
import { installRuntimeSkills } from './runtime-skill-installer.js'

const EXECUTOR_META = Object.freeze({
  dir: 'hive-executor',
  description: 'Ghost Hive 执行者角色指引：从唤醒信息定位原单、工作树、证据与接收人，在指定工作树完成可核验首个动作并提交结果；无整套第三方 Skill 也可工作，履行强制规范与人工调用限制，切回旧单不串入前一单要求。',
  whenToUse: '当你作为 Hive 执行者收到派工、续做或交流请求，需要核对原单与现场、自主实现和验证、提交结果或切回旧单时加载。',
})

export { EXECUTOR_ROLE_SKILL, SKILLS_ROOT }

/** Build the native SkillRegistration from the packaged markdown file. */
export function loadExecutorSkills({ root = SKILLS_ROOT } = {}) {
  const file = path.join(root, EXECUTOR_META.dir, 'SKILL.md')
  const content = fs.readFileSync(file, 'utf8')
  if (!content.trim()) throw new Error(`Hive executor skill is empty: ${file}`)
  return [{
    name: EXECUTOR_ROLE_SKILL,
    description: EXECUTOR_META.description,
    whenToUse: EXECUTOR_META.whenToUse,
    content,
    path: file,
    source: 'bundled',
    resourceBase: { kind: 'directory', path: path.dirname(file) },
    invocation: { modelInvocable: true, userInvocable: true },
  }]
}

/** Register the executor skill into a native skill registry. Returns exact disposers. */
export function registerExecutorSkills(skills, { root = SKILLS_ROOT, logger = null } = {}) {
  if (!skills || typeof skills.register !== 'function') throw new Error('native skills service is unavailable')
  const disposers = []
  for (const skill of loadExecutorSkills({ root })) {
    try {
      const dispose = skills.register(skill)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      logger?.warn?.('dsh-ghost-hive: executor skill registration failed: ' + String(error?.message ?? error))
    }
  }
  return disposers
}

/** Bind the executor skill to the plugin's native Cordis context. */
export function installExecutorSkills(ctx, { logger = null } = {}) {
  return installRuntimeSkills(ctx, {
    loadSkills: () => loadExecutorSkills(),
    registerSkills: skills => registerExecutorSkills(skills, { logger }),
    logger,
    label: 'executor skills',
  })
}
