# OpenCode V2 集成示例

代理 0.1.1 的 compatible 参数模式已在服务端处理默认参数；当前实例无需安装本插件。下面保留旧版/严格模式的可选示例。

此目录只是交付示例，没有安装到用户实际 OpenCode。应先确认 Windows 客户端版本，再按该版本的配置格式启用。

OpenCode 的部分版本默认附加输出 Token 上限或采样参数。本代理的两个本地客户端接口尚不能可靠控制这些参数，因此代理本身保持严格报错；本插件是在客户端明确选择“不请求这些控制”，不是代理假装已经实现限额。启用后，输出不受这些客户端参数保证。

插件只匹配 provider ID `local-gateway`，在原生 HTTP 请求发出前移除列出的不支持参数，并加 `x-local-gateway-disabled-options` 标明参数名称；不改消息、模型别名、工具、图片和 Authorization，也不保存密钥。未知字段仍交给代理明确报错。该 provider 的失败重试关闭，避免接受结果不明时重复请求。

使用当前 V2 本地插件目录格式，将 `local-gateway/` 文件夹放到 Windows 测试项目的 `.opencode/plugins/`。provider 需使用 Chat Completions 兼容协议，ID 为 `local-gateway`，base URL 为 Mac 局域网地址加 `/v1`，并配置 inference 密钥。模型选择公开别名。V1 的插件与请求钩子不同，不要直接复制此 V2 示例。

此示例的请求转换函数已在本项目用标准 Request 测试，但没有在真实 OpenCode V2 运行；需由用户进行最终版本适配与集成验证。

依据：[OpenCode V2 服务端插件与原生 HTTP 钩子](https://opencode.ai/docs/build/plugins/server/#native-http)、[V1 插件差异](https://opencode.ai/v1/docs/plugins/)。
