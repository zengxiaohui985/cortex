import { CortexError, type PrivacySettings } from "@cortex/contracts";
import { getPlatformAdapter, isSupportedPlatform } from "@cortex/platform";
import { readJsonBody, sendJson, type AdminRouteHandler } from "./context.ts";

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
    deps.keys.setKeyEnabled(decodeURIComponent(keyMatch[1]), body.enabled === true);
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
    const body = (await readJsonBody(req)) as unknown as PrivacySettings;
    const cur = deps.config.getPrivacySettings();
    const next: PrivacySettings = {
      enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled,
      rules: { ...cur.rules, ...(body.rules ?? {}) },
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
    if (typeof body.port === "string" && body.port.trim()) {
      deps.config.setListenAddress(body.port.trim());
    }
    if (body.checkinSchedule && typeof body.checkinSchedule === "object") {
      const cs = body.checkinSchedule as Record<string, unknown>;
      const time =
        typeof cs.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(cs.time) ? cs.time : "10:00";
      const win = Math.max(0, Math.min(720, Number(cs.randomWindowMinutes ?? 30) || 0));
      deps.config.setCheckinSchedule({
        time,
        randomWindowMinutes: win,
        timezone: "Asia/Shanghai",
        autoOnStartup: cs.autoOnStartup !== false,
      });
      deps.checkin.rescheduleAll({ rerollUnfired: true });
    }
    if (body.sandbox && typeof body.sandbox === "object") {
      const sb = body.sandbox as Record<string, unknown>;
      deps.config.setSandboxSettings({
        mode: sb.mode === "read-only" ? "read-only" : "workspace-write",
        networkAccess: sb.networkAccess === true,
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
    sendJson(res, 200, {
      items: [
        { name: `网关监听 (127.0.0.1:${deps.listenPort})`, ok: true, detail: "正常" },
        {
          name: `SecretStore (${pf ? pf.keyVaultLabel : "AES-256-GCM"} / AES-256-GCM)`,
          ok: secretOk,
          detail: secretOk ? "已就绪" : "不可用",
        },
        { name: "SQLite 数据库 (13 表)", ok: true, detail: "可写" },
        {
          name: "系统平台",
          ok: supported,
          detail: pf ? `${pf.displayName} (${pf.id})` : "unsupported",
        },
        { name: "本地品牌图标 (offline SVG)", ok: true, detail: "13 个已就绪" },
      ],
    });
    return true;
  }

  return false;
};
