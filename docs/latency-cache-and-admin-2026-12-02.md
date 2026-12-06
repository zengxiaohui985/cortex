# 延迟优化、缓存命中率提升与管理台改版（2026-12-02）

> 历史改造记录。2026-12-04 起已取消工程内托管 CLI 与 SDK 副本，当前规则见 [后端接入准则](backend-integration.md)。下文的托管运行时描述不再作为当前安装行为。

本次改造在完整备份（`data/backups/before-latency-optimization-2026-12-02T1704`）基础上落地，聚焦三个目标：消除网关自身准备耗时、大幅提升 Antigravity 与 Codex 连续对话的云端前缀缓存命中率、以及精简重构本机管理台。

---

## 一、 网关延迟与连接优化

1. **异步预检缓存（Stale-While-Revalidate）** — `packages/core/readiness.ts`
   - 就绪缓存由 30 秒同步阻塞重检改为 `60s` 新鲜期 + `300s` 后台异步刷新宽限期；热态请求不再同步阻塞冷启动检查。
   - 新增 `invalidate(backend)`：真实推理遇到后端不可用、未登录或模型缺失报错时主动失效缓存。
   - `antigravity-client` 常规预检不再传 `refresh = true` 绕过本地目录缓存。
2. **Antigravity 发现缓存与轮询收紧** — `packages/backend-adapters/antigravity.ts`
   - `discoveryCache` 由 `5s` 延长至 `60s`；`modelCache` 由 `30s` 延长至 `120s`（RPC 异常时仍立即清理）。
   - `GetCascadeTrajectory` 轮询间隔由 `250ms / 750ms` 调整为 `120ms / 250ms`。
3. **带工具请求实时输出思考摘要** — `packages/core/config.ts`、`apps/gateway/main.ts`、`config.local.json`
   - 新增可选配置 `streamToolReasoning`（本机配置已启用 `true`），流式请求收到上游 `reasoning_content` 后立即推送给客户端，不再等待正文或工具 JSON 校验完成。

---

## 二、 缓存命中率与会话复用重构

1. **稳定化对话历史前缀标签** — `apps/gateway/main.ts`、`packages/backend-adapters/antigravity.ts`
   - `formatModelPrompt` 在对话历史前方使用基于工具前缀的确定性 `<gateway_context_HASH>`，将每轮随机防注入标签保留在末尾 `protocol.instruction` 中，修复此前每轮随机标签在 4,096 tokens 处打断云端前缀缓存的问题。
2. **Antigravity `sessionId → cascadeId` 一对一映射（64 槽位 LRU）** — `packages/backend-adapters/antigravity.ts`
   - 取消 2 分钟短过期策略；按 `execution.taskId` 建立一对一绑定（无 `taskId` 时降级为消息前缀哈希匹配），上限 64 个会话 LRU 淘汰。
   - 正常续聊仅发送增量消息并按 `baseStepCount` 切片读取新增轨迹；同一会话触发 `/compact` 压缩、编辑历史或切模型时立即删除旧 `cascadeId` 并新建，防止孤儿轨迹堆积。
3. **Codex 单常驻进程多路复用 + `sessionId → threadId`（64 槽位 LRU）** — `packages/backend-adapters/codex.ts`、`packages/core/usage.ts`
   - 新增 `CodexSharedServer`：全网关仅常驻 1 个 `codex app-server --stdio` 子进程，按 `params.threadId` 多路分发并发事件，`ReadinessService` 预检同样复用该进程。
   - 复用同一 `threadId` 续聊时跳过 `thread/start` 并仅发增量，用量统计自动改读 `tokenUsage.last` 避免重复累加；单轮取消走 `turn/interrupt` 与解绑监听，不影响同进程其他并发请求。

### 实测效果（来自 `data/gateway.sqlite`）
- **网关自身开销**：Codex `preflight_ms` 降至 `0ms`、`turn_ack_ms` 降至 `106~195ms`；Antigravity 热态 `turn_ack_ms` 降至 `60~63ms`；思考摘要 `first_reasoning_ms` 与上游 `first_summary_ms` 0ms 对齐。
- **Antigravity 缓存命中率**：`gemini-4-neon-high`（30 万~36 万 tokens 上下文）由历史均值 `3.0%` 提升至热轮 **`95.1% ~ 98.1%`**（平均 `97.3%`），单轮响应耗时由 ~27s 降至 `5.9 ~ 8.7s`。

---

## 三、 管理台改版与 30 天用量筛选

