# 豆包作为 Cortex 后端的可行性与接入报告

日期：2026-12-11（Asia/Shanghai）。Cortex 基线：`main` / `4597970`，`0.5.10`。

## 结论（2026-12-12 真实账号复测）

官方豆包 CLI 的 ACP 路线已通过真实文本流、思考摘要、指定模型与推理档位、并行会话、重连恢复和取消测试。当前版本拒绝图片输入，实测没有计费 Token 或缓存字段，也没有确认可查询的会员余额。

工具隔离仍是正式接入的前置条件。OpenCode 测试中，豆包在客户端未执行 `read`、未回传结果且没有审批请求的情况下拿到了临时测试文件里的随机值。加上系统级目录隔离后，OpenCode 真实执行 `read`，结果经 Cortex 回传，豆包给出正确答案。该复测只覆盖当前 macOS 夹具目录，不代表生产环境下所有工具均已隔离。 在生产执行链的隔离得到验证前，保持现有服务配置。

[实测结果、调用契约和证据](doubao-interface-contract-2026-12-11.md)记录了本轮的通过项和限制。其余各节保留 2026-12-11 的发现阶段资料，能力结论以上述实测为准。

## 1. 本机检查结果

| 项目 | 观察结果 | 能证明什么 |
| --- | --- | --- |
| 桌面程序 | `/Applications/Doubao.app`，`com.bot.pc.doubao`，版本 `2.39.16` | 本机已安装官方产品；不能证明 CLI 已安装或账号有 CLI 调用资格 |
| 运行架构 | macOS ARM64；当前 Node `v26.8.2` | 符合官方 CLI 公布的 macOS ARM64 / Node ≥18 环境要求 |
| CLI 发现 | 当前 PATH 中未发现 `doubao` 或 `doubao-cli` | 本机 PATH 未安装；本轮另在 /tmp 解压官方制品做帮助校验，没有全局安装 |
| 可见界面 | 「豆包工作」，地址 `chrome://doubao-chat/chat` | 当前实际是具备任务/工具能力的豆包工作界面 |
| 模型菜单 | 可见豆包 2.1 Lite/Pro、DeepSeek V4.1 Flash、DeepSeek V4 Pro、GLM 5.4/5.3/5.3 Flash、Qwen、Kimi、MiniMax、MiMo 等展示名 | 用户界面有模型选择；展示名不是已验证的 CLI/API 模型 ID，不能直接硬编码 |
| 进程 | 主程序、Doubao Browser、AgentInfraService、McpService、McpHelperWorker 及沙箱 Node 进程 | 存在官方 Agent 和工具运行基础设施 |
| 监听地址 | 已确认的 Browser/Node 进程存在多个回环 TCP 监听 | 只证明存在本机监听，未连接或验证端口协议；不构成 `/v1` 模型 API 证据，不应固定这些动态端口 |

`/Applications/豆包浏览器.app` 在本机是普通文件形式的入口，不能当作独立 `.app` 目录递归读取；本轮识别以真实的 `Doubao.app` 包及其内嵌浏览器为准。

### 安装包内的 MCP / GCU 到底是什么

- `Contents/Helpers/libmcp_helper.dylib` 含 `Doubao MCP Client`、`tools/list`、`tools/call` 及启动 MCP 服务进程的字符串。结合 McpService/McpHelperWorker，证据指向豆包作为 MCP 客户端连接工具服务。
- 内嵌 `@aha-kit/aha-gcu-worker` 的 README 说明，由宿主启动 `dist/runtime/bootstrap/script-process.js` 并通过 stdio 配置，不能单独启动 Node 代替宿主接线；该包标记为 private，尚未作为正式 SDK 发布。
- 该 Worker 的 `gcu.d.ts` 主要暴露 `listApps/getApp/getBrowser/getTab/createBrowserTab` 等电脑、浏览器操作；不是聊天推理 SDK。
- 本次对选定公开二进制/资源的静态检索未定位到可确认的 ACP 或本地 OpenAI 兼容模型端点。这不等于证明所有隐藏、远程下发或未覆盖接口都不存在。

因此，本轮不建议围绕这些内部工具模块编写 `doubao-client`。

## 2. 四条路线的比较

| 路线 | 现有证据 | 登录与运行要求 | Cortex 适配判断 |
| --- | --- | --- | --- |
| **官方豆包 CLI（首选验证）** | 官网有安装及命令文档，可执行单次任务、选模型、续接会话 | 官方支持扫码登录、登录状态校验；明确无需启动桌面端。是否直接复用桌面登录未验证 | ACP、stdin、结构化输出已有帮助/代码证据；工具隔离、业务流、取消和用量仍待账号实测 |
| 已安装桌面端的内部服务 | 观察到内部 MCP/GCU 与回环监听 | 桌面运行时及内部协议可能是依赖，尚无可确认模型契约 | 不作为当前主线；不能把工具服务误接成模型服务 |
| **豆包 Agent OpenAPI** | 官方提供模型目录、会话、消息、SSE、思考摘要、文件上传和打断接口 | 正式 OAuth 用户授权；当前创建调用应用需 ISV 企业认证 | 正式长期方案；对个人本地用途有准入门槛，且仍需解决调用方工具循环 |
| **火山方舟模型 API** | 独立官方模型 API，Cortex 已有通用兼容渠道 | 单独开通方舟并配置 API Key，按其权益/计费 | 可作为独立渠道评估；不复用消费端豆包登录或会员积分 |

