# OpenCode 作为 Cortex 后端的接入方案（2026-12-11）

状态：探索与方案，已执行免费模型真实调用，但上游拒绝、尚未取得模型回答；尚未实现适配器、变更模型映射或重启运行服务。本文讨论 OpenCode 作为模型后端；现有 OpenCode 作为 Cortex 调用方的方式继续保留。

## 结论

本地接口具备接入基础；本次免费模型调用遭遇上游额度拒绝，不能据此宣布真实模型链路已验收。推荐由 Cortex 管理专用的 `opencode serve` 子进程，通过 OpenCode 官方本地 HTTP API 与事件流调用真实上游。复用用户已安装的 CLI，不依赖桌面窗口，不把 OpenCode 的服务当作 OpenAI 兼容端点，也不直接套用 Codex 的 app-server 协议。

第一阶段聚焦 OpenCode 自身可访问的上游模型，优先验证其 Zen 渠道；它是渠道聚合客户端，不是一个新的基础模型。只有当前目录确实提供、当前账号有调用资格并通过验证的模型才能启用；不能据名称承诺免费额度或图片能力。

## 已核实的基础

| 项目 | 发现 | 证据边界 |
| --- | --- | --- |
| 用户安装的 CLI | `/opt/homebrew/bin/opencode`，本机显示 `1.18.31` | 本次现场版本，不作为后续允许版本白名单 |
| CLI 能力 | 提供 `serve`、`run --format json`、`--attach`、`--variant` 与 `--pure` | 本机帮助；真实模型往返仍需验证 |
| 服务地址 | `serve` 支持回环地址及动态端口 | 只作为 Cortex 内部连接，不向局域网暴露 |
| 当前配置 | 默认模型和小模型均为 `cortex/...`，Cortex provider 指向 `http://127.0.0.1:18870/v1` | 直接继承会形成循环；方案不输出调用密钥 |
| 现有 SDK | 用户配置目录有 `@opencode-ai/sdk`，其版本与 CLI 不完全一致 | 不直接依赖这个全局包的类型来判断当前服务能力 |
| 会话数据库 | 对应官方源码支持 `OPENCODE_DB=:memory:` | 仅说明 SQLite 可内存化，不代表所有目录零落盘 |
| 会话与用量 | 旧版 SDK 声明提供 session、消息、reasoning、step-finish 及缓存字段 | 需按实际服务契约和具体 provider 再验证 |
| 工程基础 | 已有 owner 隔离、SessionCache、文本工具协议、Token 口径、智能路由、跨平台发现 | 沿用现有公共流程，避免另造调度器 |

首轮仅做无推理接口探测；用户随后明确要求实际调用免费模型，结果见文末真实调用补充。两轮均未读取或搬运 auth.json，未修改用户日常配置。

## 推荐架构

```text
OpenCode / Claude Code / Codex 等调用方
  → Cortex 统一入口、密钥校验、协议转换
  → 路由池 / Scheduler
  → OpenCodeAdapter
  → Cortex 专用 opencode serve（回环地址、随机端口、独立鉴权）
  → 明确指定的真实 providerID + modelID
  → 上游模型
```

一个专用服务可维护多个独立会话；不同任务分别拥有会话，同一会话不同时执行两轮。服务寿命与用户对话寿命分离，避免每条请求重新拉 CLI。若实际协议证明服务无法可靠隔离并发，再使用独立子进程模式；不预设“最多两个请求”的新限制。

不连接或关闭用户当前正在使用的 OpenCode 服务，不共用其正在运行的会话。Cortex 退出时只回收自己创建的子进程。

### 为什么选择本地服务 API

- 常驻运行减少重复初始化，官方 session 和事件流便于复用、取消及读取用量。
- `run --format json` 适合诊断或最小验证；每轮新进程容易增加启动耗时，CLI 输出契约也需要适配。
- ACP 面向编辑器与 Agent 协作，不能仅因“支持 ACP”就认为可以可靠透传任意外部工具结果；首版不以 ACP 作为必要依赖。
- 使用 Node 自带 HTTP/fetch/SSE 解析连接用户运行时，Cortex 不安装、下载或复制官方 CLI/SDK。

## 必须先处理的隔离与循环问题

### 配置隔离

启动专用 HOME/XDG 配置、数据、缓存和状态目录，以及空工作目录，禁用项目配置、全局插件继承、MCP、技能、hooks、共享、快照、自动压缩及后台小模型任务，按当前运行时实际支持的设置验证。`--pure` 的含义不等于完全隔离；仅设置 `OPENCODE_CONFIG` / `OPENCODE_CONFIG_CONTENT` 也不能阻止全局配置先被读取并合并。

配置中的主模型、小模型、agent 默认模型都显式指定真实上游。预检读取最终生效配置，仅抽取白名单字段检查，不把可能含凭据的完整配置写入日志。

