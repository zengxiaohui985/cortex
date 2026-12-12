# LobsterAI 接口契约与 Cortex 接入说明（2026-12-12）

适用证据：当前用户安装的 LobsterAI `2026.12.11`。下列「实测」指真实调用；「源码确认」指官方安装包存在对应实现，不能替代实测。[验证报告与边界](lobsterai-feasibility-2026-12-12.md)。

## 1. 发现、票据与运行条件

建议接口：`discoverLobsterAI()` → `{ executable, appVersion, tokenProxyPort }`；票据在隔离 helper 内部读取，不放进公开 DTO。

- macOS 应用候选：`/Applications/LobsterAI.app`、`~/Applications/LobsterAI.app`。本机数据根目录 `~/Library/Application Support/LobsterAI`。
- Windows：按 Cortex `desktopAppCandidates()` 注册候选、`userDataDir()` 获取 `%APPDATA%`。`%APPDATA%/LobsterAI` 仅为待验证候选，本次没有 Windows 实机或 Windows 安装包证据；不得标成已支持。
- 只读 `dsh-profile/loopback-state.json` 中 `version`、`appVersion`、`ports.tokenProxy`、`proxyToken`。官方源码 `Kts` / `Yts` 校验并管理该文件，appVersion 变化时会更新票据；不要按验证版本锁死兼容性，也不要无限缓存旧票据。
- 读取后确认文件是可信安装/用户目录内普通文件、当前用户归属、端口为 1..65535，再通过 Cortex 的系统进程层核对监听者是当前用户的官方主程序。仅连接 `127.0.0.1`。现场已经核对 PID 与主程序；完善的防链接/归属校验属于后续实现工作。
- 桌面未运行、代理未监听 → `lobsterai_unavailable`；401 → 重新读状态一次，仍失败返回鉴权/就绪错误。不能自动下载运行时、修改登录或循环重试。
- 不把 `proxyToken` 放到进程命令行、日志、SQLite 或浏览器；不读取同文件中的无关 `mcpBridgeSecret` 供调用。

## 2. 模型请求：已实测

```http
POST http://127.0.0.1:{ports.tokenProxy}/v1/chat/completions
Authorization: Bearer {proxyToken}
Content-Type: application/json
x-lobsterai-session: {Cortex owner 隔离后的 session ID}

{
  "model": "deepseek-flash",
  "messages": [{"role":"user","content":"Reply only OK"}],
  "stream": true,
  "stream_options": {"include_usage":true},
  "max_tokens": 256
}
```

响应为 OpenAI 风格 SSE：`data: { choices:[{delta:...}], usage:... }`，终止为 `data: [DONE]`。

- 文本：`choices[].delta.content`。
- 公开思考摘要：`choices[].delta.reasoning_content`。
- 工具：按 `delta.tool_calls[].index` 合并 `id`、`function.name`、`function.arguments`；收到完整调用后返回给调用方执行。下一轮带 assistant 的原始 tool_calls，再带 `{role:"tool",tool_call_id:原ID,content:结果}`。实测 `cortex_echo` 往返成功。
- 图片：`messages[].content` 数组包含 `{type:"image_url",image_url:{url:"data:image/png;base64,..."}}`，实测纯红 PNG 返回 Red。
- `stream:false` 在本机实测仍返回 `text/event-stream`。适配器始终按流解析，根据 Cortex 下游的 stream 选项决定转发增量还是聚合；不要直接 `response.json()`。
- 本机代理主处理函数：安装包 `dist-electron/main.js` 的 `TJt`，本机鉴权 `bJt`，上游请求 `goe`，头组装 `qJt`，响应转发 `yoe`。
- 当前 `/v1/chat/completions` 转发到官方 `https://lobsterai-server.youdao.com/api/proxy/v1/chat/completions`（源码确认，不建议 Cortex 绕过本机代理直连模型）。
- 本机代理会自己构造官方 client capabilities/version、当前账号上下文等头；Cortex 不伪造身份或把自身来源冒充官方握手。
- 当前只实测 `deepseek-flash`，别的 modelId 必须从目录选取并分别验证。

### 思考强度：官方纯函数已验证，逐档推理未验证

对目录带 `requestCapabilities: ["lobsterai-options-v1"]` 且有 `thinkingConfig` 的模型，使用官方 options envelope：

```json
{"lobsterai_options":{"version":1,"thinking":{"level":"high"}}}
```

