# Qoder Token / 缓存用量排查交接

更新日期：2026-12-03。所属工程：`/Users/zengxiaohui/person/project/local-ai-gateway`。平台名称：Cortex。

## 1. 给接手模型的任务

最初交接目标是取得 Qoder 官方后端的真实输入、输出、缓存读取和缓存写入 Token，并明确统计口径。后续已按用户要求完成 Cortex 生产接入；最新使用方法与验证结果见 [Qoder 后端](qoder.md)。本文保留接口、源码线索和仍待确认的用量边界，不应再据此判断平台尚未接入。

**开关已实测有效：`QODER_EXPOSE_TOKEN_USAGE=1` 使 GLM 与 Auto 的流末尾 `message_delta.usage`、最终 `result.usage` 返回非零输入、输出和缓存读取 Token。assistant 消息仍为 0，接入时必须选对来源。完整对照数值与统计口径见 [Token 显示开关实测](qoder-token-usage-live-test.md)。当前未修改生产适配器。**

已附可复现脚本、既有实测报告、静态代码定位；不必重新走 Application SDK 插件授权路线，也不必安装独立 CLI。

## 2. 已经实测确认的事实

| 项目 | 结果 | 证据性质 |
| --- | --- | --- |
| 启动桌面随包 Worker | 成功 | 本机真实启动 |
| 官方登录 | 成功，使用随包 Worker 的 `login` | 真实授权；未手动读取登录令牌 |
| Auto 模型 | 两轮成功，第二轮正确回忆第一轮随机标记 | 真实云端推理 |
| GLM-5.3-Flash，ID `gfmodel` | 两轮成功，第二轮正确回忆；返回思考内容 | 真实云端推理 |
| 同一模型两轮复用一个会话 | 成功 | 每组一个 session ID |
| 原生工具 | 禁用，实际调用 0 次 | 真实消息流 |
| 模型目录 | 初始化后返回 18 个模型 | 运行时返回；不等于 18 个均已调用 |
| 会员额度接口 | `q.getUsageInfo()` 返回对象，含 `userQuota` | 已调用；未保存账号身份和余额 |
| 消耗积分 | 成功返回非零值 | `result.total_credits` / `result.modelUsage` |
| 输入、输出、缓存 Token | 默认关闭时全为 0；开启后 message_delta/result 返回非零计数，assistant 仍为 0 | 已做 GLM 对照与 Auto 复核 |
| `context_usage_ratio` | 非零 | 真实 result usage |
| `q.getContextUsage()` | 在迭代器退出前调用成功，开关关闭时也成功 | 三组测试各三个快照均成功；可读取占用百分比 |
| 显示 Token 的环境开关 | GLM 开关 0/1 各两轮、Auto 开关 1 两轮均完成 | 真实推理与非零缓存读取 |

使用的是桌面包里的官方运行时，由探测脚本启动自己管理的 daemon；没有附着到桌面已打开的聊天。桌面登录最初没有自动满足 `qodercliAuth()`；执行内置官方 `login` 后认证成功。

原实测详情：

- [整体可行性验证](qoder-runtime-feasibility.md)
- [Auto 两轮报告](../data/verification/qoder-runtime/auto.json)
- [GLM 两轮报告](../data/verification/qoder-runtime/glm-5.3-flash.json)

## 3. 最关键的新线索：官方输出层清零计数

本机安装版本：桌面 0.6.1；随包 Agent SDK 1.0.62-alpha.14；Worker 1.1.96-hotfix.10。

Worker 文件：

```text
/Applications/Qoder.app/Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs
```

该文件 SHA-256：`1ac8a4c351a86c9ab5c66bad8adde5b9f82c70d3a3133eb96cdbbb3fa1478d44`。

下面是当前安装版本的静态控制关系，变量名可能随更新变化：

