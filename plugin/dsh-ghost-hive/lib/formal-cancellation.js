import { isParticipantSessionActive } from './participation.js'
import { closeCancelledIssue } from './cancel-github.js'
import { withControlLock } from './board-control.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { spaceLifecycleOf } from './store.js'
import { matchesBinding } from './workspace.js'
import { redactSensitiveText } from './redact.js'

const message = error => redactSensitiveText(String(error?.message ?? error)).slice(0, 400)

function lookup(service, target) {
  const { repoKey, number, spaceId } = target
  const space = service.store.getSpace(spaceId)
  const record = service.intakeStore.getTakeover(target)
  if (!space || spaceLifecycleOf(space) === 'archived' || !record || record.spaceId !== spaceId) throw new Error('当前空间无此可操作工单。')
  const repo = allSpaceRepos(space).find(r => repositoryKey(r) === repoKey)
  if (!repo) throw new Error('工单仓库已解除绑定。')
  const execution = service.executionStore.getByIssue(repoKey, number)
  if (execution?.spaceId && execution.spaceId !== spaceId) throw new Error('执行记录不属于当前空间。')
  return { record, repo, execution }
}

function assertNoParticipants(service, key) {
  if (service.participationStore?.getIssue?.(key)?.assignments?.some(isParticipantSessionActive)) {
    throw new Error('仍有参与会话未结束，请先核实参与任务。')
  }
}

function needsStop(execution) {
  return execution?.seats?.at(-1)?.status === 'held' || ['requested', 'delivered', 'unknown'].includes(execution?.boardContinue?.status)
}

async function cancelOne(service, target, options, signal, pending) {
  const { repoKey, number } = target
  const key = `${repoKey}#${number}`
  const item = { ...target, status: 'blocked', github: 'skipped', reason: '' }
  const previous = record => ({ ...item, status: 'already-cancelled', github: record.scope.github ?? 'skipped', reason: record.scope.githubReason ?? '已取消，未重复执行。' })
  try {
    signal?.throwIfAborted()
    const { record, repo, execution } = lookup(service, target)
    if (record.scope?.state === 'cancelled') return previous(record)
    if (record.issueState === 'CLOSED') throw new Error('工单已关闭。')
    assertNoParticipants(service, key)
    if (needsStop(execution)) {
      if (!execution.sessionId) throw new Error('正在准备执行，请待席位释放后重试。')
      const stop = await service.stopIssue(repoKey, number, signal)
      if (!stop.stopped || stop.quiescence !== 'settled' || stop.seat === 'held') throw new Error(stop.reason || stop.quiescenceNote || '尚未确认执行已停止，请稍后重试。')
    }
    const saved = await withControlLock('control:' + key, () => {
      signal?.throwIfAborted()
      assertNoParticipants(service, key)
      const current = lookup(service, target)
      if (record.id !== current.record.id || execution?.id !== current.execution?.id || execution?.sessionId !== current.execution?.sessionId || needsStop(current.execution)) throw new Error('执行状态已变化，请刷新后重试。')
      if (current.record.scope?.state === 'cancelled') return null
      return service.intakeStore.cancelIssue({ ...target, ...options, intakeId: record.id })
    })
    if (!saved) return previous(lookup(service, target).record)
    item.status = 'cancelled'
    item.reason = '已在 Hive 取消，历史记录已保留。'
    try { service.coalesce?.cancelByIssue(repoKey, number) } catch { /* cancellation is durable */ }
    if (options.closeGitHub) {
      item.github = 'unknown'
      pending.push({ target, item, repo, saved })
    }
  } catch (error) {
    item.reason = message(error)
  }
  return item
}

async function syncClose(service, { target, item, repo, saved }, signal, close) {
  const assertCurrent = () => {
    signal?.throwIfAborted()
    const current = lookup(service, target)
    const ws = service.registry.list().find(w => w.id === repo.workspaceId)
    if (current.record.id !== saved.id || current.record.scope?.adjustmentId !== saved.scope.adjustmentId || current.record.scope.state !== 'cancelled' ||
        current.repo.workspaceId !== repo.workspaceId || current.repo.workspacePath !== repo.workspacePath || current.repo.account?.status !== repo.account?.status || current.repo.account?.login !== repo.account?.login || !matchesBinding(service.registry, ws, repo)) throw new Error('仓库或取消记录已变化，不再关闭远端。')
  }
  let result
  try { assertCurrent() } catch (error) { result = { github: 'failed', reason: message(error) } }
  if (!result) {
    try { result = await close({ repo, record: saved, assertCurrent, signal }) }
    catch (error) { result = { github: 'unknown', reason: message(error) } }
  }
  item.github = ['closed', 'failed'].includes(result?.github) ? result.github : 'unknown'
  item.reason = item.github === 'closed' ? 'Hive 已取消，GitHub 已关闭。' : `Hive 已取消。${message(result?.reason || '请核对 GitHub 状态。')}`
  try {
    service.intakeStore.recordCancellationClose({ ...target, intakeId: saved.id, adjustmentId: saved.scope.adjustmentId, github: item.github, reason: item.reason })
  } catch {
    item.github = 'unknown'
    item.reason = 'Hive 已取消，远端回执未保存，请核对 GitHub。'
  }
}

export async function cancelBoardIssues(service, input, signal, close = closeCancelledIssue) {
  if (input?.confirmed !== true || (input.closeGitHub !== undefined && typeof input.closeGitHub !== 'boolean')) throw new Error('请确认取消范围及是否关闭 GitHub Issue。')
  if (!Array.isArray(input.targets) || !input.targets.length) throw new Error('请至少选择一张工单。')
  const targets = new Map()
  for (const target of input.targets) {
    const { spaceId, repoKey, number } = target ?? {}
    if (typeof spaceId !== 'string' || !spaceId.trim() || typeof repoKey !== 'string' || !repoKey.trim() || !Number.isSafeInteger(number) || number <= 0) throw new Error('工单标识不完整。')
    targets.set(JSON.stringify([spaceId, repoKey, number]), { spaceId, repoKey, number })
  }
  const reason = typeof input.reason === 'string' ? redactSensitiveText(input.reason.trim()).slice(0, 500) : ''
  const options = { reason: reason || '用户从看板取消工单', closeGitHub: input.closeGitHub === true }
  const items = []
  // Stop local scheduling for the entire selection before waiting for any network requests.
  const pending = []
  for (const target of targets.values()) {
    const key = `cancel:${target.repoKey}#${target.number}`
    items.push(await withControlLock(key, () => cancelOne(service, target, options, signal, pending)))
  }
  for (const task of pending) await syncClose(service, task, signal, close)
  return { items }
}
