# Qoder 后端

Qoder 已作为 Cortex 的 `qoder-client` 后端接入。使用桌面安装包随附的官方 Agent SDK 和 Worker，不依赖旧的 Application SDK 插件，也不安装独立 CLI。当前验证版本为桌面 0.6.1、SDK 1.0.62-alpha.14、Worker 1.1.96-hotfix.10。

## 使用方式

管理端「模型管理」的后端选择、模型列表、筛选和路由策略均包含 Qoder。模型目录来自当前账号的官方运行时，当前返回 18 个模型。显示名称与实际 modelId 分开保存。

本机新增两个入口，保留其他既有映射：

| 调用名称 | 官方模型 ID | 模型 |
| --- | --- | --- |
| qoder-auto | auto | Qoder Auto |
| qoder-glm-5.3-flash | gfmodel | GLM-5.3-Flash |

客户端继续使用现有 Cortex 地址和调用密钥。在管理端「接入配置」中复制新的模型配置，或将上述模型添加到现有 provider.models。无需更换 provider 或密钥。思考强度目前采用 Qoder 官方默认设置，不应为这些模型添加 reasoning-effort 档位。

## 会话与工具

- 同一客户端对话、同一模型、同一工作类型、未改写的历史可以复用原会话，并只追加新的历史。模型、工具定义或历史变化时建立新会话。
- 只有带明确对话标识的请求才复用历史。沿用平台已有的 `x-gateway-client-session-id` / `x-session-id` 约定，身份由调用密钥所属方隔离。没有标识的请求独立执行。
- 每个会话拥有自己的官方运行时；不会接管桌面已有聊天。一个会话的取消或失败不会通过共享运行时终止其他会话。没有新增“最多两个请求”的并发限制。
- 空闲会话在 15 分钟后回收，这是本地资源清理策略，不是 Qoder 官方额度；活动请求不会因这个空闲计时被回收。
- Qoder 的文件、Shell、技能、插件和 MCP 工具关闭，并拒绝意外的原生工具调用。工具通过 Cortex 现有协议返回，由 OpenCode 执行。
- 图片按官方目录的 `isVl` 能力标记处理；Auto 和 GLM-5.3-Flash 已完成实际识别测试。PDF、音频、视频二进制暂不开放。

## Token 和缓存

创建 Worker 时启用 `QODER_EXPOSE_TOKEN_USAGE=1`。从 `message_delta.usage` 和最终 `result.usage` 获取输入、输出与缓存读取计数。assistant 消息仍可能为 0，因此不会用它覆盖最终用量，也不会将流末尾与 result 重复相加。

输入计数直接使用运行时返回值，不把缓存读取再次叠加进去。缓存写入字段只有取得正值时才记录；当前的默认零不能证明上游提供了完整写入统计。积分与 Token 保持独立，不用积分估算 Token。

缓存命中取决于上游，不保证每个请求都有。实测简单连续会话与 Auto 图片请求返回过正值缓存；完整 OpenCode 工具验证的两轮返回缓存读取 0，平台和 OpenCode 如实保存了这个结果。

模型上下文使用官方目录当前默认窗口与最大输入的较小值，避免把可选 1M 容量误当作已启用 1M。输出上限未由目录提供，在管理端显示「官方未提供」。OpenCode 1.x 的 `limit.output` 是必填字段，因此生成配置保留 0 作为未声明值；真实工具往返已验证可以正常回答。

## 会员额度

「会员额度」统一使用一张 **Qoder · 账号积分** 卡片，读取官方 `getUsageInfo()`，主区汇总可用积分、总额和已用积分，卡片内保留分类明细：

- 套餐积分：总额、已用、剩余及官方提供的套餐到期时间。
- 加购积分：总额、已用和剩余；没有加购数据时不创建该卡片。
- 组织积分：官方提供时单独展示。

前端将同一账号中已提供的各类官方积分汇总到一张卡片，并列出套餐、加购及可用组织额度的明细；后端保留原始分项数据。任一分项数值缺失时，对应汇总项显示未提供，不把缺失当作零。时间使用官方套餐到期值，不将其伪装成额度重置时间。额度沿用现有每分钟自动刷新机制和手动刷新；只查询账户，不发送模型消息，不消耗推理积分。缺失数据不替换为零，不向管理接口返回用户 ID、邮箱或登录凭据。

## 安装与生命周期

