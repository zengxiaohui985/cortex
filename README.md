<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/admin/logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="apps/admin/logo-light.png" />
  <img alt="Cortex Logo" src="apps/admin/logo-light.png" width="80" height="80" />
</picture>

# Cortex

**多端归一，智路由你**

把你电脑上已登录的 AI 客户端与 API 服务商，统一变成一个本机 OpenAI 兼容网关。

![Node >= 22.18](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)
![Local First](https://img.shields.io/badge/Privacy-Local--First-0ea5e9)
![Zero Plugin](https://img.shields.io/badge/Clients-Zero--Plugin-6366f1)
![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b)

</div>

如果你电脑上装了多个 AI 编程客户端（Codex、Antigravity、TRAE、WorkBuddy、PhanthyWork、Qoder、MiniMax 等），又同时在用 DeepSeek、OpenRouter 或本机 Ollama，每个工具各有各的入口和额度——**Cortex** 在本机把它们聚合成一个标准的 `http://127.0.0.1:18870/v1` 接口，让你在 OpenCode、ZCode 或任何支持 OpenAI 协议的客户端里统一调用，自带**多后端自动切流、云端缓存保活、额度看板与每日签到管理**。

---

## 为什么用 Cortex？

- **一个入口，聚合全部额度**  
  自动发现你本机已安装并登录的 AI 客户端，零配置复用现有登录态；同时支持添加任意 OpenAI 兼容服务商（DeepSeek、OpenRouter、硅基流动、Ollama、vLLM 等）。
- **智能路由与自动兜底**  
  为一个公开模型名编排多条线路与预算规则（例如：*优先消耗 A 客户端免费额度 → 剩余低于阈值自动切到 B 客户端 → 兜底云端 API*）。长对话中预算到线不强行中断，新会话平滑顺延；上游报错自动熔断切换。
- **高命中率缓存复用，更省更快**  
  对长代码库和多轮对话自动保持会话上下文前缀，续聊只发增量，支持图片、DOCX、代码文件与多模态附件，减少重复 Token 消耗并加快首字响应。
- **开箱即用的本机控制台**  
  打开 `http://127.0.0.1:18870/admin` 即可使用（支持浅色 / 深色主题），集中查看各客户端会员额度、53 周用量热力图、每日签到提醒、调用记录与多设备密钥。
- **本地优先，隐私可控**  
  所有请求与凭据仅留在本机。Cortex 不捆绑第三方 CLI、不复制官方 SDK，也不把你的对话内容、图片或工具结果写入代理日志；服务商 API Key 仅保存在本机受权限保护的 `.env` 中。

---

## 支持的渠道

| 类型 | 支持范围 | 接入方式 |
| --- | --- | --- |
| **本机 AI 客户端** | `Codex` · `Antigravity` · `TRAE` · `WorkBuddy` · `PhanthyWork` · `Qoder` · `MiniMax Code` | 用户自行安装登录，Cortex 自动发现连接（支持手动指定路径） |
| **OpenAI 兼容服务商** | DeepSeek、OpenRouter、硅基流动、Ollama、vLLM 等任意 `/v1` 端点 | 在管理台填入 Base URL 与 API Key，支持一键拉取模型列表 |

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
2. 在 **「模型管理」** 为模型设置公开别名，按需开启多后端路由池与预算规则。
3. 在 **「接入说明」** 一键复制 OpenCode / 通用客户端配置，粘贴即可使用。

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
| **模型管理** | 自定义公开模型别名、推理强度、可视化编排多后端路由池与预算规则 |
| **渠道管理** | 查看本机客户端连接状态与路径覆盖；管理 OpenAI 兼容服务商与模型列表 |
| **签到管理** | 统一查看支持签到的客户端状态，一键全部签到与每日提醒 |
| **调用记录** | 查看请求耗时、命中渠道、Token 与缓存统计（不记录对话正文） |
| **密钥管理** | 为手机、平板、不同编辑器签发独立访问密钥，随时启停或重置 |
| **接入说明** | 自动生成 OpenCode 与通用 OpenAI 客户端的配置模板，一键复制 |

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

1. **仅监听本机回环**：默认绑定 `127.0.0.1:18870`，管理台仅允许本机来源访问。
2. **对话内容不落盘**：SQLite 仅保存请求耗时、模型名、Token 数等元数据；提示词、回复正文、图片、工具输出均不写入代理日志。
3. **密钥隔离存储**：服务商 API Key 仅原子写入本地 `.env`（仅文件所有者可读写），不会写入 JSON 配置，也不会在管理台明文回显。
4. **工具执行可控**：默认禁止上游客户端静默执行本地命令或原生工具，工具调用严格交由你的调用方客户端审批执行。

---

## 延伸文档与开发

如果你想深入了解配置细节、接入新的客户端后端，或查看技术演进与基准测试：

- [使用与配置指南](docs/usage.md)
- [后端接入准则](docs/backend-integration.md)
- [Cortex v2 健壮性加固、性能优化与架构演进报告](docs/cortex-v2-hardening-and-refactor-2026-12-06.md)
- [全量客户端与签到 Windows 适配及跨平台层](docs/windows-platform-adaptation-2026-12-10.md)
- [模型管理「智能路由」升级与遗留预算代码清理](docs/smart-routing-2026-12-10.md)

本地开发验证：

```sh
npm run typecheck
npm test
```
