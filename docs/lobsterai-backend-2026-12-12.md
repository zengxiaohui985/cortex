# LobsterAI 后端接入（macOS + Windows）完整变更记录（2026-12-12）

- **仓库**：`zengxiaohui985/cortex`
- **分支**：`feat/backend-lobsterai`（基于 `origin/main` @ `8120c8d`）
- **发布**：已合并入 `main`，随 `v0.5.12` 发布；合并时同步修正 `tests/windows-adapters.test.ts` 的客户端数量断言（7 → 8，加入 LobsterAI 安装路径）
- **改动规模**：共 **21 个文件**（新增 5 个，修改 16 个），`+2626 / -4` 行
- **日期**：2026-12-12

## 1. 提交历史

| Commit | 类型 | 说明 | 改动文件 |
| --- | --- | --- | --- |
| `65cc64c` | `feat(backend)` | 新增 LobsterAI 跨平台（macOS + Windows）桌面端适配器、只读云端查询、每日签到驱动、全栈注册与单元测试 | 21 files (+2538 / -4) |
| `1d0a918` | `fix(admin)` | 在渠道管理页暴露 LobsterAI「一键授权」按钮（`CLIENT_AUTH_ENV` 注册 `CORTEX_LOBSTERAI_CHECKIN`） | 1 file (+1) |
| `4433a8a` | `fix(lobsterai)` | 向签到 `slot` 接口传入真实安装的 `clientVersion`，并对齐 `context` 响应字段（`state.claimedCredits`、`actions`、`completed`） | 3 files (+98 / -11) |

## 2. 新增文件明细（5 个）

### 2.1 `packages/backend-adapters/lobsterai-client.ts`（703 行）
- **跨平台桌面发现**：支持 macOS（`/Applications/LobsterAI.app`、`~/Applications/LobsterAI.app`）与 Windows（`%LOCALAPPDATA%\Programs\LobsterAI\LobsterAI.exe`、`%LOCALAPPDATA%\LobsterAI\LobsterAI.exe`、`%ProgramFiles%\LobsterAI\LobsterAI.exe`、`%ProgramFiles(x86)%\LobsterAI\LobsterAI.exe`），并支持 `CORTEX_LOBSTERAI_APP` 环境变量覆盖。
- **私有状态安全读取**：通过 `readOwnedPrivateFile` 读取 `<dataRoot>/dsh-profile/loopback-state.json`（禁止软链接逃逸，校验 macOS UID / Windows ACL 属主）；严格白名单读取 `version`、`appVersion`、`ports.tokenProxy`、`proxyToken`，绝不读取 `mcpBridgeSecret`。
- **进程与端口归属校验**：通过 `os-process.ts`（`listUserProcesses` + `listProcessListeningPorts`）校验监听 `tokenProxy` 端口的 PID 属于官方 LobsterAI 进程；公开 DTO `discoverLobsterAI()` 仅返回 `{ executable, appVersion, tokenProxyPort }`，绝不暴露 `proxyToken`。
- **版本读取回退**：`readLobsterAIDesktopVersion()` 优先读取 `loopback-state.json` 的 `appVersion`，缺失时在 macOS 上自动回退读取 `Contents/Info.plist` 的 `CFBundleShortVersionString`。
- **本地代理请求**：仅连接 `http://127.0.0.1:{tokenProxyPort}/v1/chat/completions`，附带按调用方隔离的 `x-lobsterai-session` 头；遇到 HTTP 401 时仅重读一次 `loopback-state.json` 并单次重试，避免无限循环。