```js
// 由本机随包源码摘录/缩写，不是建议修改官方代码。
Vu = "QODER_";
function Do(A) { return `${Vu}${A}`; }
wqt = Do("EXPOSE_TOKEN_USAGE");
function Oh(A) { return process.env[A]; }
function _Z() { return kMa(Oh(wqt)); }
function lLr(A) { return _Z() ? A : 0; }

// kMa 接受去除空格、转小写后的 1 / true / yes。
// lj(A, options) 在 exposeTokenCounts 或 _Z() 为真时保留计数；
// 否则将 input_tokens、output_tokens、cache_read_input_tokens、
// cache_creation_input_tokens 及两种 cache_creation TTL 计数设为 0。
```

同一文件还存在这些关联：

- assistant 消息格式化会调用 `lj(A.message.usage, { exposeTokenCounts: "custom" === A.modelSource })`。说明自定义模型来源与官方模型来源可能有不同的计数显示规则；不要为了获得计数去伪造模型来源。
- `tMn()` 将运行时的 `inputTokens/outputTokens/cacheReadInputTokens/cacheCreationInputTokens` 转成 snake_case，然后经过 `lj()`。
- `eVe()` 处理 `message_start` 等流事件，也使用上述转换。因此只改成读取 stream_event，不一定能避开清零。
- `mge()` 包含 `input_tokens / context window` 计算并将结果限制到 0～1；但还需确认当前请求走的是哪条比例生成路径，不能将本地比例推算当作账单 Token。
- 另有 `EGA()/FMa/lLr()` 针对 Token 数字字段的处理。格式化路径和日志路径可能都受开关影响。
- 内部存在 `cache_read_usage_available`、`cache_write_usage_available` 标记。它们是否进入公开 JSON 尚未确认；即使开关打开且缓存计数为 0，也要区分“确认零命中”和“没有提供缓存统计”。

后续真实对照已确认开关会影响流末尾和最终结果，且两个模型均返回正值缓存读取。assistant 与 message_start 仍为 0，不能假定所有路径都被开关完整解除清零。缓存写入覆盖性与输入包含关系仍待验证，具体数值见实测文档。

已保存 [源码定位快照](../data/verification/qoder-runtime/handoff/static-findings.json)。定位使用 Python 字符索引，**不是字节偏移**，不宜对其他版本硬套位置。可重新运行 `inspect-token-paths.py` 按字符串定位。

## 4. 接口清单与各自作用

这里的命令经 SDK 与本机 Worker 通信，**不是已发现的 REST /usage 接口**，没有可直接填进 OpenCode 的 HTTP 地址。

| SDK 或消息入口 | 本机可定位的底层名称 | 能拿到什么 | 当前状态 / 注意点 |
| --- | --- | --- | --- |
| `startDaemon({...})` | Worker 启动 / 握手 | 官方运行时与生命周期 | 已成功；必须显式指定 Worker 模式和路径 |
| `query({ prompt, options: { daemon, ... } })` | SDK Query / 会话 | 多轮输入、模型消息流 | 已成功；用 async iterable 保持同一个 Query |
| `q.initializationResult()` | 会话初始化响应 | session ID、模型目录、能力 | 已成功；用初始化后的模型目录 |
| `q.getUsageInfo()` | `get_usage_info` | 会员额度、套餐、会话累计积分 | 已成功；不是可靠的 Token 查询入口 |
| `daemon.getUsageInfo()` | daemon query `get_usage_info` | 另一个额度查询入口 | 本机代码存在；本次未独立调用对照 |
| `q.getContextUsage()` | `get_context_usage` | 上下文占用快照 | 复测成功；在 Query 存活时调用，当前结果包含占用百分比 |
| `message.type === 'assistant'`，`message.message.usage` | 模型完成消息的 usage | usage 字段 | 开关启用后依然为 0，不能用作最终用量 |
| `message.type === 'stream_event'`，`event.message.usage` | `message_start` | 流开始时 usage | 新探测已保存；开关启用后仍为 0 |
| `stream_event.event.usage` | `message_delta` | 流末尾 usage | 开关启用后有效，与同轮 result 一致，不能重复累计 |
| `message.type === 'result'`，`message.usage` | 回合结果 | 本轮 usage、比例等 | 开关启用后有效，推荐作为最终记录来源 |
| `result.total_credits` | 会话累计积分 | 从该 CLI 会话开始累计的积分 | 已返回非零；不能每轮重复相加 |
| `result.modelUsage[modelId]` | 按模型汇总 | camelCase Token、credits、模型限制字段 | Token 与同轮 result 一致，credits 是会话累计；窗口字段仍为 0 |
| `system/status` 等消息的 `usage` | 状态通知 | 可能有 `context_usage_ratio`、credits | Worker schema 可定位；未做完整消息用量对照 |

