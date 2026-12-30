import type { UsageInfo } from "@cortex/contracts";

/**
 * Built-in USD -> CNY reference FX rate from the 2026-12-29 unified API pricing sheet.
 */
export const USD_TO_CNY = 6.706;

export interface PriceTierCny {
  /** Applies when promptTokens >= minPromptTokens. */
  minPromptTokens: number;
  inputPer1MCny: number;
  /** null means cached reads are billed at inputPer1MCny. */
  cachedInputPer1MCny: number | null;
  outputPer1MCny: number;
}

export interface ModelReferencePrice {
  canonicalName: string;
  vendor: string;
  aliases: readonly string[];
  currency: "USD" | "CNY";
  inputPer1MCny: number;
  cachedInputPer1MCny: number | null;
  outputPer1MCny: number;
  /** Optional ascending long-context tier overrides; highest tier matching promptTokens wins. */
  longContextTiers?: readonly PriceTierCny[];
}

function usd(amount: number): number {
  return Number((amount * USD_TO_CNY).toFixed(6));
}

function usdTier(
  minPromptTokens: number,
  inp: number,
  out: number,
  cached: number | null,
): PriceTierCny {
  return {
    minPromptTokens,
    inputPer1MCny: usd(inp),
    outputPer1MCny: usd(out),
    cachedInputPer1MCny: cached === null ? null : usd(cached),
  };
}

/**
 * Unified RMB public API reference prices (69 models: 36 overseas USD converted at 6.7060 + 33 domestic CNY).
 * Strictly standard non-discounted prices + long-context tier jumps.
 */