- **文件**：`apps/admin/index.html`、`packages/core/store.ts`、`apps/gateway/main.ts`
- **视觉与导航**：精修深午夜蓝 + 翡翠薄荷绿配色；菜单更新为 `概览 / 模型管理 / 调用记录 / 密钥管理 / 客户端接入`。
- **概览减负与时间筛选**：移除「连接与模型检查」「正在处理的请求」「模型来源」「最近调用」，顶部第 4 张卡改为「缓存命中占比」；「会员额度」保持原样；「Token 用量」支持 **`今天 / 昨天 / 7 日 / 30 天`** 筛选，数据库元数据保留与统计上限统一调整为 **30 天**。
- **模型管理 / 调用记录 / 密钥管理**：模型新增与编辑改为居中弹窗，表格占满全宽并支持按后端筛选；调用记录与密钥管理精简为 5 列紧凑表格；三张列表页均配备统一分页条。
- **客户端接入**：承接原「连接信息（本机/局域网地址一键复制）」，支持 `OpenCode 1.x` 与 `ZCode / 通用 OpenAI 客户端` 模板切换。

---

## 四、 验证
- 新增测试：`tests/latency-optimizations.test.ts`（覆盖实时思考流式、稳定缓存前缀、Codex 进程池与单进程多路复用、Antigravity `sessionId` 映射与压缩清理），并更新 `tests/readiness.test.ts`。
- 验收：`npm run typecheck` 通过、`npm test` 223/223 通过、`npm run verify:release` 13 项全绿、`npm run doctor` 三端全部 `ready: true`。

---

## 五、 后续增量更新（0.5.2，2026-12-03）

1. **WorkBuddy 单常驻实例 + `sessionId` 64 槽位 LRU 会话复用** — `packages/backend-adapters/workbuddy.ts`、`apps/gateway/main.ts`
   - 启用 `reuseSessions: true`，全网关复用 1 个常驻 `WorkBuddyRuntime`（固定同一空临时 `cwd`），按 `execution.taskId` 映射 `acpSessionId`（64 槽位 LRU，无短过期），续聊仅发增量消息，解决每轮重建会话与随机 `cwd` 导致云端缓存归零的问题。
2. **PhanthyWork 详细会员额度与单排 5 卡滑动布局** — `packages/backend-adapters/quota.ts`、`packages/core/quota.ts`、`apps/admin/index.html`、`tests/quota.test.ts`
   - `readPhanthyCredits()` 改为请求完整官方本地 `/api/credits-usage` 接口（移除 `?wallet=1` 限制），展示钱包总积分进度条、已用积分、当前套餐（如体验版剩余/总额及到期时间）以及今日与近 7 日官方真实积分消耗。
   - 概览「会员额度」`.quota-grid` 改为紧凑单排横向滑动布局，宽屏下一排展示 5 个卡片。
3. **品牌统一更名为 Cortex（`0.5.2`）** — `apps/admin/index.html`、`apps/gateway/main.ts`、`packages/backend-adapters/codex.ts`、`packages/backend-adapters/antigravity.ts`、`packages/backend-adapters/workbuddy-client.ts`
   - 管理台标题、侧边栏 Logo（`C`）、品牌名、页脚、OpenCode provider 默认显示名及网关启动日志统一更新为 `Cortex`，并移除侧边栏多余标语。
   - 统一三端本地握手标识与版本：Codex 与 WorkBuddy `clientInfo: { name: "cortex", version: "0.5.2" }`，Antigravity `extensionName: "cortex"` / `extensionVersion: "0.5.2"`。
4. **多图与全模态附件（文件 / DOCX / PDF / 音频 / 视频）增量前缀缓存复用** — `packages/core/protocol.ts`、`packages/backend-adapters/images.ts`、`packages/backend-adapters/antigravity.ts`、`packages/backend-adapters/codex.ts`、`packages/backend-adapters/workbuddy.ts`、`apps/gateway/main.ts`、`tests/latency-optimizations.test.ts`
   - 协议层（`normalizeMessages`）新增标准多模态内容块解析：`file` / `input_file`、`input_audio` / `audio_url`、`video_url` / `input_video`（严格校验内联 base64，拒绝 `http(s)://` 与 `file://` 拉取）。
   - **文本与代码类文件**（`.txt` / `.md` / `.sql` / `.json` / `.csv` / `.yaml` / `.xml` / 代码文件等）与 **`.docx`**（内置零依赖 ZIP + `word/document.xml` 解析，含防 zip 炸弹上限）直接确定性解码内联进消息文本，全三端（Antigravity / Codex / WorkBuddy）原生可用，并由 `coreHashes` 增量前缀复用自动缓存，续聊不重发。
   - **图片 / PDF / 音频 / 视频**通过 `prepareImages` / `prepareMedia` 按首次出现顺序去重，在会话槽位中维护 `imageHashes` 与 `mediaHashes` 前缀；续聊满足严格前缀匹配时复用 `cascadeId` / `threadId` / `acpSessionId` 且仅发送本轮新增附件（历史附件被删改时自动销毁旧会话重建）。Codex / WorkBuddy 收到不支持的二进制 PDF/音视频时返回明确的 `unsupported_media` 提示。
