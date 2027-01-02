# Changelog

## 2027-01-02 — 兼容并纠偏 WorkBuddy/DeepSeek DSML 工具封装格式（`<｜DSML｜invoke name="cortex_tool">`）

1. **工具协议防偏与 DSML 解析兼容**（`packages/protocol/src/tool-envelope.ts`）：
   - 在 `buildToolEnvelopeSystemPrompt` 与 `buildToolEnvelopeReminder` 中明确禁止 `<｜DSML｜...>` / `<invoke>` 标签并澄清 `cortex_tool` 仅为文本包裹标签、绝非函数名。
   - 增强 `parseInvokeTags` 与 `EMPTY_FUNCTION_CALLS_RE` / `detectDegenerateLoop`：完整支持 `<｜DSML｜calls>` / `<｜DSML｜function_calls>` / `<｜DSML｜invoke>`（含全角 `｜`/半角 `|`、多竖线与空格变体、`string="true"` 保留字符串类型），并自动解包误将 `cortex_tool` / `tool_call` 当成函数名的 JSON/参数封装（含尾部错配 `</｜DSML｜parameter>` 容错），继续严格按本轮声明的工具白名单过滤。
2. **补充单元测试与 WorkBuddy CN 契约测试**（`tests/unit/tool-envelope.test.ts`、`tests/contract/workbuddy-cn-adapter.test.ts`）。

---

## 2027-01-02 — 全链路安全加固、并发与生命周期修复、SQL 性能优化及属性/不变量测试体系

1. **后端公共抽象去重与流式/进程生命周期加固**（`packages/backends/src/shared/async-utils.ts`、`packages/backends/src/shared/sse-chat.ts`、`packages/backends/src/families/{antigravity,codex,lobsterai,openai-http,phanthy,trae,workbuddy}/`、`packages/backends/src/index.ts`）：
   - 抽取共享 `AsyncEventQueue`、`sleepWithAbort`、`maskPhone`、`extractPlainTextContent`、`extractBase64Images`、`formatPromptTranscript`、`assertOwnedRegularFile` / `assertOwnedRegularFileSync`、`readChunkWithAbort`、`iterateSsePayloads`（按 WHATWG SSE 规范处理 `\r\n\r\n` 与 `data:` 单空格剥离，带 abort 竞态与 120s 空闲超时），消除 `openai-http` 重复 SSE 解析并统一错误/调试追踪。
   - 强化 `CodexBackend`（环境变量白名单改走 `pf.process.baseSystemEnvKeys`、多轮历史转发、`stdin` 错误隔离、`stderr` 尾日志上抛、30s RPC 超时、`extraBlockedPaths` 阻断 `dataDir`）、`AntigravityBackend`（并发 `activeProcesses` 在 `sessionFactory` 前占位防雪崩、`async close()` 清理）、`WorkBuddy`（HTTPS OAuth URL 校验、流式端口分段边界解析 `(?![0-9])` 与 `isAlive()` 温进程回收）、`PhanthyWork`（SSE 提前 EOF 检测、`CodeoSessionHost.close()`）、`LobsterAI`（去除全盘 `listLoopbackListeningPorts` 扫描、401/`ECONNREFUSED` 自动失效 DSH 端口缓存）及各处只读 SQLite 打开前的 `assertOwnedRegularFile*` 防符号链接校验。
2. **TRAE Bridge 与 Windows 平台适配安全升级**（`packages/backends/src/families/trae/{index,catalog}.ts`、`packages/backends/src/families/trae/bridge-runtime/{bridge.mjs,page-bridge-src.mjs}`、`packages/platform/src/adapters/win32.ts`、`scripts/{service,check-deps}.ts`）：
   - `bridge.mjs` 强制校验证明环回的 `Host`/`Origin`、使用 `crypto.timingSafeEqual` 校验 Bearer、`--remote-allow-origins` 限定 `127.0.0.1`、未鉴权 `/health` 仅返回 `{ ok, connected }`、`Inspector.targetCrashed`/`ws.onclose`/`shutdownBridge` 主动中止悬空 HTTP SSE；`page-bridge-src.mjs` 增加逐流空闲超时与 `ahaIpc` 断连清理，限制 `earlyChunks` 队列上限；`trae/index.ts` 增加图片上传域名防 SSRF 校验、`redirect: "error"`、`readChunkWithAbort` + `\r?\n\r?\n` 解析与托管退出清理。
   - `win32PlatformAdapter` 改用 `resolveWinSystemExe` + `-EncodedCommand` UTF-8 PowerShell 执行，消除中文错误信息乱码，修复 `findProcessPidByArg` 自匹配、`stopWindowsGatewayProcesses` 精确匹配 `dataDir\cortex-service.cmd`，并为 `CortexWin` P/Invoke 增加本地用户目录 DLL 缓存；`scripts/service.ts` 支持读取 SQLite `listen_address`；`scripts/check-deps.ts` 扩展扫描 `.mjs`/`.js` 并禁止 `packages/* -> apps/*`。
3. **网关、协议、存储、隐私、调度与管理台全量加固**（`packages/{contracts,privacy,storage,protocol,session,control-plane,orchestrator}/`、`apps/gateway/`、`apps/admin/`）：
   - 统一脱敏模块 `@cortex/contracts` `redact.ts`（`ErrorLogger` / `appendDebugTrace` 输出合法 JSONL）、`EnvelopeSecretStore` 防损坏密钥抹库与并发一致性、`PrivacySession` `id` 字段修正与转义引号 KV 拦截、`TOML`/`JSONC` 配置注入防护、非环回绑定强鉴权、`admin-api` UTF-8 `timingSafeEqual` 与同源校验、`CSV` 公式注入转义。
   - `RequestStore`（`GROUP BY` 合并概览查询、`countByAlias()` 索引统计、`LIKE ESCAPE` 转义、读写校验 `safeJsonParse`）、`ApiKeyStore`（>=60s 节流写 `last_used_at`、失败回滚）、`SwrCache`（`epochs` 防过期回填 + `maxStaleMs`）、`SessionPool`（`activeHandles` 上限覆盖新建与复用、`abort()` 先关后放）、`tool-envelope` 栈式平衡扫描与三协议 SSE 尾帧/用量保全、`CheckinService` 动态 `Intl.DateTimeFormat` 时区防 DST 漂移、`RoutingPipeline` 真实配额评分与 CJK 加权估算、Admin 前端事件解绑/生命周期清理/鉴权文件下载。
4. **新增确定性属性测试与不变量测试套件**（`tests/_helpers/property.ts`、`tests/unit/{security,admin-and-storage,runtime,backend-lifecycle}-invariants.test.ts`）：
   - 将所有关键修复固化为不变量 I1–I10 与 Mulberry32 属性测试（全仓 20 个测试套件共 129 项测试通过、`tsc --noEmit` 0 错误、`check-deps.ts` 112 文件 0 违规）。

---

## 2027-01-02 — 请求日志真服务端分页、折叠页码条与完整日期展示

1. **后端新增真实页码分页**（`packages/storage/src/request-store.ts`、`apps/gateway/src/admin/usage-requests.ts`）：
   - `RequestStore.list` 支持 `offset` 分页参数（与原有 `cursorTs` + `cursorId` 游标分页完全兼容）。
   - `GET /admin/api/requests` 支持 `page` 参数校验，返回真实 `total`、`page`、`limit`、`totalPages` 与对应页数据，突破原前端固定仅拉取最近 200 条的限制。
