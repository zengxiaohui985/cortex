import type { EffortGear } from "./model.ts";

export type CanonicalRole = "system" | "developer" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface CanonicalContentPart {
  type: "text" | "image_url";
  text?: string;
  imageUrl?: string;
}

export interface CanonicalMessage {
  role: CanonicalRole;
  content: string | CanonicalContentPart[];
  reasoningContent?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  name?: string;
}

export interface ToolSpec {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface UsageInfo {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
}

export interface CanonicalRequest {
  protocol: "openai_chat" | "openai_responses" | "anthropic_messages";
  model: string;
  messages: CanonicalMessage[];
  systemText?: string;
  tools?: ToolSpec[];
  toolChoice?: unknown;
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  effort?: EffortGear;
  thinkingDisabled: boolean;
  cwd?: string;
  callerSessionHint?: string;
  clientKeyId?: string;
}

export type CanonicalEvent =
  | { type: "reasoning_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; usage: UsageInfo }
  | { type: "host_summary"; cwd: string; toolCount: number; cmdPreview?: string; exitCode?: string }
  | { type: "done"; finishReason: "stop" | "tool_calls" | "length" };
