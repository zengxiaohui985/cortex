# OpenCode 1.x 配置

代理 0.1.1 的 compatible 参数模式已在服务端处理默认参数；当前实例无需安装本插件。下面保留旧版/严格模式的可选示例。

将 opencode.example.json 合并到 Windows 项目的 opencode.json。将 apiKey 环境变量引用改为代理调用密钥，或在 Windows 设置 LOCAL_AI_GATEWAY_KEY。Mac 地址改变时同步修改 baseURL。

将 local-gateway.ts 复制到 Windows 测试项目的 .opencode/plugins/local-gateway.ts，重启 OpenCode 后自动加载。不要加载 V2 插件。

这个插件只作用于 local-gateway provider：通过 config 与 chat.params 钩子关闭本地接口不支持的采样与输出 Token 限额设置。出站 fetch 包装标明移除的参数名，保留认证、消息、工具、图片和模型别名。仅代理 strict 模式可能拒绝这些字段；compatible 模式无需此插件。

这表示客户端不请求这些控制，不代表后端实现了输出限额。插件不读取或保存密钥；转换逻辑已经独立测试，尚未在用户 Windows 客户端运行。

核对来源：官方 npm @opencode-ai/plugin 1.19.6 类型定义、https://opencode.ai/v1/docs/providers/ 。


0.1.3 的 GPT 摘要字段为 reasoning_content。Flash 模型增加 `reasoning: true` 与 `interleaved: {"field":"reasoning_content"}`；不要替换整个 provider 或删除其他插件。0.2.1 恢复 Gemini 图片输入，0.2.3 增加展示摘要；两个模型都使用 reasoning: true 与 interleaved.reasoning_content。Mac OpenCode 1.18.31 已隔离验证摘要区块识别，用户 Windows UI 仍需实测。见 ../../docs/reasoning.md。


0.2.0 支持模型 options.reasoningEffort 和 variants。示例默认 low，low/medium/high/xhigh/max/ultra 必须由所选模型目录声明支持；当前 gpt-6.1-sol 目录包含这些档位。选择的 OpenCode 参数覆盖代理映射默认值。管理页“接入说明”按当前路由和目录生成对应配置；不要把 Codex reasoningEffort 传给当前 Antigravity 路由。见官方 https://opencode.ai/v1/docs/models/ 。


0.2.1 修复工具轮次跨重启丢失：SQLite 仅保存哈希、调用 ID、状态和过期时间；错误响应增加 `error.reason`，管理页显示对应原因。升级前发出的工具轮次无法补回，第一次验证请新开对话。

完整保留现有两个插件、LiteLLM 和 Phanthy 的合并模板为 `opencode.windows.example.json`，密钥用环境变量引用。当前用户可直接使用的私有副本位于网关 `data/opencode.windows.json`（600 权限，不纳入版本库）。复制到 Windows 的 `C:/Users/admin/.config/opencode/opencode.json`，重启 OpenCode，先在新对话验证两条本地模型路由。


0.2.5 保留可选的 local-gateway-progress.mjs 系统进度通知插件；本机已按用户偏好停用通知，改用下文回答区的原生动画。原参数过滤插件仍不必安装。见 ../../docs/system-progress.md。


### 提问下方的原生思考标识

当前本机加载 local-gateway-native-reasoning.mjs，通过原生 part API 驱动回答区已有 reasoning 组件。等待时只有空状态和动画，收到真实内容后移除占位。OpenCode 1.18.31 的运行态原生标签为 Thinking；真实摘要完成后显示 Thought。旧输入框组件 local-gateway-waiting.tsx 和右上角通知 local-gateway-progress.mjs 均已停用。详见 ../../docs/system-progress.md。
