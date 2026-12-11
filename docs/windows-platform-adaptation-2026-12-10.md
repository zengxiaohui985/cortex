# 全量客户端与签到 Windows 适配及对称跨平台层（2026-12-10）

- **分支**：`feat/windows-full-client-checkin-support`（基于 `main` `cbe7126`，版本 `0.5.6`，已合并入 main 并发布为 `0.5.8`）
- **提交**：
  - `e4c45e8` — `feat(windows): support all 7 clients and checkin management with extensible platform layer`
  - `ec88cf5` — `refactor(platform): unify symmetric darwin/win32 os-process facade`
- **验证状态**：`npm run typecheck` 通过 · `npm test` **350 / 350**（含新增 8 项跨平台测试）· macOS 本机以独立端口启动并通过 `npm run doctor` 自检，未影响既有 macOS 客户端发现
- **待验收**：Windows 实机（见第五节）

## 一、背景与目标

1. **补齐 Windows**：此前仅 macOS 可用的桌面端与辅助脚本扩展到 `win32`，覆盖全部 **7 个本机客户端**（MiniMax Code、Codex、TRAE、Qoder、Antigravity、WorkBuddy、PhanthyWork）与 **3 个签到平台**（WorkBuddy、TRAE、MiniMax Code）。
2. **对称跨平台抽象层**：不在每个适配器里重复写平台判断、目录拼装、`.cmd` 兼容、PowerShell/CIM 或 `ps`/`lsof`；系统差异下沉到统一门面与对称驱动，为新增客户端和未来 Linux 桌面端留出扩展点。

## 二、架构

```text
Gateway 网关与管理台（apps/gateway · apps/admin）
  ├── Core 业务引擎与声明式发现层（packages/core/locator.ts 等）
  └── 客户端与签到适配层（7 本机客户端 + 3 签到驱动，不硬编码系统命令）
        │
        ▼
统一跨平台门面（Platform + OS Process）
  ├── packages/core/platform.ts                       目录、桌面发现、Electron 布局、.cmd 启动、隔离 Env
  ├── packages/backend-adapters/os-process.ts         进程 / 端口 / 环境变量探测门面 + 驱动注册表
  └── packages/backend-adapters/platform-helpers.mjs  纯 ESM 路径辅助（供独立 .mjs 子进程）
        │
        ├── macOS：packages/backend-adapters/darwin-process.ts  （ps / lsof / ps eww）
        ├── Windows：packages/backend-adapters/win32-process.ts （PowerShell CIM / Get-NetTCPConnection / netstat 兜底）
        └── 扩展槽：registerProcessDriver("linux", ...)
```

## 三、文件变更

### 1. 新增跨平台基础层

| 文件 | 职责 |
| --- | --- |
| `packages/core/platform.ts` | `userDataDir()`、`localAppDataDir()`、`programFilesDirs()`、`desktopAppCandidates()`（声明式桌面路径）、`resolveElectronAppLayout()`（macOS `.app` 与 Windows `resources/app.asar` 统一解析）、`resolveCliSpawn()`（Windows `.cmd`/`.bat` npm shim 安全启动）、`buildIsolatedHelperEnv()`（隔离网关密钥，同时在 Windows 保留必需系统变量） |
| `packages/backend-adapters/darwin-process.ts` | macOS 驱动：`parseDarwinPsOutput()`、`parseDarwinLsofPorts()`、`listDarwinProcesses()`、`listDarwinListeningPorts()`、`readDarwinProcessEnv()` |
| `packages/backend-adapters/win32-process.ts` | Windows 驱动：`parseWin32ProcessJson()`、`parseWin32ListeningPorts()`、`listWin32Processes()`、`listWin32ListeningPorts()` |
| `packages/backend-adapters/os-process.ts` | 统一门面：`supportsProcessDiscovery()`、`listUserProcesses()`、`listProcessListeningPorts()`、`readProcessEnvironment()`、`registerProcessDriver()` |
| `packages/backend-adapters/platform-helpers.mjs` | 零依赖 ESM 路径辅助，供额度 / 签到 `.mjs` 子进程复用 |

### 2. 客户端与签到改造

