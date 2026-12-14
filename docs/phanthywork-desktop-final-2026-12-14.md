# PhanthyWork 桌面通信与 Cortex 接入决策报告

2026-12-14 · macOS · PhanthyWork 2.55.0 · Cortex 工作区 feat/privacy-protection，基线 306d883。本文更新[前期调查](phanthywork-client-research-2026-12-14.md)的版本和实测结论。

## 结论

1. 本机实际观察到的官方桌面会话使用 Codeo 的 Desktop Server 模式。它是 serve 的一个启动选项。ACP 是另一种客户端与 Agent 对接的协议。这三者不能当作三条独立的云端模型线路。
2. Cortex 当前适配器负责构造模型请求并向桌面进程提供的本机 HTTP 服务发送。这个动作没有经过桌面 UI 的消息投递流程，也没有调用 Codeo ACP。最终向公网建立连接的进程、云端收到的完整内容和服务商的判定依据仍未证实。
3. 不建议把 Desktop Server 当作 Cortex 默认后端。它有独立的启动前提，尚无证据表明它能让 OpenCode 独占工具执行，也没有封控率或长时间稳定性证据。普通 Serve 的健康检查、ACP 的空会话恢复均通过，但仅证明本机基础能力。
4. 对已被明确告知不能使用非官方软件发请求的账号，建议停止第三方会员桥接。需要继续使用 Phanthy 时直接用官方应用。需要在 Cortex 中调用模型时，选择允许此用法的模型 API。本文没有改变任何运行配置。

## 一、Desktop Server 先行调查

### 进程和职责

| 层次 | 证据 | 可确认范围 |
| --- | --- | --- |
| 桌面 UI | 安装包中 sessionStore-BscbA8un.js、MarkdownRenderer-BXYYNgkX.js | 按会话连接 WebSocket，发送用户消息、附件及运行配置，处理确认、查询投递状态、重连、停止与完成事件 |
| 本地服务 | 进程父子关系和打开文件记录 | PhanthyWork 启动 claude-sidecar，后者持有消息投递库，并有 Bun 子进程 |
| Codeo | 仅核对进程模式和安装来源 | 观察到的是 Bun 全局安装的 Codeo serve，Desktop 模式开启，未见 ACP 启动模式。该安装位置目前版本 0.2.18 |
| 云端 | 没有抓取真实账号通信 | 不能据此判定哪个进程最终建立公网连接，也不能确认中途转发、消息改写、签名或云端判断 |

桌面 UI 和本机服务之间存在 WebSocket。sidecar 启动 Codeo 与该 WebSocket 是不同层面的证据。没有证据表明 UI 直接连接 CLI，也不能把 Desktop 启动模式等同于 UI 到 sidecar 的 WebSocket 协议。安装包 BackendKernelSelector-DKKrgumc.js 列有多个内核，当前进程快照不能推广到所有任务、版本和 Windows。

### 投递数据库和标识

本机只检查了 message-delivery-phanthy-codeo.sqlite 的表结构和打开者。delivery、delivery_meta、delivery_native_prompt 均存在。sessionId 关联会话，clientMessageId 关联消息及回执，UI 还跟踪事件顺序。运行配置含模型、供应方、推理选项。这些是业务层信息。没有读取消息内容，未验证表内所有状态转换，不能断言 CLI 轮询该库。收到投递回执不等于模型已经成功回答。

此前截图中的 gateway_ready、first_chunk、end 也在本机 OpenCode 插件的 gateway 和 diagnostics 模块中出现。缺少日志来源及进程归属时，不能用这些词证明官方 CLI 的网络路径。

### Desktop 启动验证

同一机器存在 Bun 全局版 0.2.18 和 Homebrew 路径版 0.1.14。此前 ACP 调查用的是后者。两版 serve 帮助均声明桌面机器可读协议和父进程退出联动。两版隔离启动 Desktop 模式均退出，退出码 1。0.2.18 复测确认输出包含密码必填错误。该结果只支持本地服务需要启动配置的结论，不能推断会员密码失效、缺少云端签名、账号被封或官方桌面自身启动失败。未尝试复用官方桌面私有认证材料。

## 二、普通 Serve 与 ACP 同版对照

