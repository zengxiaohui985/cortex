import { CortexError, type CanonicalEvent, type ToolCall } from "@cortex/contracts";

const CONTEXT_OVERFLOW_RE =
  /(?:maximum context length is|context_length_exceeded|prompt is too long|exceeds (?:the )?(?:maximum )?context window)/i;

export async function throwUpstreamHttpError(
  res: Response,
  label: string,
): Promise<never> {
  let bodyText = "";
  try {
    bodyText = (await res.text()).slice(0, 8_192);
  } catch {
    // ignore
  }
  if (res.status === 401) {
    throw new CortexError("auth_required", `${label} 认证失败 (HTTP 401)`, {
      httpStatus: 401,
      retryable: false,
    });
  }
  if (res.status === 402 || res.status === 429) {
    throw new CortexError("rate_limited", `${label} 触发限流或额度不足 (HTTP ${res.status})`, {
      httpStatus: res.status === 402 ? 402 : 429,
      retryable: res.status === 429,
    });
  }
  if (CONTEXT_OVERFLOW_RE.test(bodyText)) {
    throw new CortexError("context_overflow", `${label} 上下文窗口溢出`, {
      httpStatus: 400,
      retryable: true,
    });
  }
  throw new CortexError(
    "upstream_error",
    `${label} 上游返回 HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
    { httpStatus: res.status >= 500 ? 502 : res.status, retryable: res.status >= 500 },
  );
}

interface ToolCallAcc {
  id: string;
  name: string;
  arguments: string;
}

export async function* streamOpenAIChatResponse(
  res: Response,
  opts: {
    strict: boolean;
    signal: AbortSignal;
    label?: string;
    onRawFrame?: (raw: string) => void;
  },
): AsyncIterable<CanonicalEvent> {
  const label = opts.label || "upstream";
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    const rawText = await res.text();
    opts.onRawFrame?.(rawText);
    const json = JSON.parse(rawText) as {
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const choice = json.choices?.[0];
    const msg = choice?.message;
    const rc = msg?.reasoning_content ?? msg?.reasoning;
    if (rc) yield { type: "reasoning_delta", text: rc };
    if (msg?.content) yield { type: "text_delta", text: msg.content };
    if (Array.isArray(msg?.tool_calls)) {
      for (let i = 0; i < msg.tool_calls.length; i += 1) {
        const tc = msg.tool_calls[i];
        yield {
          type: "tool_call",
          call: {
            id: tc.id || `call_${i}`,
            name: tc.function?.name || "",
            arguments: tc.function?.arguments || "{}",
          },
        };
      }
    }
    if (json.usage) {
      yield {
        type: "usage",
        usage: {
          promptTokens: json.usage.prompt_tokens ?? 0,
          completionTokens: json.usage.completion_tokens ?? 0,
          totalTokens:
            json.usage.total_tokens ??
            (json.usage.prompt_tokens ?? 0) + (json.usage.completion_tokens ?? 0),
          ...(json.usage.prompt_tokens_details?.cached_tokens != null
            ? { cachedTokens: json.usage.prompt_tokens_details.cached_tokens }
            : {}),
        },
      };
    }
    yield {
      type: "done",
      finishReason: choice?.finish_reason === "tool_calls" ? "tool_calls" : "stop",
    };
    return;
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new CortexError("upstream_error", `${label} 响应流为空`, { httpStatus: 502 });
  }

  const decoder = new TextDecoder();
  let buf = "";
  let doneSeen = false;
  let finishReason: string | null = null;
  let sawText = false;
  const calls = new Map<number, ToolCallAcc>();

  try {
    while (true) {
      if (opts.signal.aborted) {
        throw new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false });
      }
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      while (true) {
        const m = /\r?\n\r?\n/.exec(buf);
        if (!m) break;
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length === 0) continue;
        const payload = dataLines.join("\n").trim();
        if (!payload) continue;
        opts.onRawFrame?.(payload);
        if (payload === "[DONE]") {
          doneSeen = true;
          continue;
        }
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          throw new CortexError("upstream_error", `${label} SSE 帧 JSON 解析失败`, {
            httpStatus: 502,
          });
        }
        if (chunk.error && typeof chunk.error === "object") {
          const e = chunk.error as { message?: string; code?: string };
          if (CONTEXT_OVERFLOW_RE.test(e.message || e.code || "")) {
            throw new CortexError("context_overflow", e.message || "上下文溢出", {
              httpStatus: 400,
              retryable: true,
            });
          }
          throw new CortexError("upstream_error", `${label}: ${e.message || e.code || "stream error"}`, {
            httpStatus: 502,
          });
        }
        const choices = Array.isArray(chunk.choices)
          ? (chunk.choices as Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string | null;
                  type?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
              finish_reason?: string | null;
            }>)
          : [];
        const c0 = choices[0];
        if (c0?.delta) {
          const rc = c0.delta.reasoning_content ?? c0.delta.reasoning;
          if (typeof rc === "string" && rc.length > 0) {
            yield { type: "reasoning_delta", text: rc };
          }
          if (typeof c0.delta.content === "string" && c0.delta.content.length > 0) {
            sawText = true;
            yield { type: "text_delta", text: c0.delta.content };
          }
          if (Array.isArray(c0.delta.tool_calls)) {
            for (const tc of c0.delta.tool_calls) {
              if (opts.strict && tc.type && tc.type !== "function") {
                throw new CortexError("upstream_error", `${label} 非法 tool_call type: ${tc.type}`, {
                  httpStatus: 502,
                });
              }
              const idx =
                typeof tc.index === "number"
                  ? tc.index
                  : calls.size > 0
                    ? calls.size - 1
                    : 0;
              const acc = calls.get(idx) ?? { id: "", name: "", arguments: "" };
              // Phai-A1 quirk: subsequent argument deltas may send id: null or ""
              if (typeof tc.id === "string" && tc.id.trim().length > 0) {
                if (opts.strict && acc.id && acc.id !== tc.id) {
                  throw new CortexError("upstream_error", `${label} tool_call id 冲突`, {
                    httpStatus: 502,
                  });
                }
                acc.id = tc.id;
              }
              if (typeof tc.function?.name === "string" && tc.function.name.length > 0) {
                acc.name += tc.function.name;
              }
              if (typeof tc.function?.arguments === "string" && tc.function.arguments.length > 0) {
                acc.arguments += tc.function.arguments;
              }
              calls.set(idx, acc);
            }
          }
        }
        if (c0?.finish_reason) {
          if (opts.strict && finishReason && finishReason !== c0.finish_reason) {
            throw new CortexError("upstream_error", `${label} finish_reason 冲突`, {
              httpStatus: 502,
            });
          }
          finishReason = c0.finish_reason;
        }
        const usage = chunk.usage as
          | {
              prompt_tokens?: number;
              completion_tokens?: number;
              total_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
            }
          | undefined;
        if (usage && typeof usage === "object") {
          const p = usage.prompt_tokens ?? 0;
          const c = usage.completion_tokens ?? 0;
          yield {
            type: "usage",
            usage: {
              promptTokens: p,
              completionTokens: c,
              totalTokens: usage.total_tokens ?? p + c,
              ...(usage.prompt_tokens_details?.cached_tokens != null
                ? { cachedTokens: usage.prompt_tokens_details.cached_tokens }
                : {}),
            },
          };
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (opts.strict && (!doneSeen || !finishReason)) {
    throw new CortexError("upstream_error", `${label} 事件流在结束标记前中断`, {
      httpStatus: 502,
    });
  }
  if (!opts.strict && !doneSeen && !finishReason) {
    throw new CortexError("upstream_error", `${label} 事件流未正常完成`, {
      httpStatus: 502,
    });
  }
  if (!sawText && calls.size === 0) {
    throw new CortexError("upstream_error", `${label} 返回空响应`, { httpStatus: 502 });
  }

  const ordered = [...calls.entries()].sort((a, b) => a[0] - b[0]);
  for (const [idx, acc] of ordered) {
    const call: ToolCall = {
      id: acc.id || `call_${idx}`,
      name: acc.name,
      arguments: acc.arguments || "{}",
    };
    yield { type: "tool_call", call };
  }

  yield {
    type: "done",
    finishReason:
      finishReason === "tool_calls" || ordered.length > 0
        ? "tool_calls"
        : finishReason === "length"
          ? "length"
          : "stop",
  };
}
