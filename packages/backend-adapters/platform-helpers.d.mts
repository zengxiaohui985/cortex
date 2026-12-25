export function userDataRoot(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): string;
export function resolveElectronResourcesDir(
  appPath: string,
  platform?: NodeJS.Platform,
): string;
export function findTraeDesktopApp(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
}): string;
export function findTraeDataDir(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
}): string;