### 2.2 `packages/backend-adapters/lobsterai.ts`（107 行）
- 实现 `LobsterAIAdapter`（`id: "lobsterai-client"`、`toolCallMode: "native"`、`supportsImages: true`、`supportsReasoningSummary: true`）。
- 复用 `runOpenAISseChat` 统一解析 `text/event-stream`（SSE），支持原生 `tool_calls`、思考过程摘要与 `usageSource: "upstream"` 精确用量映射（不重复计入 cached/reasoning）。
- 拦截并移除盲传的 `reasoning_effort`，仅对目录中声明 `requestCapabilities` 包含 `"lobsterai-options-v1"` 且 `thinkingConfig` 非空的模型附带 `lobsterai_options: { version: 1, thinking: { level } }`（含 `xhigh` / `ultra` → `max` 映射）。
- 精确区分错误码：`401` → `lobsterai_login_required`、`402` → `quota_exhausted`、`429` → `rate_limited`、`5xx` → `lobsterai_unavailable`、其他 `4xx` → `lobsterai_rejected`。

### 2.3 `packages/backend-adapters/lobsterai-inspect-helper.mjs`（320 行）
- 独立只读子进程，通过 `samePrivatePath` + `assertPrivateOwner` 校验并只读打开 `<dataRoot>/lobsterai.sqlite`，从 `kv` 表提取 `auth_tokens.accessToken`（仅驻留子进程内存，绝不写库、不刷新、不回传给主进程）。
- 所有外部 Bearer 请求强制 `redirect: "error"`、`credentials: "omit"`、`cache: "no-store"`。
- **云端模型目录**（`GET https://lobsterai-server.youdao.com/api/models/available`）：校验 HTTP 2xx 与 `code === 0`，保留真实 `modelId` 与 `modelName`，保留 `supportsToolCalling === null` 为未知状态，标记 `yd-fast` / `yd-ultra` 为虚拟预设。
- **账号积分**（`GET https://lobsterai-server.youdao.com/api/user/profile-summary`）：仅白名单提取 `totalCreditsRemaining` 与 `creditItems[]`（`type`、`label`、`creditsRemaining`、`expiresAt`），不重复累加，原样保留 `expiresAt`。

### 2.4 `packages/backend-adapters/lobsterai-checkin-helper.mjs`（728 行）
- 独立每日签到子进程，使用 JWT `sub` / 稳定用户字段计算 `HMAC-SHA256` 账号隔离 ID（避免轮换 token 导致账号键漂移）。
- 自动读取真实客户端版本号传入 `slot` 接口（支持 `input.appVersion` 及本地 `loopback-state.json` 回退）。
- 严格白名单 3 个官方接口（强制 `redirect: "error"`、`Cache-Control: no-store`）：
  1. `GET /api/client-activities/slot?placement=desktop_sidebar&clientVersion={ver}&containerApiVersion=2&platform={darwin|win32}`
  2. `GET /api/client-activities/{activityCode}/context?configRevision={configRevision}`
  3. `POST /api/client-activities/{activityCode}/actions/check_in`
- 完整状态机处理：
  - 校验 `claimedToday`、`completed` 与 `actions` 包含 `check_in`，已签时不重复 POST。
  - 领取成功后复查 `context` 确认 `claimedToday === true`，入库金额取 `data.result.creditsGranted`。
  - 业务码处理：`51104`（AlreadyClaimed）复查状态且不捏造新增积分、`51106`（RevisionMismatch）重拉 `slot/context` 不盲目提交、`51102` → `login_required`、`51100/51101/51103/51105` → `unavailable`。
  - POST 网络异常或响应不确定时返回 `pending`，绝不另造幂等键盲目重试。

### 2.5 `tests/lobsterai-backend.test.ts`（596 行）
- 覆盖 macOS 与 Windows 路径发现、私有文件与 PID/端口归属校验、无 `proxyToken`/`mcpBridgeSecret` 泄漏。
- 覆盖 `LobsterAIAdapter` SSE 流式解析、原生 `tool_calls`、思考摘要、`upstream` 用量、`lobsterai_options` 条件注入及 401 单次重读重试。
- 覆盖 `runLobsterAIInspect` 与 `lobsterAICreditQuota` 白名单规则（不重复相加、原样 `expiresAt`、`null` 工具能力保留）。
- 覆盖签到 `CORTEX_LOBSTERAI_CHECKIN=1` 授权门禁、JWT `sub` 稳定哈希与 `claimedToday` / `51104` / `51106` / `51102` / `pending` 全分支。
- 覆盖 `loop-guard` 动态排除与 `locator` 跨平台定位。

