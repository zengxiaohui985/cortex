# Local AI Gateway

## 后端接入与当前架构

后续客户端接入请先阅读 [后端接入准则](docs/backend-integration.md)，按当前客户端发现、路由池、额度及系统服务入口实现。 客户端和 CLI 由用户自行安装、登录和更新；Cortex 只发现并连接，不附带或安装第三方 CLI，也不向工程复制官方 SDK。MiniMax CLI 的实现与验证见 [MiniMax Code 后端](docs/minimax-code.md)。旧设计稿与版本记录不代表全部当前行为。


在 Mac 上运行的个人模型代理。直接复用本机 Codex、Antigravity、PhanthyWork 与 WorkBuddy 的登录能力，不依赖 `antigravity-workbuddy-bridge`。

公开模型别名、后端和真实模型 ID 可分别配置，并可同时使用。默认本地配置为：

| 公开别名 | 后端 | 真实模型 ID |
| --- | --- | --- |
| `DeepSeek-V4-Pro` | Antigravity | `gemini-4-neon-high` |
| `deepseek-4.1-flash` | Antigravity | `gemini-4-hydrogen-high` |
| `glm-5.4` | Codex | `gpt-6-astra`（默认 medium） |
| `glm-5.3` | Codex | `gpt-6.1-terra` |
| `glm-5.3-flash` | Codex | `gpt-6.1-sol`（默认 low） |

当前运行版本 **0.5.1**（2026-12-03）。Gemini 客户端缓存计数与输入口径修复见 [Gemini 缓存用量](docs/gemini-cache-usage.md)。缓存用量展示与统计口径见 [缓存 Token 与缓存占比](docs/cache-usage.md)。长请求工具 JSON 格式纠正与诊断见 [长工具回复修复](docs/long-tool-json-recovery.md)。长上下文截断、大轨迹响应、工具格式纠正与上游错误恢复见 [稳定性修复与完整任务验证](docs/stability-2026-11-30.md)。图片、客户端工具和可展示摘要已启用；摘要是否产生由实际模型决定。Windows UI 仍需用户侧验证。

## 启动

需要 macOS、已登录的 Codex，以及正在运行且已登录的 Antigravity。本机验证版本为 Node 26.8.2、Codex CLI 0.165.0-alpha.1.2。

~~~sh
cd /Users/zengxiaohui/person/project/local-ai-gateway
npm ci --ignore-scripts
npm run setup
npm start
~~~

`setup` 创建本地配置和两把独立随机密钥，已有文件不会覆盖；`.env` 仅允许文件所有者读取。默认地址：

- 模型 API：`http://127.0.0.1:18870/v1`
- 本机管理页：`http://127.0.0.1:18870/admin`

需要查看密钥时，在自己的终端运行：

~~~sh
npm run key -- admin
npm run key -- inference
~~~

本机管理页打开即用，无需输入密钥；页面使用自动生成的临时会话，服务重启后刷新页面即可。OpenCode 继续使用 inference 密钥。本机脚本仍可使用独立 admin 密钥，持久密钥不进入页面、示例配置或请求日志。

## 已实现

- 读取 Codex 与 Antigravity 的真实客户端模型目录；自定义多个公开别名、真实模型、Codex 推理强度。
- 文本、多轮历史，PNG/JPEG/WebP 图片输入；拒绝远程图片 URL 和 Mac 本地文件路径。
- 客户端工具的文本兼容协议、JSON Schema 参数校验、调用 ID、结果关联、重复提交检测。
- Codex 与 Antigravity 支持文本、图片和客户端工具；模型会话禁止执行原生工具。带工具定义时，展示摘要暂存至合法回答开始或工具意图校验完成，普通回答可增量输出。
- 本机管理页：模型目录、映射编辑、能力开关、请求记录与统计。
- 独立管理认证、设备调用密钥、有界并发与队列、取消、超时、慢客户端缓冲限制。
- SQLite 仅记录请求元数据；对话、图片、工具结果和凭据不作为代理日志落盘。当前用量未知时明确显示未知。

