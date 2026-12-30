import { CortexError, type EffortMapping, type EffortMode } from "@cortex/contracts";
import { autoMapCellsFromWords } from "@cortex/protocol";
import { readJsonBody, sendJson, type AdminRouteHandler } from "./context.ts";

function parseOptionalPosInt(
  value: unknown,
  param: string,
  fallback: number | null,
): number | null {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new CortexError("invalid_request", `${param} 必须为正整数或 null`, {
      details: { param },
    });
  }
  return value;
}

export const handleModelRoutes: AdminRouteHandler = async ({
  req,
  res,
  deps,
  method,
  sub,
  searchParams,
}) => {
  if (method === "GET" && sub === "/models") {
    const backendId = searchParams.get("backendId") || undefined;
    const filterId = backendId && backendId !== "all" ? backendId : undefined;
    const list = await deps.catalog.listModels(filterId);
    const warmIds = new Set(list.map((m) => m.backendId));
    for (const id of warmIds) {
      void deps.catalog.listCatalogForChannel(id).catch(() => {});
    }
    sendJson(res, 200, {
      items: list.map((m) => ({
        id: m.id,
        channelId: m.backendId,
        contextTokens: m.context.contextTokens,
        maxOutputTokens: m.context.maxOutputTokens,
        effortMode: m.effort.mode,
        nativeWords: m.effort.nativeWords,
        cells: m.effort.cells,
        toolsHttp: m.toolsHttp,
        paidOnly: Boolean(m.paidOnly),
        ...(m.paidLabel ? { paidLabel: m.paidLabel } : {}),
        ...(m.paidHint ? { paidHint: m.paidHint } : {}),
        ...(m.creditBadge ? { creditBadge: m.creditBadge } : {}),
      })),
    });
    return true;
  }

  if (method === "POST" && sub === "/models") {
    const body = await readJsonBody(req);
    const backendId = String(body.channelId || body.backendId || "").trim();
    const modelId = String(body.id || body.modelId || "").trim();
    if (!backendId || !modelId) {
      throw new CortexError("invalid_request", "缺少 channelId 或 modelId");
    }
    const catalog = await deps.catalog.listCatalogForChannel(backendId).catch(() => []);
    const base = catalog.find((m) => m.id === modelId);
    const nativeWords = Array.isArray(body.nativeWords)
      ? body.nativeWords.map(String)
      : (base?.effort.nativeWords ?? []);
    const effortMode =
      (body.effortMode as EffortMode) || base?.effort.mode || (nativeWords.length ? "mapped" : "none");
    const cells =
      (body.cells as EffortMapping | undefined) ??
      base?.effort.cells ??
      autoMapCellsFromWords(nativeWords, effortMode);

    deps.config.upsertModelOverride({
      backendId,
      modelId,
      contextTokens: parseOptionalPosInt(
        body.contextTokens,
        "contextTokens",
        base?.context.contextTokens ?? null,
      ),
      maxOutputTokens: parseOptionalPosInt(
        body.maxOutputTokens,
        "maxOutputTokens",
        base?.context.maxOutputTokens ?? null,
      ),
      effortMapping: { mode: effortMode, nativeWords, cells },
    });
    deps.catalog.invalidate(backendId);
    sendJson(res, 201, { ok: true, id: modelId, channelId: backendId });
    return true;
  }

  const modelAutofillMatch = /^\/models\/([^/]+)\/([^/]+)\/autofill$/.exec(sub);
  if (method === "POST" && modelAutofillMatch) {
    const backendId = decodeURIComponent(modelAutofillMatch[1]);
    const modelId = decodeURIComponent(modelAutofillMatch[2]);
    deps.config.resetModelEffortMapping(backendId, modelId);
    deps.catalog.invalidate(backendId);
    const refreshed = await deps.catalog.getModel(backendId, modelId);
    sendJson(res, 200, { ok: true, model: refreshed });
    return true;
  }

  const modelMatch = /^\/models\/([^/]+)\/([^/]+)$/.exec(sub);
  if (method === "PUT" && modelMatch) {
    const backendId = decodeURIComponent(modelMatch[1]);
    const modelId = decodeURIComponent(modelMatch[2]);
    const body = await readJsonBody(req);
    const existing =
      deps.catalog.getModelLocal(backendId, modelId) ?? (await deps.catalog.getModel(backendId, modelId));
    const cells = (body.cells as EffortMapping | undefined) ?? existing?.effort.cells;
    const mode = existing?.effort.mode ?? "mapped";
    const nativeWords = existing?.effort.nativeWords ?? [];
    deps.config.upsertModelOverride({
      backendId,
      modelId,
      contextTokens: parseOptionalPosInt(
        body.contextTokens,
        "contextTokens",
        existing?.context.contextTokens ?? null,
      ),
      maxOutputTokens: parseOptionalPosInt(
        body.maxOutputTokens,
        "maxOutputTokens",
        existing?.context.maxOutputTokens ?? null,
      ),
      effortMapping: cells ? { mode, nativeWords, cells } : null,
    });
    deps.catalog.invalidate(backendId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (method === "DELETE" && modelMatch) {
    const backendId = decodeURIComponent(modelMatch[1]);
    const modelId = decodeURIComponent(modelMatch[2]);
    deps.config.deleteModelOverride(backendId, modelId);
    deps.catalog.invalidate(backendId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
};