export const PUBLIC_REFERENCE_PRICES: readonly ModelReferencePrice[] = [
  // ================= Overseas (36 models, USD -> CNY @ 6.7060) =================
  {
    canonicalName: "gpt-6.3-astra",
    vendor: "OpenAI",
    aliases: ["gpt-6.3-astra"],
    currency: "USD",
    inputPer1MCny: usd(8.0),
    outputPer1MCny: usd(40.0),
    cachedInputPer1MCny: usd(0.4),
    longContextTiers: [usdTier(272_001, 16.0, 60.0, 0.8)],
  },
  {
    canonicalName: "gpt-6.2-sol",
    vendor: "OpenAI",
    aliases: ["gpt-6.2-sol"],
    currency: "USD",
    inputPer1MCny: usd(2.0),
    outputPer1MCny: usd(10.0),
    cachedInputPer1MCny: usd(0.1),
    longContextTiers: [usdTier(272_001, 4.0, 15.0, 0.2)],
  },
  {
    canonicalName: "gpt-6.1-terra",
    vendor: "OpenAI",
    aliases: ["gpt-6.1-terra"],
    currency: "USD",
    inputPer1MCny: usd(1.0),
    outputPer1MCny: usd(5.0),
    cachedInputPer1MCny: usd(0.05),
    longContextTiers: [usdTier(272_001, 2.0, 7.5, 0.1)],
  },
  {
    canonicalName: "gpt-6-luna",
    vendor: "OpenAI",
    aliases: ["gpt-6-luna"],
    currency: "USD",
    inputPer1MCny: usd(0.1),
    outputPer1MCny: usd(0.5),
    cachedInputPer1MCny: usd(0.01),
    longContextTiers: [usdTier(272_001, 0.2, 0.75, 0.02)],
  },
  {
    canonicalName: "Claude Fable 5.2",
    vendor: "Anthropic",
    aliases: ["claude-fable-5.2", "claude-fable-5-2", "claude-mythos-5.2", "claude-mythos-5-2"],
    currency: "USD",
    inputPer1MCny: usd(8.0),
    outputPer1MCny: usd(40.0),
    cachedInputPer1MCny: usd(0.2),
  },
  {
    canonicalName: "Claude Opus 5.6",
    vendor: "Anthropic",
    aliases: ["claude-opus-5.6", "claude-opus-5-6", "claude-5.6-opus"],
    currency: "USD",
    inputPer1MCny: usd(4.0),
    outputPer1MCny: usd(20.0),
    cachedInputPer1MCny: usd(0.2),
  },
  {
    canonicalName: "Claude Sonnet 5.6",
    vendor: "Anthropic",
    aliases: ["claude-sonnet-5.6", "claude-sonnet-5-6", "claude-5.6-sonnet"],
    currency: "USD",
    inputPer1MCny: usd(2.0),
    outputPer1MCny: usd(10.0),
    cachedInputPer1MCny: usd(0.1),
  },
  {
    canonicalName: "Claude Haiku 5.5",
    vendor: "Anthropic",
    aliases: ["claude-haiku-5.5", "claude-haiku-5-5", "claude-5.5-haiku"],
    currency: "USD",
    inputPer1MCny: usd(0.1),
    outputPer1MCny: usd(0.5),
    cachedInputPer1MCny: usd(0.01),
    longContextTiers: [usdTier(100_001, 0.5, 2.5, 0.05)],
  },
  {
    canonicalName: "Gemini 4 Carbon",
    vendor: "Google",
    aliases: ["gemini-4-carbon", "gemini-4.0-carbon"],
    currency: "USD",
    inputPer1MCny: usd(4.0),
    outputPer1MCny: usd(20.0),
    cachedInputPer1MCny: usd(0.2),
  },
  {
    canonicalName: "Gemini 4 Neon",
    vendor: "Google",
    aliases: ["gemini-4-neon", "gemini-4.0-neon"],
    currency: "USD",
    inputPer1MCny: usd(3.0),
    outputPer1MCny: usd(15.0),
    cachedInputPer1MCny: usd(0.15),
  },
  {
    canonicalName: "Gemini Helium",
    vendor: "Google",
    aliases: ["gemini-helium", "gemini-4-helium"],
    currency: "USD",
    inputPer1MCny: usd(1.5),
    outputPer1MCny: usd(7.5),
    cachedInputPer1MCny: usd(0.08),
  },
  {
    canonicalName: "Gemini 3.1 Pro Preview",
    vendor: "Google",
    aliases: ["gemini-3.1-pro-preview", "gemini-3.1-pro"],
    currency: "USD",
    inputPer1MCny: usd(2.0),
    outputPer1MCny: usd(12.0),
    cachedInputPer1MCny: usd(0.2),
    longContextTiers: [usdTier(200_001, 4.0, 18.0, 0.4)],
  },
  {
    canonicalName: "Gemini 3.8 Flash",
    vendor: "Google",
    aliases: ["gemini-3.8-flash", "gemini-3.6-flash"],
    currency: "USD",
    inputPer1MCny: usd(0.75),
    outputPer1MCny: usd(3.75),
    cachedInputPer1MCny: usd(0.08),
  },
  {
    canonicalName: "Gemini 3.5 Flash-Lite",
    vendor: "Google",
    aliases: ["gemini-3.5-flash-lite"],
    currency: "USD",
    inputPer1MCny: usd(0.3),
    outputPer1MCny: usd(2.5),
    cachedInputPer1MCny: usd(0.03),
  },
  {
    canonicalName: "Gemini 3.1 Flash-Lite",
    vendor: "Google",
    aliases: ["gemini-3.1-flash-lite"],
    currency: "USD",
    inputPer1MCny: usd(0.25),
    outputPer1MCny: usd(1.5),
    cachedInputPer1MCny: usd(0.025),
  },
  {
    canonicalName: "Gemini 2.5 Flash-Lite",
    vendor: "Google",
    aliases: ["gemini-2.5-flash-lite"],
    currency: "USD",
    inputPer1MCny: usd(0.1),
    outputPer1MCny: usd(0.4),
    cachedInputPer1MCny: usd(0.01),
  },
  {
    canonicalName: "grok-4.7",
    vendor: "xAI",
    aliases: ["grok-4.7", "grok-4.6"],
    currency: "USD",
    inputPer1MCny: usd(2.0),
    outputPer1MCny: usd(6.0),
    cachedInputPer1MCny: usd(0.5),
    longContextTiers: [usdTier(200_000, 4.0, 12.0, 1.0)],
  },
  {
    canonicalName: "grok-4.5",
    vendor: "xAI",
    aliases: ["grok-4.5"],
    currency: "USD",
    inputPer1MCny: usd(2.0),
    outputPer1MCny: usd(6.0),
    cachedInputPer1MCny: usd(0.3),
    longContextTiers: [usdTier(200_000, 4.0, 12.0, 0.6)],
  },
  {
    canonicalName: "grok-4.3",
    vendor: "xAI",
    aliases: ["grok-4.3"],
    currency: "USD",
    inputPer1MCny: usd(1.25),
    outputPer1MCny: usd(2.5),
    cachedInputPer1MCny: usd(0.2),
    longContextTiers: [usdTier(200_000, 2.5, 5.0, 0.4)],
  },
  {
    canonicalName: "Mistral Large 4",
    vendor: "Mistral AI",
    aliases: ["mistral-large-4"],
    currency: "USD",
    inputPer1MCny: usd(0.7),
    outputPer1MCny: usd(2.1),
    cachedInputPer1MCny: usd(0.07),
  },
  {
    canonicalName: "Magistral Medium",
    vendor: "Mistral AI",
    aliases: ["magistral-medium"],
    currency: "USD",
    inputPer1MCny: usd(2.0),
    outputPer1MCny: usd(5.0),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Magistral Small",
    vendor: "Mistral AI",
    aliases: ["magistral-small"],
    currency: "USD",
    inputPer1MCny: usd(0.5),
    outputPer1MCny: usd(1.5),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Mistral 5 Flash",
    vendor: "Mistral AI",
    aliases: ["mistral-5-flash"],
    currency: "USD",
    inputPer1MCny: usd(0.21),
    outputPer1MCny: usd(0.6),
    cachedInputPer1MCny: usd(0.025),
  },
  {
    canonicalName: "Mistral 5 Nano",
    vendor: "Mistral AI",
    aliases: ["mistral-5-nano"],
    currency: "USD",
    inputPer1MCny: usd(0.11),
    outputPer1MCny: usd(0.3),
    cachedInputPer1MCny: usd(0.0125),
  },
  {
    canonicalName: "Muse Spark Open 816B",
    vendor: "Meta (托管)",
    aliases: ["muse-spark-open-816b", "muse-spark-816b", "muse-spark"],
    currency: "USD",
    inputPer1MCny: usd(1.25),
    outputPer1MCny: usd(4.25),
    cachedInputPer1MCny: usd(0.15),
  },
  {
    canonicalName: "Llama 4 Maverick",
    vendor: "Meta (托管)",
    aliases: ["llama-4-maverick"],
    currency: "USD",
    inputPer1MCny: usd(0.35),
    outputPer1MCny: usd(1.0),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Llama 4 Scout 17B",
    vendor: "Meta (托管)",
    aliases: ["llama-4-scout-17b", "llama-4-scout"],
    currency: "USD",
    inputPer1MCny: usd(0.18),
    outputPer1MCny: usd(0.59),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "perplexity/sonar",
    vendor: "Perplexity",
    aliases: ["perplexity/sonar", "sonar"],
    currency: "USD",
    inputPer1MCny: usd(0.25),
    outputPer1MCny: usd(2.5),
    cachedInputPer1MCny: usd(0.06),
  },
  {
    canonicalName: "perplexity/hydra-1-flash",
    vendor: "Perplexity",
    aliases: ["perplexity/hydra-1-flash", "hydra-1-flash"],
    currency: "USD",
    inputPer1MCny: usd(0.15),
    outputPer1MCny: usd(0.5),
    cachedInputPer1MCny: usd(0.03),
  },
  {
    canonicalName: "Command A",
    vendor: "Cohere",
    aliases: ["command-a", "command-r-plus", "command-r+"],
    currency: "USD",
    inputPer1MCny: usd(2.5),
    outputPer1MCny: usd(10.0),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Command R",
    vendor: "Cohere",
    aliases: ["command-r"],
    currency: "USD",
    inputPer1MCny: usd(0.15),
    outputPer1MCny: usd(0.6),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Command R7B",
    vendor: "Cohere",
    aliases: ["command-r7b"],
    currency: "USD",
    inputPer1MCny: usd(0.038),
    outputPer1MCny: usd(0.15),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Nova Pro",
    vendor: "Amazon Nova",
    aliases: ["nova-pro", "amazon-nova-pro"],
    currency: "USD",
    inputPer1MCny: usd(0.8),
    outputPer1MCny: usd(3.2),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Nova 2 Lite",
    vendor: "Amazon Nova",
    aliases: ["nova-2-lite", "amazon-nova-2-lite"],
    currency: "USD",
    inputPer1MCny: usd(0.3),
    outputPer1MCny: usd(2.5),
    cachedInputPer1MCny: usd(0.08),
  },
  {
    canonicalName: "Nova Lite",
    vendor: "Amazon Nova",
    aliases: ["nova-lite", "amazon-nova-lite"],
    currency: "USD",
    inputPer1MCny: usd(0.06),
    outputPer1MCny: usd(0.24),
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "Nova Micro",
    vendor: "Amazon Nova",
    aliases: ["nova-micro", "amazon-nova-micro"],
    currency: "USD",
    inputPer1MCny: usd(0.035),
    outputPer1MCny: usd(0.14),
    cachedInputPer1MCny: usd(0.0088),
  },

  // ================= Domestic (31 models, exact CNY) =================
  {
    canonicalName: "deepseek-v4-pro",
    vendor: "DeepSeek",
    aliases: ["deepseek-v4-pro", "deepseek-v4.0-pro"],
    currency: "CNY",
    inputPer1MCny: 9.0,
    outputPer1MCny: 27.0,
    cachedInputPer1MCny: 0.3,
  },
  {
    canonicalName: "deepseek-flash (V4.1)",
    vendor: "DeepSeek",
    aliases: ["deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4-flash"],
    currency: "CNY",
    inputPer1MCny: 2.0,
    outputPer1MCny: 8.0,
    cachedInputPer1MCny: 0.04,
  },
  {
    canonicalName: "GLM-5.4 / 5.3 / 5.2",
    vendor: "智谱 AI",
    aliases: ["glm-5.4", "glm-5.3", "glm-5.2"],
    currency: "CNY",
    inputPer1MCny: 8.0,
    outputPer1MCny: 28.0,
    cachedInputPer1MCny: 2.0,
  },
  {
    canonicalName: "GLM-5.1",
    vendor: "智谱 AI",
    aliases: ["glm-5.1"],
    currency: "CNY",
    inputPer1MCny: 6.0,
    outputPer1MCny: 24.0,
    cachedInputPer1MCny: 1.3,
    longContextTiers: [
      { minPromptTokens: 32_000, inputPer1MCny: 8.0, outputPer1MCny: 28.0, cachedInputPer1MCny: 2.0 },
    ],
  },
  {
    canonicalName: "GLM-5-Turbo / 5V-Turbo",
    vendor: "智谱 AI",
    aliases: ["glm-5-turbo", "glm-5v-turbo"],
    currency: "CNY",
    inputPer1MCny: 5.0,
    outputPer1MCny: 22.0,
    cachedInputPer1MCny: 1.2,
    longContextTiers: [
      { minPromptTokens: 32_000, inputPer1MCny: 7.0, outputPer1MCny: 26.0, cachedInputPer1MCny: 1.8 },
    ],
  },
  {
    canonicalName: "GLM-5",
    vendor: "智谱 AI",
    aliases: ["glm-5"],
    currency: "CNY",
    inputPer1MCny: 4.0,
    outputPer1MCny: 18.0,
    cachedInputPer1MCny: 1.0,
    longContextTiers: [
      { minPromptTokens: 32_000, inputPer1MCny: 6.0, outputPer1MCny: 22.0, cachedInputPer1MCny: 1.5 },
    ],
  },
  {
    canonicalName: "GLM-5.3-FlashX",
    vendor: "智谱 AI",
    aliases: ["glm-5.3-flashx", "glm-5.3-flashx-legal"],
    currency: "CNY",
    inputPer1MCny: 2.0,
    outputPer1MCny: 7.0,
    cachedInputPer1MCny: 0.57,
  },
  {
    canonicalName: "GLM-5.3-Flash",
    vendor: "智谱 AI",
    aliases: ["glm-5.3-flash"],
    currency: "CNY",
    inputPer1MCny: 0.8,
    outputPer1MCny: 2.8,
    cachedInputPer1MCny: 0.23,
  },
  {
    canonicalName: "GLM-4.7-FlashX",
    vendor: "智谱 AI",
    aliases: ["glm-4.7-flashx"],
    currency: "CNY",
    inputPer1MCny: 0.5,
    outputPer1MCny: 3.0,
    cachedInputPer1MCny: 0.1,
  },
  {
    canonicalName: "kimi-k3",
    vendor: "Kimi (月之暗面)",
    aliases: ["kimi-k3"],
    currency: "CNY",
    inputPer1MCny: 20.0,
    outputPer1MCny: 100.0,
    cachedInputPer1MCny: 2.0,
  },
  {
    canonicalName: "kimi-k3.1-pro",
    vendor: "Kimi (月之暗面)",
    aliases: ["kimi-k3.1-pro"],
    currency: "CNY",
    inputPer1MCny: 13.0,
    outputPer1MCny: 68.0,
    cachedInputPer1MCny: 1.3,
  },
  {
    canonicalName: "kimi-k3.1-pro-highspeed",
    vendor: "Kimi (月之暗面)",
    aliases: ["kimi-k3.1-pro-highspeed"],
    currency: "CNY",
    inputPer1MCny: 26.0,
    outputPer1MCny: 136.0,
    cachedInputPer1MCny: 1.3,
  },
  {
    canonicalName: "kimi-k3.2-flash",
    vendor: "Kimi (月之暗面)",
    aliases: ["kimi-k3.2-flash"],
    currency: "CNY",
    inputPer1MCny: 2.0,
    outputPer1MCny: 8.0,
    cachedInputPer1MCny: 0.04,
  },
  {
    canonicalName: "qwen4-max",
    vendor: "阿里云通义",
    aliases: ["qwen4-max", "qwen-4-max"],
    currency: "CNY",
    inputPer1MCny: 10.0,
    outputPer1MCny: 30.0,
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "qwen3.8-max / 3.7-max",
    vendor: "阿里云通义",
    aliases: ["qwen3.8-max", "qwen3.7-max", "qwen-3.8-max", "qwen-3.7-max"],
    currency: "CNY",
    inputPer1MCny: 12.0,
    outputPer1MCny: 36.0,
    cachedInputPer1MCny: null,
  },
  {
    canonicalName: "qwen3.7-plus",
    vendor: "阿里云通义",
    aliases: ["qwen3.7-plus", "qwen-3.7-plus"],
    currency: "CNY",
    inputPer1MCny: 2.0,
    outputPer1MCny: 8.0,
    cachedInputPer1MCny: null,
    longContextTiers: [
      { minPromptTokens: 256_001, inputPer1MCny: 6.0, outputPer1MCny: 24.0, cachedInputPer1MCny: null },
    ],
  },
  {
    canonicalName: "qwen3.6-plus",
    vendor: "阿里云通义",
    aliases: ["qwen3.6-plus", "qwen-3.6-plus"],
    currency: "CNY",
    inputPer1MCny: 2.0,
    outputPer1MCny: 12.0,
    cachedInputPer1MCny: null,
    longContextTiers: [
      { minPromptTokens: 256_001, inputPer1MCny: 8.0, outputPer1MCny: 48.0, cachedInputPer1MCny: null },
    ],
  },
  {
    canonicalName: "qwen3.5-plus",
    vendor: "阿里云通义",
    aliases: ["qwen3.5-plus", "qwen-3.5-plus"],
    currency: "CNY",
    inputPer1MCny: 0.8,
    outputPer1MCny: 4.8,
    cachedInputPer1MCny: null,
    longContextTiers: [
      { minPromptTokens: 128_001, inputPer1MCny: 2.0, outputPer1MCny: 12.0, cachedInputPer1MCny: null },
      { minPromptTokens: 256_001, inputPer1MCny: 4.0, outputPer1MCny: 24.0, cachedInputPer1MCny: null },
    ],
  },
  {
    canonicalName: "qwen3-coder-flash",
    vendor: "阿里云通义",
    aliases: ["qwen3-coder-flash", "qwen-3-coder-flash"],
    currency: "CNY",
    inputPer1MCny: 1.0,
    outputPer1MCny: 4.0,
    cachedInputPer1MCny: 0.2,
    longContextTiers: [
      { minPromptTokens: 32_001, inputPer1MCny: 1.5, outputPer1MCny: 6.0, cachedInputPer1MCny: 0.2 },
      { minPromptTokens: 128_001, inputPer1MCny: 2.5, outputPer1MCny: 10.0, cachedInputPer1MCny: 0.2 },
      { minPromptTokens: 256_001, inputPer1MCny: 5.0, outputPer1MCny: 25.0, cachedInputPer1MCny: 0.2 },
    ],
  },
  {
    canonicalName: "qwen3.7-flash",
    vendor: "阿里云通义",
    aliases: ["qwen3.7-flash", "qwen-3.7-flash"],
    currency: "CNY",
    inputPer1MCny: 0.2,
    outputPer1MCny: 0.8,
    cachedInputPer1MCny: 0.04,
    longContextTiers: [
      { minPromptTokens: 32_001, inputPer1MCny: 0.6, outputPer1MCny: 2.4, cachedInputPer1MCny: 0.04 },
      { minPromptTokens: 256_001, inputPer1MCny: 1.2, outputPer1MCny: 4.8, cachedInputPer1MCny: 0.04 },
    ],
  },
  {
    canonicalName: "Doubao-Seed-2.1-pro",
    vendor: "字节豆包",
    aliases: ["doubao-seed-2.1-pro", "doubao-seed-2-1-pro"],
    currency: "CNY",
    inputPer1MCny: 6.0,
    outputPer1MCny: 30.0,
    cachedInputPer1MCny: 1.2,
  },
  {
    canonicalName: "MiniMax-M4",
    vendor: "MiniMax",
    aliases: ["minimax-m4"],
    currency: "CNY",
    inputPer1MCny: 5.0,
    outputPer1MCny: 20.0,
    cachedInputPer1MCny: 0.3,
  },
  {
    canonicalName: "MiniMax-M4-Highspeed",
    vendor: "MiniMax",
    aliases: ["minimax-m4-highspeed"],
    currency: "CNY",
    inputPer1MCny: 10.0,
    outputPer1MCny: 40.0,
    cachedInputPer1MCny: 0.6,
  },
  {
    canonicalName: "MiniMax-M3.1-Flash",
    vendor: "MiniMax",
    aliases: ["minimax-m3.1-flash"],
    currency: "CNY",
    inputPer1MCny: 1.0,
    outputPer1MCny: 4.0,
    cachedInputPer1MCny: 0.1,
  },
  {
    canonicalName: "MiniMax-M3",
    vendor: "MiniMax",
    aliases: ["minimax-m3"],
    currency: "CNY",
    inputPer1MCny: 2.1,
    outputPer1MCny: 8.4,
    cachedInputPer1MCny: 0.42,
    longContextTiers: [
      { minPromptTokens: 512_001, inputPer1MCny: 4.2, outputPer1MCny: 16.8, cachedInputPer1MCny: 0.84 },
    ],
  },
  {
    canonicalName: "Hy4",
    vendor: "腾讯混元",
    aliases: ["hy4", "hunyuan-4", "hunyuan-hy4"],
    currency: "CNY",
    inputPer1MCny: 6.0,
    outputPer1MCny: 18.0,
    cachedInputPer1MCny: 0.3,
  },
  {
    canonicalName: "Hy4.1 flash",
    vendor: "腾讯混元",
    aliases: ["hy4.1-flash", "hunyuan-4.1-flash"],
    currency: "CNY",
    inputPer1MCny: 0.5,
    outputPer1MCny: 2.0,
    cachedInputPer1MCny: 0.02,
  },
  {
    canonicalName: "Hy3",
    vendor: "腾讯混元",
    aliases: ["hy3", "hunyuan-3", "hunyuan-hy3"],
    currency: "CNY",
    inputPer1MCny: 1.0,
    outputPer1MCny: 4.0,
    cachedInputPer1MCny: 0.25,
  },
  {
    canonicalName: "ERNIE-Light-DT-1.0",
    vendor: "百度文心",
    aliases: ["ernie-light-dt-1.0"],
    currency: "CNY",
    inputPer1MCny: 8.0,
    outputPer1MCny: 28.0,
    cachedInputPer1MCny: 0.8,
  },
  {
    canonicalName: "ERNIE-5.1",
    vendor: "百度文心",
    aliases: ["ernie-5.1"],
    currency: "CNY",
    inputPer1MCny: 4.0,
    outputPer1MCny: 18.0,
    cachedInputPer1MCny: null,
    longContextTiers: [
      { minPromptTokens: 32_001, inputPer1MCny: 6.0, outputPer1MCny: 22.0, cachedInputPer1MCny: null },
    ],
  },
  {
    canonicalName: "ERNIE-5.5-Flash-Preview",
    vendor: "百度文心",
    aliases: ["ernie-5.5-flash-preview", "ernie-5.5-flash"],
    currency: "CNY",
    inputPer1MCny: 2.0,
    outputPer1MCny: 8.0,
    cachedInputPer1MCny: 0.2,
  },
  // 小米 MiMo
  {
    canonicalName: "mimo-v2.6-pro",
    vendor: "小米 MiMo",
    aliases: ["mimo-v2.6-pro"],
    currency: "CNY",
    inputPer1MCny: 3.0,
    outputPer1MCny: 6.0,
    cachedInputPer1MCny: 0.025,
  },
  {
    canonicalName: "mimo-v2.6-flash",
    vendor: "小米 MiMo",
    aliases: ["mimo-v2.6-flash"],
    currency: "CNY",
    inputPer1MCny: 1.0,
    outputPer1MCny: 2.0,
    cachedInputPer1MCny: 0.02,
  },
];

