# 初始化 Hive 工作树规则

手动调用示例：`/hive-init 检查`、`/hive-init Conso 全部业务仓`、`/hive-init acme/service`。

1. 用 `hive_list_spaces` 确认空间、业务仓绑定、当前会话角色及工作区。归属不明时先澄清。
2. 明确授权初始化时，主管或仓库负责人加载 `hive_tools({ group: "handoff" })`，调用 `hive_owner_task_submit`，传入 `spaceId`、`operation: "worktree-ignore"`、`authorization: { source: "user-turn" }` 和已核对的目标。主管批量传 `repositories`，负责人仅传本仓 `repository`。每个通过校验的仓库任务会新建独立可见的 DSH 执行会话（`source=delegated-session`），在绑定工作区加载 `handoff` 组后主动调用 `hive_owner_task_execute({ taskId })` 执行冻结操作；禁止自定目标参数，已去除 `host-maintenance`，无会话绝不回退。收到受理回执即结束回合，结果按 `[HIVE-OWNER-TASK]` / 原结果协议回传并附执行会话 ID（`item.sessionId` / `task.delegate.sessionId`）。禁止将受理当完成。
3. 用户只要求检查时使用 `params: { check: true }`，不触发写入。命令没有明确目标时只检查。需要本地检查时用 `node <init.mjs 绝对路径> {{spacesFile}} <空间ID> <仓库或工作区ID> --check`，检查全部使用 `--all --check`。主管和只读负责人不得用脚本代写。
4. 仅在目标业务仓绑定的可写会话，且用户明确授权初始化该仓时，才对该单仓省略 `--check`。只为缺失的 `/.worktree/` 规则单独提交根 `.gitignore`，保留已有改动。
5. 逐仓回读并报告已覆盖、缺少规则、提交 SHA 或失败原因。不得改账号、推送或重派工单。远端认证失败交本仓核查 GitHub 账号，重复初始化无法修复认证。
