# PhanthyWork 本机 ACP 任务

在 Cortex 项目目录中运行以下命令，将最后一个参数替换成可信项目的绝对路径。

```sh
node scripts/phanthy-acp-check.mjs
npm run phanthy:agent -- "/path/to/project"
```

管理台的渠道发现分别展示 CLI 和桌面端。路径存在只表示发现安装。独立任务优先选择用户 Bun 目录，其次是 PATH、Windows 用户 npm 目录和 macOS 常见安装路径。可以用环境变量 `CORTEX_PHANTHY_CODEO` 指定可执行文件绝对路径，指定错误时停止。Cortex 不安装 CLI，不固定版本，不处理登录凭据。

确认目录后，输入 `/models` 列出模型，用 `/model 3` 选择当前列表的第三项。直接输入任务。Ctrl+C 请求取消生成，`/exit` 结束。恢复时把启动后显示的会话 ID 作为第二个参数，使用同一目录。输入、输出和缓存读取按 CLI 当轮响应显示，缺失时显示横线。

官方 CLI 可以在本机执行命令和读写文件。工作目录并非沙箱，部分动作可能不触发审批。只对可信目录和任务使用。CLI 发起审批时，仅允许人工单次同意。不要向 Agent 提交密码和访问令牌。

该功能只接受本机交互终端任务，不接收网络请求。已移除 PhanthyWork HTTP 模型通道。配置中不再接受 phanthy-client 作为模型或路由阶段。桌面端签到和钱包查询保持独立。启动本机 Agent 不经过 Cortex 的 HTTP 脱敏、路由或统计流程。