## 验证

~~~sh
npm run typecheck
npm test
npm run doctor
npm run verify:release
npm run smoke:features
~~~

类型检查与 236 项协议测试通过。`doctor` 不进行推理；`smoke:features` 测 Codex 图片和两个后端的客户端工具，消耗对应账号额度。`check:opencode-reasoning` 只使用隔离合成后端验证已安装 OpenCode 的摘要传输，不调用真实模型。

工具兼容使用显式文本协议，工具由调用方执行。工具轮次的绑定与状态持久化；正常待回传轮次可跨重启恢复，未知中断仍禁止重放。0.3.5 仅对确定结束、未向客户端释放任何输出的指定格式或临时模型故障纠正一次，不重新执行客户端工具。

图片能力指理解输入图片；图片生成、音视频、文件上传和 Responses API 未实现。当前本地配置使用参数兼容模式：接受常见 Token 上限与采样参数，但不假装上游已应用；响应头、响应元数据与请求记录会列明未应用参数。未知字段仍明确报错。

## 文档

- [Codex 大帧断开修复](docs/codex-large-frame-fix.md)
- [调用前检查与发布验收](docs/preventive-reliability.md)
- [长任务超时修复](docs/stability-2026-12-01.md)
- [稳定性修复与完整任务验证](docs/stability-2026-11-30.md)
- [使用与配置](docs/usage.md)
- [OpenCode Context 计数与意外压缩修复](docs/opencode-context.md)
- [官方模型规格与当前客户端窗口](docs/model-context-limits.md)
- [当前实现与实测结果](docs/p0-progress.md)
- [设计文档](docs/design.md)：目标架构，包含尚未实施的后续设计。
- [后端验收计划](docs/backend-validation.md)
- [原桥接源码核查](docs/antigravity-bridge-inspection.md)：历史参考，不是运行依赖。

OpenCode V2 验证前，请阅读 [客户端兼容示例](integrations/opencode-v2/README.md)，了解如何明确关闭本地接口不支持的默认参数。示例尚未安装到你的客户端。

## 历史版本记录

以下内容记录各版本当时的行为；当前状态以顶部表格及模型映射文档为准。

0.1.1 已把 OpenCode 默认参数兼容放到代理端；当前配置直接添加 provider 即可，不再必须安装兼容插件。`parameterPolicy: "strict"` 可恢复严格拒绝模式。


0.1.2 修复了工具定义导致普通回答整体等待的问题，增加首段响应耗时记录。个人配置中的 `deepseek-4.1-flash` 显式使用 `effort: "low"`，避免继承 Codex 桌面端的 ultra；这会减少推理深度，可在管理页改为 medium/high/ultra。`deepseek-4.1-pro` 的 Gemini High 映射保持原样。具体实测及限制见 [速度检查](docs/speed.md)。


0.1.3 已补 Codex 可展示推理摘要，使用独立 reasoning_content 输出并统计首段耗时；没有转发完整内部思考或加密内容。当前 Gemini 文本传输没有独立摘要，图片轨迹已暂停，客户端工具仍可用。OpenCode 1.x 模型字段与验证范围见 [推理摘要转发](docs/reasoning.md)。


0.1.4 移除管理页的手动密钥登录，打开 http://127.0.0.1:18870/admin 自动加载配置与状态。管理页面/API 仍限制本机来源与本机 Host，保留跨站请求检查；模型 API 的密钥要求不变。


0.2.0 将管理台分为概览、模型映射、请求日志、访问密钥和接入说明。模型与默认强度从客户端目录下拉选择；访问密钥页支持显示、复制和确认后重置，原有调用密钥不会在升级时更换。OpenCode options.reasoningEffort 和 variants 已用本机 1.18.31 隔离实测，接入页可生成配置。