公开安装文件：`Contents/Resources/dsh-bundles/lobsterai-host/plugins/model-bridge-helpers.mjs`：

- `resolveRequestOptionsThinkingLevel(thinkingConfig, rawReasoningEffort, fallbackReasoning)` 选择合法产品档位。
- `applyLobsterAIRequestOptions(payload, thinkingLevel)` 添加上述 envelope。
- `deepseek-flash` 目录档位 off/high/max，官方映射 `xhigh → max`。不向所有模型硬塞同一套 effort；null thinkingConfig 不代表支持任意强度。

## 3. 模型目录：已实测

```http
GET https://lobsterai-server.youdao.com/api/models/available
Authorization: Bearer {current accessToken}
Accept: application/json
X-LobsterAI-Client-Version: {当前安装版本}
X-LobsterAI-Client-Capabilities: virtual-models-v1,kimi-k3-agentic-v1,thinking-level-control-v1,upstream-error-details-v1,context-window-selection-v1
```

本次查询发送上述前四个 capabilities，返回 25 项；最后一项由当前源码常量确认，完整集合的差异未另发网络请求验证。正式实现应从当前官方能力构造规则维护，不硬编码某次发行版号。

成功：HTTP 2xx、`code===0`、`data` 数组。主要字段：`modelId`、`modelName`、`apiFormat`、`contextWindow`、`supportsImage`、`supportsThinking`、`thinkingConfig`、`requestCapabilities`、`supportsToolCalling`、`accessible`、`explicitContextCache`。

保持真实 ID，展示名另存；例如 DeepSeek-V4.1-Flash 的 ID 是 `deepseek-flash`。null 工具能力保持未知，不能改为已验证 true。`yd-fast`/`yd-ultra` 属于虚拟预设；源码另有 `/api/models/{yd-fast|yd-ultra}/resolve` 分支，但本次没验证解析契约，不直接作为首版推荐调用目标。

### 本次目录快照

| ID | 展示名 | 上下文（目录声明） | 图片（目录声明） |
| --- | --- | ---: | --- |
| `yd-fast` | 快速 | 400000 | 是 |
| `yd-ultra` | 旗舰 | 400000 | 是 |
| `deepseek-flash` | DeepSeek-V4.1-Flash | 400000 | 是 |
| `deepseek-v4-pro` | DeepSeek-V4-Pro | 1000000 | 否 |
| `qwen3.8-flash` | Qwen3.8-Flash | 1000000 | 是 |
| `glm-5.3-flashx` | GLM-5.3-FlashX | 1000000 | 是 |
| `glm-5.3-flash` | GLM-5.3-Flash | 1000000 | 是 |
| `kimi-k3.1-pro` | Kimi-K3.1-Pro | 1048576 | 是 |
| `kimi-k2.8-preview` | Kimi-K2.8-Preview | 262144 | 是 |
| `MiniMax-M4` | MiniMax-M4 | 400000 | 是 |
| `MiniMax-M3.1-Flash` | MiniMax-M3.1-Flash | 1000000 | 是 |
| `MiniMax-M3` | MiniMax-M3 | 1000000 | 是 |
| `doubao-seed-2-1-pro-260915` | Doubao-Seed-2.1-Pro | 256000 | 是 |
| `qwen4-max` | Qwen4-Max | 400000 | 是 |
| `glm-5.4` | GLM-5.4 | 400000 | 是 |
| `kimi-k3.1-pro-highspeed` | Kimi-K3.1-Pro-Highspeed | 1048576 | 是 |
| `qwen3.8-omni-flash` | Qwen3.8-Omni-Flash | 1000000 | 是 |
| `deepseek-v4-flash-vision-exp` | DeepSeek-V4-Flash-Vision-Exp | 400000 | 是 |
| `deepseek-v4-flash` | DeepSeek-V4-Flash | 400000 | 否 |
| `qwen3.8-max` | Qwen3.8-Max | 1000000 | 是 |
| `qwen3.7-max` | Qwen3.7-Max | 1000000 | 否 |
| `qwen3.7-plus` | Qwen3.7-Plus | 1000000 | 是 |
| `glm-5.3` | GLM-5.3 | 1000000 | 否 |
| `kimi-k3` | Kimi-K3 | 1048576 | 是 |
| `glm-5.2` | GLM-5.2 | 1000000 | 否 |