2. **公共分页组件改为标准 `...` 折叠**（`apps/admin/js/format.js`、`apps/admin/styles/app.css`）：
   - 新增 `buildPageItems`，超过 7 页时自动用 `...` 折叠，最多显示 7 个页码槽位，解决请求日志 / 模型 / 路由表页码按钮横向铺满换行的问题。
3. **请求日志页改造与时间列补全日期**（`apps/admin/js/views/requests.js`、`apps/admin/js/format.js`）：
   - 改为按页与每页条数向服务端实时翻页（含输入防抖、保焦、竞态序号保护），显示真实全库总条数；时间列新增 `formatRequestTime` 展示 `MM-DD HH:mm:ss`（跨年展示 `YYYY-MM-DD HH:mm:ss`），并在详情抽屉补充完整请求时间。
4. **补充单元测试与集成测试**（`tests/unit/admin-format.test.ts`、`tests/integration/gateway-hardening.test.ts`）。

---

## 2026-12-31 — 原生 HTTP 渠道 `<cortex_tool>` 流式兜底解析与 JSON 换行容错

1. **加固多行 JSON 工具参数解析**（`packages/protocol/src/tool-envelope.ts`）：
   - `parseToolCallInner` 对直接解析失败的 JSON 自动转义字符串内的原始换行/回车/制表符等控制字符后重试，减少非原生渠道（Antigravity / WorkBuddy / TRAE）在长 `prompt` 下因换行漏出 `<cortex_tool>` 到多 Agent 历史的概率。
2. **新增私有标签流式解析器并在网关编排层兜底**（`packages/protocol/src/tool-envelope.ts`、`packages/orchestrator/src/pipeline.ts`）：
   - 新增 `createCortexToolStreamParser(declaredToolNames)`：**仅匹配网关私有 `<cortex_tool>...</cortex_tool>`**（不碰 `<tool_call>` 或 `<invoke>`），严格按本轮声明的工具名白名单过滤；普通文本零延迟透传，未闭合或未声明工具原样放行。
   - `RoutingPipeline` 对 `hasTools === true` 的 `nativeHttp` 渠道（如 PhanthyWork）统一挂载该流式解析器：即便多 Agent 混用场景下被历史样本带偏吐出 `<cortex_tool>` 文本，也能当场还原为标准 `tool_call`（并还原隐私脱敏占位符、修正 `finishReason = "tool_calls"`）。
3. **补充单元测试**（`tests/unit/tool-envelope.test.ts`、`tests/unit/error-logging.test.ts`）。

---

## 2026-12-30 — 修复 TRAE 长上下文下工具声明被淹没及 `cloud_agent` `finish` 交接提示

1. **调整 `Client tools` 插入位置**（`packages/backends/src/families/trae/index.ts`）：
   - `buildFreshPayload()` 将 `buildToolEnvelopeSystemPrompt(...)` 从最开头移至前置 `system`/`developer` 消息**之后**、对话消息**之前**，与 WorkBuddy / Antigravity 保持一致，避免长客户端系统提示词把 `Client tools` 淹没。
2. **修正 TRAE 专属尾部控制提示**（`packages/backends/src/families/trae/index.ts`）：
   - `buildTailControlMessage(toolNames)` 移除与 TRAE `cloud_agent` 矛盾的 “Native function calling has 0 tools registered” 表述，改为显式说明只有 `finish` 工具可将回复交回外部客户端、禁止把宿主占位工具或客户端工具当作原生 TRAE 工具调用，并在首轮与会话复用增量轮次都动态列出 `Active client tools for this turn: [...]`。
   - 不改动 WorkBuddy、Antigravity、`pure_relay_agent.prompt`（保持空字符串）。
3. **补充契约测试**（`tests/contract/trae-phanthy-lobsterai-adapters.test.ts`）：
   - 验证 `CLIENT_LONG_SYSTEM_PROMPT < Client tools: < first question < Response-format control:` 顺序，以及首轮和续轮均包含 `Active client tools for this turn: [ls]` 与 `` `finish` ``。

---

## 2026-12-30 — PhanthyWork 支持定时静默拉起签到并在 60 秒后仅关闭自启句柄

1. **平台适配层新增 `runSilentDesktopSession`**（`packages/platform/src/adapters/{types,darwin,win32}.ts`、`packages/platform/src/desktop-launch.ts`）：
   - 先检测进程/Bundle ID 是否已在运行；**已运行则直接跳过**（`already_running`），绝不干扰或关闭用户正在使用的桌面端。
   - **未运行时静默拉起**：macOS 通过 AppKit `NSWorkspaceLaunchWithoutActivation | NSWorkspaceLaunchAndHide` 无焦点隐藏启动，Windows 通过 `Start-Process -WindowStyle Minimized` 最小化启动；等待 60 秒后仅关闭本次拉起的句柄，不按进程名强杀。
   - `getDesktopAppCandidates` 支持 `CORTEX_PHANTHY_APP` 覆盖安装路径。
2. **调度与后端接入**（`packages/contracts/src/channel.ts`、`packages/backends/src/families/phanthy/index.ts`、`packages/control-plane/src/checkin.ts`）：
   - `CheckinService` 将 `desktop_launch_only` 纳入每日独立随机调度（受各渠道「自动」开关控制，默认关闭）；定时触发时不要求桌面端已连接，记录 `desktop_started` / `already_running_desktop`（保持 `final = 0, earned_points = 0`）并自动顺延到次日。
   - 手动点击「唤起桌面端」维持原行为（正常打开且不自动关闭）。
3. **管理台卡片**（`apps/admin/js/views/channels.js`）：
   - PhanthyWork 卡片新增「自动」开关与下次自动唤起时间，区分展示「已唤起桌面端」「桌面端运行中（已跳过）」「唤起失败」。

---

## 2026-12-30 — 强化 `<cortex_tool>` 防原生调用反射提示词与历史消息 Few-Shot

1. **去 OpenAI 工具包装与明确禁止原生调用提示**（`packages/protocol/src/tool-envelope.ts`）：
   - `buildToolEnvelopeSystemPrompt` 移除 `{ type: "function", function: ... }` 包装，改为简洁 `{ name, description, parameters }`；明确说明宿主注册了 **0** 个原生工具，原生调用必定报 `'not available in given tool list'`，必须以纯文本输出 `<cortex_tool>{"name":"...","arguments":{...}}</cortex_tool>`。
2. **历史 `assistant.toolCalls` 统一渲染为 `<cortex_tool>`**（`packages/protocol/src/tool-envelope.ts`、`packages/backends/src/families/{trae,workbuddy,antigravity}/index.ts`）：
   - 新增 `formatToolCallsAsEnvelope`，在多轮长对话中为模型提供持续的 `<cortex_tool>` 格式示例，防止长上下文下退回原生工具调用。

---

## 2026-12-30 — 修复 macOS 隔离钥匙串弹窗与 TRAE 云端 `<tool_call>` 截胡

1. **消除隔离 TRAE `bundleSeedID` 钥匙串弹窗**（`packages/platform/src/adapters/darwin.ts`、`packages/backends/src/families/trae/bridge-runtime/bridge.mjs`）：
   - `darwin.buildIsolatedHomeEnv` 在 `ensureDirs: true` 时仅于隔离目录 `data/trae-bridge/home/Library/Keychains/` 下创建并解锁独立的空 `login.keychain-db`（绝不触碰用户真实 `~/Library/Keychains`）。
   - Electron 启动参数补充 `--use-mock-keychain`，静音 Chromium 自身 Keychain 提示。
