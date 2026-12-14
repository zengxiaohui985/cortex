# Cortex Windows 错误排查交接 · 2026-12-13

**接手目标**　确认 Windows 实际运行的代码，查清升级后仍在发生的错误。优先验证 TRAE → Cortex → PhanthyWork 的 A1、DeepSeek、Kimi，以及 WorkBuddy 初始化。用户仍报告大量报错，目前没有能确认来自新版进程的 Windows 样本。先留证，再决定是否重启或改代码。

- Windows 安装目录为 `C:\Users\LIUCHANG\cortex`，计划任务为 `CortexGateway`。Mac 原仓库为 `/Users/zengxiaohui/person/project/local-ai-gateway`。在原仓库工作，保留其他人未提交的资料。
- 交接基线为已推送的 main `b5611d0`，包版本仍是 0.5.12。版本号、磁盘 HEAD、服务实际加载的提交要分开确认。上次操作只合并和推送，没有部署 Windows。
- 约束：客户端和 CLI 由用户自行安装，避免锁定版本、限制并发或修改登录。不要用提高超时、重放已经输出的请求来掩盖故障。

## 先采集 Windows 现场

在 Windows PowerShell 整段执行。脚本不依赖新版仓库文件，使用现场已有的 Node 24。只读查询最近 24 小时，汇总覆盖全部请求，另取最近 300 条及最近 100 条失败或取消，按请求 ID 去重。输出文件在当前用户目录，名称带时间戳。服务状态和启动时间显示在终端。请先检查再共享，文件仍有模型名、请求 ID 和时间信息。不要发送 .env、完整数据库、登录材料或对话。

```powershell
Set-Location -LiteralPath "$HOME\cortex" -ErrorAction Stop
npm run service:status
Get-ScheduledTaskInfo -TaskName CortexGateway -ErrorAction SilentlyContinue |
  Select-Object LastRunTime, LastTaskResult
@'
const { DatabaseSync } = require('node:sqlite');
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const now = new Date();
const since = new Date(+now - 86400000).toISOString();
let checkout = null;
try { checkout = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim() } catch {}
const db = new DatabaseSync(process.env.GATEWAY_DB || 'data/gateway.sqlite',{readOnly:true});
try {
  db.exec('PRAGMA busy_timeout=3000; BEGIN');
  const cols = new Set(db.prepare('PRAGMA table_info(requests)').all().map(x=>x.name));
  if (!cols.has('id')) throw Error('Check GATEWAY_DB and the service directory');
  const fields = 'id timestamp backend model status duration_ms error_code error_reason first_content_ms first_reasoning_ms input_tokens output_tokens backend_timings request_shape task_id'.split(' ').filter(x=>cols.has(x)).join(',');
  const summary = db.prepare('SELECT backend,model,status,error_code,'+(cols.has('error_reason')?'error_reason':'NULL AS error_reason')+',COUNT(*) AS n FROM requests WHERE timestamp>=? GROUP BY 1,2,3,4,5 ORDER BY n DESC').all(since);
  const query = (extra,n)=>db.prepare('SELECT '+fields+' FROM requests WHERE timestamp>=? '+extra+' ORDER BY timestamp DESC LIMIT ?').all(since,n);
  const rows = [...new Map([...query('',300),...query("AND status IN ('failed','cancelled')",100)].map(r=>[r.id,r])).values()];
  const tasks = new Map();
  for (const row of rows) {
    if (row.task_id) {
      if (!tasks.has(row.task_id)) tasks.set(row.task_id,tasks.size+1);
      row.task_id = tasks.get(row.task_id);
    }
    for (const key of ['backend_timings','request_shape']) {
      try { row[key] = Object.fromEntries(Object.entries(JSON.parse(row[key])).filter(([,v])=>Number.isFinite(v))) }
      catch { row[key] = null }
    }
  }
  const out = path.join(os.homedir(),'cortex-diagnostics-'+now.getTime()+'.json');
  writeFileSync(out,JSON.stringify({checkout,node:process.version,platform:process.platform,since,exported:now.toISOString(),summary,rows},null,2),{flag:'wx',mode:0o600});
  console.table(summary);
  console.log(out);
} finally { db.close() }
'@ | node --env-file-if-exists=.env -
```

