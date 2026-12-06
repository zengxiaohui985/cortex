# Cortex — Local AI Gateway

一个运行在本机的个人 AI 模型统一代理与路由网关（v0.5.2）。直接复用用户本机已安装并登录的 AI 客户端能力，以及任意 OpenAI 兼容服务商，对外提供标准的 OpenAI `/v1/chat/completions` 接口与零依赖极简管理台。

> **安全与边界原则**：客户端与 CLI 均由用户自行安装、登录和更新；Cortex 仅在本地发现并连接，**不附带或安装第三方 CLI，不复制官方 SDK，也不将凭据、对话正文、图片或工具结果写入代理日志**。后续客户端接入请先阅读 [后端接入准则](docs/backend-integration.md)。

---

## 核心特性

- **多本地客户端 + OpenAI 兼容服务商统一接入**：
  - **本地客户端（7 端）**：`Codex`、`Antigravity`、`PhanthyWork`、`WorkBuddy`、`TRAE`、`Qoder`、`MiniMax Code`（按「手动覆盖 > 环境变量 > 系统自动发现」三级定位）。
  - **OpenAI 兼容直连服务商（`openai:<providerId>`）**：支持 DeepSeek、OpenRouter、硅基流动、Ollama、vLLM 等任意兼容端点；支持多模型目录在线拉取（`/v1/models`）；API Key 仅原子写入本地 `.env`，不落配置文件、不回显给前端。
- **多后端自动切换路由池（`RoutingPool`）**：
  - 每个公开模型别名可配置独立的多阶段路由链（支持同一后端分预算阶段重复编排），支持 5 种预算规则（不限 / 今日积分上限 / 保留最低剩余积分 / 保留最低剩余额度 % / 今日 Token 上限）。
  - 软切换会话粘性（预算到线不打断正在进行的长会话，新会话自动顺延）、未出正文前异常自动硬切与熔断冷却、跨后端 `ToolLedger` 续接。
- **高缓存命中率与增量多模态复用**：
  - `Antigravity`、`Codex`、`WorkBuddy`、`Qoder`、`MiniMax` 均采用按 `sessionId` 绑定的 LRU 会话复用，续聊仅发增量，云端前缀缓存命中率可达 **95%~98%**。
  - 支持文本、图片（PNG/JPEG/WebP）、`.docx` 与常见文本/代码文件确定性内联、以及二进制附件（PDF/音视频）增量去重；拒绝远程 URL 与本地任意路径拉取。
- **工具协议与实时思考流式**：
  - 支持原生工具调用及显式文本工具协议（JSON Schema 校验、调用 ID 绑定、跨重启恢复、重复提交拦截）；禁止上游客户端静默执行原生工具。
  - 支持 `reasoning_content` 实时流式推送与单次无损格式自愈。
- **本机极简管理台（`/admin`）**：
  - 默认极简浅色 / 深色双主题一键切换（纯 CSS 变量驱动，首屏零闪烁）。
  - 涵盖 **概览（会员额度 / 缓存命中 / 用量筛选）**、**用量统计（53 周热力日历与模型洞察）**、**模型管理（路由池可视化编排）**、**渠道管理（本机客户端 / OpenAI 服务商）**、**签到管理（批量签到与状态提醒）**、**调用记录**、**密钥管理（多设备独立密钥）**、**接入说明（OpenCode / 通用客户端一键复制）**。
- **跨平台常驻服务**：
  - 内置 `service:install / status / restart / uninstall`，自动适配 macOS `launchd`、Linux `systemd --user` 与 Windows 计划任务，启动自动按 10 MiB / 7 份轮转 `data/service.log`。

---

## 快速开始

### 环境要求

- **Node.js `>= 22.18`**（推荐 Node 24/26，使用原生 TypeScript strip-types 与 `node:sqlite`，零重型原生编译依赖）
- 至少安装并登录一个本机支持的客户端，或准备一个 OpenAI 兼容服务商 API Key

