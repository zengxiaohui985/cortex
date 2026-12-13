# PhanthyWork 客户端后端（0.4.6）

直接连接同用户、已登录的 PhanthyWork 官方桌面模型接口，不依赖独立 phanthywork2api 服务，也不在服务中运行 OpenCode 插件。

## 实现来源

基于本地 `phanthywork-opencode-plugin` 1.3.8。其 shared/auth、shared/gateway 以及 catalog、headers、identity、device 六个模块以原始内容纳入 `packages/backend-adapters/phanthywork/`，来源和 SHA256 记录在 provenance.json。未修改原插件或旧独立服务。

保留同用户官方进程/回环端口校验、管理端口与 MCP 端口排除、动态端口更新、令牌读取刷新、官方 Codeo 版本识别、请求头、当前 Mac 的真实设备元数据。凭据只在运行逻辑中使用，不返回管理页面、Windows 或日志。Aether 不复制其凭据到项目目录；令牌续期沿用原客户端凭据存储。插件日志被替换为无输出 logger。

## 模型目录与映射

后台标识 `phanthy-client`，管理页面显示 PhanthyWork。目录从当前账号官方接口获取，失败可沿用本服务本地目录缓存。官方客户端未运行时，在读取凭据或远程目录前明确失败。模型 ID 保持原值，公开别名可自定义；不以别名推断模型能力。

上下文与输出上限仅使用目录明确提供的字段，不采用插件对未知模型的默认容量。图片输入规则与最新插件一致：未声明输入模态时允许提交图片，vision=true 也可补充图片。这是请求入口能力；模型实际识图结果仍需实测。思考强度仅展示插件模型目录提供的变体；生成的 OpenCode 配置禁用其他自动推断的档位。

## 原生模型协议

使用官方本地 `/v1/chat/completions`，原生传递工具定义、工具调用 ID、工具结果、图片、输出预算、采样参数及已知思考强度。保留 assistant.reasoning_content 以供原生工具接续。模型不会收到 Aether 的文本工具包装指令。

函数意图完成后先验证名称、JSON Schema、工具选择、并行选项和 ID，再交给调用方执行。工具内容仍受现有密钥、别名、真实后端/模型与调用链账本校验；重复结果无法二次消费。Mac 不执行该后端的文件或 Shell 工具。

普通文本可增量输出；含工具定义的轮次在完整响应及工具校验通过后输出，避免派发半截参数或未验证调用。真实 reasoning_content 可展示；不生成或补写思考内容。

本后端原生应用已验证的输出和采样字段；其他后端原有参数协商不变。会员额度暂未增加 PhanthyWork，现有 Codex/Antigravity 额度查询保持。

## 稳定性和用量

HTTP 错误、模糊网络失败、断流、缺少结束标记、达到输出上限、空正文及无效工具返回明确错误，不自动重放。保留插件仅在连接明确被拒绝且地址变化时重新发现一次的处理。原生工具不进入文本格式纠正重试。收到 DONE 后结束读取并取消响应流，不等待额外连接关闭。

响应头超时 90 秒；正文沿用本服务的进度、空闲、总时长和内存保护。缓存与思考计数只从上游 usage 对应字段读取；未知与零值区分，不重复累计。Phanthy 的 prompt_tokens 已含缓存读取，无额外相加。

## 验证

真实客户端：PhanthyWork 2.54.0，识别到 Codeo 0.2.17，官方目录返回 19 个模型。GLM-5.3-flash 文本、思考字段、用量、纯色图识别、原生工具两轮接续已验证；DeepSeek-v4.1-flash-1017 文本和用量已验证。其他模型仅标为目录声明，不宣称逐一推理通过。

额外的本机 OpenCode 隔离用例验证真正读取本次创建的临时文件、保留原生工具 ID、回传工具结果和缓存用量。所有发布回归使用合成后端，不调用云端模型。完整结果见 data/release-verification.json；真实 HTTP 验证见 data/phanthy-http-runtime-check.json。

## 使用

管理台 → 模型管理 → 添加模型 → 接入客户端选择 PhanthyWork → 从模型列表选择 → 设置公开调用名称与能力后保存。PhanthyWork 官方桌面保持运行并登录。OpenCode 继续连接 Aether，不需要另装 Phanthy 插件。

真实组合探针说明：单独的纯蓝图片识别返回 Blue；图片与强制工具选择的组合探针曾把颜色参数识别为 orange。原图消息透传和工具 ID/nonce 接续均正确，但该组合不作为识图准确性通过的证据。模型回答的语义准确性需要调用方核对。

## 2026-12-13 Windows 报错排查与 Phai-A1 流式兼容

在 macOS 上通过真实 PhanthyWork 复现了 Phai-A1 的工具调用异常。首片有工具 ID，后续片段的索引仍为 0，ID 为 null。此前 Cortex 将 null 判定为替换 ID，抛出 phanthy_tool_id_changed。现在忽略空占位符，保留首片 ID。真实 ID 改变、并行调用归属不明或参数不符合工具定义时仍拒绝。工具回传兼容客户端省略仅包含空白的助手文本，非空文本和工具参数仍参与校验。

验证使用临时回环端口、内存数据库和合成的 cortex_echo 工具。Phai-A1 与 deepseek-v4.1-flash-1017 均完成工具请求和模拟结果续接，各两轮 HTTP 200，均收到流式结束标记，最终回复 OK。独立的 npm run check:opencode-phanthy 使用真实 OpenCode 和模拟上游，检查原始工具 ID、工具结果和缓存用量。未在 Windows TRAE 复现截图中的 HTTP 500。

### 关联请求

Cortex 在 /v1/ 响应头 x-cortex-request-id 返回 chatcmpl- 开头的标识。管理端请求日志的错误详情显示同一 ID。TRAE 提示的 req_ 标识不能直接当作 Cortex 主键使用。按本机时间、模型和耗时对照，保留 error_code、error_reason 以及首段正文和摘要时间。未找到匹配记录时，先检查请求是否到达对应的 Cortex 实例，不能仅凭外层 HTTP 500 判断模型不可用。

### 2026-12-13 流式响应结束超时

Windows 的三条 Kimi 请求在约 122 秒后报告 downstream_timeout / stream_drain_timeout。旧记录缺少入口协议，无法逐条确认原因。复现发现 /v1/messages 和 /v1/responses 转换层遗漏了 write(chunk, callback) 的完成回调，导致正文已发送但写入计数无法归零。修复后按实际 HTTP 写入结果通知完成、转发 drain 和错误事件，并保留跨块的 UTF-8 字符。新记录的 request_shape.wire_protocol 中，0 表示 Chat Completions，1 表示 Messages，2 表示 Responses。

Mac 临时实例实测 kimi-k2.7-code，Messages 收到 message_stop，Responses 收到 response.completed，耗时分别为 1.24 秒和 1.08 秒。Windows 端仍需部署后复测。
