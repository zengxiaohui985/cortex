import { CortexError } from "@cortex/contracts";
import { isSupportedPlatform } from "./adapters/registry.ts";
import type { SupportedPlatform } from "./adapters/types.ts";

export type { SupportedPlatform };

export function assertSupportedPlatform(
  platform: string = process.platform,
): SupportedPlatform {
  if (isSupportedPlatform(platform)) {
    return platform;
  }
  throw new CortexError(
    "unsupported_platform",
    `仅支持 macOS (darwin) 和 Windows (win32)，当前平台: ${platform}`,
  );
}