### `getUsageInfo()` 的重要限制

本机 SDK 的 `Et()` 归一化 session 时仅保留 `total_credits` 和 `model_usage[model].credits`；`Tt()` 提取账号额度字段。因此如果原始响应还有其他指标，不能假定公共 `getUsageInfo()` 会透传。

Query 的 `getUsageInfo()` 实现还有 `catch { return null }`；`null` 既可能表示没有额度数据，也可能是请求失败，不能直接解释成“未登录”。daemon 版本的实现形态不同，可以作为对照入口，但不要依赖未经确认的私有 HTTP URL。

SDK 可定位代码：

```text
<已提取的 SDK>/node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js
```

该文件本次 SHA-256：`07394dfe9aa46833ee4e70003e6aaa7543d05e5de6271a641892b3dd25ee0a29`。

### `getContextUsage()` 必须重测的原因

旧脚本使用了：

```js
// 旧做法：错误与真正返回 null 混在一起，证据不足。
const context = await q.getContextUsage().catch(() => null);
```

且调用发生在 `for await (...)` 已经 `break` 之后，迭代器结束可能影响会话调用时机，需核实。新脚本改成在初始化后、以及收到 result 但尚未跳出迭代器时调用，并保存异常名称、代码和经过脱敏的错误信息。

## 5. 原始基线返回样例（未开启 Token 显示）

GLM 第一轮的相关数值如下（从真实报告摘取，省略其他字段）：

```json
{
  "usage": {
    "input_tokens": 0,
    "output_tokens": 0,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0,
    "context_usage_ratio": 0.017885
  },
  "modelUsage": {
    "gfmodel": {
      "inputTokens": 0,
      "outputTokens": 0,
      "cacheReadInputTokens": 0,
      "cacheCreationInputTokens": 0,
      "contextWindow": 0,
      "maxOutputTokens": 0,
      "credits": 0.036865192
    }
  },
  "totalCredits": 0.036865192
}
```

GLM 第二轮 `totalCredits` 为 `0.07348277485714286`；它是最新累计值。两轮总消耗不能算成两个累计读数之和。

Auto 的第二轮累计为 `0.06248321485714285`。这些积分能证明确实发生了调用，但不能按固定比例换算成 Token。

## 6. 可执行交接材料

目录：

```text
/Users/zengxiaohui/person/project/local-ai-gateway/data/verification/qoder-runtime/handoff/
  prepare-sdk.py             从已安装桌面包提取 SDK 及随包依赖，不下载包
  inspect-token-paths.py     只读定位源码及文件指纹，不运行模型
  probe-usage.mjs            新的对照探测，保留 usage 路径与控制请求错误
  original-live-probe.mjs    原成功实验脚本，保留历史，不作为新主入口
  original-runtime-check.mjs 原初始化与额度探测，保留历史
  static-findings.json       当前安装版本的源码定位快照
```

新的 `probe-usage.mjs` **已完成三组、共六轮真实推理**。它不保存回复正文、思考正文、账号身份或认证凭据；保存数字用量、字段是否存在、流事件类型、计数、脱敏错误和文件指纹。脚本默认的 `tokenSemanticsVerified/cacheHitVerified` 需要人工复核；保存的开启组报告已根据正值缓存读取更新 `cacheHitVerified`，输入包含关系和多请求统计口径仍未宣告验证完成。

`prepare-sdk.py` 已在新的临时目录完成本机提取验证：提取/链接 3674 个依赖文件，跳过 8 个未随本机平台安装的 unpacked 条目；提取后的 `query/startDaemon/qodercliAuth` 均成功导入。没有启动模型或下载依赖。两个 Python 脚本及 JS 探测脚本均通过语法检查。

