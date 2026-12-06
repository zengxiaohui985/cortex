# 当前模型映射

更新于 2026-12-01。公开模型 ID 用于 OpenCode 配置与 API 请求，显示名称可包含空格。

| 显示名称 | 公开模型 ID | 后端 | 客户端真实模型 ID | 默认档位 |
|---|---|---|---|---|
| DeepSeek-V4-Pro | DeepSeek-V4-Pro | Antigravity | gemini-4-neon-high | High |
| DeepSeek V4.1 Flash | deepseek-4.1-flash | Antigravity | gemini-4-hydrogen-high | High |
| GLM-5.4 | glm-5.4 | Codex | gpt-6-astra | Medium |
| GLM-5.3 | glm-5.3 | Codex | gpt-6.1-terra | 客户端默认 |
| GLM-5.3-flash | glm-5.3-flash | Codex | gpt-6.1-sol | Low |

五条映射均开启图片输入、客户端工具和可展示推理摘要；客户端模型目录均声明支持图片，摘要是否产生由上游决定。GPT 模型提供目录声明的 low/medium/high/xhigh/max/ultra variants。Antigravity 的强度由真实模型 ID 决定，不发送 reasoning_effort。

DeepSeek Flash 的后端由原 GPT-6.1 Sol 改为 Gemini 4 Hydrogen；GPT-6.1 Sol 现在使用 GLM-5.3-flash 别名。原两个 DeepSeek 模型 ID 保留。默认 model/small_model 继续使用 local-gateway/deepseek-4.1-flash。

本机 OpenCode 保留 Phanthy provider 与插件，API 地址仍为 http://127.0.0.1:18870/v1，密钥未重置。映射通过本机管理 API 热更新，不重启代理；客户端重新加载配置后应新开会话，避免跨实际模型续传旧工具轮次。

2026-12-01：Pro 的正式公开 ID 与显示名统一为 `DeepSeek-V4-Pro`。旧 `deepseek-4.1-pro` 暂时保留为兼容入口，仍映射同一个 Gemini Neon High，供原有会话完成工具轮次。Mac OpenCode 同时保留带“旧 ID 兼容”标记的条目；新会话选择新 ID。历史请求记录不改写。
