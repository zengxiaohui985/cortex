# PhanthyWork 推理渠道（桌面 HTTP 直连）

PhanthyWork 推理渠道通过官方桌面客户端 `claude-sidecar` 提供的本机回环 HTTP 网关直连，与官方内核使用同一个 `/v1` 接口。Cortex 作为模型客户端调用 `/v1/chat/completions`，工具调用、思考强度和上下文由 Cortex 控制；不再使用 PCL 的 Codex App Server / OpenCode ACP 引擎。

## 使用前提

1. 安装并登录 PhanthyWork 桌面客户端。
2. 打开桌面客户端，并在桌面端发起一次任意内核会话（例如 Codex、phanthy-codeo、phanthy-code 或 Claude Code），以启动本机模型网关。
3. Cortex 以当前系统用户运行，能够读取桌面端写入的凭证（macOS 钥匙串 `phanthy code-credentials`，或 `~/.phanthy-code/.credentials.json`）。

网关端口由桌面端随机分配，Cortex 自动发现，无需手工配置；需要时可用 `PHANTHY_GATEWAY_URL=http://127.0.0.1:<port>/v1` 明确指定。模型映射直接使用模型 ID（例如 `Phano-6.2s`），不再带 `phanthy/` 前缀。

## 请求头与官方客户端一致

模型请求头参考官方客户端构造（`x-phanthy-client-source` 采用桌面 sidecar 自身调用的 `desktop` 风格，省略 `x-phanthy-client`），不包含任何 `cortex` 字样：

- `Authorization: Bearer <access token>`
- `User-Agent: phanthy-codeo/<version>`
- `x-phanthy-product: phanthy_code`
- `x-phanthy-client-source: desktop`（按桌面 sidecar 自身调用的头风格；不发送 `x-phanthy-client`）
- `x-phanthy-session: <会话 ID>`（使用 Cortex 跨轮稳定的 `conv_<uuid>` 会话标识）
- `x-phanthy-request: <每请求 UUID>`
- `x-phanthy-cli-device: <设备信息 base64url JSON>`（缓存 10 分钟，异步生成）
- 可选 `x-phanthy-project`（仅当配置 `PHANTHY_PROJECT_ID`）

模型目录请求为 `GET https://code.phanthy.com/api/phanthy_code/models`，头为 `Authorization`、`User-Agent: phanthy-codeo/<version>`、`x-phanthy-product: phanthy_code`。

桌面端网关负责附加 proof 签名和桌面会话头，Cortex 不会自行发送任何 `x-phanthy-desktop-session` / `x-phanthy-proof-*` 头。

## 行为说明

- 模型目录缓存 60 秒；远程失败时优先保留内存中的上一份目录，其次读取 `~/.phanthy-code/phanthywork-models-cache.json`。401/403 明确报告鉴权拒绝，不静默使用旧缓存。
- 思考强度档位使用目录中的 `capabilities.reasoning_efforts`（缺失时回退到 `glm_reasoning_effort` 与已验证模型规则）。
- 模型输出上限取自 `max_output_tokens` 或 `limits.max_output_tokens`；缺失时默认 16384。
- 聊天请求返回 401 时强制刷新一次 Token 并重放一次；其他 HTTP 状态不自动重发。403 会在错误信息中附带安全白名单内的错误码或 `x-phanthy-lease-reason`。
- 刷新后的 Token 只写入 `~/.phanthy-code/.credentials.json`（0600），不通过 `security` 命令行参数传递。
- 网关发现区分“桌面客户端未运行”（`phanthy_desktop_not_running`）和“桌面已运行但模型网关未启动”（`phanthy_gateway_not_started`）。

## 独立终端任务（与 Cortex 推理渠道无关）

在 Cortex 项目目录中运行以下命令，将最后一个参数替换成可信项目的绝对路径。

```sh
node scripts/phanthy-acp-check.mjs
npm run phanthy:agent -- "/path/to/project"
```

独立任务优先选择用户 Bun 目录，其次是 PATH、Windows 用户 npm 目录和 macOS 常见安装路径。可以用环境变量 `CORTEX_PHANTHY_CODEO` 指定可执行文件绝对路径，指定错误时停止。Cortex 不安装 CLI，不固定版本，不处理登录凭据。

确认目录后，输入 `/models` 列出模型，用 `/model 3` 选择当前列表的第三项。直接输入任务。Ctrl+C 请求取消生成，`/exit` 结束。恢复时把启动后显示的会话 ID 作为第二个参数，使用同一目录。输入、输出和缓存读取按 CLI 当轮响应显示，缺失时显示横线。

官方 CLI 可以在本机执行命令和读写文件。工作目录并非沙箱，部分动作可能不触发审批。只对可信目录和任务使用。CLI 发起审批时，仅允许人工单次同意。不要向 Agent 提交密码和访问令牌。
