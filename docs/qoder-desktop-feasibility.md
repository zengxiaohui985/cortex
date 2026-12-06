> 历史记录：下文只记录早期 Application SDK / 插件路线。该路线已停止；后续桌面内置 Worker 已通过真实调用，最新结论见 [Qoder 内置运行时接入验证](qoder-runtime-feasibility.md)。不再需要安装或授权准备的插件。

# Qoder 桌面客户端接入验证

验证日期：2026-12-03（Asia/Shanghai）。范围：本机 Qoder 0.6.1，直接复用桌面客户端，不安装独立 CLI，不修改 Cortex 运行配置。

## 结论
发现可用于集成的客户端本地 Application SDK，但当前 Cortex 尚未获得该 SDK 的客户端授权，真实模型调用未打通。不能把“发现接口”描述为“已成功接入”。只保持 Qoder 打开不够，还需要按客户端正规流程注册并授权调用方。

## 现场验证
- 正在运行的 Qoder 主进程发布 `qoder.application-sdk.v1` Unix Socket 发现描述。
- 临时探测程序使用自身身份 `cortex-feasibility-probe` 和新生成的内存 Ed25519 测试密钥，成功连接并收到服务端 challenge。
- 完成标准 challenge 签名后，服务端返回 `SDK_CLIENT_UNAUTHORIZED`。
- 没有读取现有用户或插件的私钥、登录令牌，没有修改授权数据库，也没有绕过认证。
- Qoder 的 HTTP 监听端口对无认证请求返回 401，不能直接当作 OpenAI API 使用。

## 静态代码证据（不是模型实测）
客户端随包代码提供 `chatSessions.submitRich`、`chatSessions.watchMessages`、`chatSessions.readHistory`、`chatSessions.getCreationOptions` 等方法。Application SDK 认证要求已注册且有效的调用方公钥和 clientId。桌面包同时携带 Agent SDK；这不代表 Cortex 可以直接继承其桌面认证。

## 未验证
- 注册授权后的模型推理、指定模型与流式输出。
- 跨请求连续复用同一个桌面会话。
- 真实 Token、缓存 Token、积分读取及其准确口径。
- 原生工具隔离和客户端退出后的连接生命周期。

## 下一步边界
若继续桌面路线，应使用 Qoder 正规的客户端/插件注册授权机制，为 Cortex 单独分配最小所需权限，之后再做两轮合成推理测试。不可借用其他插件的身份或凭据，也不可通过直接写授权数据库取得访问。

本次未安装独立 CLI，未安装插件、未创建持久凭据、未发起云端模型调用，未修改或重启 Cortex。完整结构化结果见 data/verification/qoder-desktop/result.json。
