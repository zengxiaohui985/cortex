# 豆包接口清单与实际校验记录

日期：2026-12-11。关联[接入报告](doubao-feasibility-2026-12-11.md)。

## 已校验到哪一层

上一版报告完成了安装包检查和官网文档核对，没有运行 CLI，接口梳理不够具体。本次补充以下结果：

| 层级 | 结果 | 证据与边界 |
| --- | --- | --- |
| 官方制品来源 | 已核对 | 官网明确指定 npm 包；按 npm `artifacts.json` 下载 macOS ARM64 `2.40.2` 制品，SHA-256 一致；这不是签名公证验证或版本锁定 |
| 原生程序运行 | **已实测** | 临时目录内 `--version` 输出 `doubao 2.40.2`，`--help` 退出码 0 |
| CLI 参数与实现 | **帮助输出 + 代码已确认** | stdin、JSON/stream-json、模型目录、会话续接、ACP 方法均有实现入口 |
| `acp --help` | **默认运行环境已通过** | 默认环境退出 0；此前隔离环境因诊断日志准备失败退出 1，见下方补充 |
| ACP 握手/账号目录/推理 | **实际通过** | 扫码后用真实账号通过，见下方实测结果 |
| Token、缓存、会员余额 | 未确认可取得 | 公开包未定位到可靠计费字段或余额查询契约；上下文占用不等于计费 Token |

执行位置为 `/private/tmp/cortex-doubao-cli-probe/`，未全局安装、未放入 Cortex 的 data/runtimes。执行时拒绝网络、真实用户目录与钥匙串服务访问，只允许在临时目录写入。首次仅隔离 HOME 时创建应用数据目录失败；补充 CoreFoundation HOME 隔离后版本和帮助通过，未放宽真实用户目录权限。

原始校验结果、帮助输出与 SHA-256 见[脱敏证据 JSON](verification/doubao-cli-discovery-2026-12-11.json)。

## 首次登录尝试记录

