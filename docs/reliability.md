# 请求日志复查与 Aether 配置

2026-11-28，版本 0.2.6。

Provider 显示名统一为 Aether（以太）。内部 ID 仍为 local-gateway，因此现有模型选择、会话及适配插件保持对应关系。

## 已处理

1. Google 固定模型档位的参数失败：实际 OpenCode 1.18.31 在没有显式 variants 配置时，会为 deepseek 别名推导 low/medium/high，并发送 reasoning_effort。当前 Antigravity 路由以真实模型 ID 选择强度，不接受这个参数。空 variants 对象不能阻止推导；本机、Windows 导出、示例和管理页生成配置现显式 disabled 每个强度选项。摘要、图片输入和工具能力保留。
2. 新的参数错误日志：reasoning_effort_fixed_by_model、invalid_reasoning_effort、invalid_reasoning_summary 和 unsupported_stream_options 能区分具体失败原因，不记录参数值、提示或凭据。历史上只有通用错误码的记录不推测补写原因。
3. 统计口径：failed 只统计失败，cancelled 单独统计，成功率按成功/失败的已结束调用计算，排除取消。

## 后续优化依据

- 日志有 4 条 queue_timeout，约 30 秒后触发；现有调度器同一后端串行。需要受控并发、取消和长回答负载测试，再判断调大并发或队列等待期限。当前未改变调度上限。
- 早期的 tool_conflict 与 invalid_tool_response 记录不能单独证明当前版本仍有相同问题。现有测试覆盖已完成无效回复的安全重试及工具结果不可重复消费；不添加输出后的自动重试。
- 近期 Codex 本机客户端与模型准备约 0.16–0.32 秒，首段输出约 6.7–13 秒。主要等待发生在本机准备之后，不能把显示反馈改进当成模型生成速度提升。

## 验证

npm test：71 项通过。npm run typecheck：通过。

npm run check:opencode-fixed-tier：实际安装的 OpenCode，隔离配置和合成后端；自动 variants 场景复现失败，显式禁用场景成功，均不调用云端模型。

详见 verification/2026-11-28-reliability-review.json。