管理台支持[多密钥管理](docs/key-management.md)：为不同设备创建独立调用密钥，分别启停、重置和撤销；原默认密钥继续保留。


[Token 用量统计](docs/token-usage.md)记录客户端真实回传值，支持按请求、模型与密钥汇总。

容量保护与官方限制的区别、可调整参数以及 0.4.1 的慢客户端修复见 [限制来源与容量策略](docs/resource-limits.md)。

0.4.1 的排队阻塞、Codex 静默等待及原生重试诊断见 [队列与 Codex 等待修复](docs/queue-and-codex-waits.md)。

0.4.1 的全局池、任务公平调度、后台请求插件和真实进程退出确认见 [执行器池说明](docs/executor-pool.md)。

0.4.1 按用户要求取消代理并发数量上限及后台预留，当前配置 maxConcurrency=null；两个后端每请求独立启动，不需要分类插件。见 [无并发数量限制](docs/unlimited-execution.md)。

## PhanthyWork 接入（0.4.6）

新增 PhanthyWork 客户端后端，直接连接已登录的官方桌面本地模型接口。支持动态目录、原生工具调用、图片、思考字段和实测 Token/缓存用量。详见 [PhanthyWork 接入说明](docs/phanthywork.md)。现有 Codex、Antigravity 路由不变。

## 延迟优化、缓存复用与管理台改版（0.4.8，2026-12-02）

- **低延迟预检与实时思考流式**：`ReadinessService` 改为 stale-while-revalidate 后台异步刷新；新增 `streamToolReasoning` 支持带工具请求时实时输出思考摘要。
- **高缓存命中率会话复用**：稳定化提示词上下文前缀标签；Antigravity 与 Codex 均采用按 `sessionId` 一对一映射的 64 槽位 LRU 会话复用（Codex 升级为单常驻进程按 `threadId` 多路复用），连续对话缓存命中率可达 95%~98%。
- **管理台改版**：精简概览页并支持 `今天 / 昨天 / 7 日 / 30 天` 用量筛选（数据最长保留 30 天）；模型管理改为全宽列表 + 弹窗编辑；模型管理、调用记录、密钥管理三页统一分页；接入页更名为「客户端接入」并支持 OpenCode 与 ZCode/通用 OpenAI 客户端。

详见 [延迟优化、缓存命中率提升与管理台改版](docs/latency-cache-and-admin-2026-12-02.md) 与 [管理台设计规则](design-system/local-ai-gateway/MASTER.md)。

## Cortex 品牌统一、WorkBuddy 缓存复用与额度面板升级（0.5.2，2026-12-03）

- **WorkBuddy 会话复用**：`WorkBuddyAdapter` 升级为单常驻 `WorkBuddyRuntime` + `sessionId → acpSessionId` 64 槽位 LRU 复用，续聊仅发增量，恢复云端前缀缓存命中。
- **PhanthyWork 详细额度与单排 5 卡布局**：读取官方 `/api/credits-usage` 完整明细（钱包进度条、当前套餐余额与到期时间、今日与近 7 日积分消耗）；概览「会员额度」改为单排 5 卡紧凑横向滑动布局。
- **统一更名为 Cortex**：管理台标题、Logo、页脚、OpenCode 默认显示名、启动日志以及 Codex / Antigravity / WorkBuddy 本地握手标识统一更新为 `Cortex`（`0.5.2`）。


## WorkBuddy 接入（0.5.1）

新增 WorkBuddy 官方 sidecar + ACP 后端，直接复用桌面登录初始化，每请求独立运行进程，OpenCode 执行客户端工具。支持流式正文、公开思考及实测 Token/缓存统计。模型目录已修正为桌面当前发布配置，并禁用旧 CLI 产品缓存，避免旧型号回流。GLM-5.3-Flash 已验证图片和工具，GLM-5.4、DeepSeek-V4-Pro 已验证真实文本调用。详见 [WorkBuddy 接入说明](docs/workbuddy.md)。现有三个后端映射保留。
