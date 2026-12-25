import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { body, json } from "./http-utils.ts";
import {
  handleChatCompletions,
  type ChatPipelineDeps,
} from "./chat-pipeline.ts";
import {
  AnthropicStreamTranslator,
  ResponsesStreamTranslator,
  anthropicToOpenAIRequest,
  convertResponsesRequest,
  openAIToAnthropicResponse,
  openAIToResponsesResponse,
} from "../../packages/core/protocol-ir.ts";
import { StringDecoder } from "node:string_decoder";
import { BackendError } from "../../packages/backend-adapters/error.ts";
import { emitErrorEvent } from "../../packages/core/error-log.ts";
import {
  PRIVACY_RULES,
  loadPrivacyEngine,
  mergeAdjacentTextParts,
  privacyBlocked,
  privacyConfigured,
  type PrivacyRule,
} from "../../packages/core/privacy-pipeline.ts";

export type BridgeProtocol = "anthropic" | "openai-responses";

const ATTACHMENT_BLOCK_TYPES = new Set([
  "image",
  "input_image",
  "image_url",
  "file",
  "input_file",
  "file_url",
  "document",
  "audio",
  "input_audio",
  "audio_url",
  "video",
  "input_video",
  "video_url",
]);

const ATTACHMENT_BLOCK_KEYS = new Set([
  "image_url",
  "input_image",
  "file",
  "input_file",
  "file_data",
  "file_url",
  "input_audio",
  "audio_url",
  "input_video",
  "video_url",
]);

/**
 * The bridge silently drops protocol blocks it cannot represent (attachments,
 * signed thinking, encrypted reasoning). With privacy enabled that would make
 * the request unscannable, so reject those blocks before conversion instead of
 * forwarding or silently rewriting them.
 */
function assertBridgeContentScannable(block: any): void {
  if (Array.isArray(block)) {
    for (const item of block) assertBridgeContentScannable(item);
    return;
  }
  if (!block || typeof block !== "object") return;
  const type = typeof block.type === "string" ? block.type : "";
  if (ATTACHMENT_BLOCK_TYPES.has(type))
    throw privacyBlocked("privacy_binary_attachment");
  for (const key of Object.keys(block)) {
    if (
      key === "signature" ||
      key === "thinking_signature" ||
      key === "encrypted_content" ||
      key === "redacted_thinking"
    ) {
      const value = block[key];
      if (value !== null && value !== undefined && value !== "")
        throw privacyBlocked("privacy_signed_content");
    }
    if (key === "source") throw privacyBlocked("privacy_binary_attachment");
    if (ATTACHMENT_BLOCK_KEYS.has(key))
      throw privacyBlocked("privacy_binary_attachment");
  }
  // Only follow nested content containers; tool input/arguments must be
  // masked by the unified pipeline instead of being rejected as attachments.
  if ("content" in block) assertBridgeContentScannable(block.content);
  if (Array.isArray((block as any).output))
    assertBridgeContentScannable((block as any).output);
}

function assertBridgeRequestScannable(
  body: any,
  protocol: BridgeProtocol,
): void {
  if (protocol === "anthropic") {
    assertBridgeContentScannable(body?.system);
    for (const message of Array.isArray(body?.messages) ? body.messages : [])
      assertBridgeContentScannable(message?.content);
    return;
  }
  for (const item of Array.isArray(body?.input) ? body.input : []) {
    if (item && typeof item === "object") {
      assertBridgeContentScannable(item?.content);
      assertBridgeContentScannable(item);
    }
  }
}

async function bridgePrivacyRules(
  config: any,
): Promise<readonly PrivacyRule[]> {
  try {
    const engine = await loadPrivacyEngine();
    const policy = engine.resolvePolicy(config);
    if (Array.isArray(policy.rules)) return policy.rules as PrivacyRule[];
  } catch {
    // The privacy pipeline re-resolves the policy and reports invalid config.
  }
  return PRIVACY_RULES;
}

function mergeTextRuns(value: any, rules: readonly PrivacyRule[]): any {
  if (!Array.isArray(value)) return value;
  return mergeAdjacentTextParts(value, rules).map((part) => {
    if (!part || typeof part !== "object") return part;
    const next: Record<string, any> = { ...part };
    if (Array.isArray(next.content))
      next.content = mergeTextRuns(next.content, rules);
    if (Array.isArray(next.output))
      next.output = mergeTextRuns(next.output, rules);
    return next;
  });
}