5. **管理台新增「用量统计」模块与按日持久化聚合表** — `packages/core/store.ts`、`apps/gateway/main.ts`、`apps/admin/index.html`、`tests/latency-optimizations.test.ts`
   - SQLite 新增轻量 `daily_usage_rollup` 按日按模型聚合表（首次启动自动从现有 `requests` 回填，后续每次请求完成实时累加，不受 30 天明细清理影响），并暴露 `GET /admin/api/usage-analytics?days=365` 接口。
   - 侧边栏新增独立菜单「用量统计」，包含 53 周 Codex 风格「Token 活动」热力日历（支持 `按 Token / 按调用次数` 与 `近一年 / 近 90 天 / 近 30 天` 切换、5 档颜色分级、悬停查看当日详情、点击日期下钻）以及下方极简无内框统计区（调用次数 / 成功率 / 平均耗时 / Token 总用量四栏指标条 + `模型明细` / `洞察` 标签切换）。
6. **修复 `text_frame_invalid` 与实时思考流式阻断格式自愈的问题** — `packages/core/protocol.ts`、`apps/gateway/main.ts`、`tests/latency-optimizations.test.ts`
   - `toolProtocol.parse()` 在 `choice === "auto"` 下容忍 `</gateway_text_...>` 闭合标签后的无害尾随文字（仍严格拒绝未闭合截断与尾随工具调用 JSON），避免模型闭合后多吐几个字符就触发 `text_frame_invalid` 并锁死工具轮次导致后续重试连环 `dispatch_interrupted`。
   - 放开 `canRepair` 对 `res.headersSent` 的限制：当 `streamToolReasoning: true` 仅提前流式输出了思考摘要（`firstContentMs === null`）时，若随后出现工具 JSON/封装格式异常，仍可在同一 SSE 流内完成自动修复重试。
   - 统一 `res.headersSent` 后的流式报错下发：任意非取消类 `BackendError`（含 WorkBuddy / Antigravity / Codex 异常）均通过结构化 SSE `error` 事件通知客户端，避免仅因思考摘要已发送就静默断流。
7. **多后端自动切换路由池（按模型独立开关 + 预算规则 + 一键设为主力）** — `packages/core/config.ts`、`packages/core/routing-pool.ts`、`packages/core/quota.ts`、`packages/core/store.ts`、`apps/gateway/main.ts`、`apps/admin/index.html`、`tests/latency-optimizations.test.ts`
   - 模型配置新增向后兼容的可选字段 `fallbackEnabled`（默认关闭）与有序 `stages`（支持同一后端以不同预算阶段重复出现，如 `Phanthy 300积分 → WorkBuddy 保留100积分 → Phanthy 不限兜底`）。
   - 新增 `RoutingPool` 调度引擎：支持 5 种预算规则（不限 / 今日积分上限 / 保留最低剩余积分 / 保留最低剩余额度% / 今日 Token 上限）、报错熔断冷却、软切换会话粘性（预算到线不打断正在跑的长会话，新会话顺延下一顺位；未出正文前报错立刻硬切）以及同别名池内 `ToolLedger` 跨后端续接。
   - 管理台「模型管理」新增开关、阶段增删/排序、一键「设为主力」、实时额度提示与路由顺位预览，保存后立即生效。
8. **正式合入 Trae CLI (`0.218.0`) 接入与修复** — `packages/backend-adapters/trae-client.ts`、`packages/backend-adapters/trae.ts`、`packages/core/{config,execution-policy,failure-advice,readiness,usage,workloads,routing-pool}.ts`、`apps/gateway/main.ts`、`apps/admin/index.html`、`tests/trae.test.ts`、`scripts/check-opencode-trae.ts`
   - 将已校验的官方 `traecli 0.218.0` 运行时安装至 `data/runtimes/trae-cli/0.218.0/`，保留现有多后端路由池、策略列、用量统计与中文万/亿格式化等全部生产改动无损合并。
   - 修复 `inspectTrae(useShared)` 在 `npm run doctor` CLI 下使用临时实例并自动清理，避免驻留进程卡住退出。
   - 补齐交接文档要求的回归测试：`TraeRpc` 在 `turn/interrupt` 自动补齐活跃 `turnId`、按 `turnId` 过滤旧轮 usage 回放且仅取 `last`。
   - 将 `trae-client` 同步接入「多后端自动切换路由池」（支持与 PhanthyWork / WorkBuddy / Antigravity / Codex 互相作为主力或备用）。
   - 优化 Trae 首轮 `turn/start` 标题展示与思考流输出：`TraeRpc` 每轮自动提取最新用户提问置顶（短问题补不可见零宽占位符避免露出英文协议头），并将 Trae 的 `item/reasoning/textDelta` / `reasoning.content` 映射转发为实时思考摘要流，在 OpenCode 中实时展示思考过程。
   - 全量验收通过：`npm run typecheck` 通过、`npm test` 259/259 全部通过、`npm run doctor` 全端 `ready: true`（`trae: 0.218.0`）、`check-opencode-trae.ts` 通过。