2026-12-04 起，由用户安装的 `Qoder.app/Contents/MacOS/Qoder` 以官方 Electron 的 Node 模式，直接加载同一安装包 `app.asar` 中的 SDK，Worker 仍从安装包的 `app.asar.unpacked` 启动。Cortex 的 helper 仅处理消息转发和资源回收，不复制或解包官方 SDK，不下载或安装 CLI。旧 `data/runtime/qoder-sdk/` 缓存已撤销使用并移入回收站。

在「客户端与渠道」中可指定 `Qoder.app` 路径，或设置 `GATEWAY_QODER_APP`。当前适配器支持 macOS；它实际复用桌面安装包，不将单独的 `qodercli` 发现结果当作已接通桌面 SDK。

认证使用官方 SDK 的 `qodercliAuth()`。桌面已有登录不保证运行时已有认证；本机已通过随包 Worker 的正常 `login` 成功授权。若失效，按 [排查交接](qoder-token-usage-handoff.md) 中的官方登录命令重新授权，不手动读取令牌或授权数据库。

关闭和取消时只回收 Cortex 自己创建的 Query、Worker 和临时工作目录，不退出用户的 Qoder 桌面。桌面窗口关闭后的认证与运行行为未单独验证，不据此承诺客户端可以卸载或关闭。

## 验证

```sh
npm run check:opencode-qoder
npm run check:opencode-qoder -- --live
npm run verify:release
```

默认 OpenCode 检查使用隔离的模拟后端及临时文件，不消耗云端额度；`--live` 真正调用 Qoder，验证客户端读文件、返回精确内容、同会话复用、Token/缓存传递与会员额度。完整发布回归包含新增的 Qoder 检查及既有后端的协议、超时、断线和慢请求检查。

本次实测材料：

- `data/qoder-deployment.json`：正式 18870 服务的模型目录、两个就绪映射、会员额度、流式计数及发布状态。
- `data/qoder-quota-card-check.json`：正式账户数据与页面实际渲染，验证单张账号积分卡片、汇总余额和分类明细。
- `data/qoder-live-check.json`：真实 OpenCode 工具往返、用量入库、同会话与额度结果。
- `data/qoder-image-check.json`：Auto / GLM 的合成红蓝图片识别。
- `data/release-verification.json`：与源码指纹匹配的完整回归结果。
- [Token 开关的原始对照](qoder-token-usage-live-test.md)。

实现文件：`packages/backend-adapters/qoder-sdk.ts`、`qoder-client.ts`、`qoder.ts`；额度映射在 `packages/core/quota.ts`，通过现有会员额度接口与管理端展示。

本次安装边界调整已通过真实 OpenCode 工具往返、同会话复用、Token/缓存计数透传及额度查询。两轮缓存读取实测均为 0，按真实计数记录，不据此承诺必然命中缓存。

## 每日签到

2026-12-11 起，Cortex「签到管理」包含 Qoder，和模型调用/会员额度分开处理。当前用户已明确授权每日签到，已实测领取 100 Credits，并开启每天北京时间 10:00 自动签到。其他安装的默认开关仍为关闭，需独立授权，不因新增平台自动开启。

签到使用现有 CLI 登录记录中的当前账号，通过安装包官方 WASM 在隔离进程内解密；活动查询沿用真实桌面机器 ID、当前安装版本、官方桌面设备身份助手。CLI 身份参数不一定获得桌面每日活动，本机已确认桌面上下文可以。令牌及设备身份只在该进程内使用，不返回主服务，不显示或另存，不修改登录记录。

只允许官方每日 100 Credits 活动：匹配官方活动说明链接、每日标题、一天领取窗口及 10:00 开放时间。领取前确认账号和窗口不变，领取后查询同一活动为已领取才确认成功；其他活动不执行。到账金额来自领取响应，不用余额差或预期奖励推算，到期时刻没有精确数据则留空。Qoder 使用每天 10:00 切换的活动 ID 参与防重复标识，不按午夜错误重置领取。

实现为 `qoder-checkin-auth.mjs`、`qoder-checkin.mjs` 和 `qoder-checkin-helper.mjs`。授权开关为 `CORTEX_QODER_CHECKIN=1`，同时仍需签到管理中的平台开关。不下载安装 CLI，不复制官方运行时，不设置客户端版本白名单。当前支持 macOS 上已安装的国际版 Qoder 桌面运行时；客户端升级改变模块或接口结构时会明确停止并提示兼容问题。
