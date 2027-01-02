import {
  CortexError,
  ROUTE_EFFORT_TARGETS,
  type EffortMapping,
  type EffortMode,
} from "@cortex/contracts";
import { autoMapCellsFromWords } from "@cortex/protocol";
import { syncConnectedCliClients } from "./clients.ts";
import { readJsonBody, sendJson, type AdminRouteHandler } from "./context.ts";

const VALID_EFFORT_MODES = new Set<string>(["none", "fixed", "mapped", "modelSuffix"]);

function validateEffortMode(raw: unknown, param: string = "effortMode"): EffortMode {
  if (typeof raw !== "string" || !VALID_EFFORT_MODES.has(raw)) {
    throw new CortexError("invalid_request", `${param} 必须为 none / fixed / mapped / modelSuffix`, {
      details: { param },
    });
  }
  return raw as EffortMode;
}

function validateCells(raw: unknown): EffortMapping {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CortexError("invalid_request", "cells 必须为思考档位映射对象", {
      details: { param: "cells" },
    });
  }
  const rec = raw as Record<string, unknown>;
  const out = {} as EffortMapping;
  for (const key of ROUTE_EFFORT_TARGETS) {
    const cell = rec[key];
    if (cell === undefined) {
      out[key] = { value: null, exact: key === "off" };
      continue;
    }
    if (!cell || typeof cell !== "object" || Array.isArray(cell)) {
      throw new CortexError("invalid_request", `cells.${key} 格式非法`, {
        details: { param: `cells.${key}` },
      });
    }
    const c = cell as Record<string, unknown>;
    if (c.value !== null && typeof c.value !== "string") {
      throw new CortexError("invalid_request", `cells.${key}.value 必须为字符串或 null`, {
        details: { param: `cells.${key}.value` },
      });
    }
    const trimmedVal = typeof c.value === "string" ? c.value.trim() || null : null;
    out[key] = {
      value: trimmedVal,
      exact: Boolean(c.exact),
    };
  }
  return out;
}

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
    if (!backendId || !modelId || backendId.length > 200 || modelId.length > 200 || /[\0\r\n]/.test(backendId + modelId)) {
      throw new CortexError("invalid_request", "非法的 channelId 或 modelId");
    }
    const catalog = await deps.catalog.listCatalogForChannel(backendId).catch(() => []);
    const base = catalog.find((m) => m.id === modelId);
    const rawNativeWords = Array.isArray(body.nativeWords)
      ? body.nativeWords.map(String)
      : (base?.effort.nativeWords ?? []);
    let effortMode =
      body.effortMode !== undefined
        ? validateEffortMode(body.effortMode)
        : (base?.effort.mode ?? (rawNativeWords.length ? "mapped" : "none"));
    const cells =
      body.cells !== undefined
        ? validateCells(body.cells)
        : (base?.effort.cells ?? autoMapCellsFromWords(rawNativeWords, effortMode));
    const cellWords = [
      ...new Set(
        Object.values(cells)
          .map((c) => c.value)
          .filter((v): v is string => typeof v === "string" && v.length > 0),
      ),
    ];
    if (backendId.startsWith("openai:") && effortMode === "none" && cellWords.length > 0) {
      effortMode = "mapped";
    }
    const nativeWords = rawNativeWords.length > 0 ? rawNativeWords : cellWords;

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
    const clientSync = await syncConnectedCliClients(deps);
    sendJson(res, 201, { ok: true, id: modelId, channelId: backendId, clientSync });
    return true;
  }

  const modelAutofillMatch = /^\/models\/([^/]+)\/([^/]+)\/autofill$/.exec(sub);
  if (method === "POST" && modelAutofillMatch) {
    const backendId = decodeURIComponent(modelAutofillMatch[1]);
    const modelId = decodeURIComponent(modelAutofillMatch[2]);
    deps.config.resetModelEffortMapping(backendId, modelId);
    deps.catalog.invalidate(backendId);
    const refreshed = await deps.catalog.getModel(backendId, modelId);
    const clientSync = await syncConnectedCliClients(deps);
    sendJson(res, 200, { ok: true, model: refreshed, clientSync });
    return true;
  }

  const modelMatch = /^\/models\/([^/]+)\/([^/]+)$/.exec(sub);
  if (method === "PUT" && modelMatch) {
    const backendId = decodeURIComponent(modelMatch[1]);
    const modelId = decodeURIComponent(modelMatch[2]);
    const body = await readJsonBody(req);
    const existing =
      deps.catalog.getModelLocal(backendId, modelId) ?? (await deps.catalog.getModel(backendId, modelId));
    const cells = body.cells !== undefined ? validateCells(body.cells) : existing?.effort.cells;
    const cellWords = cells
      ? [
          ...new Set(
            Object.values(cells)
              .map((c) => c.value)
              .filter((v): v is string => typeof v === "string" && v.length > 0),
          ),
        ]
      : [];
    let mode =
      body.effortMode !== undefined
        ? validateEffortMode(body.effortMode)
        : (existing?.effort.mode ?? "mapped");
    if (backendId.startsWith("openai:") && body.cells !== undefined) {
      if (cellWords.length > 0 && mode === "none") {
        mode = "mapped";
      } else if (cellWords.length === 0 && body.effortMode === undefined && mode === "mapped") {
        mode = "none";
      }
    }
    const existingWords = existing?.effort.nativeWords ?? [];
    const nativeWords = existingWords.length > 0 ? existingWords : cellWords;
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
    const clientSync = await syncConnectedCliClients(deps);
    sendJson(res, 200, { ok: true, clientSync });
    return true;
  }

  if (method === "DELETE" && modelMatch) {
    const backendId = decodeURIComponent(modelMatch[1]);
    const modelId = decodeURIComponent(modelMatch[2]);
    deps.config.deleteModelOverride(backendId, modelId);
    deps.catalog.invalidate(backendId);
    const clientSync = await syncConnectedCliClients(deps);
    sendJson(res, 200, { ok: true, clientSync });
    return true;
  }

  return false;
};
