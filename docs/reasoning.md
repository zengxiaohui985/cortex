# 推理摘要转发

版本 0.2.3，2026-11-28。

## 当前可用范围

| 路由 | 真实后端 | 摘要 | 图片 | 客户端工具 |
|---|---|---|---|---|
| deepseek-4.1-pro | Antigravity gemini-4-neon-high | 展示摘要 | 开启 | OpenCode 执行 |
| deepseek-4.1-flash | Antigravity gemini-4-hydrogen-low | 展示摘要 | 开启 | OpenCode 执行 |
| glm-5.4 | Antigravity claude-opus-5-5-medium | 展示摘要 | 开启 | OpenCode 执行 |
| glm-5.3 | Codex gpt-6-astra / medium | 展示摘要 | 开启 | OpenCode 执行 |
| glm-5.3-flash | Codex gpt-6.1-sol / low | 展示摘要 | 开启 | OpenCode 执行 |

以上是当前能力开关；是否返回摘要由上游决定。新增模型的逐功能验证范围见 model-mappings.md。

这不是完整内部思考链。Codex 只读取 `item/reasoning/summaryTextDelta` 和 reasoning 项的 `summary`，忽略原始 `textDelta`、`content` 和加密字段。创建会话与启动回合均显式启用 auto 摘要；短问题或低推理档可能不返回摘要，没有时不伪造内容，也不发送假的 Thinking 心跳。

## OpenCode 1.x

在现有 `provider.local-gateway.models.deepseek-4.1-flash` 对象中增加（保留原有字段和其他 provider）：

```json
{
  "reasoning": true,
  "interleaved": { "field": "reasoning_content" }
}
```

完整合并示例位于 integrations/opencode-v1/opencode.example.json。0.2.3 中 Gemini 与 GPT 均使用 `reasoning: true` 和 `interleaved: {"field":"reasoning_content"}`；图片使用 `attachment: true` 与 `modalities.input: ["text", "image"]`。终端可用 `--thinking` 展示思考区块。

