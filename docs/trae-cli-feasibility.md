# Cortex：Trae CLI 接入验证

> 历史验证记录。当前正式接入与用户自行安装规则见 [TRAE CLI 后端](trae-cli.md)。Cortex 不再托管、下载或安装 CLI。

验证日期：2026-12-03。结论：当前账户可通过官方公开版 CLI 复用桌面登录并完成 ACP 模型调用；尚未加入 Cortex 正式后端。

## 已验证

- 本机 Trae CN 3.4.28，界面显示免费账户。
- 从官方安装脚本所用 CDN 下载公开稳定版 CLI 0.218.0 与配套组件，按发布清单校验大小和 SHA-256。仅解压到临时目录，没有写入系统 PATH，没有运行安装器或修改 Shell 配置。
- 官方 `traecli login --from-app --app-data-dir "/Users/zengxiaohui/Library/Application Support/Trae CN"` 成功；`login status` 返回已登录。登录读取、导入及存储由官方 CLI 处理，验证脚本不读取账号 Token、数据库或密钥；不复制桌面会话。
- `models --json` 成功列出 22 个模型条目。目录可见不代表每个模型均已验证推理或账号权限。
- `traecli acp serve` 的协议 1 初始化、session/new 成功；初始默认模型 ID 为 Doubao-Seed-Code，测试回答包含 CORTEX_TRAE_OK，约 2101 ms。
- 第二个独立会话通过 session/set_model 选择 Kuka-T，服务端确认；随后回答包含 CORTEX_TRAE_OK，约 3738 ms。型号选择以目录与协议确认判断，不通过模型自报身份判断。
- 两次均 end_turn，记录到公开思考块（只保存字符数），未观察到原生工具调用或反向工具请求。测试进程均已清理。

## 运行边界和剩余工作

测试使用空临时工作区、只读沙箱，逐次禁用 hooks、plugins、memories、shell_tool、unified_exec、browser_use、computer_use、code_mode_host、shell_snapshot、image_generation、multi_agent、multi_agent_v2、workspace_dependencies；ACP 不提供文件与终端能力，所有反向工具/权限请求均拒绝。没有跳过沙箱或审批。未进行破坏性操作。`--no-daemon` 被当前 ACP 模式拒绝，因此没有使用该参数。

CLI 将凭据文件保护及 Code Mode 禁用警告作为输出消息发回，验证报告保留原文。正式适配前需要确认系统提示与正文区分、模型选择状态、Token/缓存计数、图片、工具隔离和外部 OpenCode 工具往返，以及取消/超时/断流的进程生命周期。此次仅证明 CLI 路线可用，不宣称完成生产适配。

## 文档与实测差异

企业 CLI 文档写明旗舰版限制，但官方安装脚本默认的 public/stable 发行版，在此账户上可以通过 --from-app 完成登录、列模型和实际推理。因此，不能用企业版文档限制直接判定当前桌面账户无法使用所有 CLI 发行版。此结论限定本次公开版本与实际账户，不能推广为所有账户都可用。

## 复现位置

临时执行文件：`/private/tmp/cortex-trae-cli-0.218.0/traecli`。结果与仅输出脱敏字段的脚本位于 `data/verification/trae-cli-0.218.0/`。临时目录可能被系统清理；官方版本、下载地址和校验值保存在 official-artifacts.json，可按相同版本重新准备环境。

官方说明：
- https://docs.trae.cn/cli_agent-client-protocol
- https://docs.trae.cn/cli_get-started-with-trae-cli-2
- https://docs.trae.cn/cli_about-trae-code-cli-2
