# Qoder 内置运行时接入验证

验证日期：2026-12-03（Asia/Shanghai）。平台：Cortex。验证对象：本机 Qoder 桌面 0.6.1、随包 Agent SDK 1.0.62-alpha.14、Worker 1.1.96-hotfix.10。

## 结论

新的接入方向已通过真实模型调用验证：使用 Qoder 桌面安装包自带的 Agent SDK 和 Worker，经官方 `login` 流程授权后，可以启动官方运行时、指定模型、接收流式输出，并连续复用同一个会话。无需安装插件或独立 CLI。

这次启动的是由探测程序管理的独立官方 Worker，不是附着到桌面窗口已经打开的聊天。桌面已有登录并未自动让 `qodercliAuth()` 可用；调用内置 Worker 的官方 `login` 后，运行时认证成功。没有读取或复制桌面登录令牌、其他插件私钥，也没有修改授权数据库。

后续已完成 Cortex 生产接入并重启生效，包含 OpenCode 工具往返、图片、Token/缓存和会员额度验证，见 [Qoder 后端](qoder.md)。本文保留最初可行性实验的过程与数值。

## 真实调用结果

每个模型使用一个持续存在的 Query，依次发送两条合成消息：第一条记住随机标记并回答 READY；第二条只要求回忆标记，不重新提供该标记。两个模型都正确回忆，且每组只有一个会话 ID。

| 模型 | 官方 modelId | 首轮正文首段 | 次轮正文首段 | 两轮总耗时分别 | 同会话回忆 | 上游思考内容 |
| --- | --- | --- | --- | --- | --- | --- |
| Auto | auto | 1.174 秒 | 0.819 秒 | 1.524 / 1.064 秒 | 通过 | 本次未返回 |
| GLM-5.3-Flash | gfmodel | 2.836 秒 | 2.243 秒 | 3.211 / 2.544 秒 | 通过 | 两轮均返回 |

正文首段时间从提交该轮输入开始计时，不包含首次启动和登录耗时，也不是思考内容首段时间。以上为各两次小消息的现场结果，不代表长任务性能承诺。

测试关闭原生工具、技能、插件及 MCP，并对工具授权一律拒绝；实际工具调用数为 0。GLM 思考只记录存在性和字符数量，没有保存思考正文。图片输入、工具调用协议转换、并发、断线恢复及长会话压缩尚未验证。

## 模型目录

初始化后官方运行时返回 18 个模型。生产适配应保存真实 modelId，对外别名由 Cortex 独立管理，不能直接把显示名称作为上游 ID。

| 显示名称 | modelId |
| --- | --- |
| Auto | auto |
| Ultimate | ultimate |
| Fast | fast |
| Efficient | efficient |
| Sonus | smodel |
| Cantus | cmodel |
| Qwen4-Max | qmodel_latest |
| Qwen3.8-Max | qmodel_38max |
| Qwen3.8-Flash | qfmodel |
| Step-5 | jmodel |
| Kimi-K3.1-Pro | kmodel_latest |
| Kimi-K2.8-Preview | kmodel |
| GLM-5.4 | gmodel_latest |
| GLM-5.3 | gmodel |
| GLM-5.3-Flash | gfmodel |
| DeepSeek-V4-Pro | dmodel |
| DeepSeek-Flash | dfmodel |
| MiniMax-M3.1-Flash | mmodel |

只有 Auto 和 gfmodel 做了本次真实推理测试，其余仅验证能从模型目录读取。初始化前 `daemon.getModels()` 曾返回空数组；初始化后的目录才完整，不能将前者当作账号没有模型权限。

## 用量、积分和缓存的边界

后续已实测 `QODER_EXPOSE_TOKEN_USAGE=1`：GLM 和 Auto 的 message_delta/result 返回非零输入、输出与缓存读取 Token，assistant 用量仍为 0。数值与统计口径见 [Token 显示开关实测](qoder-token-usage-live-test.md)；接口与复现命令见 [排查交接](qoder-token-usage-handoff.md)。

- 运行时可以返回账号额度和套餐额度；本次只验证接口可用，没有保存账号身份或具体余额。
- 推理结果返回了非零积分。两轮结束时 Auto 会话累计为 0.06248321485714285，GLM 会话累计为 0.07348277485714286。`total_credits` 及本次 `modelUsage.credits` 是会话累计读数，不能把每轮读数再相加；跨轮统计须按会话取增量或保存最新累计值。
- 首次未启用 Token 显示时计数均为 0；后续启用开关后，两个模型均从 message_delta/result 返回非零输入、输出和缓存读取 Token。assistant 消息仍为 0，不能用它覆盖最终结果；模型窗口元数据仍为 0。缓存写入的零值尚不能证明统计覆盖完整。
- `getContextUsage()` 已在 Query 存活时复测成功，能返回占用百分比；原脚本隐藏异常的空结果不足以判定接口不可用。百分比不能用于反推精确 Token，模型真实上下文上限仍需单独核实。
- 同一会话连续回复与正值缓存读取都已验证：开启组 GLM 第二轮读取 3520 Token，Auto 第二轮读取 3072 Token。缓存写入覆盖性、输入包含关系和百分比口径仍需明确，不能将缺失统计当作零。

## 正确的启动方式

官方 Worker 路径：

```text
/Applications/Qoder.app/Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs
```

内置运行时提供正常的 `login` 命令，可通过 Node 执行该文件并传入 `login`。认证使用官方 SDK 的 `qodercliAuth()`，不手动读取凭据。

启动时必须先显式调用 `startDaemon()`，设置 `launchMode: 'worker'` 和 `pathToQoderWorkerRuntime`，再将得到的 daemon 传入 `query({ options: { daemon, ... } })`。仅把 Worker 路径放在 Query options 中，本次版本仍会默认尝试寻找外部 `qodercli`，导致 ENOENT。

探测使用从已安装桌面包中临时提取的 SDK 及其随包依赖，没有下载或安装独立 CLI。临时提取目录不适合作为生产依赖；接入实现仍需设计受控的 SDK 装载与版本检查。

## 建议的 Cortex 接入方式

1. 新增 Qoder 适配器，显式启动桌面随包运行时，使用官方认证和官方模型目录。
2. 为每个 Cortex 对话维持独立会话，连续请求复用该 Query；不同对话不共享历史。异常时回收本适配器创建的运行时，不终止用户桌面进程。
3. 禁用 Qoder 原生执行工具，把公开文本、思考片段及后续验证的工具协议转换为 Cortex 的标准事件，继续由 OpenCode 执行工具。
4. 会员额度与积分可单独展示；Token 和缓存必须区分未知与真实的零，不能用占位 0 污染 OpenCode Context 或后台用量统计。
5. 接入前继续验证工具往返、取消、重连及长会话。桌面窗口关闭后的可用性尚未实测，不能据此承诺必须开着或可以关闭。

## 旧探索记录

之前的 Application SDK / 插件路线仅验证到 `SDK_CLIENT_UNAUTHORIZED`，不代表桌面随包 Worker 不可调用。该路线现已停止，旧记录保留作历史证据，不应再提示用户安装或授权准备的插件。

结构化实测记录位于 `data/verification/qoder-runtime/auto.json` 和 `glm-5.3-flash.json`。没有保存认证令牌或登录链接。

官方参考：[SDK 概览](https://docs.qoder.com/cli/sdk/overview.md)、[认证](https://docs.qoder.com/cli/sdk/authentication)、[会话控制](https://docs.qoder.com/cli/sdk/session-control)、[用量接口](https://docs.qoder.com/cli/sdk/cost-usage)。本页成功结论来自本机实测，不将文档声明替代为现场验证。
