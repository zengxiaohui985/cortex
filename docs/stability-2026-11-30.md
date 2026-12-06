# 0.3.5 稳定性修复

2026-11-30。依据生产请求元数据定位，在隔离端口验证后部署。配置、密钥与公开模型 ID 沿用现有值。

## 找到的问题

1. **Google 长历史的末尾被客户端截断。** 输入历史被代理序列化成一条用户输入。客户端除 512000 总窗口外，还有单个输入步骤的转换限制。自有测试在第 32 段出现 `<truncated ... bytes>`，后半段历史、最终任务及工具格式指令均缺失。之前仅凭总 Token 小于窗口判定输入完整，并不充分。分多个 `items` 发送仍会被合并截断，已弃用此尝试。
2. **轨迹读取共用 4MiB 上限。** 13:46–13:47 的四次 Google 请求均在轨迹读取中失败：101 条消息、约 31.7 万字符、9 张图片。轨迹响应会包含输入历史、媒体及模型元数据，容易超过 4MiB，不能用小 RPC 的限制。
3. **工具格式错误令整轮任务停止。** 旧实现先展示摘要再校验工具回复。格式错误只能交给客户端，旧轮次处理还可能保留为 interrupted。
4. **Codex 错误被过度概括。** 非 completed 状态统一报告 `codex_turn_failed`，没有保留结构化原因，也未区分 failed 与 interrupted。13:45 的 Terra 历史记录不足以确认其具体终止原因，不能把该旧轮次当作确定失败后批量解锁。

## 最终行为

Antigravity 在每次请求的 `trajectoryConversionConfig` 中，将 `maxTokensPerUserInputStep` 和 `maxTokensPerStep` 设置为已核实的该模型客户端窗口，并设置 `errorOnTruncationWithoutCheckpoint`、`raiseStepConversionError`。字段及嵌套关系来自已安装语言服务的 protobuf 描述；不修改全局客户端配置，不删减历史或图片。未知型号不继承猜测的窗口。工具请求即使关闭展示摘要，也使用同一受控轨迹路径。

只有 `GetCascadeTrajectory` 可读至 64MiB；其他 RPC 保持 4MiB 有界限制。较大的轨迹改为 750ms 轮询，减少重复读取负担。记录响应字节数、上限、序列化提示字节数及单步骤 Token 配置，不记录用户内容。

工具格式控制放在引用历史外，前后均明确当前协议；采用回复正文原字段处理 nonce 标记，不使用可能经过显示修改的正文替代它。工具轮次的展示摘要暂存至合法文本开始或完整工具意图校验完成。真实摘要仍会显示，未返回摘要时不伪造思考。

一次 HTTP 请求最多两次模型尝试：初次为已完成但协议格式不合法，或 Codex 明确返回 terminal failed 的指定临时服务/连接错误；同时必须尚未释放任何摘要、正文或工具调用，未取消且耗时低于 45 秒。第二次仍使用原历史、图片和工具定义，并生成新 nonce。额度、认证、参数、策略错误不自动纠正。Codex 服务自身的 `willRetry` 中间错误不会触发第二次请求，必须等待最终失败。

不在网络断开、超时、原生工具事件、未知中断或已有输出后自动重放。已确定 failed 且未释放可执行输出的 Codex 续传可原样再次提交；修改工具结果和重复消费仍会被拒绝。用户侧实际工具始终只由 OpenCode 执行。

主 `usage` 只包含最终模型尝试，供 OpenCode 计算当前上下文；管理统计累加所有已知尝试用量。额外调用次数和 Token 单独标明，缺失或未完整结束时明确为 partial。协议或本地响应大小错误不再伪装成模型窗口 413，避免误触发 OpenCode 压缩。

## 验证范围

- 94 项自动测试及 TypeScript 检查通过，包括真实本地 TLS/HTTP2 的 5MiB 轨迹响应、格式纠正、错误分类、续传释放及重复消费拒绝。
- **真实 OpenCode 1.18.31 + Google Hydrogen High：** 超过 33 万字符、9 张生成图片，连续读取三个临时测试文件后返回实际文件标记；4 次请求全部成功，无压缩、无格式纠正，最终输入 91184 Token。
- **真实 OpenCode + GPT-6.1 Sol：** 同样任务完成，4 次请求全部成功，无压缩、无格式纠正，最终输入 82089 Token。
- **真实 Google 大轨迹：** 98 条自有生成历史、9 张图片，完成工具意图与结果往返，最大轨迹 4209942 字节（超过 4MiB），未发生格式纠正。
- **真实 OpenCode + 合成模型故障注入：** 十二次真实临时文件读取，中间一次非法格式、一次确定的上游过载；13 次 HTTP 请求、15 次模型尝试后任务完成，无压缩，客户端上下文未把纠正尝试重复累计。
- OpenCode 的确定协议错误显示 APIError，只提交一个主 HTTP 请求，不发生无限自动重试。

测试仅使用生成文本、随机图片和临时文件，不读取项目代码。完整数字记录见 [验证 JSON](verification/2026-11-30-stability.json)。上述结果不代表 Windows 上用户原项目已完成，也不能保证第三方客户端或模型永不失败。

旧 interrupted 工具轮次不会因升级自动解锁；缺少终止证明时保留保护，避免重复执行。测试新版本应使用新的 OpenCode 会话，或仅对明确允许原样续传的轮次再次提交。

可复跑：

```sh
npm run typecheck
npm test
npm run check:opencode-long-task
# 以下真实模型检查会消耗当前客户端额度：
GATEWAY_LIVE_MODEL=gemini-4-hydrogen-high npm run check:opencode-long-task
GATEWAY_LIVE_MODEL=gpt-6.1-sol npm run check:opencode-long-task
```

部署后复查：运行版本 0.3.5；使用本机正常全局 OpenCode 配置与插件，Gemini Neon Pro、GPT Terra、GPT Astra 三条映射均实际读取临时文件并返回其真实内容，六次生产接口请求全部成功。
