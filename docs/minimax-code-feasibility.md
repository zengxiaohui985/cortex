# Cortex：MiniMax Code 接入验证

> 2026-12-04 已按新版架构正式接入 `minimax-client`，当前行为见 [MiniMax Code 后端](minimax-code.md)，后续准则见 [后端接入准则](backend-integration.md)。下文保留接入前的探索与证据；其中后续工具往返、桌面关闭独立运行已完成，详见新接入记录。

验证日期：2026-12-04（Asia/Shanghai）。本阶段只验证接入条件，没有注册生产后端、修改 Cortex 运行配置或重启服务。

## 结论

可以按“Cortex → 官方 mcode CLI → MiniMax”接入。原版官方 CLI 已通过 M3.1-Flash 三轮对话、会话恢复、思考/文本事件和缓存统计验证，M3 默认参数调用也成功。

本机必须正确选择国际区，并让 Node CLI 使用现有 macOS 系统代理。此前 401 的主要原因是隔离校验漏配代理：直连国际域名后发生跨域跳转，标准重定向处理移除了 Authorization。修正校验环境后，无需修改官方包、鉴权头或令牌注入逻辑。

## 已验证范围

| 项目 | 实测结果 |
| --- | --- |
| 桌面端 | MiniMax Code 3.1.22；官方界面返回测试文本，显示 TTFT 2.8 秒、缓存命中 19% |
| 官方 CLI | `@minimax-ai/code@0.8.2`；npm 完整性信息保存在验证目录 |
| Node | 26.8.2，支持 `--use-env-proxy` |
| 登录来源 | 当前用户 `~/.minimax`；国际区 `en/prod` 已登录，国内区未登录 |
| 账户一致性 | CLI 返回的账户显示名与桌面一致；未导出姓名、邮箱或账号 ID |
| M3.1-Flash | 三轮均成功，约 6.43 / 5.82 / 6.12 秒，包含 CLI 启动和退出时间 |
| 会话 | 第二、三轮出现 `session.resumed`，会话标识一致；第二轮正确返回首轮要求记住的标记 |
| 思考输出 | 实际收到 `reasoning` 类型的独立内容增量 |
| 文本输出 | 实际收到 `agent_message` 内容增量；M3 短回答包含两段非空文本增量 |
| 缓存 | 三轮分别返回 256 / 2,560 / 3,328 个 cacheReadTokens |
| 原生工具 | lightweight 验证中未出现原生工具调用；该模式由官方定义为不装配工具上下文 |
| 模型切换 | `minimax/MiniMax-M3` 默认参数短回答成功，约 7.09 秒 |
| 强度覆盖 | M3 的 `--effort low` 被官方 CLI 在参数阶段拒绝，不能为它自动生成通用强度选项 |
| 会员账户 | 官方只读账户接口可查询会员状态、积分摘要和模型目录，无需自行导出 Token |

这些是小规模接入验证，不代表长期稳定性、并发能力或完整 OpenCode 开发任务已经验收。总耗时包含进程开销，不等于模型自身生成速度。

## 401 的证据与修正

未使用系统代理时，实际观察到：

1. `https://agent.minimax.io/v1/api/user/info` 带有 Authorization。
2. 服务返回 307，跳转至 `agent.minimaxi.com`。
3. 跳转后的请求不再带 Authorization，随后返回 401。

诊断只记录地址、响应码和头名称，从未记录头的值。

本机系统启用了 `127.0.0.1:7897` HTTP/HTTPS 代理。让原版 Node CLI 使用这一代理后，原国际域名的账号接口和模型接口均直接返回 200，实际回答成功。

验证曾临时尝试将隔离包的接口地址改为跳转目标，结果为 `invalid access token`，该方向已否定，修改已全部恢复。不能把跨区域域名直接替换作为生产解决办法。正确方案是保持官方地区、原域名与鉴权处理，使用正确网络出口。

当前验证调用参数示意：

```sh
CLI_ROOT=/private/tmp/cortex-minimax-validation-r_tj1fm4
HTTP_PROXY=http://127.0.0.1:7897 \
HTTPS_PROXY=http://127.0.0.1:7897 \
MAVIS_REGION=en \
node --use-env-proxy "$CLI_ROOT/node_modules/@minimax-ai/code/cli.js" \
  exec --mode lightweight --output-format stream-json "Reply only OK. Do not use tools."
```

代理地址应从实际环境读取或显式配置，不能在产品中固定为本机此次端口。临时安装目录可能被系统清理，正式接入时应固定官方版本和安装位置。以上参数只作用于当前子进程，不改变系统代理设置。

## Token 与缓存口径

0.8.2 实测的 `inputTokens` 不包含缓存读取，`totalTokens` 包含缓存读取。M3 调用还明确返回 `usageTotalIncludesCacheRead: true`。

第三轮原始用量：

```json
{
  "inputTokens": 1093,
  "outputTokens": 146,
  "cacheReadTokens": 3328,
  "totalTokens": 4567
}
```

转换为 Cortex/OpenCode 的口径应为：

- 输入用量：`1093 + 3328 = 4421`。
- 缓存读取：`3328`，已经包含在上述输入用量中。
- 输出用量：`146`。
- 总用量：`4567`。
- 缓存占比：`3328 / 4421 = 75.2771%`。

