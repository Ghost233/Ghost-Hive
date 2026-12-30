# Hive 仓库 GitHub 账号

用 hive_tools 选择 accounts 组，下一步调用 hive_check_accounts。可传 spaceId 和 repository（工作区 ID、owner/repo 或唯一短名）。省略仓库或指定“全部检查”时逐仓检查。空间不唯一时先核对空间。只报告已固定、待配置、冲突及失败，不把绑定记录当成当前认证，不输出凭据。

只检查时到此结束。主管和只读负责人不得直接改 Git 配置。用户在当前回合明确指定仓库、账号、提交姓名和邮箱时，核对绑定与实际远端后，加载 `hive_tools({ group: "handoff" })`，用 `hive_owner_task_submit` 提交 `account-pin`，传 `authorization: { source: "user-turn" }` 和逐仓核实的参数。每个通过校验的仓库任务会新建独立可见的 DSH 执行会话（`source=delegated-session`），在绑定工作区加载 `handoff` 组后主动调用 `hive_owner_task_execute({ taskId })` 执行冻结操作；禁止自定目标参数，已去除 `host-maintenance`，无会话绝不回退。受理后结束回合，等待事件回传（附 `item.sessionId` / `task.delegate.sessionId`）。分别报告本地账号固定与开发分支读取结果。

身份缺失或冲突时只询问缺项，也可在项目空间逐仓核对 GitHub 账号。不得把协调仓身份套用到业务仓。仅当用户明确要求在目标业务仓绑定的可写会话执行且当前会话满足该条件时，才使用 configure-gh-account 直接办理。

缺少独立账号目录时，主管汇总缺口。只有符合上述单仓写入条件的会话，才可按 configure-gh-account 的账号初始化流程处理本仓。配置后用 hive_check_accounts 复核，检查结果不代表推送权限。