UI 自动化可辅助观察或做有限文本原型，但不作为首选模型后端：焦点、布局、弹窗、停止生成、并发和稳定事件解析都有额外成本，也无法据界面可靠取得 Token/缓存统计。

## 3. 官方 CLI：已确认的调用契约

以下结合官网资料与本次官方原生包 `2.40.2` 的实际帮助输出、随包代码；版本和帮助已运行，其余业务仍未登录实测。

| 能力 | 官方文档中的入口 | 说明 |
| --- | --- | --- |
| 程序身份与帮助 | `doubao --version`、`doubao --help` | 已在临时隔离环境实际运行成功；生产接入仍不锁版本 |
| 登录 | `doubao login`；`doubao auth status --verify` | CLI 自身验证登录，必要时用户扫码。不能承诺装了桌面端就自动可用 |
| 单次任务 | `doubao -p "<prompt>"` | 支持 `--output-format json/stream-json`（NDJSON），帮助及代码已确认，不是 OpenAI SSE |
| 工作目录 | `-C <directory>` | Cortex 应使用专用空目录，避免读取用户项目指令或执行文件操作 |
| 续接 | `--resume <session-id> -p "<prompt>"` | 最终 JSON 包含 session_id；真实续接与隔离行为仍需账号实测 |
| 历史目录 | `--list` | 文档会列出会话 ID、标题；正式适配不应枚举无关用户历史来猜测本次会话 |
| 模型 | `--model <ID或唯一名称>`；目录用 `model list --json` | 帮助/代码确认目录含 ID、名称和可用档位；实际账号目录未查询 |
| 推理强度 | `--effort <档位>` | 帮助列出 none、minimal、low、medium、high、xhigh、max；网页仅列三档，实际使用动态模型支持值 |
| 权限策略 | `ask_always`、`ask_risky`、`always_allow` | **询问权限不等于禁用工具**；文档还包含扩大权限的选项，本方案不使用这些选项来解决阻塞 |
| 远程任务服务 | `--service-start` | 用于同账号其他设备派任务；不代表暴露 OpenAI 模型 API。单机一个后台服务也不代表最多一个模型请求 |

### 补充校验后仍存在的缺口

- **已确认入口**：`doubao acp serve` / `--acp` 提供 ACP v1 JSON-RPC；`-p -` 读取 stdin，批处理支持 JSON/stream-json。原报告将这些全部列为未知，已在本轮纠正。
- **工具隔离未确认**：有 `session/request_permission` / `reject_once` 实现，没有找到全局禁用全部工具的参数。询问或逐次拒绝不等于已经实现纯模型模式。
- **业务闭环未验证**：还需实际确认初始化、目录、模型选择、正文/摘要流、会话续接、并发隔离和云端取消。
- **计费与额度未知**：上下文占用及库中的 usage schema 不能代替单轮 Token/缓存/余额；未找到稳定查询契约时继续标未知。
- **图片和调用方工具**：需验证输入载体及 OpenCode 工具结果回传；桌面能处理附件不等于 ACP/CLI 已通过该能力测试。

### 登录与安装边界

官方安装命令如下，本轮没有执行：

```sh
npm install -g '@bytedance/doubao-cli' --registry=https://registry.npmjs.org/
```

Cortex 仍只负责发现用户安装的软件，不内置、复制、自动安装或降级 CLI。官方公布的制品平台是 Windows x64、macOS ARM64、Linux x64；这不是 Cortex 豆包适配器已经跨平台实测通过的声明。登录时由用户完成官方扫码，不读取桌面 Cookie、钥匙串或私有 Token 来绕过 CLI 登录。

## 4. 正式 OpenAPI 路线的边界

官方[开发者资格][open-onboarding]目前明确：创建商店应用并调用豆包 OpenAPI 需要企业完成 ISV 认证，个人开发者暂不可直接创建；接口参考中的 custom/isv 权限枚举不能代替当前控制台准入条件。

[调用指南][open-call]说明，通过 OAuth 换取 `user_access_token` 后，可以用户身份创建会话；会话与消息会同步出现在用户豆包工作列表中。这是正式授权流程，不是拿本机桌面登录材料直接请求。