function mergeBridgeRequestText(
  body: any,
  protocol: BridgeProtocol,
  rules: readonly PrivacyRule[],
): void {
  if (protocol === "anthropic") {
    if (Array.isArray(body?.system))
      body.system = mergeTextRuns(body.system, rules);
    for (const message of Array.isArray(body?.messages) ? body.messages : []) {
      if (
        message &&
        typeof message === "object" &&
        Array.isArray(message.content)
      )
        message.content = mergeTextRuns(message.content, rules);
    }
    return;
  }
  for (const item of Array.isArray(body?.input) ? body.input : []) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.content))
      item.content = mergeTextRuns(item.content, rules);
    if (Array.isArray(item.output))
      item.output = mergeTextRuns(item.output, rules);
  }
}

/**
 * Bridge an Anthropic Messages (/v1/messages) or OpenAI Responses (/v1/responses)
 * HTTP request through Cortex's unified chat-pipeline and translate the response
 * (JSON or SSE stream) back to the caller's native wire format.
 */
export async function handleBridgedProtocol(
  req: IncomingMessage,
  res: ServerResponse,
  protocol: BridgeProtocol,
  deps: ChatPipelineDeps,
) {
  let rawBody: any;
  try {
    rawBody = await body(req);
  } catch {
    emitErrorEvent({
      event: "bridge_invalid_json",
      request_id: deps.id,
      endpoint: protocol === "anthropic" ? "/v1/messages" : "/v1/responses",
      http_status: 400,
      stage: "parse_request",
      error_code: "invalid_json",
      error_reason: "bridge_invalid_json",
      duration_ms: Date.now() - deps.started,
    });
    return json(res, 400, {
      error: {
        type: "invalid_request_error",
        code: "invalid_json",
        message: "Request body must be valid JSON",
      },
    });
  }

  if (privacyConfigured(deps.config)) {
    try {
      assertBridgeRequestScannable(rawBody, protocol);
      mergeBridgeRequestText(
        rawBody,
        protocol,
        await bridgePrivacyRules(deps.config),
      );
    } catch (error) {
      const failure =
        error instanceof BackendError
          ? error
          : privacyBlocked("privacy_bridge_content_blocked");
      emitErrorEvent({
        event: "bridge_privacy_blocked",
        request_id: deps.id,
        endpoint: protocol === "anthropic" ? "/v1/messages" : "/v1/responses",
        http_status: 422,
        stage: "parse_request",
        error_code: failure.code,
        error_reason: failure.reason,
        duration_ms: Date.now() - deps.started,
      });
      if (protocol === "anthropic") {
        return json(res, 422, {
          type: "error",
          error: {
            type: failure.code,
            ...(failure.reason ? { reason: failure.reason } : {}),
            message: failure.message,
          },
          request_id: deps.id,
        });
      }
      return json(res, 422, {
        error: {
          code: failure.code,
          type: failure.code,
          ...(failure.reason ? { reason: failure.reason } : {}),
          message: failure.message,
        },
        request_id: deps.id,
      });
    }
  }

  const requestModel =
    typeof rawBody?.model === "string" ? rawBody.model : undefined;
  const responsesConverted =
    protocol === "openai-responses"
      ? convertResponsesRequest(rawBody)
      : undefined;
  const openAIBody =
    protocol === "anthropic"
      ? anthropicToOpenAIRequest(rawBody)
      : responsesConverted!.openAIBody;
  const responsesToolRegistry = responsesConverted?.toolRegistry;

  const syntheticPayload = Buffer.from(JSON.stringify(openAIBody), "utf8");
  const syntheticReq = Readable.from([syntheticPayload]) as any;
  syntheticReq.headers = {
    ...req.headers,
    "content-type": "application/json",
    "content-length": String(syntheticPayload.length),
  };
  syntheticReq.method = "POST";
  syntheticReq.url = "/v1/chat/completions";
  syntheticReq.socket = req.socket;
  const forwardClose = () => syntheticReq.emit("close");
  req.on("close", forwardClose);

  // Intercept the ServerResponse written by handleChatCompletions
  const capture = new EventEmitter() as any;
  let capturedStatus = 200;
  let capturedHeaders: Record<string, any> = {};
  let isSse = false;
  let headersSent = false;
  let sseBuffer = "";
  const jsonChunks: Buffer[] = [];
  const translator =
    protocol === "anthropic"
      ? new AnthropicStreamTranslator(requestModel || "")
      : new ResponsesStreamTranslator(requestModel || "", responsesToolRegistry);

  const decoder = new StringDecoder("utf8");
  const translateFrames = (final = false) => {
    let output = "";
    const parts = sseBuffer.split("\n\n");
    sseBuffer = final ? "" : (parts.pop() ?? "");
    for (const frame of parts) {
      const dataLines = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      if (!dataLines.length) continue;
      const joined = dataLines.join("\n");
      if (joined === "[DONE]") {
        output += translator.finish();
        continue;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(joined);
      } catch {
        throw new BackendError(
          "internal_error",
          "Failed to parse internal SSE frame during protocol translation",
          "bridge_sse_parse_failed",
        );
      }
      if (parsed.error) {
        const { code, message } = parsed.error;
        const failure =
          protocol === "anthropic"
            ? {
                type: "error",
                error: { type: code || "api_error", message },
                request_id: deps.id,
              }
            : {
                type: "error",
                code,
                message,
                param: null,
                request_id: deps.id,
              };
        output += "event: error\ndata: " + JSON.stringify(failure) + "\n\n";
      } else {
        output += translator.pushOpenAIChunk(parsed);
      }
    }
    return output;
  };

  // Forward the real HTTP response's backpressure and lifetime to SseWriter.
  Object.defineProperty(capture, "writableLength", {
    get: () => res.writableLength,
  });
  capture.destroy = () => res.destroy();
  const onDrain = () => capture.emit("drain");
  const onFailure = (err: Error) => {
    capture.destroyed = true;
    if (capture.listenerCount("error") > 0) capture.emit("error", err);
    res.destroy();
  };
  res.on("drain", onDrain);
  res.on("error", onFailure);
  capture.headersSent = false;
  capture.destroyed = false;
  capture.writableEnded = false;
  capture.setHeader = (k: string, v: any) => {
    capturedHeaders[k.toLowerCase()] = v;
  };
  capture.getHeader = (k: string) => capturedHeaders[k.toLowerCase()];
  capture.writeHead = (status: number, headers?: Record<string, any>) => {
    capturedStatus = status;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        capturedHeaders[k.toLowerCase()] = v;
      }
    }
    const ct = String(capturedHeaders["content-type"] || "");
    isSse = ct.includes("text/event-stream");
    headersSent = true;
    capture.headersSent = true;
    if (isSse && !res.headersSent) {
      const forwarded: Record<string, any> = {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      };
      for (const [k, v] of Object.entries(capturedHeaders)) {
        if (k.startsWith("x-gateway-") || k === "x-cortex-request-id") {
          forwarded[k] = v;
        }
      }
      res.writeHead(status, forwarded);
    }
    return capture;
  };
  capture.flushHeaders = () => {
    if (!headersSent) capture.writeHead(capturedStatus);
  };
  capture.write = (
    chunk: any,
    enc?: any,
    cb?: (error?: Error | null) => void,
  ) => {
    const callback = typeof enc === "function" ? enc : cb;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (isSse) {
      sseBuffer += decoder.write(buf);
      const output = translateFrames();
      if (output) {
        if (res.destroyed || res.writableEnded) {
          if (callback)
            queueMicrotask(() =>
              callback(new Error("Client response stream closed")),
            );
          return false;
        }
        return res.write(output, callback);
      }
    } else {
      jsonChunks.push(buf);
    }
    // Even an incomplete UTF-8 character or an event without output must
    // acknowledge its input, otherwise SseWriter.flush() cannot resolve.
    if (callback) queueMicrotask(callback);
    return true;
  };
  capture.end = (chunk?: any) => {
    if (chunk !== undefined) capture.write(chunk);
    capture.writableEnded = true;
    if (isSse) {
      sseBuffer += decoder.end();
      if (!res.writableEnded && !res.destroyed) res.end(translateFrames(true));
      return capture;
    }
    const rawOut = Buffer.concat(jsonChunks).toString("utf8");
    if (capturedStatus >= 400) {
      // Forward gateway error payload cleanly in protocol-compatible shape
      let errObj: any;
      try {
        errObj = JSON.parse(rawOut);
      } catch {
        errObj = { error: { message: rawOut || "Gateway error" } };
      }
      if (protocol === "anthropic") {
        json(res, capturedStatus, {
          type: "error",
          error: {
            type: errObj?.error?.code || "api_error",
            message: errObj?.error?.message || "Gateway error",
          },
        });
      } else {
        json(res, capturedStatus, errObj);
      }
      return capture;
    }
    try {
      const oaiJson = JSON.parse(rawOut);
      const translated =
        protocol === "anthropic"
          ? openAIToAnthropicResponse(oaiJson, requestModel)
          : openAIToResponsesResponse(
              oaiJson,
              requestModel,
              responsesToolRegistry,
            );
      json(res, capturedStatus, translated);
    } catch {
      if (!res.headersSent) res.writeHead(capturedStatus, capturedHeaders);
      res.end(rawOut);
    }
    return capture;
  };

  res.on("close", () => {
    res.off("drain", onDrain);
    res.off("error", onFailure);
    capture.destroyed = true;
    capture.emit("close");
  });

  try {
    await handleChatCompletions(syntheticReq, capture, {
      ...deps,
      bridgeProtocol: protocol,
    });
  } finally {
    req.off("close", forwardClose);
  }
}
