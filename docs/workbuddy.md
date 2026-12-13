# WorkBuddy 后端（0.5.2）

Cortex 使用用户安装的 WorkBuddy 官方 Electron 和随附 CLI，通过 ACP HTTP 流式协议调用模型。2026-12-04 增加经明确授权的独立初始化方式（见文末），不再依赖桌面侧 sidecar 已被唤醒；未启用此授权时仍保留原 sidecar v6 接入。不依赖 antigravity-workbuddy-bridge，不把用户的桌面任务交给本机执行。

> Windows 5.12.3 的模型目录、初始化失败阶段和验收步骤见 [Windows 客户端稳定性修复](windows-reliability-2026-12-13.md)。下方早期实测记录针对 macOS。

## 登录与进程

实测运行版本 WorkBuddy 5.8.3，内置 CLI 2.161.0。主应用目录可能仍是旧版本，因此根据同用户 sidecar 进程的实际应用路径定位 CLI；校验 Bundle ID、PID、Unix socket 归属。当前支持 macOS、默认 ~/.workbuddy 和已验证 sidecar v6。客户端关闭、未登录或协议变化时明确失败。

模型执行器的账号初始化由官方 sidecar 直接交给官方 CLI，模型路径不读取账号 Token、登录存储或加密密钥，不从进程环境提取凭据。新增积分查询路径见下文：隔离查询进程通过官方账户模块读取登录态，不将登录态返回主服务。运行元数据仅使用 PID、版本、控制 socket 标识。每个专用 HTTP 实例的密码由 Aether 新生成、只存内存，且只监听 127.0.0.1，不发送给 OpenCode。官方运行时自己的日志行为与 Aether 元数据日志是两套机制。

每个模型请求独立启动运行进程、ACP 连接和会话，不复用用户的桌面会话。没有额外并发数量上限。正常结束、异常及取消后仅清理本次 aether-* 执行器，确认进程退出后释放；退出未确认时进入隔离状态，不把发送终止请求当成退出成功。账号目录查询使用独立的短期执行器，不发起推理；结果内存缓存 60 秒、并行查询合并。专用 CLI 使用当前桌面发布的 ~/.workbuddy/cache/acc-product-config-v3.json，并设置 CODEBUDDY_DISABLE_PRODUCT_CACHE=1，禁止旧 CLI 磁盘快照覆盖当前模型目录，也不写回用户产品缓存。该文件只把路径交给官方子进程，不复制原始产品配置到工程或日志。

## 工具和内容

使用 --tools 空列表、严格空 MCP、空用户/项目配置来源、disableAllHooks、空临时工作目录及 --no-session-persistence。没有启用跳过权限。ACP 不声明文件和终端能力，收到原生工具事件或反向权限/工具请求时中止。

OpenCode 工具使用 Aether 已有文本兼容协议，完整 JSON、Schema、工具 ID 和历史账本校验通过后再交给 OpenCode 执行。工具结果按原有机制续接；文件/Shell 操作由 OpenCode 所在设备执行。未结束、断流、超时、已有输出时不重放模型请求；现有网关对已结束且未释放输出的特定工具格式错误仍可纠正一次，不重复执行客户端工具。

正文和上游公开的 agent_thought_chunk 可流式转发为 content / reasoning_content；不补写思考内容、不读取加密字段。图片使用 ACP image 块，保留原始 MIME 和 Base64，不读取 Mac 文件或远程 URL。未支持 detail 强度覆盖。reasoning_effort 暂不开放，使用客户端默认思考设置，生成的 OpenCode 配置禁用自动猜测的档位。

## 模型和容量

管理台新增 WorkBuddy 后端，账号模型目录动态加载。排除 Auto、fast-model/balanced-model/deep-model 自动档位和 custom-* 自定义代理模型，避免把 Aether 的调用转回其他代理或自动选择不同真实模型。选择模型后必须收到官方 currentValue 原值确认，才发起推理。

上下文使用 ACP 当前目录 maxInputTokens；输出上限使用相同模型的当前桌面导出配置 中明确的 maxOutputTokens。任一缺失不猜测容量。新目录模型即使没有本地输出容量也可显示，不继承其他模型规格。

