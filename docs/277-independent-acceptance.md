# Ghost Hive #277 独立整体验收

总体结论为 **部分验证，未达整体通过**。唯一候选是 `6c1241853e78594ebb3eccb93a5759fae3da397e7eaaf992d088504f6446a8fd`。本报告按 #249 用户故事 1、4、15、20、25、31、32 所对应的九组验收要求索引观察。

规格工单为 Ghost-Hive #249，独立验收工单为 Ghost-Hive #277。

真实隔离宿主为 DSH Station 1.3.0、DSH/Timeline/Scope 0.4.0-rc.1，运行 Node v24.22.3；临时 Git 使用 Git 2.54.0。隔离环境使用临时 profile、临时仓库、仅本机监听端口和受控本地模型。Hive 插件、原生消息、会话归档和 Git 在隔离宿主运行。`gh` 为只读替身，记录调用并拒绝写入；它提供 Issue、评论与 PR 响应，未访问真实 GitHub。测试级证据沿用原断言。

## 九组证据索引

下表各组沿用同一候选。`G1` 至 `G9` 是复现命令中的编号。[脱敏证据](./277-independent-evidence.json) 保存了实测读回、动作计数和退出码。

| 组别 | 输入与观察 | 证据 | 未覆盖与结论 |
| --- | --- | --- | --- |
| 1. 全新接手 | 在隔离 DSH 归档旧原生会话，确认无 intake/execution，再向另一个原生会话发送一条只读接手消息。工具从工单读回目标、变更原因、已合并 PR、缺计划和未提交现场，建议先核对未提交改动。真实 Git 的 HEAD、分支、引用、工作树列表和状态前后一致。假 gh 统计 Issue、账号、评论、PR，写入 0。 | 脱敏证据 `native.recovery`，G1，附加交接套件 | 不同工具产品之间的实际迁移与真实 GitHub 未验。原生 DSH + 受控外部接口的只读恢复通过。 |
| 2. 并发与断网 | 断网时暂存 Android，替身外部更新 iOS，恢复后同一计划含两项。模拟 POST/PATCH 已落库而返回失败，恢复读回后零重复评论；三方冲突保留双方依据；普通评论不改变授权。 | G2 的 `issue-plan-sync` 和 `join-251-plan-participation` | 真实断网、真实 GitHub 评论并发、真机产物未验。受控集成通过。 |
| 3. 拆分与替换 | 授权执行者拆独立子单，重复请求匹配原回执，旧子单替换后下游按有效替代结果等待。覆盖原单继续、既交办需协调及暂停、发布、越界门槛。 | G3 的 `executor-split`、`split-replace`；G9 替换链回归 | 无真实 GitHub 建单、真实 GraphQL 写入或发布。受控集成通过。 |
| 4. 分阶段交付 | 必要真机验收标等待，仍可提交/审查/集成已授权阶段。补充探索不阻塞，只有阻塞时不重复唤醒，待测不计通过或产品失败。 | G4 的 `staged-delivery`、`delivery-readiness` | 真机、真实 PR 审查与集成未验。受控集成通过。 |
| 5. 多会话与现场 | 受控场景验证参与者成果回报与名额补位、断网回填、无工作树只读验证、工作树复用互斥与使用中现场保护。 | G5；同机交接见下节 | 四个原生会话同时协作的实测由协调层另一个工作树执行。同时进行的四个验证名额、连续多单一次交付的逐单追溯和并行修改隔离尚无本工作树的原生通过证据。 |
| 6. 版本变化 | Web 专属改动可据原版本、配置和差异解释移动证据复用；共享逻辑变化使受影响目标待补测，旧结果保留原出处。 | G6 `verification-reuse` | 未运行 Web/Android/iOS 三端产品包。规则回归通过。 |
| 7. 资源竞争 | 模拟两个空间争同一设备，等待者不占名额，另一台可并行；释放补位且保留数据；联测不占部分资源，重启和断连先核占用，暂停不派发。 | G7 `exclusive-resources`、`exclusive-resource-holds`；G9 归档保护 | 设备、物理断连、现场重启与数据保留未验。资源策略回归通过。 |
| 8. 审查升级 | 受控公开工具把正式失败、工具故障和重复回执区分，达到阈值只产生一次独立仲裁；误判可撤销，真实但不属于工单的问题不阻塞，漏修后可转交。含每轮与公开工作记录回读。 | G8；附加 `adjudicate` 及 `review/public-record` | 未对真实 GitHub 工单、PR 和会话换人后的整段链路执行。受控集成与规则回归通过。 |
| 9. 看板与切换 | 复跑 #276，隔离同宿主的已有 #12 和新 #13 分别投递一次且进入不同原生会话。普通会话可读 Timeline 和收到一次定时提醒，受管会话无 Timeline 工具/状态/维护入口和定时提醒。分组回归另覆盖看板计划、审查记录及异常归属。 | 脱敏证据 `cutover` 和 G9 | #276 是独立复跑，包含接管与继续等多条设置消息；浏览器看板的交互、真实设备排队与待办联合链路未验。原生切换与受控看板投影通过。 |

## 同机交接

此节与只读接手采用同一隔离宿主，使用独立场景 #15。工单只指向合成仓库，受控模型通过正式 Hive 工具执行。准备消息为 `接管 acme/repo#15 并开工` 与 `继续 Hive 调度`，开工授权在隔离 profile 通过正式命令设置。交接另发一次明确用户消息。这里的“一次”指交接输入，完整场景含上述准备步骤。

