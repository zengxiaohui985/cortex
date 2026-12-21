# PhanthyWork 推理渠道

默认使用 PCL + Codex App Server。安装并登录 PCL，确保运行 Cortex 的系统用户能执行 pcl 和 codex。首次使用无需选择引擎，也无需启动 OpenCode 或 PhanthyWork 桌面端。Cortex 不代装 CLI。签到和积分查询维持原有流程。

如果希望使用 OpenCode，在「渠道管理 → PhanthyWork」选择 PCL + OpenCode ACP 并保存。两个引擎均保留 phanthy/模型名 映射。切换只影响新请求，现有推理结束后再释放旧进程。新引擎会建立独立会话。缺少软件、模型不可用或套餐拒绝时不会自动切换引擎。

配置字段为 clients["phanthy-client"].engine，可选 codex（默认）或 opencode。Codeo ACP 已从推理渠道移除。

- Codex 通过 pcl codex app-server --stdio 启动。专属进程独立于 Cortex 原有 Codex 渠道。发送消息前核对 phanthy_launcher 和实际模型。相同任务、相同模型且历史前缀匹配时复用线程。按上游返回值记录用量和缓存，未返回的数据不做估算。
- OpenCode 通过 pcl opencode acp --pure 启动。仅接受 phanthy_launcher_compatible、phanthy_launcher_openai、phanthy_launcher_anthropic 三个来源。选模未确认时停止。

## Windows 验证

在项目根目录使用运行 Cortex 的 Windows 用户。第一条只读目录并创建临时空线程。第二条验证正式适配器并发送一次简短请求。第三条验证 OpenCode 备选引擎。真实推理可能消耗积分。

    node scripts/check-pcl-codex.mjs --catalog
    node scripts/check-phanthy-pcl.mjs Phai-A1
    node scripts/check-phanthy-pcl.mjs Phai-A1 --opencode

已在 Windows 用独立验证工具完成 Phai-A1、deepseek-v4.1-flash-1017 两个模型的推理。Phai-A1 两轮上下文验证通过，缓存读取计数为 0。正式部署仍需在目标 Windows 服务中验证。

## 独立终端任务（与 Cortex 推理渠道无关）

在 Cortex 项目目录中运行以下命令，将最后一个参数替换成可信项目的绝对路径。

```sh
node scripts/phanthy-acp-check.mjs
npm run phanthy:agent -- "/path/to/project"
```

管理台的渠道发现分别展示 CLI 和桌面端。路径存在只表示发现安装。独立任务优先选择用户 Bun 目录，其次是 PATH、Windows 用户 npm 目录和 macOS 常见安装路径。可以用环境变量 `CORTEX_PHANTHY_CODEO` 指定可执行文件绝对路径，指定错误时停止。Cortex 不安装 CLI，不固定版本，不处理登录凭据。

确认目录后，输入 `/models` 列出模型，用 `/model 3` 选择当前列表的第三项。直接输入任务。Ctrl+C 请求取消生成，`/exit` 结束。恢复时把启动后显示的会话 ID 作为第二个参数，使用同一目录。输入、输出和缓存读取按 CLI 当轮响应显示，缺失时显示横线。

官方 CLI 可以在本机执行命令和读写文件。工作目录并非沙箱，部分动作可能不触发审批。只对可信目录和任务使用。CLI 发起审批时，仅允许人工单次同意。不要向 Agent 提交密码和访问令牌。