| 模块 | 文件 | 说明 |
| --- | --- | --- |
| 客户端发现 | `packages/core/locator.ts` | 7 个客户端均开放 `win32`，迁移到 `desktopAppCandidates()`；`applyClientOverrides()` 从 `CLIENT_SPECS` 动态派生，新增客户端无需再改覆盖映射 |
| Codex CLI | `packages/backend-adapters/codex.ts` | 接入 `locateClients()` 与 `resolveCliSpawn()` + `windowsHide: true`，修复 Node 22+ 在 Windows 直接 `spawn` `.cmd` 触发 `EINVAL` |
| TRAE CLI | `packages/backend-adapters/trae-client.ts` | `resolveCliSpawn()` + `windowsHide: true`，兼容 `.exe` 与 `.cmd` |
| TRAE 额度与签到 | `trae-storage-codec.mjs`、`trae-credits-helper.mjs`、`trae-credits-helper.d.mts`、`trae-checkin-helper.mjs`、`trae-credits.ts` | 双平台目录解析（Windows：`%APPDATA%\Trae CN`、`%LOCALAPPDATA%\Programs\Trae CN\resources\app`）；子进程改用 `buildIsolatedHelperEnv()` |
| 签到调度 | `packages/backend-adapters/checkin.ts` | 签到子进程统一 `windowsHide: true`；TRAE 子进程改用 `buildIsolatedHelperEnv()`，修复 Windows 环境变量缺失导致的路径解析失败 |
| WorkBuddy 额度与签到 | `packages/backend-adapters/workbuddy-account-helper.cjs` | 去掉硬编码 `Library/Application Support`，`win32` 使用 `%APPDATA%`（回退 `AppData\Roaming`） |
| Antigravity | `packages/backend-adapters/antigravity.ts` | 移除 `darwin` 硬拦截与内联 `/bin/ps`、`/usr/sbin/lsof`；接入 `os-process.ts` 与 `parseAntigravityProcesses()`，保留原导出函数 |
| Qoder | `packages/backend-adapters/qoder-sdk.ts` | 放开 `win32`，用 `resolveElectronAppLayout()` 定位 `Qoder.exe`、`resources\app.asar` 与 `resources\app.asar.unpacked\...\qoder-worker-runtime.obf.mjs` |

### 3. 新增测试

| 文件 | 覆盖 |
| --- | --- |
| `tests/windows-adapters.test.ts` | 7 个客户端 `win32` 发现、`platform.ts` 全部原语、`win32-process.ts` 解析器、Antigravity / Qoder / TRAE / WorkBuddy 的 Win32 路径 |
| `tests/os-process.test.ts` | `darwin-process.ts` 解析器及 `os-process.ts` 对 `darwin` / `win32` 的对称分发 |

## 四、新增客户端接入指南

1. **发现注册**：在 `packages/core/locator.ts` 的 `CLIENT_SPECS` 新增条目，桌面端声明 `desktopAppCandidates({ darwin, win32, linux })`；`applyClientOverrides()` 自动生效。
2. **运行时复用**：
   - CLI 客户端：`resolveCliSpawn()` + `windowsHide: true`。
   - Electron 桌面端：`resolveElectronAppLayout()` 获取可执行文件与 `app.asar`。
   - 守护进程 / 本地 RPC：`os-process.ts`（`listUserProcesses` / `listProcessListeningPorts` / `readProcessEnvironment`），不要在适配器内直接调用 `ps`、`lsof` 或 PowerShell。
3. **额度 / 签到子进程**：环境变量用 `buildIsolatedHelperEnv()`；独立 `.mjs` 复用 `platform-helpers.mjs` 的 `userDataRoot()`。

## 五、Windows 实机验收

1. `npm ci --ignore-scripts && npm run typecheck && npm test`（Node 22.18+）。
2. `npm run doctor`，确认已安装客户端均被自动发现。
3. 打开 `http://127.0.0.1:18870/admin`，依次验证「渠道管理」「概览（额度读取）」「签到管理（WorkBuddy / TRAE / MiniMax 状态与一键签到）」。
4. 桌面端装在非默认盘符（如 `D:\...`）时，在「渠道管理」填写覆盖路径；全部客户端均支持覆盖。