当前具体型号共 16 个：Hy4、Hy4 flash（免费和标准两个官方 ID）、DeepSeek-V4.1-Flash、GLM-5.4、GLM-5.3、GLM-5.3-Flash、GLM-5.2、Space-Bunny、MiniMax-M3.1-Flash、Kimi-K3.1-Pro、Kimi-K3、Kimi-K2.8-Preview、DeepSeek-V4-Pro、Step-5、Xiaomi MiMo-V2.6-Pro。模型名称及 ID 均来自当前桌面发布目录与 ACP 交集，不按界面名称猜 ID。Kimi-K3 当前 ID 为 kimi-k3-1。

默认调用名称：

| 调用名称 | 真实模型 | 当前上下文 / 输出上限 |
| --- | --- | --- |
| workbuddy-glm-5.4 | glm-5.4 | 1000000 / 32768 |
| workbuddy-glm-5.3-flash | glm-5.3-flash | 1000000 / 131072 |
| workbuddy-deepseek-v4-pro | deepseek-v4-pro | 1000000 / 128000 |

GLM-5.3-Flash 已真实验证文本、图片、思考和客户端工具；GLM-5.4 与 DeepSeek-V4-Pro 已验证文本、思考和用量。其余型号及未实测的能力仍为官方目录声明，不宣称已逐个测试。

0.5.0 的目录修正：此前错误使用了安装包静态 product.json，且没有禁用 CLI 产品磁盘缓存，因而把旧的八个型号误认为桌面当前目录。其认证和流式调用验证仍然有效，但旧型号列表不能作为当前桌面目录的证据。0.5.1 改为当前桌面导出配置，并校验 ACP 返回的具体型号必须属于该配置的 cli.models；不一致时明确拒绝。旧默认别名 workbuddy-glm-5.0-turbo 和 workbuddy-glm-5v-turbo 在未被用户修改时撤除，不会改成偷偷指向新型号。

现有 Codex、Antigravity、PhanthyWork 映射不覆盖。

## 用量与限制

只读取 usage_update._meta.usage 的 prompt_tokens、completion_tokens、total_tokens、prompt_tokens_details.cached_tokens、cache_creation_input_tokens 和思考计数。按 messageId 去重，再累计不同消息。usage_update.used 是上下文占用，不能作为输入消耗；积分 cost 也不换算成 Token。缓存已包含在 prompt_tokens，思考已包含在 completion_tokens。缺失保持未知。

0.5.2 在“概览 → 会员额度”新增 WorkBuddy 账号积分，显示剩余积分、积分总额、已使用积分，以及官方提供的积分刷新时间。数据直接使用官方 AuthService.getAccountUsage 的 usageLeft/usageTotal/usageUsed，不以请求 cost、模型倍率或 Token 推算余额，也不把多个积分包重复累计。

积分查询通过已验证的同用户 sidecar v6 启动 Aether 自有短期查询子进程，运行于官方 Electron。sidecar 的 v1 引导直接交给该子进程，经 sessionId、随机 token、PID、版本及大小校验后由官方凭据保护模块配置；主服务不接触引导内容。查询子进程调用当前安装包的官方 FileAuthenticationStorage.restore 和 AuthService.getAccountUsage，登录态仅留在该进程内存中。关闭存储迁移、旧登录迁移、监听及自动刷新登录；不调用签到、领积分、支付或模型方法，不修改官方程序或登录文件。

个人账户官方逻辑会读取 resource-summary、paid-packages 与 free-packages，任何一个来源失败就整体失败，避免显示不完整积分。企业账户沿用官方 get-enterprise-user-usage 及明确的 unlimited 标记。返回主服务前只保留积分数字和时间，移除账号、Token、套餐原始数据与支付信息；主服务再次按字段白名单解析。只监听 127.0.0.1、使用临时密码，提供两个只读路径（health 和 account/credits），不开放任意 RPC/HTTP 转发。查询完毕立即终止自己的子进程，并设 45 秒兜底退出。

这是对安装包内部账户模块的适配，当前仅验证 WorkBuddy 5.8.3、中国站 https://www.workbuddy.cn 与 sidecar v6。版本、字段、认证或来源不匹配时明确显示不可用，不回退读取原始 Token，不启用调试口，不关闭加密。客户端升级后需重新验证适配。余额小数按官方值保留，界面显示两位；刷新时间是官方所选套餐积分的刷新时间，不代表全部积分同一天到期。