2. **工具提示词改为非原生 `<cortex_tool>`，解析器保持双兼容**（`packages/protocol/src/tool-envelope.ts`、`packages/backends/src/families/antigravity/index.ts`）：
   - 提示词改用 `<cortex_tool>{"name":"...","arguments":{}}</cortex_tool>`（无随机码、纯文本不包裹），并明确禁止原生函数调用或 `<tool_call>`，防止 TRAE 云端将工具调用截胡报错（`Tool's name ... is not available in given tool list`）。
   - 解析器与退化循环检测同时兼容 `<cortex_tool>` 和原生 `<tool_call>` / `<minimax:tool_call>` / `<function=...><parameter=...>` / `<invoke>`（严格按本次声明的工具名白名单过滤），兼顾 TRAE 防截胡与 WorkBuddy 原生习惯兜底。

---

## 2026-12-30 — 修复 TRAE Bridge 双端后台隐藏失效与启动弹窗守卫

1. **macOS JXA 窗口隐藏修复**（`packages/platform/src/adapters/darwin.ts`）：
   - 修复 JXA 中 `NSRunningApplication.hide` / `unhide` 被暴露为属性 getter 导致 `app.hide()` 静默抛错的问题，改为兼容 getter/函数的调用，并在隐藏前检查 `app.isHidden`；`findProcessPidByArg` 额外排除 `/usr/bin/open` 与 `crashpad` 子进程。
2. **Windows Win32 窗口过滤修复**（`packages/platform/src/adapters/win32.ts`）：
   - `setProcessWindowVisibility` 新增 `IsWindowVisible`、`GetWindowTextLength`、`GetClassName` 过滤：隐藏时处理所有可见顶层窗口（含启动闪屏与主窗口 `Chrome_WidgetWin_1`），唤出时仅恢复真实 UI 窗口，避免误弹隐藏的 `Chrome_WidgetWin_0` 空白窗；`findProcessPidByArg` 同步排除 `crashpad` 子进程。
3. **启动隐藏守卫串行化与覆盖加宽**（`packages/backends/src/families/trae/bridge-runtime/bridge.mjs`）：
   - 新增 `hideInFlight` 互斥与 `lastLoggedHiddenPid` 日志去重，启动后台模式时覆盖 `0.5s ~ 12.5s` 并在 CDP 注入后额外补一次 `1.5s` 隐藏检查；用户点击「打开窗口」切到 `visible` 后立即清除守卫定时器。

---

## 2026-12-30 — 直连 `<tool_call>` 工具协议、兼容多思考参数路径与 GUI 客户端参数展示

1. **工具信封改为直连 `<tool_call>` 并完整支持原生 XML/JSON 变体**（`packages/protocol/src/tool-envelope.ts`、`packages/backends/src/families/{workbuddy,antigravity,trae}/index.ts`）：
   - 移除 `<gateway_result_nonce>` / `<gateway_text_nonce>` 随机码外壳及后端 session 中的 `nonce`，提示词直接要求使用标准 `<tool_call>{"name":"...","arguments":{}}</tool_call>`，无工具调用时直接输出纯文本。
   - `parseToolEnvelopeResponse` 支持 JSON `<tool_call>`（含代码块包裹与并行多调用）、XML `<function=...><parameter=...>`（兼容省略闭合标签、自动解析 JSON 数组/对象/数字/布尔参数）、以及 Anthropic 风格 `<invoke name="...">`，并严格按本次声明工具名白名单过滤，未声明工具保持原文不误剥离。
   - 调整 `detectDegenerateLoop`，允许单轮合法的并行 `<tool_call>`，仅拦截未闭合泛滥（≥5）、过量标签（≥20）或连续完全重复调用（≥5）/ 重复行（≥14）。
2. **扩展 OpenAI Chat 思考强度参数兼容性**（`packages/protocol/src/{openai-chat,effort-map}.ts`）：
   - 依次兼容 `reasoning_effort`、`reasoning.effort`、`output_config.effort` 与 `thinking`（`type: "disabled"` / `budget_tokens`）；`normalizeEffortInput` 新增 `"关闭"` → 关闭思考、`"默认"` / `"default"` → 回退路由默认档位。
3. **GUI 客户端页展示自定义模型参考参数**（`packages/control-plane/src/model-catalog.ts`、`apps/gateway/src/admin/routes.ts`、`apps/admin/js/views/agents.js`、`apps/admin/styles/app.css`）：
   - 新增纯内存同步方法 `computeRouteAdvertisedLimits` 并在 `GET/POST/PUT /admin/api/routes` 返回 `effectiveContext`、`maxOutputTokens`、`reasoning` 与 `reasoningEfforts`。
   - 管理台 `Trae`、`WorkBuddy 国内版`、`WorkBuddy 国际版` 页面新增「思考参数名（`reasoning_effort`）」复制栏，并将可用模型卡片化展示输入上下文、最大输出（点击复制精确整数）与支持的思考强度档位（点击复制）。

---

## 2026-12-30 — TRAE Bridge 后台静默运行、自动复用桌面登录态与只读 Token

1. **平台适配层扩展后台启动与窗口显隐**（`packages/platform/src/adapters/{types,darwin,win32}.ts`）：
   - `PlatformProcessAdapter` 新增 `spawnGuiApp`、`findProcessPidByArg`、`setProcessWindowVisibility`。
   - macOS 使用 `open -n -j -g -W` 后台无焦点启动 + AppKit JXA `NSRunningApplication.hide()` / `unhide()`（零辅助功能弹窗）；Windows 使用 `windowsHide` + 隐藏 PowerShell Win32 `ShowWindow`（`SW_HIDE` / `SW_RESTORE`）；全程遵守 `check-deps.ts` 平台隔离门禁。
2. **Bridge 守护进程后台化与受控端点**（`packages/backends/src/families/trae/bridge-runtime/bridge.mjs`）：
   - 追加 3 个 Chromium 防后台节流参数（`--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows`、`--disable-renderer-backgrounding`）。
   - 支持 `TRAE_BRIDGE_WINDOW_MODE=background|visible`，并在后台模式启动后与 CDP 注入后自动确保窗口隐藏（用户主动唤出后不再强行隐藏）。
   - 新增带 `Bearer bridgeToken` 鉴权的 `POST /window`（`show`/`hide`）与 `POST /shutdown`（精确匹配 `--user-data-dir=` 后再结束隔离 Electron，绝不误杀桌面 Trae）。
3. **只读 Token 与自动复用桌面登录态**（`packages/backends/src/families/trae/{auth,credits-and-checkin,index}.ts`）：
   - 移除 Cortex Node 侧私刷 `ExchangeToken` 的风险，`TraeAuthManager.getValidSession` 改为纯只读磁盘（遇 401 时仅当磁盘出现新 JWT 才重试），刷新权唯一归属官方 Electron 主进程。
   - 新增 `seedBridgeStorageFromDesktop`：隔离 Bridge 未登录而桌面已登录时，启动前以只读源原子复制 `storage.json` 到隔离目录（`0600`），免扫码直接使用；推理前自动触发预置与后台启动；`getAuthStatus` 如实展示「复用桌面登录（按需后台启动）」。
   - 修复 `show_bridge_window` / `bootstrap_bridge_login` 在 Bridge 已运行时直接早退的问题，改为唤出后台窗口；新增 `start_bridge_background`、`hide_bridge_window`、`sync_desktop_account`。
4. **管理台 TRAE 配置抽屉精简**（`apps/admin/js/views/channels.js`）：
   - 清晰展示后台运行状态与登录来源（复用/独立/账号不一致），按状态精简为「后台启动（免扫码）」「打开窗口」「隐藏到后台」「同步桌面账号」，并在首次扫码登录成功后自动隐藏回后台。

---