Mac 上已使用安装的 OpenCode 1.18.31、隔离配置、空工作区和禁止工具的合成后端，验证 reasoning 与 text 两类事件各自显示；这不是 Windows UI 的实际验收。配置字段依据 [OpenCode 1.18.31 schema](https://raw.githubusercontent.com/anomalyco/opencode/v1.18.31/packages/core/src/v1/config/provider.ts)。

## 协议和开关

SSE 的 `choices[0].delta.reasoning_content` 传递摘要，`delta.content` 只传回答。非流式返回 `message.reasoning_content` 和 `message.content`。实际函数调用仍完整校验后输出，摘要不会被解析为工具 JSON。

Codex 路由的 `capabilities.reasoning` 默认启用，可在管理页关闭；单次请求也可传 `reasoning_summary: "none"`，或用 `"auto"` 请求上游提供摘要。关闭摘要不等于关闭模型推理。推理深度仍由 `effort` 决定。摘要受代理本机容量保护（默认 64MiB，GATEWAY_SUMMARY_LIMIT_MIB），不再独立限制为 512KiB / 256 段；这不是上游承诺的摘要容量；重写已发送摘要、数据不一致或中途失败会终止流，不发送成功结束标记。

历史 `reasoning_content` 允许客户端回传，但它仅作展示信息，不送入后端提示，也不参与工具轮次授权摘要。对话正文、工具定义、调用 ID 与真实工具结果的校验保持有效。SQLite 仅新增 `first_reasoning_ms` 和 `reasoning_chars`；不保存摘要正文。管理页分别显示摘要首段、回答首段与总耗时。

`/v1/models` 的 `capabilities.reasoning_summary` 和 `image_input` 会同时考虑路由设置和当前后端传输能力。对不支持摘要的传输显式请求 auto 时，响应头 `x-gateway-reasoning-status` 与 `gateway_warnings` 明确说明摘要不可用，不伪造摘要。

## Gemini 的实测限制

本机现有客户端的 `GetModelResponseResponse` 协议只有 `response`，没有独立摘要字段。轨迹接口虽可返回 planner thinking，但在自有数学测试中出现了携带 CommandLine 的 GENERIC 原生工具步骤；现有非 agent 设置不能阻止它。已尝试当前协议声明的禁用工具、内置 agent 和组件限制，未能通过隔离验证。自定义无工具 Agent 请求则被服务明确拒绝为仅允许 builtin_agent，不能直接用于这条连接。

0.1.3 曾暂停图片路径。0.2.1 根据安装客户端的实际 protobuf 描述和官方[权限规则](https://antigravity.google/docs/permissions/)，改为为每个图片请求指定 effectiveGrants/defaultGrants 的 deny 规则，覆盖 command、unsandboxed、read_file、write_file、read_url、execute_url、download_url、mcp 的所有目标，并设置 DENY_ALL 交互与各工具 forceDisable。没有更改全局权限。

本机验证：原生命令尝试得到 ERROR 且没有 commandId，临时标记文件未创建；原生 view_file 尝试没有读取临时文件的随机内容。图片左右色块识别、图片与客户端工具组合往返通过。代理仍拒绝任何原生工具步骤，避免将其当作正常模型回答。此证据针对当前客户端版本，不是所有后续私有实现的形式化保证；升级 Antigravity 后应重跑隔离测试。

0.2.3 中，开启摘要时 Gemini 文本和图片都使用带请求级工具拒绝权限的轨迹接口，只读取客户端展示用 `thinking`，不读取 `rawThinking` 或任何签名；尊重 `thinkingRedacted`。摘要按独立 reasoning_content 增量发送，不参与工具协议。关闭摘要且无图片时保留较轻的 raw 文本 RPC。
没有修改 Antigravity 的登录、全局配置或可执行文件，没有调用 antigravity-workbuddy-bridge，没有启用新的付费 API。官方 [Antigravity SDK](https://antigravity.google/docs/sdk/overview/) 提供另一种 agent 配置方式，但其文档要求单独 Gemini API key，本版没有替换既定的客户端登录复用方案。

Codex 事件的官方依据：[OpenAI App Server 文档](https://learn.chatgpt.com/docs/app-server)。实测摘要事件数量见 verification/2026-11-27-reasoning.json；不保存摘要正文。


## 0.2.3 本机实际验证

本机 OpenCode 的 thinking_mode 已为 show，GPT 的 reasoning/interleaved 配置原本正确。近期摘要为 0 并不证明传输丢失：同一 Codex low 档在需要推理的自有测试题中产生 60 字符公开摘要，约 14 秒到达，正文约 18 秒。没有提升默认推理档，也不承诺短请求每次都有摘要。

Gemini 之前的 GetModelResponse 只有最终文本；现改为摘要开启时读取轨迹展示字段。本机适配器测试摘要约 6.5 秒、正文约 14.1 秒，摘要早于正文。轮询与发送 RPC 并行，避免未来发送确认阻塞摘要。测试只保存长度、事件名和耗时，不保存摘要正文。

运行 npm run check:local-reasoning 验证真实本机 OpenCode；原 check:opencode-reasoning 仍是合成传输测试，两者应明确区分。模型总耗时受问题和上游影响，此变化主要减少没有输出的等待，不保证生成总耗时缩短。

完整本机验收已通过：OpenCode reasoning 区块中 GPT 58 字符、Gemini 875 字符；Gemini 工具回传和图片附件均通过。代理端 Gemini 首段摘要 6002 ms、首段正文 12518 ms、总耗时 13326 ms；CLI JSON 在 reasoning 区块完成后输出事件，不能把该事件时间当成第一段 SSE 时间。详见 verification/2026-11-28-reasoning.json。


0.2.4 核查用户实际短图片任务后，确认“支持摘要”不代表每次请求都会返回，也不代表摘要一定早于正文。截图中的 Google 请求两者同时首次到达，GPT 请求摘要为空。管理页新增明确的摘要可用状态和阶段耗时，避免将无摘要误诊为客户端隐藏。详见 speed.md。
