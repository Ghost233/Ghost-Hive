import fs from 'node:fs'
import path from 'node:path'

export const CONFIRM_CLEAR_LABEL = '确认清除 Hive 数据'
export const CANCEL_CLEAR_LABEL = '取消'
const QUESTION_ID = 'confirm-hive-clear'
const CACHE_DIR_NAME = 'hive-cache'
const OWNER_FILE = '.dsh-ghost-hive-owner.json'
const OWNER_ID = 'dsh-ghost-hive'

/**
 * Read the ownership marker only when it is a regular file inside the
 * directory. A symlinked marker is never followed, so a directory whose
 * ownership cannot be verified is treated as unowned.
 */
function readOwnerMarker(cacheDir) {
  const marker = path.join(cacheDir, OWNER_FILE)
  let stat
  try {
    stat = fs.lstatSync(marker)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null
  let fd
  try {
    fd = fs.openSync(marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    return JSON.parse(fs.readFileSync(fd, 'utf8'))
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function clearHiveCache(stateDir, rmSync) {
  const cacheDir = path.resolve(stateDir, CACHE_DIR_NAME)
  let stat
  try {
    stat = fs.lstatSync(cacheDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false }
    throw error
  }
  if (stat.isSymbolicLink()) return { removed: false, skipped: 'symbolic-link' }
  if (!stat.isDirectory()) return { removed: false, skipped: 'not-directory' }
  const marker = readOwnerMarker(cacheDir)
  if (marker?.owner !== OWNER_ID) return { removed: false, skipped: 'unowned' }
  rmSync(cacheDir, { recursive: true })
  return { removed: true }
}

export function createClearDataHandler({
  store, intakeStore = null, executionStore = null, worktreeStore = null,
  decisions = null, reminders = null, eventNotifications = null, consult = null, ownerAsync = null, workRecordStore = null, pollStore = null, prFollowupStore = null, ciStore = null, followUpStore = null, automationStore = null, pollService = null, exchange = null, managerHandoverStore = null, ownerHandoverStore = null, repoDescriptions = null, lifecycle = null, discovery = null, deliveryReuse = null, reviewPool = null, reporting = null, taskReturn = null, coalesce = null, suggestions = null, arrangementStore = null, stateDir, userQuestions, rmSync = fs.rmSync,
}) {
  return async function handleClearData({ agent, rawInput, signal }) {
    if (typeof rawInput === 'string' && rawInput.trim() !== '') {
      return { kind: 'error', text: '不支持路径或参数；/hive-clear-data 仅清除当前 DSH_HOME 下的 Ghost Hive 自有数据。' }
    }
    // Read-only in-memory count; never trigger history pruning before the user confirms.
    const spaces = store.listSpaces()
    const boundCount = spaces.filter(space => space.repo).length
    let answer
    try {
      answer = await userQuestions.ask({
        agent,
        signal,
        questions: [{
          id: QUESTION_ID,
          header: 'Ghost Hive 数据清除',
          question: '确认清除 Ghost Hive 本机数据？',
          detail: `将永久清除：${spaces.length} 个空间、${boundCount} 个工作区绑定、接管/执行/咨询/提醒/工作记录/后台轮询/PR 跟进/自动化规则与投递/CI/一次性跟进台账/负责人安排/仓库说明记录与历史流水、仅发现通知配置与记录、主管与仓库负责人交接及在途记录、Hive 路由台账及可确认归属的 Hive 缓存。此操作不影响 DSH 原生会话、Git 仓库、分支、工作树、GitHub Issue/PR 或外部记忆。`,
          options: [
            { label: CANCEL_CLEAR_LABEL, description: '保留全部 Hive 数据' },
            { label: CONFIRM_CLEAR_LABEL, description: '仅清除当前 DSH_HOME 下可确认归属的 Ghost Hive 自有数据' },
          ],
          multiSelect: false,
        }],
      })
    } catch (error) {
      if (error?.code === 'ASK_CANCELLED' || error?.code === 'ASK_ABORTED') {
        return { kind: 'success', text: '已取消清除，Hive 数据保持不变。' }
      }
      return { kind: 'error', text: `无法确认清除操作：${error?.message ?? error}` }
    }
    const item = answer?.answers?.find(entry => entry?.id === QUESTION_ID)
    if (!item || item.custom !== undefined || item.selected?.length !== 1 || item.selected[0] !== CONFIRM_CLEAR_LABEL) {
      return { kind: 'success', text: '已取消清除，Hive 数据保持不变。' }
    }
    let cacheResult
    try {
      cacheResult = clearHiveCache(stateDir, rmSync)
    } catch (error) {
      return { kind: 'error', text: `缓存清除失败（${error?.message ?? error}），Hive 空间与绑定未改动，可重试 /hive-clear-data。` }
    }
    // Clear auxiliary stores first while lifecycle gate stays closed if it was
    // closed; each clearAll resets BOTH live memory and disk atomically so an
    // open Host immediately re-reads empty data and a later mutation cannot
    // write a stale pre-clear snapshot back over cleared files.
    try {
      discovery?.clearAll?.()
      intakeStore?.clearAll?.()
      executionStore?.clearAll?.()
      worktreeStore?.clearAll?.()
      reminders?.clearAll?.()
      eventNotifications?.clearAll?.()
      reporting?.clearAll?.()
      consult?.clearAll?.()
      repoDescriptions?.clearAll?.()
      deliveryReuse?.clearAll?.()
      reviewPool?.clearAll?.()
      exchange?.clearAll?.()
      managerHandoverStore?.clearAll?.()
      ownerHandoverStore?.clearAll?.()
      arrangementStore?.clearAll?.()
      workRecordStore?.clearAll?.()
      pollStore?.clearAll?.()
      pollService?.resetRuntime?.()
      prFollowupStore?.clearAll?.()
      automationStore?.clearAll?.()
      ciStore?.clearAll?.()
      followUpStore?.clearAll?.()
      decisions?.clearAll?.()

      taskReturn?.clearAll?.()

      coalesce?.clearAll?.()
      suggestions?.clearAll?.()
      ownerAsync?.clearAll?.()
      store.clearAll()
      lifecycle?.clearHistory?.()
    } catch (error) {
      return { kind: 'error', text: `Hive 存储清除失败（${error?.message ?? error}），可重试 /hive-clear-data。` }
    }
    const cacheNote = cacheResult.removed ? '及 Hive 缓存' : cacheResult.skipped ? '；未确认归属的缓存目录已保留未动' : ''
    return {
      kind: 'success',
      text: `已清除 Hive 本机数据（${spaces.length} 个空间、${boundCount} 个工作区绑定、接管/执行/咨询/提醒/工作记录/后台轮询/PR 跟进/自动化规则与投递/CI/一次性跟进台账/负责人安排/仓库说明/仅发现通知记录及历史流水${cacheNote}）。DSH 原生会话、Git 仓库、分支、工作树、GitHub Issue/PR 和外部记忆均未改动。`,
    }
  }
}

export function registerClearDataCommand(ctx, { store, intakeStore = null, executionStore = null, worktreeStore = null, decisions = null, reminders = null, eventNotifications = null, consult = null, ownerAsync = null, workRecordStore = null, pollStore = null, prFollowupStore = null, ciStore = null, followUpStore = null, automationStore = null, pollService = null, exchange = null, managerHandoverStore = null, ownerHandoverStore = null, repoDescriptions = null, lifecycle = null, discovery = null, deliveryReuse = null, reviewPool = null, reporting = null, taskReturn = null, coalesce = null, suggestions = null, arrangementStore = null, stateDir }) {
  return ctx.inject(['commands', 'userQuestions'], scope => {
    scope.commands.register({
      name: 'hive-clear-data',
      description: 'Clear Ghost Hive local spaces, bindings, history and owned cache after confirmation',
      recordInput: false,
      handler: createClearDataHandler({ store, intakeStore, executionStore, worktreeStore, decisions, reminders, eventNotifications, consult, ownerAsync, workRecordStore, pollStore, prFollowupStore, ciStore, followUpStore, automationStore, pollService, exchange, managerHandoverStore, ownerHandoverStore, repoDescriptions, lifecycle, discovery, deliveryReuse, reviewPool, reporting, taskReturn, coalesce, suggestions, arrangementStore, stateDir, userQuestions: scope.userQuestions }),
    })
  })
}
