// Role identity names shared by registration and prompt wiring without cycles.
export const MANAGER_ROLE_SKILL = 'hive-manager'
export const OWNER_ROLE_SKILL = 'hive-repo-owner'
export const REVIEWER_ROLE_SKILL = 'hive-reviewer'
export const ROLE_SKILL_NAMES = Object.freeze({ manager: MANAGER_ROLE_SKILL, owner: OWNER_ROLE_SKILL, reviewer: REVIEWER_ROLE_SKILL })
