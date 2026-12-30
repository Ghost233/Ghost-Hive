# Ghost-Hive #278 Local-Only Network Isolation (`scripts/278-isolation/`)

可复用的本地网络隔离模块，用于在不改动 DSH 安装、日用 profile、防火墙或共享脚本的前提下，为 `scripts/278-review/run-279-review.mjs` 的临时 DSH web profile 提供**配置层 + 操作系统内核层 + Host JS 纵深防御**的三层本地隔离。

## 为什么需要三层

1. **DSH 0.4.0-rc.1 默认 `web` profile 的缺口**：顶层 `tool-web` 虽然禁用，但 `preset-standard` / `chat` / `ptc` / `cordis` 各自挂载了 `tool-web`（`inject: ['tools','web','systemPrompt','agents']`），且顶层 `web` / `web-fetch-http` / `web-search-deepseek` / `web-deepseek-api` / telemetry / `llm-deepseek*` / `ui-cua` / `mcp-*` / `preset-minimal` 默认启用。
   - `#282` 实际泄漏路径：执行者（`standard` + `workspace-write`）调用 `web_fetch` 请求了合成 GitHub URL（404）。
2. **内置 Seatbelt 不限制网络**：`@deepseek-ai/dsh-sandbox-local` 内置的 macOS Seatbelt profile 只拒绝 `file-write*`，**不拒绝 `network-outbound` / `network-inbound` / `network-bind`**。
3. **macOS 禁止嵌套 `sandbox-exec`**：外部已处于 Seatbelt 内时，内层 `sandbox-exec` 报 exit 71（`sandbox_apply: Operation not permitted`）。因此通过 DSH 官方 `dsh-sandbox-local` `config.runnerCommand` + `runnerFailureSignatures` 钩子替换为**单一非嵌套** SBPL profile，同时表达文件写权限与全网络拒绝。
4. **必须保留本地 RPC 依赖链**：`@deepseek-ai/dsh-api-remote-access`（`remote-access`）和 `@deepseek-ai/dsh-api-remotes`（`api-remotes`）是 DSH 进程内 RPC 访问控制与 BFF 层（已核实无出站 URL/socket 调用）；禁用 `remote-access` 会阻塞 `typert-gateway`、`session-controller`、`workspace-controller` 和 `hive-278-review-probe` 激活。

## 组成

- `seatbelt-localonly-runner.mjs`：DSH `sandbox-local.config.runnerCommand` 入口。严格解析 `bwrapProfileArgs(policy)`（未知 flag / 非根目录 `--ro-bind` / `--bind / /` / 缺失 `--` 一律 exit 126 带 `hive-278-localonly-runner: ` 签名失败关闭），生成单层 SBPL：
  - `(deny network-outbound)` / `(deny network-inbound)` / `(deny network-bind)`（含回环，模型 shell 无需任何本地端口）
  - `(deny file-write*)` + `/dev/null`；仅 `workspace-write` 放行工作树根和 `/tmp`（**不再**放行整个 macOS `os.tmpdir()` `/var/folders/.../T/`；同时在子进程环境中将 `TMPDIR` / `TMP` / `TEMP` 固定到 `/tmp`）。
  - 保留原生 Git（`GIT_ALLOW_PROTOCOL=file`、`GIT_TERMINAL_PROMPT=0`、禁用系统/全局配置）和只读 `gh` shim，清除代理环境变量。
- `host-loopback-guard.mjs`：Host Node 进程的 `--import=...` 纵深防御预加载守卫。拦截 `net` / `tls` / `http` / `https` / `fetch` / `dgram` / `dns` 出站，非回环或未放行回环端口直接抛出 `err.code = 'EPERM'`（`hive-278-loopback-guard:` 前缀）；`fetch` 显式拒绝 `init.redirect === 'follow'`，并将默认 `Request` / 未指定 `redirect` 的请求钳制到 `redirect: 'error'`；`HIVE_278_LOOPBACK_GUARD_STRICT=1` 下拒绝一切出站（包括回环与 unix socket）。
- `index.mjs`：
  - `DISABLED_PLUGIN_IDS` / `FORBIDDEN_SESSION_TOOLS`
  - `parseStrictLoopbackUrl()` / `selectStrictLoopbackModelRoute()`：要求显式 `http://` 回环 URL，**禁止自动回退到其他路由**，`redirect: 'error'` 并显式拒绝 3xx。
  - `buildLocalOnlyOverlayYaml()` / `buildPresetToolWebDisableYaml()` / `mergeLocalOnlyOverlayYaml()`：追加正式 Cordis loader patch 层（禁用外网插件以及 `preset-chat` / `preset-ptc` / `preset-cordis` / `preset-minimal`；传入 `baseDumpedConfigYaml` 时，按实际 `web` profile 导出覆盖 `preset-standard` 的 `config` 并将嵌套 `tool-web` / `tool-plugin-market` / `tool-plugin-manager` 强制 `disabled: true`，同时保留全部 `!!js` 表达式；挂载 `runnerCommand` + `runnerFailureSignatures`，移除 `danger-full-access`，保留 `read-only` 与可选 `workspace-write`）。
  - `buildLocalOnlyEnv()`：串联 `host-loopback-guard.mjs` 与现有 `NODE_OPTIONS`（如 `h217-resolve-hooks.mjs`），仅放行显式 `modelRoute` 端口与调用方指定端口，禁用 telemetry 并清除代理变量。
  - `verifyOverlayIsolation()`：对 `dsh --dump-config` 输出做失败关闭静态校验（含校验所有已启用 `preset-*` 不存在未禁用的嵌套 `tool-web` / `tool-plugin-market`）。
  - `verifySessionToolSurface()`：校验父/子会话工具列表不含 `web_fetch` / `web_search` / `plugin_market`。
  - `verifyLocalOnlyRunner()`：使用临时回环金丝雀监听对 `seatbelt-localonly-runner.mjs` 做启动前主动失败关闭预检（校验 read-only/workspace-write 均以 `EPERM` 拦截 TCP、金丝雀命中数为 0、read-only 禁写、workspace-write 目录内外隔离、非法 flag 失败关闭）。
