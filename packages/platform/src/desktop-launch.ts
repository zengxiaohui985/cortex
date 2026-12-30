import { getPlatformAdapter } from "./adapters/registry.ts";

/**
 * Safely launches a desktop app without closing or killing it afterward.
 */
export async function launchDesktopApp(
  appName: string,
  candidatePaths?: string[],
): Promise<{ launched: boolean; detail: string }> {
  return getPlatformAdapter().desktop.launchApp(appName, candidatePaths);
}