9. **管理台新增极简浅色主题与深浅一键切换** — `apps/admin/index.html`
   - 新增默认极简浅色主题（`#F6F7F9` 柔和冷灰画布 + `#FFFFFF` 纯白卡片与细边框 + 胶囊凸起分段控件 + 翡翠绿高对比强调色 + 白底专属 5 档热力图色阶），并将原有 28 处硬编码深色全部收口为语义化 CSS 变量。
   - 在顶栏右上角（「刷新状态」旁）新增太阳/月亮深浅切换按钮，`localStorage` 持久化并在 `<head>` 首屏渲染前同步应用 `data-theme`，切换零闪烁。

10. **跨平台单机自托管 V1 产品化（系统常驻服务 + 客户端发现层 + OpenAI 兼容直连渠道）**：
    - **系统常驻服务与日志轮转**：新增 `scripts/service.ts`（`npm run service:install / uninstall / status / restart`），自动适配 macOS `launchd`（`~/Library/LaunchAgents/com.cortex.gateway.plist`）、Linux `systemd --user`（`~/.config/systemd/user/cortex.service`）与 Windows 计划任务；`apps/gateway/main.ts` 启动时自动按 10 MiB / 7 份轮转 `data/service.log`。
    - **跨平台客户端发现层**：新增 `packages/core/locator.ts`，按「手动覆盖（`config.local.json → clients`）> 环境变量 > 托管运行时 > 系统自动发现」定位 `Codex / TRAE / Qoder / Antigravity / WorkBuddy / PhanthyWork`，自动识别非支持平台并暴露 `GET/PUT /admin/api/clients`。
    - **OpenAI 兼容直连渠道**：新增 `packages/backend-adapters/openai-compatible.ts`（原生工具调用、流式正文/思考/缓存用量统计、`/v1/models` 目录发现、401/402/429/5xx 映射至 `RoutingPool` 自动切流），支持任意 `openai:<providerId>` 渠道（DeepSeek、OpenRouter、硅基流动、Ollama、vLLM 等）作为独立模型或路由池兜底节点；API Key 仅原子写入本地 `.env`，严禁明文存入配置或回显给前端。
    - **管理台「客户端与渠道」页**：在 `apps/admin/index.html` 新增 `#clients` 页面，支持本机客户端状态查看/重新扫描/路径覆盖，以及 OpenAI 兼容直连渠道的增删改查，并动态同步至「模型管理」与多后端路由池下拉菜单。

11. **Cortex v2 健壮性加固、性能优化与架构瘦身（2026-12-06，`refactor/cortex-v2`）**：
    - **形式化不变量与随机属性测试**：新增 `tests/invariants-model.test.ts` 与零依赖 PBT 引擎 `tests/helpers/prop.ts`（`tests/property-bugs.test.ts`），捕获并修复 4 个真实边界缺陷（`SseWriter.dispose()` 挂起 `waiters`、`ToolLedger` 过期边界与双射、`RoutingPool` 粘性作用域与全熔断能力兜底），全量测试增至 **348 / 348**。
    - **可控路径与感知延迟优化**：SQLite 启用 WAL + 预编译语句 + 写失效读缓存（统计查询提速 35x~1000x）、`DelimitedTextStream` O(1) 扫描提速 3.1x、`/admin/api/catalog` 与 TRAE/MiniMax 目录接入 SWR 缓存、Antigravity 启用 40ms 自适应轮询。
    - **架构瘦身与公共抽象**：`apps/gateway/main.ts` 拆出 `admin-api.ts` / `chat-pipeline.ts` / `http-utils.ts`（`2,159 → 518` 行，-76%）；`apps/admin/index.html` 抽离 `style.css` 并实现 100% 纯 CSS 变量深浅主题（`7,058 → 4,978` 行，-29%）；抽象共享 `sse-chat.ts`、`session-cache.ts`、`swr-cache.ts`。完整报告见 [Cortex v2 健壮性加固、性能优化与架构瘦身报告](cortex-v2-hardening-and-refactor-2026-12-06.md)。