const VENDOR_PREFIX_RE =
  /^(?:phanthy|openai|anthropic|google|xai|mistral|meta|deepseek|zhipu|moonshot|qwen|alibaba|minimax|tencent|baidu|bytedance|xiaomi|cohere|amazon|bedrock|perplexity)\//i;

function normalizeModelKey(modelId: string): string {
  return modelId
    .trim()
    .replace(VENDOR_PREFIX_RE, "")
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/-(?:\d{8}|\d{4}|latest)$/i, "");
}

const EXACT_INDEX = new Map<string, ModelReferencePrice>();
const PREFIX_INDEX: Array<{ alias: string; row: ModelReferencePrice }> = [];

for (const row of PUBLIC_REFERENCE_PRICES) {
  for (const rawAlias of row.aliases) {
    const a = rawAlias.toLowerCase().replace(VENDOR_PREFIX_RE, "");
    EXACT_INDEX.set(a, row);
    EXACT_INDEX.set(rawAlias.toLowerCase(), row);
    PREFIX_INDEX.push({ alias: a, row });
  }
}
PREFIX_INDEX.sort((a, b) => b.alias.length - a.alias.length);

export function matchReferencePrice(
  modelId: string | null | undefined,
): ModelReferencePrice | null {
  if (!modelId) return null;
  const rawLower = modelId.trim().toLowerCase();
  const exactRaw = EXACT_INDEX.get(rawLower);
  if (exactRaw) return exactRaw;

  const norm = normalizeModelKey(modelId);
  const exact = EXACT_INDEX.get(norm);
  if (exact) return exact;

  for (const entry of PREFIX_INDEX) {
    if (norm.startsWith(`${entry.alias}-`)) {
      return entry.row;
    }
  }
  return null;
}

