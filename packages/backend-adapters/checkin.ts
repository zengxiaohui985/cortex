import { phanthyCheckin } from "./phanthy-checkin.ts";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { locateClients } from "../core/locator.ts";
import { buildIsolatedHelperEnv } from "../core/platform.ts";
import type {
  CheckinContext,
  CheckinDriver,
  CheckinSnapshot,
} from "../core/checkin.ts";
import { miniMaxEnvironment } from "./minimax-client.ts";
import { readLobsterAIDesktopVersion } from "./lobsterai-client.ts";
import { installedQoderSdk } from "./qoder-sdk.ts";
import { workBuddyBootstrapEnabled } from "./workbuddy-bootstrap.ts";
import { WorkBuddyRuntime } from "./workbuddy-client.ts";
import {
  hasCodeBuddyCloudAuth,
  runCodeBuddyCloudCheckin,
} from "./codebuddy-cloud.ts";
function helper(
  file: string,
  args: string[],
  input: any,
  context: CheckinContext,
  env: NodeJS.ProcessEnv,
  cwd?: string,
  timeout = 40000,
): Promise<CheckinSnapshot> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [fileURLToPath(new URL(file, import.meta.url)), ...args],
      {
        env,
        cwd,
        signal: context.signal,
        timeout,
        maxBuffer: 65536,
        windowsHide: true,
      },
      (error, stdout) => {
        try {
          const out = JSON.parse(stdout);
          if (!out.ok || !out.snapshot) {
            const safeCodes = new Set([
              "official_server_error",
              "rate_limited",
              "login_required",
              "client_incompatible",
              "network_error",
              "checkin_backend_unavailable",
            ]);
            const code =
              typeof out?.code === "string" && safeCodes.has(out.code)
                ? out.code
                : typeof out?.failureCode === "string" &&
                    safeCodes.has(out.failureCode)
                  ? out.failureCode
                  : "checkin_backend_unavailable";
            reject(Error(code));
            return;
          }
          resolve(out.snapshot);
        } catch {
          reject(Error("checkin_backend_unavailable"));
        }
      },
    );
    child.stdin?.end(JSON.stringify(input));
  });
}
const unauthorized = (_backend: string): CheckinSnapshot => ({
  account: "0".repeat(64),
  day: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10),
  activity: "daily",
  status: "authorization_required",
  expectedPoints: null,
});
async function minimax(action: string, ctx: CheckinContext) {
  const loc = locateClients().find((x) => x.id === "minimax-client");
  if (!loc?.found || !loc.path) throw Error("client_not_found");
  const cwd = await mkdtemp(join(tmpdir(), "cortex-minimax-checkin-"));
  try {
    return await helper(
      "./minimax-checkin-helper.mjs",
      [loc.path],
      {
        action,
        salt: ctx.salt,
        expectedAccount: ctx.expectedAccount,
        expectedDay: ctx.expectedDay,
      },
      ctx,
      await miniMaxEnvironment(),
      cwd,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
async function workbuddy(action: string, ctx: CheckinContext) {
  if (await hasCodeBuddyCloudAuth()) {
    return runCodeBuddyCloudCheckin(action as "status" | "claim", ctx);
  }
  let runtime: WorkBuddyRuntime;
  try {
    runtime = await WorkBuddyRuntime.open(ctx.signal, true);
  } catch (error) {
    if (!workBuddyBootstrapEnabled()) return unauthorized("workbuddy");
    throw error;
  }
  try {
    return await runtime.accountCheckin(
      action as "status" | "claim",
      {
        salt: ctx.salt,
        expectedAccount: ctx.expectedAccount,
        expectedDay: ctx.expectedDay,
      },
      ctx.signal,
    );
  } finally {
    await runtime.stop();
  }
}
async function trae(action: string, ctx: CheckinContext) {
  if (process.env.CORTEX_TRAE_CHECKIN !== "1") return unauthorized("trae");
  return helper(
    "./trae-checkin-helper.mjs",
    [],
    {
      action,
      salt: ctx.salt,
      expectedAccount: ctx.expectedAccount,
      expectedDay: ctx.expectedDay,
    },
    ctx,
    buildIsolatedHelperEnv({
      CORTEX_TRAE_CHECKIN: "1",
      CORTEX_TRAE_APP: process.env.CORTEX_TRAE_APP,
    }),
  );
}
async function qoder(action: string, ctx: CheckinContext) {
  if (process.env.CORTEX_QODER_CHECKIN !== "1") return unauthorized("qoder");
  const loc = locateClients().find((x) => x.id === "qoder-client");
  if (!loc?.path) throw Error("client_not_found");
  const installation = await installedQoderSdk();
  return helper(
    "./qoder-checkin-helper.mjs",
    [loc.path, installation.worker],
    {
      action,
      salt: ctx.salt,
      expectedAccount: ctx.expectedAccount,
      expectedDay: ctx.expectedDay,
    },
    ctx,
    buildIsolatedHelperEnv({
      CORTEX_QODER_CHECKIN: "1",
    }),
    undefined,
    90000,
  );
}
async function lobsterai(action: string, ctx: CheckinContext) {
  if (process.env.CORTEX_LOBSTERAI_CHECKIN !== "1") {
    return unauthorized("lobsterai");
  }
  const appVersion = await readLobsterAIDesktopVersion().catch(() => null);
  return helper(
    "./lobsterai-checkin-helper.mjs",
    [],
    {
      action,
      salt: ctx.salt,
      expectedAccount: ctx.expectedAccount,
      expectedDay: ctx.expectedDay,
      ...(appVersion ? { appVersion } : {}),
    },
    ctx,
    buildIsolatedHelperEnv({
      CORTEX_LOBSTERAI_CHECKIN: "1",
      CORTEX_LOBSTERAI_APP: process.env.CORTEX_LOBSTERAI_APP,
    }),
  );
}
async function codebuddyIntl(action: string, ctx: CheckinContext) {
  if (await hasCodeBuddyCloudAuth(undefined, "intl")) {
    return runCodeBuddyCloudCheckin(action as "status" | "claim", ctx, {
      region: "intl",
    });
  }
  return unauthorized("codebuddy-intl");
}
export const checkinDrivers: Record<string, CheckinDriver> = Object.fromEntries(
  Object.entries({
    "workbuddy-client": workbuddy,
    "codebuddy-intl-client": codebuddyIntl,
    "trae-client": trae,
    "minimax-client": minimax,
    "qoder-client": qoder,
    "lobsterai-client": lobsterai,
    "phanthy-client": phanthyCheckin,
  }).map(([id, run]) => [
    id,
    {
      inspect: (ctx: CheckinContext) => run("status", ctx),
      claim: (ctx: CheckinContext) => run("claim", ctx),
    },
  ]),
);