- [模型接口][open-models]返回实际模型 ID、展示名和支持的思考档位，应动态使用。
- [事件接口][open-events]提供文本、公开思考摘要、状态和产物事件，支持 `user.interrupt`；同一会话在生成期间再次提交消息会冲突，不能并行挤占同一会话。
- 有持久会话和 SSE 事件，不等于模型能够调用 Cortex 提供的任意 function tools；这一工具循环仍须单独核对。
- 会员点数、模型 Token、缓存 Token 是不同指标；未验证账户权益与查询接口之前，不展示推算余额或声称支持签到。

## 5. 满足前置条件后的 Cortex 实现方案

候选架构（尚未实现）：

```text
OpenCode / 其他调用方
  → Cortex 统一流水线、路由与工具账本
  → DoubaoAdapter（正文 / 公开摘要 / 用量 / 错误转换）
  → 隔离的官方 CLI 子进程或经确认的正式协议
  → 豆包云端会话

工具执行仍由调用方承担；豆包原生本地工具必须可关闭。
```

| 接入范围 | 应修改的位置与要求 |
| --- | --- |
| 程序发现 | `core/locator.ts` 注册候选 `doubao-client`；沿用覆盖 → 环境变量 → 用户安装路径。目录/进程差异走 `platform.ts`、`os-process.ts` |
| 传输与适配 | 候选 `backend-adapters/doubao-client.ts` 管理官方协议、登录状态、目录与生命周期；`doubao.ts` 实现 `complete(model, messages, signal, options)`，转发 `onDelta/onReasoning/onUsage` |
| 会话缓存 | 复用 `core/session-cache.ts`；以 owner 隔离会话 ID、模型、协议前缀和历史哈希匹配。活动会话不同时借给两个请求，取消/改历史后丢弃不兼容记录 |
| 用量 | 增加真实来源类型，按单轮数据转换。缓存是输入子集；未提供缓存数据保持未知，避免误计 cache miss 影响选路 |
| 会员额度 | 复用 `core/quota.ts` 的缓存和刷新机制，仅返回官方提供的白名单字段。尚无查询契约时显示未提供，不估算百分比或重置时间 |
| 注册与展示 | 补 `config.ts`、`readiness.ts`、`execution-policy.ts`、`main.ts`、管理台与发布验证；只读就绪检查不发推理 |
| 故障与资源 | 沿用现有分级冷却和正文前切换；清理不确定不自动重发，不因单后台服务约束私加固定并发上限 |

这些是候选文件与设计，不是当前已存在的豆包实现。全体后端遵守的正式约束见[后端接入准则](backend-integration.md)。

## 6. 下一步验证与验收标准

1. **进入账号验证**：版本/帮助、ACP/JSON流/stdin入口已经确认；用户正式安装并完成 CLI 登录后，优先验证 ACP 握手、工具拒绝和安全会话/中断，不接入生产路由。
2. **最小隔离实测**：在专用空目录发一条固定测试消息；记录首字、摘要、结束事件及错误。再做同会话两轮、换模型/改历史、两会话交错、取消其中一个等验证。没有统计字段就明确标未知。
3. **OpenCode 工具闭环**：后端原生工具关闭；OpenCode 读取测试目录中的随机标识，回传工具结果，验证最终答案。测试断流、正文前切换及正文后不重放。
4. **最后才接入管理台**：模型目录与真实参数匹配，用量入库，余额查询单独验证，保存脱敏证据并运行工程检查。宣称独立 CLI 路线前，需在桌面端关闭时完成模型调用与可支持的额度查询。

**本轮交付的是可行性报告，不是已调通声明。下一轮以官方 CLI 的 ACP 账号实测为起点，避免继续深挖桌面内部工具进程。**

## 官方资料

[cli-install]: https://www.doubao.com/work/docs/zh-cn/articles/247733152152-install-cli-agent.md
[cli-commands]: https://www.doubao.com/work/docs/zh-cn/articles/376493082444-cli-commands.md
[cli-terminal]: https://www.doubao.com/work/docs/zh-cn/articles/870164132353-cli-terminal.md
[open-onboarding]: https://open.doubao.com/document/overview/developer-onboarding.md
[open-call]: https://open.doubao.com/document/overview/getting-started/call-an-openapi.md
[open-models]: https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/model/list.md
[open-events]: https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session-event/event-overview.md

- [豆包 CLI 官方入口](https://www.doubao.com/work/docs/zh-cn/doubao-cli)
- [CLI 安装与登录][cli-install]、[命令参考][cli-commands]、[终端说明][cli-terminal]
- [OpenAPI 开发者资格][open-onboarding]、[调用流程][open-call]、[模型目录][open-models]、[事件契约][open-events]
- [团队/企业订阅额度规则](https://www.doubao.com/work/docs/zh-cn/articles/071094041699-quota-rules.md)（仅作额度口径资料，不代表本机个人账户具有对应套餐）
