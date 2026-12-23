# Ghost Hive 0.1.0 验收摘要

- 单元套件覆盖接管、调度、审查、交付、回执、重启和历史到期。运行 `node --test --test-concurrency=3 tests/*.test.mjs`。
- 普通分支的单仓交付走原生宿主，覆盖固定候选、独立审查、合入、关单、重复回执。运行 `node scripts/run-single-repo-delivery-check.mjs --out <临时目录>`。模拟 GitHub 承接该宿主测试的远端写入。
- 单仓单单、同仓两单和调研回写另在私有测试仓完成。对已配置规则的目标分支，失败和不可读的必需检查、重开工单与历史回执的负例由隔离夹具覆盖。
- 源码保留可移植的单元测试和隔离探针。本机原始日志、截图、会话状态和有固定私有环境的运行器由各自验收记录保留。

## 双版本兼容验证（开发候选）

- 同一份开发测试包分别在 `0.3.0-rc.5` 和 `0.4.0-alpha.1` 的隔离宿主执行 `scripts/run-single-repo-delivery-check.mjs`，两版均通过 24/24。DSH、Git 和工作树为真实实例，模型与 GitHub 使用本地夹具。
- `H17a` 核对管理工作区的主仓身份与执行目录。RC5 管理工作区有一个目录，Alpha 1 管理工作区有两个目录，执行工作区在两版中均只有工单工作树。
- 定向回归 232 项通过。覆盖同目录不同 ID、主目录变化、旧路径不可回退、会话缺失或不属于工作区、执行环境被追加目录后拒绝投递，以及恢复后复用原会话。

```sh
node --test --test-concurrency=3 tests/execution.test.mjs tests/intake.test.mjs tests/store.test.mjs tests/service.test.mjs tests/exchange.test.mjs tests/consult.test.mjs tests/report.test.mjs tests/recovery.test.mjs tests/main-settle.test.mjs tests/space-lifecycle.test.mjs tests/wiring-entry.test.mjs tests/recheck.test.mjs tests/multi-repo.test.mjs
```

测试需要对应宿主依赖。可用 `DSH_STATION_RESOURCES` 指向隔离安装的资源根目录，`PROBE_NODE` 指向运行宿主用的 Node 可执行文件。两个版本分别使用独立的测试数据目录。
