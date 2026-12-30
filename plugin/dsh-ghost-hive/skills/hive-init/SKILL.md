# 初始化 Hive 业务仓

先用 `hive_list_spaces` 核对空间、业务仓绑定、当前会话角色与工作区。明确目标后按下列方式处理。

- `/hive-init` 或 `/hive-init 检查` 只检查。可在“检查”后指定 `owner/repo` 或空间及全部业务仓。用 `check-status` 同时检查工作树规则和账号，逐仓读取 `ignoreActive`、`accountFixed`、`accountProblem`。只查账号或需要核对冲突时，加载 `hive_tools({ group: "accounts" })` 后调用 `hive_check_accounts`。无明确写入目标、身份冲突或仅询问时不写入。
- `/hive-init acme/service` 初始化单仓，`/hive-init Conso 全部业务仓` 初始化该空间业务仓。先用 `hive_check_accounts` 核对账号，再提交 `worktree-ignore`。已有规则跳过，缺失时只为根 `.gitignore` 的 `/.worktree/` 单独提交，不推送。账号未固定时列出待配置仓库，汇总询问缺少的身份和授权。不要把工作树规则已覆盖说成账号已就绪。
- `/hive-init acme/service 固定 GitHub 账号 alice，提交姓名 Alice A，邮箱 alice@example.com` 只处理指定账号。先核对仓库和实际 HTTPS 远端。仅当本轮用户明确指定目标、账号、提交姓名和邮箱并要求固定时提交 `account-pin`。`params` 传 `login`、`name`、`email` 和核实的 `origin`，多仓按完整仓库键放入 `params.byRepo`。不得套用协调仓身份或补猜用户参数。缺独立账号目录或配置冲突时报告具体仓库与缺项。

## 交办与验收

主管和负责人用 `hive_tools({ group: "handoff" })` 加载 `hive_owner_task_submit`，传 `spaceId`、`operation` 和目标。单仓用 `repository`，主管批量用 `repositories`，负责人仅限本仓。写操作传 `authorization: { source: "user-turn" }`。主管和只读负责人不得直接改 Git 配置或代写文件。

每仓用独立可见的 DSH 会话（`source=delegated-session`）执行，无会话绝不回退。执行会话在绑定工作区加载 handoff 组，调用 `hive_owner_task_execute({ taskId })` 执行冻结操作。受理后结束回合，按 `[HIVE-OWNER-TASK]` 回执或 `hive_owner_task_status` 核实结果，附执行会话 ID。

分别报告工作树规则、账号固定和开发分支读取结果。用 `hive_check_accounts` 的 `spaceId` 和可选的 `repository` 逐仓核对固定状态，省略仓库会检查整个空间。开发分支读取结果取自 `account-pin` 回执的 `verification.remoteVerified`。绑定记录不能证明认证成功。不要输出凭据。配置冲突请在项目空间逐仓核对，缺少独立账号目录请在目标仓使用 `/configure-gh-account`。未验证的项目标为未核实，读取成功不代表能推送。认证失败时核对本仓账号，不重复初始化工作树，不重派工单。

仅需本地复查工作树规则时，用 `node <init.mjs 绝对路径> {{spacesFile}} <空间ID> <仓库或工作区ID> --check`，全部用 `--all --check`。脚本只检查工作树规则。