完整快照见脱敏 JSON。字段来自本次账号目录，不是所有模型都已推理验证。

## 4. Token 与缓存口径

逐次响应原始 usage 到 Cortex：

| Cortex 字段 | 官方响应 |
| --- | --- |
| inputTokens | prompt_tokens |
| outputTokens | completion_tokens |
| totalTokens | total_tokens |
| cachedInputTokens | prompt_tokens_details.cached_tokens |
| reasoningOutputTokens | completion_tokens_details.reasoning_tokens |

本次还观察到 `prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`，但部分响应缺失；备用字段只能在确认该模型同一口径后使用。`cachedInputTokens` 是输入子集，不能再加进 total；reasoning 同样不能重复加进 output。用量不存在保持未知，不估算。

`cache_write_5m_tokens` / `cache_write_1h_tokens` 本次为 0，正式映射写缓存前需单独确认语义和去重规则，不把它们当缓存读取。本次没有正向命中证据。不要宣称代理保留了服务端会话：完整历史 + 原 ID + 相同 owner-scoped session + 稳定前缀是后续缓存验证基础，不能仅发送增量。

## 5. 账号积分：已实测

仅在隔离 helper 中只读 SQLite：

```sql
SELECT value FROM kv WHERE key = 'auth_tokens';
```

JSON 包含 accessToken、refreshToken；本次只使用 accessToken，不解析/输出完整令牌，不刷新、不改写。然后：

```http
GET https://lobsterai-server.youdao.com/api/user/profile-summary
Authorization: Bearer {accessToken}
```

成功：HTTP 2xx + `code===0`。仅将 `data.totalCreditsRemaining` 与 `data.creditItems[]` 白名单返回主进程。条目包含 `type`、`label`、`creditsRemaining`、`expiresAt`。不要同时将 total 与条目再相加。

本次快照 total=399.760084；条目 299.760084+100 与总数一致。这个值早于模型探测消费，不是最终实时余额。expiresAt 样本没有 UTC 偏移，不擅自标为 UTC 或推算确切重置时刻；保存原值并显式保留时区未知。模型 Token 不能用积分差反推。

## 6. 每日签到：查询已实测，领取为源码契约

### A. 动态取活动 slot（已实测）

```http
GET https://lobsterai-server.youdao.com/api/client-activities/slot?placement=desktop_sidebar&clientVersion={当前安装版本}&containerApiVersion=2&platform=darwin
Authorization: Bearer {accessToken}
Cache-Control: no-store
```

`code===0`、`data.slotState==="available"`；只接受 activity：

```json
{
  "activityType":"daily_check_in",
  "placement":"desktop_sidebar",
  "templateKey":"native_daily_check_in_v1",
  "activityCode":"由服务器返回，不固定",
  "configRevision":1,
  "timezone":"Asia/Shanghai"
}
```

containerApiVersion=2 来自官方 NativeDailyCheckInV1。不要混入 startup_modal、重置权益、邀请等活动。无活动与鉴权失败要分开。

### B. 查询 context（已实测）

```http
GET https://lobsterai-server.youdao.com/api/client-activities/{activityCode}/context?configRevision={configRevision}
Authorization: Bearer {accessToken}
Cache-Control: no-store
```

本次关键响应：

```json
{
  "code":0,
  "data":{
    "lifecycleState":"active",
    "authenticated":true,
    "state":{
      "claimedToday":true,
      "completed":false,
      "rewardCredits":100,
      "claimedCredits":100,
      "timezone":"Asia/Shanghai"
    },
    "actions":[]
  }
}
```

claimedToday=true → 已签到，不再 POST。允许领取的官方前置条件为 active、authenticated、未 claimedToday、未 completed、actions 包含 check_in；核对 context 的 activityCode/configRevision 与 slot 相同。

### C. 领取（本次未提交，官方源码确认）

```http
POST https://lobsterai-server.youdao.com/api/client-activities/{activityCode}/actions/check_in
Authorization: Bearer {accessToken}
Content-Type: application/json
Cache-Control: no-store

{"configRevision":1,"idempotencyKey":"daily-check-in-{uuid}","payload":{}}
```

