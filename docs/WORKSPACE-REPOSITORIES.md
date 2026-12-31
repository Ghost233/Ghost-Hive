# Ghost Hive 工作区与仓库绑定

## 当前兼容范围

同一插件支持 DSH `0.3.0-rc.5` 和 `0.4.0-alpha.1`。空间使用 `multiRepoMode` 和 `coordinationRepo`。不读取或自动迁移旧格式。

| 场景 | 当前行为 |
| --- | --- |
| RC5 单目录 | 从原生 `Workspace.path` 读取仓库根目录。 |
| Alpha 1 多目录 | 通过默认环境的 `mainDirectory` 读取主目录。Hive 仅绑定该目录对应的 Git 仓库，不扫描子目录，也不把附加目录登记为业务仓。 |
| 多仓协作 | 保留一个协调工作区和每个业务仓各自的工作区。RC5 和 Alpha 1 都可用这种方式组织多仓。 |
| 执行工单 | 负责人、执行者与独立审查者共用绑定的仓库工作区。执行者启动后由宿主切换到自己的 `.worktree/issue-N`，校验写入目录后才投递。包含额外目录的执行环境拒绝投递。 |

Hive 绑定不缩小 DSH 已经授予普通会话的目录访问范围。管理工作区里的其他资源仍可能被该会话访问。需要读写隔离时，把不相关项目放在不同的原生工作区。

已有执行会话保留原工作区登记。新建执行会话先加入仓库工作区，再使用 `workingDirectory.set` 切换到已准备的工作树。DSH 会话列表中的初始目录仍是仓库根目录，后续校验以实际生效的工作目录为准。仓库负责人按原有身份和授权协管，工作区成员关系本身不授予负责人身份。

## 业务归属

每个业务仓库绑定自己的工作区。协调仓承载公共需求和主单，不承担业务开发，也无需包含业务仓或工作树。

原接管会话可在业务仓工作区发起独立工单的交付。交付仍需独立审查和逐候选授权。跨仓工作从协调仓主单关联各仓子单，重复交办沿用原记录。

执行者按需求、API-Doc 和 Proto 实现。契约缺失时反馈给负责人。仓库负责人优先核对本仓，主管和审查者可按需只读调查相关仓库。

## 依据

- [DSH 工作区环境迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.zh.md)
- [DSH 工作区身份迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-identity-by-id/guide.zh.md)
- [现有仓库选择逻辑](../plugin/dsh-ghost-hive/lib/multi-repo.js) 和 [空间绑定规则](../plugin/dsh-ghost-hive/lib/store.js)
