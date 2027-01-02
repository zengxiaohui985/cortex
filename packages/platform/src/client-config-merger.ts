import { randomBytes } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CortexError } from "@cortex/contracts";
import { getPlatformAdapter } from "./adapters/registry.ts";

export type CliClientId = "opencode" | "dsh" | "claude-code" | "codex";

export interface ClientRouteItem {
  name: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  reasoningEfforts?: string[];
}

export interface ClientMergeInput {
  clientId: CliClientId;
  configPathOverride?: string;
  providerKey?: string;
  providerName?: string;
  baseUrl: string; // e.g. http://127.0.0.1:3425/v1 or http://127.0.0.1:3425
  apiKey: string;
  routes: ClientRouteItem[];
  previousSyncedRoutes?: string[];
  primaryRoute: string;
  fastRoute?: string;
  setAsDefault: boolean;
}

export interface ClientWritePreview {
  clientId: CliClientId;
  targetPath: string;
  backupPath: string;
  exists: boolean;
  changedKeys: string[];
  preservedItems: string[];
  previewText: string;
  warnings?: string[];
}

const MAX_BACKUPS = 5;

export function defaultClientConfigPath(clientId: CliClientId): string {
  const home = os.homedir();
  switch (clientId) {
    case "opencode": {
      const jsoncPath = path.join(home, ".config", "opencode", "opencode.jsonc");
      if (existsSync(jsoncPath)) return jsoncPath;
      return path.join(home, ".config", "opencode", "opencode.json");
    }
    case "dsh":
      return path.join(home, ".dsh", "config.json");
    case "claude-code":
      return path.join(home, ".claude", "settings.json");
    case "codex":
      return path.join(home, ".codex", "config.toml");
  }
}

/**
 * Strips single-line (//) and multi-line (/* *\/) JSONC comments and trailing commas safely
 * while preserving strings verbatim.
 */
