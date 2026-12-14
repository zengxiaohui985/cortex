# 模型管理「智能路由」升级与遗留预算代码清理（2026-12-10）

> 本文记录 v0.5.9 的实现。后续分级冷却、额度重置加分、缓存感知复用与决策流水已于 2026-12-11 合入 main，当前行为及验证范围见[网关架构演进说明](gateway-evolution-2026-12-11.md)。

- **分支**：`feat/smart-routing`（基于 `main` `c17023f` `v0.5.8`，已合并入 `main` 并发布为 `0.5.9`）
- **提交**：`1f88bf3` — `feat(routing): upgrade auto-switch to smart routing pool and remove legacy budgets`
- **验证状态**：`npm run typecheck` 通过 · `npm test` 全部通过（含新增 `tests/routing-smart.test.ts` 5 项专项测试）

## 一、改动概述

1. **升级「自动切换」为「智能路由」**：在模型池内实现多维动态择优（近期健康度、首字延迟 TTFT、剩余额度百分比、上下文窗口与列表偏好），并结合**同步并发预占位**与**活跃粘性会话数惩罚**防止高并发或错峰建连扎堆同一客户端；同时保留「固定顺序（`ordered`）」作为可选调度模式。
2. **保留会话粘性与安全底线**：同会话默认粘性复用首轮选出的最优线路（保住云端 Prompt Cache 与工具链一致性）；遇到冷却、图片/媒体或长上下文窗口硬升级时自动重新择优；异常时仅在尚未吐出正文（`firstContentMs === null`）前无缝降级到次优候选，沿用三级冷却机制。
3. **彻底移除遗留预算代码**：删除前后端及测试中全部 `budgetType`、`budgetValue`、`VALID_BUDGET_TYPES`、`checkBudget`、`routing_budget_exhausted`、`todayTokensByAliasBackend`、`RP_BUDGETS`、`rpBudgetShort` 相关逻辑，保持配置与运行时精简。

## 二、核心打分与防扎堆机制

$$\text{Score}(c) = 35 \cdot H(c) + 25 \cdot L(c) + 20 \cdot Q(c) + 20 \cdot F(c) - 8 \cdot \text{inFlight}(c) - 1.5 \cdot \text{activeSticky}(c)$$

- **健康度 $H(c)$**：内存滑动窗口（近 15 分钟最多 20 次请求）成功率；无样本冷启动取中性值 `0.90`。
- **响应速度 $L(c)$**：EWMA（$\alpha = 0.35$）指数平滑首字延迟 `ttftMs`，在 `400ms ~ 8000ms` 区间线性归一化至 `[0.1, 1.0]`；无样本取池内中位数（全池无样本取 `0.70`）。
- **剩余额度 $Q(c)$**：读取 `quotas.cachedSnapshot()` 的 `minRemainingPct`；无额度接口的自定义 OpenAI Provider 给中性分 `0.75`，确保公平性。
- **适配与偏好 $F(c)$**：结合列表轻微梯次偏好（`0.85 ~ 0.55`），当估算输入达到 `32,000` Token 以上时，对已验证大上下文窗口（$\ge 400\text{K}$）模型提升至 `0.95`；若估算输入超过已知窗口的 `92%` 则触发硬过滤升级。
- **实时负载扣分**：`inFlight` 取 `Scheduler.perBackend` 与同步预占位计数较大值（防同一毫秒 100 并发惊群）；`activeSticky` 统计 30 分钟 TTL 内挂在该 `(adapter, model)` 的活跃粘性会话数（防错峰连开 100 会话全粘在单一线路）。

## 三、文件变更清单（11 个文件）

| 文件路径 | 改动说明 |
| --- | --- |
| `packages/core/config.ts` | 删除 `VALID_BUDGET_TYPES`、`BudgetType` 及 `RouteStage` 中的 `budgetType`/`budgetValue` 与校验；新增 `VALID_ROUTING_STRATEGIES = ["smart", "ordered"]`、`RoutingStrategy` 及 `routingStrategy` 配置校验 |
| `packages/core/routing-pool.ts` | 删除 `checkBudget()`、`todayTokensByBackend` 与 `routing_budget_exhausted`；新增滑动窗口遥测 `recordOutcome()`、同步预占位 `reserveCandidate()`/`releaseCandidate()`、30 分钟粘性 TTL 与 `activeStickyCount()`、多维打分 `scoreStage()` 及上下文窗口硬过滤；`snapshot()` 新增 `targets` 实时健康/延迟/并发指标 |
| `packages/core/store.ts` | 删除仅用于路由预算统计的 `todayTokensByAliasBackend()` 方法 |
| `apps/gateway/chat-pipeline.ts` | 传入 `hasTools`、`estimatedTokens` 与 `scheduler.perBackend`；选路后同步执行 `reserveCandidate()` 并在外层与循环 `finally` 双重兜底释放；请求成功/失败回写 `recordOutcome({ ok, ttftMs })` |
| `apps/admin/index.html` | 路由策略按钮与表格徽章由「自动切换」升级为「智能路由」；新增「智能择优（推荐）/ 固定顺序」调度模式下拉框与动态说明；接入 `/admin/api/routing-status` 在每条候选线路旁展示实时状态微标签（成功率 / 延迟 / 并发 / 冷却倒计时）；彻底清理 `RP_BUDGETS`、`rpBudgetShort` 与 `budgetType`/`budgetValue` 死代码 |
| `scripts/bench.ts` | 移除已删除方法 `todayTokensByAliasBackend` 的基准测试调用 |
| `tests/routing-smart.test.ts` | 新增 5 项专项测试：多维打分与无额度 Provider 公平性、100 瞬时并发同步预占位分流、100 错峰会话粘性分流、图片与长上下文硬升级重选及 `ordered` 固定顺序模式、`validateConfig` 策略校验 |
| `tests/conversation-tracker.test.ts`、`tests/latency-optimizations.test.ts`、`tests/invariants-model.test.ts`、`tests/productization-v1.test.ts` | 移除遗留 `budgetType`/`budgetValue` 字段，更新路由池用例适配智能路由评分与会话粘性验证 |

## 四、验收步骤

1. 打开 `http://127.0.0.1:18870/admin` 进入「模型管理」。
2. 编辑任意模型，将路由策略切换为「智能路由」，确认默认选中「智能择优（推荐）」，也可按需切换回「固定顺序」。
3. 配置 2~3 条候选线路后发起多轮与并发对话，观察管理台编辑框内各线路的实时状态标签（成功率 / TTFT / 并发 / 冷却）以及请求分布情况。
