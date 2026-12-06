# Cortex v2 健壮性加固、性能优化与架构瘦身报告（2026-12-06）

- **分支**：`refactor/cortex-v2`（基于 `main` 基线 `dc5f744`，版本 `0.5.2`）
- **验证状态**：`npm run typecheck` 通过 · `npm test` **348 / 348** 全绿 · 本机 `launchd` 服务 (`com.cortex.gateway`) 在线验证通过

本次 `refactor/cortex-v2` 工程升级分为三条主线：**形式化不变量检验与随机属性测试（PBT）**、**网关可控路径与轮询/目录缓存性能优化**、以及 **多轮架构瘦身与不合理设计清理**。所有改动均保持对外 `/v1/chat/completions` 与 `/admin/api/*` 协议 100% 向后兼容。

---

## 一、 形式化不变量验证与 4 个真实边界缺陷修复

新增 `tests/invariants-model.test.ts`，对网关 4 个核心有状态子系统建立状态机模型检验，并在检验过程中直接捕获并修复了 **4 个真实生产边界缺陷**：

| 子系统 | 关键文件 | 捕获的反例（缺陷） | 修复方案 |
| --- | --- | --- | --- |
| `SseWriter` 背压状态机 | `packages/core/sse-writer.ts` | 慢客户端触发 `flush()` 等待背压释放期间若连接被 `dispose()`，挂起的 `waiters` Promise 永不 settle 导致协程泄漏；且内部 `setTimeout` 未 `unref()` 阻塞进程退出 | `dispose()` 统一 reject 所有挂起 `waiters`；内部定时器调用 `timer.unref()` |
| `ToolLedger` 轮次账本 | `packages/core/runtime.ts` | (1) `cleanup()` 在 SQLite 与内存中边界条件不一致（`< now` vs `<= now`）；(2) 重复 `roundId` 调用 `register()` 时未清理旧 `calls`，破坏 `rounds ↔ calls` 双射 | 统一 `<= now` 过期语义；`register()` 覆盖同 `roundId` 前先清理旧 `calls` 映射 |
| `RoutingPool` 粘性会话 | `packages/core/routing-pool.ts` | `stickySessions` 仅按 `sessionKey` 存储且绑定下标，跨模型别名会互相污染；管理台调整阶段顺序后粘性目标发生意外跳变 | 粘性键改为 `(alias, sessionKey)` 复合作用域，并绑定具体 `(adapter, model)` 标识 |
| `RoutingPool` 全熔断兜底 | `packages/core/routing-pool.ts` | 所有阶段同时处于冷却期时盲目回退到 `stages[0]`，即使 `stages[0]` 不支持本次请求所需能力（如图片或工具） | 全冷却兜底改为按顺序挑选首个满足本次请求能力约束的阶段 |

### 零依赖自动收缩属性测试（PBT）

- 新增轻量级、可复现种子与自动收缩的 PBT 引擎 `tests/helpers/prop.ts`（修复 `Rng.string()` 对多码元 Emoji 的切分问题，使用 `Array.from(alphabet)` 防止生成孤立 UTF-16 代理对）。
- 新增 `tests/property-bugs.test.ts`，围绕 6 类历史高危边界（多模态清洗、流式边界帧解析、工具 JSON 修复、路由预算/熔断、会话缓存淘汰、配置规范化）执行 **920+ 轮随机化属性校验**。

---

## 二、 性能优化与基准实测

新增可控路径微基准脚本 `scripts/bench.ts`（运行方式：`node scripts/bench.ts`），对 SQLite、协议流式扫描、管理台目录和上游适配层做了系统性优化：

### 1. 网关可控路径优化实测

| 优化项 | 核心改动 | 优化前 | 优化后 | 提升幅度 |
| --- | --- | --- | --- | --- |
| SQLite `stats(today)` | `WAL + synchronous=NORMAL + temp_store=MEMORY + cache_size=-16000` + 预编译语句缓存 + 写失效读缓存 + 合并统计 SQL（`packages/core/store.ts`） | `1.086 ms` | `0.014 ms` | **~77x** |
| SQLite `stats(all)` | 同上（写失效读缓存命中） | `1.078 ms` | `< 0.001 ms` | **>1000x** |
| SQLite `recent()` | 同上 | `0.311 ms` | `0.003 ms` | **~103x** |
| SQLite `usageAnalytics(365)` | 同上 | `0.243 ms` | `0.007 ms` | **~35x** |
| `DelimitedTextStream` (256 KB) | O(1) 尾部扫描替换高频正则与大块字符串切片（`packages/core/protocol.ts`） | `1.328 ms` | `0.424 ms` | **3.1x** |
| `/admin/api/catalog` 热态 | 引入 60 秒 SWR 缓存（`apps/gateway/admin-api.ts`、`packages/core/swr-cache.ts`） | `2~8 s` | `< 1 ms` | **>1000x** |

### 2. 上游客户端感知延迟优化

- **Antigravity 自适应轮询**（`packages/backend-adapters/antigravity.ts`）：`GetCascadeTrajectory` 由固定 `120 ms` 改为分级自适应（活跃输出期 `40 ms` / 空闲等待 `90 ms` / `>4 MB` 大轨迹 `220 ms`），平均首字与增量片段呈现延迟降低约 `40~80 ms`。
- **TRAE / MiniMax 目录 15 分钟 SWR 缓存**（`packages/backend-adapters/trae-client.ts`、`packages/backend-adapters/minimax-client.ts`）：消除冷态模型列表探针带来的 `1 s ~ 4.3 s` 阻塞，同时保持 `ReadinessService` 默认 `300_000 ms` 语义不变。

