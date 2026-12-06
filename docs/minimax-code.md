# MiniMax Code CLI 后端

接入日期：2026-12-04。后端 ID：`minimax-client`。本次按 [后端接入准则](backend-integration.md) 接入现有 Cortex 架构，不增加桌面后端或第二层代理。

## 调用与登录

唯一执行入口为用户安装的官方 `@minimax-ai/code` 的 `mcode exec`，不限定发行版本。官方 CLI 自己读取登录状态、刷新令牌、调用模型并保存会话；Cortex 不解密、导出或另存 MiniMax 令牌。桌面端可以关闭。

CLI 由用户自行安装和更新。Cortex 不附带、下载、安装、更新、降级或复制 MiniMax CLI。项目原 `data/runtimes/minimax-code/0.8.2/` 托管目录已撤销使用，之前由本次接入创建的副本移入系统回收站。

发现顺序：手动路径覆盖 → `CORTEX_MINIMAX_CLI` → 系统 PATH 中的 `mcode` / 常见用户安装目录。Windows 识别 npm 全局目录中的官方 `cli.js`；macOS/Linux 可跟随 npm 创建的 `mcode` 符号链接。系统服务的 PATH 可能不同，因此也只读检查常见用户安装位置。缺失时显示“请自行安装”，不会触发安装。

用户自行安装后，在「客户端与渠道」点击重新扫描即可。需要时可手动指定官方入口路径。发现 CLI 后按实际模块和协议接口检查兼容性，版本只用于诊断，不会因未知版本拒绝连接或自动替换。

登录请运行用户已安装的 `mcode`，按官方交互指引完成。Cortex 不提供另一套账号密码表单。当前 Mac 的官方账号数据位于 `~/.minimax`，`.env` 配置 `CORTEX_MINIMAX_REGION=en`；可选 `CORTEX_MINIMAX_DATA_DIR` 用于明确指定官方数据目录。

网络优先继承显式 HTTP/HTTPS 代理；macOS 无显式代理时读取系统代理配置。支持的 Node 版本使用 `NODE_USE_ENV_PROXY`。本机运行 Node 26.8.2，代理地址不写死，也不改官方地区域名；详情见 [验证记录](minimax-code-feasibility.md)。

## 会话、工具与流式

- 首轮：`exec --mode lightweight --output-format stream-json --input - --input-format json --model minimax/<model>`。
- 续聊：增加 `--session`，省略只允许新会话使用的 `--mode`；提示经 stdin 发送。
- 每轮一个 CLI 进程；会话 ID 随 owner 隔离的 OpenCode 会话与执行用途复用。历史或协议变更、切模型、失败/取消后不再使用不兼容会话。空闲映射 15 分钟后释放，不增加并发上限。
- lightweight 不装配原生工具上下文；Cortex 再检查事件，遇到原生工具调用即中止。文件与终端继续由 OpenCode 执行，沿用现有文本工具协议。
- `reasoning` 转为 `reasoning_content`，`agent_message` 转为正文；完成快照只补齐未发送部分，避免重复输出。
- 取消先正常终止 CLI，必要时 5 秒后强制清理；完成/失败均等进程关闭后结算，不自动重发不确定调用。

## 模型与限制

| 模型 | CLI 目录上下文 | 输出上限 | 状态 |
| --- | ---: | ---: | --- |
| MiniMax-M3.1-Flash | 512000 | 128000 | 实际文本、工具往返已验证 |
| MiniMax-M3 | 512000 | 128000 | 已有实际文本验证 |
| MiniMax-M4 | 400000 | 128000 | 目录存在；本账号桌面提示升级，未调用 |

默认增加前两个同名映射，不改变已有模型。目录存在不等于账号可调用，不自动把 M4 设为可用主力。

图片和二进制附件暂不开放；确定性解码为文本的普通文件仍走现有协议。M3 已实测拒绝 `--effort low`，不生成思考强度 variants，保留官方默认思考和真实摘要。上下文使用实际 CLI 目录值，不统一声明 1M。

## 用量与会员额度

0.8.2 的 `inputTokens` 不含 `cacheReadTokens`，`totalTokens` 包含缓存读取。适配时输入为两者之和，再核对总数；缓存只作为输入子集返回。只记录完整的 `completed_responses` 计数，缺失或不完整保持未知，未提供的缓存写入/思考 Token 不补零。

「会员额度」单卡显示 `MiniMax Code · 账号积分`：官方总余额、已购、赠送。余额保留小数，不将总额和分项再相加。沿用每 60 秒额度缓存与自动刷新，查询不触发推理。

只读 helper 使用官方 CLI 编译运行库的 `getAccountStatus(undefined, { includeMembership: true, forceRefresh: true })` / `listModels()`；仅截取官方会员响应的 `op_credit_summary` 数值。运行库为内部接口，按实际模块布局和方法检查兼容性，不限定发行版本或固定文件 SHA256。

当前账号没有 M Plan；尚未实测付费 5 小时/每周窗口，不显示推算的百分比或重置时间。

## 验证

```sh
npm run typecheck
npm test
npm run check:opencode-minimax
# 使用当前已登录账号，会发生少量真实推理：
CORTEX_MINIMAX_REGION=en npm run check:opencode-minimax -- --live
npm run verify:release
```

真实 OpenCode 读取随机临时文件、回传模型、保存 Token 与缓存计数均已验证，连续两轮只创建一个 MiniMax 会话。另在正常退出 MiniMax 桌面端后重复完成工具往返与积分读取，再恢复打开桌面端。验证范围为本机 macOS；Windows OpenCode 连 Mac 的验证仍由用户后续进行。

脱敏结果保存在 `data/verification/minimax-cli-0.8.2/`。更早的账号、代理与模型探索详见 [可行性记录](minimax-code-feasibility.md)。

最终验收：302 项回归与 17 项 full 发布检查通过；生产接口返回 200、非零用量和真实思考摘要。两条真实 CLI 请求并行完成，分别使用独立会话并返回各自标记；不代表压力或无限并发验收。当前代码与发布报告指纹一致。

2026-12-04 调整：按用户确认的安装边界改为仅发现用户自装 CLI。上面的真实推理验收为此前兼容性记录；当前 Mac 没有系统 `mcode` 时，MiniMax 显示未安装，安装与登录须由用户完成。

## 2026-12-04：不再锁定发行版本

版本只用于展示和诊断。不再比较 0.8.2 或发行文件 SHA-256；继续检查官方 npm 包名、所需模块布局、路径与文件归属，并在隔离 helper 中校验配置初始化、账号和目录方法。模块布局或接口变化会明确失败，不通过伪造版本号或自动安装解决。历史验证数据保持原样。
