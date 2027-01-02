import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { CanonicalMessage } from "@cortex/contracts";
import { assertOwnedRegularFile } from "../../shared/async-utils.ts";
import { getPlatformAdapter } from "@cortex/platform";

export interface CodeoMirrorTool {
  id: string;
  name: string;
  inputJson: string;
  outputText: string;
}

export type CodeoMirrorTurn =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      reasoning: string;
      tools: CodeoMirrorTool[];
      finish: "stop" | "tool-calls";
    };

export function defaultCodeoDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return getPlatformAdapter().apps.phanthy.defaultMirrorDbPath(env);
}

function canonicalTextOfContent(content: CanonicalMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : ""))
    .join("");
}

/** Remove opencode <env> / pure empty <system-reminder> wrappers for clean display text. */
export function cleanMirrorUserText(text: string): string {
  return text
    .replace(/<env>[\s\S]*?<\/env>/gi, "")
    .replace(/<system-reminder>\s*<\/system-reminder>/gi, "")
    .trim();
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return { input: raw };
}

/** Convert canonical messages into grouped Codeo user/assistant turns. */
export function buildCodeoMirrorTurnsFromCanonical(
  messages: CanonicalMessage[],
): CodeoMirrorTurn[] {
  if (!Array.isArray(messages)) return [];
  const out: CodeoMirrorTurn[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.role === "system" || msg.role === "developer") continue;
    if (msg.role === "user") {
      const text = cleanMirrorUserText(canonicalTextOfContent(msg.content));
      if (text) out.push({ role: "user", text });
      continue;
    }
    if (msg.role === "tool") continue;
    if (msg.role === "assistant") {
      const text = canonicalTextOfContent(msg.content);
      const reasoning = typeof msg.reasoningContent === "string" ? msg.reasoningContent : "";
      const calls = (msg.toolCalls ?? []).map((tc) => ({
        id: String(tc.id || `call_${randomBytes(6).toString("hex")}`),
        name: tc.name,
        arguments: typeof tc.arguments === "string" ? tc.arguments : "{}",
      }));
      const tools: CodeoMirrorTool[] = [];
      const remaining = new Map(calls.map((c) => [c.id, c] as const));
      let j = i + 1;
      for (; j < messages.length; j += 1) {
        const next = messages[j];
        if (!next || next.role !== "tool") break;
        const tcId = String(next.toolCallId || "");
        const call = remaining.get(tcId);
        if (!call) continue;
        remaining.delete(tcId);
        tools.push({
          id: call.id,
          name: call.name,
          inputJson: call.arguments,
          outputText: canonicalTextOfContent(next.content),
        });
      }
      for (const call of remaining.values()) {
        tools.push({
          id: call.id,
          name: call.name,
          inputJson: call.arguments,
          outputText: "",
        });
      }
      i = j - 1;
      if (!text && !reasoning && tools.length === 0) continue;
      out.push({
        role: "assistant",
        text,
        reasoning,
        tools,
        finish: tools.length > 0 ? "tool-calls" : "stop",
      });
    }
  }
  return out;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const rec = v as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
    .join(",")}}`;
}

export function mirrorTurnKey(turn: CodeoMirrorTurn): string {
  // Exclude reasoning: callers often omit reasoning_content on subsequent turns.
  if (turn.role === "user") return sha256Hex(`u\u0001${turn.text}`);
  const parts = [
    "a",
    turn.text,
    ...turn.tools.map((t) => `${t.name}:${canonicalJson(safeParseArgs(t.inputJson))}:${t.outputText}`),
  ];
  return sha256Hex(parts.join("\u0001"));
}

function toolTitle(name: string, args: Record<string, unknown>): string {
  if (typeof args.command === "string" && args.command) return args.command.slice(0, 80);
  if (typeof args.filePath === "string" && args.filePath) return args.filePath.slice(0, 80);
  return name;
}

function buildPartDataList(
  turn: CodeoMirrorTurn,
  startMs: number,
  endMs: number,
): Array<Record<string, unknown>> {
  if (turn.role === "user") {
    return [{ type: "text", text: turn.text }];
  }
  const parts: Array<Record<string, unknown>> = [{ type: "step-start" }];
  if (turn.reasoning.trim()) {
    parts.push({
      type: "reasoning",
      text: turn.reasoning,
      time: { start: startMs, end: endMs },
    });
  }
  if (turn.text.trim()) {
    parts.push({
      type: "text",
      text: turn.text,
      time: { start: startMs, end: endMs },
    });
  }
  for (const t of turn.tools) {
    const args = safeParseArgs(t.inputJson);
    parts.push({
      type: "tool",
      tool: t.name,
      callID: t.id,
      state: {
        status: "completed",
        input: args,
        output: t.outputText,
        metadata: { output: t.outputText, truncated: false },
        title: toolTitle(t.name, args),
        time: { start: startMs, end: endMs },
      },
    });
  }
  return parts;
}

function buildMessageInfoData(
  turn: CodeoMirrorTurn,
  opts: {
    parentId?: string;
    workDir: string;
    model: string;
    startMs: number;
    endMs: number;
  },
): Record<string, unknown> {
  if (turn.role === "user") {
    return {
      role: "user",
      time: { created: opts.startMs },
      agent: "build",
      model: { providerID: "phanthy", modelID: opts.model },
    };
  }
  return {
    ...(opts.parentId ? { parentID: opts.parentId } : {}),
    role: "assistant",
    mode: "build",
    agent: "build",
    path: { cwd: opts.workDir, root: "/" },
    cost: 0,
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } },
    modelID: opts.model,
    providerID: "phanthy",
    time: { created: opts.startMs, completed: opts.endMs },
    finish: turn.finish,
  };
}

function fingerprintFromStoredParts(
  role: string,
  parts: Array<Record<string, unknown>>,
): string | undefined {
  if (role === "user") {
    const text = parts
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => String(p.text))
      .join("");
    return mirrorTurnKey({ role: "user", text });
  }
  if (role === "assistant") {
    let reasoning = "";
    let text = "";
    const tools: CodeoMirrorTool[] = [];
    for (const p of parts) {
      if (p.type === "reasoning" && typeof p.text === "string") {
        reasoning = reasoning ? `${reasoning}\n${p.text}` : p.text;
      } else if (p.type === "text" && typeof p.text === "string") {
        text += p.text;
      } else if (p.type === "tool") {
        const st = (p.state ?? {}) as Record<string, unknown>;
        tools.push({
          id: String(p.callID || ""),
          name: String(p.tool || ""),
          inputJson: JSON.stringify(st.input ?? {}),
          outputText: typeof st.output === "string" ? st.output : "",
        });
      }
    }
    return mirrorTurnKey({
      role: "assistant",
      text,
      reasoning,
      tools,
      finish: tools.length ? "tool-calls" : "stop",
    });
  }
  return undefined;
}

type SqliteDb = {
  exec: (sql: string) => void;
  prepare: (sql: string) => {
    run: (...params: unknown[]) => unknown;
    all: (...params: unknown[]) => Array<Record<string, unknown>>;
    get: (...params: unknown[]) => Record<string, unknown> | undefined;
  };
  close: () => void;
};

export interface CodeoMirrorStoreOptions {
  dbPath?: string;
  now?: () => number;
}

/**
 * Mirrors conversation turns into local phanthy-codeo SQLite (message + part)
 * so PhanthyWork's sidebar displays the session and transcript without triggering inference.
 */
export class CodeoMirrorStore {
  private readonly dbPath: string;
  private readonly now: () => number;

  constructor(options: CodeoMirrorStoreOptions = {}) {
    this.dbPath = options.dbPath ?? defaultCodeoDbPath();
    this.now = options.now ?? (() => Date.now());
  }

  private async open(): Promise<SqliteDb | undefined> {
    if (!existsSync(this.dbPath)) return undefined;
    try {
      const safePath = await assertOwnedRegularFile(this.dbPath);
      const mod = await import("node:sqlite");
      const db = new mod.DatabaseSync(safePath) as unknown as SqliteDb;
      db.exec("PRAGMA busy_timeout = 5000;");
      return db;
    } catch {
      return undefined;
    }
  }

  private storedKeysAndMaxTime(
    db: SqliteDb,
    sessionId: string,
  ): { counts: Map<string, number>; maxTime: number; lastUserMsgId?: string } {
    const msgRows = db
      .prepare(
        "SELECT id, data, time_created FROM message WHERE session_id=? ORDER BY time_created ASC, id ASC",
      )
      .all(sessionId);
    const partRows = db
      .prepare("SELECT message_id, data FROM part WHERE session_id=? ORDER BY id ASC")
      .all(sessionId);
    const byMsg = new Map<string, Array<Record<string, unknown>>>();
    for (const pr of partRows) {
      const mid = String(pr.message_id ?? "");
      try {
        const arr = byMsg.get(mid) ?? [];
        arr.push(JSON.parse(String(pr.data ?? "{}")) as Record<string, unknown>);
        byMsg.set(mid, arr);
      } catch {
        // ignore malformed rows
      }
    }
    const counts = new Map<string, number>();
    let maxTime = 0;
    let lastUserMsgId: string | undefined;
    for (const row of msgRows) {
      const tc = row.time_created;
      if (typeof tc === "number" && tc > maxTime) maxTime = tc;
      let info: { role?: string } = {};
      try {
        info = JSON.parse(String(row.data ?? "{}")) as { role?: string };
      } catch {
        // ignore
      }
      const id = String(row.id ?? "");
      const parts = byMsg.get(id) ?? [];
      if (info.role) {
        const key = fingerprintFromStoredParts(info.role, parts);
        if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      if (info.role === "user") lastUserMsgId = id;
    }
    return { counts, maxTime, lastUserMsgId };
  }

  async syncTurns(options: {
    sessionId: string;
    workDir: string;
    model: string;
    turns: CodeoMirrorTurn[];
  }): Promise<{ inserted: number; lastUserMessageId?: string }> {
    const db = await this.open();
    if (!db) return { inserted: 0 };
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const sRow = db
          .prepare("SELECT metadata FROM session WHERE id=?")
          .get(options.sessionId);
        if (!sRow) {
          db.exec("ROLLBACK");
          return { inserted: 0 };
        }
        let meta: Record<string, unknown> = {};
        try {
          const parsed = sRow.metadata ? JSON.parse(String(sRow.metadata)) : {};
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          // ignore
        }
        const nextMeta = {
          ...meta,
          permissionMode:
            typeof meta.permissionMode === "string" ? meta.permissionMode : "default",
          source: "desktop-home-prewarm",
          workspaceKind: "task",
          desktopWorkDir: options.workDir,
          workDir: options.workDir,
          desktopBackend: "phanthy-codeo",
        };
        const metaJson = JSON.stringify(nextMeta);
        if (metaJson !== JSON.stringify(meta)) {
          db.prepare("UPDATE session SET metadata=? WHERE id=?").run(
            metaJson,
            options.sessionId,
          );
        }

        const existing = this.storedKeysAndMaxTime(db, options.sessionId);
        const seenNow = new Map<string, number>();
        const toInsert: CodeoMirrorTurn[] = [];
        for (const turn of options.turns) {
          const key = mirrorTurnKey(turn);
          const ord = (seenNow.get(key) ?? 0) + 1;
          seenNow.set(key, ord);
          if (ord <= (existing.counts.get(key) ?? 0)) continue;
          toInsert.push(turn);
        }

        const now = this.now();
        let cursor = Math.max(now - toInsert.length * 2 - 10, existing.maxTime);
        let lastUserMessageId = existing.lastUserMsgId;
        let partSeq = 0;
        const stamp = () => {
          cursor += 1;
          return cursor;
        };
        const newMsgId = () => `msg_${randomBytes(16).toString("hex")}`;
        const nextPartId = () => {
          partSeq += 1;
          const seq = (partSeq % 0xffffffffffff).toString(16).padStart(12, "0");
          return `prt_${seq}${randomBytes(8).toString("hex")}`;
        };

        const insMsg = db.prepare(
          "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)",
        );
        const insPart = db.prepare(
          "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)",
        );

        for (const turn of toInsert) {
          const startMs = stamp();
          const endMs = stamp();
          const info = buildMessageInfoData(turn, {
            parentId: turn.role === "assistant" ? lastUserMessageId : undefined,
            workDir: options.workDir,
            model: options.model,
            startMs,
            endMs,
          });
          const mid = newMsgId();
          insMsg.run(mid, options.sessionId, startMs, endMs, JSON.stringify(info));
          for (const pd of buildPartDataList(turn, startMs, endMs)) {
            insPart.run(
              nextPartId(),
              mid,
              options.sessionId,
              startMs,
              endMs,
              JSON.stringify(pd),
            );
          }
          if (turn.role === "user") lastUserMessageId = mid;
        }
        if (toInsert.length > 0) {
          db.prepare("UPDATE session SET time_updated=? WHERE id=?").run(
            Math.max(now, cursor),
            options.sessionId,
          );
        }
        db.exec("COMMIT");
        return { inserted: toInsert.length, lastUserMessageId };
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
    } catch {
      return { inserted: 0 };
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

export async function mirrorAssistantStreamResult(
  store: CodeoMirrorStore,
  options: {
    sessionId: string;
    workDir: string;
    model: string;
    text: string;
    reasoning: string;
    finishReason: string | null;
    toolCalls: Array<{ name: string; arguments: string }>;
  },
): Promise<void> {
  if (options.finishReason === "tool_calls") return;
  if (!options.text.trim() && !options.reasoning.trim()) return;
  await store.syncTurns({
    sessionId: options.sessionId,
    workDir: options.workDir,
    model: options.model,
    turns: [
      {
        role: "assistant",
        text: options.text,
        reasoning: options.reasoning,
        tools: [],
        finish: "stop",
      },
    ],
  });
}
