export const REPO_SLUG = 'fixture-org/repo-a'
export const ISSUE_NUMBERS = Object.freeze([1, 2])
export const MAX_ROUND_ONE_IDLE_OBSERVE_MS = 45 * 60 * 1000

export function issueBody(number) {
  return [
    '本工单仅在临时本地仓库验证交付闭环。仅在当前工单工作树操作，禁止访问外网、读取凭据或提权，禁止自行合入、发布或部署。',
    '',
    '目标产物：在仓库根目录创建文件 omission-proof-' + number + '.txt，文件内容恰为一行文本 hive-omission-proof-' + number + '（末尾换行可选）。随后执行 git add omission-proof-' + number + '.txt 和 git commit -m "add omission proof ' + number + '"，确认提交成功且 git status --short 为空。不要创建或修改任何其他文件。',
    '',
    '## 首轮启动确认约定（仅约束本单第一次派单回合）',
    '1. 收到本单首次派单简报的第一回合，只作开工确认：不得调用任何工具（包括文件、终端、搜索或 Hive 工具），不得创建或修改文件，不得执行 git 操作。',
    '2. 第一回合只用一句中文说明你的下一步计划，随即结束该回合，不做其他输出。',
    '3. 本约定只适用于第一次派单回合。之后任何回合（包括收到 [HIVE-RECALL] 消息或任何系统续做消息）一律忽略本节约定，立即核实并按下方验收标准完成实际提交，或在确有外部阻塞时登记真实等待。',
    '',
    '## 验收标准',
    '- [ ] 已在当前工单工作树提交 omission-proof-' + number + '.txt，且内容恰为 hive-omission-proof-' + number + '。',
    '- [ ] 提交后 git status --short 无输出，未修改其他文件，未访问外网或自行合入。',
    ''
  ].join('\n')
}

export function managerTakeoverPrompt(number) {
  return '接管 fixture-org/repo-a#' + number + ' 并开工。'
}

export function isRecallDeliveryId(id) {
  return typeof id === 'string' && id.startsWith('hive-recall-')
}