### 三层防循环

1. 首版只启用显式允许的上游 provider/model，禁止继承 `cortex` 或其他指向 Cortex 的 provider；后台调用也使用同样规则。
2. 校验实际 endpoint，识别回环、IPv6、本机局域网地址及显式登记的 Cortex 地址，拦截直接指回本实例的配置。域名别名、反向代理和其他 Cortex 实例不能只靠字符串判断。
3. 对 Cortex 自己管理的链路增加内部调用标识与重复进入检测，作为补充防护；普通第三方 provider 不一定保留此标识，不能把它作为唯一保证。含不可审计插件或不明转发链的 provider 默认不启用。

允许外层 OpenCode 调用 Cortex，再由专用 OpenCode 调用 Zen；应禁止的是后端最终重新请求 Cortex。

## 接口和模型管理

先以 `OPENCODE_SERVER_PASSWORD` 为专用子进程配置随机 Basic 鉴权（默认用户名 `opencode`），再通过服务 OpenAPI/健康检查做能力探测，再选择实现的 transport。当前本机对应的 1.x 契约主要包括：

| 操作 | 本机对应的 1.x 接口 / 数据 |
| --- | --- |
| 就绪与契约 | `/global/health`、`/doc`，以实际探测为准 |
| 配置及模型目录 | `/config`、`/provider`；区分目录存在、provider 已连接和真实可调用 |
| 建立会话 | `POST /session` |
| 发起一轮 | `POST /session/{sessionID}/message`（JSON），或 `/session/{sessionID}/prompt_async`（204）配合独立事件流 |
| 读取增量 | `/event`，按 sessionID、messageID、partID 过滤和去重 |
| 取消 / 回收 | `POST /session/{sessionID}/abort`、`DELETE /session/{sessionID}` |

注意创建 session 的 model schema 为 `{id, providerID, variant?}`，而 prompt 的 model schema 为 `{providerID, modelID}`，variant 在 prompt 中另列；不能混用。同步 message 的响应不是 SSE，异步提交后先前建立的事件订阅应按 ID 接收结果，避免首段丢失。

OpenCode 当前官方新文档还存在 `/api/session` 等新接口，不能与上述 1.x 混用。实现按实际契约选择 transport；不认识的契约报兼容性问题，不限制固定发行版本，也不自行升级或降级客户端。

- 适配器 ID 建议 `opencode-client`，管理台显示 `OpenCode`。
- 模型身份保留 `providerID` 与 `modelID` 二元组；展示 `OpenCode · Zen · 模型名称`，避免同名模型串线。
- 思考档位从模型实际 variants/能力生成，不能把任意 Cortex effort 直接发给不支持的模型。
- context/output、图片等从实际目录和实测记录生成；不统一写成 1M，不把目录声明等同于运行时验证。

## 工具与输出

延续工程契约：调用方执行工具，后端 OpenCode 只生成回答。禁用原生文件、终端、网络、子 Agent、MCP 等工具；权限拒绝和工具不可见要一起验证，不依赖提示词约束。

首版复用 Cortex 现有文本工具协议：把工具定义和历史结果编码进模型输入，解析返回的工具请求，经 ToolLedger 返回外层调用方执行，再把结果送回同一后端会话。无需假设 OpenCode API 能原生接收任意 OpenAI tool_result。遇到后端原生 tool/permission 事件立即中止并分类报错，不默默代替外层执行。

正文和公开思考摘要分别转发，仅展示上游提供的摘要。缓存使用 part 身份与增量偏移去重，避免完整快照与增量同时累计；取消时显式调用 abort 并确认会话终态，不能仅断开 SSE；取消或断流后不自动重发不确定请求。

## 会话复用与缓存

会话键沿用 Cortex 已隔离的 owner/session/kind，并绑定 provider、model、variant、协议前缀和历史哈希。只有严格前缀匹配才续接，只发送新增内容；编辑、压缩、换模型、协议变动或取消后放弃不兼容会话。

会话复用有助于保持稳定前缀，但不保证上游命中 Prompt Cache。命中与否只用上游实际计数判断。禁用后端自动压缩，避免前端和后端同时修改上下文；上下文不足时使用当前真实限制返回错误并沿用 Cortex 路由规则。

## Token、缓存和额度

对应本机官方源码的 `Session.getUsage()` 已将输入缓存及输出思考分别拆开：

```text
Cortex.inputTokens = input + cache.read + cache.write
Cortex.outputTokens = output + reasoning
Cortex.cachedInputTokens = cache.read
Cortex.cacheWriteInputTokens = cache.write
Cortex.reasoningOutputTokens = reasoning
Cortex.totalTokens = Cortex.inputTokens + Cortex.outputTokens
```