已使用当前 Cortex 的 `normalizeUsage` / `openAIUsage` 对三轮真实计数做离线校验。直接传入 MiniMax 原始计数会因总数不一致被拒绝，导致用量未知；转换后全部通过，能生成正确的 `prompt_tokens` 和 `cached_tokens`。正式适配必须增加专用转换，不能照搬其他后端。

缺失的缓存写入、思考 Token 计数保持未知。存在思考文本事件不等于拥有思考 Token 数量，不能通过字符长度估算。会话复用为缓存提供条件，命中结果仍以官方实际计数为准。

## 会员积分

官方 CLI 自身的只读运行库已验证可通过以下方法读取：

```js
runtime.adapter.getAccountStatus(undefined, {
  includeMembership: true,
  forceRefresh: true,
});
```

读取器只返回会员、积分与模型字段，不返回身份或凭据。该运行库位于 CLI 编译产物中，相关内部模块路径与导出名不属于稳定公共 SDK 契约，正式接入应使用单独 helper、锁定版本并在升级后重新验证。

实际数据来自官方库调用的接口：

- `/matrix/api/v1/user/get_user_extra_info`：个人工作区及会员信息。
- `/matrix/api/v1/commerce/get_membership_info`：会员与 `op_credit_summary`。

2026-12-04 02:10:58 的实时快照：

| 字段 | 原始值 |
| --- | --- |
| `total_remaining_amount` | `791.601` |
| `purchased_remaining_amount` | `0` |
| `free_remaining_amount` | `791.601` |
| `has_token_plan` | `false` |

总余额与已购、赠送分项一致。总额不能再与分项相加。旧字段 `opcredit_balance` 为 0，单独使用它会漏掉赠送积分；应优先采用 `op_credit_summary`。

已在 Mac 解锁后进入官方 Settings → Usage & model 页面完成对照：页面显示 `Credits 0 + 791`，并提示未订阅 M Plan；同期接口总余额 `791.601`、已购 `0`、赠送 `791.601`。已核查桌面格式化代码：界面按“已购 + 赠送”显示，并截去小数，因此两者一致。较早的 `0 + 396` 属于旧快照，不代表此次实时余额，也不是重复汇总证据。对照记录见 `desktop-ui-quota-comparison.json`。

当前账户未订阅 M Plan，因此没有验证付费账户的 5 小时、每周额度及重置时间。后续管理页应显示“MiniMax Code · 账号积分”，展示总余额、已购和赠送；只有接口提供付费窗口时才显示相应额度。

## 模型能力与接入安排

当前官方运行库目录返回：

| 模型 | 当前目录上下文 | 输出上限 | 本次调用 |
| --- | --- | --- | --- |
| MiniMax-M3.1-Flash | 512000 | 128000 | 已通过 |
| MiniMax-M3 | 512000 | 128000 | 默认参数已通过 |
| MiniMax-M4 | 400000 | 128000 | 桌面提示升级，未调用 |

目录中存在或标记 enabled 不等于当前账户有调用资格。桌面曾显示 512K/1M 上下文选项，1M 模式未实测，不能直接把所有映射写成 1M。思考强度也不能根据 ACP 的通用选项推断为每个模型都支持；M3 的 low 参数拒绝已经实测。

建议新增内置 `minimax-client`，沿用现有适配器机制，并保留当前动态 `openai:*` 提供商支持：

1. 官方 CLI 定位、版本/完整性核对、地区及网络配置检查；不要让 OpenCode 直接管理 MiniMax 登录凭据。
2. 通过 `exec --output-format stream-json` 映射思考、文本、结束和错误事件。第一轮创建 lightweight 会话，后续通过 `--session` 继续；恢复会话时省略创建模式参数。
3. 按调用密钥、OpenCode 会话及执行用途隔离后端会话。不同任务不共享上下文，沿用 Cortex 已有调度，不新增固定并发上限。
4. 使用 Cortex 既有外部工具协议，文件和命令继续由 OpenCode 执行。工具 JSON 往返须单独验收，不能把目前的纯文本验证算作工具调用验收。
5. 增加 MiniMax 用量转换和模型能力校验，拒绝已经确认不支持的参数；沿用当前资源保护策略。
6. 增加独立只读会员 helper，沿用额度缓存、并发合并及页面自动刷新；查询失败显示未知，不记为 0。

后续尚需验证：图片实际输入、Cortex 工具协议往返、取消/断线清理、并行任务隔离、长上下文与上游压缩、付费 M Plan 窗口，以及 Windows OpenCode 端到端任务。关闭桌面应用后的 CLI 调用也未做专门对照。

官方程序会写入自己的测试会话；验证脚本没有直接编辑桌面配置。测试窗口内观察到 config.yaml 元数据更新，未保存事前内容快照，因此没有逐项差异归因，也不能宣称该文件逐字节不变。Cortex 的运行配置和后端注册未改动，未安装全局 CLI，验证没有导出或另存账号 Token。

## 证据

脱敏 JSON 位于 `data/verification/minimax-cli-0.8.2/`，包括官方包信息、跳转诊断、系统代理对照、三轮调用、M3 选择/参数拒绝、原始积分字段和用量转换校验。未保存原始对话、思考正文、鉴权头值或真实会话 ID。

官方参考：[MiniMax Code](https://github.com/MiniMax-AI/minimax-code)、[官方 SDK](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/code-sdk/README.md)、[安装与账号数据](https://github.com/MiniMax-AI/minimax-code/blob/main/docs/installation.md)。以上实测结果只适用于记录中的版本和本机环境。