## 2026-12-30 — 安全加固、架构解耦收口与打通 Anthropic / Responses 全量协议

1. **安全与数据正确性修复**：
   - 管理台静态页与 `/admin/api/*` 强制校验 `Host` 白名单（`localhost` / `127.0.0.1` / `[::1]` 及端口匹配）并加固 `Origin`/`Referer` 同源检查，封堵 DNS Rebinding 窃取 session 链路。
   - 路由流水线严格执行 `channel_settings` 行存在语义（未添加或已移除的内置渠道不再接流量）。
   - 统一 `systemText` 折入 `messages` 作为唯一来源后再做隐私加密与反向减法清洗，消除明文旁路和 Antigravity 双重拼接。
   - 修复 `openai-http` SSE 提前 EOF 伪造 `finish_reason: "stop"` + `[DONE]` 的缺陷；流水线校验 `sawDone` 并在缓冲前导 `usage`/`host_summary` 事件后再提交响应头，中途断流按协议写错误帧且落库 `midstream_error:<code>`；错误 `type` 统一为 6 值标准枚举并脱敏未知 500。
   - `client-config-merger`：OpenCode 切回 `provider.cortex`（保留历史自定义模型并按 `previousSyncedRoutes` 精确清理取消勾选的路由）；新增行级 TOML 语法校验（损坏 `config.toml` 直接中止不覆盖不建脏备份）并一并清理 `[model_providers.cortex.*]` 子表；备份文件立即 `chmod 0600`；`preview-write` 不再持久化偏好；`GET /clients` 不再隐式建 Key；`getKeyByName` 仅返回启用中的 Key。
   - 下架未实现的 `qoder` 占位渠道，避免误添加触发自动签到失败。
   - 删除未使用的多层 `scope_grants` 授权逻辑，`deleteKey` 清理关联行而非写入 `scope='*'`；SQLite 增加 `PRAGMA busy_timeout = 5000;`。
2. **管理接口与设置修复**：
   - 启动监听端口改为 `opts.port > CORTEX_PORT > app_settings.listen_address > 3425`；`PUT /settings` 支持数字/字符串端口校验、窗口整数取整及沙箱部分更新保留。
   - `GET /admin/api/requests` 透传 `cursorTs`/`cursorId` keyset 游标并校验 `limit`；CSV 导出规范转义。
   - `PUT /models` 与 `model-catalog` 保留显式清空的 `null` 窗口/最大输出（不再被旧缓存 `??` 复活）并校验正整数。
   - `POST /channels` 保存用户输入实例名；`PUT /channels/:id/settings` 校验渠道存在并支持更新 `openai:*` 的 `name`/`baseUrl`/`apiKey`/`effortFieldPath`。
   - `POST/PUT /routes` 对 `pinModel` 显式返回 400，严格校验 `strategy`、`toolPolicy` 与每条候选的 `effort`；路由编辑器新增 `host` / `raw` 实时琥珀色预警。
   - `GET /doctor` 改为真实检查 SQLite、本地 13 个 SVG 图标与 Codex CLI 定位；`PUT /keys/:id` 仅在传入布尔值时更新 `enabled`。
3. **架构解耦收口**：
   - `SwrCache` 下沉至 `@cortex/contracts`（`@cortex/storage` 保留 re-export），L3 渠道族实现零 `@cortex/storage` 导入；加强 `scripts/check-deps.ts` 检查子路径与相对路径跨包逃逸。
   - 选路、`GET /v1/models`、路由 `effectiveContext` 与客户端预览改用纯内存 `peekModel`（零阻塞网络 I/O）。
   - `BackendAdmin` 新增可选 `close()`、`DynamicChannelRegistry` 新增 `closeAll()`，网关关闭时统一释放后端运行时与活跃连接；`probeCache` 改为网关实例作用域；`RoutingPipeline` 封装 `getCooldown` / `clearCooldown`；`SessionPool` 增加 `.unref()` 定时空闲回收。
4. **打通 Anthropic `/v1/messages` 与 OpenAI `/v1/responses` 全量协议**：
   - 完整实现双向工具调用（`tool_use`/`tool_result`、`function_call`/`function_call_output`）、图片块、`tool_choice`、`max_tokens`/`previous_response_id` 校验与 `msg_`/`resp_` 规范 ID。
   - 新增 `createAnthropicSseEncoder` 与 `createOpenAIResponsesSseEncoder` 并在网关按 `stream: true` 真实流式输出 SSE（不含 `[DONE]`），同时补齐 `x-cortex-request-id` 等响应头。
   - 思考档位优先级保持**客户端选定档位优先，路由档位作默认**。

---

## 2026-12-30 — 修复热力图悬停滚动条、浮层防裁切与 Token 中文万/亿单位

1. **修复热力图悬停出现横向滚动条**（`apps/admin/styles/app.css`）：
   - 为 `.heat-grid-wrap` 增加 `padding: 4px` 与 `box-sizing: border-box`（`.heat-scroll` 的 `padding-bottom` 调为 `2px`），为格子 `hover` 放大与描边预留空间，避免最右列或首尾行撑出滚动条或裁切外描边。
2. **修复热力图 Tooltip 靠右溢出/截断**（`apps/admin/styles/app.css`、`apps/admin/js/views/usage.js`）：
   - `.heat-tooltip` 增加 `left: 0; top: 0; white-space: nowrap;`，确保测量宽度准确不换行。
   - `place()` 同时按热力图卡片右边界与窗口右边界的较小值判定翻转方向，悬停最右侧列时自动翻到指针左侧显示。
3. **Token 用量统计改为中文「万 / 亿」单位**（`apps/admin/js/format.js`、`apps/admin/js/views/usage.js`、`tests/unit/admin-format.test.ts`）：
   - 新增 `formatTokenCount(n)`：`0` 显示 `"0"`，小于 `10,000` 显示千分位整数，`1万`～`9995万` 显示 `万`（保留最多 2 位小数并去掉末尾 0），`≥ 99,950,000` 自动进位为 `亿`；`消耗明细` 表格保持精确整数。
   - 保留 `formatTokens(n)` 专用于模型/路由上下文窗口规格（`128K`、`256K`、`1M`）。

---

## 2026-12-30 — 彻底收口残留耦合、强化门禁并拆分 `admin-api.ts`

1. **收口剩余 4 处平台/渠道残留**：
   - `packages/platform/src/adapters/*`：新增 `fs.replaceFileAtomicSync`、`apps.workbuddy.getProductJsonCandidates`、`process.baseSystemEnvKeys`、`process.buildIsolatedHomeEnv(..., { ensureDirs })`。
   - `packages/backends/src/families/workbuddy/acp-runtime.ts`：移除 `.cmd`/`.bat` shim 解析与 Windows 覆盖兜底，统一委派 `@cortex/platform`。
   - `packages/backends/src/families/trae/bridge-runtime/bridge.mjs`：移除 `APPDATA`/`LOCALAPPDATA` 创建逻辑，统一传 `{ ensureDirs: true }` 给平台适配层。
   - `packages/backends/src/families/antigravity/acp-runtime.ts`：系统环境变量白名单改读 `pf.process.baseSystemEnvKeys`，移除 `USERPROFILE` 引用。
   - `packages/control-plane/src/checkin.ts`：删除未使用的硬编码 `SUPPORTED_CHECKIN_CHANNELS`。
   - `packages/control-plane/src/model-catalog.ts`：`toolsHttp` 改读渠道 `descriptor.nativeHttp`（不再写死 `!== "codex"`）。
   - `apps/admin/js/views/channels.js` + `trae`/`workbuddy`/`antigravity`：在 `getExtraStatus()` 返回 `kind`，前端改用声明式 `EXTRA_SECTION_HANDLERS[c.extra?.kind]`，移除按渠道 ID 写死的渲染与 action URL 分支。
