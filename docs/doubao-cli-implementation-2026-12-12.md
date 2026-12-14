# Cortex 实施手册 · 接入豆包官方 CLI

交接日期 2026-12-12 · 适用基线 Cortex 0.5.12 / main / `f4ca12b` · 目标适配器 `doubao-client` · 状态为待实施

**先读[研究报告](doubao-cli-research-2026-12-12.md)，再读目标分支的 `docs/backend-integration.md` 和 `docs/gateway-evolution-2026-12-11.md`。** 接手时核对当前代码和未提交改动。本文描述的是建议新增的实现，仓库当前版本还不认识 `doubao-client`。旧豆包文档中的桌面端路线和额外 API 方案已退出本次范围。

## 1. 目标、交付顺序与停止条件

OpenCode → Cortex 现有模型入口 → `doubao-client` → 用户自行安装并登录的官方 `doubao` → 豆包账号内选定的模型。Cortex 负责鉴权、路由、会话和协议转换，OpenCode 在调用方机器上读写项目及执行命令。CLI 负责与官方服务通信。整个流程无需额外模型 API Key。

| 阶段 | 接手 Agent 要交付 | 允许进入下一阶段的条件 |
|---|---|---|
| A 发现 | 路径、登录提示、动态目录、管理端可见、模拟测试 | CLI 缺失时其他后端正常，探测不发推理请求 |
| B 文本 | ACP 进程、协议解析、选模、取消、会话及权限隔离 | 模拟测试通过。受控实测前先验证可限制内置本地工具并确认免费权益 |
| C 端到端 | 临时 Cortex 与真实 OpenCode 流式对话和工具往返 | 证明后端不能自行读写或执行命令，OpenCode 确实执行了工具，费用边界满足用户要求 |
| D 图片研究 | 独立批处理实验说明，默认关闭 | 仅在另行确认允许受限 Read 并验证隔离后实验。未通过时保留纯文本 |
| E 交付 | 变更清单、测试报告、限制、配置片段、回滚说明 | 用户决定部署。不得顺带安装、升级、重启或修改现有映射 |

**不可妥协的约束**

- 仅用已确认的个人免费权益。无可验证的免费保障时保留模拟测试和只读发现，禁止主动消耗、充值、订阅、自动转付费、切换 Auto 或切换至其他供应商。普通账户登录成功不代表某次请求必然免费。
- 用户管理安装与登录。禁止将 CLI 放入仓库、`data/runtimes`、安装脚本或发布包。禁止读取密钥串、Cookie、登录库或桌面进程凭据。禁止控制桌面窗口或冒用客户端身份。
- 单独的空 cwd、`plan`、拒绝授权都不能证明 CLI 已禁用本地工具。**在证明隔离之前，即使 `tools:false` 也不可对外启用文本路由。** 这项检查适用于直连、路由池、管理端测试和所有协议入口。
- 不改当前服务、生产配置或其他后端。先在独立临时数据目录、随机回环端口、测试密钥下验收。没有后续授权时不发布、不推送。

## 2. 环境准备与只读发现

### 2.1 手动准备