export function stripJsonc(input: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < input.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      if (i >= input.length) {
        throw new Error("unclosed block comment /*");
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  // Remove trailing commas outside strings
  let finalOut = "";
  inStr = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j];
    if (inStr) {
      finalOut += ch;
      if (ch === "\\" && j + 1 < out.length) {
        finalOut += out[j + 1];
        j += 1;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      finalOut += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k += 1;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    finalOut += ch;
  }
  return finalOut;
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function parseJsonObjectStrict(raw: string, filePath: string): Record<string, unknown> {
  const cleaned = stripBom(raw);
  if (!cleaned.trim()) return {};
  try {
    const parsed = JSON.parse(stripJsonc(cleaned)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("root must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new CortexError(
      "config_parse_failed",
      `配置文件解析失败，已中止写入（未修改原文件）: ${filePath} — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function formatTimestamp(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function buildOpenCodeVariants(
  route: ClientRouteItem,
): Record<string, { reasoningEffort: string }> | undefined {
  if (route.reasoning === false) return undefined;
  if (route.reasoningEfforts === undefined) {
    return {
      low: { reasoningEffort: "low" },
      medium: { reasoningEffort: "medium" },
      high: { reasoningEffort: "high" },
      xhigh: { reasoningEffort: "xhigh" },
    };
  }
  const rawEfforts = route.reasoningEfforts.map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (rawEfforts.length === 0) return undefined;
  const set = new Set(rawEfforts);
  const variants: Record<string, { reasoningEffort: string }> = {};
  if (set.has("none") || set.has("off")) {
    variants.none = { reasoningEffort: "none" };
  }
  if (set.has("low")) variants.low = { reasoningEffort: "low" };
  if (set.has("medium")) variants.medium = { reasoningEffort: "medium" };
  if (set.has("high")) variants.high = { reasoningEffort: "high" };
  if (set.has("xhigh") || set.has("max")) {
    variants.xhigh = { reasoningEffort: "xhigh" };
    variants.max = { reasoningEffort: "max" };
  }
  return Object.keys(variants).length > 0 ? variants : undefined;
}

function collectOpenCodeWarnings(
  root: Record<string, unknown>,
  prevProviders: Record<string, unknown>,
  providerKey: string,
  targetBaseUrl: string,
  routes: ClientRouteItem[],
): string[] {
  const warnings: string[] = [];
  if (root.compaction && typeof root.compaction === "object" && !Array.isArray(root.compaction)) {
    const compaction = root.compaction as Record<string, unknown>;
    for (const key of ["buffer", "reserved"] as const) {
      const val = compaction[key];
      if (typeof val !== "string") continue;
      const m = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(val);
      if (!m) continue;
      const pct = Number(m[1]);
      if (Number.isFinite(pct) && pct >= 50) {
        const triggerPct = Math.max(0, Math.round((100 - pct) * 10) / 10);
        warnings.push(
          `检测到 OpenCode 的 compaction.${key} 为 "${val}"：OpenCode 将其视为保留空闲余量，达到约 ${triggerPct}% 上下文就会触发自动压缩；如需减少频繁压缩，可将其调整为 "15%"~"25%" 或移除该项`,
        );
      }
    }
  }

  const missingCtxRoutes = routes
    .filter((r) => !(typeof r.contextWindow === "number" && r.contextWindow > 0))
    .map((r) => r.name);
  if (missingCtxRoutes.length > 0) {
    warnings.push(
      `路由 ${missingCtxRoutes.join("、")} 尚未确认上下文窗口大小，暂未写入 limit.context（OpenCode 将按默认 200K 上下文计算）；可在「模型」页补充`,
    );
  }

  for (const [key, rawCfg] of Object.entries(prevProviders)) {
    if (key === providerKey || !rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
    const opts = (rawCfg as Record<string, unknown>).options;
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) continue;
    const rawBase = (opts as Record<string, unknown>).baseURL;
    if (typeof rawBase === "string" && rawBase.replace(/\/+$/, "") === targetBaseUrl) {
      warnings.push(
        `检测到配置中另有历史 provider.${key} 也指向当前网关 (${rawBase})，本次仅更新 provider.${providerKey}；若仍在使用旧模型前缀 ${key}/...，建议切换为 ${providerKey}/...`,
      );
    }
  }
  return warnings;
}

function mergeJsonClient(
  existingRaw: string | null,
  input: ClientMergeInput,
  targetPath: string,
  maskKey: boolean,
): { mergedText: string; changedKeys: string[]; preservedItems: string[]; warnings?: string[] } {
  const root = existingRaw !== null ? parseJsonObjectStrict(existingRaw, targetPath) : {};
  const keyVal = maskKey ? "••••••••" : input.apiKey;

  if (input.clientId === "claude-code") {
    const prevEnv =
      root.env && typeof root.env === "object" && !Array.isArray(root.env)
        ? { ...(root.env as Record<string, unknown>) }
        : {};
    const baseClean = input.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    prevEnv.ANTHROPIC_BASE_URL = baseClean;
    prevEnv.ANTHROPIC_AUTH_TOKEN = keyVal;
    prevEnv.ANTHROPIC_MODEL = input.primaryRoute;
    prevEnv.ANTHROPIC_SMALL_FAST_MODEL = input.fastRoute || input.primaryRoute;
    root.env = prevEnv;
    return {
      mergedText: JSON.stringify(root, null, 2) + "\n",
      changedKeys: [
        "env.ANTHROPIC_BASE_URL",
        "env.ANTHROPIC_AUTH_TOKEN",
        "env.ANTHROPIC_MODEL",
        "env.ANTHROPIC_SMALL_FAST_MODEL",
      ],
      preservedItems: ["其他 env 变量", "hooks 与 permissions", "mcpServers"],
    };
  }

  // OpenCode & DSH: ONLY patch provider.<providerKey> (+ optional top-level model)
  const providerKey = input.providerKey || "cortex";
  if (
    providerKey === "__proto__" ||
    providerKey === "constructor" ||
    providerKey === "prototype"
  ) {
    throw new CortexError("invalid_request", `非法 providerKey: ${providerKey}`);
  }
  const providerName = input.providerName || "Cortex";
  const prevProviders: Record<string, unknown> = Object.assign(
    Object.create(null) as Record<string, unknown>,
    root.provider && typeof root.provider === "object" && !Array.isArray(root.provider)
      ? (root.provider as Record<string, unknown>)
      : {},
  );
  const existingProviderRaw = Object.hasOwn(prevProviders, providerKey)
    ? prevProviders[providerKey]
    : undefined;
  const existingProvider =
    existingProviderRaw &&
    typeof existingProviderRaw === "object" &&
    !Array.isArray(existingProviderRaw)
      ? (existingProviderRaw as Record<string, unknown>)
      : {};
  const existingModels: Record<string, unknown> = Object.assign(
    Object.create(null) as Record<string, unknown>,
    existingProvider.models &&
      typeof existingProvider.models === "object" &&
      !Array.isArray(existingProvider.models)
      ? (existingProvider.models as Record<string, unknown>)
      : {},
  );
  const prevSyncedSet = new Set(input.previousSyncedRoutes ?? []);
  const nextRouteNames = new Set(input.routes.map((r) => r.name));
  // Preserve historical custom models; only remove previously synced routes unchecked now.
  for (const oldName of prevSyncedSet) {
    if (!nextRouteNames.has(oldName)) {
      delete existingModels[oldName];
    }
  }
  const modelsMap: Record<string, unknown> = Object.assign(
    Object.create(null) as Record<string, unknown>,
    existingModels,
  );
  for (const r of input.routes) {
    if (r.name === "__proto__" || r.name === "constructor" || r.name === "prototype") {
      throw new CortexError("invalid_request", `非法路由名称: ${r.name}`);
    }
    if (input.clientId === "opencode") {
      const limit: Record<string, number> = {};
      if (r.contextWindow) limit.context = r.contextWindow;
      if (r.maxOutputTokens) limit.output = r.maxOutputTokens;
      const isReasoning = r.reasoning !== false;
      const variants = buildOpenCodeVariants(r);
      modelsMap[r.name] = {
        name: r.label,
        attachment: true,
        tool_call: true,
        modalities: {
          input: ["text", "image"],
          output: ["text"],
        },
        reasoning: isReasoning,
        ...(isReasoning ? { interleaved: { field: "reasoning_content" } } : {}),
        ...(Object.keys(limit).length > 0 ? { limit } : {}),
        ...(variants ? { variants } : {}),
      };
    } else {
      modelsMap[r.name] = {
        name: r.label,
        ...(r.contextWindow ? { limit: { context: r.contextWindow } } : {}),
      };
    }
  }
  const normalizedBaseUrl = input.baseUrl.replace(/\/+$/, "");
  const warnings =
    input.clientId === "opencode"
      ? collectOpenCodeWarnings(root, prevProviders, providerKey, normalizedBaseUrl, input.routes)
      : [];
  if (input.clientId === "opencode") {
    prevProviders[providerKey] = {
      npm: "@ai-sdk/openai-compatible",
      name: providerName,
      options: {
        baseURL: normalizedBaseUrl,
        apiKey: keyVal,
        includeUsage: true,
      },
      models: modelsMap,
    };
  } else {
    prevProviders[providerKey] = {
      options: {
        baseURL: normalizedBaseUrl,
        apiKey: keyVal,
      },
      models: modelsMap,
    };
  }
  root.provider = prevProviders;
  const changedKeys = [`provider.${providerKey}`];
  if (input.setAsDefault) {
    root.model = `${providerKey}/${input.primaryRoute}`;
    changedKeys.push("model");
  }
  return {
    mergedText: JSON.stringify(root, null, 2) + "\n",
    changedKeys,
    preservedItems:
      input.clientId === "opencode"
        ? ["其他 provider.* 节点", "mcp 服务配置", "agent / 自定义角色", "plugin 与 permission", "instructions 规则"]
        : ["已有其他 provider 配置", "快捷键与插件选项"],
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Lightweight line-based TOML syntax validator that rejects malformed headers,
 * invalid assignments, and unclosed quotes before any backup or write.
 */
function validateTomlSyntax(raw: string, targetPath: string): string[] {
  const normalized = stripBom(raw);
  const lines = normalized ? normalized.split(/\r?\n/) : [];
  let inMultilineBasic = false;
  let inMultilineLiteral = false;
  let arrayDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (inMultilineBasic) {
      const idx = line.indexOf('"""');
      if (idx !== -1) inMultilineBasic = false;
      continue;
    }
    if (inMultilineLiteral) {
      const idx = line.indexOf("'''");
      if (idx !== -1) inMultilineLiteral = false;
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (arrayDepth > 0) {
      let inStr: '"' | "'" | null = null;
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j];
        if (inStr) {
          if (inStr === '"' && ch === "\\") j += 1;
          else if (ch === inStr) inStr = null;
        } else {
          if (ch === "#") break;
          if (ch === '"' || ch === "'") inStr = ch;
          else if (ch === "[") arrayDepth += 1;
          else if (ch === "]") arrayDepth = Math.max(0, arrayDepth - 1);
        }
      }
      if (inStr) {
        throw new CortexError(
          "config_parse_failed",
          `TOML 语法错误（第 ${i + 1} 行未闭合引号），已中止写入: ${targetPath}`,
        );
      }
      continue;
    }

    if (trimmed.startsWith("[")) {
      let inQuote: '"' | "'" | null = null;
      let commentIdx = -1;
      for (let j = 0; j < trimmed.length; j += 1) {
        const ch = trimmed[j];
        if (inQuote) {
          if (inQuote === '"' && ch === "\\") j += 1;
          else if (ch === inQuote) inQuote = null;
        } else {
          if (ch === '"' || ch === "'") inQuote = ch;
          else if (ch === "#") {
            commentIdx = j;
            break;
          }
        }
      }
      if (inQuote) {
        throw new CortexError(
          "config_parse_failed",
          `TOML 语法错误（第 ${i + 1} 行表头引号未闭合），已中止写入: ${targetPath}`,
        );
      }
      const headerPart = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
      const isArrayTable = headerPart.startsWith("[[") && headerPart.endsWith("]]");
      const isSingleTable =
        !headerPart.startsWith("[[") && headerPart.startsWith("[") && headerPart.endsWith("]");
      if (!isArrayTable && !isSingleTable) {
        throw new CortexError(
          "config_parse_failed",
          `TOML 语法错误（第 ${i + 1} 行表头括号不匹配），已中止写入: ${targetPath}`,
        );
      }
      const inner = isArrayTable ? headerPart.slice(2, -2).trim() : headerPart.slice(1, -1).trim();
      if (!inner) {
        throw new CortexError(
          "config_parse_failed",
          `TOML 语法错误（第 ${i + 1} 行表头为空），已中止写入: ${targetPath}`,
        );
      }
      continue;
    }

    // Must be key = value
    let eqIdx = -1;
    let keyQuote: '"' | "'" | null = null;
    for (let j = 0; j < trimmed.length; j += 1) {
      const ch = trimmed[j];
      if (keyQuote) {
        if (keyQuote === '"' && ch === "\\") j += 1;
        else if (ch === keyQuote) keyQuote = null;
      } else {
        if (ch === '"' || ch === "'") keyQuote = ch;
        else if (ch === "=") {
          eqIdx = j;
          break;
        }
      }
    }
    if (eqIdx <= 0) {
      throw new CortexError(
        "config_parse_failed",
        `TOML 语法错误（第 ${i + 1} 行缺少 '=' 赋值），已中止写入: ${targetPath}`,
      );
    }
    const keyPart = trimmed.slice(0, eqIdx).trim();
    const valPart = trimmed.slice(eqIdx + 1).trim();
    if (!keyPart || !valPart || valPart.startsWith("=")) {
      throw new CortexError(
        "config_parse_failed",
        `TOML 语法错误（第 ${i + 1} 行键值对非法），已中止写入: ${targetPath}`,
      );
    }

    if (valPart.startsWith('"""')) {
      if (!valPart.slice(3).includes('"""')) inMultilineBasic = true;
      continue;
    }
    if (valPart.startsWith("'''")) {
      if (!valPart.slice(3).includes("'''")) inMultilineLiteral = true;
      continue;
    }

    let inStr: '"' | "'" | null = null;
    let braceDelta = 0;
    let bracketDelta = 0;
    for (let j = 0; j < valPart.length; j += 1) {
      const ch = valPart[j];
      if (inStr) {
        if (inStr === '"' && ch === "\\") j += 1;
        else if (ch === inStr) inStr = null;
      } else {
        if (ch === "#") break;
        if (ch === '"' || ch === "'") inStr = ch;
        else if (ch === "{") braceDelta += 1;
        else if (ch === "}") braceDelta -= 1;
        else if (ch === "[") bracketDelta += 1;
        else if (ch === "]") bracketDelta -= 1;
      }
    }
    if (inStr) {
      throw new CortexError(
        "config_parse_failed",
        `TOML 语法错误（第 ${i + 1} 行字符串未闭合），已中止写入: ${targetPath}`,
      );
    }
    if (braceDelta !== 0) {
      throw new CortexError(
        "config_parse_failed",
        `TOML 语法错误（第 ${i + 1} 行花括号不匹配），已中止写入: ${targetPath}`,
      );
    }
    if (bracketDelta < 0) {
      throw new CortexError(
        "config_parse_failed",
        `TOML 语法错误（第 ${i + 1} 行方括号不匹配），已中止写入: ${targetPath}`,
      );
    }
    arrayDepth += bracketDelta;
  }

  if (inMultilineBasic || inMultilineLiteral || arrayDepth > 0) {
    throw new CortexError(
      "config_parse_failed",
      `TOML 语法错误（文件末尾存在未闭合结构），已中止写入: ${targetPath}`,
    );
  }
  return lines;
}

function escapeTomlBasicString(val: string): string {
  let out = "";
  for (let i = 0; i < val.length; i += 1) {
    const ch = val[i];
    const code = val.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\b") out += "\\b";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function isTomlTableHeaderLine(trimmed: string): string | null {
  if (!trimmed.startsWith("[")) return null;
  let inQuote: '"' | "'" | null = null;
  let headerEnd = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inQuote) {
      if (inQuote === '"' && ch === "\\") {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "#") {
      break;
    } else if (ch === "]") {
      headerEnd = i;
    }
  }
  if (headerEnd === -1) return null;
  const candidate = trimmed.slice(0, headerEnd + 1).trim();
  if (candidate.startsWith("[[") && candidate.endsWith("]]")) {
    return candidate.slice(2, -2).trim();
  }
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    return candidate.slice(1, -1).trim();
  }
  return null;
}

function isCortexProviderSectionHeader(headerInner: string): boolean {
  const parts = headerInner
    .split(".")
    .map((p) => p.trim().replace(/^(['"])(.*)\1$/, "$2").toLowerCase());
  return parts[0] === "model_providers" && parts[1] === "cortex";
}

interface TomlScanState {
  inMultilineBasic: boolean;
  inMultilineLiteral: boolean;
  arrayDepth: number;
}

/**
 * Quote- and comment-aware TOML line scanner so `'"""'`, `"'''"`, or `# """`
 * never falsely enter multiline string mode and hide later section headers.
 */
function advanceTomlLineState(line: string, state: TomlScanState): void {
  let j = 0;
  while (j < line.length) {
    if (state.inMultilineBasic) {
      if (line[j] === "\\") {
        j += 2;
        continue;
      }
      if (line.startsWith('"""', j)) {
        state.inMultilineBasic = false;
        j += 3;
        continue;
      }
      j += 1;
      continue;
    }
    if (state.inMultilineLiteral) {
      if (line.startsWith("'''", j)) {
        state.inMultilineLiteral = false;
        j += 3;
        continue;
      }
      j += 1;
      continue;
    }

    const ch = line[j];
    if (ch === "#") {
      return;
    }
    if (line.startsWith('"""', j)) {
      state.inMultilineBasic = true;
      j += 3;
      continue;
    }
    if (line.startsWith("'''", j)) {
      state.inMultilineLiteral = true;
      j += 3;
      continue;
    }
    if (ch === '"') {
      j += 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
        } else if (line[j] === '"') {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      j += 1;
      while (j < line.length) {
        if (line[j] === "'") {
          j += 1;
          break;
        }
        j += 1;
      }
      continue;
    }
    if (ch === "[") {
      state.arrayDepth += 1;
    } else if (ch === "]") {
      state.arrayDepth = Math.max(0, state.arrayDepth - 1);
    }
    j += 1;
  }
}

/**
 * Validates and merges `[model_providers.cortex]` into Codex config.toml
 * without touching other sections or comments.
 */
function mergeCodexToml(
  existingRaw: string | null,
  input: ClientMergeInput,
  targetPath: string,
  maskKey: boolean,
): { mergedText: string; changedKeys: string[]; preservedItems: string[]; warnings?: string[] } {
  const raw = existingRaw ?? "";
  const lines = validateTomlSyntax(raw, targetPath);

  // Strip any existing [model_providers.cortex] and its child sub-tables while tracking multiline state
  const keptLines: string[] = [];
  let skippingCortex = false;
  const scanState: TomlScanState = {
    inMultilineBasic: false,
    inMultilineLiteral: false,
    arrayDepth: 0,
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!scanState.inMultilineBasic && !scanState.inMultilineLiteral && scanState.arrayDepth === 0) {
      const headerInner = isTomlTableHeaderLine(trimmed);
      if (headerInner !== null) {
        if (isCortexProviderSectionHeader(headerInner)) {
          skippingCortex = true;
          continue;
        }
        skippingCortex = false;
        keptLines.push(line);
        continue;
      }
    }
    if (!skippingCortex) keptLines.push(line);
    advanceTomlLineState(line, scanState);
  }

  const changedKeys = ["[model_providers.cortex]"];
  let contentLines = keptLines;

  if (input.setAsDefault) {
    // Update or insert top-level model / model_provider before the first real [section]
    let firstSectionIdx = -1;
    const headState: TomlScanState = {
      inMultilineBasic: false,
      inMultilineLiteral: false,
      arrayDepth: 0,
    };
    for (let idx = 0; idx < contentLines.length; idx += 1) {
      const l = contentLines[idx];
      const t = l.trim();
      if (
        !headState.inMultilineBasic &&
        !headState.inMultilineLiteral &&
        headState.arrayDepth === 0 &&
        isTomlTableHeaderLine(t) !== null
      ) {
        firstSectionIdx = idx;
        break;
      }
      advanceTomlLineState(l, headState);
    }
    if (firstSectionIdx === -1) firstSectionIdx = contentLines.length;
    const head = contentLines.slice(0, firstSectionIdx).filter(
      (l) => !/^\s*model\s*=/.test(l) && !/^\s*model_provider\s*=/.test(l),
    );
    const tail = contentLines.slice(firstSectionIdx);
    head.push(`model = "${escapeTomlBasicString(input.primaryRoute)}"`, `model_provider = "cortex"`);
    contentLines = [...head, ...tail];
    changedKeys.push("model", "model_provider");
  }

  while (contentLines.length > 0 && contentLines[contentLines.length - 1].trim() === "") {
    contentLines.pop();
  }
  const keyPreview = maskKey ? "••••••••" : input.apiKey;
  const cortexBlock = [
    ...(contentLines.length > 0 ? [""] : []),
    `[model_providers.cortex]`,
    `name = "Cortex"`,
    `base_url = "${escapeTomlBasicString(input.baseUrl.replace(/\/+$/, ""))}"`,
    `experimental_bearer_token = "${escapeTomlBasicString(keyPreview)}"`,
  ];

  return {
    mergedText: [...contentLines, ...cortexBlock].join("\n") + "\n",
    changedKeys,
    preservedItems: ["其他 [model_providers.*] 段落", "[mcp_servers.*] 配置", "原有注释与格式"],
  };
}

async function readExistingOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
      return null;
    }
    throw new CortexError("config_parse_failed", `无法读取配置文件: ${filePath}`, { cause: err });
  }
}

export async function listClientBackups(targetPath: string): Promise<string[]> {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const prefix = `${base}.cortex.bak.`;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(prefix))
    .sort()
    .reverse()
    .map((n) => path.join(dir, n));
}

async function pruneBackups(targetPath: string): Promise<void> {
  const backups = await listClientBackups(targetPath);
  for (const old of backups.slice(MAX_BACKUPS)) {
    await unlink(old).catch(() => {});
  }
}

export async function previewClientWrite(input: ClientMergeInput): Promise<ClientWritePreview> {
  const targetPath = input.configPathOverride || defaultClientConfigPath(input.clientId);
  const existingRaw = await readExistingOrNull(targetPath);
  const merged =
    input.clientId === "codex"
      ? mergeCodexToml(existingRaw, input, targetPath, true)
      : mergeJsonClient(existingRaw, input, targetPath, true);
  return {
    clientId: input.clientId,
    targetPath,
    backupPath: `${targetPath}.cortex.bak.${formatTimestamp()}`,
    exists: existingRaw !== null,
    changedKeys: merged.changedKeys,
    preservedItems: merged.preservedItems,
    previewText: merged.mergedText,
    ...(merged.warnings?.length ? { warnings: merged.warnings } : {}),
  };
}

async function writePrivateNewFile(filePath: string, content: string): Promise<void> {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fh = await open(filePath, flags, 0o600);
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await rm(filePath, { force: true }).catch(() => {});
    throw err;
  }
  await fh.close();
}