沿用既有每分钟自动刷新、成功缓存 60 秒、并行查询合并、手动刷新 5 秒冷却机制。页面隐藏或离开概览时暂停自动刷新。失败显示暂时无法读取，未知值保持未知，不冒充 0。积分接口仍仅供本机管理端读取，OpenCode 调用密钥无权访问。已有三个客户端的会员额度查询不变。

本后端属于客户端协议适配；后续客户端升级可能改变内部 sidecar 行为，需要重新验证。请求参数兼容政策沿用 Aether，未实际应用的输出预算、采样参数仍会在响应和日志中标明，不能把客户端参考输出容量当作本轮实际设置。

## 验证

真实客户端验证：GLM-5.3-Flash 的图片识别、两轮外部工具调用、公开思考、Token 与禁用本机工具的随机文件探针；GLM-5.4 和 DeepSeek-V4-Pro 的真实短文本、思考和用量。测试结果均记录真实模型 ID，不通过模型自报身份判断型号。

新增 workbuddy.test.ts 覆盖目录与未知容量、Auto/自定义代理排除、用量口径、隔离启动参数、端点校验、图片原文传递、模型选择确认、断流无重放、跨会话事件、原生工具拦截和两轮账本接续。

check:opencode-workbuddy 使用安装的 OpenCode 及合成 ACP 后端，真实读取本次创建的临时文件、回传结果，并核对 OpenCode 数据库中的输入和缓存计数。完整发布验收为 verify:release，不调用云模型。真实结果保存在 data/workbuddy-runtime-check.json；完整验收保存 data/release-verification.json。

## 使用

WorkBuddy 保持运行并登录。在“模型管理 → 添加模型”中选择 WorkBuddy，再选择真实模型和公开调用名称。OpenCode 仍连接 Aether，使用同一调用密钥，不需要 WorkBuddy 插件或 WorkBuddy 账号凭据。新增模型配置片段见 data/downloads/opencode-workbuddy-models.json，合并到现有 Aether provider.models 下。


## 2026-12-04：桌面冷启动与模型目录

WorkBuddy 5.8.3 的官方后台代码已移除启动阶段的 Hosted CLI 预热，改为按需初始化。Cortex 原接入要求 sidecar.pid 已存在，导致桌面端已打开时也无法浏览模型。实测曾在打开已有任务、点击输入框后生成 sidecar，并读取到 17 个具体模型；第二次重开复测没有复现，因此“点击输入框一定能唤醒 sidecar”已撤回，不能作为可靠使用步骤。

官方日志显示，输入框交互可以触发独立的 CBC 预热进程及激活流程，这条路径不必然启动 Cortex 当前依赖的共享 sidecar。也就是说，桌面客户端能运行任务，不等于它已提供 Cortex 所需的控制连接。这是现有接入依赖的问题，不能靠让用户反复重开、重登或改模型映射解决。

Cortex 现在区分“客户端未打开”和“已打开但后台模型服务尚未就绪”。只读取进程 PID、父 PID、UID 和可执行程序名称；校验实际运行包（包括官方更新暂存目录）的 Bundle ID、版本、主进程持有的本机探测端口及官方 `/workbuddy/probe` 响应，不读取命令行、进程环境或登录凭据。没有 sidecar.pid 时才判断为待启动；损坏、过期、权限或协议不符的现有运行端点仍按不可用处理。

后台服务未就绪时，管理台可以先从当前版本、当前用户拥有的官方桌面导出配置读取 CLI 具体模型目录，排除自动档位、自定义代理和其他 Agent 专用模型；输入输出容量和能力仅保留官方明确声明。该来源标为 `desktop_export`，不是 ACP 验证结果，更不代表登录、额度或后台服务已就绪。调用前仍单独校验 sidecar 和模型选择，未就绪时不发送推理。待启动的目录和预检最多缓存 2 秒，激活后可迅速重新检查；并行目录读取合并。模型数量动态读取，不固定在代码中。

