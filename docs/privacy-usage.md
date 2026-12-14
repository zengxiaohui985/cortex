# Cortex 隐私保护使用说明（一期）

本文说明管理端「隐私保护」菜单的使用方式、策略含义、本地预览、统计与请求详情，以及管理 API 契约。隐私策略只在本机生效，密钥由本机密钥环管理，策略和样本不会上传到远端服务。

## 1. 打开隐私保护

在管理台左侧菜单选择「隐私保护」。原来位于「接入说明」的脱敏开关已迁移到该菜单；接入说明页保留当前策略摘要，并可直接跳转到隐私保护设置。

- 首次进入会读取 `GET /admin/api/privacy`。
- 修改策略后点击「保存策略」，通过 `PUT /admin/api/privacy` 写入配置。
- 保存必须携带当前 `revision`；缺少或过期会返回 `invalid_revision` / `config_conflict`，页面不会覆盖其他人的并发修改。
- 勾选或切换预设后，页面会明确标记「有未保存修改」，顶部状态徽标仍显示已保存的生效状态，只有保存成功后才会显示为已生效。
- 保存与刷新都使用现有管理端鉴权（浏览器管理会话或管理密钥）。

## 2. 预设与规则

一期提供三档预设和一项自定义模式：

| 预设   | 默认规则                                    | 说明                                          |
| ------ | ------------------------------------------- | --------------------------------------------- |
| 基础   | `api_key`、`secret`                         | 只处理高危凭据。                              |
| 标准   | `api_key`、`secret`、`email`、`phone`、`id` | 在基础规则外增加邮箱、手机号和证件号。        |
| 自定义 | 按勾选                                      | 可单独选择域名与 IP，适合需要精确控制的场景。 |

可配置规则为 `api_key`、`secret`、`email`、`phone`、`id`、`ip`、`domain`。

- 高风险规则 `api_key`、`secret` 默认不会在工具参数中自动还原，避免提示注入把凭据写入命令或网络请求。
- 自定义模式启用时至少需要选择一条规则。
- 关闭隐私保护后，请求不再脱敏；关闭状态会明确显示在菜单和接入说明中。
- 旧版全局布尔项 `privacyMasking` 仍作为兼容读取入口；已开启旧开关的配置会迁移为覆盖 API Key、私钥、邮箱和手机号的自定义策略。检测到旧配置时页面会提示「保存后会写入新的隐私策略结构」。
- **启用期间会拦截全部文件、图片、二进制附件与不透明载荷**：这些内容无法安全扫描，宁可不发送也不明文外发。带上游签名且命中敏感信息的思考块会被阻断或降级。启用前请确认客户端不再依赖附件直传。
- 保存时管理 API 只接受 `enabled`、`preset`、`rules`；其他字段（密钥、密钥环、`keyStorePath`、`keyStoreId`、`allowFileKeyStore` 等）一律拒绝，不会静默忽略。
- 本地高级配置（显式文件存储 `allowFileKeyStore`、`keyStorePath`、`keyStoreId`、`maxValueBytes` 等）由本机配置文件维护，管理 API 会原样保留但不会接受任意注入；密钥内容不会进入配置快照或页面响应。

## 3. 本地离线预览

「本地离线预览」输入示例文本后点击「本地预览」，页面只调用本机接口：

```http
POST /admin/api/privacy/preview
Content-Type: application/json

{ "privacy": { "enabled": true, "preset": "standard", "rules": [] }, "text": "示例文本" }
```

返回：

```json
{
  "masked": "脱敏结果",
  "restored": "还原结果",
  "counts": { "email": 1 },
  "restore": {
    "highRiskRestored": false,
    "note": "与真实请求一致：API Key、私钥 / 密码等高危凭据在正文和工具参数中不会自动还原；下方还原结果会保留其密文。"
  },
  "attachmentsBlocked": true
}
```

预览使用**临时测试密钥**和模拟身份，每次预览都会生成新的临时密钥，因此同一段文本两次预览得到的密文可能不同；这不会影响生产密钥，也不会改变已保存策略。预览不会请求上游模型，不会访问外部服务，也不允许解密生产请求中的密文，页面不会保存样本。

预览的「还原结果」按**真实还原策略**展示：邮箱、手机号等普通类型会还原，API Key、私钥 / 密码等高危凭据仍然保留密文，不应把预览理解为生产请求会自动还原高危凭据。`attachmentsBlocked` 表示启用后附件、图片和不透明载荷会被阻断。

## 4. 统计与请求详情

隐私保护页顶部展示：

- 今日脱敏次数与分规则命中次数。
- 今日阻断请求数与请求总数。
- 近 7 日脱敏次数与分规则命中次数。
- 近 7 日阻断请求数与请求总数。