const fileWriteLocks = new Map<string, Promise<unknown>>();

function withFileLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(targetPath);
  const prev = fileWriteLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  fileWriteLocks.set(key, settled);
  void settled.finally(() => {
    if (fileWriteLocks.get(key) === settled) {
      fileWriteLocks.delete(key);
    }
  });
  return next;
}

export async function writeClientConfig(input: ClientMergeInput): Promise<{
  targetPath: string;
  backupPath: string | null;
  changedKeys: string[];
  warnings?: string[];
}> {
  const targetPath = input.configPathOverride || defaultClientConfigPath(input.clientId);
  return withFileLock(targetPath, async () => {
    const existingRaw = await readExistingOrNull(targetPath);
    const merged =
      input.clientId === "codex"
        ? mergeCodexToml(existingRaw, input, targetPath, false)
        : mergeJsonClient(existingRaw, input, targetPath, false);

    await mkdir(path.dirname(targetPath), { recursive: true });

    let backupPath: string | null = null;
    if (existingRaw !== null) {
      const baseBak = `${targetPath}.cortex.bak.${formatTimestamp()}`;
      const existingBaks = await listClientBackups(targetPath);
      backupPath = existingBaks.includes(baseBak)
        ? `${baseBak}-${String(Date.now() % 1000).padStart(3, "0")}-${randomBytes(2).toString("hex")}`
        : baseBak;
      // Create backup atomically with mode 0600 directly (avoids copyFile -> chmod world-readable window).
      try {
        await writePrivateNewFile(backupPath, existingRaw);
      } catch (err) {
        if ((err as { code?: string })?.code === "EEXIST") {
          backupPath = `${baseBak}-${String(Date.now() % 1000).padStart(3, "0")}-${randomBytes(3).toString("hex")}`;
          await writePrivateNewFile(backupPath, existingRaw);
        } else {
          throw err;
        }
      }
      await pruneBackups(targetPath);
    }

    // Atomic temp + fsync + rename with 0600 permissions
    const tmpPath = `${targetPath}.cortex.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    await writePrivateNewFile(tmpPath, merged.mergedText);
    await getPlatformAdapter().fs.replaceFileAtomic(tmpPath, targetPath);

    return {
      targetPath,
      backupPath,
      changedKeys: merged.changedKeys,
      ...(merged.warnings?.length ? { warnings: merged.warnings } : {}),
    };
  });
}

export async function restoreClientBackup(
  clientId: CliClientId,
  configPathOverride?: string,
): Promise<{ targetPath: string; restoredFrom: string }> {
  const targetPath = configPathOverride || defaultClientConfigPath(clientId);
  return withFileLock(targetPath, async () => {
    const backups = await listClientBackups(targetPath);
    if (backups.length === 0) {
      throw new CortexError("not_found", "未找到可恢复的备份文件");
    }
    const latest = backups[0];
    const st = await lstat(latest);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new CortexError("config_parse_failed", `拒绝从符号链接恢复备份: ${latest}`);
    }
    const content = await readFile(latest, "utf8");
    const tmpPath = `${targetPath}.cortex.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    await writePrivateNewFile(tmpPath, content);
    await getPlatformAdapter().fs.replaceFileAtomic(tmpPath, targetPath);
    return { targetPath, restoredFrom: latest };
  });
}
