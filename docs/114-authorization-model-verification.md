# Ghost-Hive #114 独立授权模型验收记录

日期：2026-12-26。仅使用合成任务、临时 `DSH_HOME` 的隔离 Host（DSH `0.4.0-alpha.1`）与本地回环 OpenAI-compatible 模型替身；未写入真实远端、用户配置、主 checkout 或桌面，未提交、未推送。

## 实现范围

- `plugin/dsh-ghost-hive/lib/authorization/model-selection.js`：通过官方 `AuxiliaryModel.bindSlot` 声明 `hive-authorization` 任务，解析固定授权模型及 `prepareCall` 的 `configure`。
- `plugin/dsh-ghost-hive/cordis.patch.yml`：新增偏好行 `auxiliary-model-hive-authorization`。
- `plugin/dsh-ghost-hive/lib/start/model.js`、`lib/authorization/merge-model.js`、`lib/authorization/cleanup-model.js`、`lib/release-deploy-model.js`：支持异步选择结果与官方 slot 的 `configure`；未选中、格式错误、服务故障继续失败关闭到原生人工审批。
- `plugin/dsh-ghost-hive/index.js`：绑定官方 slot，并接到开工、合入、清理、发布/部署授权；显式插件配置仍最高优先。
- `plugin/dsh-ghost-hive/package.json`：声明 `@deepseek-ai/dsh-auxiliary-model` peer 依赖并纳入 `lib/authorization/*.js`。
- `tests/authorization/model-selection.test.mjs`（先用失败测试落盘，初始运行 `ERR_MODULE_NOT_FOUND`）、`scripts/run-hive-auth-model-check.mjs`、`scripts/run-hive-auto-review-check.mjs` 与 `README.md` / `plugin/dsh-ghost-hive/docs/DETAIL.md`。

## 实际运行验证

1. `node --import file:///tmp/hive114-resolver.mjs --test tests/authorization/model-selection.test.mjs tests/authorization/start-authorization.test.mjs tests/authorization/start-model.test.mjs tests/authorization/merge-policy.test.mjs tests/authorization/cleanup-policy.test.mjs tests/cleanup-authorization.test.mjs tests/final-merge.test.mjs tests/release-deploy.test.mjs tests/release-deploy-adapters.test.mjs`
   - 退出码 0；107 tests / 107 pass。解析钩子仅在 `/tmp`，仓库无 `node_modules` 软链。
   - 其中 `tests/authorization/start-authorization.test.mjs` 的既有 `model` 档用例验证白名单命中跳过授权模型、`cleanup-policy` / `final-merge` 验证白名单优先；这些是回归覆盖，不把 #109 专属白名单集成计为 #114 实测通过项。
2. `node scripts/run-hive-auth-model-check.mjs --out /tmp/hive114-evidence.json`
   - 退出码 0；`RESULT pass`，15 项检查全部 PASS：configRowPresent、probeRowPresent、autoReviewRowPresent、hivePluginActivated、executionModelPreserved、supervisorConfigPreserved、selectionResolved、hiveTaskBound、allow、deny、malformed、failure、onlyAuthModelCalled、singleCallPerScenario、executionOrSupervisorNotCalled。
   - 隔离 Host 实际加载 `dsh-ghost-hive` 与临时探针；`ctx.auxiliaryModel` 任务 `hive-authorization` 归属含 `dsh-ghost-hive`；选择结果 `provider=hive-auth-mock, model=mock-auth, source=auxiliary-model` 且带 `configure`。
   - 本地回环收到 4 次请求，全部为 `mock-auth` 的授权请求；执行模型 `mock-exec` 与监督模型 `mock-supervisor` 未被调用，隔离 Home 的 `models.json` 执行角色保持 `mock-exec`，overlay 中监督配置保持 `mock-supervisor`。
   - 允许 → `decision=allow`；拒绝 → `decision=deny`；格式错误（`not-json`）→ `uncertain/invalid-response`；服务故障（HTTP 500）→ `uncertain/model-failure:SERVER`。每个场景恰一次调用，无重试或放行。
3. `node scripts/run-hive-auto-review-check.mjs --out /tmp/hive114-auto-review-evidence.json`
   - 退出码 0；`RESULT pass`，7 项检查全部 PASS：officialDefaultUsesPrimaryModel、manualSelectionOnlyReview、allowExecutesOnceWithSingleReview、denyFollowsNativeNeverPolicy、malformedFollowsNativeFailure、serviceFailureFollowsNativeFailure、noRetriesOrBypass。
   - 该脚本核对原生 Auto Review 的既有行为：默认跟随主模型；手动指定辅助模型只影响审查请求；允许时副作用仅一次；拒绝为 `AUTO_REVIEW_DENIED`；畸形/故障为 `AUTO_REVIEW_FAILED`，均无重试或旁路。未改动该原生行为。

## 实测限制与未计为通过项

- 隔离 Host 的模型为本地回环替身，不代表真实提供方凭据、额度或网络行为；原生审批卡片本身未在桌面交互，只实测授权适配器/原生 Auto Review 的错误结果与执行/监督模型不变。
- Hive 动作授权没有单一会话主模型上下文；偏好行设为「主模型 / primary」时官方 slot 因缺少主模型返回 `AUXILIARY_MODEL_UNAVAILABLE`，本实现按未选择失败关闭到原生人工审批。只有固定 provider/model（或可解析的共享辅助模型）可独立生效。
- 白名单先判沿用 integrated64 既有策略代码与单测；#109 专属白名单命中集成不在本单实测范围，仍标待 #109，不作为 #114 已验收项。
- 证据文件位于 `/tmp/hive114-evidence.json` 与 `/tmp/hive114-auto-review-evidence.json`；脚本每次使用临时目录并在结束时清理，输出中的 Host `token=` 已脱敏。
