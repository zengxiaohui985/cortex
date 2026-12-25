# TRAE 直连后端（`trae-direct-client`）

更新：2026-12-25。后端 ID 为 `trae-direct-client`，与现有 `trae-client`（官方 CLI app-server）并行存在，**默认关闭**。

用户已明确授权：单账号、允许读取 Trae CN 客户端登录态并自动续期。本后端在该授权范围内直连 Trae CN 云端对话接口，不依赖官方 CLI；不复制第三方开源项目代码（仅参考社区对公开协议字段的整理，独立重写）。

## 授权边界

- 必须显式设置 `CORTEX_TRAE_DIRECT=1` 才启用；未设置时所有入口返回 `trae_unavailable / trae_direct_unauthorized`，就绪检查、目录、管理台均不会读取凭据。
- 只支持 Trae CN（国内版，`product.json` 包名 `*_CN`）当前登录的**单个账号**；不建账号池、不支持多账号轮换。
- 只读 Trae CN 客户端 `User/globalStorage/storage.json`：用客户端安装包内的官方 `byteCrypto` 解码 `iCubeAuthInfo://icube.cloudide`（登录态）与 `iCubeAuthInfo://icube-dc:<deviceId>`（设备密钥），并读取 `telemetry.machineId`。文件归属与符号链接经既有 `readOwnedPrivateFile` 校验；不写回客户端登录态。
- JWT、refresh token 只存在进程内存中：不落盘、不写入 Cortex 数据库、日志、管理 API 或错误信息。刷新得到的新 token 不写回客户端（客户端自己刷新后，下次读取以 storage 为准）。
- 出站主机仅限 Trae CN 客户端 `product.json` 声明的账号/对话主机（`api.trae.cn`、`api.trae.com.cn`、`trae-api-cn.mchost.guru`），协议固定 HTTPS；不改地区、不伪造其他客户端身份。
- 设备私钥只用于官方 `ExchangeToken` 的 `DeviceProof` 签名（`POST\n{sign_path}\n{client_id}\n{refresh_token}\n{timestamp}\n{nonce}`，P1363 原始 r‖s，base64）。
- 遵守账号自身套餐与额度：上游 `1005` 映射为 `quota_exhausted / trae_plan_limit`，不做额度绕过。

## 模块

| 文件 | 职责 |
| --- | --- |
| `packages/backend-adapters/trae-direct-auth.ts` | 授权开关、客户端发现与主机白名单、storage 解码、DeviceProof、`ExchangeToken` 续期（四种变体）、单账号凭据管理器（临期 5 分钟提前刷新、并发刷新合并、跟随客户端换号/刷新） |
| `packages/backend-adapters/trae-direct-protocol.ts` | `llm_utils_chat` 请求体构造、消息归一化（tool 角色/工具调用转文本）、SOLO SSE 解析、`ReasoningGate` 思考去重、用量合并与 v3 多帧聚合、错误分类 |
| `packages/backend-adapters/trae-direct-agent-v3.ts` | agent v3 请求体（消息拍平）、AES-256-GCM 加封/解封、v3 请求头、v3 事件流到 `SoloEvent` 的翻译 |
| `packages/backend-adapters/trae-direct-catalog.ts` | 只读 `state.vscdb` 的模型清单（`%AI.agent.model.model_list_map`），按产品线 function 优先级去重，解析窗口/输出上限/推理档位 |
| `packages/backend-adapters/trae-direct-client.ts` | `TraeDirectClient` / `TraeDirectAdapter`（`id: "trae-direct-client"`）、流式调用、401 强制续期重试、4011 回退 v3、就绪探针与管理台状态 |

网关注册点：`core/config.ts`（`VALID_ADAPTERS`）、`core/execution-policy.ts`、`core/loop-guard.ts`（`trae-direct` 别名）、`core/readiness.ts`、`core/failure-advice.ts`、`apps/gateway/chat-pipeline.ts`（推理档位）、`apps/gateway/main.ts`（适配器/目录/额度）、`apps/gateway/admin-api.ts` 与 `apps/admin/index.html`。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `CORTEX_TRAE_DIRECT=1` | 启用授权（唯一必需开关） |
| `CORTEX_TRAE_IDE_VERSION` | 覆盖 `llm_utils_chat` 请求体的 `ide_version`（默认 `0.1.50`） |
| `CORTEX_TRAE_IDE_VERSION_CODE` | 覆盖 `ide_version_code`（默认 `20260811`） |

v3 请求头中的 `X-Ide-Version` / `X-Ide-Version-Code` 固定为社区验证的 `3.4.38` / `20261124`，与客户端安装版本解耦（客户端版本号不参与兼容性判断，只用于展示）。

## 模型目录

