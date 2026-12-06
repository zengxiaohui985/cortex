# TRAE CLI 后端

更新：2026-12-04。后端 ID 为 `trae-client`。

CLI 的安装、登录、更新和卸载由用户负责。Cortex 只发现并连接，不附带、下载、复制、安装、更新或降级 TRAE CLI。

## 发现与兼容性

发现顺序为管理端手动指定路径、`CORTEX_TRAE_CLI`、系统 PATH 中的 `traecli` / `traex`、常见用户安装目录。Windows 查找对应 `.exe`；不会扫描工程 `data/runtimes`。同一发现结果同时用于管理页面和实际进程启动，避免页面显示缺失但后台偷用工程副本。

适配器不限定 CLI 版本。先验证官方 public CLI 标识并读取实际版本，再通过 app-server initialize 和 model/list 检查实际协议与模型目录。历史验证版本仅用于诊断，不作为连接条件；不自动替换程序。系统管理员安装的 root 所有文件和当前用户拥有的文件均可验证；不执行其他用户拥有的二进制。

早前切换到用户安装模式时曾未发现 CLI；此状态为历史记录，不代表当前机器。旧 `data/runtimes/trae-cli/0.218.0` 约 438 MB 的副本已撤销使用并移入回收站。安装缺失时 TRAE 推理后端未就绪，现有模型映射保留，方便用户自行安装并登录后重新扫描。

用户安装与登录请遵循 [TRAE 官方入门说明](https://docs.trae.cn/cli_get-started-with-trae-cli-2)。Cortex 不代运行安装脚本。

## 其他行为

模型目录、单常驻 app-server、线程复用、单轮 Token/缓存计数、工具隔离和请求取消机制保持现有实现。会员积分查询继续按既有授权使用官方桌面账号，只读查询不依赖项目中的 CLI 副本；账号数据不会随此次清理移动或删除。

运行方式与验收遵循 [后端接入准则](backend-integration.md)。更早的 CLI / ACP 探索保存在 [可行性记录](trae-cli-feasibility.md)。