export function resolvePriceTier(
  price: ModelReferencePrice,
  promptTokens: number,
): PriceTierCny {
  let active: PriceTierCny = {
    minPromptTokens: 0,
    inputPer1MCny: price.inputPer1MCny,
    cachedInputPer1MCny: price.cachedInputPer1MCny,
    outputPer1MCny: price.outputPer1MCny,
  };
  if (price.longContextTiers) {
    for (const tier of price.longContextTiers) {
      if (promptTokens >= tier.minPromptTokens && tier.minPromptTokens >= active.minPromptTokens) {
        active = tier;
      }
    }
  }
  return active;
}

export function estimateUsageCostCny(
  modelId: string | null | undefined,
  usage: UsageInfo | null | undefined,
): number | null {
  if (!usage) return null;
  const price = matchReferencePrice(modelId);
  if (!price) return null;
  const promptTokens = Math.max(0, usage.promptTokens);
  const completionTokens = Math.max(0, usage.completionTokens);
  const cached = Math.min(promptTokens, Math.max(0, usage.cachedTokens ?? 0));
  const uncached = Math.max(0, promptTokens - cached);

  const tier = resolvePriceTier(price, promptTokens);
  const cacheRate = tier.cachedInputPer1MCny ?? tier.inputPer1MCny;
  const cost =
    (uncached / 1_000_000) * tier.inputPer1MCny +
    (cached / 1_000_000) * cacheRate +
    (completionTokens / 1_000_000) * tier.outputPer1MCny;
  return Number(cost.toFixed(6));
}
