# 现有 Antigravity 桥接核查

日期：2026-11-27  
对象：`/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/`

该服务使用正在运行的 Antigravity 本地语言服务，复用该服务已有的账号授权能力。桥接没有自行实现 Google OAuth 登录；这与用户希望的“通过已登录客户端访问模型”一致。它不等于复用桌面上正在手工聊天的那条对话。

本次只读核对源码、进程与监听状态，以及 `http://127.0.0.1:11435/v1/models`。模型列表返回 HTTP 200，含 18 个公开条目。没有读取账号令牌、聊天数据库和日志，没有修改或重启原服务，也没有发起模型推理；因此尚未证明账号当前推理权限、模型可用性和 OpenCode 工具闭环。

后续已解决当前客户端的 CSRF 发现问题，本项目的直接 RPC 文本、Neon 图片及客户端工具 HTTP 入口现均已通过，详见 [P0 进展](p0-progress.md)。本记录其余部分描述初次参考源码核查，不应当作最新实现状态。

## 1 调用和授权

~~~text
调用方（现有 WorkBuddy，或未来 Windows OpenCode）
  → Mac 上的桥接 HTTP API
  → Antigravity 正在运行的本地语言服务
  → 由该语言服务处理上游账号与模型访问
~~~

`standalone.cjs` 先发现本地 sidecar，再启动 HTTP 服务。发现逻辑查找 Antigravity 语言服务进程、动态端口及其本地 CSRF token；`rpc.js` 通过本机 HTTPS/HTTP2 调用 `LanguageServerService`，并携带 `x-codeium-csrf-token`。

这里的 CSRF token 是本地 RPC 授权信息，不是 Google 账号 OAuth token。桥接源码不能证明语言服务内部如何存储、刷新云端账号凭据；可以确认的是桥接把请求交给该服务，并未自行实现 Google 账号登录和云端模型调用。

源码依据：

- [启动与发现](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/standalone.cjs:16)
- [本地端口与 CSRF 发现](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/discovery.js:450)
- [本机 HTTP2 连接](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/rpc.js:35)
- [RPC 方法及本地鉴权头](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/rpc.js:110)

## 2 登录和聊天会话分别复用什么

| 对象 | 现有实现 |
| --- | --- |
| 本地语言服务的账号访问能力 | 由正在运行的 Antigravity 语言服务承接 |
| 桌面当前打开的人工聊天 | 不作为请求历史来源 |
| raw 请求上下文 | 每次将调用方传入的 system、user、assistant、tool 历史转换为提示词 |
| Cascade 会话 | 由桥接创建并缓存自己的 Cascade ID；不是桌面当前聊天 |
| 多个 sidecar | 存在选择与轮换逻辑，不能默认等于当前可见窗口的账号 |

raw 调用的核心请求是 `{prompt, model}`，而不是传入桌面聊天 ID。Cascade 的历史处理不同，目前只拼接 user 文本，不能替代完整的 OpenCode 消息和工具历史。

源码依据：[raw 历史转换](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/raw.js:77)、[raw RPC](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/raw.js:289)、[Cascade 上下文](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/cascade.js:72)。

## 3 工具兼容方式

纯文本 raw 路径将工具定义写入提示词，要求模型输出约定格式，例如 `<tool_call>{...}</tool_call>`，再由桥接解析并包装成 OpenAI `tool_calls`。它没有向上游发送原生 tools schema，属于显式文本工具协议。

这条 raw 路径本身不执行返回的 OpenCode 文件或命令工具，工具结果由调用方回传，因此可作为“Windows 执行、Mac 转发”的候选。但当前解析器未完整校验工具名称与参数 schema，真实 OpenCode 闭环仍需验证。

| 条件 | 当前路径与限制 |
| --- | --- |
| smart 模式、有 tools、纯文本 | raw；具有文本协议工具转换 |
| raw 纯文本 | 先等完整上游结果，再包装为响应或 SSE；不是上游实时 Token 流 |
| 强制 Cascade 流式 | 未传入 tools，不能声称保留客户端工具调用 |
| 请求包含媒体 | raw 转入 Cascade，返回 `toolCalls: null`，不能沿用纯文本工具能力 |

其他缺口包括 Responses 工具定义格式未完整适配、Gemini 输入缺少工具结果转换、部分角色和参数可能遗漏。媒体读取还支持 Mac `file://` 路径，因此不能笼统断言整个服务完全没有本地文件读取。

源码依据：[工具提示词](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/raw.js:39)、[工具解析](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/raw.js:127)、[模式选择](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/utils.js:216)、[媒体分流](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/sidecar/raw.js:319)、[本地媒体读取](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/images.js:147)。

## 4 对新网关设计的影响

1. 仅参考该项目的服务发现和 RPC 实现，在新项目自行实现直接客户端适配器；不连接现有桥接 API，不依赖该服务运行。Codex 采用同样的直接客户端接入原则，但具体可用接口需独立核实。
2. 新网关自行提供 Windows 可达的入口、设备鉴权及模型别名；其后直接连接客户端本地服务，不转发原桥接的任何 HTTP 接口。
3. 现有模型列表来自静态 `MODEL_MAP`。本次未见 Neon 名称，只说明该映射没有公开它，不能证明账号有无该权限。
4. 桥接内存在重试、sidecar 轮换和模型降级。正式路由前需禁用或完整观测这些行为，避免公开别名背后的真实模型、账号和尝试数失真。
5. 先以纯文本 Chat Completions 验证 Windows 工具闭环；文本工具模式单独标记。媒体、Cascade、原生 Responses 和 Gemini 兼容分别验收。
6. 客户端退出、登录失效、重启、账号切换及端口变化属于后续生命周期测试，本次没有执行这些操作。

源码依据：[回环监听](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/server.js:55)、[静态模型目录](/Users/zengxiaohui/person/project/antigravity-workbuddy-bridge/extension/src/handlers/models.js:10)。
