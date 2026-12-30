import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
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

function parseJsonObjectStrict(raw: string, filePath: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(stripJsonc(raw)) as unknown;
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

function mergeJsonClient(
  existingRaw: string | null,
  input: ClientMergeInput,
  targetPath: string,
  maskKey: boolean,
): { mergedText: string; changedKeys: string[]; preservedItems: string[] } {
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
  const providerName = input.providerName || "Cortex";
  const prevProviders =
    root.provider && typeof root.provider === "object" && !Array.isArray(root.provider)
      ? { ...(root.provider as Record<string, unknown>) }
      : {};
  const existingProvider =
    prevProviders[providerKey] &&
    typeof prevProviders[providerKey] === "object" &&
    !Array.isArray(prevProviders[providerKey])
      ? (prevProviders[providerKey] as Record<string, unknown>)
      : {};
  const existingModels =
    existingProvider.models &&
    typeof existingProvider.models === "object" &&
    !Array.isArray(existingProvider.models)
      ? { ...(existingProvider.models as Record<string, unknown>) }
      : {};
  const prevSyncedSet = new Set(input.previousSyncedRoutes ?? []);
  const nextRouteNames = new Set(input.routes.map((r) => r.name));
  // Preserve historical custom models; only remove previously synced routes unchecked now.
  for (const oldName of prevSyncedSet) {
    if (!nextRouteNames.has(oldName)) {
      delete existingModels[oldName];
    }
  }
  const modelsMap: Record<string, unknown> = { ...existingModels };
  for (const r of input.routes) {
    if (input.clientId === "opencode") {
      const limit: Record<string, number> = {};
      if (r.contextWindow) limit.context = r.contextWindow;
      if (r.maxOutputTokens) limit.output = r.maxOutputTokens;
      modelsMap[r.name] = {
        name: r.label,
        attachment: true,
        tool_call: true,
        modalities: {
          input: ["text", "image"],
          output: ["text"],
        },
        reasoning: r.reasoning !== false,
        interleaved: { field: "reasoning_content" },
        ...(Object.keys(limit).length > 0 ? { limit } : {}),
        variants: {
          low: { reasoningEffort: "low" },
          medium: { reasoningEffort: "medium" },
          high: { reasoningEffort: "high" },
          xhigh: { reasoningEffort: "xhigh" },
        },
      };
    } else {
      modelsMap[r.name] = {
        name: r.label,
        ...(r.contextWindow ? { limit: { context: r.contextWindow } } : {}),
      };
    }
  }
  if (input.clientId === "opencode") {
    prevProviders[providerKey] = {
      npm: "@ai-sdk/openai-compatible",
      name: providerName,
      options: {
        baseURL: input.baseUrl.replace(/\/+$/, ""),
        apiKey: keyVal,
        includeUsage: true,
      },
      models: modelsMap,
    };
  } else {
    prevProviders[providerKey] = {
      options: {
        baseURL: input.baseUrl.replace(/\/+$/, ""),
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
  };
}

/**
 * Lightweight line-based TOML syntax validator that rejects malformed headers,
 * invalid assignments, and unclosed quotes before any backup or write.
 */
function validateTomlSyntax(raw: string, targetPath: string): string[] {
  const lines = raw ? raw.split(/\r?\n/) : [];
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
      const commentIdx = trimmed.indexOf("#");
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

/**
 * Validates and merges `[model_providers.cortex]` into Codex config.toml
 * without touching other sections or comments.
 */
function mergeCodexToml(
  existingRaw: string | null,
  input: ClientMergeInput,
  targetPath: string,
  maskKey: boolean,
): { mergedText: string; changedKeys: string[]; preservedItems: string[] } {
  const raw = existingRaw ?? "";
  const lines = validateTomlSyntax(raw, targetPath);

  // Strip any existing [model_providers.cortex] and its child sub-tables while keeping everything else verbatim
  const keptLines: string[] = [];
  let skippingCortex = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed) && !trimmed.startsWith("#")) {
      if (/^\[model_providers\.cortex(?:\.|\])/i.test(trimmed)) {
        skippingCortex = true;
        continue;
      }
      skippingCortex = false;
    }
    if (!skippingCortex) keptLines.push(line);
  }

  const changedKeys = ["[model_providers.cortex]"];
  let contentLines = keptLines;

  if (input.setAsDefault) {
    // Update or insert top-level model / model_provider before the first [section]
    let firstSectionIdx = contentLines.findIndex((l) => /^\[/.test(l.trim()));
    if (firstSectionIdx === -1) firstSectionIdx = contentLines.length;
    const head = contentLines.slice(0, firstSectionIdx).filter(
      (l) => !/^\s*model\s*=/.test(l) && !/^\s*model_provider\s*=/.test(l),
    );
    const tail = contentLines.slice(firstSectionIdx);
    head.push(`model = "${input.primaryRoute}"`, `model_provider = "cortex"`);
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
    `base_url = "${input.baseUrl.replace(/\/+$/, "")}"`,
    `experimental_bearer_token = "${keyPreview}"`,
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
  };
}

export async function writeClientConfig(input: ClientMergeInput): Promise<{
  targetPath: string;
  backupPath: string | null;
  changedKeys: string[];
}> {
  const targetPath = input.configPathOverride || defaultClientConfigPath(input.clientId);
  const existingRaw = await readExistingOrNull(targetPath);
  const merged =
    input.clientId === "codex"
      ? mergeCodexToml(existingRaw, input, targetPath, false)
      : mergeJsonClient(existingRaw, input, targetPath, false);

  await mkdir(path.dirname(targetPath), { recursive: true });

  let backupPath: string | null = null;
  if (existingRaw !== null) {
    backupPath = `${targetPath}.cortex.bak.${formatTimestamp()}`;
    // Avoid collision when writing multiple times in the same second
    const existingBaks = await listClientBackups(targetPath);
    if (existingBaks.includes(backupPath)) {
      backupPath = `${backupPath}-${String(Date.now()).slice(-3)}`;
    }
    await copyFile(targetPath, backupPath);
    await chmod(backupPath, 0o600).catch(() => {});
    await pruneBackups(targetPath);
  }

  // Atomic temp + fsync + rename with 0600 permissions
  const tmpPath = `${targetPath}.cortex.tmp.${process.pid}.${Date.now()}`;
  const fh = await open(tmpPath, "w", 0o600);
  try {
    await fh.writeFile(merged.mergedText, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await getPlatformAdapter().fs.replaceFileAtomic(tmpPath, targetPath);

  return {
    targetPath,
    backupPath,
    changedKeys: merged.changedKeys,
  };
}

export async function restoreClientBackup(
  clientId: CliClientId,
  configPathOverride?: string,
): Promise<{ targetPath: string; restoredFrom: string }> {
  const targetPath = configPathOverride || defaultClientConfigPath(clientId);
  const backups = await listClientBackups(targetPath);
  if (backups.length === 0) {
    throw new CortexError("not_found", "未找到可恢复的备份文件");
  }
  const latest = backups[0];
  const content = await readFile(latest, "utf8");
  const tmpPath = `${targetPath}.cortex.tmp.${process.pid}`;
  const fh = await open(tmpPath, "w", 0o600);
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await getPlatformAdapter().fs.replaceFileAtomic(tmpPath, targetPath);
  return { targetPath, restoredFrom: latest };
}
