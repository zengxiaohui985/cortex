# PhanthyWork 客户端与 Cortex 接入调查

2026-12-14 · macOS · 仅观察本地代码、脱敏日志统计与临时空会话。没有修改正式配置、读取账号凭据、调用真实模型或抓取私人会话。

## 决策

希望由官方程序真正组织并发送模型请求时，优先验证 Codeo ACP。希望保留 OpenCode 独占工具执行、完整传递自定义工具及原生 tool_calls 时，必须先验证能力等价。ACP 是 Agent 通信协议，不保证逐字段兼容模型 API，也不代表供应商授权第三方桥接。暂不替换现有通道。

## 已核实的三条路径

1. PhanthyWork 2.55.0。安装包 Resources/_up_/dist/assets/sessionStore-BscbA8un.js 包含按会话连接 WebSocket、预热、消息确认、投递状态查询、重连、停止生成和完成事件。BackendKernelSelector-DKKrgumc.js 列出 phanthy-code 与 phanthy-codeo 等内核。上述是前端静态证据，无法确定特定会话用了哪个内核，也不能证明桌面后端到云端的实际协议。未在前端脚本找到 session/prompt 字面量。
2. Cortex。packages/backend-adapters/phanthy.ts 的 complete 调用 runOpenAISseChat，phanthy-client.ts 的 chat 构造请求并经 phanthywork/gateway.mjs 转发到桌面本机 /v1/chat/completions。工具由外层调用方执行。模型目录是另一条请求，由 catalog.mjs 直接向 code.phanthy.com/api/phanthy_code/models 获取，可以使用缓存。积分又是独立读取路径。不能根据其中一条成功推定另两条正常。provenance.json 记录桥接组件源于插件 1.3.8。当前适配器没有启动 CLI 的 ACP 会话。
3. Phanthy Codeo 0.1.14。官方发行入口见 [下载页](https://code.phanthy.com/download) 与 [CLI 说明](https://code.phanthy.com/cli)。本机 phanthy-codeo acp --help 明示支持 ACP。另一个 phanthy-code 0.3.30 的帮助列出 -p、stream-json、--resume、--tools 和 --strict-mcp-config，未见 ACP 子命令。二者需分开评估。

## ACP 验证记录

使用空白 HOME 和 XDG 目录、独立临时 cwd，启动 phanthy-codeo acp --pure --cwd <临时目录>。通过标准输入输出发送逐行 JSON-RPC，initialize 使用协议版本 1，真实测试客户端名 cortex-compat-check，clientCapabilities 为空。没有发送 session/prompt。

| 方法 | 结果 |
| --- | --- |
| initialize | Phanthy Codeo 0.1.14，声明图片、内嵌上下文、MCP HTTP/SSE、加载及分叉等能力 |
| session/new | 传绝对 cwd 与空 mcpServers，返回 sessionId 和 configOptions。model 选项 0 个，mode 选项 2 个 |
| session/set_config_option | 用返回的当前模型值回设 model，返回 -32602，未验证切换成功 |
| session/list、session/load、session/resume、session/close | 使用本次临时空会话成功响应。未验证真实对话跨进程恢复 |
| session/prompt、session/update、session/cancel、session/request_permission | 本机 CLI 程序包含这些方法名，本轮未执行真实对话 |

## 报错归因

本机 Cortex requests 表 phanthy-client 共 81 条，74 成功，6 条 context_changed，1 条 catalog_effort_unsupported。失败均发生在 12 月 2 日。旧 OpenCode 插件日志中 10 月 26 日两次 HTTP 403，没有证据指向某一种拒绝原因。以上不包含其他机器和已清理的记录。

phanthy.ts 在 HTTP 错误时直接取消响应体，记录状态和分类，不保留供应商具体业务原因。建议仅提取有界、白名单化的错误码、请求 ID、阶段和重试提示。不要保存原始请求、错误正文、认证信息或用户对话。区分目录、积分、聊天、流中错误和调用方中断。明确被拒绝时停止重试，不伪造来源。

## 下一步验收门槛

- 用 CLI 自身已授权账号查询 model 选项，按实际返回值选模。禁止把空目录当作不支持，或猜测映射。
- 临时无项目目录，空 MCP，拒绝工具权限。验证 CLI 内置工具确实不能自行执行。--pure 只表示不加载外部插件。不能保证隔离时停止接入。
- 以无敏感信息的合成提示验证首段、完整结束、取消、历史续接和工具请求。工具只返回随机合成结果，验证 OpenCode 唯一执行。区分 ACP 工具事件与外部可调度的函数调用。
- 分别测试桌面开启、退出时的授权与调用。记录官方返回的 usage、缓存读取值和耗时，未返回则标记未知。会话复用不等于缓存命中。
- 同一调用者和任务串行续接，不同调用者、任务或模型隔离。若 ACP 无法传递原生工具或用量，先作为独立 Agent 通道，不作无损替换。按官方支持范围使用。
