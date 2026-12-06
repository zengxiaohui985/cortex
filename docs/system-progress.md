# OpenCode 原生回答区的等待标识

2026-11-28，已验证本机 OpenCode 1.18.31。

用户需要的是提问下方、模型回答区域的原生思考标识。当前使用 local-gateway-native-reasoning.mjs，通过 OpenCode 的 part API 驱动已有 reasoning 区块；不注册自定义 TUI 组件，也不发 toast。先前的输入框右侧 Thought 组件和右上角进度通知均已停用。

## 显示与数据

- local-gateway 的 assistant 请求开始后，创建 text 为空、带本插件归属标记和开始时间的临时 reasoning part。由 OpenCode 原有组件显示动画；这版运行态标签实际为 Thinking，完成且有真实摘要时才显示 Thought。
- 它表示请求仍在运行，不证明上游已开始内部推理。不会填充、编造思考正文，不改变模型请求或返回内容。
- 收到真实摘要、正文或工具调用时删除临时 part，让原生模型内容接替。完成、失败、取消、插件退出及 120 秒超时也会清理。
- API 暂不可用时不会阻塞或中断模型请求。标识创建和删除串行，避免取消后才插入的竞态；同一消息不会重复创建。
- 临时空 part 会短暂存在 OpenCode 自己的会话状态中，正常结束后删除。若进程被强行杀死，下一次构建模型历史时过滤并清理仅属于本插件的空 part；真实摘要、用户输入等保留原样。

## 本机配置

opencode.jsonc 的 plugin 数组保留其他插件，增加：

```json
"file:///Users/zengxiaohui/person/project/local-ai-gateway/integrations/opencode-v1/local-gateway-native-reasoning.mjs"
```

tui.json 中移除 local-gateway-waiting.tsx；旧 local-gateway-progress.mjs 也不再加载。其他机器复制 native-reasoning 插件后使用当地文件路径。重启 OpenCode 后生效。

本插件使用宿主提供的 SDK transport 调用原生 part.update/part.delete 接口，不读取凭据或另建外部连接。已验证宿主 1.18.31；其他版本应运行集成检查。

## Codex 摘要

Codex 适配器在 thread/start 设置 model_reasoning_summary: auto，在 turn/start 设置 summary: auto；只转发 item/reasoning/summaryTextDelta 和最终 reasoning.summary。已观察到既有摘要非空的请求，也有空摘要的请求，不能保证每轮输出摘要。缺少展示摘要不能证明模型没有推理。

## 验证

- tests/native-reasoning.test.ts 覆盖 provider 隔离、空状态创建、真实内容到达后清理、取消/失败/完成、异步插入竞态、UI API 故障隔离和残留 part 不进入模型历史。
- python3 scripts/check-opencode-native-reasoning.py 启动隔离的实际 OpenCode TUI 和合成本机模型，确认动画在问题下方、输入框上方，回答后消失、正文不变、无空状态残留。
- NATIVE_THOUGHT_CASE=summary 运行同一检查，额外确认真实摘要原样接替显示。所有集成检查都不调用云端模型、不访问用户项目。

旧 local-gateway-waiting.tsx 和 local-gateway-progress.mjs 文件作为历史实现保留，当前本机配置不加载。
