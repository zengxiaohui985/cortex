# 会员额度（0.4.5）

管理台概览新增“会员额度”，读取官方账号额度快照，不使用本地 Token 统计估算。

## 数据来源

- Codex：自带 app-server 的 `account/rateLimits/read`，优先读取 `rateLimitsByLimitId`，兼容单个 `rateLimits`。`usedPercent` 转为剩余比例；按 `windowDurationMins` 标注窗口；`resetsAt` 是秒级 Unix 时间。实测返回 300 分钟及 10080 分钟，分别为 5 小时及每周。参考 https://learn.chatgpt.com/docs/app-server 。
- Antigravity：当前安装版本 2.34.0 的语言服务 `RetrieveUserQuotaSummary`，请求 `{request:{},forceRefresh:true}`。这是客户端实际的专用额度汇总接口，区别于模型目录 `GetUserStatus` 的 `quotaInfo`。实测 `response.groups[].buckets[]` 按 Gemini Models、Claude and GPT models 分组，`window` 为 `5h` / `weekly`；`remainingFraction` 乘 100 转成剩余百分比；`resetTime` 为 RFC3339 时间。
- 两者都是只读查询，不创建模型会话，不发起推理，不计入代理请求和 Token 用量。可反映该官方账号在其他客户端中的使用。

## 展示与缺失语义

显示剩余百分比、进度条、重置时间、距重置时长和读取时间。时间按浏览器设备时区显示。100% 与 0% 均是有效数据；缺失、越界或不合法的比例显示未知，绝不当作 0%。官方没有给出重置时间时显示“官方未提供”，不能用读取时间加 5 小时推算。

重置时间已经过去时显示“等待官方更新”，保留为“上次剩余”，不会自行将额度设为 100%。超过 90 秒未更新的快照有过期提示。刷新失败不把未知值当可用额度；账号读取失败后服务端不保留旧账号的额度。

## 刷新和隔离

`GET /admin/api/quotas` 沿用本机管理认证、Host/来源校验及 no-store；调用密钥不能访问。`?refresh=1` 请求手动刷新。成功结果内存缓存 60 秒，失败 10 秒；并行刷新合并，同一后端手动刷新最短间隔 5 秒。打开概览且页面可见时每分钟刷新，其他页面或后台标签不自动轮询。额度连接独立于模型执行器，不改变路由、并发、模型参数和工具执行位置。

Antigravity 使用此前授权的本地服务 CSRF，仍只在内存使用；不读取 Google OAuth Token。Codex 认证由官方 app-server 自行处理，不读取其 Token。对外仅返回经过白名单整理的额度字段，不传原始账号、邮箱、凭据或上游错误正文。

## 验证

新增解析、缺失与零值、真实窗口、秒级时间、分组和兼容列表去重、并发缓存、刷新失败、管理接口权限、无推理和无 Token 统计污染测试。两条真实客户端只读接口已验证返回；浏览器已验证三组额度可显示。完整发布回归结果以 `data/release-verification.json` 为准。


## WorkBuddy 积分（0.5.2）

“会员额度”增加 WorkBuddy 账号积分，使用官方 getAccountUsage 的剩余、总额、已使用与刷新时间，沿用每分钟自动刷新，不用单次请求 cost 推算账户余额。真实读取已与 WorkBuddy 官方账号面板刷新结果核对一致。隔离查询、登录态处理及版本限制详见 [workbuddy.md](workbuddy.md)。