## 3. 修改文件明细（16 个）

| 文件路径 | 改动统计 | 变更说明 |
| --- | --- | --- |
| `packages/core/config.ts` | `+1` | `VALID_ADAPTERS` 注册 `"lobsterai-client"` |
| `packages/core/execution-policy.ts` | `+5` | 注册 `"lobsterai-client"` 执行策略（`concurrency: "global"`、`isolation: "request"`） |
| `packages/core/locator.ts` | `+22` | 注册 `lobsterai-client` 跨平台定位器（`CORTEX_LOBSTERAI_APP`，支持 macOS + Windows） |
| `packages/core/readiness.ts` | `+8 / -1` | 注册 `inspectLobsterAI` 探针与 `readLobsterAIDesktopVersion()` 版本采集 |
| `packages/core/usage.ts` | `+1` | `TokenUsage["source"]` 联合类型补充 `"lobsterai-client"` |
| `packages/core/quota.ts` | `+63 / -1` | `credits.source` 补充 `"lobsterai"`，新增 `lobsterAICreditQuota()` 并注册到 `QuotaService.report` |
| `packages/core/checkin.ts` | `+1` | `checkinPlatforms` 注册 `"lobsterai-client": "LobsterAI"` |
| `packages/core/routing-pool.ts` | `+6` | 补充 `lobsterai_*` 全局与单轮故障转移错误码 |
| `packages/core/loop-guard.ts` | `+1` | `EXTRA_TOKEN_ALIASES` 补充 `lobsterai` 别名防环路 |
| `packages/backend-adapters/quota.ts` | `+8 / -1` | 新增并导出 `readLobsterAIQuota()` |
| `packages/backend-adapters/checkin.ts` | `+24` | 注册 `"lobsterai-client"` 签到驱动（受 `CORTEX_LOBSTERAI_CHECKIN=1` 控制并自动传入真实 `appVersion`） |
| `apps/gateway/main.ts` | `+7` | 注册 `LobsterAIAdapter`、`lobsterAIModels` 与 `readLobsterAIQuota` |
| `apps/gateway/admin-api.ts` | `+4` | `CLIENT_AUTH_ENV` 新增 `"lobsterai-client": "CORTEX_LOBSTERAI_CHECKIN"`（渠道管理一键授权）；路径覆盖保存时联动失效缓存 |
| `apps/gateway/chat-pipeline.ts` | `+1` | `supportsReasoningEffort` 列表补充 `"lobsterai-client"` |
| `apps/admin/index.html` | `+23 / -1` | 补充 LobsterAI 展示名、头像 `["L", "#e11d48"]`、下拉筛选项、中文错误文案与 `Credits` 单位展示 |
| `tests/checkin.test.ts` | `+1 / -1` | 更新默认未启用签到平台数量断言（4 → 5） |

## 4. 验证记录

### 4.1 已通过的自动化验证
- **TypeScript 类型检查**：`npx tsc --noEmit` — **0 错误**
- **语法检查**：`node --check` 校验 `lobsterai-inspect-helper.mjs`、`lobsterai-checkin-helper.mjs` 及 `apps/admin/index.html` 内联脚本 — **全部通过**
- **单元测试与回归测试**：`node --test tests/lobsterai-backend.test.ts tests/loop-guard.test.ts tests/gateway-evolution.test.ts tests/routing-smart.test.ts tests/checkin*.test.ts tests/quota*.test.ts tests/locator*.test.ts` — **62 / 62 全部通过**

### 4.2 待实机冒烟验证项
- **macOS**：验证渠道管理「一键授权」→ 签到查询/领取 → 额度展示 → 本地 Token Proxy 流式推理与原生工具调用。
- **Windows**：验证 `%LOCALAPPDATA%\Programs\LobsterAI\LobsterAI.exe` 自动发现、`%APPDATA%\LobsterAI` 文件 ACL 属主校验与进程端口归属校验。
