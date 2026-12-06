# 使用与配置

版本：0.2.3，2026-11-28。

当前五条别名与真实模型请见 [模型映射](model-mappings.md)。

## 启动和管理

在项目目录执行 `npm run setup` 后，运行 `npm start`。启动脚本读取 `.env`，默认使用 `config.local.json`，监听 `127.0.0.1:18870`。模型 API 需要 inference 密钥；本机管理页打开即用，不再要求输入管理密钥。管理页面和接口仅允许回环来源与 localhost/127.0.0.1/[::1] 的实际服务端口。

页面自动取得本实例临时管理会话，不包含持久 admin/inference 密钥，不写入浏览器持久存储；服务重启后刷新页面即可。管理 API 拒绝跨站来源并校验本机 Host，防止跨站请求或 DNS 重绑定。原 admin Bearer 密钥仍可供本机脚本使用；`npm run key -- inference` 显示 OpenCode 使用的调用密钥。

Antigravity 适配器使用当前用户已明确授权的语言服务专用 CSRF，仅在内存中使用，不保存或显示。其他使用者安装时需要自行确认这一授权。Codex 使用自带 app-server stdio，复用已有登录，不另做 OAuth。

## 自定义模型

管理页点击“读取当前目录”，选择模型后添加或编辑公开别名。配置也可以直接写入 `config.local.json`，手动修改文件后重启；通过管理页保存会立即对新请求生效。

~~~json
{
  "host": "127.0.0.1",
  "port": 18870,
  "maxConcurrency": 2,
  "experimentalToolProtocol": true,
  "aliases": {
    "glm-5.3-flash": {
      "enabled": true,
      "adapter": "codex-client",
      "model": "gpt-6.1-sol",
      "capabilities": { "images": true, "tools": true }
    },
    "DeepSeek-V4-Pro": {
      "enabled": true,
      "adapter": "antigravity-client",
      "model": "gemini-4-neon-high",
      "capabilities": { "images": true, "tools": true }
    }
  }
}
~~~

可以给同一个后端添加多个别名，也可以让多个别名指向同一真实模型。配置的 `model` 是实际调用目标，公开响应始终返回别名。未知模型不会自动换成默认模型。

Codex 的模型目录带有 `reasoningEfforts`，可用路由级 `effort` 或请求级 `reasoning_effort` 指定；实际支持取决于所选模型。Antigravity 的 High/XHigh 等层级由其模型 ID 表达，不接收 Codex 的推理强度参数。

当前目录包括 Neon High/XHigh/Medium/Low 等，但只有实测矩阵中的目标已逐项验证；目录条目不保证账号当前有调用权限。界面的能力开关是允许该路由接收相应输入，不是给模型增加能力。

## API

| 接口 | 用途 |
| --- | --- |
| `GET /healthz` | 无账号细节的进程存活状态 |
| `GET /v1/models` | 当前启用的公开别名 |
| `POST /v1/chat/completions` | 文本、图片、客户端工具与 SSE |
| `/admin` | 本机管理页 |
| `GET /admin/api/catalog` | 直接读取客户端真实模型目录 |
| `GET/PUT /admin/api/config` | 配置读取与带版本检查的保存 |
| `GET /admin/api/requests` | 最近 100 条请求元数据 |
| `GET /admin/api/stats` | 请求数、状态、耗时和队列统计 |

支持的推理字段为 `model`、`messages`、`stream`、`stream_options.include_usage`、`tools`、`tool_choice`、`parallel_tool_calls` 、`reasoning_summary`（auto/none）和 Codex 的 `reasoning_effort`。当前后端不报告可靠 usage 时不伪造 Token 数，即使请求 include_usage 也不能生成真实用量。

本地配置 `parameterPolicy: "compatible"` 接受并校验 OpenCode 常见的 `max_tokens`、`max_completion_tokens`、`temperature`、`top_p` 等控制参数。这两个本地接口尚不能可靠执行这些控制，因此不会声称限额或采样已生效；响应头 `x-gateway-ignored-parameters`、响应扩展 `gateway_warnings` 和请求元数据 `ignored_parameters` 会列明未应用参数名。管理页也展示该信息。不要依赖这些参数限制实际输出或费用。

未知字段继续报错；非法值返回 400，两个 Token 限额同时指定会明确拒绝，n 只支持 1。需要严格语义时设 `parameterPolicy: "strict"`（未配置时默认严格），此时上述不支持控制仍返回 unsupported_parameter。当前实例已启用 compatible，直接新增 OpenCode provider 即可，不必使用额外兼容插件。本次没有修改你的 OpenCode 配置。

## 图片

使用 Chat Completions 的 `image_url` 内容块，并传 PNG、JPEG 或 WebP 的 Base64 data URL；每张最多 4 MiB，每请求最多 32 个图片引用和 9 MiB 解码图片，总正文上限 16 MiB。

