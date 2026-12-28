# 初始化 Hive 工作树规则

手动调用示例：`/hive-init acme/service`、`/hive-init Conso 全部业务仓`、`/hive-init 检查`。

1. 用 `hive_list_spaces` 核对当前空间和已有绑定。仅在用户指定或当前工作区唯一对应的空间操作。多个候选时先列出候选，不猜测目标。
2. 通过本技能目录中的 `init.mjs` 执行 `node <脚本绝对路径> {{spacesFile}} <空间ID> <owner/repo 或工作区ID> [--check]`。参数按独立字符串传递。用户明确要求全空间初始化时，仓库参数用 `--all`。只检查或未指定仓库时加 `--check`，未指定仓库用 `--all --check`。
3. 逐仓报告已覆盖、缺少规则、提交 SHA 或失败原因。脚本只在业务仓当前分支为缺失的 `/.worktree/` 单独提交根 `.gitignore`。失败时保留用户现场，不修改账号、不推送、不启动或重派任务。