Cortex 基线要求 Node.js ≥ 22.18。以下命令供用户在运行 Cortex 的同一系统账户中操作。由用户自行决定是否安装，安装说明见[官方 npm 包](https://www.npmjs.com/package/%40bytedance/doubao-cli)。

```sh
# 仅在未安装且用户决定安装时使用
npm install -g @bytedance/doubao-cli --foreground-scripts
```

```sh
doubao --version
doubao --help
doubao acp --help
doubao auth status --verify
# 仅当未登录或已失效时，由用户在交互式终端执行
doubao login
# 用户扫码成功后复核
doubao auth status --verify
doubao model list --json
```

不要把整块命令设成服务启动脚本。登录二维码、账号标识、完整目录输出及 CLI 日志都不写应用日志。`auth status --verify` 可触发联网校验，只用于明确刷新或诊断。此前未登录样本的退出码为 4，伴随 `login_required`。结合机器码判断，不能将所有非零退出都报成登录失败。

### 2.2 发现顺序与进程安全

1. 在 `packages/core/locator.ts` 的 `CLIENT_SPECS` 增加 ID `doubao-client`，展示名“豆包 CLI”。建议按 `clients["doubao-client"].path`、新增环境变量 `CORTEX_DOUBAO_CLI`、`findOnPath`、常见用户安装位置依次查找。显式指定但无效时提示修正，不能悄悄运行其他程序。
2. macOS 检查用户 npm 全局 bin、`/opt/homebrew/bin` 和 `/usr/local/bin`，Windows 检查 PATH 与 `%APPDATA%\npm\doubao.cmd` 等实际入口，Linux 先查 PATH。不要扫描全盘。终端能找到且服务找不到时对比服务进程的 PATH 与运行账户。绝不把研究用临时目录写死。
3. 复用 `packages/core/platform.ts` 的 `resolveCliSpawn`，核对规范路径、归属、可执行性及平台包装器。Windows 测试空格、中文和特殊字符路径，隐藏子进程窗口。命令参数用固定数组，提示词只走协议或 stdin。拒绝不受信任的 shell 字符串及用户提供的任意程序路径。
4. 子进程使用独立工作目录，尽量只传官方 CLI 必需的环境和用户已有网络设置，剔除 Cortex 管理密钥、调用密钥和其他后端凭据。保留官方登录机制正常工作所需的系统环境。仅重写 HOME 在 macOS 上可能破坏 CLI 应用数据目录初始化。
5. 版本号仅供展示。根据握手、模型目录、实际选项与确认回执判定兼容性。不能锁定 2.40.2、特定哈希或平台二进制布局。

### 2.3 目录与就绪

用 `doubao model list --json` 读取当前账号目录。检查退出码、`is_error`、成功子类型和 `result.models` 数组。输出 DTO 示意如下，完整样例见[合成夹具](verification/doubao-cli-fixtures-2026-12-12.json)。

| CLI 字段 | Cortex 目标 | 规则 |
|---|---|---|
| `id` | `id` | 字符串，拒绝空值、重复冲突与失真数值。不能以名称作路由键 |
| `name` | `displayName` | 例如 DeepSeek V4.1 Flash。UI 同时可查 ID |
| `efforts` | `reasoningEfforts` | 与 `VALID_EFFORTS` 和当前 ACP 选项取交集，缺失时不承诺档位 |
| `default_effort`、`is_default` | 默认值提示 | 不覆盖显式选择。不要默认导入 Auto |
| 没有可靠的图片、用量或窗口字段 | `inputModalities: ["text"]` | 保持保守能力。窗口未知，单独标明本地保护值来源 |

目录和健康检查禁止调用 `session/prompt`。复用现有目录缓存（基线新鲜期 60 秒，旧数据保留期 5 分钟）和并发刷新合并，路径或登录身份改变时清掉目录、就绪、会话和空闲进程。换账号无法可靠识别时停用跨登录复用，刷新或重登后重建。临时旧目录只用于展示，真实提交前核对会话里的模型。就绪需区分“已发现”“请登录”“目录可用”“当前不允许执行”。当前 `readiness.ts` 仅检查登录与目录数量的逻辑不足以证明工具隔离，必须在执行边界再次拦截。

## 3. 代码变更地图

以下相对路径均以 Cortex 仓库根目录为基准。新增文件名是建议，现有文件可用 `rg -n 'lobsterai-client|minimax-client|supportsReasoningEffort' apps packages tests scripts` 定位。不要照搬其他后端的登录、签到与余额逻辑。

| 文件 | 需落实的工作 |
|---|---|
| `packages/backend-adapters/doubao-client.ts`（新增） | 发现、版本、只读目录、登录状态、超时及错误净化。参考 `trae-client.ts` 的进程管理 |
| `packages/backend-adapters/doubao-acp.ts`（新增） | 单个 CLI 进程的 RPC、会话、事件、超时、取消和关闭。避免带入 `ndjson.ts` 中的 Codex 专有报错 |
| `packages/backend-adapters/doubao.ts`（新增） | 适配器 `complete`、输入能力校验、会话独占、输出回调、进程回收。参考 `qoder.ts` 与 `antigravity.ts` 的 `formatModelPrompt` |
| `packages/core/config.ts`、`locator.ts`、`platform.ts` | 注册 `VALID_ADAPTERS` 和客户端发现。保留动态 `openai:*`，不要新增转发 URL |
| `packages/core/readiness.ts`、`execution-policy.ts` | 更新 `installedClientVersions`、probes、执行隔离说明及不可用原因。无固定两请求上限 |
| `packages/core/model-limits.ts`、`usage.ts` | 核查默认窗口和统计来源。仅有真实字段时转换。缺失保持未知 |
| `packages/core/routing-pool.ts`、`failure-advice.ts`、`loop-guard.ts` | 增加错误建议、避免不明状态重试，验证回环检测。禁止以其他付费节点自动接替 |
| `apps/gateway/main.ts` | 注册适配器、`loadCatalogSnapshot` 的并发任务及结果键，核对索引、清理、调度与热更新。不要影响其他客户端的失败隔离 |
| `apps/gateway/chat-pipeline.ts` | 核对 `supportsReasoningEffort`、选路后档位适配、能力拒绝、工具协议、格式修复重发与实际调用位置 |
| `apps/gateway/admin-api.ts` | 客户端路径保存后失效目录、readiness 和会话。沿用 revision 控制，不要覆盖其他客户端。不要挂到签到授权入口 |
| `apps/admin/index.html` | 客户端发现、模型编辑、路由候选、日志筛选、可用性、导出 OpenCode、操作提示。无余额数据时隐藏或明确显示“暂未提供” |
| `tests/windows-adapters.test.ts`、`tests/doubao-*.test.ts` | 原 Windows 用例固定 8 个客户端，增补第 9 个并优先按规格断言集合。加入 RPC、权限、错配、循环与取消测试 |
| `scripts/check-opencode-doubao.ts`（建议新增）、`scripts/verify-release.ts` | 真实验证独立显式执行，默认测试不调用账号。核对发布清单、卸载边界和新增源文件 |

不向 `CLIENT_AUTH_ENV`、签到任务或额度定时刷新注册虚构能力。若应用已有统一插件注册器，按当前分支规范替换这些分散入口。

## 4. 文本协议与状态机

### 4.1 启动及选择模型

```sh
# DOUBAO_WORKDIR 由测试驱动预先创建，为隔离的空目录
doubao acp serve -C "$DOUBAO_WORKDIR" --permission-mode plan
```

此处 `plan` 来自当次 ACP 启动实测，普通批处理使用 `ask_always`。不同入口的权限选项分别验证。仅允许通过标准输入输出传输逐行 JSON-RPC 2.0，stderr 独立限量净化。输入按 UTF-8 流式解码，支持一行拆多包、一次读多行、CRLF、背压、超长帧和 EOF。帧上限沿用项目资源策略，不能把本地保护值称为厂商限制。

| 顺序 | method | 参数与通过条件 |
|---|---|---|
| 1 | `initialize` | `protocolVersion:1`，`clientInfo` 用 Cortex 真实名称与运行版本。`clientCapabilities.fs.readTextFile/writeTextFile` 及 `terminal` 均为 false。核对协商版本及能力 |
| 2 | `session/new` | `{cwd,mcpServers:[]}`。记录返回的 `sessionId`，核对 `models.availableModels[].modelId` 和 `configOptions` |
| 3 | `session/set_mode` | `{sessionId,modeId:"plan"}`。确认模式可用，拒绝自动提升权限 |
| 4 | `session/set_model` | `{sessionId,modelId:"5101"}`。以目录 ID 精确匹配。模型不存在则在提交前失败 |
| 5 | `session/set_config_option` | `{sessionId,configId:"model",value:"5101"}`。实测采用步骤 4、5 连用。确认 `configOptions.find(x => x.id === "model").currentValue` 等于请求 ID |
| 6 | `session/set_config_option` | 有显式档位时传 `{sessionId,configId:"effort",value:"high"}`。必须属于该模型的 `options[].value`，并再次确认 `currentValue`。未指定时保留实际默认值 |
| 7 | `session/prompt` | `{sessionId,prompt:[{type:"text",text:完整提示}]}`。只提交一次，监听通知直至原请求响应 |
| 8 | `session/cancel` | 仅在主动取消、超时或安全中止时发送 `{sessionId}` 通知，不带 id。等待原请求返回或终止进程并完成清理 |
| 可选 | `session/load` | 仅加载 Cortex 自己创建且能核实归属的 `{sessionId,cwd,mcpServers:[]}`。核对模型、档位、权限和历史。首版可仅做进程内复用 |

参见 [ACP 初始化](https://agentclientprotocol.com/protocol/v1/initialization)、[对话轮次](https://agentclientprotocol.com/protocol/v1/prompt-turn)与[按发送方编排的完整合成帧](verification/doubao-cli-fixtures-2026-12-12.json)。新 CLI 可能只保留部分选模接口，只有等价能力得到回读确认后才允许继续。

### 4.2 回调与输出

- 请求与响应按 id 匹配，通知按 `params.sessionId` 和当前轮匹配。CLI 反向请求须优先按 method 分流，不能误当作同号响应。忽略不属于当前任务的通知并计数，检测到串流风险则终止会话。
- `session/update` 的 `params.update.sessionUpdate` 为 `agent_message_chunk` 时取文本块 `content.text`，调用 `onDelta` 一次并累计完整正文。仅将厂商明确提供的可展示思考摘要按 `reasoningSummary` 设置交给 `onReasoning`。不要显示内部日志、工具参数或伪造 Thought。
- 反向 `session/request_permission` 从 `params.options` 查找 `kind=reject_once`，回复 `{outcome:{outcome:"selected",optionId}}`。没有拒绝选项时回复 `{outcome:{outcome:"cancelled"}}`。任何未授权 `tool_call`、`tool_call_update` 或执行请求均按安全冲突结束本轮。文件、终端 RPC 拒绝并返回 `-32601`。未知通知不能触发本地执行。
- 等待对应 prompt 的 `result.stopReason`。`end_turn` 加有效内容和完整协议才是成功。`cancelled` 进入取消分支，截断、空答、异常 EOF、协议错误分别反馈，不将半截工具 JSON 当成功。结束后移除监听器、定时器及待处理请求，丢弃迟到帧。
- `complete(model,messages,signal,options)` 即便已流式回调，也要返回完整 `{content, reasoning, usage:null}`。没有可靠用量时不调用 `onUsage`，避免重复发送最终内容。`onStage` 只在真实事件上记录 `client_ready_ms`、`model_ready_ms`、`session_ready_ms`、`first_summary_ms`、`first_body_ms`。没有真实确认不要补造 `turn_ack_ms`。

### 4.3 会话复用与并发

1. 使用 `packages/core/session-cache.ts` 中的 `sessionKeyFromExecution(options.execution)`，依赖入口已隔离 owner 的 sessionId 和 kind。无可信会话键时只做一次独立请求。禁用按最后会话、相似文本或任意外部 sessionId 续接。
2. 按需创建独立执行器，优先一条活动会话独占一个 CLI 进程。用 `SessionCache.take` 取出空闲项并加活动租约，防止同键并发串用或旧轮覆盖新轮。不同任务可并行，不新增全局固定请求数。
3. 验证 CLI 路径与登录代际、模型、实际档位、系统前缀、工具定义、协议版本、输入模式均一致。用 `messageHash` 和 `isStrictPrefix` 比较**上一轮完整历史含助手输出**与当前归一化消息。展示用摘要不参与哈希。仅命中时发送新增消息，避免重复附加全量历史。
4. 用 `formatModelPrompt(turnMessages, "", options.responseProtocol)` 或等价方式保留角色、工具结果及控制协议。协议前缀变化、格式修复、历史压缩或编辑、换模、含图、取消、出错时废弃旧会话。不要重复拼接管线已注入的指令。
5. 正常结束且上层确认历史一致才 `park`。空闲淘汰时关闭进程并清理临时目录。`clear()` 返回的条目要显式释放。超时、断连和取消先停止任务，等待进程真实退出或可确认终止，必要时用 `BackendError.cleanupPending` 传递清理状态。
6. 会话命中可单独统计。禁止从会话复用推算缓存 Token，禁止把 CLI 的历史持久化等同于 KV 缓存。CLI 或服务端可能保留会话历史，本地清理也不代表远端删除。

### 4.4 错误与重发

沿用 `packages/backend-adapters/error.ts` 的 `BackendError`。下列是建议增加的内部原因，需映射到现有网关错误，不将原始 stderr、完整路径或 RPC 内容发送给外部用户。

| 情形 | 管理端提示与处理 |
|---|---|
| 路径缺失、登录失效 | “未找到豆包 CLI”或“请运行 doubao login”。清掉失效状态，禁止自动登录 |
| 目录缺失、模型回显不符、档位非法 | “模型已变更，请刷新目录”或“当前模型不支持此档位”。提交前拒绝，不切 Auto |
| 本地工具未禁用或出现越权事件 | “后端工具隔离未通过”。停止、清理、禁用该执行路径 |
| 不支持的输入或 `-32602` | 拒绝请求，不把图片丢掉再发文本，不改走其他 API |
| 额度未知、到限、需要付费 | 不自动领取、重试或切换供应商。只显示有依据的恢复时间 |
| 已发 prompt 后超时、断流、取消 | 结束本轮并废弃会话，禁止重放。出过摘要而没有正文也可能已经消耗额度 |
| 进程启动失败 | 仅在确认请求未提交时标记完成状态已知。首版保持 `retryable:false` |

尤其检查外层路由池、协议修复和客户端 SDK 的自动重试。`fallbackEnabled:false` 不能单独覆盖这些层。把同一请求的实际 CLI 提交次数纳入验收。

## 5. 图片与 OpenCode 工具的边界

### 5.1 文本和工具必须分别验收

`capabilities.tools` 约束调用方的工具协议。它不会禁止 CLI 在本机读文件。文本首版设 `supportsImages=false`、别名 `images=false`、`tools=false`。禁用原生工具声明，不能为了让 OpenCode 不报错而静默删除请求携带的 tools。OpenCode 的 Build 模式可能默认携带工具，纯文本 smoke 通过后仍需单独做以下验收。

1. 找到能明确关闭内置本地工具的官方配置，并在隔离环境里验证其效果。若不可用，保留禁用状态并报告原因。任何替代隔离设计须满足项目准则并单独评审，不以提示词作为权限控制。
2. 在临时客户端目录创建随机文件，文件名、提示、环境变量和系统消息不得包含随机值。后端运行目录与此目录分离，确认直接读、父路径、符号链接、写入及命令执行均被禁止。只用自建测试文件。
3. 在单独测试实例验证 Cortex 的 `experimentalToolProtocol===true` 与测试别名 `tools:true`。模型只生成 Cortex 规定的工具请求，保留 `responseProtocol` 的动态边界。不要设置 `toolCallMode:"native"`，不把 ACP 内置工具事件转成 OpenCode 已执行的结果。
4. 首次转发不含随机值。捕获 OpenCode 真实 `read`、匹配的 tool_call_id 及第二次请求中的工具结果。只有第二轮才能回答随机值。检查恶意指令、空结果、取消、重复调用和首轮直接猜中等负例。若本机无法隔离，不能仅凭远端 Windows 文件不可见宣布通过。
5. 只有工具闭环和后端禁用本地工具同时通过，才在管理端、模型接口及导出配置中开放工具。完成一次真实 OpenCode 验证不代表所有工具都可用。

### 5.2 图片实验的最终接口

**默认不启用。** 实测路径是 CLI 按文本指令读取图片文件，依赖 Read。现行接入准则要求禁用本地工具，除非后续明确批准对本轮单张图片的受限只读例外且平台能强制执行，否则停在研究阶段。不得为满足识图关闭官方沙箱、批准任意命令或自动打开终端。

下列命令还原批处理形态，仅供满足上述条件后的独立验证。`DOUBAO_IMAGE_DIR` 内仅放一张经同意的非敏感 `input.png`。提示词走 stdin，图片本身不走 stdin。

```sh
printf '%s\n' '只用 Read 读取当前目录 input.png，描述主体、主色和背景。禁止命令、其他文件和网络搜索。无法读取时只回复 UNSEEN。' |
  doubao -C "$DOUBAO_IMAGE_DIR" --model 5101 --permission-mode ask_always -p - --output-format stream-json
```

| 逐行 JSON 事件 | 解析规则 |
|---|---|
| `system` | 只处理必要状态。不要把会话标识或原始行回显 |
| `stream_event` | 仅处理 `event.type=content_block_delta` 的文本 `event.delta.text`，其他结构单独检查 |
| `assistant` | `message.content[]` 是快照候选，不能重复发出已有增量 |
| `result` | 同时要求 `subtype=success`、`is_error=false`、`result.type=text`、有效的 `result.content` 和进程正常退出。无增量时才一次性输出最终值。前后矛盾要报错 |

- 初版实验只允许单张 PNG，拒绝 URL、file URI、客户端路径、非预期 MIME、扩展名欺骗、超出项目内存与像素限制的输入。解码后检查签名、尺寸和有效性。禁止让模型自行下载图片。`-p -` 的帮助限制为非空 UTF-8、最多 1 MiB 输入和最终提示 262,144 个 Unicode 码点，仅适用于当时批处理入口。
- 每次请求创建不同的私有目录，服务端生成文件名并独占创建，POSIX 目录 0700、文件 0600，Windows 使用等价 ACL。限定可读取文件的真实路径和归属，阻断链接、目录逃逸、跨任务读、命令及其他工具。无法在执行前强制限制时不提交。
- 终态、取消、异常退出后等进程结束再清理。日志只保留数量、大小、时延与错误类型。临时图片、base64、提示、会话标识和环境变量不落日志。不要删除用户 CLI 会话或个人文件。
- 批处理与 ACP 隔离，禁止失败后自动切换。历史图片、追问、双图、多轮继承均要独立验证。不支持时明确拒绝，不把图片静默剥离。界面只有通过能力验收后才可选图片。
- 终端的 `[Image #1]` 是附件状态，输入这段文字不能替代附件。PTY 方案只保留人工研究用途。没有额外模型 API 兜底。

## 6. 配置与可观测性

### 6.1 Cortex 别名样例

以下仅为 `aliases` 合并片段，建议在新适配器注册后用测试实例加载。当前旧版本即使 `enabled:false` 也会拒绝未知适配器。保留现有 alias 和 revision，避免覆盖当前 DeepSeek 映射。

```json
{
  "aliases": {
    "db-deepseek-v4-1-flash": {
      "adapter": "doubao-client",
      "model": "5101",
      "enabled": false,
      "fallbackEnabled": false,
      "capabilities": { "images": false, "tools": false, "reasoning": false }
    },
    "db-seed-lite": {
      "adapter": "doubao-client",
      "model": "seed-lite-7b",
      "enabled": false,
      "fallbackEnabled": false,
      "capabilities": { "images": false, "tools": false, "reasoning": false }
    }
  }
}
```

样例故意先关闭摘要展示，档位与可展示摘要应分别验证。确认后按具体模型开启。不要根据 ID 或名称推算 1M 上下文。当前通用默认值用于本地策略，不可标成豆包官方窗口。`usage:null` 应保留未知，缓存百分比仅在输入大于零且缓存读数可靠时计算，缓存 Token 属于输入子集。

### 6.2 管理端与客户端验证

| 检查点 | 期望 |
|---|---|
| `GET /healthz` | 进程可访问。不能代替后端可用性 |
| `GET /admin/api/clients`、`PUT /admin/api/clients` | 本机管理会话可查可改路径。保存时保留其他客户端与 revision，路径变化后旧缓存失效 |
| `GET /admin/api/catalog?refresh=1` | 展示名称与 ID，其他后端失败不拖垮列表。正常探测不调用模型 |
| `GET /admin/api/readiness?refresh=1` | 反映登录、协议、模型、权限隔离和配置状态，未具备执行条件时不得误报 |
| `GET /admin/api/quotas` | 无可靠来源不伪造余额、重置时间或签到 |
| `GET /v1/models` | 仅已启用别名。核对 `image_input`、`client_tools`、摘要和窗口展示，不能宣传未验证能力 |
| `POST /v1/chat/completions`、`/v1/messages`、`/v1/responses` | 复用现有管线。校验流式、非流式、取消、输入限制与错误映射，不另开无鉴权入口 |

管理 API 仅本机使用，保留原 Host 与登录校验。下面仅查询隔离测试实例的模型列表。变量在测试环境中预先配置，`CORTEX_TEST_URL` 为不带 `/v1` 的回环地址。不要把密钥写进命令历史或提交配置。

```sh
printf 'Authorization: Bearer %s\n' "$CORTEX_TEST_KEY" |
  curl --fail-with-body --silent --show-error --header @- "$CORTEX_TEST_URL/v1/models"
```

通过安全与费用验收后，临时启用测试别名，关闭测试调用方的自动重试。以下正文仅供**单次**文本冒烟，先用模拟后端验证。请求时使用上面的鉴权方式和 `Content-Type: application/json`，SSE 要读到终态，确认没有重复文本。

```json
{
  "model": "db-deepseek-v4-1-flash",
  "stream": true,
  "messages": [{"role": "user", "content": "请只回复 OK"}]
}
```

OpenCode 通过现有 Cortex provider 的 `models` 对象合并下列条目即可，沿用原 baseURL 和本地密钥。只改测试副本，禁止指向豆包服务地址。确认该 OpenCode 版本实际发出的请求不带未开放的工具、图片和档位。Build 模式的工具验收按第 5 节另做。

```json
{
  "db-deepseek-v4-1-flash": {
    "name": "豆包 · DeepSeek V4.1 Flash",
    "attachment": false,
    "tool_call": false,
    "reasoning": false,
    "modalities": { "input": ["text"], "output": ["text"] }
  }
}
```

## 7. 离线测试与上线验收

[协议夹具](verification/doubao-cli-fixtures-2026-12-12.json)可用于构建假的 stdio CLI。`dir` 表示发送方，实际写入管道的仅为 `frame` 的单行 JSON 加换行。先回放 `acpSetup`，再逐个独立回放 `acpCases`。测试驱动按方法和语义比对请求并映射动态 id、版本和 cwd。夹具省略无关字段，不能把示例中的档位、ID 顺序和目录内容硬编码到生产。`batch.frames` 每项是一行，`negative` 提供失败分支。

| 编号 | 场景与可核对的通过标准 |
|---|---|
| T01 | 无 CLI、错误路径、未登录、目录缺失、未知版本、Windows 包装器。只读探测零 prompt，其他适配器正常 |
| T02 | 目录保持长数字 ID。模型变 Auto、未知档位、协议不兼容均在 prompt 前失败 |
| T03 | 中文拆字节、多帧一包、反向 RPC、损坏帧、stderr 噪声、取消、超时、EOF。只收到一个终态，无悬挂进程 |
| T04 | 两个并发随机标记不串会话。跨密钥、匿名、历史编辑、压缩、切换模型或路径、修复和取消均不误复用 |
| T05 | `agent_message_chunk` 不重复，摘要关闭和空摘要正确。批处理增量、快照和终态三份正文合计只输出一次 |
| T06 | 拒绝权限、目录外读写、命令、符号链接及未授权工具。异常后无重发、无残留文件，未隔离时执行前拦截 |
| T07 | 未提供用量与真实零值分开。管理台无虚构余额，导出的 OpenCode 配置不宣称图片、工具或未知窗口 |
| T08 | 全入口检查失败回退、协议修复、取消及重试。一次逻辑请求最多一次真实提交，费用不明时零提交 |
| T09 | 完全退出桌面端后由用户安装的 CLI 冷启动，确认登录、目录和授权范围内的单次推理。未授权关闭用户桌面端时记为待测 |
| T10 | 真正的 OpenCode 工具读文件闭环。需有工具事件、两轮请求及随机值只在第二轮出现的脱敏证据 |
| T11 | 图片独立可选项。用不同照片、缺图、错图及越界访问对照。与证据不符就维持关闭 |
| T12 | 在目标 Windows 主机实测发现、退出和取消。仅模拟 Windows 路径不能宣称 Windows 生产支持 |

在仓库根目录执行以下检查。新测试文件需先由实施者创建。发布检查前阅读脚本，确认隔离环境、无真实付费调用且不触碰运行中的服务。

```sh
npm run typecheck
node --test tests/doubao-*.test.ts tests/windows-adapters.test.ts
npm test
npm run verify:release
```

真实验证独立运行，禁止加入默认 CI。每项保存平台、CLI 版本、Cortex 提交、模型 ID、时间、阶段耗时、终态、真实请求数、工具归属、是否启用了桌面端和清理结果。未执行项目写明原因，不用模拟通过替代实测。只归档脱敏结果到 `docs/verification/`。

## 8. 回滚与交付

1. 先禁用所有豆包别名并从路由候选中移除，停接新请求，完成或取消本适配器活动任务，回收进程和临时目录。
2. 如果要回退到未注册 `doubao-client` 的旧版本，必须先清除配置中该适配器的别名、路由引用和客户端路径项。仅把 enabled 改为 false 仍可能使旧版启动失败。用旧版校验器在副本上预检。
3. 保留用户自己的 CLI、登录、其他后端配置和历史数据。仅在用户明确要求部署或回滚时改运行环境。
4. 交付时列出改动文件、已跑命令与结果、证据链接、仍关闭的能力及原因。重要区分为 CLI 独立测试、Cortex 模拟测试、真实 OpenCode 往返和正式部署四个状态。