不接受 `file://`、Windows 路径或远程 URL；调用方需要先读取图片并发送内容，代理不会替调用方读取 Mac 路径。Codex 接收原图并支持 detail 提示；Antigravity 图片通过原始 media 字节传给支持图片的模型；detail 仅支持省略或 auto。

图片与历史消息一起规范化，图片顺序通过附件编号对应。Gemini 图片会话在请求级拒绝原生命令、文件、网络与 MCP 操作，同时禁用工具；检测到任何额外原生工具步骤会失败。图片附件的 SHA-256 纳入工具轮次上下文校验。

## 工具

当前实现 `text_protocol`：将函数定义和一次性格式约定交给模型，严格解析约定边界内的 JSON，再校验工具名和参数 schema。普通回答里的 JSON 不会被猜测为工具调用。

代理返回 `tool_calls` 后，由 OpenCode 或其他调用方执行工具。下一请求必须带完整所需历史、原 assistant 调用及对应 `role=tool` 结果，并带相同工具定义。并行工具结果需收齐本轮所有调用。代理不会执行这些函数。

调用轮次按密钥主体、公开别名、真实目标、能力配置、历史锚点与工具定义绑定。重复提交、跨路由、未知或过期调用返回 409；工具结果派发前原子占用，结果不明时不自动重试。历史里已处理完的工具记录可继续作为上下文。

工具轮次的作用域、工具定义摘要、上下文摘要、调用 ID、状态持久化到 SQLite，24 小时过期；最多 512 个待处理轮次、8192 条元数据。待回传轮次可跨服务重启恢复。已派发但中断的轮次不自动重发；映射、密钥或上下文变化会明确拒绝。旧版本未持久化的轮次无法恢复，升级后应新开测试会话。

Codex 协议进程关闭命令工具、代码执行宿主、浏览器、图片工具、子代理、技能搜索等常见本机执行入口，并使用只读隔离目录；检测到意外工具事件或审批请求会失败。该措施和测试不是对上游私有实现所有执行路径的形式化证明，Windows OpenCode 的文件与命令执行位置仍是集成验收项。

## 流式、故障和统计

Codex 普通文本采用增量输出。携带工具定义且 tool_choice 为 auto 时，协商纯文本结束格式并逐段输出普通回答；函数调用 JSON 仍在完整解析与参数校验前缓冲。协议不完整或中途失败会终止流，不发送成功结束标记。Antigravity raw 文本需要先获取完整结果。0.2.1 使用请求级权限拒绝后恢复 Gemini 图片路径；文本保持 raw RPC，0.2.3 开启摘要时文本也可流式返回展示摘要和正文。

错误发生在输出前时返回结构化错误；输出后断流会关闭连接，不追加成功标记。代理不自动重试模型请求，不跨账号或模型故障切换。上游客户端内部行为不一定完全可观测，统计口径是网关收到的 HTTP 请求，不是供应商内部尝试次数。

默认全局并发 2、每后端并发 1、等待队列 24；排队最多 30 秒。客户端断连传播取消，上游停止与计费结果不保证已确认。慢客户端的流缓冲有界。

SQLite `data/gateway.sqlite` 保存请求 ID、别名、请求目标、状态、耗时和脱敏错误码；保存 90 天元数据。无完整对话、工具结果、图片或凭据。当前用量未知，不计算或伪造费用。

## Windows 后续验证

准备接入 Windows 时，将 `config.local.json` 的 host 改为 `0.0.0.0` 并重启，使用 Mac 的局域网或个人 VPN 地址作为 `http://Mac地址:18870/v1`。管理页仍在 Mac 本机用 `127.0.0.1` 访问。

OpenCode 使用 inference 密钥与公开别名。先测文本，再测图片，再在独立测试目录验证读文件、编辑与 Shell 工具；这些 Windows 用例尚未执行。当前没有生成或修改你的实际 OpenCode 配置。

