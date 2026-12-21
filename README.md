<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/admin/logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="apps/admin/logo-light.png" />
  <img alt="Cortex Logo" src="apps/admin/logo-light.png" width="80" height="80" />
</picture>

# Cortex

**多端归一，智路由你**

把你电脑上已登录的 AI 客户端与 API 服务商，统一变成一个本机多协议 AI 网关。

![Node >= 22.18](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)
![Protocols](https://img.shields.io/badge/Protocols-OpenAI%20%7C%20Responses%20%7C%20Anthropic-0284c7)
![Local First](https://img.shields.io/badge/Privacy-Local--First-0ea5e9)
![Zero Plugin](https://img.shields.io/badge/Clients-Zero--Plugin-6366f1)
![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b)

</div>

如果你电脑上装了多个 AI 编程客户端（Codex、Antigravity、TRAE、WorkBuddy、Qoder、MiniMax 等），又同时在用 DeepSeek、OpenRouter 或本机 Ollama，每个工具各有各的入口和额度——**Cortex** 在本机把它们聚合成一个统一的网关入口（原生兼容 `/v1/chat/completions`、`/v1/responses` 与 `/v1/messages`），让你在 **OpenCode、Claude Code、Codex、ZCode** 或任何支持 OpenAI / Anthropic 协议的客户端里统一调用，自带**智能路由与分级容灾、自适应缓存亲和、本地隐私脱敏、额度看板与每日签到管理**。

---

## 为什么用 Cortex？

- **多协议统一入口，聚合全部额度**  
  自动发现你本机已安装并登录的 AI 客户端，零配置复用现有登录态；同时支持添加任意 OpenAI 兼容服务商（DeepSeek、OpenRouter、硅基流动、Ollama、vLLM 等）。原生提供 OpenAI Chat Completions、OpenAI Responses 与 Anthropic Messages 三种协议入口，一套路由池同时服务多种编程工具。
- **智能路由、临期优先与分级容灾**  
  为一个公开模型名配置多条线路组成**路由池**，支持「智能择优（推荐）」与「固定顺序」两种匹配方式。智能择优综合评估渠道健康度、首字延迟（TTFT）、剩余额度与实时并发，优先消耗即将重置的额度包；遇到限流、额度耗尽、瞬时故障或本地客户端未就绪时自动进入分级冷却（支持解析 `Retry-After` 与额度重置时间）并无缝切换至下一条可用线路。
- **自适应缓存亲和，更省更快**  
  对长代码库和多轮对话自动保持会话上下文前缀，续聊只发增量，支持图片、DOCX、代码文件与多模态附件；后台根据实时 Prompt Cache 命中率自动决定延续当前线路或平滑切换更优候选，减少重复 Token 消耗并加快首字响应。
- **实时路由可观测与本机控制台**  
  打开 `http://127.0.0.1:18870/admin` 即可使用（支持浅色 / 深色主题），集中查看各客户端会员额度、53 周用量热力图、**实时路由决策流水**（最近 50 次请求的候选打分、冷却跳过、缓存命中与故障切换轨迹）、每日签到提醒、调用记录与多设备密钥。
- **本地优先，可选无感隐私脱敏**  
  「隐私保护」默认关闭。启用后，Cortex 在本机替换规则命中的敏感文本，再转发给模型。高危凭据不自动还原，图片和文件附件会被阻断。详见[隐私保护说明](docs/privacy-usage.md)。

---

## 系统架构

<p align="center">
  <img src="docs/assets/architecture.svg" alt="Cortex 系统架构图" width="100%" />
</p>

---

## 支持的渠道与协议

### 上游渠道

| 类型 | 支持范围 | 接入方式 |
| --- | --- | --- |
| **本机 AI 客户端** | `Codex` · `Antigravity` · `TRAE` · `WorkBuddy` · `Qoder` · `MiniMax Code` | 用户自行安装登录，Cortex 自动发现连接（支持手动指定路径，完整适配 macOS / Linux / Windows） |
| **OpenAI 兼容服务商** | DeepSeek、OpenRouter、硅基流动、Ollama、vLLM 等任意 `/v1` 端点 | 在管理台填入 Base URL 与 API Key，支持一键拉取模型列表 |

### 下游协议入口

| 协议入口 | 适用客户端 | 鉴权方式 |
| --- | --- | --- |
| `POST /v1/chat/completions` | OpenCode、ZCode、任意 OpenAI 兼容客户端 | `Authorization: Bearer <KEY>` |
| `POST /v1/responses` | Codex CLI 等 Responses 协议客户端 | `Authorization: Bearer <KEY>` |
| `POST /v1/messages` | Claude Code 等 Anthropic 协议客户端 | `x-api-key: <KEY>` 或 `Authorization: Bearer <KEY>` |

> **说明**：Cortex 仅连接你本机已安装并登录的客户端，不会代为安装、破解或修改任何第三方客户端。

---

## 3 分钟快速开始

### 环境要求

- **Node.js `>= 22.18`**（原生运行 TypeScript 与内置 SQLite，无需额外编译）
- 本机已登录至少一个支持的 AI 客户端，或准备一个 OpenAI 兼容 API Key

### 1. 安装并初始化

```sh
git clone https://github.com/zengxiaohui985/cortex.git
cd cortex
npm ci --ignore-scripts
npm run setup
```

`npm run setup` 会生成本机初始配置与随机调用密钥（不会覆盖已有配置）。

### 2. 启动网关

**方式 A：直接运行（适合试用）**

```sh
npm start
```

**方式 B：安装为开机自启后台服务（推荐日常使用）**

```sh
npm run service:install
```

自动适配 macOS (`launchd`)、Linux (`systemd --user`) 与 Windows 计划任务，日志自动轮转。

### 3. 打开控制台完成配置

浏览器访问：**http://127.0.0.1:18870/admin**（仅限本机打开，免密直达）：

1. 在 **「渠道管理」** 确认本机已自动发现的客户端，或添加你的 OpenAI 兼容服务商。
2. 在 **「模型管理」** 为模型设置公开别名，按需开启「智能路由」并编排多后端**路由池**。
3. 在 **「隐私保护」** 选择规则并用合成样例预览，在 **「接入说明」** 复制客户端配置。

### 4. 开始调用

在任何支持 OpenAI API 的工具中填写：

- **Base URL**：`http://127.0.0.1:18870/v1`
- **API Key**：在管理台「密钥管理」复制，或终端运行 `npm run key -- inference` 获取

也可以用 `curl` 快速测试：

```sh
curl http://127.0.0.1:18870/v1/chat/completions \
  -H "Authorization: Bearer YOUR_INFERENCE_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "your-model-alias",
    "messages": [{"role": "user", "content": "你好，介绍一下你自己"}],
    "stream": true
  }'
```

---

## 控制台功能一览

| 模块 | 能做什么 |
| --- | --- |
| **概览** | 查看各客户端实时会员额度、今日/近 30 天用量与缓存命中占比 |
| **用量统计** | 53 周活动热力图、按模型与日期下钻分析调用量与成功率 |
| **模型管理** | 自定义公开模型别名、推理强度、可视化编排多后端**路由池**（智能择优 / 固定顺序），并查看**实时路由决策流水** |
| **渠道管理** | 查看本机客户端连接状态与路径覆盖；管理 OpenAI 兼容服务商与模型列表 |
| **签到管理** | 统一查看支持签到的客户端状态（含 Qoder / TRAE / MiniMax 等），一键全部签到与每日提醒 |
| **调用记录** | 查看请求耗时、命中渠道、Token 与缓存统计（不记录对话正文） |
| **密钥管理** | 为手机、平板、不同编辑器签发独立访问密钥，随时启停或重置 |
| **隐私保护** | 脱敏策略、本机预览、今日和近七日统计 |
| **接入说明** | 查看保护状态，生成通用 OpenAI、OpenCode、Claude Code、Codex 与 cURL 配置模板 |

---

## 日常运维命令

```sh
npm run service:status     # 查看后台服务状态与端口健康检查
npm run service:restart    # 重启后台服务
npm run service:uninstall  # 卸载后台服务
npm run doctor             # 诊断所有本机客户端连接状态（不消耗额度）
npm run key -- inference   # 查看默认推理 API Key
```

---

## 安全与隐私承诺

1. **仅监听本机回环**：默认绑定 `127.0.0.1:18870`，管理台仅允许本机来源访问（局域网访问需显式开启）。
2. **对话内容不落盘**：SQLite 仅保存请求耗时、模型名、Token 数等元数据；提示词、回复正文、图片、工具输出均不写入代理日志。
3. **可选本地隐私脱敏**：基础、标准、自定义三档，使用 AES-SIV 及分类包装。规则有识别边界，未命中的文本可能原样发往上游。详见[评审与验收记录](docs/privacy-review-2026-12-13.md)。
4. **密钥隔离存储**：服务商 API Key 仅原子写入本地 `.env`（仅文件所有者可读写），不会写入 JSON 配置，也不会在管理台明文回显。
5. **工具执行可控**：默认禁止上游客户端静默执行本地命令或原生工具，工具调用严格交由你的调用方客户端审批执行。

---

## 延伸文档与开发

如果你想深入了解配置细节、接入新的客户端后端，或查看技术演进与基准测试：

- [使用与配置指南](docs/usage.md)
- [PhanthyWork 推理接入 · 默认 PCL + Codex，可选 OpenCode ACP](docs/phanthy-local-acp.md)
- [后端接入准则](docs/backend-integration.md)
- [Cortex v2 健壮性加固、性能优化与架构演进报告](docs/cortex-v2-hardening-and-refactor-2026-12-06.md)
- [Windows 客户端稳定性修复与验收步骤（2026-12-13）](docs/windows-reliability-2026-12-13.md)
- [Windows 错误排查交接、日志导出与修复记录（2026-12-13）](docs/windows-errors-handoff-2026-12-13.md)
- [全量客户端与签到 Windows 适配及跨平台层](docs/windows-platform-adaptation-2026-12-10.md)
- [模型管理「智能路由」升级与遗留预算代码清理](docs/smart-routing-2026-12-10.md)
- [管理台 macOS 毛玻璃主题与路由决策持久化](docs/ui-macos-glass-2026-12-12.md)
- [LobsterAI 后端接入（macOS + Windows）](docs/lobsterai-backend-2026-12-12.md)
- [LobsterAI 可行性与接入契约](docs/lobsterai-integration-contract-2026-12-12.md)

本地开发验证：

```sh
npm run typecheck
npm test
```