若没有记录，先看系统时钟、服务工作目录、进程的 GATEWAY_DB 是否与终端一致。更早的问题可把 86400000 换成 7 * 86400000。前台启动没有计划任务时查原终端。若需要进程异常信息，在项目目录本地检查以下输出，分享前手工脱敏。

```powershell
Get-Content -LiteralPath .\data\service.log -Encoding UTF8 -Tail 300
Get-NetTCPConnection -State Listen -LocalPort 18870 |
  Select-Object -ExpandProperty OwningProcess -Unique |
  ForEach-Object { Get-Process -Id $_ | Select-Object Id,ProcessName,StartTime }
```

## 日志能说明什么

- 管理台「请求日志」点开错误详情。默认库为 `data/gateway.sqlite` 的 `requests` 表，GATEWAY_DB 可覆盖。见 `packages/core/store.ts` 的 record 和 `apps/gateway/chat-pipeline.ts`。写入时清理超过 30 天的请求明细。每日用量汇总无法恢复历史请求。
- timestamp 使用 UTC，通常在记录结果时生成。北京时间加 8 小时，匹配时留出 duration_ms 和客户端重试的时间。优先用响应头 x-cortex-request-id 匹配 id。TRAE 的 req_ 标识不能直接当作 Cortex 的 chatcmpl- 主键。导出文件中的 task_id 已替换成文件内序号。
- error_code、error_reason 是分类及原因。backend_timings 和 request_shape 按阶段记录数值，关注 queue_ms、model_attempts、fallback_attempts、body_bytes、首段正文和摘要耗时。新请求 wire_protocol 为 0（Chat Completions）、1（Messages）、2（Responses），缺失表示未知。TTFT 不能证明正文已完整送达。
- Windows 计划任务在 scripts/service.ts 将标准输出和错误写至 data/service.log。旧附件主要是启动检查，不能还原逐次失败。请求库没有完整异常堆栈、原始上游错误体、逐帧内容或提示词。目录刷新、启动失败及未到达 Cortex 的请求也可能没有推理记录。

## Windows 已有证据（北京时间）

旧 errors.json 仅筛选失败和取消，覆盖 12 月 9 日 16:03 至 13 日 10:56，共 69 次失败、10 次取消，缺少成功请求分母。以下为互斥统计，不能外推新版失败率。

| 渠道及错误 | 次数 | 追查方向 |
| --- | ---: | --- |
| PhanthyWork phanthy_stream_error / phanthy_upstream_error | 20 | 旧版通用分类，不能反推额度或登录问题 |
| tool_conflict / round_missing | 13 | 对照工具 ID、历史、任务归属及续接间隔，勿直接绕过校验 |
| downstream_timeout / stream_drain_timeout | 11 | 这批全为 Phai-A1，缺少当时入口协议 |
| unsupported_image | 9 | 对比映射、目录能力及实际图片格式 |
| phanthy_rejected / phanthy_http_502 | 7 | 核对对应时段上游状态，区分本机和远端 |
| phanthy_unavailable / phanthy_connection_failed | 5 | 核对客户端运行状态和本地连接 |
| invalid_upstream_response / phanthy_invalid_tool | 3 | 复查工具分片和并行歧义 |
| PhanthyWork cancelled | 10 | 调用端断开原因未知，单独统计 |
| Codex backend_not_ready / client_unavailable | 1 | 检查当前用户和客户端发现 |

后续独立样本：

