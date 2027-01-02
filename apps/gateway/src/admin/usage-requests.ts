import { CortexError } from "@cortex/contracts";
import { buildChannelNameMap, sendJson, type AdminRouteHandler } from "./context.ts";

function csvCell(val: unknown): string {
  let s = val == null ? "" : String(val);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function formatRequestEntry<
  T extends { channel: string | null; decision: Record<string, unknown> },
>(entry: T, channelNames: Map<string, string>) {
  const decision = { ...entry.decision };
  if (Array.isArray(decision.attempts)) {
    decision.attempts = decision.attempts.map((item) => {
      if (!item || typeof item !== "object") return item;
      const rec = item as Record<string, unknown>;
      const cid = typeof rec.channelId === "string" ? rec.channelId : null;
      return cid ? { ...rec, channelName: channelNames.get(cid) ?? cid } : rec;
    });
  }
  if (Array.isArray(decision.rejections)) {
    decision.rejections = decision.rejections.map((item) => {
      if (!item || typeof item !== "object") return item;
      const rec = item as Record<string, unknown>;
      const cid = typeof rec.channelId === "string" ? rec.channelId : null;
      return cid ? { ...rec, channelName: channelNames.get(cid) ?? cid } : rec;
    });
  }
  return {
    ...entry,
    channelId: entry.channel,
    channel: entry.channel ? (channelNames.get(entry.channel) ?? entry.channel) : null,
    decision,
  };
}

export const handleUsageAndRequestRoutes: AdminRouteHandler = async ({
  res,
  deps,
  method,
  sub,
  searchParams,
}) => {
  if (method === "GET" && sub === "/usage") {
    const rParam = searchParams.get("range");
    const range: "1d" | "7d" | "30d" = rParam === "7d" || rParam === "30d" ? rParam : "1d";
    const gParam = searchParams.get("group");
    const group: "channel" | "model" = gParam === "model" ? "model" : "channel";
    const channelNames = buildChannelNameMap(deps);
    sendJson(res, 200, {
      ...deps.requests.getUsageReport(range, group, channelNames),
      activity: deps.requests.getDailyActivity(365),
    });
    return true;
  }

  if (method === "GET" && sub === "/usage/export") {
    const rParam = searchParams.get("range");
    const range: "1d" | "7d" | "30d" = rParam === "7d" || rParam === "30d" ? rParam : "1d";
    const channelNames = buildChannelNameMap(deps);
    const report = deps.requests.getUsageReport(range, "model", channelNames);
    const csv = [
      "name,requests,input_tokens,output_tokens,cached_tokens,cache_pct,estimated_cost_cny",
      ...report.items.map((i) =>
        [i.name, i.reqs, i.inp, i.out, i.cached, `${i.cachePct}%`, i.costCny ?? ""]
          .map(csvCell)
          .join(","),
      ),
    ].join("\n");
    res.writeHead(200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="cortex-usage-${range}.csv"`,
    });
    res.end(csv);
    return true;
  }

  if (method === "GET" && sub === "/requests") {
    const rawLimit = searchParams.get("limit");
    let limit = 50;
    if (rawLimit !== null && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new CortexError("invalid_request", "limit 必须为 1~200 的整数", {
          details: { param: "limit" },
        });
      }
      limit = parsed;
    }

    const rawPage = searchParams.get("page");
    let pageNum: number | undefined;
    if (rawPage !== null && rawPage !== "") {
      const parsed = Number(rawPage);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000) {
        throw new CortexError("invalid_request", "page 必须为 1~10000 的整数", {
          details: { param: "page" },
        });
      }
      pageNum = parsed;
    }

    const rawCursorTs = searchParams.get("cursorTs");
    let cursorTs: number | undefined;
    if (rawCursorTs !== null && rawCursorTs !== "") {
      const parsed = Number(rawCursorTs);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new CortexError("invalid_request", "cursorTs 必须为正整数", {
          details: { param: "cursorTs" },
        });
      }
      cursorTs = parsed;
    }
    const cursorId = searchParams.get("cursorId") || undefined;
    if ((cursorTs !== undefined) !== (cursorId !== undefined)) {
      throw new CortexError("invalid_request", "cursorTs 与 cursorId 必须成对提供", {
        details: { param: cursorTs !== undefined ? "cursorId" : "cursorTs" },
      });
    }
    if (pageNum !== undefined && (cursorTs !== undefined || cursorId !== undefined)) {
      throw new CortexError("invalid_request", "page 与 cursorTs/cursorId 不能同时使用", {
        details: { param: "page" },
      });
    }

    const search = searchParams.get("search") || undefined;
    const mode = searchParams.get("mode") || undefined;
    const offset = pageNum !== undefined ? (pageNum - 1) * limit : 0;
    const channelNames = buildChannelNameMap(deps);
    const pageData = deps.requests.list({ search, mode, limit, offset, cursorTs, cursorId });
    const totalPages = Math.max(1, Math.ceil(pageData.total / limit));
    sendJson(res, 200, {
      ...pageData,
      page: pageNum ?? 1,
      limit,
      totalPages,
      items: pageData.items.map((entry) => formatRequestEntry(entry, channelNames)),
    });
    return true;
  }

  const reqDetailMatch = /^\/requests\/([^/]+)$/.exec(sub);
  if (method === "GET" && reqDetailMatch) {
    const entry = deps.requests.getById(decodeURIComponent(reqDetailMatch[1]));
    if (!entry) throw new CortexError("not_found", "请求记录不存在");
    sendJson(res, 200, formatRequestEntry(entry, buildChannelNameMap(deps)));
    return true;
  }

  return false;
};
