import { CortexError } from "@cortex/contracts";
import { darwinPlatformAdapter } from "./darwin.ts";
import type { PlatformAdapter, SupportedPlatform } from "./types.ts";
import { win32PlatformAdapter } from "./win32.ts";

const ADAPTER_REGISTRY: Record<SupportedPlatform, PlatformAdapter> = {
  darwin: darwinPlatformAdapter,
  win32: win32PlatformAdapter,
};

export function isSupportedPlatform(
  platform: string = process.platform,
): platform is SupportedPlatform {
  return Object.hasOwn(ADAPTER_REGISTRY, platform);
}

export function getPlatformAdapter(
  platform: string = process.platform,
): PlatformAdapter {
  if (!isSupportedPlatform(platform)) {
    throw new CortexError(
      "unsupported_platform",
      `仅支持 macOS (darwin) 和 Windows (win32)，当前平台: ${platform}`,
    );
  }
  return ADAPTER_REGISTRY[platform];
}