测试用空白临时 HOME、独立 XDG 目录和工作目录，禁用外部插件，仅本机回环，不接入现有账号。未发起推理。CLI 可能有自身启动行为，本次没有抓包，不声称完全离线。

| 0.2.18 测试项 | 结果 | 证据边界 |
| --- | --- | --- |
| 普通 Serve | 回环 GET /global/health 返回 HTTP 200、JSON healthy=true | 仅服务就绪，尚未测试真实模型、工具、并发和取消 |
| ACP initialize | 自报 Phanthy Code 0.2.18，声明图片、嵌入上下文、MCP HTTP/SSE、会话加载、续接、分叉与关闭 | 声明不等于每个模型都支持 |
| session/new 两次 | 两个不同会话 ID | 未测试多租户或并发隔离 |
| configOptions | model 有 0 个选项，mode 有 2 个选项 | 不能从空环境推断已登录账号模型列表 |
| session/set_config_option | 回设 mode 当前值成功 | 不是切换模型成功。旧版 0.1.14 的 model 回设曾返回 -32602，两个实验测试字段不同 |
| session/list | 进程重启前后都找到原会话 | 重启使用相同临时数据目录 |
| session/load、session/resume、session/close | 新进程均返回成功 | 空会话未验证历史内容恢复，关闭不等于删除 |
| session/prompt、流式结果、实际工具执行、云端缓存 | 未测 | 未使用真实账号和额度 |

Serve 表示常驻后台运行的 Agent 服务。CLI 提供 attach 和 run 连接能力。ACP 提供一组会话与事件方法。两者都不天然具有 OpenAI Chat Completions 的原生函数调用语义。禁用外部插件不等于禁止内置文件、终端及网络工具。普通 Serve 空白启动出现未配置密码的警告，测试进程已终止，不应作为无认证局域网服务开放。

## 三、Cortex 当前到底是谁在发送

| 事件 | 负责方 | 代码或证据 |
| --- | --- | --- |
| 组织任务、产生聊天上下文 | OpenCode 等调用方 | 取决于前端，独立插件路径未必经过 Cortex |
| 组装模型请求、开启流式输出和传递工具 | Cortex | packages/backend-adapters/phanthy.ts、sse-chat.ts 第 158–178 行 |
| 向本机服务发 HTTP POST | Cortex 的 PhanthyClient | phanthy-client.ts 第 173–205 行，phanthywork/gateway.mjs 第 363–381 行将逻辑地址改写到本机服务 |
| 向官方目录服务查询账号模型 | Cortex 目录模块 | phanthy-client.ts、phanthywork/catalog.mjs，目录可有缓存 |
| 积分读取 | 独立查询 | 见[账号积分说明](phanthywork-credits.md) |
| 实际向云端发起推理连接 | 未确定 | 不能依靠调用 API 的本机地址判定最终公网发送者 |

当前 runOpenAISseChat 解析增量工具调用和返回的缓存计数。改成完整 Agent 后，代理可能只拿到工具执行事件，无法再把未执行的函数调用交回 Windows 的 OpenCode。若 Mac 执行了工具，即使文字回答正确，也违反现有职责分工。会话 ID 可延续只证明能关联任务，不能替代缓存命中计数。

## 四、封控归因与诊断边界

本次复核本机 Cortex 数据库，phanthy-client 共 81 条，成功 74 条。6 条 context_changed 和 1 条 catalog_effort_unsupported 均发生于 12 月 2 日。最新成功记录为北京时间 12 月 13 日 23:08。另一个 OpenCode 插件日志中 10 月 26 日有两次 403。两批记录没有证明与用户收到的封控通知属于同一事件。Cortex 日志不覆盖绕开 Cortex 的独立插件请求、其他电脑以及服务端事后审核。

现有 phanthy.ts 第 40 行在 HTTP 错误路径取消响应体，难以追溯上游具体业务原因。可改进为有界地提取白名单错误码、服务商请求编号和日期，按目录、额度、聊天、断流、调用方取消分别记录。不保存原始正文、认证信息或设备标识。明确的访问拒绝应停止自动重试。

## 五、产品决策