2. **加强静态架构门禁**（`scripts/check-deps.ts`）：在 `WIN32_SPECIFIC_RE` 中新增禁止 `.cmd`/`.bat`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`COMSPEC`、`ComSpec` 出现在 `win32.ts` 之外。
3. **拆分 `apps/gateway/src/admin-api.ts`**：从 1005 行巨型函数拆为 `apps/gateway/src/admin/{context,overview,channels,models,routes,clients,usage-requests,system}.ts` 8 个职责单一的模块，`admin-api.ts` 精简为 ~90 行统一调度入口。

---

## 2026-12-30 — 统一请求日志渠道名称为品牌显示名

1. **提取渠道名称映射工具**（`apps/gateway/src/admin-api.ts`）：抽取 `buildChannelNameMap()` 与 `formatRequestEntry()`，`GET /requests` 与 `GET /requests/:id` 返回品牌显示名（如 `TRAE`、`PhanthyWork`、`WorkBuddy 国内版`、`WorkBuddy 国际版`、`LobsterAI`、`Antigravity`），保留 `channelId`，并为 `decision.attempts` / `decision.rejections` 补充 `channelName`。
2. **详情抽屉展示品牌名**（`apps/admin/js/views/requests.js`）：「尝试链路」与「路由拒绝」优先显示 `channelName || channelId || "—"`。

---

## 2026-12-30 — 修复 Windows `service:restart` 卡住与 WorkBuddy 国际版模型刷新

1. **防止 Windows `npm run service:restart` 卡住**（`packages/platform/src/adapters/win32.ts`、`scripts/service.ts`）：
   - `runCmd()` 增加默认 `8s` 超时与 `killSignal: "SIGKILL"`。
   - `stopWindowsGatewayProcesses()` 改为先用 `netstat.exe` 定位监听端口 PID，再只对相关 PID 跑带 `-NonInteractive` 和 `6s` 超时的精简 PowerShell 清理（超时后用 `taskkill.exe` 兜底）。
   - `scripts/service.ts` 命令完成后显式 `process.exit(0)`，避免 keep-alive / `unref()` 句柄拖住退出。
2. **修复 WorkBuddy 国际版拉取不到最新模型与刷新穿透缓存**：
   - `packages/backends/src/families/workbuddy/acp-runtime.ts`：`ensureCodeBuddyIntlProductConfig()` 解析 Windows `.cmd`/`.bat` 包装脚本；当无法定位 `product.json` 时写入内置最小 `WorkBuddy` 国际版域名覆盖（绝不含静态 `models`/`agents`）；替换旧文件时兼容 Windows `EPERM` 覆盖。
   - `packages/contracts/src/channel.ts`、`packages/control-plane/src/model-catalog.ts` 及 5 大动态渠道后端：新增可选 `invalidateCatalogCache()`，`refresh=1` 时同时击穿网关层与适配器层缓存；WorkBuddy 在 `probe()`、OAuth 授权完成与注销时同步清理模型缓存。
3. **测试覆盖**（`tests/contract/workbuddy-cn-adapter.test.ts`）：新增 Windows `.cmd` shim 回退覆盖与旧 `product-intl.json` 覆盖单测。

---

## 2026-12-30 — 全渠道付费 / 订阅 / 档位 / 积分倍率标识（TRAE、LobsterAI、PhanthyWork、WorkBuddy）

基于实测上游目录返回值扩展统一 `ModelDescriptor` 标识字段（零臆造）：

1. **契约扩展**（`packages/contracts/src/model.ts`）：在 `paidOnly?: boolean` 基础上新增 `paidLabel?: string`、`paidHint?: string`、`creditBadge?: string`。
2. **各渠道解析**：
   - **TRAE**（`packages/backends/src/families/trae/catalog.ts`）：`features.access.enable === true` 且 `identity_list` 不含 `0` → `paidOnly: true`、`paidLabel: "付费"`。
   - **LobsterAI**（`packages/backends/src/families/lobsterai/catalog.ts`）：`accessible === false || subscriptionPriority === true`（命中 `kimi-k3.1-pro-highspeed`、`qwen4-max`、`glm-5.4` 等）→ `paidOnly: true`、`paidLabel: "订阅"`、`paidHint` 取上游 `restrictionHint`。
   - **PhanthyWork**（`packages/backends/src/families/phanthy/credits-and-catalog.ts`）：`tier === "pro" | "ultra"` → `paidOnly: true`、`paidLabel: "Pro" | "Ultra"`。
   - **WorkBuddy 国内/国际**（`packages/backends/src/families/workbuddy/acp-runtime.ts`）：实测上游未下发订阅锁定字段，仅下发积分倍率 `_meta.credits` 及 `-paid` 变体后缀；据此标注 `creditBadge`（`x0.00` → 绿色 `免费`，非零 → `x0.69` / `x6.67` 等）并将 `-paid` 变体（如 `hy4.1-flash-paid`）标记为 `paidOnly: true`、`paidLabel: "付费"`。
3. **网关与后台展示**（`apps/gateway/src/admin-api.ts`、`apps/admin/js/views/models.js`）：透传并在下拉框、模型列表和编辑抽屉统一渲染付费/订阅/档位标签、`免费`/倍率徽章及 `paidHint` 提示条。
4. **测试覆盖**：在 `trae-phanthy-lobsterai-adapters.test.ts` 与 `workbuddy-cn-adapter.test.ts` 补充全部 4 个渠道的标识解析测试。

---

## 2026-12-30 — 模型列表付费标识（TRAE 官方权限字段）

1. **模型契约扩展**（`packages/contracts/src/model.ts`）：在 `ModelDescriptor` 新增可选字段 `paidOnly?: boolean`。
2. **TRAE 付费模型解析**（`packages/backends/src/families/trae/catalog.ts`）：解析上游 `features.access` 字段，当 `enable === true` 且 `identity_list` 非空且不含 `0`（Free 身份）时标记 `paidOnly: true`（命中 `glm-5.4`、`minimax-m4-highspeed`、`kimi-k3.1-pro-highspeed`、`kimi-k3.1-pro`、`qwen4-max` 等付费专享模型）。
3. **网关透传与预热**（`apps/gateway/src/admin-api.ts`、`apps/gateway/src/main.ts`）：`GET /channels/:id/catalog` 与 `GET /models` 返回 `paidOnly`，并在启动后及 `/models` 请求时非阻塞预热已配置模型渠道的目录缓存。
4. **管理后台展示**（`apps/admin/js/views/models.js`）：
   - 「添加模型」下拉项显示 `[付费]` 后缀，选中时顶部显示琥珀色权限提示（仍允许会员账号添加使用）。
   - 「模型」列表 ID 右侧与「编辑模型映射」抽屉内展示 `付费` 标签及提示。
5. **测试覆盖**（`tests/contract/trae-phanthy-lobsterai-adapters.test.ts`）：新增 `paidOnly` 解析单元测试。

---

## 2026-12-30 — Windows 实机二次联调修复（LobsterAI 端口扫描超时、TRAE cmd 黑框与 PhanthyWork 模型网关提示）

1. **优化 Windows 监听端口扫描顺序**（`packages/platform/src/adapters/win32.ts`）：
   - 改为先跑 `netstat.exe -ano -p tcp`（~30ms）枚举实际处于 `LISTENING` 状态的 PID，再仅对这些活跃监听 PID 执行单次批量 `Get-CimInstance Win32_Process -Filter ...` + `Invoke-CimMethod GetOwnerSid`（超时 8s），解决 LobsterAI 多进程（10 个 Electron 进程）导致的 5s 扫描超时与误报“桌面端未运行”。
