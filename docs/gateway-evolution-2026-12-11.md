# Cortex 网关架构演进与改动记录（2026-12-11）

- **基准**：`main` / `f721c3c`。
- **开发分支**：`feat/gateway-evolution`，已于 2026-12-11 快进合并并推送至 `origin/main`。
- **最终提交**：`4597970`；本次合并未单独提升版本，`package.json` 仍为 `0.5.10`。
- **来源**：用户提供的 `cortex_gateway_evolution_changelog.md`，整理时对照最终提交校正当前状态；后文按演进顺序保留各阶段说明。
- **范围**：分级冷却与额度周期感知、路由决策流水、多协议转换、缓存感知会话复用、默认关闭的本地隐私脱敏。外部 Agent 配置无损接管（Stash 还原 / Drift 检测）仍暂缓。

## 当前状态与阅读说明

- **模型管理**：匹配方式为「智能择优（推荐）」或「固定顺序」，候选区域统一叫「路由池」。会话保持下拉框的说明属于历史界面；最终界面已移除该控件，后端未指定 `stickyMode` 时默认 `auto`。
- **协议入口**：保留 `POST /v1/chat/completions`，增加 `POST /v1/messages` 与 `POST /v1/responses`，后两者通过协议桥接复用聊天流水线。管理台增加 Claude Code、Codex 配置页；这表示已实现相应转换，不代表完整复刻所有官方 API 能力。
- **错误切换**：`backend_not_ready` 已纳入可切换错误；仍需路由池存在其他可用候选，且遵守现有未出正文前的故障切换条件。
- **脱敏恢复**：最终邮箱占位符为 `user1@example.com`；`[[CORTEX_MASK_...]]` 和 `example.invalid` 是已被替代的历史方案。流式正文、公开思考摘要和工具参数覆盖恢复路径；正文开始后关闭思考流，避免末尾追加零碎 Thought 块。
- **验证口径**：本次最终提交在此前本机部署中已通过类型检查和全部 **379 项回归测试**，重启后健康接口和管理页面均返回 200。下文 27/27、28/28 是开发阶段的专项测试记录，不是完整回归数量；此次归档没有重新执行测试，也不将健康检查等同于全部多协议能力的真实上游验收。

## 提交索引

| 提交 | 内容 |
| --- | --- |
| `69c1caa` | 首次落地五项架构升级 |
| `914e238` | 未就绪后端故障切换、客户端发现字段修复、Claude Code 接入页 |
| `eeaf325` | HTML 转义与接入说明报错修复、Codex 接入页 |
| `72196fc` | 会话保持方式与说明文案调整（历史界面） |
| `790dab1` | 决策流水标签函数修复、移除会话保持下拉框、统一「路由池」名称 |
| `5e13343` | 拟真占位符、思考流及工具参数恢复 |
| `4597970` | 邮箱占位符改用 example.com、阻止正文后的零碎思考块 |

## 相关资料

- [后端接入准则](backend-integration.md)
- [上一阶段：智能路由与遗留预算清理](smart-routing-2026-12-10.md)
- [Cortex v2 健壮性加固与架构瘦身](cortex-v2-hardening-and-refactor-2026-12-06.md)

## 一、故障分级冷却 + 额度重置周期感知

* **`packages/backend-adapters/error.ts` / `openai-compatible.ts`**：

  * `BackendError` 新增 `retryAfterMs` 字段及 `parseRetryAfterMs()`（兼容秒数与 HTTP Date，边界限制 `5s..60m`），OpenAI 兼容渠道自动解析上游 `Retry-After` 响应头。

* **`packages/core/routing-pool.ts`**：

  * `isFailoverEligibleError()` 与 `RoutingPool.classifyFailure()` 升级为 4 档分级冷却：

    1. 余额/积分耗尽（`quota_exceeded`）：默认 30 分钟，若 `resetsAt` 更早则精确冷却至重置点；

    2. 周期限额（`usage_limit`）：默认 15 分钟（或至 `resetsAt`）；

    3. 瞬时限流（`rate_limited` / 429）：优先按上游 `retryAfterMs` 冷却，否则 2 分钟；

    4. 瞬时断连 / 5xx / 超时：按连续失败次数指数退避（`30s → 1m → 2m → 5m → 10m`），成功后立即清零。

  * 新增 `readEarliestResetMs()` 与 `computeResetUrgencyBonus()`：当剩余额度 `> 10%` 时，距离 `resetsAt` / `refreshesAt` / `expiresAt` 越近（24 小时内最高 `+8` 分，7 天内最高 `+3` 分），优先级越高，避免临近清零的额度包浪费。

