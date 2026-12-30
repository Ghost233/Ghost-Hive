# #249 / #277 组合宿主集成复验

本轮固定产品候选为 `f6a4942896f68fb0877cb36f59323d91fd8205e8586d5adad811cd055e685d32`。本地复验时 `HEAD` 指向该候选，工作树包含验收脚本的集成改动。组合、四会话和交接入口均核对此候选的祖先关系及受保护输入。产品目录与候选一致。交接入口另逐个核验 274 个固定输入的内容与文件模式。

历史报告仍对应其记录的候选 `6c1241853e78594ebb3eccb93a5759fae3da397e7eaaf992d088504f6446a8fd`。本轮结果见下表，历史阶段计数及历史 G8 输出错误见各自的报告。[组合宿主](277-combined-host.md) · [四会话](277-participants-host.md) · [G8 宿主补验](277-review-host.md) · [独立验收](277-independent-acceptance.md)

| 本轮命令 | 退出码 | 观察 |
| --- | ---: | --- |
| `node ./scripts/run-277-combined-host.mjs` | `0` | 默认阶段含 G3。拆出两个子单，重复拆单零新增，替单先接新阻塞依赖再移旧依赖。父单由工具创建 1 条计划及 2 条审计评论，另有 1 条模拟外部普通评论。两个子单互链评论独立计数。主管交办人工回合为 1，G8 标为 `not-run`。 |
| `node ./scripts/run-277-combined-host.mjs --review` | `1` | 默认阶段完成。显式进入 G8 后在 `phase7-1-dev-candidate-c1` 遇 `NESTED_SANDBOX_UNAVAILABLE`，缺少提交 `c1` 和原生 `[HIVE-TEST]`，按原断言停止。 |
| `node ./scripts/run-277-participants-host.mjs` | `0` | `single` 和 `control` 均通过。四席同时占满，等待/恢复为 `4 → 3 → 4`，计划步骤全部完成，主管交办阶段分别为 1 和 4 个人工回合。 |
| `node ./scripts/run-249-acceptance-host.mjs` | `0` | 完整候选校验通过，原生无本地账本恢复和同工作树交接均通过。集成提交后须再运行一次，以记录新 `HEAD` 的校验结果。 |
| `node --import ./scripts/h217-resolve-hooks.mjs --test scripts/fixtures/277-review-sanitize.test.mjs tests/capacity/review-output-contract.test.mjs` | `0` | 4 项通过。覆盖脱敏以及审查、复审与仲裁入口在排队、启动中和已启动时的输出结构。 |

## G8 失败证据

显式运行中，自审、开发者原生 fork 子会话及指定独立审查者的启动调用均返回已登记全局队列、尚未投递。审查池中首轮仍为 `queued`，延迟原因码为 `CANDIDATE_UNCHANGED`。三次调用的 `toolIsError`、`hitOutputSchemaError` 和 `rejected` 均为 `false`。宿主探针验证的是通过输出校验后的排队文本，结构化 `record` 字段由上述定向测试验证。历史报告里的 `value.record` 对象类型错误在本轮未复现。

候选仍停在派发起点，独立性拒绝尚未验证。提前仲裁因缺少指定审查登记被拒绝。正式审查和仲裁记录均为 0，主管人工回合增量为 0，父单评论由 4 条维持为 4 条，其中唯一计划评论为 1 条。完整审查成功路径按第 7 阶段开始前后的实际评论增量核对写入，保留阶段 1–6 的独立计数断言。三轮正式审查和自动仲裁仍待宿主复验。

## 本地证据与清理

隔离宿主使用临时 Git、假 `gh` 和回环模型桩。临时目录均已移除，自启进程均退出，页面客户端使用数为 0。证据 JSON 由上述命令生成，存于被 Git 忽略的 `docs/evidence/`。默认汇总为 `277-combined-host.json`，显式汇总为 `277-combined-with-review.json`，显式失败快照为 `277-combined-failure.json` 和 `277-review-host-failure.json`。四会话和交接分别生成 `277-participants-host.json` 及分场景证据、`277-isolated-host.json`。对本地证据的模式扫描未命中明文认证令牌、Bearer 值、用户目录、临时路径或 `hostLogTail` 字段。