真实冷启动验证：sidecar.pid 不存在时读取到 17 个模型；读取之后 sidecar 仍未生成，预检保持 `workbuddy_runtime_dormant`，未发送模型消息。证据见 `data/verification/workbuddy-cold-start.json`。这仅验证目录和状态改进，尚未解决自动初始化。

额外验证了直接启动安装包内的官方 CLI（无 sidecar）：HTTP 健康、ACP 初始化、会话和模型选择成功，但短文本请求返回 `stopReason: refusal`，官方 `_meta["codebuddy.ai/errorMessage"]` 分类为 `auth`、内容为 `Authentication required`。因此独立 CLI 启动不能证明可以复用桌面登录，未加入生产回退，也没有关闭加密或读取登录 Token。三次短提示校验均未完成模型回答；`usage_update` 事件本身也不能证明上游推理成功或提供了完整 Token。

后续候选 WBIPC 已在用户明确授权下完成本机握手与接口说明查询，见下一节。票据仅用于内存中的本机连接，没有写入 Cortex 配置或任何记录；生产模型和额度路径尚未切换到 WBIPC。

会员积分查询仍依赖已启动的官方 sidecar；未就绪时不将未知额度记成 0。本次没有发送桌面聊天、读取云端登录 Token、提取解密密钥或修改官方程序。


## 2026-12-04：WBIPC 本机只读实测

本节记录前期探测结论；后续已通过下一节的官方独立初始化解决冷启动问题。

本次用户明确授权读取 `~/.workbuddy/wbipc/endpoint.json` 中的本机连接票据，仅用于连接经过 PID、路径和用户归属校验的官方 Unix socket，并完成握手及只读能力查询。该授权不包含执行管道中的模型、HTTP 转发、会员权益检查或其他业务方法。本次查询没有调用任何管道业务方法，也没有请求远端 API、读取云端登录 Token、修改客户端或发送模型消息。

WorkBuddy 5.8.3 实测结果：官方主进程通过实际运行包的 Bundle ID、版本及自身持有的本机探测端口校验；票据文件为同用户普通文件且无组/其他用户权限；socket 位于同用户官方运行目录，其监听进程为当前官方主进程的子进程。HMAC 双向证明和协议版本 1 握手均通过。只保存接口名称及验证结论，不保存票据、证明、连接 epoch、账号或登录数据。脱敏证据见 `data/verification/workbuddy-wbipc.json`。

通过 `broker/ListPipes` 与 `broker/GetPipe` 得到当前公开接口：

| 管道 | 方法 | 用途 |
| --- | --- | --- |
| `wb.entitlement` | `subscription.check` | 会员权益/资源准入检查，不是积分余额或模型会话 API |
| `wb.request` | `http.fetch` | 由官方进程向其配置的后端转发 HTTP 请求 |
| `wb.wecom-a2a` | `authorize` | 企业微信 A2A 工具授权检查，不是 WorkBuddy 账号登录接口 |

当前接口列表中没有 `warmup`、启动 sidecar、创建 CLI 进程或 ACP 会话控制方法。只读查询完成后 `sidecar.pid` 仍不存在。因此，这次验证不能解决自动初始化；成功连接 WBIPC 也不能视为模型调用成功。

`http.fetch` 的下列限制来自当前安装包 `main/server.js` 中的 `createWbRequestPipe`、`readBodyCapped`、`buildUrl` 与 `resolveBackendAuthFromHost`，属于已安装代码核对，不是远端调用实测：

- 方法类型为 `call`。上游响应完整读入内存后以 `body_b64` 一次性返回；不提供增量 SSE 转发。
- 上游请求超时固定为 50,000 毫秒，响应正文上限固定为 655,360 字节（640 KiB）。这些是官方本机接口的限制，不是 Cortex 增加的限制；此次未修改。
- 目标固定到官方进程配置的后端，同源路径校验拒绝外部 origin。调用者仅可传 `content-type` 和 `accept` 请求头；账号鉴权由官方进程追加，不会通过接口说明返回给 Cortex。
- 本次没有执行 `http.fetch`，尚不能声明其支持模型推理、图片、缓存、用量或会话续接。即使远端模型接口能调用，这个完整缓冲、50 秒超时和 640 KiB 上限的通道也不能直接替代目前要求的流式模型传输，仍需独立设计和验证。