## 二、实时路由决策流水面板

* **`packages/core/routing-pool.ts` / `apps/gateway/chat-pipeline.ts`**：

  * `RoutingPool` 新增最近 50 条决策环形缓冲区（`recordDecision` / `updateDecision` / `getRecentDecisions`），记录每笔请求的策略、粘性命中、各候选线路得分与跳过原因（含剩余冷却秒数）、思考强度适配、故障切换链、TTFT 与缓存命中 Token。

* **`apps/gateway/admin-api.ts` / `apps/admin/index.html`**：

  * 新增 `GET /admin/api/routing/decisions`，在「模型管理」页面底部新增可展开的「实时路由决策流水」面板，支持手动刷新与逐条查看候选评分拆解。

## 三、协议无关中间表示（IR）+ 多协议入口

* **`packages/core/protocol-ir.ts`**：

  * 定义 `CanonicalRequest` / `CanonicalMessage` / `CanonicalContentPart` 与双向编解码器，支持 Anthropic Messages API（`/v1/messages`）与 OpenAI Responses API（`/v1/responses`）的请求转换、非流式响应转换以及流式 SSE 翻译（`AnthropicStreamTranslator` / `ResponsesStreamTranslator`）。

* **`apps/gateway/protocol-bridge.ts` / `apps/gateway/main.ts`**：

  * 在 `main.ts` 开放 `POST /v1/messages` 与 `POST /v1/responses` 入口，并兼容 Anthropic 的 `x-api-key` 鉴权头；两个入口均复用统一的 `handleChatCompletions` 流水线、智能路由池与用量统计。

## 四、Prompt Cache 驱动的自适应会话亲和

* **`packages/core/config.ts` / `packages/core/routing-pool.ts` / `apps/gateway/chat-pipeline.ts` / `apps/admin/index.html`**：

  * 模型别名新增 `stickyMode: "auto" | "session" | "turn" | "off"`（默认 `"auto"`）。最终管理界面已移除会话保持方式下拉框，仅保留「匹配方式」的智能择优 / 固定顺序；配置层仍支持上述四种模式。

  * `RoutingPool.recordCacheUsage()` 回写每轮 `cachedInputTokens`：在 `auto` 模式下，命中缓存时保持强粘性；若连续 2 轮未命中缓存且池内存在得分高出 `>= 15` 分的候选，则平滑切换并记录 `cache_miss_switch`。

## 五、网关中间件钩子 + 本地隐私脱敏（默认关闭）

* **`packages/core/middleware.ts` / `packages/core/config.ts` / `apps/gateway/chat-pipeline.ts` / `apps/gateway/admin-api.ts` / `apps/admin/index.html`**：

  * 抽象 `beforeRoute` / `onStreamChunk` / `afterResponse` 中间件钩子。

  * 内置默认关闭的 `privacyMaskingMiddleware`：开启后在本地将 API Key（`sk-...`、`ghp_...`、`github_pat_...`、`AKIA...`、`AIza...`）、PEM 私钥、邮箱与手机号替换为同一请求内确定性的拟真占位符（如 `user1@example.com`、`sk-cortex-masked-key-0001`），并对返回的原样占位符进行流式还原。正文与思考摘要分别维护缓冲；工具参数也进行脱敏和还原。具体演进见补充修复 5、6。模型改写占位符时无法保证还原，规则匹配也不等于覆盖全部敏感信息。

  * 新增 `PUT /admin/api/privacy-masking` 接口，并在管理台「接入方式」卡片中提供一键开关与多协议入口提示。

## 首次实现时的验证记录（历史）

* `npm run typecheck`：0 错误。

* `apps/admin/index.html` 内联脚本 `node --check`：通过。

* `node --test tests/gateway-evolution.test.ts tests/routing-smart.test.ts tests/readiness.test.ts`：**27/27 全部通过（0 失败）**。

## 补充修复（`fix(routing,admin)`）

* **`packages/core/routing-pool.ts`**：将 `backend_not_ready` 纳入 `FAILOVER_CODES`；当池内某条候选线路因客户端未启动/未就绪（如 `client_unavailable`、`workbuddy_runtime_dormant`、`login_required`）预检失败时，自动进入指数退避冷却并无缝切换到池内下一条可用线路，不再直接中断请求。

