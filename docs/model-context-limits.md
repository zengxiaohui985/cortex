# 模型上下文规格与客户端窗口

2026-11-30，0.3.3。替代0.3.2统一128K工作预算。按真实后端模型核实，不从公开别名推断。

| OpenCode别名 | 真实模型 | 官方API总窗口 | 当前客户端有效窗口 | OpenCode output字段 |
| --- | --- | ---: | ---: | ---: |
| DeepSeek-V4-Pro | gemini-4-neon-high | 1,048,576 | 512,000 | 65,536 |
| deepseek-4.1-flash | gemini-4-hydrogen-high | 1,048,576 | 512,000 | 65,536 |
| glm-5.4 | gpt-6-astra | 1,050,000 | 828,400 | 128,000 |
| glm-5.3 | gpt-6.1-terra | 1,050,000 | 828,400 | 128,000 |
| glm-5.3-flash | gpt-6.1-sol | 1,050,000 | 828,400 | 128,000 |

## 官方来源

- [GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra)、[GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol)、[GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)：API总窗口1,050,000、最大输出128,000。Sol页面还说明Codex默认500K；API最大值不是客户端默认值。
- [Codex配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)：model_context_window指定窗口，model_auto_compact_token_limit控制压缩阈值。
- [Gemini Neon API](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/4-neon)、[Hydrogen API](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/4-hydrogen)：输入输出共享1,048,576；普通前台单段输出默认上限65,536。更长输出需要续段机制，当前桥接不承诺已实现这条API能力。
- [Antigravity模型说明](https://antigravity.google/docs/models)：Neon客户端窗口最高512K。当前路径是Antigravity语言服务，不是直接调用Google付费API。

## 本机验证

Codex 0.165.0-alpha.1.2：对三个当前GPT模型分别创建新的ephemeral只读线程，在thread/start.config中请求model_context_window=1050000。每个模型最短OK请求成功，thread/tokenUsage/updated.params.tokenUsage.modelContextWindow均为828400。当前客户端目录给出的max_context_window=872000、effective_context_window_percent=95，与828400一致。默认窗口Astra为272000，Sol/Terra为500000；只改OpenCode声明不会扩展这些后端默认值。

0.3.3在代理创建的每个已核实GPT模型临时线程中设置model_context_window=1050000，并设置model_auto_compact_token_limit=828400，使后端请求扩展窗口；不修改用户Codex全局配置。客户端仍将窗口限制到实测有效值。设置再大不能证明服务端开放了API最大容量，不能把1.05M当作当前通道已可用窗口。

Google：分别调用Neon High、Hydrogen High的全新临时会话，generatorMetadata[].chatModel.chatStartMetadata.contextWindowMetadata.maxContextTokens都为512000。knowledgeConfig.maxContextTokens=200000是知识配置子预算，不当作总窗口。

以上验证是客户端元数据和最小成功调用，未进行百万Token提示压力测试，也不保证接近边界时的全部任务行为。没有复制登录凭据、保存模型回答或调用用户文件。

## 配置与后续维护

OpenCode的limit.context采用当前有效窗口：GPT828400、Google512000。limit.output分别使用官方GPT最大输出128000和Google普通前台单段65536；它用于客户端能力与空间预算，不代表桥接已强制执行调用方的max_tokens。实际输出控制仍以既有参数兼容规则为准。

OpenCode自己的输出全局上限、预留空间和版本算法仍会影响实际压缩点，不把context减去配置的output字段直接宣称为所有版本的固定阈值。长任务真正接近容量时仍应正常压缩。

packages/core/model-limits.ts保存本次核实结果、来源和日期。管理页接入指南根据当前真实模型生成limit，并分别显示API公布容量和客户端窗口。映射到未知新模型时不套用旧值，需要重新核实。客户端版本升级、模型窗口或后端通道变化后也要重新验证。

请求日志request_shape.model_context_window仅保存上游实际回传的窗口数字，便于发现版本漂移；它不是估算的Token用量。没有回传时不填0。

Windows在自己的配置中合并新limit后重启OpenCode。Mac本机配置与Windows私有导出已同步调整；现有密钥、API地址、其他provider和插件保留。管理页刷新后重新生成配置。

0.3.3管理台展示补齐：模型列表显示上下文与输出预算；编辑区显示客户端窗口、API公布容量、核实日期和官方来源；请求日志显示上游实际回传窗口。列表、编辑区与接入说明共用同一份后端规格，未知模型不继承旧值。
