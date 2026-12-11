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
  openAIToAnthropicResponse,
  openAIToResponsesResponse,
  responsesToOpenAIRequest,
} from "../../packages/core/protocol-ir.ts";
import { resourceLimits } from "../../packages/core/resource-limits.ts";

export type BridgeProtocol = "anthropic" | "openai-responses";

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
    return json(res, 400, {
      error: {
        type: "invalid_request_error",
        code: "invalid_json",
        message: "Request body must be valid JSON",
      },
    });
  }

  const requestModel =
    typeof rawBody?.model === "string" ? rawBody.model : undefined;
  const openAIBody =
    protocol === "anthropic"
      ? anthropicToOpenAIRequest(rawBody)
      : responsesToOpenAIRequest(rawBody);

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
      : new ResponsesStreamTranslator(requestModel || "");

  const flushSseLines = (final = false) => {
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
        const tail = translator.finish();
        if (tail && !res.destroyed) res.write(tail);
        continue;
      }
      try {
        const parsed = JSON.parse(joined);
        const out = translator.pushOpenAIChunk(parsed);
        if (out && !res.destroyed) res.write(out);
      } catch {
        /* ignore malformed comment/heartbeat lines */
      }
    }
  };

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
      res.writeHead(status, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
    }
    return capture;
  };
  capture.flushHeaders = () => {
    if (!headersSent) capture.writeHead(capturedStatus);
  };
  capture.write = (chunk: any, _enc?: any, cb?: () => void) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (isSse) {
      sseBuffer += buf.toString("utf8");
      flushSseLines(false);
    } else {
      jsonChunks.push(buf);
    }
    if (typeof cb === "function") cb();
    return true;
  };
  capture.end = (chunk?: any) => {
    if (chunk !== undefined) capture.write(chunk);
    capture.writableEnded = true;
    if (isSse) {
      if (sseBuffer.trim()) flushSseLines(true);
      if (!res.writableEnded && !res.destroyed) res.end();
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
          : openAIToResponsesResponse(oaiJson, requestModel);
      json(res, capturedStatus, translated);
    } catch {
      if (!res.headersSent) res.writeHead(capturedStatus, capturedHeaders);
      res.end(rawOut);
    }
    return capture;
  };

  res.on("close", () => {
    capture.destroyed = true;
    capture.emit("close");
  });

  try {
    await handleChatCompletions(syntheticReq, capture, deps);
  } finally {
    req.off("close", forwardClose);
  }
}
