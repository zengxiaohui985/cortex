# 豆包桌面端模型与接口清单

2026-12-12 · macOS · 豆包 2.39.20 · Cortex 0.5.11 / `a33adaa`  
[接入手册](doubao-cortex-integration-2026-12-12.md) · [本次静态核验记录](verification/doubao-desktop-static-2026-12-12.json) · [前次客户端现场记录](doubao-feasibility-2026-12-11.md)

## 决策

优先验证 **DeepSeek V4.1 Flash** 的图文对话，第二个验证 **GLM 5.3 Flash**。两者都出现在此前的桌面菜单记录中，安装包也明确描述了图文能力。DeepSeek V4 Pro 先测文本。**当前没有任何模型完成“桌面端指定模型、看懂图片、确认只用免费额度、由 Cortex 收到回复”全流程。**

只使用用户已登录的豆包桌面端和可确认的免费额度。Cortex 不直接请求下表中的云端路径，不额外调用其他模型服务。客户端自身仍需联网。官方[插件说明](https://open.doubao.com/document)介绍的是豆包调用插件提供的能力，不能据此把插件注册当成外部程序调用聊天模型的入口。

## 后台进程核验

2026-12-12 15:11，macOS，豆包 2.39.20。**本轮未找到可供 Cortex 在后台直接发送模型请求的桌面接口。** 现场只检查了已运行的进程、加载的组件、监听数量、安装包与系统诊断事件计数。没有激活窗口、读取凭据、连接未知端口或提交模型请求。

| 进程 | 运行时观察 | 安装包证据与判断 |
| --- | --- | --- |
| AgentInfraService | 已加载 `libagent_infra.dylib`，TCP 监听数 0 | 内嵌 XPC 服务。库中可见 `LocalRuntimeCommandExecutor` 和 `CuaCommandExecutor`，覆盖本地文件、进程、终端与电脑操作。通用异步调用和取消函数没有提供可验证的模型选择、图文输入或回答流契约 |
| Doubao Browser | 已加载浏览器框架，TCP 监听数 2 | 框架中存在浏览器操作、电脑操作和应用控制模块。系统诊断未能把两处监听与具体组件对应，协议和用途仍未知 |
| Doubao | TCP 监听数 0 | 主进程运行正常，未找到可独立使用的本地推理服务声明 |
| McpService / McpHelperWorker | 各自 TCP 监听数 0，Worker 加载了 `libmcp_helper.dylib` | 发现 `Doubao MCP Client`、`tools/call`。符合[豆包插件文档](https://open.doubao.com/document)描述的工具调用方向，不能推断能向它提交模型推理 |

**证据边界。** 监听数是当时的进程快照，零个 TCP 监听不排除 XPC 或其他通信方式。浏览器包内 `Contents/XPCServices/AgentInfraService.xpc` 的类型为 `XPC!`，标识为 `com.bot.pc.doubao.browser.agentinfra`。按 [Apple 的 XPC 服务说明](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingXPCServices.html)，内嵌服务默认供所属应用使用。未发现官方交给第三方的模型会话入口。不能凭进程名称、通用 invoke 函数或内部 HTTP 路径声明可接入。

**对接条件。** 保持生产路由关闭。后续只在发现有明确调用约定的本机模型入口后复测，检查能否指定模型、收取绑定到该轮的回复、取消、传入图片、隔离原生工具并限制为免费权益。此前 CLI 的文本成功仅作为另一种运行环境的记录。此次未验证 DeepSeek 的桌面推理、图片识别或免费池扣减。

## 1. 模型、图文与额度

下表从安装包中文资源 `39371.js` 选取 17 个条目。**倍率是随包文案快照**，会受活动、账号和时间影响。0.01× 仍是倍率，无法据此确认零消耗。资源存在、菜单可点、账号有免费权益、实际请求成功需要分别验证。这里不把菜单文案当作技术规格。

| 客户端展示名 | 随包倍率 | 图片输入的证据与建议 |
| --- | ---: | --- |
| DeepSeek V4.1 Flash | 0.01×（限时） | 明确提到图文推理，首测 |
| DeepSeek V4 Pro | 0.46× | 描述提到复杂分析与工具，图片待验证 |
| GLM 5.3 Flash | 0.08× | 明确提到解读图片，第二批验证 |
| GLM 5.3 | 0.80× | 描述为文本模型，仅测文本 |
| GLM 5.4 | 0.80× | 编程与调试，图片待验证 |
| 豆包 2.1 Lite / Pro | 0.01×（限时） / 0.65× | 前次桌面菜单可见，Lite 已选中，测试图未发送 |
| Qwen 3.8 Flash / 3.8 Max / 4 Max | 0.05× / 0.74× / 0.47× | 分别提到图文、图表、图片与视频 |
| Kimi K3 / K3.1 Pro / K3.1 Pro 高速 | 1.48× / 0.95× / 1.44× | K3 提到多模态，两个 Pro 版本需单独验证 |
| MiMo V2.6 Flash / Pro | 0.03× / 0.07× | Flash 提到图文与音视频，Pro 待验证 |
| MiniMax M4 / Step 5 | 0.38× / 0.38× | 暂无足够的图片输入证据 |

**三个标识必须分开。** 例如 `db-deepseek-v4-1-flash` 是建议给 OpenCode 的新别名，`DeepSeek V4.1 Flash` 是界面名称，`model_item_key` 是客户端菜单模型键。最后一项尚未从当前账号的桌面会话取证。禁止从名称、倍率、资源键或 CLI 编号猜测。

[历史 CLI 账号实测](verification/doubao-cli-live-2026-12-12.json)中，`5101` 对应 DeepSeek V4.1 Flash，`high` 档完成文本推理。`5577991426` 对应 DeepSeek V4 Pro，仅确认目录。`seed-lite-7b` 对应豆包 2.1 Lite，`medium` 档完成文本推理。CLI 的 ACP 图片请求在参数层被拒绝，不能据此判断桌面模型的视觉能力。这些 ID 只用于对照，不写入桌面映射。

## 2. 客户端内部接口索引

以下 14 条均为 **POST**，来源为安装包静态代码。只核验了路径、方法及表中列出的局部字段。没有以账号重放网络请求，尚未确认实际入口、响应结构、当前界面走哪一条分支或桌面 SDK。表中路径不能填入 OpenCode 的 `baseURL`，也没有证据表明它们监听于本机端口。

| 用途 | 客户端内部路径 | 随包证据和使用边界 |
| --- | --- | --- |
| 模式及模型菜单 | `/alice/slot/mode_model/menu` | `AGWGetModeModelMenu` 封装可见 `client_scene`、`page_scene`、`Base`。菜单可随场景变化 |
| 创建会话 | `/im/conversation/create` | `create_conv_uplink_body`。发送逻辑另有 `need_create_conversation`，不能断言每轮都单独创建 |
| 会话信息 | `/im/conversation/info` | `get_conv_info_uplink_body`，仅关联当前适配器创建的会话 |
| 图片上传准备 | `/alice/upload/auth_token` | `GetUploadAuthToken` 使用 `scene`、`data_type`。临时授权由客户端保管 |
| 发送与生成 | `/chat/completion` | 声明为流式，类型 `ImChatQueryUplinkBody`。没有确认为 OpenAI 格式 |
| 对话动作 | `/chat/completion/action` | 请求同上，返回类型 `ImCompletionActionResponse`。动作枚举未核实 |
| 另一条发送路径 | `/samantha/chat/completion` | 同一安装包有独立封装，关联场景未确认。禁止两条同时发送 |
| 异步分块 | `/chat/async/chunk_stream` | 流式 `ImGetAsyncChunkStreamUplinkBody`。续传与去重语义待测 |
| 载入消息流 | `/im/message/stream_load` | `load_message_stream_uplink_body`，流式。不可据此承诺断线恢复 |
| 消息核对 | `/im/message/batch_get` | `batch_get_messages_uplink_body`。本轮未读取历史 |
| 中止正在生成的消息 | `/im/message/break_stream_msg` | `BREAK_MSG` 和 `break_stream_msg_uplink_body`，最终停止状态待核对 |
| 取消排队项 | `/chat/queue/item/cancel` | `ImCancelQueueItemRequest`。排队取消与中止生成需分开验证 |
| 订阅额度概览 | `/alice/commerce/sale/subscription/quota/summary/` | `AGWGetSubscriptionQuotaSummary`，可见 `product_line`。未获取本账号余额 |
| 额度余额明细 | `/alice/commerce/sale/subscription/quota_balance/detail/` | `AGWGetQuotaBalanceDetail`，同样含 `product_line`。重置时间与免费池字段待测 |

### 如何确认所选模型

- 菜单代码在 `use_menu_conf_v2` 分支解析全局 `model_list.item_list` 和 `mode_list.item_list[]` 下的模型列表，检查 `action_control.disable_click`。当前模式、账号权限和可见性都要匹配。
- `model_item_key` 优先。客户端部分选择逻辑也处理 `menu_type` 或 `item_id`。这些回退字段未经会话回读确认时，不能当稳定调用 ID。只拿到界面名称时，可以在独立试验中按唯一名称选中并回读，不得对外承诺稳定 ID。
- 组装新会话的逻辑可见 `mode_id`、`model_item_key`、`reasoning_effort`、`selection_mode`。它们按条件出现，不能推导存在一个通用 `model` 参数。更换模型后新建会话，避免下一轮沿用旧选择。
- 结束后核对客户端本轮显示的实际模型。资源 `doubao_chat_page_message_quota_free_model_info` 指向免费额度提示，`…_point_model_info` 和 `…_usage_model_info` 分别对应点数和额度用量。只有确认实际显示时才记账。模型自述、Auto 和倍率都不能验证实际归属。

### 图片怎样到达客户端

客户端先处理附件上传，`14966.js` 中可查到 ImageX 的 `ApplyImageUpload` 与 `CommitImageUpload`。`81442.js` 的复合消息将 `compositeContent.text` 和 `compositeContent.images` 转成 `contentObj.text` 与 `contentObj.image_model.image_list`，引用上传后得到的 `key`。这解释了为什么粘贴本机路径不能证明看图成功。Cortex 原型只把测试图片交给桌面附件控件，等待上传完成，全部上传步骤由官方客户端执行。

### 复核位置

本次安装包为 `com.bot.pc.doubao`，资源相对目录为 `Doubao.app/Contents/Helpers/Doubao Browser.app/Contents/Frameworks/Doubao Browser Framework.framework/Versions/Current/Resources/local_webcontents/extensions/ai-views/static/js/`。文件编号随版本变化，仅供复查。

| 资源 | 检索依据 |
| --- | --- |
| `39371.js` | 模型说明、倍率标签、每轮额度文案 |
| `async/async-business-input-mode-select.js`、`async/async-fallback-logics.js` | 菜单请求、场景及可点击条件 |
| `async/93754.js`、`81442.js` | 模型选择、消息构造、流式及取消方法声明 |
| `14966.js`、`42284.js` | 图片上传动作、订阅余额封装 |

旧报告记录的桌面版为 2.39.16。本次重新读取的版本为 2.39.20，未重复执行旧版界面操作。随包 `scripting.sdef` 提供标准及 Chromium 窗口、标签页等命令，未找到发送模型请求并订阅结果的专用命令。`doubaoapp` 注册了 URL Scheme，尚未证明具备会话、附件、回调能力。**仍未找到可直接供 Cortex 使用的桌面推理接口。**

## 3. Cortex 的现有入口

这些路由在 [main.ts](../apps/gateway/main.ts) 和 [admin-api.ts](../apps/gateway/admin-api.ts) 中已存在，当前未注册 `doubao-client`。管理端仅本机访问，模型端使用 Cortex 调用密钥。

| 方法与路径 | 实际作用 |
| --- | --- |
| `GET /healthz` | Cortex 服务存活，不能代表豆包就绪 |
| `GET /admin/api/clients` | 查看客户端发现路径和平台 |
| `GET /admin/api/catalog?refresh=1` | 刷新各后端目录。接入后读取 `["doubao-client"].models` 或 `error` |
| `GET /admin/api/readiness?refresh=1` | 只读预检，禁止用付费或免费推理探测 |
| `GET /admin/api/quotas` | 查看额度报告。`?refresh=1` 可触发刷新，未接入时不会产生豆包余额 |
| `GET /admin/api/config`、`PUT /admin/api/config` | 获取配置或提交完整 `aliases` 与当前 `revision`，优先通过管理页面修改 |
| `GET /v1/models` | 当前启用的 Cortex 别名与能力，不能代替客户端目录 |
| `POST /v1/chat/completions` | OpenCode 首选入口，发 Cortex 别名。图文使用 `image_url` 数据块 |
| `POST /v1/responses`、`POST /v1/messages` | Cortex 现有协议转换入口，接入后仍须分别回归 |

下一步按[桌面端接入手册](doubao-cortex-integration-2026-12-12.md)验证。没有确认免费权益、工具隔离、请求归属和终态前，不开放生产别名。