- 官方 `Knr` 构造 URL/body；`Jnr` 校验 idempotencyKey 为 `[A-Za-z0-9._:-]{1,64}`；renderer 的 `Nat()` 生成 `daily-check-in-` + randomUUID 并截到 64 字符。activityCode 规则 `[a-z0-9][a-z0-9_-]{2,63}`，configRevision 为正整数。
- 源码成功判据：HTTP 2xx + code 0；data.context 为有效每日签到 context 且活动/版本匹配；data.result.activityCode 匹配，actionId 为 check_in，creditsGranted 为正数。入库金额取 result.creditsGranted，不用宣传金额或余额差。
- 建议领取后再次 GET context，确认 claimedToday=true，再保存 claimed；缺少金额/响应不确定保持 pending，只查状态，不另造幂等键盲重试。
- 业务码：51100 NotFound、51101 NotActive、51102 LoginRequired、51103 ActionInvalid、51104 AlreadyClaimed、51105 ConfigInvalid、51106 RevisionMismatch。它们由当前 renderer 常量确认，未分别真实触发。
- 51104 后重新查状态，确认已签到即可，不捏造本次新增到账。51106 重新读 slot/context，不对未知修订版直接提交。
- 每次活动日期按 context.timezone/serverTime 判定。本活动 Asia/Shanghai；Cortex 仍可每天 10:00 调度，但不能误称官方要求 10:00 才可领取。

### D. Cortex 落点

新增 `LobsterCheckinDriver.status()` / `.claim()` 到现有 `backend-adapters/checkin.ts`，只开放以上三类官方 URL；通过 `CORTEX_LOBSTERAI_CHECKIN=1` 表达明确授权，默认自动签到关闭。沿用 CheckinService 的账号隔离、每日任务唯一键、settings 迁移、同账号 single-flight、未知结果只查状态、领取记录分页。只读余额授权与领取权限分开。不要自行创建新的凭据缓存或刷新登录。

当前 auth_tokens 仅有 accessToken/refreshToken；生产环境如何在不额外获取账号身份的前提下稳定隔离账号，需要单独设计和验证。可在已授权内存态解析现有 JWT 的主体字段后只回传 HMAC；若格式不支持，明确请求最小新增身份授权，不把 accessToken 哈希当永久账号 ID（token 轮换会变）。本轮未解析该身份，也未新增账号读取接口。

## 7. Cortex 实现清单与验收门槛

1. `core/locator.ts` 注册 `lobsterai-client`，复用现有跨平台层；新增 `lobsterai-client.ts` 做可信进程/端口/票据发现，不复制官方运行时。
2. `lobsterai.ts` 复用 `runOpenAISseChat`，以 `usageSource:"upstream"` 处理真实 nativeChat；允许合法 `lobsterai_options`。不用桌面 DSH 工具执行、MCP 或文件工作区。带 owner 隔离 session 和完整历史，遵守取消与不可重发规则。
3. `core/config.ts` / readiness / execution-policy / main / 管理台及 quota 白名单补齐注册。无固定并发上限，按现有任务隔离调度；上游错误及票据过期按实际分类，不掩盖为模型不存在。
4. 确认 `core/loop-guard.ts` 对新 `<name>-client` 动态生效，专属调用密钥 clientId 为 lobsterai，避免 LobsterAI → Cortex → LobsterAI；不能把回环 URL 配到该代理自身形成递归。
5. 余额和签到用单独隔离 helper，仅白名单 URL，外部 Bearer 请求 `redirect:"error"`，父进程不接收 token。每轮读取当前官方登录记录，不在 Cortex 续期；过期提示在官方客户端完成登录维护。
6. 复用现有 QuotaService 刷新缓存与并发合并，接入会员额度组；签到沿用每天 10:00 定时和失败退避，不新增独立定时器。
7. 发布前补齐真实 OpenCode 临时目录工具往返、正向缓存用量、不同会话隔离、取消、历史改写、图片/思考、每日可领时真实到账及重复领取防护。Windows 必须单独验收。本轮报告不替代这些生产验收。

## 8. 证据复核方法

从当前安装包 `app.asar` 读取公开 `dist-electron/main.js` / renderer bundle，检索上面的函数及 endpoint；asar header 的 data offset 为 `8 + UInt32LE(offset=4)`，文件相对 offset 来自 JSON header。只读解析即可，不修改、安装或把官方运行时带入 Cortex。

`model-bridge-helpers.mjs` 位于 Resources/dsh-bundles 的普通文件，可直接 import 其中纯函数验证思考 envelope；本轮结果见 JSON evidence。票据读取只在上述用户已授权范围内，文档与证据中的接口示例均为占位符，不提供可用密钥。
