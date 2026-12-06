# 官方能力与代理本机容量保护

版本 0.3.9，核查日期 2026-12-01。

## 设置依据

1. [Codex app-server 官方协议](https://learn.chatgpt.com/docs/app-server)：当前连接使用 stdio JSONL。每一行是独立 JSON-RPC 消息，不能按一次管道读取的总长度估算单事件大小。继续读取 item/started 等事件以检查不允许的原生工具活动。
2. [Codex 官方配置](https://learn.chatgpt.com/docs/config-file/config-reference)：model_context_window 是 Token 窗口，model_auto_compact_token_limit 是压缩阈值，tool_output_token_limit 是历史中单次工具输出的预算。它们不是本地 HTTP 请求、图片字节或 JSONL 单帧的容量设置。
3. 已安装 Codex 0.165.0-alpha.1.2 生成的 TurnStartParams Schema 未声明输入数组 maxItems 或字符串 maxLength。没有声明不代表上游无限制，也不证明所有大输入都会被模型接受。
4. [Antigravity 官方 CLI 更新记录 v1.4.10](https://antigravity.google/docs/changelog?tab=cli)提到图片每边最多 2000 像素以及在更小时将 PNG 转 JPEG。该说明适用于 CLI，不能认定本项目调用的桌面语言服务 RPC 一定使用同样策略。本项目继续保留原始图片数据和 detail，不擅自压缩或修改 OCR 输入。
5. 所查官方文档没有提供本项目所用 Antigravity 本地 RPC 响应容量，也没有为 Codex stdio 提供统一的 64MiB 上限。这些均归类为代理内存保护，不标为官方默认值或账号权益。
6. 公开 OpenAI/Gemini HTTP API 的容量属于另一条调用路径，不能直接照搬为桌面客户端 RPC 的保证。

## 本次行为调整

- 删除代理自行规定的 512 条历史消息和 32 个图片引用上限。
- 删除单图 4MiB、图片总计 9MiB 的独立限制。整个请求仍受有界读取保护；Base64、历史工具结果、工具定义均占用总请求体额度。图片格式、MIME、Base64 和路由能力校验继续生效。
- Codex 回答不再单独卡在 4MiB，摘要不再单独卡在 512KiB / 256 段。分别使用明确的本机回答与摘要保护值（默认各 64MiB），不表示模型一定会输出到这个大小。
- Antigravity 所有允许的 RPC 响应使用同一上游容量保护（默认 64MiB），不再对非轨迹方法额外限制 4MiB。
- 慢消费者：收到 Writable.write(false) 后等待 drain；每次写入最多 64KiB 并保持 SSE 字节顺序。积压没有达到保护值时，不再因为超过旧 1MiB 阈值直接断开。
- 队列仍有有限字节预算；消费者持续停滞 120 秒、主动断开或队列超限会结束请求，不自动重放不确定的模型/工具轮次。成功结束前等待所有写回调完成，正文、工具、usage、DONE 保持顺序；失败没有 DONE。
- 本地请求大小错误仍为 HTTP 400，不返回会被 OpenCode 当作上下文不足的 413；上游本地保护在首段前为 422，已开始流式输出则尽可能给出明确 SSE 错误。

## 本机保护配置

这些值都是代理的资源策略。可以在项目 .env 中配置，重启后生效。未配置时使用以下默认值；只接受 1–256 的整数，单位 MiB（1048576 字节），不提供无限制值。

| 环境变量 | 默认 | 作用范围 |
| --- | ---: | --- |
| GATEWAY_REQUEST_LIMIT_MIB | 16 | 进入代理的完整 JSON 请求体 |
| GATEWAY_UPSTREAM_LIMIT_MIB | 64 | Codex 单条 JSONL 事件 / Antigravity 单次 RPC 响应 |
| GATEWAY_OUTPUT_LIMIT_MIB | 64 | 单轮回答累计正文，包含桥接协议文本 |
| GATEWAY_SUMMARY_LIMIT_MIB | 64 | 单轮可展示摘要及摘要标识的存储预算 |
| GATEWAY_STREAM_QUEUE_LIMIT_MIB | 64 | 尚未发送完成的 SSE 数据（应用队列及 Node 缓冲） |

管理 API /admin/api/config 的 resourcePolicy 明确返回 source=proxy_resource_protection、vendorLimitVerified=false 和实际字节值，不包含凭据。模型 Token 窗口仍来自独立的 modelLimits。

不建议仅把数值调大：一条大 JSON 在字节、字符串和对象之间转换后可能占用数倍内存；并发请求还会叠加。请求体和上游事件的大小并非一比一。模型/账号/客户端的实际拒绝仍会返回，代理不会声称能突破上游容量。

## 保留的桥接约束

仍保留最多 64 个客户端工具定义、每轮最多 16 个工具意图、函数标识格式、工具结果绑定、队列与并发保护。这些属于本项目工具桥接和资源约束，不宣称是 Codex/Antigravity 的官方数量上限。修改它们需要独立的多工具授权和续传验证，不能借容量调整放宽原生文件、Shell、MCP 或网络工具的隔离。

## 验证范围

使用自有合成数据和临时端口验证超过旧消息/图片计数的请求、5MiB 单图和超过 9MiB 图片集合的协议校验、超过 512KiB / 256 段的可展示摘要，以及真实 Writable 和暂停接收 HTTP 客户端的大响应。不是对所有上游图片规格或模型容量的承诺。

完整发布检查继续覆盖真正的 Codex 解析器、中文与 9 张图片的大帧、十二次工具读取、断开与超时后不重放、Token 用量，以及 100 秒慢轮次。

部署后真实验证：0.3.9 运行服务使用真实 GPT-6.1 Terra low，接收 600 条生成消息与 40 张不同的 32×32 自有 PNG，40 张图片全部转发；一次 HTTP 请求、一次模型调用成功，输入用量 25977 Token，收到完整正文与 DONE，耗时 15109ms。此结果仅证明该次客户端/模型输入成功，不是所有模型或账号的容量保证。详见 verification/2026-12-01-resource-limits.json。
