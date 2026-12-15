# PhanthyWork 本机 ACP 任务

在 Cortex 项目目录中运行以下命令，将最后一个参数替换成可信项目的绝对路径。

```sh
node scripts/phanthy-acp-check.mjs
npm run phanthy:agent -- "/path/to/project"
```

管理台的渠道发现分别展示 CLI 和桌面端。路径存在只表示发现安装。独立任务优先选择用户 Bun 目录，其次是 PATH、Windows 用户 npm 目录和 macOS 常见安装路径。可以用环境变量 `CORTEX_PHANTHY_CODEO` 指定可执行文件绝对路径，指定错误时停止。Cortex 不安装 CLI，不固定版本，不处理登录凭据。

确认目录后，输入 `/models` 列出模型，用 `/model 3` 选择当前列表的第三项。直接输入任务。Ctrl+C 请求取消生成，`/exit` 结束。恢复时把启动后显示的会话 ID 作为第二个参数，使用同一目录。输入、输出和缓存读取按 CLI 当轮响应显示，缺失时显示横线。

官方 CLI 可以在本机执行命令和读写文件。工作目录并非沙箱，部分动作可能不触发审批。只对可信目录和任务使用。CLI 发起审批时，仅允许人工单次同意。不要向 Agent 提交密码和访问令牌。

Cortex 同时支持通过 `phanthy-codeo acp --pure` 接入 HTTP 模型路由（`phanthy-client`），网关会话会自动在独立临时目录注入 `permission: "deny"` 禁用本机工具并在协议层拦截一切工具调用请求；终端交互模式 `npm run phanthy:agent` 与桌面端签到、云端积分查询均保持可用。
