# 将豆包桌面端接入 Cortex 的实施手册

2026-12-12 · Cortex `main` / `a33adaa` / `0.5.11` · macOS 首轮验证  
[模型与接口清单](doubao-desktop-interfaces-2026-12-12.md) · [接入准则](backend-integration.md) · [路由与缓存](gateway-evolution-2026-12-11.md) · [静态核验记录](verification/doubao-desktop-static-2026-12-12.json)

## 交付状态与目标

**目前处于接入设计阶段。Cortex 尚未实现 `doubao-client`，现在直接填入配置会被拒绝。** [后台进程核验](doubao-desktop-interfaces-2026-12-12.md#后台进程核验)未确认可供第三方调用的本地推理入口。当前只考虑后台进程方案，不操作聊天窗口。下文中涉及界面操作的原型步骤已暂停，配置与请求示例仅供后续验收。

目标是让 OpenCode 继续使用 Cortex 的地址、密钥和工具。豆包客户端负责登录、附件、发送和模型回答。只允许可确认的免费权益，禁用额外的模型 API、跨后端回退、自动购买、自动切换付费模型和自动同意工具授权。Cortex 不读取桌面 Cookie、钥匙串、令牌或临时上传凭据。用户安装和更新客户端，项目内不复制运行时。

```text
OpenCode → Cortex /v1/chat/completions → 独立别名 → doubao-client（待实现）
                                                      ↓
                                   本机桌面会话 → 豆包当前可选模型
                                                      ↓
OpenCode ← Cortex 统一输出处理 ← 校验实际模型、当前轮回复和结束状态
```

## 第一步　先确定能否用免费额度

1. 在 Mac 上打开已登录的豆包工作。确认当前工作区、模型菜单和账户剩余额度。优先选择 `DeepSeek V4.1 Flash`，关闭自动选模。只记录脱敏的模式、模型、是否可选和权益类型。
2. 核实免费额度是否适用于所选模型，以及耗尽后是否会转入付费池。只有明确限定免费池，且不会自动转付费，才允许自动发送。看不到权益来源、仅有倍率、有升级提示或存在不确定的自动扣费时，保持禁用。**生成后才显示“本轮消耗免费额度”只能验证这一轮，无法保证下一轮。**
3. 确认能隔离豆包本地文件、终端、浏览器操作等工具。模型提示词中写“不要调用工具”不能替代权限限制。若桌面工作模式不能可靠关闭这些能力，停止后台适配，仅保留非敏感人工验证。尤其不能让 Windows 发来的请求直接操控 Mac。
4. 使用专用新会话，禁止借用用户正在编辑的窗口、旧会话、全局剪贴板内容或默认项目。遇到其他输入、登录弹窗、上下文丢失或窗口切换，暂停，不再模拟按键。

**当前缺口**是尚未确认可由外部程序稳定绑定一轮桌面请求及其回复的接口，也未确认免费池限制和本地工具隔离。清单中的 14 条路径供理解行为和排错，不能作为本步骤通过的依据。

## 第二步　用两个不含隐私的样例核实

| 测试 | 操作 | 通过条件 |
| --- | --- | --- |
| 文本 | 新会话选定模型，发送“只回复”加新生成的随机短码 | 回复精确匹配。检查本轮实际模型、免费额度提示和明确完成状态 |
| 图片 | 再开新会话，用无提示文件名上传两种随机颜色与形状的测试图。问“只描述图中左侧和右侧各是什么颜色、什么形状” | 上传成功，左右、颜色和形状都正确。更换图片并对调位置复测，答案随图片改变 |
| 对照 | 另一新会话只发相同问题，不附图 | 不复用前次附件和答案。若无图也得到相同结果，重新随机化并排查串会话 |
| 模型核对 | 要求 DeepSeek V4.1 Flash 后查看本轮模型信息 | 回读与所选模型一致，未切回 Auto。缺少来源时标为无法核实 |
| 工具归属 | 使用仅在调用侧可读的临时文件，写入随机值，测试请求不含该值 | OpenCode 执行读取并回传，豆包无法自行读取。仅有正确答案不足以通过 |

第二个图文候选为 GLM 5.3 Flash，另测 Qwen 3.8 Flash、Qwen 4 Max、MiMo V2.6 Flash。逐个完成测试，结果不能跨模型继承。DeepSeek V4 Pro 先按文本候选处理。前次 CLI 测试记录中出现过未经调用方执行工具便读到夹具内容的情况，见[隔离验证](doubao-interface-contract-2026-12-11.md)。这是风险提示，桌面端需另行验证。

每个样例记录客户端版本、菜单显示名、实际模型、确认免费与否、文本或图片、耗时、完成状态、错误类别。未知字段留空。避免持久化账号、聊天正文、图片、绝对工作路径或会话凭证。

## 第三步　实现本机后台会话控制

优先采用能标识会话、支持取消和返回终态的官方桌面能力。当前未发现已验证的此类本地协议。若只能通过窗口发送，停止后台接入验证，明确标为“缺少后台模型接口”。Cortex 服务和桌面助手之间只用当前用户可访问的本机通道，禁止新增公网或局域网控制端口。

下列接口是**建议由 Cortex 实现的内部边界**，名称不属于豆包官方 SDK。禁止开放通用点击、脚本执行、文件读取或任意 URL 请求。

```ts
type DesktopModel = {
  id: string
  displayName: string
  mode: string
  selectable: boolean
  freeOnly: "confirmed" | "unknown" | "unavailable"
  imageVerified: boolean
}
type TurnEvent =
  | { kind: "text"; delta: string }
  | { kind: "summary"; delta: string }
  | { kind: "done"; actualModel: string; usedFreeQuota: boolean | null }
  | { kind: "cancelled" }
  | { kind: "failed"; code: string }
interface DoubaoDesktop {
  inspect(): Promise<{ ready: boolean; models: DesktopModel[] }>
  open(model: DesktopModel): Promise<string>
  send(session: string, turn: string, text: string,
       images: { mimeType: string; bytes: Uint8Array }[],
       signal: AbortSignal): AsyncIterable<TurnEvent>
  cancel(session: string, turn: string): Promise<"stopped" | "unknown">
  release(session: string): Promise<void>
}
```

- `inspect` 只读取当前账号可选目录。过滤禁用、需升级和歧义选项。目录标识按模式区分，优先使用已确认的稳定菜单键。若只有 UI 名称，限制在试验会话中唯一匹配并回读。未拿到稳定标识前不持久化生产映射。
- `open` 创建专属会话，返回本地不透明句柄。`send` 记录发送前消息边界，检查所选模型、免费池和上传状态，再提交一次。助手只接收图片字节，需要临时文件时使用当前用户私有目录、随机文件名，完成或取消后清理。
- 只读取新出现的对应助手消息。界面快照可能反复重绘，不能将每次全文当增量。先缓冲到明确结束并确认模型和权益，再向 Cortex 交付正文。如果能在发送前锁定模型和免费池且验证了增量事件，才启用真实流式。仅转发客户端公开显示的摘要，不合成思考过程。
- 取消时区分队列和生成中，核验该轮已终止。`release` 只释放助手自己创建的资源，不能关闭用户应用或删除历史。超时、焦点丢失、取消未确认均视为结果不确定，禁止自动重发。
- 同一会话的选模、附件与发送不可交错。不同任务按可独立绑定的会话执行，不新增全局固定并发上限。无法可靠区分各请求结果时，不发布为并发后台服务。

## 第四步　接入当前工程

以下全部是实现清单。现有 [Qoder 适配器](../packages/backend-adapters/qoder.ts) 可参考方法签名、缓存和销毁逻辑。豆包的登录和传输需独立设计。

| 位置 | 操作 |
| --- | --- |
| [locator.ts](../packages/core/locator.ts)、[platform.ts](../packages/core/platform.ts) | 注册 `doubao-client`，建议环境变量 `CORTEX_DOUBAO_PATH`。覆盖路径优先，通过 `desktopAppCandidates` 发现用户安装的应用，核对身份及平台。首轮只声明 macOS，版本用于诊断 |
| `packages/backend-adapters/doubao-client.ts`（新增） | 封装上述桌面助手、只读发现、目录、模式、会话、取消和清理。区分已安装、已运行、已登录、可免费发送和可安全接管 |
| `packages/backend-adapters/doubao.ts`（新增） | 实现 `DoubaoAdapter.complete(model, messages, signal, options)` 和 `dispose()`。返回 `{ content, reasoning, usage }`。通过 `onDelta`、`onReasoning`、`onUsage` 对接已有流水线，未知用量为 `null` |
| [config.ts](../packages/core/config.ts)、[readiness.ts](../packages/core/readiness.ts)、[execution-policy.ts](../packages/core/execution-policy.ts) | 补 `VALID_ADAPTERS`、只读预检、隔离策略。未能锁定免费权益或隔离工具时阻止实际请求，不能只在页面提示 |
| [main.ts](../apps/gateway/main.ts) | 注册实例、目录加载、状态与销毁。`Promise.allSettled` 请求顺序必须与 `keys` 一致。刷新目录后按账号和模式重新校验，不能凭过期缓存授权发送 |
| [session-cache.ts](../packages/core/session-cache.ts)、[routing-pool.ts](../packages/core/routing-pool.ts) | 沿用现有会话复用和错误处理。只允许单个豆包目标，禁用跨渠道降级。若其他别名也能引用该后端，执行前同样强制免费限制 |
| [额度适配](../packages/backend-adapters/quota.ts)、[额度缓存](../packages/core/quota.ts)、[usage.ts](../packages/core/usage.ts) | 仅在客户端能提供可靠数据后注册。额度、单轮 Token 和缓存读取分别记录，缺值显示“未提供”。刷新不得打断用户聊天或触发推理 |
| [管理台](../apps/admin/index.html) | 客户端发现、模型管理、预检、错误文案与配置导出。区分“需要登录”“免费额度未确认”“模型不可选”“图片未验证”。资格未知不得显示可用 |
| `tests/`、`scripts/check-opencode-doubao.ts`（新增）、[发布验证](../scripts/verify-release.ts) | 补静态夹具、异常路径、真实 OpenCode 往返。发布验证不应默认触发真实模型消费 |

**会话规则。** 使用 `sessionKeyFromExecution(options.execution)`，额外核验账号范围、所选模型、模式、协议前缀、历史消息哈希和图片哈希。仅严格前缀扩展时发送增量，匿名请求不复用。换账号、换模型、编辑、压缩、取消、协议修复或会话丢失时废弃本地绑定。没有官方缓存读数就不展示命中率。

**故障规则。** 目录缺失用 `model_unavailable`，未通过视觉验证用 `unsupported_image`，未开放的参数用 `unsupported_parameter`。免费资格未知与余额耗尽分开处理。沿用 [BackendError](../packages/backend-adapters/error.ts)，发送结果不明时保持 `completionKnown: false`、`retryable: false`，挂接实际清理任务。不能把超时当成结束。即使没有输出正文，也可能已经消耗了额度。

## 第五步　配置与验收

这是**实现后**合并到现有 `aliases` 的示例。保留其他别名，使用管理台选择当前账号确认的真实模型。示例故意关闭，并使用占位符。只在上述要求通过后替换并启用。

```json
{
  "aliases": {
    "db-deepseek-v4-1-flash": {
      "enabled": false,
      "adapter": "doubao-client",
      "model": "REPLACE_WITH_VERIFIED_DESKTOP_MODEL_KEY",
      "fallbackEnabled": false,
      "capabilities": {
        "images": false,
        "tools": false,
        "reasoning": false
      }
    }
  }
}
```

不要用这段覆盖整个配置。`fallbackEnabled: false` 只阻止 Cortex 跨后端回退，无法约束豆包内部扣费。禁用别名也不会跳过适配器注册校验。客户端工具未通过前只做纯文本测试，OpenCode 的 Build 工作流需等真实工具往返通过后启用。模型上下文上限以客户端可核验值为准，不能将 Cortex 通用默认值当作豆包承诺。

### 只读检查

```sh
base=http://127.0.0.1:18870
curl -fsS "$base/healthz"
if [ -n "$GATEWAY_ADMIN_KEY" ]; then
  for route in clients 'catalog?refresh=1' 'readiness?refresh=1' quotas; do
    printf 'Authorization: Bearer %s\n' "$GATEWAY_ADMIN_KEY" |
      curl -fsS -H @- "$base/admin/api/$route"
  done
fi
```

先在本机测试实例确认端口。管理接口要求本机管理员浏览器会话或独立的 `GATEWAY_ADMIN_KEY`，模型调用密钥不能替代。未配置管理密钥时，上面的命令只检查服务存活，其他检查在本机管理台完成。目录刷新会检查其他已接入后端。确认新目录可见、预检不发送推理、其他后端未受影响。

### 调用样例

仅在测试别名已经启用且仅使用免费权益时执行。`CORTEX_API_KEY` 指测试调用者已设置的 Cortex 调用密钥。不要填写豆包凭据。Windows 的 OpenCode 可继续使用已有 Cortex provider 地址和密钥，在其 `models` 中增加相同别名。

```sh
printf 'Authorization: Bearer %s\n' "$CORTEX_API_KEY" |
  curl -fsS "$base/v1/models" -H @-
printf 'Authorization: Bearer %s\n' "$CORTEX_API_KEY" |
  curl -fsS -N "$base/v1/chat/completions" -H @- \
  -H 'Content-Type: application/json' \
  -d '{"model":"db-deepseek-v4-1-flash","stream":true,"messages":[{"role":"user","content":"只回复 OK"}]}'
```

图片验收先在隔离测试实例打开 `images`。示例假定测试端口为 18870，其他端口请同步修改下方 URL。以下命令从本地 `sample.png` 读取无敏感信息的测试图，向 Cortex 提交标准数据 URL。入口当前接受 PNG、JPEG、WebP，不抓取远程 URL 或客户端文件路径。实际支持格式逐一测试。

```sh
export CORTEX_API_KEY
node --input-type=module -e '
  import { readFileSync } from "node:fs"
  const url = "data:image/png;base64," + readFileSync("sample.png").toString("base64")
  const content = [
    { type: "text", text: "只回答图中左右两侧各是什么颜色和形状。" },
    { type: "image_url", image_url: { url } }
  ]
  const key = process.env.CORTEX_API_KEY
  if (!key) throw Error("缺少 Cortex 调用密钥")
  const res = await fetch("http://127.0.0.1:18870/v1/chat/completions", {
    method: "POST", redirect: "error",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "db-deepseek-v4-1-flash", stream: false,
      messages: [{ role: "user", content }] })
  })
  if (!res.ok) throw Error("Cortex HTTP " + res.status)
  console.log((await res.json()).choices[0].message.content)
'
```

### 发布与回滚

1. 覆盖模型失效、免费额度耗尽、付费提示、登录过期、锁屏、用户抢占窗口、附件失败、断流、取消与并发。每个失败用例确认无重复发送、无付费回退、无其他会话内容泄漏。
2. 在独立测试实例验证同会话追问、历史改写、两会话交错、正文去重和真实工具回传。用 `/v1/models` 复查能力位，分别检查非流式与流式结果。对照客户端每轮模型、权益和 Cortex 请求日志，未提供的统计不得填零。
3. 运行 `npm run typecheck`、`npm test`、`npm run verify:release`。完成脱敏证据归档并确认无活动任务后，按项目发布流程部署。没有可靠桌面通道时止于验证报告。
4. 回滚时先禁用测试别名并移除其他路由里的豆包阶段，停止新请求，确认在途任务结束，释放专属助手。若要回退到未注册 `doubao-client` 的版本，先清理该适配器的别名和 `clients` 覆盖项，保留其他配置、密钥和用户的豆包会话。
