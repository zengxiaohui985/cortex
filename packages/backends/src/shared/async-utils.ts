import { lstatSync, realpathSync, statSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CortexError, type CanonicalContentPart, type CanonicalMessage } from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import { formatToolCallsAsEnvelope, stripStrayDsmlWrappers } from "@cortex/protocol";

export class AsyncEventQueue<T> {
  private readonly items: T[] = [];
  private waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;
  private failure: unknown = undefined;
  private failed = false;

  push(item: T): void {
    if (this.closed || this.failed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as T, done: true });
    }
  }

  finish(): void {
    this.close();
  }

  fail(err: unknown): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.failure = err instanceof Error ? err : new Error(String(err));
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as T, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.failed) throw this.failure;
      if (this.closed) return;
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (next.done) {
        if (this.failed) throw this.failure;
        return;
      }
      yield next.value;
    }
  }

  consume(): AsyncIterable<T> {
    return this;
  }
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false });
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function maskPhone(phone: string): string {
  const s = phone.trim();
  if (s.length < 7) return s ? "***" : "";
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

export function extractPlainTextContent(
  content: CanonicalMessage["content"],
  separator = "",
): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is CanonicalContentPart => Boolean(p && p.type === "text" && p.text))
    .map((p) => p.text ?? "")
    .join(separator);
}

export function extractBase64Images(
  messages: readonly CanonicalMessage[],
): Array<{ type: "image"; data: string; mimeType: string }> {
  const out: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const p of m.content) {
      if (p.type !== "image_url" || !p.imageUrl) continue;
      const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(p.imageUrl.trim());
      if (match) {
        out.push({ type: "image", mimeType: match[1], data: match[2] });
      }
    }
  }
  return out;
}

export function formatPromptTranscript(messages: readonly CanonicalMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") continue;
    const text = extractPlainTextContent(m.content);
    if (m.role === "user") {
      parts.push(`User:\n${text}`);
    } else if (m.role === "assistant") {
      const cleanText = stripStrayDsmlWrappers(text);
      if (m.toolCalls?.length) {
        parts.push(
          `Assistant:\n${cleanText ? `${cleanText}\n` : ""}${formatToolCallsAsEnvelope(m.toolCalls)}`,
        );
      } else {
        parts.push(`Assistant:\n${cleanText}`);
      }
    } else if (m.role === "tool") {
      parts.push(`Tool result${m.toolCallId ? ` (${m.toolCallId})` : ""}:\n${text}`);
    }
  }
  return parts.join("\n\n");
}

export function extractImageUrls(content: CanonicalMessage["content"]): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const part of content) {
    if (part?.type === "image_url" && typeof part.imageUrl === "string" && part.imageUrl) {
      out.push(part.imageUrl);
    }
  }
  return out;
}

export async function assertOwnedRegularFile(filePath: string): Promise<string> {
  const pf = getPlatformAdapter();
  const resolved = path.resolve(filePath);
  const lst = await lstat(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`拒绝访问符号链接或非普通文件: ${filePath}`);
  }
  const real = await realpath(resolved);
  const expectedReal = path.join(await realpath(path.dirname(resolved)), path.basename(resolved));
  if (!pf.fs.pathsEqual(real, expectedReal)) {
    throw new Error(`拒绝访问符号链接目标: ${filePath}`);
  }
  const st = await stat(real);
  if (!st.isFile()) {
    throw new Error(`目标不是普通文件: ${filePath}`);
  }
  pf.fs.assertFileOwner(st, filePath);
  return real;
}

export function assertOwnedRegularFileSync(filePath: string): string {
  const pf = getPlatformAdapter();
  const resolved = path.resolve(filePath);
  const lst = lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`拒绝访问符号链接或非普通文件: ${filePath}`);
  }
  const real = realpathSync(resolved);
  const expectedReal = path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
  if (!pf.fs.pathsEqual(real, expectedReal)) {
    throw new Error(`拒绝访问符号链接目标: ${filePath}`);
  }
  const st = statSync(real);
  if (!st.isFile()) {
    throw new Error(`目标不是普通文件: ${filePath}`);
  }
  pf.fs.assertFileOwner(st, filePath);
  return real;
}

export async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  idleTimeoutMs: number = 120_000,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false });
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false }));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(new CortexError("timeout", "上游流式读取超时", { httpStatus: 504 }));
    }, idleTimeoutMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });

    reader.read().then(
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function* iterateSsePayloads(
  res: Response,
  signal: AbortSignal,
  opts: {
    label: string;
    idleTimeoutMs?: number;
    onRawFrame?: (raw: string) => void;
  },
): AsyncIterable<string> {
  const reader = res.body?.getReader();
  if (!reader) {
    throw new CortexError("upstream_error", `${opts.label} 响应流为空`, { httpStatus: 502 });
  }
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await readChunkWithAbort(reader, signal, opts.idleTimeoutMs ?? 120_000);
      if (done) {
        buf += dec.decode();
        break;
      }
      buf += dec.decode(value, { stream: true });
      while (true) {
        const m = /\r?\n\r?\n/.exec(buf);
        if (!m) break;
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            const after = line.slice(5);
            dataLines.push(after.startsWith(" ") ? after.slice(1) : after);
          }
        }
        if (dataLines.length === 0) continue;
        const payload = dataLines.join("\n");
        if (!payload.trim()) continue;
        opts.onRawFrame?.(payload);
        yield payload;
      }
    }
    const trailing = buf;
    if (trailing.trim()) {
      const dataLines: string[] = [];
      for (const line of trailing.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          const after = line.slice(5);
          dataLines.push(after.startsWith(" ") ? after.slice(1) : after);
        }
      }
      const payload = dataLines.join("\n");
      if (payload.trim()) {
        opts.onRawFrame?.(payload);
        yield payload;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