结论：WBIPC 本机连接已验证成立；自动模型服务初始化仍未解决。生产服务继续使用已验证的 sidecar 路径，没有因本次只读探索增加账号读取权限或引入新的模型回退。


## 2026-12-04：独立执行器初始化修复

已找到并实测成功的启动路径：在用户安装的官方 Electron 专用子进程中加载 `electron_browser_workbuddy_storage` 原生模块，经官方 `app-lifetime-job.js` 的构建材料解析和既有 keyblob 只读加载，建立当前官方构建使用的 `fields` 加密初始化。初始化材料通过私有 Unix socket 直接交给自己启动的官方 CLI，采用官方 v1 引导格式并绑定随机 token、sessionId、CLI PID。Cortex 主服务只接收 CLI PID、端口和成功状态，不接收加密材料或云端登录 Token。

用户已明确授权这条初始化路径用于 Cortex 专用模型执行器和积分查询。启用开关为 `CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT=1`；未授权/未启用时不会调用原生 getter。官方程序仍由用户自行安装、登录和更新，不复制、下载安装或修改官方运行时。

本次修复的关键是：Cortex 自己负责专用执行器的完整初始化和清理。启用后不读取、不等待、不创建桌面端的 `sidecar.pid`，也不占用或重启用户的桌面会话。模型继续使用既有 ACP SSE、工具禁用设置、图片块、公开思考摘要、Token 转换和会话复用逻辑，没有改成受 50 秒/640 KiB 限制的 WBIPC HTTP 转发。

`workbuddy-bootstrap-helper.cjs` 不限定 WorkBuddy 发行版本，不再比对固定发行文件 SHA-256；通过 macOS 严格签名验证检查腾讯官方应用身份（Bundle ID 与签名团队），并检查实际所需模块和本机初始化接口。协议或接口不兼容时停止该次调用。它只读已有 keyblob，明确传入 `createIfMissing:false`。自有 CLI 和积分子进程经 macOS `sandbox-exec` 运行，禁止改写 keyblob 与官方登录存储；已用临时假登录文件验证系统拒绝写入。初始化器不创建/迁移/修改登录或密钥文件，不关闭加密。积分仍调用原有只读账户 helper，返回字段白名单不变。

独立模型与积分进程会使用相同的官方 Electron 可执行文件，因此主进程发现改为：在同用户官方应用候选中，按实际持有官方本机探测端口的进程定位桌面端，再核对 Bundle ID、版本及探测响应。不会把 Cortex 自己的 helper 误认为第二个桌面应用，模型运行期间也可以正常查询积分。

每个执行器只监听自己的密码保护回环端点，工作区为空的私有临时目录，启动控制 socket 位于该目录且使用当前用户权限。关闭时先请求正常结束，再对自己创建的进程组进行超时终止，并确认整个进程组退出；未确认时沿用隔离等待，不把“已发终止信号”当成退出成功。执行器停止后删除自己的临时目录，不触碰官方桌面会话或 sidecar。

首次原型实测：无桌面 sidecar、未发送桌面聊天时，官方 CLI 返回 `OK`，并提供公开思考事件与用量。完整适配器的两轮会话、缓存、积分与清理验证记录在 `data/verification/workbuddy-independent-startup.json`。只按实际结果记录缓存计数，不保证每轮命中缓存。已验证前提仍为 macOS、运行并登录的 WorkBuddy 5.8.3；没有承诺关闭桌面客户端后的运行能力。


最终上线验证已完成：`data/verification/workbuddy-independent-deployment.json` 记录生产管理 API 返回 17 个 ACP 模型、就绪状态 `ready`、积分状态 `available`，同时桌面 `sidecar.pid` 仍不存在。真实 OpenCode 通过 Cortex 调用 GLM-5.3-Flash，完成临时文件读取及工具结果回传；两个模型轮次复用一个执行器和一个 ACP 会话，OpenCode 正确记录非零输入/输出和思考 Token。该短测试的缓存读取为 0，未伪报缓存命中；证据见 `workbuddy-independent-opencode.json`。完整发布验证为 321 项回归全部通过、17 项发布检查通过。现有调用名称、路由、密钥和 Windows OpenCode 配置不变。