### 安装与启动

```sh
git clone https://github.com/zengxiaohui985/cortex.git
cd cortex
npm ci --ignore-scripts
npm run setup
npm start
```

`npm run setup` 会初始化本地配置并生成两把独立随机密钥（已有文件不会覆盖，`.env` 仅允许文件所有者读写）。默认监听：

- **模型 API**：`http://127.0.0.1:18870/v1`
- **本机管理台**：`http://127.0.0.1:18870/admin`（仅限本机访问，打开即用；持久密钥不进入页面或请求日志）

查看本地密钥：

```sh
npm run key -- inference
npm run key -- admin
```

### 安装为系统后台常驻服务

```sh
npm run service:install    # 注册并启动后台服务（macOS launchd / Linux systemd / Windows schtasks）
npm run service:status     # 查看运行状态与端口健康检查
npm run service:restart    # 重启后台服务
npm run service:uninstall  # 卸载后台服务
```

---

## 架构概览

| 目录 / 模块 | 职责 |
| --- | --- |
| `apps/gateway/main.ts` | 网关主入口：服务启动、鉴权、路由分发与生命周期管理 |
| `apps/gateway/chat-pipeline.ts` | `/v1/chat/completions` 核心推理流水线（路由、流式/非流式、工具自愈、用量落库） |
| `apps/gateway/admin-api.ts` | `/admin/api/*` 管理台接口（目录、路由、客户端/服务商、签到、用量、密钥） |
| `apps/gateway/http-utils.ts` | 公共 HTTP 读写、错误码映射与安全校验工具 |
| `apps/admin/index.html` + `style.css` | 零构建单页管理台（样式独立外链 + 5 分钟浏览器缓存） |
| `packages/core/routing-pool.ts` | 多后端预算路由池、熔断冷却与 `(alias, sessionKey)` 粘性会话 |
| `packages/core/store.ts` | SQLite（WAL + 预编译语句 + 写失效读缓存 + 按日聚合表） |
| `packages/core/runtime.ts` | `ToolLedger` 工具轮次状态机与跨重启持久化 |
| `packages/core/session-cache.ts` | 跨适配器共享 LRU 会话缓存与消息前缀哈希工具 |
| `packages/core/swr-cache.ts` | 通用 Stale-While-Revalidate 异步刷新缓存 |
| `packages/core/locator.ts` | 跨平台 3 级客户端发现层（覆盖 > 环境变量 > 自动发现） |
| `packages/core/protocol.ts` | 消息/多模态归一化、`DelimitedTextStream` O(1) 流式协议解析 |
| `packages/backend-adapters/*` | 各本机客户端适配器、共享 `sse-chat.ts` OpenAI SSE 传输层与额度查询 |

---

## 验证与性能基准

```sh
npm run typecheck          # TypeScript 严格类型检查
npm test                   # 全量 348 项测试（含形式化不变量模型检验 & 随机属性测试）
node scripts/bench.ts      # 网关可控路径微基准测试（SQLite / 流式解析 / 路由池 / 并发吞吐）
npm run doctor             # 检查各客户端就绪状态（不消耗推理额度）
npm run verify:release     # 发布前综合校验
npm run smoke:features     # 端到端图片与工具冒烟（会消耗对应账号额度）
```

### 测试与工程质量（`refactor/cortex-v2`）

- **348 / 348 测试全绿**，包含：
  - **形式化不变量模型检验**（`tests/invariants-model.test.ts`）：对 `SseWriter` 背压状态机、`ToolLedger` 轮次双射与持久化、`RoutingPool` 粘性会话与熔断兜底进行随机化状态机穷举验证。
  - **零依赖自动收缩属性测试（PBT）**（`tests/helpers/prop.ts`、`tests/property-bugs.test.ts`）：覆盖 6 类历史高危边界缺陷（920+ 轮随机用例）。