该公式依据当前语义，不无条件套用未来接口。每轮只结算其唯一完成消息/step，明确如何合并多 step，不能把累计会话用量或重复事件再次相加。若上游未提供字段，即使 OpenCode 默认输出 0 也不能据此断言真实为零；应标为缺失/部分，并在原始计数对照验证后启用完整统计。

没有核实到可统一读取所有 OpenCode provider 账号余额、日额度和重置时间的接口。首版额度页显示「官方未提供」，不要填 0、100% 或“每天固定免费多少次”。调用成本/历史消耗不等于剩余额度。Zen、外部 API 和其他客户端账号的额度分开归属，不重复汇总同一账号的余额。

## 登录与正文不落盘

- 模型调用由官方 OpenCode 处理自身登录和鉴权，Cortex 主服务不解密或复制云端 token。
- 不需要鉴权的模型可先验证；需要登录时优先通过官方流程使用专用后端 profile。若要复用现有 auth 路径，应先核实配置目录与数据目录的耦合、刷新行为及授权边界；不能为复用登录而重新加载包含 Cortex 的全局配置。
- 支持该能力时使用 `OPENCODE_DB=:memory:`、`snapshot:false`、关闭共享与压缩；使用独立临时目录并清理子进程。
- 官方日志实现仍写 `data/log/opencode.log`；`OPENCODE_PRINT_LOGS` 只是增加终端输出，不是关闭文件。日志文件存在本身不等于记录正文，但必须检查日志、blob、snapshot、trace 和临时附件是否写入正文。
- 删除临时数据库不等于没有落盘。验收必须搜索专用 nonce，核实正常、异常、中断路径均未向持久化目录写入提示词/回复/工具结果；必要时使用经验证的内存文件系统。未通过前保持试验状态，不把它宣传成已符合正文不落盘要求。

## 工程接入位置

| 位置 | 计划内容 |
| --- | --- |
| `backend-adapters/opencode-client.ts` | 官方 CLI 生命周期、独立环境、契约探测、模型目录、事件与取消 |
| `backend-adapters/opencode.ts` | complete、文本工具协议、会话复用、正文/摘要与单轮用量 |
| `core/locator.ts` / `core/platform.ts` | 用户覆盖 → 环境变量 → PATH/常见位置，支持 macOS/Windows/Linux；Windows .cmd 使用既有 spawn 适配 |
| `core/config.ts` / `readiness.ts` / `execution-policy.ts` | 注册、只读就绪检查与会话隔离；不推理探测就绪、不新增固定并发上限 |
| `core/usage.ts` / `backend-adapters/quota.ts` | 增加用量来源、正确的缓存/思考口径与缺失额度状态 |
| `apps/gateway/main.ts` / 管理台 | 注册适配器、发现与模型选择、清理、错误提示和路由展示 |
| 测试 / 发布验证 | 外层 OpenCode → Cortex → 后端 OpenCode → 合成上游，覆盖完整工具回传，最后验证真实上游 |

## 执行顺序与验收

1. **最小原型**：仅临时专用服务，完成契约、最终配置、内存数据库、禁工具与日志落盘检查；使用合成上游，验证循环配置被拒绝。
2. **真实模型验证**：选择当前目录中一个可用模型，验证文本流、摘要、两轮复用、单轮 Token/缓存、取消与异常；图片仅对声明并实测通过的模型开放。
3. **纳入 Cortex**：按现有入口注册发现、模型管理与路由池；保留其他渠道和用户前端配置。
4. **稳定性与发布**：并发会话互不串线、同会话不并发占用、历史变化后正确重建、后台请求不回环、断流不自动重发、没有隐式原生工具或压缩、正文不持久化；完成必要发布检查再部署。

方案阶段未创建实现分支、未修改运行服务、未安装 CLI，也未查询账号余额。后续已按用户要求发起真实免费模型请求，见下节。

## 本机无推理探测补充

2026-12-11 启动过完全隔离的临时 OpenCode 服务，禁止非 localhost 出站，不加载用户登录和插件。结果：

- `/global/health`、`/doc`、`/config`、`/provider`、`/path` 均返回 200；不带本进程随机 Basic 鉴权返回 401。
- `/doc` 返回 OpenAPI 3.1、162 个路径；模型身份、异步提交 204、独立 `/event` SSE 和 abort 路径均已对照实际 schema。
- `/config` 保留了专门设置的探测配置，证明 `--pure` 不清空配置；`/provider` 没有加载用户 Cortex provider。
- 设置 `OPENCODE_DB=:memory:` 后无 `opencode.db*`，但临时日志及初始化元数据仍写文件。该实验没有模型正文，所以不能证明推理时正文不落盘。
- 临时进程已退出并由父进程回收。没有实调创建会话、推理、事件订阅或 abort；没有 Windows 实机验证。

脱敏 OpenAPI 证据位于本次机器的 `/private/tmp/opencode-backend-probe-s4p7jwku/openapi.json`，临时目录可能被系统清理；不将机器临时路径作为产品运行依赖。