「调用记录」新增「隐私保护」列。请求指标来自 `requests.request_shape` 的数值字段：

| 字段               | 含义                                                      |
| ------------------ | --------------------------------------------------------- |
| `privacy_enabled`  | 本次请求是否启用隐私保护（`0` 或 `1`）。                  |
| `privacy_blocked`  | 是否因隐私保护失败或超限被阻断（`0` 或 `1`）。            |
| `privacy_ms`       | 本次隐私处理耗时（毫秒）。                                |
| `privacy_hits`     | 本次请求脱敏命中总次数。                                  |
| `privacy_<规则名>` | 各规则命中次数，例如 `privacy_email`、`privacy_api_key`。 |

请求详情只展示是否脱敏、是否阻断、命中次数、耗时和分规则计数，不展示原文、密文片段或请求正文。附件、图片或不可扫描载荷被拦截时，会以阻断状态与错误码呈现在调用记录中，不会附带原文。

## 5. 管理 API 契约

一期管理端按以下契约对接，鉴权沿用现有管理端机制：

### 读取策略、运行环境与统计

```http
GET /admin/api/privacy
```

```json
{
  "privacy": {
    "enabled": true,
    "preset": "standard",
    "rules": ["api_key", "secret", "email", "phone", "id"]
  },
  "revision": 12,
  "legacy": false,
  "engine": { "supported": true },
  "stats": {
    "today": {
      "requests": 10,
      "hits": 8,
      "blocked": 1,
      "byRule": { "email": 5, "api_key": 3 }
    },
    "week": {
      "requests": 70,
      "hits": 40,
      "blocked": 2,
      "byRule": { "email": 20, "api_key": 20 }
    }
  }
}
```

- `legacy: true` 表示仍在使用旧版 `privacyMasking` 读取入口，保存后会迁移为新的 `privacy` 结构。
- `engine.supported: false` 表示当前运行环境缺少 AES-256-SIV，启用与预览都会被阻断；`engine.message` 会说明原因。

### 保存策略

```http
PUT /admin/api/privacy
Content-Type: application/json

{ "privacy": { "enabled": true, "preset": "custom", "rules": ["api_key", "email"] }, "revision": 12 }
```

返回：

```json
{
  "privacy": {
    "enabled": true,
    "preset": "custom",
    "rules": ["api_key", "email"]
  },
  "revision": 13
}
```

- `revision` 必填且必须是整数；缺失返回 `400 invalid_revision`，过期返回 `409 config_conflict`，不会覆盖并发修改。
- `privacy` 仅接受 `enabled`、`preset`、`rules`。包含密钥、密钥环、`keyStorePath`、`keyStoreId`、`allowFileKeyStore` 等字段返回 `400 privacy_key_import_forbidden`；其他未知设置返回 `invalid_privacy_policy`，不会静默忽略。

### 本地预览

```http
POST /admin/api/privacy/preview
Content-Type: application/json

{ "privacy": { "enabled": true, "preset": "basic", "rules": ["api_key", "secret"] }, "text": "示例文本" }
```

返回 `{ "masked": "...", "restored": "...", "counts": { "...": 1 }, "restore": { "highRiskRestored": false, "note": "..." }, "attachmentsBlocked": true }`。失败时返回具体错误码与中文原因，例如 `privacy_value_too_large`、`privacy_engine_unavailable`、`privacy_invalid_config`；不会返回任何明文。

## 6. 前端实现约定

管理端依赖 `packages/privacy/index.ts` 已导出的能力：

- `resolvePolicy(config)`：解析并返回启用状态、预设与规则。
- `validatePolicy(policy)`：校验策略，无效时抛异常。
- `createPrivacySession(policy, scope, preview?)`：创建脱敏会话，提供 `mask`、`restore`、`delta`、`resetStreamState` 与 `counts`。

预览接口不在引擎层开启 `preview` 明文豁免，而是把临时 `PrivacyKeyring` 注入策略后以真实还原语义创建会话，因此高危凭据不会出现在还原结果中。页面只调用本机管理接口；预览不会调用真实上游，也不读取外部文件、凭据或真实日志。

## 7. 一期边界

- 严格模式、交互式工具还原审批、格式保留加密与企业策略下发延后到二期。
- 域名和 IP 默认不包含在基础/标准预设中，需要自定义选择。
- 启用期间附件、图片和不透明载荷一律阻断；签名思考块命中敏感信息时阻断或降级。
- 密钥缺失、请求体无法解析、运行环境不支持 AES-256-SIV 或脱敏内部异常时按失败阻断处理，不允许明文放行。
- 统计与日志只记录类型、次数、耗时与阻断状态，不记录原文、密文片段或请求正文。
