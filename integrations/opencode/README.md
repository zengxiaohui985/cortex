# OpenCode 接入 Cortex

Cortex 默认**无需安装任何 OpenCode 插件**即可直接使用（实时思考流式输出、参数兼容、多轮会话缓存复用均由网关原生提供）。

## 快速接入

1. 启动 Cortex 后，打开本机控制台 `http://127.0.0.1:18870/admin` → **「接入说明」**。
2. 复制自动生成的 OpenCode JSON 配置（provider ID 为 `cortex`），粘贴到 `~/.config/opencode/opencode.jsonc` 或项目根目录的 `opencode.json`。
3. 设置环境变量 `CORTEX_API_KEY`，或将 `{env:CORTEX_API_KEY}` 直接替换为你在「密钥管理」中复制的调用密钥。

## 可选插件：`cortex-workloads.ts`

如果你希望在 OpenCode 中获得更精确的多轮会话缓存绑定（直接透传 OpenCode 的 `sessionID` / `turnID`）以及区分标题/摘要/压缩等后台任务，可将本目录下的 `cortex-workloads.ts` 添加到 OpenCode 的 `plugin` 列表或复制到 `.opencode/plugins/`：

- 仅对 `providerID` 为 `cortex`（同时兼容旧 `local-gateway`）的请求附加 `x-gateway-workload`、`x-gateway-client-session-id`、`x-gateway-client-turn-id` 三个元数据头。
- 不读取或修改对话正文、密钥、工具或模型参数。
- 不安装此插件时，Cortex 仍会自动通过消息前缀哈希进行会话复用，不影响正常使用。