* **`apps/admin/index.html`**：

  * 修复 `discoveredLocalBackends()` 误读 `c.status === "found"` 的问题，改为读取真实的 `c.found === true` 字段，解决已安装客户端在编辑弹窗中仍显示「（未检测到）」的问题。

  * 移除「接入方式」里不可点击的静态「多协议网关入口」卡片，改为在下方 Tab 栏新增可一键复制环境变量的 **「Claude Code」** 标签页（直接配置 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_MODEL`）。

  * 将智能路由里的「粘性」文案改为更直观的「**多轮复用**」，并在决策流水接口返回 404 时明确提示重启 Cortex 服务后刷新。

* **验证**：`npm run typecheck` 通过（0 错误），`apps/admin/index.html` 内联脚本 `node --check` 通过，`tests/gateway-evolution.test.ts` + `tests/routing-smart.test.ts` + `tests/readiness.test.ts` **28/28 全部通过**。

## 补充修复 2（`fix(admin)`）

* **`apps/admin/index.html`**：

  * 补齐缺失的 `esc()` HTML 转义函数，修复点击「刷新决策」时报 `esc is not defined` 的错误。

  * 修复 `renderGuide()` 中误引用 `enabledAliases` 导致的启动报错（`ReferenceError: enabledAliases is not defined`）及「Claude Code」标签一直停在「正在生成…」的问题，统一改用现有 `syncSelect()`。

  * 在「接入说明」Tab 栏新增 **「Codex」** 标签页，直接生成 `~/.codex/config.toml`（`wire_api = "responses"`，指向 `/v1/responses`）与 `CORTEX_API_KEY` 启动命令并支持一键复制。

## 补充优化 3（`style(admin)` · `72196fc`）

* **`apps/admin/index.html`**：将「调度模式 / 多轮复用（粘性）」精简并改为通俗文案 **「选路与同对话保持」**（3 项：`同对话：智能保持（推荐）`、`同对话：全程固定同一线路`、`同对话：每发一句重新选路`），并在下拉框下方增加随选项切换的实时白话说明；同步更新决策流水里的「延续上次线路」标签。

## 补充修复 4（`fix(admin)`）

* **`apps/admin/index.html`**：

  * 修复「实时路由决策流水」渲染时误调不存在的 `shortBackendLabel()` 导致有数据时直接报错/不显示的 Bug，统一改为调用 `backendLabel()`，并在异常兜底中直接展示具体错误原因。

  * 移除智能路由编辑弹窗里的第二个下拉框（后台保持 `auto` 自适应缓存亲和逻辑，页面仅保留简洁的「匹配方式」：`智能择优（推荐）` / `固定顺序`）。

  * 将「候选线路池」统一改名为 **「路由池」**。

## 补充修复 5（`fix(privacy)` · `5e13343`）

* **`packages/core/middleware.ts`**：

  * 将容易让模型出戏或被改写括号的 `[[CORTEX_MASK_...]]` 占位符升级为**拟真假数据占位符**：邮箱替换为 `user1@example.invalid`（RFC 2606 保留域名）、手机号替换为 `19900000001` / `+1-555-010-0001`、API Key 替换为 `sk-cortex-masked-key-0001`、PEM 私钥替换为带 PEM 起止标记的合成文本（不是可用私钥），避免模型主动吐槽“已打码”或删掉双括号导致漏还原。

  * 流式还原升级为**按通道隔离（`content` / `reasoning`）的精确前缀滑窗缓存**，无论 SSE 如何切分任意占位符都能无损还原；同时支持历史消息中 `tool_calls[].function.arguments` 的确定性脱敏。

* **`apps/gateway/chat-pipeline.ts`**：

  * 补齐流式 `reasoning_content`（思考过程 / Thought）与工具协议模式 `protocol.textStream` 两条路径的流式还原及尾缓冲 flush。

  * 补齐 `parsed.toolCalls[].function.arguments` 的非流式还原，并在重试/故障切换时自动重置流式滑窗状态。

* **`tests/gateway-evolution.test.ts`**：

  * 更新并扩展隐私脱敏单元测试，覆盖拟真占位符、`tool_calls` 脱敏及 `reasoning` + `content` 双通道交错流式分片还原；`npm run typecheck` 0 错误，28/28 单元测试全部通过。


## 补充修复 6（`fix(privacy,stream)` · `4597970`）

* **`packages/core/middleware.ts`**：将拟真邮箱占位符域名从 `example.invalid` 改为 `example.com`（`user1@example.com`，RFC 2606 保留域名），避免模型看到 `invalid` 产生“被脱敏/打码”的联想。
* **`apps/gateway/chat-pipeline.ts`**：新增 `reasoningClosed` 标记，正文开始输出并 flush 思考过程后即锁定，防止上游末尾零星补发的 `reasoning_content` 在正文之后产生多余的 `Thought` 碎片块。
* **验证**：`npm run typecheck` 0 错误，28/28 单元测试全部通过。