- 若目标是降低再次违反已收到的使用要求的风险，优先使用官方客户端。普通 Serve、Desktop Server、ACP 均没有降低封控概率的实测依据。
- 若目标是让 OpenCode 在 Windows 独占执行权，优先保留明确允许代理使用且支持原生工具调用的模型 API。Agent 通道单独评估，不自动回退到会员桥接。
- 若未来具备受支持的集成条件，验收门槛包括指定模型真实完成、首段与取消、工具执行位置、无自主读写、账号间隔离、任务重启续接、输入输出和缓存用量、桌面退出行为、Windows 实机。任何一项缺证据都应按未验证展示。
- 本次没有稳定性排名。排名需要同版本、同授权条件、相同负载和长期观测。强行从一次启动或健康检查得到结论会误导选型。

## 资料

[官方客户端下载与 CLI 安装页](https://code.phanthy.com/code/download)确认 Codeo 的发行方式。[官方 CLI 使用指南](https://code.phanthy.com/docs/cli)描述了命令行使用和权限建议，页面示例涉及另一命令 phanthy-code。具体版本的能力以本机帮助及上述测试为依据。公开页面未提供足以证明第三方会员转接获准或封控率下降的证据。

## 六、后续补测 · 已登录 ACP 的真实任务

此节更新前文空白环境的结论。macOS 本机通过官方 Codeo 0.2.18 自身登录状态完成 ACP 实测，没有经过 Cortex、OpenCode 插件或桌面 UI。桌面应用没有被关闭，无法推断退出后是否仍能使用。

- 实测返回 18 个模型选项。Phai-A1 成功执行内置 read 和 edit，输入文件是随机七字符，独立验证输出文件等于原文加 -93。首段正文 3.17 秒，任务耗时 7.23 秒，不含进程启动。设置仅允许测试文件单次授权后，成功轮未出现权限回调，不能据此承诺所有操作都会经过外部审批。
- 第一次测试拒绝文件操作后仍收到了 end_turn，输出文件不存在。任务验收必须核对工具状态与产物。
- 退出并重启测试 CLI 后，session/load 耗时 0.59 秒，保留模型选项，后续对话正确复述随机代号并完成乘法，耗时 2.50 秒。加载时会重放历史工具和消息事件，不能二次执行或重复计费。
- 成功文件轮返回 inputTokens 180、cachedReadTokens 10496、outputTokens 3、thoughtTokens 8、totalTokens 10687。续接轮依次为 2383、8192、11、76、10662。仅为该轮响应携带的数据，不保证覆盖 Agent 内部每次推理或等同账单。
- 另一个会话从 Phai-A1 切换到 glm-5.3-flash，切换后正确复述上轮代号。两模型都产生流式正文和思考事件。GLM 样本未提供 cachedReadTokens，保持未知。首段正文后取消返回 cancelled，随后同一会话成功回答新问题。会话关闭成功。
- 若由 CLI 负责工具，应视为 Agent 级任务。Windows 原生运行、关闭桌面后的调用、并发任务隔离和真实项目权限尚未验证。本轮没有接入 Cortex 或测试会员转发。

## 七、桌面端退出后的 ACP 复测（2026-12-14）

用户退出 PhanthyWork 后，测试前后按进程名检查均未发现 PhanthyWork、claude-sidecar 或 Codeo。使用全新临时工作目录和官方 CLI 自身已有登录态，macOS 上可独立完成以下任务。

- Phai-A1 首段正文 2.69 秒，文件任务 14.98 秒。独立校验随机输入加后缀与实际输出完全一致。CLI 返回 cachedReadTokens 10752。
- 结束 CLI 后启动新进程，session/load 用时 1.11 秒，模型保留。续问 1.97 秒，随机代号和计算结果均正确，cachedReadTokens 8192。
- 新会话从 Phai-A1 切换至 glm-5.3-flash，保留代号。流式取消返回 cancelled，同会话下一轮正确回答 72，耗时 2.52 秒，cachedReadTokens 9920。GLM 前一轮未返回该字段，缺失值仍应保留为未知。
- 本节更新第六节的桌面依赖结论。仅验证当前登录有效期内的 macOS 独立 CLI，未覆盖登录过期续期、Windows、Cortex 端到端或第三方转接授权。