- **可控路径基准性能**（`node scripts/bench.ts` 实测）：
  - SQLite `stats(today)`：`1.086 ms → 0.014 ms`（**~77x**）；`stats(all)`：`1.078 ms → <0.001 ms`（**>1000x**）
  - SQLite `recent()`：`0.311 ms → 0.003 ms`（**~103x**）；`usageAnalytics(365)`：`0.243 ms → 0.007 ms`（**~35x**）
  - `DelimitedTextStream` 256 KB 扫描：`1.328 ms → 0.424 ms`（**3.1x**）
  - `/admin/api/catalog` 热态响应：`2~8 s → <1 ms`（**>1000x**）

详见最新工程文档：[Cortex v2 健壮性加固、性能优化与架构瘦身报告（2026-12-06）](docs/cortex-v2-hardening-and-refactor-2026-12-06.md)。

---

## 文档导航

### 核心架构与演进记录

- [Cortex v2 健壮性加固、性能优化与架构瘦身报告（2026-12-06）](docs/cortex-v2-hardening-and-refactor-2026-12-06.md)
- [后端接入准则](docs/backend-integration.md)
- [延迟优化、缓存命中率提升与管理台改版（2026-12-02 ~ 12-06）](docs/latency-cache-and-admin-2026-12-02.md)
- [使用与配置](docs/usage.md)
- [管理台设计规则](design-system/local-ai-gateway/MASTER.md)

### 后端与客户端接入

- [PhanthyWork 接入说明](docs/phanthywork.md)
- [WorkBuddy 接入说明](docs/workbuddy.md)
- [MiniMax Code 后端](docs/minimax-code.md)
- [OpenCode V2 客户端兼容示例](integrations/opencode-v2/README.md)

### 专题与历史技术文档

- [缓存 Token 与缓存占比](docs/cache-usage.md) · [Gemini 缓存用量](docs/gemini-cache-usage.md) · [Token 用量统计](docs/token-usage.md)
- [多密钥管理](docs/key-management.md) · [限制来源与容量策略](docs/resource-limits.md) · [无并发数量限制](docs/unlimited-execution.md)
- [调用前检查与发布验收](docs/preventive-reliability.md) · [推理摘要转发](docs/reasoning.md) · [官方模型规格与窗口](docs/model-context-limits.md)
- [Codex 大帧断开修复](docs/codex-large-frame-fix.md) · [长工具回复修复](docs/long-tool-json-recovery.md) · [稳定性修复（2026-11-30 / 12-01）](docs/stability-2026-11-30.md)
- [OpenCode Context 计数修复](docs/opencode-context.md) · [速度检查](docs/speed.md) · [设计文档（早期蓝图）](docs/design.md)

---

## 历史版本摘要

- **v0.5.2-v2（2026-12-06，`refactor/cortex-v2`）**：形式化不变量检验与 4 个真实边界缺陷修复；零依赖 PBT 属性测试；SQLite/流式扫描/目录 SWR 加速（3x~1000x）；`main.ts` 拆分减重 76%、`index.html` 抽离 `style.css` 减重 29%、消除全部组件级浅色覆写与跨适配器重复传输/缓存代码。
- **v0.5.2（2026-12-03 ~ 12-05）**：统一更名 **Cortex**；新增跨平台常驻服务与 3 级客户端发现、OpenAI 兼容直连服务商、多后端预算路由池、用量统计 53 周热力图、签到管理、极简浅/深双主题、TRAE / Qoder / MiniMax Code 接入及全模态增量前缀缓存复用。
- **v0.4.8 ~ v0.5.1（2026-12-02 ~ 12-03）**：`ReadinessService` SWR、Antigravity / Codex / WorkBuddy 64 槽位 LRU 会话复用（缓存命中率 95%~98%）、PhanthyWork 接入与详细额度面板。
- **v0.1.0 ~ v0.4.6**：基础 OpenAI 兼容网关、Codex/Antigravity/PhanthyWork 接入、客户端工具文本协议、多密钥管理、无并发限制执行器池。
