# Token 用量统计

初版 0.3.1，2026-11-30；Gemini 缓存口径于 0.4.4（2026-12-02）修正。

统计客户端实际回传的输入、输出、缓存和思考 Token，不按字符数估算，不把缺失用量记为 0。管理页概览提供总量和模型分组，请求日志提供每次明细，密钥管理提供每把密钥汇总和回传覆盖情况。

## 来源与口径

- Codex：读取本机 app-server 的 thread/tokenUsage/updated。每次代理调用创建全新的临时线程，使用 tokenUsage.total 累计快照，后来的快照替换前面的值，不逐次相加。保持现有登录、模型、工具隔离和请求内容。
- Antigravity：读取当前临时会话 trajectory.steps 中每个 planner response 的 metadata.modelUsage。只使用这一处数据；generatorMetadata、retryInfos 的重复副本和 estimatedTokensUsed 不参与汇总。多个步骤只有输入输出都齐全时才作为完整用量。
- Antigravity 的原生 inputTokens 为普通输入，cacheReadTokens / cacheWriteTokens 单列；0.4.4 起先将三项相加得到统一输入，并保留缓存分项。Codex 的 inputTokens 已包含缓存，不再额外相加。详见 [Gemini 缓存用量修复](gemini-cache-usage.md)。
- 输入包含上游实际收到的系统提示、对话、图片及工具协议，可能明显多于用户输入的几个字。输出包含模型实际生成的内容；思考是输出分项，缓存命中/写入是输入分项，不重复加到总数。
- 总 Token = 输入 + 输出。缓存、缓存写入、思考分项只有客户端提供时才显示；缺失用“—/未提供”表示。合法的真实 0 仍显示为 0。

完整回传表示输入和输出齐全，不保证所有缓存/思考分项都提供。请求中断时若拿到计数，会标记“部分回传”；它可能不是最终消耗。汇总包含已收到的完整和部分数值，并显示覆盖情况。

Antigravity 关闭摘要且没有图片时，现有 GetModelResponse 文本通道尚无已验证用量字段，继续标记未提供，不为取数改变调用路径。没有保存用量的历史记录不能补算。此统计不等于供应商账单、订阅余额或计费额度，不进行费用估算。

## API 与存储

普通 Chat Completions 响应增加标准 usage，包含 prompt_tokens、completion_tokens、total_tokens 及已知的 cached_tokens/reasoning_tokens 分项；缺失时 usage 为 null。

流式请求设置 stream_options.include_usage:true 后，在 [DONE] 前增加一次 choices:[] 的最终用量块。未请求此选项时，原有流格式保持不变。gateway_usage_status 标记 reported/unavailable。实际安装的 OpenCode 已通过合成用量验证。

请求表增量保存数字计数、usage_status 和 usage_source；不存提示、思考正文、图片、调用密钥或上游完整响应。旧记录保持缺失值，既有密钥、路由、工具轮次和日志保留。

## 验证

- 79 项测试及类型检查通过，覆盖缺失/非法字段、缓存和思考不重复计算、快照去重、线程隔离、SSE 最终块、部分回传和按密钥统计。
- npm run check:opencode-usage：隔离的真实 OpenCode + 合成模型，验证总量 130 对应输入 80、缓存读取 20、可见输出 20、思考 10。
- 自有最短请求实际取得 Codex 与 Google 的计数。验证记录仅保存数字、字段来源与模型 ID，不保存提示和回答。

官方协议参考：https://developers.openai.com/codex/app-server#turn-events 。本机 Codex 0.165.0-alpha.1.2 生成的协议包含 inputTokens、outputTokens、totalTokens、cachedInputTokens、cacheWriteInputTokens、reasoningOutputTokens。

OpenCode Context百分比与图片错误导致压缩的问题，参见 [Context兼容修复](opencode-context.md)。