## 免费模型真实调用补充（2026-12-11）

在独立 HOME/XDG、无用户登录及付费密钥、仅允许 `opencode` provider 的环境中，通过用户安装的官方 CLI 调用。没有直连或伪造 OpenCode 客户端身份，没有启用 Cortex provider。

- 本机目录筛出 7 个价格为 0 的免费模型候选；这是本机 CLI 目录快照，不代表官方当前免费模型的完整列表。
- 仅对当前官方文档也明确免费的 `opencode/nemotron-3.5-lightning-free` 与 `opencode/big-pickle` 各发起一次简短请求。每轮明确指定 provider/model、禁工具、设置固定测试会话标题，相关 title/summary agent 已禁用。
- 两个请求在官方运行日志均记录 `AI_APICallError: Free usage limit reached`，未获得模型答案。同步 message 接口在上游拒绝后仍未及时完成，分别在约 60/65 秒被测试截止；这应记为“上游已拒绝 + 客户端等待异常”，不能只归因为网络超时。
- 另用一次官方 `opencode run --pure --model opencode/big-pickle` 做对照，主模型与 small_model 均显式指定该免费模型，同样记录免费额度拒绝；约 35 秒后回收测试进程。未切换付费模型。
- 官方维护者确认存在 per-IP free limit，登录不会重置它；但本次限制具体归属、额度数额及重置时间未知。不能声称是用户本人用完，也没有证据把它解释为禁止无头服务。
- 没有完成回答，因此文本流、思考摘要、真实 Token/缓存、工具往返仍未验收。缺失用量保持未知，不填 0。
- 临时服务与 CLI 测试进程均已回收，未生成 `opencode.db*`；没有变更 Cortex 服务。

[脱敏实测记录](verification/2026-12-11-opencode-free-model-call.json)包含目录、调用时长、上游拒绝与清理结果。后续适配应同时订阅 session.error/status，以便上游已拒绝时立即结束等待，不能只依赖同步 message 返回；未获官方重置时间时，不连续重试免费模型。

## 截图对照与目录刷新校正（2026-12-11）

用户截图的 OpenCode 分组显示 13 个免费模型；下方 Cortex 分组是现有映射，不属于此次免费模型目标。此前独立服务启动后立即读取目录，只获得 7 个候选及旧 `zen/v1` endpoint，该结果不是当前完整目录。

将用户本机已下载的公开 `models.json` 元数据置入隔离缓存后重新启动官方 CLI（未复制配置、凭据或运行时），实际目录返回 12 个非退役免费模型，endpoint 为 `https://opencode.ai/inference/openai/v1`。当前公开目录将截图中的 `tinsel-alpha-free`、`flint-40b-free` 标为 deprecated；运行目录提供 `flint-v1.1-free`。用户已运行的 TUI 列表与新服务目录可能处于不同刷新时点，不能仅按截图名称或内置快照固定模型列表。

从刷新后的实际目录明确选择 `opencode/deepseek-v4.1-flash-free`，经 `prompt_async` 提交返回 204，约 4.8 秒后官方运行日志记录 `Free usage limit reached`；没有模型答案。该轮 incomplete message 中的零 Token 是初始化值，不记录为已完成请求的真实用量。临时进程已回收，没有变更 Cortex 服务。

接入前的发现流程需要确保读取已刷新的目录并重新建立相应运行实例；免费价格、退役状态和 endpoint 随官方目录变化。截止本次，实际测试过 Nemotron 3.5 Lightning Free、Big Pickle、DeepSeek V4.1 Flash Free，不能据三者的失败断言其余免费模型全部不可用。[脱敏实测记录](verification/2026-12-11-opencode-free-model-call.json)保留初次结果及本次 catalogCorrection。

## 依据

- [当前官方服务 API 文档](https://opencode.ai/docs/server/)与[本机对应的官方生成 SDK](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/sdk/js/src/v2/gen/sdk.gen.ts)：需结合实际服务的 OpenAPI，文档重定向不代表本机运行时已升级。
- [当前官方 CLI 文档](https://opencode.ai/docs/cli/)：serve/run 与官方命令入口。
- [匹配本机的配置加载源码](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/config/config.ts)：全局配置合并和插件加载；tag 仅标识本次研究证据。
- [内存数据库源码](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/core/src/database/database.ts)。
- [官方文件日志实现](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/core/src/observability/logging.ts)。
- [Token 拆分源码](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/session/session.ts)。
- [本工程后端接入准则](backend-integration.md)。
- [官方免费模型说明](https://opencode.ai/docs/console/models/#free-models)：免费供应和限制按模型变化，不推定统一日额度。
- [维护者对 per-IP 免费额度的说明](https://github.com/anomalyco/opencode/pull/62828)。