原执行会话通过真实调度收到一次原生派发，并在真实工作树形成待交接现场。夹具写入 `draft-fix.txt` 作为未提交成果。一次交接输入产生 `accepted` 回执，新执行会话收到一条原生交接消息，旧会话收到零条。执行记录、工作树、分支、HEAD、Git 状态和草稿内容保留。正式 `hive_read_issue_plan` 探针交叉核对身份：旧会话在交接前可读，交接后因身份不符被拒且触发零次 gh，新会话可读。最终第 #15 场景记录 24 次受控 gh 读取、零次写入。第 #14 场景记录 6 次读取、零次写入。含审查轮次候选的迁移见交接套件，未在该宿主场景设置实际审查。

## 复现与退出码

在本独立工作树执行。脚本使用随机本机端口和临时 profile，结束时回收自启的模型与宿主进程并移除临时目录。

复跑时，HEAD 可以是固定候选或其后代。报告和验收脚本提交后，可以直接使用同一条命令。宿主启动前会对照固定候选核验 `plugin/dsh-ghost-hive`、Timeline 观察插件与 #276 的五个宿主输入脚本。检查覆盖已提交差异、当前索引登记和工作树原始字节，包括未暂存修改。插件和观察插件目录里的新增文件即使被 Git 忽略也会被拒绝。#277 的验收脚本和夹具可随报告提交。

宿主运行后的证据写到 `docs/evidence/277-isolated-host.json`。`baseline` 是经过文件核验的产品基准，`head` 是执行命令时的 Git HEAD，`verifiedFiles` 是核验文件总数。安装的宿主与插件运行环境版本另记在 `versions`。启动前的核验失败会返回非零退出码并保留已有证据文件，判读本次结果时请核对退出码和证据中的 HEAD。

在临时克隆验证复跑边界。仅提交文档和 #277 验收文件的后代 `14ee10571c42e8581f99bb3ef3c9d79991402be126c9b6fc8771122b6c4f82eb` 运行完整宿主命令退出 0。证据分别记录该 HEAD 和固定基准，核验 274 个文件。分别改动未暂存的插件和既有宿主依赖、添加被忽略的未跟踪插件、提交插件变更、提交插件变更后恢复其工作树字节，以及切换为同文件内容但无候选祖先关系的提交。六个反例各自退出 1，均发生在宿主启动前。临时克隆与自启进程已清理。

```sh
git rev-parse --abbrev-ref HEAD
git rev-parse HEAD
node --check ./scripts/run-249-acceptance-host.mjs
node --check ./scripts/fixtures/hive-277-acceptance.mjs
node --check ./scripts/fixtures/hive-277-gh.mjs
node ./scripts/run-249-acceptance-host.mjs
node ./scripts/run-managed-cutover-host-check.mjs
```

分支和候选核对退出 0。三条语法检查退出 0。#277 宿主脚本最终退出 0，包含一次只读接手与一次正式同机交接，清理校验通过。中途夹具缺少 `locked` 元数据、受控模型选择默认无工作树、记录工具组未加载，这些失败退出 1，均在夹具或输入修正后独立复跑通过。#276 独立复跑退出 0，跨越 69.032 秒观察普通/受管提醒和新增模型请求数为 1/0。两条轨迹各有 1 次正式原生派发、1 次受控模型请求。临时目录已移除，自启进程已退出，浏览器客户端数为 0。

各分组命令以 `node --import ./scripts/h217-resolve-hooks.mjs --test --test-concurrency=2` 加以下文件执行。

| 组别 | 文件 | 退出码 |
| --- | --- | --- |
| G1 | `tests/work-record/recovery-service.test.mjs` `tests/work-record/service.test.mjs` | 0 |
| G2 | `tests/work-record/issue-plan-sync.test.mjs` `tests/work-record/join-251-plan-participation.test.mjs` | 0 |
| G3 | `tests/work-record/executor-split.test.mjs` `tests/work-record/split-replace.test.mjs` | 0 |
| G4 | `tests/work-record/staged-delivery.test.mjs` `tests/work-record/delivery-readiness.test.mjs` | 0 |
| G5 | `tests/participation/join-participants-plan.test.mjs` `tests/participation/join-runtime-resources.test.mjs` `tests/join-260-262-cross.test.mjs` | 0 |
| G6 | `tests/execution/verification-reuse.test.mjs` | 0 |
| G7 | `tests/resources/exclusive-resources.test.mjs` `tests/resources/exclusive-resource-holds.test.mjs` | 0 |
| G8 | `tests/work-record/join-265-review.test.mjs` `tests/supervision/review-fix-gap.test.mjs` | 0 |
| G9 | `tests/join-249-all-cross.test.mjs` `tests/join-272-plan-board.test.mjs` | 0 |

```sh
node --import ./scripts/h217-resolve-hooks.mjs --test --test-concurrency=2 tests/adjudicate.test.mjs
GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0 node --import ./scripts/h217-resolve-hooks.mjs --test --test-concurrency=2 tests/handover/handover.test.mjs tests/handover/ticket-recovery.test.mjs tests/handover/plugin-entry.test.mjs tests/review/public-record.test.mjs
```

附加仲裁套件 27/27，隔离 Git 配置下交接和公开审查组合 40/40，两条命令退出 0。首次在日用 Git 配置下运行交接相关测试退出 1，出现 `AUTH_ROUTE_UNSUPPORTED`。只对后续子进程忽略全局和系统 Git 配置后，组合在现有断言下通过；日用配置没有改动。早期全量批次超过工具等待上限，本报告依据逐组及附加套件的有退出码结果。

本轮未关单。真实外部动作、设备及九组连成同一次用户交办的整体场景仍有缺口。
