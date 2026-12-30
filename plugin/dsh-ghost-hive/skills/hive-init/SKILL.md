# 初始化当前 Hive 空间

用 `hive_list_spaces` 核对会话绑定。主管默认处理当前空间全部业务仓，仓库负责人只处理本仓，单仓空间处理本仓。范围明确就直接执行，归属不明才问。不要让用户重复输入空间名或仓库清单。

通过 `hive_tools({ group: "handoff" })` 加载 `hive_owner_task_submit`。传 `spaceId`，默认省略仓库参数，指定单仓用 `repository`，指定多仓用 `repositories`。

- `/hive-init` 提交 `worktree-ignore`，检查仓库、账号及开发分支，仅补齐缺失的工作树忽略规则。兼容 `/hive-init owner/repo` 和 `/hive-init 空间名 全部业务仓`。
- `/hive-init 检查` 提交 `check-status`，只读检查相同项目。
- 固定账号用 `account-pin`。写操作传 `authorization: { source: "user-turn" }`。初始化本身不授权改账号。

按回执中的就绪情况汇总，优先列出受阻、待配置和未核实的仓库及原因。受理后结束回合，回执不明先按原批次查 `hive_owner_task_status`，不要重新提交。检查执行成功不等于仓库就绪，分支可读不证明能推送。

账号缺失时按候选身份分组，列出范围和冲突，一次询问需要用户确认的信息。只在用户本轮明确指定仓库、账号、提交姓名和邮箱后提交。例：`/hive-init acme/service 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com`。同一回复可以逐仓列出不同身份。仅当用户明确选择全空间同一身份时，支持 `/hive-init Conso 全部业务仓 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com`。核对每仓 HTTPS 远端，单仓传 `params` 的 `login`、`name`、`email`、`origin`，多仓用完整仓库键填 `params.byRepo`。不要套用协调仓身份、输出凭据或重派工单。
