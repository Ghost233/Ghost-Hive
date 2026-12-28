import fs from 'node:fs'
import path from 'node:path'
import { spaceLifecycleOf } from '../../lib/store.js'
import { resolveRepository, displayRepository, repositoryKey } from '../../lib/multi-repo.js'
import { initializeWorktreeIgnore } from '../../lib/worktree.js'

const [file, spaceId, selector, mode, ...extra] = process.argv.slice(2)
if (!file || !path.isAbsolute(file) || path.basename(file) !== 'spaces.json' || !spaceId || !selector || extra.length || (mode !== undefined && mode !== '--check')) {
  throw new Error('用法：init.mjs <当前空间清单绝对路径> <空间 ID> <仓库或 --all> [--check]')
}
function space() {
  const current = JSON.parse(fs.readFileSync(file, 'utf8')).spaces.find(s => s.id === spaceId)
  if (!current || spaceLifecycleOf(current) === 'archived') throw new Error('空间不存在或已归档')
  return current
}
const current = space()
const repos = selector === '--all' ? (current.multiRepoMode ? current.businessRepos : [current.repo]).filter(Boolean) : [resolveRepository(current, selector)]
if (!repos.length) throw new Error('没有已绑定的业务仓库')
for (const repo of repos) {
  const assertCurrent = () => {
    const latest = space()
    const bound = resolveRepository(latest, repo.workspaceId)
    if (bound === latest.coordinationRepo || bound.workspacePath !== repo.workspacePath || repositoryKey(bound) !== repositoryKey(repo)) {
      throw new Error('请指定仍在当前空间绑定的业务仓库')
    }
  }
  try {
    assertCurrent()
    console.log(displayRepository(repo), await initializeWorktreeIgnore(repo, { check: mode === '--check', assertCurrent }))
  } catch (error) {
    console.error(displayRepository(repo), error.code ?? 'INIT_FAILED', error.message)
    process.exitCode = 1
  }
}