原脚本仍含 `/private/tmp/cortex-qoder-inspect` 和临时报表路径，供追溯使用；新的脚本通过 `--sdk`、`--out` 显式指定，临时目录消失后可重新准备。

### 6.1 准备 SDK（无推理）

以下命令以 macOS zsh/bash 为例。输出目录必须不存在或为空，以免覆盖其他工作；提取代码到工程的数据目录，原生依赖链接到已安装应用，因此移动到另一台机器需要重新提取。

```sh
QODER_HANDOFF_DIR='/Users/zengxiaohui/person/project/local-ai-gateway/data/verification/qoder-runtime/handoff'
QODER_SDK_OUT="$QODER_HANDOFF_DIR/sdk"

python3 "$QODER_HANDOFF_DIR/prepare-sdk.py" --output "$QODER_SDK_OUT"

python3 "$QODER_HANDOFF_DIR/inspect-token-paths.py" \
  --sdk "$QODER_SDK_OUT/node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js" \
  > "$QODER_HANDOFF_DIR/static-findings-current.json"
```

只提取已安装应用的 JS/JSON 等依赖，没有安装独立 CLI。不要盲目下载另一个 SDK 版本替代桌面随包版本，否则会引入协议差异。

### 6.2 正确启动代码

核心调用是下面这种形态；完整生命周期及错误记录见 `probe-usage.mjs`：

```js
const daemon = await startDaemon({
  auth: qodercliAuth(),
  launchMode: 'worker',
  pathToQoderWorkerRuntime: workerPath,
  env: { ...process.env, QODER_EXPOSE_TOKEN_USAGE: '1' },
});
const q = query({
  prompt: multiTurnAsyncInput,
  options: {
    daemon,
    model: 'gfmodel',
    sessionId: randomUUID(),
    tools: [],
    disallowedTools: ['*'],
    skills: [],
    plugins: [],
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: [],
    includePartialMessages: true,
    permissionMode: 'default',
    canUseTool: async () => ({ behavior: 'deny', message: 'Model-only probe.' }),
  },
});
// 完成后关闭 Query，再 stop 本脚本创建的 daemon。
```

**环境变量应传给 `startDaemon()` 的 `env`，在启动 Worker 之前生效。** 不应只在绑定现有 daemon 的 Query options 中设置，也不用修改用户 shell 的全局环境或现有 Cortex 服务环境。

如果官方认证已过期，可执行桌面内置 Worker 的正常登录命令；本轮已经成功登录过，不必无故重新登录：

```sh
node '/Applications/Qoder.app/Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs' login
```

### 6.3 先查初始化、额度与上下文（不发起模型推理）

```sh
node "$QODER_HANDOFF_DIR/probe-usage.mjs" \
  --sdk "$QODER_SDK_OUT/node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js" \
  --no-inference \
  --expose-token-usage 0 \
  --out "$QODER_HANDOFF_DIR/context-only.json"
```

### 6.4 对照实验：默认清零 vs 开启显示

每条命令用独立新会话，执行两条小型合成消息，会发生真实模型调用并使用账号积分。比较“是否暴露计数”，不要求两个独立会话的计数或缓存命中完全相同。

```sh
node "$QODER_HANDOFF_DIR/probe-usage.mjs" \
  --sdk "$QODER_SDK_OUT/node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js" \
  --model gfmodel \
  --expose-token-usage 0 \
  --out "$QODER_HANDOFF_DIR/gfmodel-expose-0.json"

node "$QODER_HANDOFF_DIR/probe-usage.mjs" \
  --sdk "$QODER_SDK_OUT/node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js" \
  --model gfmodel \
  --expose-token-usage 1 \
  --out "$QODER_HANDOFF_DIR/gfmodel-expose-1.json"
```

若 GLM 通过，再用 `--model auto` 做小样本验证。无需重复扫描所有模型。

## 7. 排查顺序与交付判据