- 13:14:08 A1 截图显示首段 5.94 秒、总耗时 7.39 秒，未提供原因码。Mac 复现的是工具 ID 异常，不能证明截图一定为此原因。
- TRAE 调 DeepSeek 显示 WebSocket -102、HTTP 500、4028。缺少同一请求的 Cortex 记录。13:25:18 至 13:27:25 的另一次查询里 DeepSeek 7 次成功（2.891 至 13.282 秒），Kimi K2.7 Code 3 次 stream_drain_timeout（121593、121629、123007 毫秒）。这十条没有 A1，不能排除之前的 DeepSeek 失败。
- WorkBuddy 5.12.3 探测成功，62 条声明筛出 17 个桌面模型，但运行时 workbuddy_initialization_failed。看见模型列表不等于已完成调用。见[启动阶段和验收步骤](windows-reliability-2026-12-13.md)。

## 近期提交与验证边界

| 提交 | 改动及证据 |
| --- | --- |
| 0d76d11、8120c8d、f4ca12b | 前置背景：调用来源循环保护、管理台改版与最近 50 条路由决策持久化、LobsterAI 接入。复盘换路时结合决策记录，不能假定所有失败都来自同一后端。 |
| 2a7d8de、97e810f | Windows 初始化、WorkBuddy 管道等待和目录预览、CLI 发现、启动检查、错误分类、流式停滞保护、路由冷却和管理端提示。398 项测试通过，详见上述验收文档。 |
| 6eff4d1 | 修复 A1 后续分片 id 为 null、单工具缺失 index、空白助手消息续接。并行不明确的分片仍拒绝。补齐字符串错误分类、刷新失败清旧缓存、WorkBuddy 启动错误传递、Windows 路径和版本探测、SSE 回调失败及中文提示。407 项测试通过。 |
| b5611d0 | Messages 和 Responses 转换漏接 write(chunk, callback)，写入计数无法归零。补齐回调、背压、错误事件和跨块 UTF-8，增加 wire_protocol 和错误详情。合并后类型检查、413 项测试通过。 |

Gemini 对首轮修复提出的 8 项中，确认或部分成立的事项见后两次修复。非流式摘要阻断切换未复现，已增加测试。未做二次评审。Windows 尚待实测管道连接与等待、异常退出后的子进程清理、签名校验、PowerShell 冷启动及各客户端实际登录环境。

Mac 临时实例实测 Phai-A1 和 DeepSeek 各完成工具调用与模拟结果续接，最终返回 OK。Kimi 的 Messages 1.24 秒收到 message_stop，Responses 1.08 秒收到 response.completed。自动化测试覆盖三个入口成功与中途失败。没有 Windows 端新版本验收结论。详见 [PhanthyWork 记录](phanthywork.md)。

## 接手顺序和验收

1. 导出现场，记录调用方版本、入口、模型、当地时间、进程启动时间及代码提交。确认计划任务和监听端口指向同一实例。若进程早于更新，保留证据后在空闲时按原方式重启，计划任务安装用 npm run service:restart。重启前后分开统计。
2. 按错误量和各模型总请求数排序。对照同一任务的失败、取消和随后成功记录，避免把重试次数当成受影响任务数。若 TRAE 的 500 没有对应记录，先查目标地址、客户端日志和连接，不直接归因上游。
3. 固定同一模型和后端，依次测普通文本、工具调用及续接、长流式响应。对比 Chat Completions、Messages、Responses 的正文、结束事件和最终状态。再按目录能力测图片。WorkBuddy 单独验证冷启动后首次实际推理。
4. 若仍有约 120 秒超时，查 apps/gateway/protocol-bridge.ts、packages/core/sse-writer.ts 和 tests/protocol-bridge-stream.test.ts。建议后续按请求记录最后写入阶段、待完成回调数、等待 drain 时长及关闭顺序。若为工具错误，查 packages/backend-adapters/sse-chat.ts 和 packages/core/protocol.ts。新增诊断只留阶段、计数和脱敏错误码。
5. 修复后运行 npm run typecheck 和 node --test "tests/*.test.ts"，在同一 Windows 客户端重放最小合成用例，记录前后请求 ID、协议、耗时、状态及结束标记。未复现的问题单列，避免用 Mac 通过结果代替 Windows 验收。