- 来源：当前 Trae CN 客户端 `state.vscdb` 的 `%AI.agent.model.model_list_map`（只读打开，`busy_timeout`）。
- 按 `trae` 线 `chat_v3 → solo_work_lite → solo_agent → solo_agent_lite → solo_coder → builder_v3 → builder`、`solo` 线 `solo_work_lite → …` 的优先级去重。
- 过滤不可用条目：`is_invisible_to_user`、`status:false`、`config_switch` 关闭、自定义模型、带 `provider`、`config_source:3`、非 `chat_completion`。
- 从 `context_window_tokens.dev/max`、`max_tokens`、`prompt_max_tokens`、`reasoning_effort_config` 得到窗口与档位；清单缺失时明确报 `trae_direct_catalog_unavailable`，不猜模型。
- SWR 缓存 60 秒新鲜 / 15 分钟陈旧可用。

## 请求路径

1. 先走 `POST {agentHost}/api/agent/v3/llm_utils_chat`（`Authorization: Cloud-IDE-JWT <jwt>`，`model_name: <model>__dev`，`function` 取模型所在分组，`mode: "FunctionCall"`，`conversation_id/session_id/project_id` 按对话与 uid 稳定派生）。
2. 上游返回 `403 / code 4011 access_rejected`（端点级拒绝）且尚未输出任何内容时，自动回退 `POST {agentHost}/api/agent/v3/create_agent_task`：请求体 JSON 经 AES-256-GCM 加封（每次随机 salt XOR 客户端内置混淆密钥；`X-Request-Pin` / `X-Requested-At` / `X-Requested-At-Ms` 随头发送；AAD 为秒级时间戳），消息拍平为单段 prompt（system 进入 `custom_agent_prompt` 与 `raw_rules`）。
3. 命中 4011 后，该账号 1 小时内优先直接走 v3；若 v3 也返回 4011 且未输出，则清除偏好回退 `llm_utils_chat`。
4. 401 或会话过期（`1001/20101`，且非 `access_rejected`）时强制续期一次并重试原请求；续期走 `POST {accountBase}/trae/api/v3/oauth/ExchangeToken`，变体顺序：本线带 proof → 本线无 proof → 另一线带 proof → 另一线无 proof；`20101` / `040012` 为 refresh token 失效终态，直接报 `trae_direct_login_required`，不反复重试。
5. v3 流必须以 `turn_completion` 结束；提前断流、流内 `error`、空回答分别报错，不把半截结果当成功。

思考内容：v3 的 `thought` 事件中 `reasoning_content` 作为思考摘要、`thought` 字段作为正文（与社区翻译一致，实测高推理档位下思考与正文确实分列这两个字段）；SOLO 线的思考累计/增量重发由 `ReasoningGate` 去重。

## 能力与限制（一期）

- 仅 Trae CN、单账号、纯文本：`supportsImages = false`，带图片/音视频/PDF 的请求明确拒绝（`trae_direct_image_unverified` / `trae_direct_media_unsupported`）。
- 工具调用走 Cortex 现有文本工具协议（与 `trae-client` 一致）；不在 v3 请求中声明原生工具，v3 事件里意外的 `tool_call` 被忽略。历史 `tool_calls` 与 `tool` 结果分别转成 `[tool_call]` 文本与 `[tool_result]` 用户消息。
- 用量：`llm_utils_chat` 按帧合并（后到的 0 不抹掉早先正值）；v3 多帧按 prompt 去重、多调用取首帧输入并累加输出与思考；缓存计数 0 视为未观测（`cached: null`），不当作明确未命中。
- v3 加封密钥是客户端内置混淆常量而非账号凭据；客户端升级导致格式变化时需重新适配，届时会明确报 `trae_direct_v3_unsupported` 或上游解密错误，不自动降级到不安全做法。
- 不自动安装/更新/降级客户端；客户端未安装或未登录时，就绪检查返回 `trae_direct_login_required` / `trae_direct_device_missing` 等明确原因。

## 验证记录

- 2026-12-25 本机实测（Trae CN 3.4.36，macOS）：模型目录 27 个（`chat_v3` 23 个）；`llm_utils_chat` 返回 `403 {"code":4011,"message":"access_rejected [U002]"}`，回退 agent v3 成功；`deepseek-v4.1-flash` 普通问答返回 `OK` 及用量（输入 5068 / 输出 2），`effort: "high"` 返回正文与独立思考摘要及 `reasoningOutputTokens`；`glm-5.4` 返回流内 `1005` 并正确映射为 `quota_exhausted / trae_plan_limit`。
- 回归：`node --test tests/trae-direct.test.ts`（26 项，全部使用注入的假 `fetch` 与临时 SQLite，不联网、不读取真实凭据）；`npm run typecheck`。

## 运维提示

- 启用：在 `.env` 增加 `CORTEX_TRAE_DIRECT=1` 并重启服务；模型别名把 `adapter` 设为 `trae-direct-client`，`model` 用客户端目录里的模型名（如 `deepseek-v4.1-flash`）。
- 管理台「渠道管理」会显示 `trae-direct-client` 卡片（是否安装、是否授权、模型数量、错误原因），不返回任何凭据。
- 遇到 `trae_direct_access_rejected` 说明端点拒绝当前账号的 `llm_utils_chat`；可改用官方 CLI 路由（`trae-client`）或稍后重试。
- 遇到 `trae_direct_login_required` 请在 Trae CN 客户端重新登录后重试（Cortex 不写回客户端登录态）。