2. **消除 TRAE 在 Windows 打开时的 cmd 黑框**（`packages/platform/src/adapters/types.ts`、`darwin.ts`、`win32.ts`、`bridge.mjs`）：
   - 在 `PlatformProcessAdapter` 新增 `guiSpawnOptions`：`darwin` 保持 `{ detached: true, windowsHide: false }`，`win32` 使用 `{ detached: false, windowsHide: false }`，避免 Windows 下 `detached: true` 触发 `CREATE_NEW_CONSOLE` 弹出黑框控制台。
3. **修复 PhanthyWork 诊断事件嵌套解析与状态提示**（`packages/backends/src/families/phanthy/discovery.ts`、`index.ts`）：
   - `readDesktopControlPorts()` 兼容新版嵌套 `{ event: { type: "server_ready", sidecarPid, port } }` 与旧版顶层格式。
   - 在 `probe()` 与 `execute()` 中区分「桌面端未启动」与「桌面端已运行但本地模型代理网关尚未激活（需在 PhanthyWork 桌面端打开/新建一个会话）」。

---

## 2026-12-30 — Windows 实机联调修复（PhanthyWork 桌面端识别与 TRAE 隔离 Bridge）

1. **修复 Windows 进程端口扫描返回空列表**（`packages/platform/src/adapters/win32.ts`）：
   - 将无效的 `(Get-CimInstance Win32_Process ...).GetOwnerSid().Sid` 改为 `Invoke-CimMethod -InputObject $cim -MethodName GetOwnerSid`，恢复 PhanthyWork 与 LobsterAI 的本机监听端口探测。
   - 记住 `listSidecarListeningPorts()` 命中的 `claude-sidecar.exe` 安装目录，自动优先探测非默认盘符安装（如 `D:\PhanthyWork`）下的 `phanthy-codeo.exe` 与 `PhanthyWork.exe`。
2. **兼容 Windows `netstat` 通配监听地址**（`packages/backends/src/families/phanthy/discovery.ts`）：
   - 监听地址过滤放行 `127.0.0.1`、`::1`、`[::1]`、`*`、`0.0.0.0`、`[::]`。
3. **修复 TRAE 隔离 Bridge 登录窗口隐藏、缺少 AppData 目录与重复拉起**（`packages/backends/src/families/trae/bridge-runtime/bridge.mjs`、`packages/backends/src/families/trae/index.ts`、`packages/platform/src/adapters/win32.ts`）：
   - 启动 Electron 前自动创建隔离 `APPDATA` / `LOCALAPPDATA` 目录，将 `windowsHide` 改为 `false` 以正常显示登录窗口。
   - 非零退出时把 `electron-stderr.log` 最后 20 行摘要写入 `bridge.log` 并记录 `ELECTRON_BIN` 路径，方便定位退出原因。
   - `runAction("bootstrap_bridge_login")` 改用 `isBridgeProcessAlive()` 判断，避免重复点击拉起第二个进程触发 `EADDRINUSE`。
   - `findElectronBin()` 优先从 `findResourcesDir()` 命中的安装根目录匹配 `Trae CN.exe` / `Trae.exe` / `TRAE CN.exe` / `TRAE.exe`。

---

## 2026-12-30 — Windows 实机测试修复

针对首次在 Windows 实机运行 `npm run verify` 与 `npm run service:install` 时暴露的 5 项问题完成修复：

