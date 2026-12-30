import { getPlatformAdapter } from "./adapters/registry.ts";
import type {
  SilentDesktopSessionOptions,
  SilentDesktopSessionResult,
} from "./adapters/types.ts";

/**
 * Safely launches a desktop app without closing or killing it afterward.
 */
export async function launchDesktopApp(
  appName: string,
  candidatePaths?: string[],
): Promise<{ launched: boolean; detail: string }> {
  return getPlatformAdapter().desktop.launchApp(appName, candidatePaths);
}

/**
 * Checks if a desktop app is already running; if not, launches it silently
 * and closes ONLY the handle launched by this call after closeAfterMs.
 */
export async function runSilentDesktopSession(
  opts: SilentDesktopSessionOptions,
): Promise<SilentDesktopSessionResult> {
  return getPlatformAdapter().desktop.runSilentDesktopSession(opts);
}