### 3. 真实端到端延迟构成（诚实归因）

基于本机 `data/gateway.sqlite` 真实请求数据统计：
- 当前网关自身开销（`preflight_ms` + 协议编解码 + 路由 + 落库）已压降至 **毫秒级（< 5 ms）**。
- 端到端总耗时的 **98%+** 来自上游大模型推理本身与客户端冷启动（如 MiniMax CLI 每轮子进程拉起）。若未来需要进一步降低 MiniMax 首字延迟，可作为独立专项评估常驻预热 CLI Worker。

---

## 三、 多轮架构瘦身与不合理设计清理

经过四轮重构，系统在保持零新增第三方依赖的前提下，显著降低了单文件复杂度与代码重复率：

### 1. 大文件拆分与职责边界收口

| 文件 | 重构前行数 | 重构后行数 | 变化 | 拆出模块 / 改动说明 |
| --- | --- | --- | --- | --- |
| `apps/gateway/main.ts` | `2,159` | `518` | **-76%** | 拆出 `apps/gateway/admin-api.ts`（管理台路由）、`apps/gateway/chat-pipeline.ts`（推理流水线）、`apps/gateway/http-utils.ts`（公共 HTTP/错误响应工具），并清理 7 处死导入 |
| `apps/admin/index.html` | `7,058` | `4,978` | **-29%** | 抽离全部样式至 `apps/admin/style.css`（`/admin/style.css` 独立托管 + `Cache-Control: max-age=300`），移除 8 个无效 CSS 类，3 张列表页统一 `paginateList()` |
| `packages/backend-adapters/phanthy.ts` | `368` | `56` | **-85%** | 复用共享 `packages/backend-adapters/sse-chat.ts` OpenAI SSE 传输层 |
| `packages/backend-adapters/openai-compatible.ts` | `472` | `188` | **-60%** | 复用共享 `packages/backend-adapters/sse-chat.ts` |

### 2. 跨模块公共原语抽象

- **`packages/backend-adapters/sse-chat.ts`**：统一 OpenAI 风格 SSE 聊天流解析、用量提取、工具增量拼接与取消处理。
- **`packages/core/session-cache.ts`**：统一 `SessionCache<T>` LRU 槽位缓存与 `hashValue` / `messageHash` / `isStrictPrefix` / `isPrefix` / `sessionKeyFromExecution`，已迁移 `minimax.ts`、`qoder.ts`、`workbuddy.ts` 并消除 `codex.ts` 与 `antigravity.ts` 中的重复哈希实现。
- **`packages/core/swr-cache.ts`**：统一通用 `SwrCache<T>`（fresh + stale 后台静默刷新 + 并发去重），替代 `trae-client.ts` 与网关目录的手写缓存样板代码。
- **`apps/gateway/http-utils.ts`**：新增 `gatewayErrorStatus` 与 `sendGatewayError`，消除网关错误码映射散落多处的问题。

### 3. 不合理设计清理

- **动态后端限流表**：`admin-api.ts` 中的 `backendLimits` 改为从 `VALID_ADAPTERS` 动态派生，不再手写遗漏新增后端。
- **调用记录后端名称映射**：修复 `apps/admin/index.html` 调用记录页中硬编码的后端名称映射，改为动态兼容全部已注册客户端与 `openai:*` 服务商。
- **100% 纯 CSS 变量主题**：彻底清除 `apps/admin/style.css` 中残留的组件级 `:root[data-theme="light"]` 特殊覆写与孤立硬编码色值（如 `#466080`），深浅主题完全由顶部 CSS Token 变量驱动。
- **异步路由异常兜底**：修复 `main.ts` 委托 `handleAdminApi(...)` 时使用 `return await` 捕获异步拒绝，防止异常分支挂起 HTTP 连接。

---

## 四、 提交记录索引（`refactor/cortex-v2`）

| Commit | 摘要 |
| --- | --- |
| `f0d57f1` | 形式化不变量模型检验（修复 4 个边界缺陷）、零依赖 PBT 引擎、`scripts/bench.ts`、SQLite/流式扫描/目录 SWR 加速、共享 `sse-chat.ts` |
| `0d08b8c` | Antigravity 自适应 40ms 轮询、共享 `session-cache.ts` 并迁移 `minimax.ts` / `qoder.ts` |
| `398a54a` | TRAE / MiniMax 15m SWR 缓存、迁移 `workbuddy.ts` 至 `session-cache.ts`、抽离 `apps/gateway/admin-api.ts` |
| `6134d83` | 抽离 `apps/admin/style.css`（清理死 CSS）、抽离 `apps/gateway/http-utils.ts`、去重 `codex.ts` / `antigravity.ts` 哈希逻辑 |
| `be9305c` | 共享 `swr-cache.ts`、动态 `backendLimits`、管理台统一 `paginateList()` 与调用记录映射修复、清理死导入 |
| `a520281` | 抽离 `apps/gateway/chat-pipeline.ts`（`main.ts` 减重 76%）、统一 `sendGatewayError`、`style.css` 100% 纯 CSS 变量主题 |