1. **Windows 自启服务免管理员权限**（`packages/platform/src/adapters/win32.ts`）：
   - `schtasks /Create /SC ONLOGON` 在普通 PowerShell 下报“拒绝访问”。
   - 改为写入用户级启动目录 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\CortexGateway.vbs`，配合 `spawn("wscript.exe", ..., { detached: true, windowsHide: true }).unref()` 后台无黑框启动；`data/cortex-service.cmd` 仍保留异常退出 3s 自动重启循环与 `cortex-service.stop` 停止标记。
   - `uninstall` 会同时删除启动项 VBS 并静默清理可能遗留的 `CortexGateway` 计划任务。
2. **PhanthyWork Prompt 资产 CRLF 换行兼容**（`.gitattributes`、`packages/backends/src/families/phanthy/codeo-protocol.ts`）：
   - 新增 `.gitattributes` 锁定 `packages/backends/src/families/phanthy/codeo-prompts/*.txt` 为 `LF`。
   - `loadCodeoPromptBase()` 计算 SHA-256 前统一将 `\r\n` 归一化为 `\n`，避免 Windows `core.autocrlf=true` 触发完整性校验失败。
3. **macOS 适配器路径拼接跨平台隔离**（`packages/platform/src/adapters/darwin.ts`）：
   - 将所有 `path.join` / `path.dirname` 统一改为 `path.posix.join` / `path.posix.dirname`，确保在 Windows 宿主上执行 `darwinPlatformAdapter` 单元测试也输出标准 `/` 路径。
4. **Codex 子进程关闭等待防 `EBUSY`**（`packages/backends/src/families/codex/index.ts`）：
   - `execute()` 的 `finally` 块发送 `SIGTERM` 后等待 `child.once("close")`（最多 1500ms，超时兜底 `SIGKILL`），避免 Windows 下释放 `cwd` 目录锁不及时导致临时目录删除报 `EBUSY`。
5. **跨平台契约测试修正**（`tests/contract/codex-host-security.test.ts`）：
   - 不再硬编码 `/etc`，改为从当前平台适配器的 `getBlockedPrefixes(os.homedir())` 中选取首个真实存在的系统目录，软链使用 `"junction"` 类型（Windows 免管理员），并在 `rm()` 清理时增加 `maxRetries: 5, retryDelay: 100`。

---

## 2026-12-30 — 平台适配层解耦与 macOS / Windows 双平台对齐

### 1. 变更概览
- **日期**：2026-12-30
- **背景**：此前在 macOS 环境联调和迭代渠道时，部分模块残留了散落的 `process.platform` 判断以及硬编码的 macOS 路径与命令（如 `/Applications/...`、`/usr/bin/security`、`/usr/sbin/lsof`、`.app/` 等），导致 Windows (`win32`) 分支不对称、无法直接开箱运行。
- **核心原则**：
  - 所有与操作系统（`darwin` / `win32`）相关的路径、命令、进程扫描、主密钥保护、桌面唤起、文件原子替换和守护服务，**全部收口到 `@cortex/platform` 适配层**。
  - 业务代码、渠道后端、网关和脚本中**零平台 `if/else` 分支**、**零硬编码 OS 路径或命令**；`process.platform` 仅允许出现在 `packages/platform/src/os-guard.ts` 与 `packages/platform/src/adapters/registry.ts`。
  - 通过静态检查脚本 `scripts/check-deps.ts` 固化门禁，防止后续回归。

---

### 2. 架构设计摘要
- **统一契约**（`packages/platform/src/adapters/types.ts`）：定义 `PlatformAdapter` 接口，包含元信息（`id`、`displayName`、`traeOsInfo`、`lobsterPlatform`、`keyVaultLabel`）及 8 组能力子接口：
  - `fs`：路径等价比较、文件属主校验、原子替换。
  - `workspace`：路径归一化、高危系统根目录及前缀拦截。
  - `keyVault`：系统级主密钥读写（macOS Keychain / Windows DPAPI）。
  - `cli`：命令调用包装、PATH 可执行文件查找、Node 二进制解析、守护服务 PATH 构建。
  - `process`：本机回环监听端口枚举、进程树清理、隔离 `HOME` 环境变量构造。
  - `desktop`：桌面应用唤起。
  - `apps`：`trae`、`phanthy`、`lobsterai`、`workbuddy`、`antigravity`、`codex` 的 OS 定位与运行态发现。
  - `service`：守护服务的 `install` / `uninstall` / `stop` / `restart` / `status`。
- **注册表查表**（`packages/platform/src/adapters/registry.ts`）：使用 `Record<SupportedPlatform, PlatformAdapter>` 静态映射注册 `darwin` 与 `win32` 适配器，导出 `isSupportedPlatform()` 和 `getPlatformAdapter()`；不支持的平台统一抛出 `CortexError("unsupported_platform", ...)`，无 `if/else` 判平台逻辑。
- **双平台对称实现**：`packages/platform/src/adapters/darwin.ts` 与 `packages/platform/src/adapters/win32.ts` 分别独立承载全部平台差异。

---

### 3. 文件变更清单

#### 新增文件
| 文件 | 说明 |
| --- | --- |
| `packages/platform/src/adapters/types.ts` | 定义 `PlatformAdapter`、`ListeningProcessPort`、`ServiceContext` 等平台适配契约。 |
| `packages/platform/src/adapters/darwin.ts` | macOS (`darwin`) 完整适配器实现。 |
| `packages/platform/src/adapters/win32.ts` | Windows (`win32`) 完整适配器实现。 |
| `packages/platform/src/adapters/registry.ts` | 基于 `Record` 映射表的平台适配器注册表。 |
| `scripts/run-tests.ts` | 跨平台测试入口（递归发现 `tests/{unit,contract,integration}/*.test.ts` 后调 `node --test`），替代依赖 shell 通配符的命令。 |
| `tests/unit/platform-adapters.test.ts` | 双平台适配器单元测试（覆盖注册表、工作区隔离、CLI 包装、隔离 `HOME` 环境及 6 大渠道路径定位）。 |

#### 重构修改文件
- **平台层（`packages/platform`）**
  - `packages/platform/src/index.ts`：导出适配层类型、注册表及 `darwin`/`win32` 适配器实例。
  - `packages/platform/src/os-guard.ts`：复用 `isSupportedPlatform()`。
  - `packages/platform/src/workspace-guard.ts`：通过 `getPlatformAdapter(platform).workspace` 执行校验，移除平台 `if/else`。
  - `packages/platform/src/secret-store.ts`：通过 `pf.keyVault` 读写系统级主密钥，`flush()` 复用 `pf.fs.replaceFileAtomic`，移除 `CORTEX_DISABLE_KEYCHAIN` 外的 macOS 专属分支。
  - `packages/platform/src/desktop-launch.ts`：改为一行委派 `getPlatformAdapter().desktop.launchApp()`。
  - `packages/platform/src/client-config-merger.ts`：配置写入与备份恢复改为调用 `pf.fs.replaceFileAtomic()`。
- **后端共享与渠道（`packages/backends`）**
  - `packages/backends/src/shared/local-files.ts`：改用 `pf.fs.pathsEqual`、`pf.fs.assertFileOwner`、`pf.fs.replaceFileAtomic`。
  - `packages/backends/src/shared/local-process.ts`：移除内联 macOS/Windows 实现，仅保留 `ListeningProcessPort` 类型再导出。
  - `packages/backends/src/families/trae/auth.ts`：路径/数据目录/Electron 定位及 `OSInfo` 全部委派 `pf.apps.trae` 与 `pf.traeOsInfo`。
  - `packages/backends/src/families/trae/index.ts`：移除报错文案中的 `/Applications/Trae CN.app`，`spawn` 补充 `windowsHide: true`。
  - `packages/backends/src/families/trae/bridge-runtime/bridge.mjs`：通过 `@cortex/platform` 获取 Electron 路径、隔离 `HOME` 环境和进程树清理逻辑，移除硬编码 macOS 路径与 POSIX `process.kill(-pid)`，`spawn` 补充 `windowsHide: true`。
  - `packages/backends/src/families/phanthy/discovery.ts`：系统凭据读取、sidecar 端口扫描、版本探测全部委派 `pf.apps.phanthy` 与 `pf.cli`。
  - `packages/backends/src/families/phanthy/codeo-host.ts`：二进制定位、报错文案（改为平台中性的“PhanthyWork 桌面端”）与 `spawn` 全部委派适配层。
  - `packages/backends/src/families/phanthy/codeo-mirror.ts`：`defaultCodeoDbPath` 委派 `pf.apps.phanthy.defaultMirrorDbPath`。
  - `packages/backends/src/families/phanthy/codeo-protocol.ts`：`<env>` 中 `Platform:` 读取 `getPlatformAdapter().id`。
  - `packages/backends/src/families/phanthy/index.ts`：唤起桌面端时传入 `pf.apps.phanthy.getDesktopAppCandidates()`。
  - `packages/backends/src/families/lobsterai/auth.ts`：数据目录、桌面端版本读取、回环端口校验全部委派 `pf.apps.lobsterai`。
  - `packages/backends/src/families/lobsterai/dsh-rpc.ts`：移除内联 `lsof` 和平台判断，改用 `pf.apps.lobsterai.listDshListeningPorts()` 与 `pf.process.listLoopbackListeningPorts()`。
  - `packages/backends/src/families/lobsterai/credits-and-checkin.ts`：`platform` 参数改用 `getPlatformAdapter().lobsterPlatform`。
  - `packages/backends/src/families/workbuddy/acp-runtime.ts`：CLI 候选路径与 `spawn`/版本调用全部委派 `pf.apps.workbuddy` 与 `pf.cli`。
  - `packages/backends/src/families/antigravity/acp-runtime.ts`：`locateAgyBinary` 与 `resolveAgySpawn` 委派 `pf.apps.antigravity` 与 `pf.cli`。
  - `packages/backends/src/families/codex/index.ts`：`probe`、`getAuthStatus`、`execute` 改用 `pf.apps.codex.locateBinary` 与 `pf.cli.resolveCommandInvocation`。
- **网关、管理界面与脚本**
  - `apps/gateway/src/admin-api.ts`：`/doctor` 改用 `isSupportedPlatform()` 和 `getPlatformAdapter()`，动态显示 `macOS Keychain` / `Windows DPAPI` 及平台显示名。
  - `apps/admin/js/views/channels.js`：弹窗提示文案中的 `PhanthyWork.app` 改为 `PhanthyWork 桌面端`。
  - `scripts/service.ts`：精简为统一入口，通过命令映射表调用 `getPlatformAdapter().service[cmd](ctx)`。
  - `scripts/check-deps.ts`：新增双平台隔离静态检查规则，并纳入 `bridge.mjs`、`scripts/service.ts`、`scripts/run-tests.ts`。
  - `package.json`：`"test"` 改为 `"node scripts/run-tests.ts"`。

---

### 4. macOS vs Windows 平台适配能力对照

| 能力维度 | macOS (`darwin.ts`) | Windows (`win32.ts`) |
| --- | --- | --- |
| 文件原子替换 / 属主 | 区分大小写比对、`st.uid === getuid()`、`fs.rename` | 忽略大小写比对、依赖 NTFS ACL、`rename` 失败时先删目标再替换 |
| 工作区高危目录拦截 | `/`、`/System`、`/Library`、`/etc`、`/private/etc`、`/usr`、`/bin`、`/sbin`、`/var/root`、`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/Library/Keychains` | 盘符根目录（如 `C:\`）、`C:\Windows`、`C:\Program Files`、`C:\Program Files (x86)`、`%USERPROFILE%\.ssh` / `.aws` / `.gnupg`、`%APPDATA%\Microsoft\Protect` |
| 主密钥保护 (`keyVault`) | `/usr/bin/security`（macOS Keychain），不可用或禁用时退回本地密钥文件 | PowerShell + `.NET ProtectedData`（DPAPI `CurrentUser`，**明文 hex 经 `stdin` 传递，不进命令行参数**），存为 `*.dpapi`；不可用时退回本地密钥文件 |
| CLI 调用与 PATH | 直接执行，`windowsHide: false`，PATH 分隔符 `:`，优先 `/opt/homebrew/opt/node@22/bin/node` | `.cmd`/`.bat` 自动包装 `ComSpec /d /s /c`，始终 `windowsHide: true`，PATH 分隔符 `;` |
| 端口扫描与进程树清理 | `/usr/sbin/lsof` + `/bin/ps`；`process.kill(-pid, sig)` 兜底 `process.kill(pid, sig)` | PowerShell `Get-Process` + `Win32_Process` + `netstat.exe -ano -p tcp`；`taskkill.exe /PID <pid> /T /F` |
| 隔离 `HOME` 环境 | 覆盖 `HOME` | 同步覆盖 `HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA` |
| 桌面端唤起 | `open -a <appName>` | 优先命中候选 `.exe` 调 `Start-Process -FilePath`，否则回退 `Start-Process '<appName>'` |
| 守护服务与崩溃自启 | `launchd`（`~/Library/LaunchAgents/com.cortex.gateway.plist`，`RunAtLoad` + `KeepAlive.SuccessfulExit=false`） | 计划任务 `CortexGateway` + `wscript.exe` 无黑框启动；`cortex-service.cmd` 内置异常退出 3s 自动重启循环，配合 `cortex-service.stop` 优雅停止 |
| TRAE | `/Applications/Trae CN.app`、`Trae.app`、`~/Applications/...`、`~/Library/Application Support/Trae CN` | `%LOCALAPPDATA%\Programs\Trae CN` / `Trae`、`%ProgramFiles%` / `%ProgramFiles(x86)%`、`%APPDATA%\Trae CN` / `Trae` |
| PhanthyWork | `PhanthyWork.app/Contents/MacOS/phanthy-codeo`、`~/.bun/bin`、`/opt/homebrew/bin`、`XDG_DATA_HOME` / `~/.local/share`、Keychain 凭据读取、`claude-sidecar` | `%LOCALAPPDATA%\Programs\PhanthyWork\phanthy-codeo.exe`、`%ProgramFiles%`、`%APPDATA%\npm`、`%USERPROFILE%\.bun\bin`；镜像库依次查 `%LOCALAPPDATA%` / `%APPDATA%` / `~/.local/share`；`claude-sidecar.exe` |
| LobsterAI | `~/Library/Application Support/LobsterAI`、`Info.plist` 版本、`/LobsterAI\.app/i` 与 `/lobsterai\|dsh/i` | `%APPDATA%\LobsterAI`（兜底 `USERPROFILE\AppData\Roaming\LobsterAI`）、同时扫描 `LobsterAI` 与 `dsh` |
| WorkBuddy | `/opt/homebrew/bin/codebuddy`、`/usr/local/bin/codebuddy`、`~/.npm-global/bin`、`~/.local/bin` + PATH | PATH 内 `codebuddy.cmd` / `codebuddy.exe` + `%APPDATA%\npm\codebuddy.cmd` |
| Antigravity | PATH `agy`、`~/.local/bin/agy`、`/opt/homebrew/bin/agy`、`/usr/local/bin/agy`、`/usr/bin/agy` | PATH `agy.exe`/`agy.cmd`/`agy.bat`/`agy`、`%USERPROFILE%\.local\bin\agy.exe`、`%LOCALAPPDATA%\Programs\antigravity\agy.exe`、`%APPDATA%\npm\agy.cmd` |
| Codex | PATH `codex`、`ChatGPT.app` 内置 `codex`、`/opt/homebrew/bin/codex`、`/usr/local/bin/codex` | PATH `codex.exe`/`codex.cmd`/`codex.bat` + `%APPDATA%\npm\codex.cmd` |

---

### 5. 静态架构门禁规则（`scripts/check-deps.ts`）
`scripts/check-deps.ts` 现已额外扫描 `packages/backends/src/families/trae/bridge-runtime/bridge.mjs`、`scripts/service.ts`、`scripts/run-tests.ts`，强制执行 3 条规则：
1. **禁止散落平台判断**：除 `packages/platform/src/os-guard.ts` 与 `packages/platform/src/adapters/registry.ts` 外，禁止出现 `process.platform` 或 `os.platform`。
2. **禁止散落 macOS 硬编码**：除 `packages/platform/src/adapters/darwin.ts` 外，禁止出现 `/Applications/`、`/opt/homebrew`、`/usr/bin/security`、`/usr/sbin/lsof`、`/bin/ps`、`Library/Application Support`、`launchctl`、`LaunchAgents`、`.app/`。
3. **禁止散落 Windows 硬编码**：除 `packages/platform/src/adapters/win32.ts` 外，禁止出现 `schtasks`、`wscript.exe`、`netstat.exe`、`powershell.exe`、`taskkill`、`C:\Windows`、`AppData\Roaming`、`ProtectedData`。

---

### 6. 验证结果
- **`npm run verify`**（macOS 实机执行）：
  - `tsc --noEmit`：0 错误。
  - `npm run lint:deps`：`Dependency check OK (100 files scanned, 0 violations)`。
  - `npm test`（经 `scripts/run-tests.ts` 运行）：**81 / 81 通过**（含新增 `platform-adapters.test.ts` 的 6 项双平台测试）。
- **`bridge.mjs` 检查**：`node --check` 语法通过；`@cortex/platform` 工作区导入正常（`platform: darwin traeBin: true`）。
- **本机服务验证**：执行 `npm run service:restart && npm run service:status` 后，`com.cortex.gateway` 正常运行（pid `45902`），`GET http://127.0.0.1:3425/healthz` 返回 `{"ok":true,"service":"cortex","version":"2.0.0","port":3425}`，启动日志无报错。
- **说明**：未绕过后台鉴权探测 `/admin/api/channels` 与 `/admin/api/doctor`；Windows 分支已通过模拟单测，尚未在真实 Windows 主机上实机联调。

---

### 7. Windows 首次部署与实机核对说明
1. **环境要求**：安装 Node.js `>= 22.18.0`（推荐 22 LTS）。
2. **迁移代码**：拷贝仓库源码到 Windows，**不要拷贝 `data/` 与 `node_modules/`**（原 `data/secrets.vault` 由 macOS Keychain 加密，且含本机路径/配置）。
3. **安装依赖与注册自启**：
   ```powershell
   npm install
   npm run verify
   npm run service:install
   ```
4. **实机核对各渠道安装路径与进程名**：如第三方桌面端或 CLI 安装在自定义目录，可通过以下环境变量覆盖（无需改动业务代码）：
   - `CORTEX_TRAE_APP` / `CORTEX_TRAE_DATA_DIR` / `CORTEX_TRAE_ELECTRON_BIN`
   - `CORTEX_PHANTHY_APP` / `CORTEX_PHANTHY_CODEO` / `CORTEX_PHANTHY_CODEO_DB`
   - `CORTEX_LOBSTERAI_DATA_DIR`
   - `CORTEX_CODEBUDDY_CLI`
   - `CORTEX_ANTIGRAVITY_BIN`
