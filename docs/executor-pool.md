# 0.4.0：统一执行额度池与独立执行器

> 版本记录：0.4.1 已按用户要求改为不限并发，不再默认启用本文的有界池和后台预留；现行行为见 unlimited-execution.md。

核查日期2026-12-01。本次调整调度与执行器生命周期，模型映射、密钥、请求正文、模型参数、工具授权和上下文窗口沿用原设置。

## 调度与隔离

每个HTTP模型请求先取得一个全局执行额度，派发时生成独立executor_id。Codex在每轮模型调用中创建独立进程、临时目录和临时线程；不存在跨用户/任务复用的原生会话。工具意图经过完整校验后返回OpenCode执行；等待客户端工具结果时没有模型执行器占用额度，续传请求再次分配新执行器。已知失败允许的格式修正仍在同一逻辑执行器额度内顺序运行，不增加同时活跃的原生调用。

全局maxConcurrency默认沿用配置值2，可在config.local.json设置1–8并重启。Codex注册策略为global，完全共享该值，没有额外固定2的后端上限。Antigravity仍为1，理由是共享语言服务的并行隔离尚未完成验证；这是适配器资源策略，不是Google官方配额。

统一队列按调用密钥owner和任务分组轮转；同任务、同优先级内保持FIFO，受限后端的队头不会阻塞其他有容量的任务。全局大于1时，明确后台任务最多占global-1个运行额度，至少留1个给主任务；后台等待队列最多占queueLimit-1个，不能挤满所有等待位置。主任务优先，每8次主任务派发后给符合容量限制的后台请求一次机会。总并发为1时无法保留第二个物理额度，已排队主任务优先；单个已运行请求不会因优先级被强行中断。

公平策略用于已进入有限队列的请求，不承诺恶意调用方填满队列后其他新请求仍能入队，也不把调用方自己标为normal当成可信安全权限。

## 明确的客户端元数据

只读取以下请求头，不读取提示词来猜任务类型：

- x-gateway-workload：title、summary映射后台；normal、compaction映射主任务。压缩上下文属于任务继续执行的关键路径。缺失、未知、重复或冲突类型按normal处理。
- x-gateway-client-session-id：插件提供的会话标识；否则使用stock X-Session-Id，再回退x-session-affinity。
- x-gateway-client-turn-id：插件提供的原始用户消息标识；不存在时按会话粗分组。

会话/消息标识必须是1–128个受限ASCII字符，不接受数组或逗号拼接。如果插件会话标识与stock X-Session-Id冲突，使用本请求独立分组。owner、会话和消息通过服务本次启动的随机HMAC盐生成opaque task_id；日志不会存储原始会话ID、用户消息ID或提示。重启后分组哈希变化，工具续传仍使用原来的独立授权账本，不依赖这些调度哈希。

HTTP request ID、逻辑executor ID和task ID含义不同：一个任务可以有多次请求及不同执行器，标题与主请求可以有同一个task ID但不同executor ID。元数据不会进入上游模型提示。

## OpenCode1.18.31插件

官方同版本源码与安装二进制确认：custom provider原生会发送X-Session-Id/x-session-affinity，但没有title/summary/compaction类型字段。V1 chat.headers的input.agent是本次实际执行agent，input.message.agent仍可能是发起任务的build/plan，不能用于分类。V2文档中的event.kind不适用于这里。

插件源文件：integrations/opencode-v1/aether-workloads.ts。仅作用于provider ID local-gateway，保留其他请求头，不读取正文、不修改模型/工具选项。识别精确执行agent名称，不根据agent.mode或用户要求“总结”而猜测。

自动发现glob为{plugin,plugins}/*.{ts,js}，**.mjs不会被自动发现**。因此交付.ts：

- Mac安装到~/.config/opencode/plugins/aether-workloads.ts。
- Windows复制到C:\Users\admin\.config\opencode\plugins\aether-workloads.ts；目录不存在则创建。
- 重启OpenCode使新插件加载。无需更改provider、密钥或已有plugin数组；原有思考标识和进度插件可以共存。
- 未安装插件的Windows仍可正常使用独立执行器、全局池和会话公平分组，但无法可靠区分后台类型，统一按普通请求处理。

源码依据：[V1请求构建](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/session/llm/request.ts)、[V1自动加载glob](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/config/plugin.ts)、[V1插件说明](https://opencode.ai/v1/docs/plugins/)。

## 退出确认与未知结果

CodexRpc.close立即停止协议读取并取消等待；shutdown等待真实子进程退出，TERM宽限2秒后升级KILL，再等待2秒确认。不能把发送信号或等待超时当作进程已消失。

若退出未确认，返回codex_cleanup_failed；池保留该执行器的全局/后端/后台额度，计入quarantined_executors。只有真实exit信号确认后才归还额度。缺失或拒绝的确认保持隔离，不自动放行。运行目录也保留到真实退出后清理。不会因为客户端取消就提前释放仍活跃的模型进程额度。

原生进程的线程/轮次按[官方Codex app-server协议](https://learn.chatgpt.com/docs/app-server)隔离；本项目不把任务状态绑定到某一个长期占用的固定执行位置。未知模型/工具结果不自动重放，旧interrupted工具轮次不解锁。

## 管理与验证

/admin/api/stats.scheduling返回主/后台active、queued、全局/后台上限及quarantine计数；/admin/api/config.executionPolicies返回适配器策略及依据。请求日志新增executor_id、脱敏task_id、workload、workload_source，旧记录允许为空。SQLite是可回退的增加列迁移，旧版本显式INSERT仍兼容；不会保存原生凭据或真实消息内容。

验证覆盖：4个同Codex后端请求使用4个配置额度；不同执行器及同任务关联；待客户端工具结果期间其他任务获取唯一额度、续传使用新执行器；按owner/task轮转、后台运行/入队预留、同任务主请求绕过后台等待；清理失败的额度隔离及exit后恢复。

真实OpenCode自动加载测试不传--title，实际触发title agent。保持标题响应未完成时主请求成功，证明标识、后台额度和独立executor生效；无需配置plugin数组。另有真实Codex并发与工具往返验证，以及原有用量、断开后不重放、大帧、12次文件读取、100秒慢任务检查。

本次真实Sol临时全局容量3的验证：3个独立连接同时派发（后台1、主请求2）全部成功，派发统计backend_active达到3，确认没有Codex额外2上限。随后第四次工具续传被原生客户端明确以usageLimitExceeded终止，未自动重试；此真实工具往返未完成，不能记为通过。完整工具往返、待工具时释放额度和隔离语义由合成模型/真实OpenCode检查覆盖；停止额外推理，保留此失败记录。

用量诊断边界：出现usageLimitExceeded后只读查询的全局额度未显示触顶，不能据此断言整个账号已耗尽，也不能据此保证具体模型立刻可用。以本次模型轮次的明确错误为依据，不自动换模型或重试。