开关对照与上下文接口复测已完成，见 [实测文档](qoder-token-usage-live-test.md)。以下步骤继续用于接入和未来版本回归；无需先重复原来的探索。

1. **先验证开关。** 比较开启前后的 assistant、stream_event、result、modelUsage；记录字段从缺失/0 变为非零的确切层级。若只有部分路径有效，不能宣称全链路修复。
2. **再验证上下文接口。** 保留错误，不在迭代器退出后才调用。比较初始化后和两轮结束前的结果；核实 `contextWindow`、usedPercentage 等字段的单位与是否为估算。
3. **若计数仍为 0，沿已定位的格式化入口向上查。** 区分运行时内部已有数据但输出隐藏、协议字段映射遗漏、和上游确实未提供。内置通用协议转换能看到 `prompt_tokens`、`completion_tokens`、`prompt_tokens_details.cached_tokens` 及 Anthropic 风格缓存字段，但当前官方模型实际经过哪条协议尚未确认。
4. **不要先改生产二进制或绕过登录。** 优先使用内置显示开关和公开控制接口。若需要增加诊断，只在自己创建的测试运行时中限定为用量数字，不记录 Authorization、Cookie、账号令牌或完整正文。
5. **确认字段口径。** input 是否已含缓存、result Token 是否按回合或会话累计、一个回合多次请求时如何计数，都要用证据说明。短提示没有缓存命中并不异常；验证缓存可能需要足够长的相同前缀与连续会话，但不能把“保持会话”直接当“缓存已命中”。
6. **形成可复核结论。** 提交环境版本、指纹、成功/失败对照报告、字段来源、缓存可用性和累计规则。只有实测通过的字段才进入 Cortex 后续适配。

成功应至少满足：正常回复时输入/输出计数具有合理非零值，来源可追踪；缓存字段能区分未知与确认的零；不会重复累计积分；不会把清零的占位 usage 发给 OpenCode 导致 Context 一直显示 0 或过早压缩。

如果需要临时 Token 估算，必须单独标记为估算，不能代替官方精确统计，也不能用积分或未知的上下文上限反推账单 Token。缓存百分比应在确认输入包含关系及分母后再计算；未知不显示成 0%。

## 8. 已走过、不要重复的失败路径

- 只调用 `query()`，把 Worker 路径放到 Query options：SDK 仍试图找独立 `qodercli`，报 ENOENT。正确方式是先显式启动 Worker daemon 再绑定 Query。
- PATH 中没有 `qoder` / `qodercli`：不代表桌面包内没有运行时；当前内置 Worker 自带完整 `login` 和模型执行能力。
- 最初 `qodercliAuth()` 报需要登录：桌面登录不自动等于运行时本地登录。已用内置正常登录完成授权。
- 初始化前 `daemon.getModels()` 返回空目录：初始化后返回 18 个，不能凭早期空列表断言账号不可用。
- Application SDK `qoder.application-sdk.v1` 的临时身份握手报 `SDK_CLIENT_UNAUTHORIZED`：仅说明该插件/调用方未获授权。插件路线已停止，与当前 Worker 路线无关；不要安装准备的旧插件。
- 旧 `getContextUsage().catch(() => null)`：丢失关键错误，且调用时机可能在迭代器结束之后；不要沿用这一判定。
- 官方客户端是否必须保持窗口打开：当前未关闭桌面做测试，暂不下结论；运行时生命周期与窗口生命周期需另行验证。

## 9. 官方参考与证据边界

[官方用量文档](https://docs.qoder.com/cli/sdk/cost-usage)区分账号额度、请求积分与会话累计积分，并说明上下文分类包含本地估算。本次核查未在该页面找到缓存 Token 的公开保证。计数清零与显示开关来自**本机随包代码**，不能当作官方公开稳定 API 承诺。

其他入口：[TypeScript API](https://docs.qoder.com/cli/sdk/references-typescript)、[认证](https://docs.qoder.com/cli/sdk/authentication)、[会话控制](https://docs.qoder.com/cli/sdk/session-control)。以当前安装版本和真实输出为准，不因在线文档新增接口就假定桌面随包 SDK 已支持。
