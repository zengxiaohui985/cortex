# Gemini / Antigravity 缓存用量修复（0.4.4）

## 核实结果

从本机安装的 Antigravity 语言服务程序中读取 ModelUsageStats 协议描述，确认存在 uint64 字段 cache_read_tokens（JSON 名称 cacheReadTokens，字段号 5）和 cache_write_tokens（cacheWriteTokens，字段号 4）。原适配层只认识统一格式 cachedInputTokens / cacheWriteInputTokens，因此漏掉了客户端的实际缓存计数。

2026-12-02 两次相同自有输入的真实 Gemini 调用返回：

| 调用 | inputTokens | cacheReadTokens | outputTokens | 修正后总输入 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 5020 | 12779 | 33 | 17799 |
| 2 | 6123 | 11678 | 40 | 17801 |

这条本机客户端通道的 inputTokens 是未命中缓存的输入部分，与 Codex 的 inputTokens 已包含缓存的口径不同。客户端 ModelUsageStats 使用独立的普通输入、缓存读取及缓存写入计数。

## 处理规则

- Antigravity 统一输入 = inputTokens + cacheReadTokens + cacheWriteTokens。
- 缓存读取映射为 cachedInputTokens；缓存写入映射为 cacheWriteInputTokens。
- 总 Token = 统一输入 + outputTokens。思考是输出子项，不重复添加。
- 在有效的 ModelUsageStats 消息内，按当前协议的 Proto3 uint64 标量规则读取省略的零值。整个用量消息缺失或没有任何输入/输出/缓存字段时，仍标记未知。非法值、负数、溢出不计入有效用量。
- 只读取 trajectory.steps 中 planner response 的 metadata.modelUsage；generatorMetadata.chatModel.usage 与 retryInfos 的重复副本不参与统计。轮询只更新当前完整快照，不逐次累加快照。
- Codex 的解析及其输入已包含缓存的规则不变。
- OpenAI 兼容接口中的 prompt_tokens 使用统一输入，prompt_tokens_details.cached_tokens 使用缓存读取数；OpenCode 可拆分普通输入与缓存读取再计算上下文。缓存写入计数保留在管理端用量数据。
- 自动纠正的额外模型尝试计入管理端总用量，OpenCode 仍收到最终尝试的上下文用量及单独的额外尝试字段。

## 历史数据

修复前的 Gemini 历史记录没有保存原始缓存计数，无法可靠重建，保持原值。从本版本起新请求使用修正口径；缓存占比的分子和分母只取缓存计数已知的记录，不将历史未知记录按零缓存处理。

## 验证

包含真实计数样例、字符串数字、缓存读取与写入、全缓存输入省略 inputTokens、零命中、非法数值、溢出、多步骤与重复快照、原有 Codex 回归测试。完整 OpenCode + 模拟 Antigravity 长任务还检查了普通输入 100、缓存 300 映射为 prompt_tokens=400，OpenCode 拆分为 input=100、cache.read=300；生成尝试的额外消耗不重复计入客户端上下文。

## 修复后的真实调用

一条真实 Gemini 请求返回普通输入 6122、缓存读取 11678、输出 30、思考 28。新适配层输出总输入 17800、总 Token 17830、缓存读取 11678、缓存写入 0，逐项算术核对通过。仅保存字段名称与数字，验证记录见 docs/verification/2026-12-02-gemini-cache-fixed-live.json。

## 发布验收

194 项单元测试及 12 项完整验收通过。真实非零缓存样本核对通过；正式代理两次流式请求的实际缓存为 0，API、请求日志和模型汇总逐项一致。0.4.4 已运行，配置及密钥校验值保持不变，历史请求未补写。

首轮完整验收中，原有模拟排队超时检查出现一次额外 HTTP 请求而失败。该检查单独复测与随后完整重跑均通过，未放宽断言或调整重试行为。该现象未能稳定复现，保留观察记录。
