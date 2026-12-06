# OpenCode Context 计数与意外压缩

2026-11-30，0.3.2。

更新：0.3.3已用核实后的客户端窗口替代本文128K临时预算，当前容量见[模型窗口核实](model-context-limits.md)。下方保留0.3.2问题定位与验证历史。问题发生在 Windows OpenCode；本机没有读取或修改 Windows 的真实会话数据库。

## 本次日志依据

- 11:09:17（北京时间）的 DeepSeek Pro / Gemini Neon 请求在 538 ms 后以 request_too_large 失败，尚未派发后端。日志已经解析到模型别名且经过参数协商，因此不是最前面的 16 MiB 正文解析限制，而是后续图片校验。旧日志未记录细分原因，不能断言是图片数量、单张大小还是图片总大小超限。
- 前一条成功请求包含 41 条消息、11 个工具、约 7.2 万文本字符、5 张图片、657486 字节图片数据。字符数不能当作 Token 数。
- 这批 Windows 请求在 0.3.1 用量功能上线之前，input/output/total 都缺失。不能用新功能反推旧会话用量。
- 11:11 之后的本机最小验证已经取得真实用量：Codex 输入15586、输出5；Google 输入14448、输出100（含95思考Token）。截至本次排查尚无后续 Windows 新任务可用于端到端确认。

## 压缩误触发

本机实际安装 OpenCode 1.18.31 的 API 错误分类会把所有 HTTP 413 认作 context_overflow。代理旧版的图片数量/大小限制也返回413，因此图片校验失败能够触发压缩，哪怕模型从未收到请求。

0.3.2 对本地正文和图片限制返回 HTTP 400 + request_too_large，并提供 request_body_size_limit、image_size_limit、image_count_limit、image_total_size_limit 等明确 reason；空图片返回 invalid_request / empty_image。不会把这些错误命名为上下文超限，也没有关闭真正的上下文压缩。

图片引用数量从8调整到32，以容纳连续截图的工具任务。单张4 MiB、全部图片9 MiB解码数据、正文16 MiB上限继续保留；不删除历史、不缩图、不跳过工具结果。32是代理校验上限，并非所有上游模型都已逐一验收32张。超出限制仍需调用方减少或缩小附件。

拒绝前收集纯数字诊断：正文大小、消息/工具/图片数、图片解码字节数，以及是否流式和是否请求用量。日志仍不保存提示、图片内容或调用密钥。历史错误不猜测补写。

## Token 与容量配置

OpenCode 的 Token 数来自响应 usage，不是按本地聊天文字数估算。0.3.1 已接入两个客户端的实测计数；流式请求需 stream_options.include_usage:true。OpenCode 的 @ai-sdk/openai-compatible 默认会请求它，示例和管理页仍显式配置 options.includeUsage:true，避免误关闭。

之前给出的五个别名没有 limit 配置。在本机 OpenCode 1.18.31 上其 context 默认0：百分比没有有效分母，正常按容量主动压缩也被禁用；这本身不会使已收到的 Token 数变0，也不是本次提前压缩的直接原因。实际合成验证证明没有 limit 也能正确记录130Token。

示例、管理页生成配置和 Windows 私有导出现在为每个代理别名提供：

~~~json
"limit": { "context": 131072, "output": 16384 }
~~~

这是统一的128K客户端工作预算，用于显示占用率与计算正常压缩时机；不是按 DeepSeek/GLM 名字推断真实模型窗口，也不是上游官方最大容量或输出上限保证。更换后端后需要根据真实能力调整。当前OpenCode算法未设置limit.input时使用context减output作为阈值，约114688Token；Token口径包含客户端自身系统提示和包装开销。

Windows仅需合并provider.local-gateway的配置：保留现有baseURL、apiKey、其他provider、插件和模型选项，增加options.includeUsage以及各模型limit；退出并重启OpenCode后发新请求。管理页“接入指南”也可生成更新后的provider片段。Mac真实OpenCode配置没有在本次被修改。

长任务真正接近容量时，在任务完成前压缩是正常续接行为；本次修复针对图片错误触发的意外压缩。旧会话已存的0不会自动补写，继续旧会话后的新成功轮次才能刷新用量。

## 验证

81项测试、TypeScript类型检查、管理页脚本语法检查通过。图片数量与大小限制在派发前返回400，保留数字诊断；超16MiB正文也能返回结构化400而非意外断开连接。

真实安装的OpenCode隔离验证（无云端推理）：

- 配置context131072：Token总数130，输入80、缓存读取20、可见输出20、思考10；确认请求包含include_usage。
- 不配置limit：仍记录同样的130Token，排除“缺少limit直接导致Token数0”。
- 合成图片限制错误：APIError，数据库compaction记录数0；OpenCode可能另外发起标题生成请求，不把所有额外请求都当作压缩。

这些验证在Mac上的相同协议客户端完成；Windows实际版本和运行态需用户侧新一轮请求确认。代理更新后可查看请求日志中的usage_requested和usage_status定位残余问题。

部署后真实验证：0.3.2的Gemini Neon路由成功接收9张不同的小色块图片，流式用量块1次，输入24902、输出118、总计25020Token；请求日志正确记录usage_requested:1和9张已转发图片。该验证不含用户文件，不能替代Windows真实任务验收。
