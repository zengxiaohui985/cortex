import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { CortexError, PRIVACY_RULE_META, type PrivacySettings } from "@cortex/contracts";
import { getPlatformAdapter, isSupportedPlatform } from "@cortex/platform";
import { RESERVED_CLIENT_KEY_NAMES } from "./clients.ts";
import { readJsonBody, sendJson, type AdminRouteHandler } from "./context.ts";

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function normalizeListenAddressInput(val: unknown): string {
  if (typeof val === "number") {
    if (!Number.isInteger(val) || val < 1 || val > 65535) {
      throw new CortexError("invalid_request", "端口必须为 1~65535 的整数", {
        details: { param: "port" },
      });
    }
    return `127.0.0.1:${val}`;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    const m = /^(?:(127\.0\.0\.1|localhost|\[::1\]):)?(\d{1,5})$/.exec(trimmed);
    if (!m) {
      throw new CortexError("invalid_request", "监听地址格式错误，应为端口号或 127.0.0.1:端口", {
        details: { param: "port" },
      });
    }
    const p = Number(m[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new CortexError("invalid_request", "端口必须为 1~65535 的整数", {
        details: { param: "port" },
      });
    }
    return `${m[1] || "127.0.0.1"}:${p}`;
  }
  throw new CortexError("invalid_request", "port 参数类型非法", { details: { param: "port" } });
}

export const handleSystemRoutes: AdminRouteHandler = async ({ req, res, deps, method, sub }) => {
  // ---- API Keys ----
  if (method === "GET" && sub === "/keys") {
    sendJson(res, 200, { items: deps.keys.listKeys() });
    return true;
  }
  if (method === "POST" && sub === "/keys") {
    const body = await readJsonBody(req);
    const name = String(body.name || "").trim();
    if (!name) throw new CortexError("invalid_request", "请输入密钥名称");
    if (RESERVED_CLIENT_KEY_NAMES.has(name)) {
      throw new CortexError("invalid_request", `密钥名称 "${name}" 为客户端专用保留名`);
    }
    if (deps.keys.getKeyByName(name)) {
      throw new CortexError("invalid_request", `密钥名称已存在: ${name}`, { httpStatus: 409 });
    }
    const created = await deps.keys.createKey(name);
    sendJson(res, 201, created);
    return true;
  }
  const keyRevealMatch = /^\/keys\/([^/]+)\/reveal$/.exec(sub);
  if (method === "POST" && keyRevealMatch) {
    const key = await deps.keys.revealKey(decodeURIComponent(keyRevealMatch[1]));
    if (!key) throw new CortexError("not_found", "未找到密钥明文");
    sendJson(res, 200, { key });
    return true;
  }
  const keyMatch = /^\/keys\/([^/]+)$/.exec(sub);
  if (method === "PUT" && keyMatch) {
    const body = await readJsonBody(req);
    if (typeof body.enabled === "boolean") {
      deps.keys.setKeyEnabled(decodeURIComponent(keyMatch[1]), body.enabled);
    }
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (method === "DELETE" && keyMatch) {
    await deps.keys.deleteKey(decodeURIComponent(keyMatch[1]));
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ---- Privacy ----
  if (method === "GET" && sub === "/privacy") {
    sendJson(res, 200, deps.config.getPrivacySettings());
    return true;
  }
  if (method === "PUT" && sub === "/privacy") {
    const body = await readJsonBody(req);
    const cur = deps.config.getPrivacySettings();
    const nextRules = { ...cur.rules };
    if (body.rules !== undefined) {
      if (!body.rules || typeof body.rules !== "object" || Array.isArray(body.rules)) {
        throw new CortexError("invalid_request", "privacy.rules 必须为对象");
      }
      const rawRules = body.rules as Record<string, unknown>;
      for (const meta of PRIVACY_RULE_META) {
        if (Object.hasOwn(rawRules, meta.id)) {
          if (typeof rawRules[meta.id] !== "boolean") {
            throw new CortexError("invalid_request", `privacy.rules.${meta.id} 必须为布尔值`);
          }
          nextRules[meta.id] = rawRules[meta.id] as boolean;
        }
      }
    }
    const next: PrivacySettings = {
      enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled,
      rules: nextRules,
    };
    deps.config.setPrivacySettings(next);
    sendJson(res, 200, next);
    return true;
  }

  // ---- Settings ----
  if (method === "GET" && sub === "/settings") {
    sendJson(res, 200, {
      port: deps.config.getListenAddress(),
      checkinSchedule: deps.config.getCheckinSchedule(),
      sandbox: deps.config.getSandboxSettings(),
    });
    return true;
  }
  if (method === "PUT" && sub === "/settings") {
    const body = await readJsonBody(req);
    if (body.port !== undefined) {
      deps.config.setListenAddress(normalizeListenAddressInput(body.port));
    }
    if (body.checkinSchedule && typeof body.checkinSchedule === "object") {
      const curSched = deps.config.getCheckinSchedule();
      const cs = body.checkinSchedule as Record<string, unknown>;
      const time =
        typeof cs.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(cs.time)
          ? cs.time
          : curSched.time;
      const winRaw =
        cs.randomWindowMinutes !== undefined
          ? Number(cs.randomWindowMinutes)
          : curSched.randomWindowMinutes;
      const win = Number.isFinite(winRaw) ? Math.max(0, Math.min(720, Math.round(winRaw))) : 30;
      const timezone =
        typeof cs.timezone === "string" && cs.timezone.trim()
          ? cs.timezone.trim()
          : curSched.timezone || "Asia/Shanghai";
      if (!isValidTimeZone(timezone)) {
        throw new CortexError("invalid_request", `无效时区: ${timezone}`, {
          details: { param: "checkinSchedule.timezone" },
        });
      }
      deps.config.setCheckinSchedule({
        time,
        randomWindowMinutes: win,
        timezone,
        autoOnStartup:
          typeof cs.autoOnStartup === "boolean" ? cs.autoOnStartup : curSched.autoOnStartup,
      });
      deps.checkin.rescheduleAll({ rerollUnfired: true });
    }
    if (body.sandbox && typeof body.sandbox === "object") {
      const curSb = deps.config.getSandboxSettings();
      const sb = body.sandbox as Record<string, unknown>;
      deps.config.setSandboxSettings({
        mode:
          sb.mode === "read-only"
            ? "read-only"
            : sb.mode === "workspace-write"
              ? "workspace-write"
              : curSb.mode,
        networkAccess:
          typeof sb.networkAccess === "boolean" ? sb.networkAccess : curSb.networkAccess,
      });
    }
    sendJson(res, 200, {
      port: deps.config.getListenAddress(),
      checkinSchedule: deps.config.getCheckinSchedule(),
      sandbox: deps.config.getSandboxSettings(),
    });
    return true;
  }

  // ---- Doctor ----
  if (method === "GET" && sub === "/doctor") {
    const secretOk = await deps.secrets.healthCheck();
    const supported = isSupportedPlatform();
    const pf = supported ? getPlatformAdapter() : null;

    let dbOk = false;
    let dbDetail = "异常";
    try {
      const routeCount = deps.config.listRoutes().length;
      const keyCount = deps.keys.listKeys().length;
      dbOk = true;
      dbDetail = `可读可写（${routeCount} 条路由 / ${keyCount} 个密钥）`;
    } catch (e) {
      dbDetail = e instanceof Error ? e.message : "读取失败";
    }

    let iconCount = 0;
    if (deps.adminRootAbs) {
      try {
        iconCount = readdirSync(path.join(deps.adminRootAbs, "assets", "icons")).filter((f) =>
          f.endsWith(".svg"),
        ).length;
      } catch {
        iconCount = 0;
      }
    }

    const rawCodexBin = pf ? pf.apps.codex.locateBinary() : "";
    const resolvedCodexBin = !rawCodexBin
      ? ""
      : path.isAbsolute(rawCodexBin)
        ? existsSync(rawCodexBin)
          ? rawCodexBin
          : ""
        : (pf?.cli.findExecutableInPath([rawCodexBin]) ?? "");
    const codexReady = Boolean(resolvedCodexBin);

    sendJson(res, 200, {
      items: [
        { name: `网关监听 (127.0.0.1:${deps.listenPort})`, ok: deps.listenPort > 0, detail: "运行中" },
        {
          name: `SecretStore (${pf ? pf.keyVaultLabel : "AES-256-GCM"} / AES-256-GCM)`,
          ok: secretOk,
          detail: secretOk ? "已就绪" : "不可用",
        },
        { name: "SQLite 数据库 (10 表)", ok: dbOk, detail: dbDetail },
        {
          name: "系统平台",
          ok: supported,
          detail: pf ? `${pf.displayName} (${pf.id})` : "unsupported",
        },
        {
          name: "Codex CLI 定位",
          ok: codexReady,
          detail: codexReady ? resolvedCodexBin : "未检测到（不影响其他渠道）",
        },
        {
          name: "本地品牌图标 (offline SVG)",
          ok: iconCount >= 13,
          detail: `${iconCount} 个已就绪`,
        },
      ],
    });
    return true;
  }

  return false;
};