- `isolation.test.mjs`：6 项离线测试（前 5 项无需启动 DSH 宿主；第 6 项启动临时 DSH web profile，通过 `/direct-tool`（`toolName`/`args`）和本地 SSE stub 启动真实原生 `subagent`，校验父子会话工具清单、`request/header` `headerTools` 与子会话/父会话 Seatbelt `EPERM` + 金丝雀 0 命中）。

## 接入 `scripts/278-review/run-279-review.mjs` 所需的最小调用方改动（未修改共享脚本）

1. 模型路由解析改用 `selectStrictLoopbackModelRoute({ modelUrl, model })`，移除对 `fetchModels` 默认跟随重定向和备用路由回退的依赖。
2. 初始化临时 `web` profile 时保存 `--from-default-profile web --dump-config` 输出（`baseDump.stdout`），生成 overlay 后调用 `mergeLocalOnlyOverlayYaml(baseOverlay, { nodeExecutable: DEFAULT_NODE, runnerPath: RUNNER_PATH, sandboxDefaultMode: 'read-only', includeWorkspaceWritePreset: true, baseDumpedConfigYaml: baseDump.stdout })`。
3. 构造宿主 env 时包一层 `buildLocalOnlyEnv({ baseEnv: hostEnv, modelRoute, allowedLoopbackPorts: [] })`。
4. 启动宿主前执行 `verifyLocalOnlyRunner({ nodeExecutable: DEFAULT_NODE, runnerPath: RUNNER_PATH })` 和 `verifyOverlayIsolation(dumpStdout)`，任一 `ok !== true` 立即失败关闭。
5. （可选复核）对父/子会话实际工具清单调用 `verifySessionToolSurface(tools)`。

## 验证命令

```bash
NODE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
# 1. 快速离线测试（不启动 DSH 宿主，约 1.3s）
"$NODE" --test --test-name-pattern="parseBwrapProfileArgv|verifyLocalOnlyRunner|seatbelt runner|selectStrictLoopbackModelRoute|host-loopback-guard" scripts/278-isolation/isolation.test.mjs

# 2. 完整离线测试（含临时 DSH web profile + 原生 subagent + 本地 SSE stub）
"$NODE" --test --test-reporter=spec --test-name-pattern="real temporary DSH web profile" scripts/278-isolation/isolation.test.mjs
```

## 局限与风险

- `host-loopback-guard.mjs` 是 Host Node 进程内的 JS 纵深防御，**不是**对 Host 进程本身的 OS 内核沙箱（因 macOS 禁止嵌套 Seatbelt，且 Host 需要访问本地回环模型端口）；`node:http2`、原生 C++ 插件、worker 线程或 Host 直接 spawn 的非工具子进程不在 JS 钩子覆盖范围内。
- `seatbelt-localonly-runner.mjs` 依赖 macOS `/usr/bin/sandbox-exec`（非 darwin 平台失败关闭），Apple 标记为 deprecated 但当前 macOS 27.2.1 可用。
- `dsh-sandbox-local` 配置 `runnerCommand` 后跳过其内置 `true` 探针，因此**必须**在启动前运行 `verifyLocalOnlyRunner()`。
- 若外层进程本身已处于受限 Seatbelt 沙箱中，`seatbelt-localonly-runner.mjs` 会因嵌套限制以非零退出失败关闭；需由无外层 Seatbelt 的父进程（如根会话）复测。
