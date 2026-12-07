import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { verifyMiniMaxPackage } from "./minimax-runtime.mjs";
// The runtime owns logging; only the final whitelist is allowed on our pipe.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
process.stderr.write = () => true;
const numeric = (v) =>
  (typeof v === "number" && Number.isFinite(v) && v >= 0) ||
  (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v))
    ? v
    : undefined;
let runtime,
  shutdown,
  output = { ok: false };
try {
  const artifact = await verifyMiniMaxPackage(process.argv[2]);
  const dataDir = process.env.MINIMAX_DATA_DIR || join(homedir(), ".minimax");
  const bootstrap = await import(
    pathToFileURL(join(artifact.root, "chunks/chunk-KFDJUZHD.js")).href
  );
  if (typeof bootstrap.x !== "function")
    throw new Error("MiniMax configuration interface unavailable");
  bootstrap.x({
    dataDir,
    ...(process.env.MAVIS_REGION
      ? { runtimeRegion: process.env.MAVIS_REGION }
      : {}),
  });
  const api = await import(
    pathToFileURL(join(artifact.root, "chunks/chunk-NKM4MNXZ.js")).href
  );
  if (typeof api.j !== "function" || typeof api.k !== "function")
    throw new Error("MiniMax account runtime interface unavailable");
  shutdown = api.k;
  let credits;
  const capture = (value) => {
    const summary = value?.op_credit_summary;
    if (!summary || numeric(summary.total_remaining_amount) === undefined)
      return;
    credits = {
      total: numeric(summary.total_remaining_amount),
      purchased: numeric(summary.purchased_remaining_amount),
      free: numeric(summary.free_remaining_amount),
    };
  };
  const observedFetch = async (...args) => {
    const response = await fetch(...args);
    const input = args[0];
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    if (
      response.ok &&
      [
        "/matrix/api/v1/commerce/get_membership_info",
        "/matrix/api/v1/user/get_user_extra_info",
      ].includes(url.pathname)
    ) {
      const value = await response.clone().json();
      capture(value);
      capture(value?.data);
    }
    return response;
  };
  runtime = await api.j(
    {
      dataDir,
      workspaceDir: process.cwd(),
      version: artifact.version,
      surface: "inspection",
      contextMode: "lightweight",
      startupExecutionPolicy: "quarantined",
      diagnosticUploadsEnabled: false,
    },
    { fetchImpl: observedFetch },
  );
  if (
    typeof runtime?.adapter?.getAccountStatus !== "function" ||
    typeof runtime?.adapter?.listModels !== "function"
  )
    throw new Error("MiniMax account/catalog interface unavailable");
  const account = await runtime.adapter.getAccountStatus(undefined, {
    includeMembership: true,
    forceRefresh: true,
  });
  const models = await runtime.adapter.listModels();
  if (!Array.isArray(models)) throw new Error("Invalid model catalog");
  output = {
    ok: true,
    version: artifact.version,
    loginRequired: account?.managedTokenPresent !== true,
    checkedAt: new Date().toISOString(),
    quotaState: ["not-subscribed", "active", "exhausted"].includes(
      account?.tokenPlanQuotaState,
    )
      ? account.tokenPlanQuotaState
      : null,
    credits:
      credits ??
      (numeric(account?.tokenPlanSummary?.creditBalance) !== undefined
        ? { total: numeric(account.tokenPlanSummary.creditBalance) }
        : null),
    models: models
      .filter(
        (m) =>
          m?.providerId === "minimax" &&
          typeof m.modelId === "string" &&
          /^[A-Za-z0-9._-]{1,150}$/.test(m.modelId),
      )
      .map((m) => ({
        id: m.modelId,
        name: m.modelId,
        enabled: m.enabled !== false,
        inputModalities: ["text"],
        reasoningEfforts: Array.isArray(m.effortOptions)
          ? m.effortOptions
              .filter(
                (e) =>
                  typeof e === "string" &&
                  e !== "default" &&
                  /^[a-z0-9_-]{1,24}$/i.test(e),
              )
              .map((reasoningEffort) => ({ reasoningEffort }))
          : [],
        contextLimit:
          Number.isSafeInteger(m.contextLimit) && m.contextLimit > 0
            ? m.contextLimit
            : null,
        maxOutputTokens:
          Number.isSafeInteger(m.maxOutputTokens) && m.maxOutputTokens > 0
            ? m.maxOutputTokens
            : null,
      })),
  };
} catch {
  output = { ok: false };
} finally {
  if (runtime && shutdown)
    await shutdown(runtime, { shutdownTimeoutMs: 5000 }).catch(() => {});
}
write(JSON.stringify(output) + "\n");
