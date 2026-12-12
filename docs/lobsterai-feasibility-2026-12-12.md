# LobsterAI 后端接入可行性与本机验证报告（2026-12-12）

## 结论

可以作为 Cortex 的新增本机后端，建议标识 `lobsterai-client`。推荐连接 **LobsterAI 官方桌面进程自带的本机 Token Proxy**，不先走完整办公 Agent，也不另装 CLI。已实测模型流、公开思考摘要、工具调用与结果回传、图片识别、用量字段；只读积分和每日签到状态也已实测。当前尚未实现到 Cortex 生产代码。

**每日领取 POST 的契约已从当前安装包确认，但本次未提交领取**：当前账号 2026-12-12 已签到，`claimedToday=true`、`actions=[]`、`claimedCredits=100`。不能把这个状态说成此次探测领取成功；领取到账闭环需要下一次可领取日验证。缓存字段读取通过，但本次均为 0，不宣称正向缓存命中已经验证。

这条模型路径依赖正在运行、已登录的桌面进程。无需在桌面里发送消息来执行工具；模型由本机代理转发到官方云端，Cortex/OpenCode 负责工具执行。本次未关闭桌面端做存活试验，也未证明某个独立 CLI 可以在桌面关闭后使用会员登录态。

## 验证环境及证据

- 本机：macOS；安装包 `/Applications/LobsterAI.app`，Bundle ID `com.lobsterai.app`，版本 `2026.12.11`。版本仅记录现场，不应作为后续接入限制。
- 官方进程现场 PID `83157`，`lsof -a -p 83157 -d txt` 确认主程序为 `Contents/MacOS/LobsterAI`。
- 本机状态：`~/Library/Application Support/LobsterAI/dsh-profile/loopback-state.json`；现场 `tokenProxy=55324`、`compatProxy=55325`、`mcpBridge=55326`，均不是应硬编码的生产端口。本次只使用 Token Proxy。
- 账号状态：`~/Library/Application Support/LobsterAI/lobsterai.sqlite`，只读查询 `kv` 中 `auth_tokens`，仅内存使用 `accessToken`；未使用 `refreshToken`、未写回登录库、未读取其他客户端凭据。
- 官方开源仓库：https://github.com/netease-youdao/LobsterAI 。远端主线会变化，本报告的接口判断主要来自当前安装包与本机真实响应，不以第三方插件的描述代替验证。
- [脱敏实测证据](verification/2026-12-12-lobsterai-feasibility.json)。文件仅包含模型元数据、额度白名单、活动描述及合成测试结果，不含登录票据和账号身份。

## 已实测结果

| 项目 | 结果 | 证据或边界 |
| --- | --- | --- |
| 模型目录 | HTTP 200 / code 0，25 个模型 | 目录声明与真实调用资格分开；仅验证一个模型推理 |
| 本机鉴权 | 未带票据返回 401 | `invalid_proxy_token`；带票据请求成功 |
| 流式工具请求 | HTTP 200，正常结束 | `deepseek-flash` 返回 `cortex_echo({value:"OK"})`，约 485ms 首事件 / 738ms 完成；只是一次合成测试耗时 |
| 公开思考摘要 | 收到 `delta.reasoning_content` | 首轮 91 字符；不是所有模型内部推理的承诺 |
| 工具结果回传 | 返回 `OK` | 第二轮按原 tool call ID 回传内存 echo 结果，无本地文件或命令执行；约 604ms 完成 |
| 图片 | 识别自生成纯红色 PNG，返回 `Red` | `image_url` data URL，32×32；不是复杂 OCR/全部图片模型验收 |
| 非流式请求 | **仍返回 SSE** | 两次 `stream:false` 均遇到 SSE；第二次按实际响应聚合成功，约 791ms；Cortex 必须自行聚合 |
| Token | 有明确逐次用量 | 工具首轮输入 329 / 输出 61 / 总 390；后续输入 121 / 输出 2 / 总 123；图片输入 230 / 输出 37 / 总 267 |
| 缓存 | 字段存在，本次值 0 | `prompt_tokens_details.cached_tokens`；没有测出正向缓存命中 |
| 思考强度格式 | 安装包纯函数实测 | `off→off`、`high→high`、`xhigh→max` 的 options envelope；没有逐档真实推理对照 |
| 积分余额 | HTTP 200 / code 0 | 查询时 399.760084；新用户 299.760084、每日登录奖励 100。该数值是探测前快照，后续模型测试会消耗积分 |
| 每日签到 | slot、context 均 HTTP 200 / code 0 | 当天已领取 100；本次未重复提交 |

未验证：其他 24 个模型真实推理、正向缓存命中、并发与断流清理压力、桌面关闭后推理、Windows 运行、每日领取 POST 到账、全套 Responses/Anthropic 协议。不能仅凭通用代理代码或目录字段声明这些已通过。

## 关键发现

1. **不用调用完整 Agent。** 安装包有 DSH runtime（`@deepseek-ai/dsh`，现场 `0.2.2-rc.5`），但模型访问已有独立 HTTP 转发层。直接传入外部工具 schema，仅返回 tool_calls，可避开桌面 Agent 自己执行工具的问题。
2. **两类票据严格分开。** 本机模型请求只用 `proxyToken`；云端目录、余额及活动查询才需要当前账号 `accessToken`。本机票据不能当云端 Bearer，账号 Token 也不应作为 Cortex 调用密钥。
3. **本机代理处理官方云端登录刷新。** 当前源码有上游 401 后复用新 token / 调用官方刷新逻辑的分支，但本次未触发刷新。Cortex 的只读账号 helper 不自行续期；失效时返回登录提示，由客户端维护登录。
4. **不做虚拟会话缓存承诺。** 本机代理接收完整 messages 的无状态 HTTP 请求；给两轮相同的 `x-lobsterai-session` 不代表服务端保存了上下文。必须完整传递必要历史，不能因为 session ID 相同就丢历史。缓存来自上游实际命中及稳定前缀。
5. **官方请求行为有额外适配。** 当前 Token Proxy 对 Gemini 历史工具消息处理 thought signature；不能把这个静态发现当成 Gemini 已实测。优先复用官方代理，避免复制这些兼容分支。
6. **签到活动动态发现。** 不硬编码现场活动 ID。只接收每日 `daily_check_in` + `native_daily_check_in_v1` + `desktop_sidebar`；不自动执行 startup、邀请或重置权益活动。

## 后续接入

具体 URL、HTTP 方法、请求体、响应判据、Token 转换和 Cortex 文件落点见[接口契约与接入说明](lobsterai-integration-contract-2026-12-12.md)。本轮仅新增报告及脱敏证据；未注册后端、改映射、执行签到领取或重启现有服务。
