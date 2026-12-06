# Qoder Token 显示开关实测

日期：2026-12-03。工程：Cortex。测试对象：桌面随包 SDK 1.0.62-alpha.14 / Worker 1.1.96-hotfix.10，模型 `gfmodel` 和 `auto`。

## 结论

**`QODER_EXPOSE_TOKEN_USAGE=1` 已在真实模型调用中验证有效，可以读到运行时返回的非零输入、输出和缓存读取 Token，不需要通过积分或本地 tokenizer 估算。** GLM 关闭开关时全为 0；开启后 GLM 和 Auto 的两轮测试均返回了计数，且均观察到缓存读取。

本次只给探测脚本创建的独立官方 Worker 设置环境变量。没有更改现有 Cortex 服务环境、后端配置、适配器或模型映射，没有重启服务。

## 结果对照

每组一个独立会话、两条合成消息，第二条正确回忆第一条标记；所有组均成功，实际原生工具调用为 0。

| 模型 | 开关 | 轮次 | 输入 Token | 输出 Token | 缓存读取 Token | 缓存写入字段 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| GLM-5.3-Flash | 0 | 1 | 0 | 0 | 0 | 0 |
| GLM-5.3-Flash | 0 | 2 | 0 | 0 | 0 | 0 |
| GLM-5.3-Flash | 1 | 1 | 3581 | 54 | 0 | 0 |
| GLM-5.3-Flash | 1 | 2 | 3651 | 48 | 3520 | 0 |
| Auto | 1 | 1 | 3773 | 5 | 2048 | 0 |
| Auto | 1 | 2 | 3793 | 14 | 3072 | 0 |

以上取自 `result.usage`。开关为 0 的数值是被隐藏后的输出，不能作为真实的零计入统计。缓存写入字段虽然为 0，本次没有正值或上游覆盖性证据，仍不能据此承诺“没有缓存写入”。输入与缓存的包含关系、缓存百分比分母和多次模型请求的汇总方式还需进一步确认，表格没有将二者相加。

Auto 首轮也返回缓存读取，不能认定是该会话第二轮才可能命中；本次没有证明跨会话缓存隔离或具体缓存策略。

## 数据应从哪里读取

| 路径 | 开关启用后的实测 | 接入建议 |
| --- | --- | --- |
| `assistant.message.usage` | 两个模型仍全部为 0 | 不能作为最终用量，不能覆盖后续有效数据 |
| `stream_event.event.message.usage`，`message_start` | 仍为 0 | 不能用它认定此次没有消耗 |
| `stream_event.event.usage`，`message_delta` | 输入、输出、缓存读取为非零，与同轮 result 一致 | 可作为流末尾的用量来源 |
| `result.usage` | 返回本轮有效输入、输出、缓存读取计数 | 本次验证最清晰的最终入口 |
| `result.modelUsage[model]` 的 Token 字段 | 与同轮 result.usage 一致 | 本次是当前轮计数；不可因为对象叫 modelUsage 就当作会话累计 |
| `result.total_credits` / `modelUsage[model].credits` | 会话累计积分 | 保存最新累计值或取增量，不能把各轮累计读数相加 |
| `q.getContextUsage()` | 初始化后、每轮 result 时均成功 | 在 Query 仍存活时调用；保留错误 |

**同一份 `modelUsage` 中，Token 与 credits 的累计口径不同。** GLM 两轮输出 Token 从 54 变成 48，显然不是 102 的会话累计；其 credits 则从 `0.035903325714285714` 增至 `0.04838854057142857`。不要统一对整个对象取差值。

同一轮 `message_delta` 与 `result` 镜像了相同的用量，不能两处分别累计而造成双计。建议以 result 作本轮最终记录，流末尾仅更新同一条记录。

`message_delta.usage.credits` 与 `result.total_credits` 也不能混用：Auto 第二轮前者为 `0.01996205862857143`，后者为 `0.06248321485714285`，分别对应请求积分与会话累计。

## 上下文接口复测

三组测试的 `getContextUsage()` 均成功返回占用百分比和会话计数；开关关闭时也成功，说明该接口可用性不依赖本次 Token 显示开关。

GLM 开关启用组的占用百分比为初始化 `0.4%`、首轮后 `1.8%`、次轮后 `1.8%`。SDK 的占用百分比存在显示精度，不能直接反推精确 Token。`result.modelUsage` 的 `contextWindow/maxOutputTokens` 仍为 0，不应将其写成模型真实上下文上限。

原探测在跳出迭代器后调用，并用 `.catch(() => null)` 隐藏异常；本次改为初始化后以及 result 到达、尚未跳出迭代器时调用后成功。已经排除“该入口完全不可用”，但未单独证明此前失败的唯一原因是调用时机。

## 启用方法

必须在创建 Worker 之前，把环境变量交给 daemon：

```js
const daemon = await startDaemon({
  auth: qodercliAuth(),
  launchMode: 'worker',
  pathToQoderWorkerRuntime: workerPath,
  env: { ...process.env, QODER_EXPOSE_TOKEN_USAGE: '1' },
});
const q = query({
  prompt: multiTurnAsyncInput,
  options: { daemon, /* 其他会话和工具隔离配置见完整脚本 */ },
});
```

无需修改官方安装包，不要只把 env 放在已经绑定 daemon 的 Query 中。

完整可执行脚本、准备依赖的命令、接口清单、历史失败路径和源码证据见 [Token / 缓存用量排查交接](qoder-token-usage-handoff.md)。

## 实测证据

- [GLM 开关关闭](../data/verification/qoder-runtime/token-usage/glm-expose-0.json)
- [GLM 开关启用](../data/verification/qoder-runtime/token-usage/glm-expose-1.json)
- [Auto 开关启用](../data/verification/qoder-runtime/token-usage/auto-expose-1.json)
- [结构化结果汇总](../data/verification/qoder-runtime/token-usage/summary.json)

报告只记录用量数字、字段存在性、事件类型、脱敏错误、文件指纹与测试成功状态，未保存回复正文、思考正文或认证凭据。所有测试均已结束，脚本负责关闭自己创建的 Query 和 daemon。

后续已完成生产适配、真实 OpenCode 工具往返和图片识别，见 [Qoder 后端](qoder.md)。本页保留开关对照证据；缓存写入覆盖性、复杂多请求计费口径和长期稳定性仍需持续验证。