官方协议参考：[Codex App Server](https://learn.chatgpt.com/docs/app-server)。

OpenCode V2 可参考 [独立客户端兼容示例](../integrations/opencode-v2/README.md)，在客户端明确选择不发送本地接口不支持的默认参数。实际 Windows 版本尚未确认，示例未部署，不能据此宣称 OpenCode 已兼容。


请求记录同时显示总耗时和首段响应耗时（包括排队和上游等待），历史记录没有首段数据时显示“—”。记录不包含提示、工具结果、图片或凭据。当前 GLM-5.3-flash 的 GPT Sol 路由显式 low，降低推理深度换取响应速度；这不修改 Codex 全局配置。模型等待与总耗时会随任务、上下文、上游负载变化，不能保证秒回。运行 `npm run smoke:stream-tools` 可实测当前配置的 SSE 工具往返。


## 0.1.3 摘要支持

Codex 摘要通过独立 reasoning_content 传输，管理页可关闭并查看摘要首段耗时与字符数；无摘要时不伪造。Gemini 在 0.2.3 通过带请求级原生工具拒绝权限的轨迹接口流式返回展示摘要，关闭摘要的纯文本请求保留 raw RPC。OpenCode 1.x 两个模型均使用 reasoning 和 interleaved 字段，见 [摘要接入说明](reasoning.md)。已有会话若保存了旧模型能力，重启客户端后新开测试会话核对。


## 管理菜单（0.2.0）

- 概览：请求量、成功率、耗时、运行队列、后端能力与连接地址。
- 模型映射：编辑时自动读取当前客户端目录，在下拉框选择真实模型；能力不可用时展示原因。现有映射若未在新目录中返回，会保留当前 ID，不擅自更换模型。
- 请求日志：按公开别名、后端或错误码搜索，并筛选状态。
- 访问密钥：默认遮盖当前 inference 密钥，可明确点击显示、复制或重置；重置前确认。
- 接入说明：生成可合并的 OpenCode 1.x provider 配置，按当前模型目录生成强度 variants。

当前提供一把调用密钥，首次由 npm run setup 生成在项目 .env 中。重置通过原子替换写回该文件（0600），并立即切换运行时认证；旧密钥失效，需要更新所有客户端。页面不会自动重置或显示它。本机管理会话和独立 admin 脚本密钥不受重置影响；重置不涉及 Codex/Antigravity 的登录。若通过外部进程环境覆盖 GATEWAY_API_KEY，重启前也应同步该外部配置。

管理 API 新增 GET /admin/api/key（仅遮盖预览）、POST /admin/api/key/reveal（明确 reveal=true）、POST /admin/api/key/rotate（confirm=true + 当前 revision）。全部沿用本机来源/Host/跨站检查。GET /admin/api/connection 返回当前监听地址及客户端可用地址，不包含密钥。

## OpenCode 思考强度

可以在 Codex 后端的 GLM-5.3 或 GLM-5.3-flash 模型配置中加入（不要加到 Gemini/Claude 映射）：

```json
{
  "options": { "reasoningEffort": "medium" },
  "variants": {
    "low": { "reasoningEffort": "low" },
    "high": { "reasoningEffort": "high" }
  }
}
```

这里仅示意要合并的模型字段，保留原本 reasoning/interleaved、图片及工具配置。更完整的配置可在管理端“接入说明”生成。请求优先级为 OpenCode 请求 > 代理路由默认 > Codex 客户端默认；variants 是同一公开模型的请求参数，不会更换真实模型。具体支持档位以所选模型的 reasoningEfforts 为准。

本机 OpenCode 1.18.31 的隔离验证实际观察到模型 options 发送 medium、选择 high variant 后发送 high，代理适配器收到对应 effort 值；没有真实推理或文件工具执行。Codex 适配器再通过 turn/start.effort 发送该值（代码路径已核对）。当前 Antigravity 仍通过真实模型 ID 的 High/Low 档位选择，不支持用这个 Codex 参数覆盖。

依据：[OpenCode 1.x 模型选项与 variants](https://opencode.ai/v1/docs/models/)、[OpenAI App Server](https://learn.chatgpt.com/docs/app-server)。


## 0.2.2 工具续传失败恢复

2026-11-27 的一条 Gemini 请求先出现 invalid_tool_response，随后四次 already_consumed。旧实现先 finish 再解析模型回复；0.2.2 改为通过回复校验并登记后续调用后才完成旧轮次。完整返回但工具协议无效、且没有向客户端发送响应内容时，允许调用方重试相同的工具结果；工具结果摘要绑定首次提交，禁止重试期间改写。上游交付状态不确定或已发送 SSE 的失败不自动重发。

普通回答在 auto 模式下可以省略文本标记，代理缓冲完整回复后按纯文本返回；未带标记的工具 JSON、旧标记、无效参数仍明确拒绝，不猜测或执行。错误记录保存细分 reason，不存模型原文。新增 check:local-opencode，使用本机正常全局配置及现有插件、真实模型和自有临时只读文件验收。

0.3.4修正仅展示摘要后的工具轮次恢复，保留所有正文/工具暴露及未知上游状态的重放限制，详见[工具协议失败与恢复](tool-protocol-recovery.md)。

0.3.10 更新：Codex 适配器经独立连接验证后最多并行2个，仍受全局上限约束；Antigravity为1，队列24，等待120秒。Codex公开输出保护300/300秒、生成总计600秒；整轮协作取消700秒。详见 queue-and-codex-waits.md。

0.4.0更新：Codex共享配置的全局额度，不再额外封顶2；后台类型需V1元数据插件明确标记。Antigravity保留1。独立执行器与插件安装见executor-pool.md。