- 在官方 CLI 默认运行环境下，`acp --help` 已退出 0，帮助显示 ACP v1 标准输入输出接口。此前隔离 HOME 下的失败是诊断环境限制，不能作为业务不支持的证据。
- 官方 `auth status --verify` 实测退出 4：`login_required: 当前未登录，请运行 doubao login 登录`。用户确认桌面客户端已登录，因此本机现有桌面登录并未被这次 CLI 状态查询自动识别为可用登录。
- `login --help`、`auth --help` 已运行通过，公开入口为扫码登录，未列出从桌面导入登录的参数。
- 2026-12-12 再次生成官方登录二维码，CLI 报告二维码过期。用户随后确认手机没有安装豆包，无法完成扫码授权。当前原生帮助和[官方命令参考](https://www.doubao.com/work/docs/zh-cn/articles/376493082444-cli-commands.md)只列出 CLI 自身的扫码流程，未查到适用于该 CLI 的手机号、浏览器或桌面端授权入口。此前两次过期只说明授权未完成，不能据此判断扫码功能异常。
- ACP 业务脚本因上述登录前提未满足被自动审批阻止，未执行、未发送模型请求。后续成功授权与实测见下一节。

## 2026-12-12 真实账号验证结果

手机豆包扫码成功，官方 CLI `auth status --verify` 退出 0。使用本机 macOS ARM64、CLI `2.40.2`，通过临时环境调用官方 `doubao acp serve`。账号与会话标识不在报告中。

| 验证项 | 实测结果 |
| --- | --- |
| 初始化与目录 | ACP v1 握手和新建会话成功，目录返回 18 个选项，含 Auto |
| 指定模型与档位 | DeepSeek V4.1 Flash `5101` 确认使用 `high`，豆包 2.1 Lite `seed-lite-7b` 确认 `medium`，两者均完成真实推理 |
| 正文与思考摘要 | 收到正文增量。在取消测试和文件审批测试中实际收到 `agent_thought_chunk`，短问答未返回摘要 |
| 增量、重载、并行 | 同会话只发送追问可复述前轮随机标识。两个会话并行各自返回正确且不同的标识。关闭并重开 ACP 子进程后，`session/load` 恢复原会话 |
| 取消 | 首段正文到达后发出 `session/cancel`，本轮返回 `stopReason: cancelled`，下一轮同一会话正常完成。两个测试 ACP 子进程均退出 0 |
| CLI 批处理 | `-p - --output-format stream-json` 从 stdin 接收固定测试文本，返回正文增量和 `subtype: success` |
| 图片 | 实测 ACP 返回 `-32602`，提示 `Unsupported prompt content: image` |
| 本机工具审批 | 写入临时文件的审批成功拒绝，目标文件未生成。另一次 OpenCode 工具测试中，给豆包的转发请求未包含随机文件内容，OpenCode 未执行 `read`、未回传工具结果，豆包仍返回正确随机值，而且没有发起审批。仅靠 ACP 客户端拒绝权限不足以保证所有文件读取受控 |
| OpenCode 工具回传复测 | 加上系统级目录隔离后，OpenCode 真实执行 `read`，结果经 Cortex 回传，豆包给出正确答案。该复测只覆盖当前 macOS 夹具目录，不代表生产环境下所有工具均已隔离。 |
| Token、Prompt Cache、积分 | 已完成的 ACP 对话未收到可用的计费或缓存 Token 字段，本轮也未确认积分读数接口，不能从上下文续接推断缓存命中 |

临时验证使用正式 CLI，Cortex 测试实例只绑定随机本机端口。没有部署豆包后端。具体模型目录及可机读结果见[验证证据](verification/doubao-cli-live-2026-12-12.json)。

## 交互终端图片验证（2026-12-12）

本次使用同一份官方 CLI 2.40.2 临时制品，核对了清单中的 25 个文件。账号验证通过，当前目录中 DeepSeek V4.1 Flash 的 ID 为 `5101`，交互终端也回显该名称。测试在空目录的独立伪终端完成，没有激活桌面端、操作系统剪贴板或改动服务。详见[交互终端脱敏记录](verification/doubao-cli-image-2026-12-12.json)。

| 验证环节 | 结果 |
| --- | --- |
| 草稿 | 在 `ask_always` 下，通过终端的 bracketed paste 输入可读 PNG 绝对路径。同一张合成图连续加入两次，分别显示 `[Image #1]`、`[Image #2]`。复测退出码为 0 |
| 消息构造 | 离线运行随包的附件生成和组装函数，用本地模拟对象替代网络与会话依赖。输入 0、1、2 张图时均得到对应数量的附件。文字块类型 10000，附件块类型 10052，附件记录引用 `local_item.abs_path`。此测试止于组装阶段 |
| 真实照片 | 以 macOS 自带的金刚鹦鹉照片转成 512×512 PNG，在独立工作目录保存为 `input.png`。问题没有给出主体、颜色或背景。未使用私人照片 |
| DeepSeek V4.1 Flash（5101） | 交互终端附件、批处理 `-p - --output-format stream-json` 指定工作目录内文件，两种方式均识别出金刚鹦鹉、红色羽毛、浅黄大喙和绿色虚化背景 |
| 豆包 2.1 Lite（seed-lite-7b） | 交互终端附件也识别正确，包括浅黄喙、黑色喙尖和青绿色背景。未测试该模型批处理 |
| 额度 | 用户确认纯免费个人账号，使用 CLI 现有登录。未调用其他模型 API，CLI 未提供可核对的单次额度扣减 |

**隔离对照。** 额外叠加测试脚本的 macOS 沙箱时，两次合成图试验未取得有效内容，真实照片也读取失败。DeepSeek 请求执行复制命令时未批准。批处理诊断中模型报告 `Read` 创建沙箱失败（`SBoxSDK_CreateSandbox returned false, sbox_error=416001`），该错误来自模型回复，未从底层日志独立核实。移除测试脚本额外的隔离层后，保留官方默认沙箱、`ask_always` 和独立目录，以同一照片和问题复测成功。结果与双层沙箱冲突相符，尚不足以认定唯一根因。

**Cortex 边界。** 两个交互终端都显示“读取图片文件”。现有证据证明 CLI 能借助本地文件完成识图，无法证明不使用工具时模型能直接接收图片。ACP 的 `session/prompt` 原生图片块仍返回 `-32602`。批处理样例只传入文件名，未使用图片参数。接入时需验证仅允许读取本轮临时图片、拒绝其他文件与命令、取消清理和会话隔离。保留生产隔离策略，当前没有启用 Cortex 豆包后端。

## 1. Cortex 应调用的首选接口：官方 CLI 的 ACP

**建议主线是 `doubao acp serve` 的标准输入输出 JSON-RPC，不是 Cortex 直接拼豆包私有 HTTP 请求。** 当前确认来自原生帮助及随包 `entry-cli-router/main.js`；实际握手、会话与模型验证见上节。

### 启动与双向方法

```sh
doubao acp serve
```

| 方向 | 方法 | 用途与注意点 |
| --- | --- | --- |
| Cortex → CLI，请求 | `initialize` | 协商 ACP v1；实现要求非空 `clientInfo.name`；返回会话恢复/列表等能力。应使用真实 Cortex 身份 |
| Cortex → CLI，请求 | `session/new` | 创建专用会话；实现返回可用模型及配置。不要先枚举用户全部历史来猜本轮 ID |
| Cortex → CLI，请求 | `session/load` | 恢复 Cortex 已知的对应会话；Cortex 仍需核对 owner、模型及历史前缀 |
| Cortex → CLI，请求 | `session/list` | 查询目录；存在实现，但不作为日常推理的必要步骤 |
| Cortex → CLI，请求 | `session/set_model` | 使用动态目录中的模型 ID，核对切换结果 |
| Cortex → CLI，请求 | `session/set_config_option` | 修改模型/effort 等配置；以当前返回配置项为准 |
| Cortex → CLI，请求 | `session/set_mode` | 切换权限模式；不是禁用全部工具的承诺 |
| Cortex → CLI，请求 | `session/prompt` | 提交本轮提示，通过会话通知收集增量，等待正式完成结果 |
| Cortex → CLI，**通知** | `session/cancel` | 实现触发本轮 abort、MCP 取消及 turn.cancel；必须实测终态和资源清理，不能当普通有响应的请求等待 |
| CLI → Cortex，通知 | `session/update` | 正文、思考摘要、工具及配置等更新；按 `sessionId` 与 update 类型分发，不混入终端文字 |
| CLI → Cortex，请求 | `session/request_permission` | 可选择服务端给出的 `reject_once`。MCP 被拒绝会产生明确失败；仍需确认全部原生工具路径都能被阻止 |

源码还包含 `fs/read_text_file`、`fs/write_text_file`、`terminal/create/output/wait_for_exit/kill/release` 等客户端侧交互。**它们不是应当自动执行的模型工具**：Cortex 方案仍由 OpenCode 执行自己的工具，需要按能力协商拒绝这些请求并验证豆包不会绕过它们在本机直接执行。

推荐调用顺序：启动 → `initialize` → `session/new` 或严格匹配后的 `session/load` → 动态模型/effort 配置 → `session/prompt` → 消费 `session/update` → 确认本轮终态；取消走 `session/cancel` 后确认结束。

### 工具与登录的已知边界

- 默认新会话使用 `ask_always`；`default/plan` 映射到该模式。`auto` 映射到 `ask_risky`，`bypass_permissions` 映射到 `always_allow`。本方案不启用后者。
- 已发现逐次拒绝权限的实现，**尚未发现全局 tools disable / 工具白名单参数**；不能把 `ask_always` 直接写成“纯模型模式”。
- ACP 通过官方 Native `Aha.stdin/Aha.stdout/Aha.workerHost` 接线，不能直接 `node entry-cli-router/main.js` 当作可运行 SDK。
- 鉴权来自官方 Native 的账号状态。未登录时提示运行 `doubao login` 后重连；未验证能否直接复用 `Doubao.app` 的桌面登录。

## 2. 批处理备选：标准输入 + JSON 流

这些参数由实际帮助和随包代码确认。`-p - --output-format stream-json` 已通过真实文本调用，模型目录和会话重载已通过 ACP 验证。以下为使用示例。

```sh
# 只读目录查询（需要 CLI 已登录）
doubao model list --json

# 提示内容写入 stdin，避免出现在进程命令行
# <empty-dir> 为专用空目录，<model-id> 必须来自目录。
doubao -C <empty-dir> --model <model-id> -p - --output-format stream-json

# 向 Cortex 自己创建的会话发增量；仍通过 stdin 提供新提示
doubao -C <empty-dir> --resume <owned-session-id> -p - --output-format stream-json
```

| 项目 | 随包契约 |
| --- | --- |
| 模型目录 JSON | `result.type = model_list`；模型含 `id/name/is_default/efforts/default_effort` |
| 最终任务结果 | `type = result`，包含 `subtype/is_error/session_id/result`；可能附 `message_id/log_id/permission_denials/tool_calls` |
| 流式输出 | NDJSON：初始化、文本增量、assistant、工具相关事件及最终 result；不是 OpenAI SSE，须单独转换 |
| stdin 限制 | `-p -` 要求非空 UTF-8 管道输入；帮助说明最多 1 MiB，最终提示最多 262,144 个 Unicode 码点。该上限属于当前批处理入口，不能推成模型上下文窗口或 ACP 上限 |
| effort | 当前帮助列出 `none/minimal/low/medium/high/xhigh/max`，以所选模型真实支持值为准；网页仅写 Low/Medium/High，二者不同，应以实际能力协商 |

批处理便于最小文本验证；若 ACP 正常，应优先使用其会话和取消契约，不依赖解析人类终端输出。

## 豆包桌面端的图片输入（2026-12-12）

只读分析本机 `Doubao.app` 2.39.16 的内嵌桌面 WebView 资源。以下是随包实现，未抓取已登录会话流量，也未用桌面端发送图片实测。

| 阶段 | 随包代码中的证据 |
| --- | --- |
| 准备上传 | `extensions/ai-views/static/js/81442.js` 的 `GetUploadAuthToken` 请求 `/alice/upload/auth_token`。上传器更新临时上传授权，并按资源类型设置图片上传地址及服务 ID |
| 上传图片 | `extensions/ai-views/static/js/14966.js` 包含 ImageX 的 `ApplyImageUpload` 和 `CommitImageUpload`。桌面上传器监听完成、失败和进度事件 |
| 构造消息 | `81442.js` 将 `compositeContent.text` 和 `compositeContent.images` 转为复合消息。图片进入 `contentObj.image_model.image_list`，以 `key` 引用，缺少 `key` 时该消息未就绪 |
| 提交对话 | 同包登记了聊天流 `POST /chat/completion`，请求类型为 `ImChatQueryUplinkBody`。这是桌面实现中的内部接口，本次没有抓包确认具体模型对应的线上请求或字段变体 |

同一安装包还有浏览器操作工具的 `native-upload.js`，用于把文件交给浏览器页面上传控件。它属于浏览器工具能力，未作为本次豆包聊天图片输入的证据。

**可用于 Cortex 的公开契约**是 [上传文件](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/file/create.md)后，把响应的 `data.uri` 原样作为 `type: "file"` 的 `uri`，与一段非空文本一同交给[提交事件](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session-event/create.md)。图片使用文件块，带实际文件名及扩展名。公开上传接口使用 OAuth，图片单文件上限 20 MB。桌面资源 `key` 与公开 API 的 `data.uri` 属于各自的接口，未经验证不可混用。公开文档证明可提交附件，具体模型的图片识别仍需账号实测。

CLI `2.40.2` 的 `session/prompt` 只处理 `text` 与 `resource_link`。普通链接会变成文本链接，本地文件引用按文本读取，无法借此把图片传给模型。该限制在模型选择之外，已通过 `-32602 Unsupported prompt content: image` 复现。Cortex 当前应保持 ACP 图片能力关闭。有正式豆包 OpenAPI 授权时，可另建图片路由按公开契约验证。

## 3. 官方 OpenAPI 精确清单（独立 OAuth / ISV 路线）

**以下是已逐页核对的官方文档契约，没有进行账号调用。** 当前个人开发者不能直接创建调用应用；需要 ISV 认证企业和正式用户授权。不能拿桌面 Cookie 或 CLI 内部 Token 替代 OAuth。

Agent API 基址：`https://open.doubao.com/open-apis/agent/v1`。鉴权为 `Authorization: Bearer <user_access_token>`。JSON POST 使用 `Content-Type: application/json`。

| 方法与路径 | Scope | 关键参数 → 响应 |
| --- | --- | --- |
| `GET /models` | `doubao:model:read` | 返回 `data.items[]`：模型 ID、展示名、支持的推理档位 |
| `POST /sessions` | `doubao:session:create` | `uuid`、可选 `agent_config/initial_events` → `data.id`；携带初始用户消息时返回 `data.messages[]` |
| `GET /sessions/{session_id}` | `doubao:session:get` | 返回 **`data.session`** 的状态及配置，与创建接口的 `data.id` 层级不同 |
| `POST /sessions/{session_id}/events` | `doubao:session.event:write` | `uuid` 和单元素 `events`；发送 `user.message` 或 `user.interrupt`；返回受理信息 |
| `GET /sessions/{session_id}/events/{message_id}` | `doubao:session.event:read` | **用户消息 ID**；`Accept: text/event-stream`；可选 `Last-Event-ID`，读取该消息对应的单条回复 |
| `POST /files` | `doubao:file:write` | multipart：二进制 `file`、`uuid`、可选 `filename` → `data.uri`；后续消息引用 URI |

首次调用顺序：OAuth → `GET /models` → `POST /sessions`（可携带首条 `user.message`）→ 保存会话 ID 与用户消息 ID → GET 单回复 SSE。续聊调用同会话 events，再读取新用户消息的回复。取消也走 events，事件类型为 `user.interrupt`，不是凭空假定另有 cancel HTTP 路径。

事件体要点：

- `user.message`：提供 `contents`，文本项为 `{type: "text", text: "..."}`；附件引用上传返回的 URI。不能把助手消息 ID 当作输入用户消息。
- `user.interrupt`：不提供 contents；可选 `message_id` 指向**助手回复 ID**，省略则打断当前回复。
- 同会话已有回复生成时，再发用户消息会返回 409。创建会话接口的具体参考也规定重复 uuid 冲突；不要推断重试一定会返回原成功结果。
- 请求 SSE 的路径是**用户消息 ID**；上游 SSE `id` 涉及助手回复 ID，续传应原样保存，不自行拼接。
- `text.start/delta`、`reasoning.start/delta` 是预览；完整帧与预览要去重/覆盖，避免重复正文。`message.completed/failed/cancelled` 是本次回复终态。
- **会话级 `session.*`、`subagent.*` 和会话级 error 流暂未开放**；当前是单回复 SSE，会话状态另查 GET session。
- 具体 API 参考使用 `session:create/get`；高层 quickstart 仍列旧 `session:write/read`，具体参考将旧权限标为 offline。实现前需在控制台核对可申请 scope，不照抄旧示例。

### OAuth 地址

| 方法与完整地址 | 输入与约束 |
| --- | --- |
| `GET https://accounts.doubao.com/open-apis/authen/v1/authorize` | `client_id`、`response_type=code`、`redirect_uri`、业务 scope、随机 state；需要长期刷新时申请 `offline_access` |
| `POST https://accounts.doubao.com/oauth/v3/token` | 授权码交换：`grant_type=authorization_code`、应用身份、code 等；按官方表单契约调用 |
| 同一 token 地址 | 刷新：`grant_type=refresh_token`、应用身份和 refresh_token；新刷新令牌替换旧令牌，有效期读取返回值 |

该鉴权链需要应用资格及正式授权；本轮未创建应用、未授权、未交换或刷新任何令牌。

## 4. 已定位的 CLI 内部调用线索（不作为公开 API 使用）

公开业务 JS 中还发现以下相对路径或内部绑定：

| 线索 | 静态用途 | 本轮状态 |
| --- | --- | --- |
| `/alice/slot/action_bar_v3/brief_list` | 加载账号可用模型目录 | 仅代码发现，未调用，不猜测基址或鉴权 |
| `/chat/completion`、`/chat/async/chunk_stream` | 内部聊天与流传输 | 仅代码线索，不视为稳定对外接口 |
| `cli.bind_acp_tool_approval`、`cli.unbind_acp_tool_approval` | 内部通道的 ACP 工具审批绑定 | 不是 HTTP 路径，交给官方 CLI 自己处理 |

这些说明了 CLI 的接线方向，并不构成直接获取桌面凭据重放请求的方案。Cortex 应连接官方 ACP/CLI，由官方程序处理登录和私有请求。

## 5. 接入前剩余工作

- 验证系统层隔离能覆盖 CLI、内置工具和共享运行时的整个执行链，并持续确保文件和终端工具交由 OpenCode。单次拒绝写入不足以证明读取受控。
- 图片不应在当前 ACP 路径声明支持。计费 Token、缓存和积分保持未知。
- 独立的 OAuth/ISV OpenAPI 仍没有账号级实测。当前 Cortex 常驻实例没有配置豆包后端。

## 官方参考

- [CLI 安装/登录](https://www.doubao.com/work/docs/zh-cn/articles/247733152152-install-cli-agent.md)、[网页命令参考](https://www.doubao.com/work/docs/zh-cn/articles/376493082444-cli-commands.md)；本次实际帮助与随包实现比网页更完整，证据见前述 JSON。
- [应用准入](https://open.doubao.com/document/overview/developer-onboarding.md)、[OAuth 与最短调用流程](https://open.doubao.com/document/overview/getting-started/call-an-openapi.md)
- [模型](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/model/list.md)、[创建会话](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session/create.md)、[会话详情](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session/get.md)
- [提交事件](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session-event/create.md)、[单回复 SSE](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session-event/stream.md)、[事件语义](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session-event/event-overview.md)、[文件上传](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/file/create.md)
