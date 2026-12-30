import type {
  ChannelDescriptor,
  ModelDescriptor,
  ProfilePreset,
  RouteEffortTarget,
} from "@cortex/contracts";

export interface NegotiationResult {
  ok: boolean;
  code?: "mode_not_supported" | "native_tools_unsupported" | "reasoning_effort_unsupported" | "context_length_exceeded";
  reason?: string;
  tier: "exact" | "fallback" | "fixed" | "none";
  actualModel: string;
  resolvedEffortWord: string | null;
  warning?: string;
  windowTokens: number | null;
}

export function negotiateCandidate(opts: {
  channel: ChannelDescriptor;
  model: ModelDescriptor;
  preset: ProfilePreset;
  targetEffort: RouteEffortTarget;
  hasTools: boolean;
  estimatedInputTokens: number;
  maxOutputTokens?: number;
}): NegotiationResult {
  const { channel, model, preset, targetEffort, hasTools, estimatedInputTokens } = opts;

  if (!channel.supportedPresets.includes(preset)) {
    return {
      ok: false,
      code: "mode_not_supported",
      reason: `渠道「${channel.name}」不支持「${preset}」模式`,
      tier: "none",
      actualModel: model.id,
      resolvedEffortWord: null,
      windowTokens: model.context.contextTokens,
    };
  }

  if (preset === "host" && !channel.hostExec) {
    return {
      ok: false,
      code: "mode_not_supported",
      reason: `托管执行要求渠道支持 hostExec`,
      tier: "none",
      actualModel: model.id,
      resolvedEffortWord: null,
      windowTokens: model.context.contextTokens,
    };
  }

  if (hasTools && preset === "raw" && (!channel.nativeHttp || !model.toolsHttp)) {
    return {
      ok: false,
      code: "native_tools_unsupported",
      reason: `纯透传模式带工具要求上游支持 nativeHttp`,
      tier: "none",
      actualModel: model.id,
      resolvedEffortWord: null,
      windowTokens: model.context.contextTokens,
    };
  }

  // Context window admission check (unknown window passes after known candidates)
  const win = model.context.contextTokens;
  const reserve = opts.maxOutputTokens ?? Math.min(4096, model.context.maxOutputTokens ?? 4096);
  const safety = 256;
  if (typeof win === "number" && win > 0 && estimatedInputTokens + reserve + safety > win) {
    return {
      ok: false,
      code: "context_length_exceeded",
      reason: `估算输入(${estimatedInputTokens}) + 预留(${reserve}) 超出真实窗口(${win})`,
      tier: "none",
      actualModel: model.id,
      resolvedEffortWord: null,
      windowTokens: win,
    };
  }

  // Option B: resolve explicit target effort (low|medium|high|max|off) from 5-cell table
  const mode = model.effort.mode;
  if (mode === "none") {
    if (targetEffort === "off") {
      return {
        ok: true,
        tier: "exact",
        actualModel: model.id,
        resolvedEffortWord: null,
        windowTokens: win,
      };
    }
    return {
      ok: false,
      code: "reasoning_effort_unsupported",
      reason: `非思考模型不支持「${targetEffort}」思考调档`,
      tier: "none",
      actualModel: model.id,
      resolvedEffortWord: null,
      windowTokens: win,
    };
  }

  if (mode === "fixed") {
    if (preset === "raw") {
      return {
        ok: false,
        code: "reasoning_effort_unsupported",
        reason: `纯透传拒绝固定思考模型 (fixed)`,
        tier: "fixed",
        actualModel: model.id,
        resolvedEffortWord: null,
        windowTokens: win,
      };
    }
    return {
      ok: true,
      tier: "fixed",
      actualModel: model.id,
      resolvedEffortWord: null,
      warning: `模型「${model.id}」为固定思考，未写入思考参数`,
      windowTokens: win,
    };
  }

  const cell = model.effort.cells[targetEffort];
  if (!cell || !cell.value) {
    return {
      ok: false,
      code: "reasoning_effort_unsupported",
      reason: `模型「${model.id}」的「${targetEffort}」格留空`,
      tier: "none",
      actualModel: model.id,
      resolvedEffortWord: null,
      windowTokens: win,
    };
  }

  if (!cell.exact && preset === "raw") {
    return {
      ok: false,
      code: "reasoning_effort_unsupported",
      reason: `纯透传仅接受原生正选思考词，当前为候补「${cell.value}」`,
      tier: "fallback",
      actualModel: model.id,
      resolvedEffortWord: null,
      windowTokens: win,
    };
  }

  if (mode === "modelSuffix") {
    return {
      ok: true,
      tier: cell.exact ? "exact" : "fallback",
      actualModel: `${model.id}-${cell.value}`,
      resolvedEffortWord: null, // encoded in model suffix, no effort param in body
      ...(cell.exact ? {} : { warning: `使用候补后缀「${cell.value}」` }),
      windowTokens: win,
    };
  }

  return {
    ok: true,
    tier: cell.exact ? "exact" : "fallback",
    actualModel: model.id,
    resolvedEffortWord: cell.value,
    ...(cell.exact ? {} : { warning: `「${targetEffort}」命中候补词「${cell.value}」` }),
    windowTokens: win,
  };
}
