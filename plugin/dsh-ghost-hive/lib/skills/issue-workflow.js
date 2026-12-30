// Native DSH runtime Skill for the standalone issue-workflow protocol (#250).
// Mirrors executor-skills.js and reuses installRuntimeSkills so registration,
// on-demand loading, invocation policy and disposal follow the same lifecycle.

import fs from 'node:fs'
import path from 'node:path'
import { SKILLS_ROOT } from './role-skills.js'
import { installRuntimeSkills } from './runtime-skill-installer.js'

export const ISSUE_WORKFLOW_SKILL = 'issue-workflow'
export { SKILLS_ROOT }

const META = Object.freeze({
  dir: 'issue-workflow',
  description: 'GitHub 工单驱动的独立协作协议：首次调查不改正文，唯一计划评论维护树形七态、依赖与顺序，脱敏追加调整原因、关键成果与阻塞变化，拒绝普通命令流水。',
  whenToUse: '当你要从普通 GitHub 工单开始调查、建立或更新唯一计划评论、追加脱敏工作记录或跨工具接续时加载。',
})

/** Build the native SkillRegistration from the packaged markdown file. */
export function loadIssueWorkflowSkills({ root = SKILLS_ROOT } = {}) {
  const file = path.join(root, META.dir, 'SKILL.md')
  const content = fs.readFileSync(file, 'utf8')
  if (!content.trim()) throw new Error(`Hive issue-workflow skill is empty: ${file}`)
  return [{
    name: ISSUE_WORKFLOW_SKILL,
    description: META.description,
    whenToUse: META.whenToUse,
    content,
    path: file,
    source: 'bundled',
    resourceBase: { kind: 'directory', path: path.dirname(file) },
    invocation: { modelInvocable: true, userInvocable: true },
  }]
}

/** Register the issue-workflow skill into a native skill registry. Returns exact disposers. */
export function registerIssueWorkflowSkills(skills, { root = SKILLS_ROOT, logger = null } = {}) {
  if (!skills || typeof skills.register !== 'function') throw new Error('native skills service is unavailable')
  const disposers = []
  for (const skill of loadIssueWorkflowSkills({ root })) {
    try {
      const dispose = skills.register(skill)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      logger?.warn?.('dsh-ghost-hive: issue-workflow skill registration failed: ' + String(error?.message ?? error))
    }
  }
  return disposers
}

/** Bind the issue-workflow skill to the plugin's native Cordis context. */
export function installIssueWorkflowSkills(ctx, { logger = null } = {}) {
  return installRuntimeSkills(ctx, {
    loadSkills: () => loadIssueWorkflowSkills(),
    registerSkills: skills => registerIssueWorkflowSkills(skills, { logger }),
    logger,
    label: 'issue-workflow skill',
  })
}
