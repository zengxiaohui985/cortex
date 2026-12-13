/*
 * Isolated account reader and explicitly invoked daily check-in for WorkBuddy.
 * The official sidecar delivers its bootstrap directly to this child. Only a
 * whitelisted usage snapshot is exposed to Aether, never account/session data.
 * No inference, auth refresh, migration, watcher or local login writes.
 * Daily reward claims are restricted to the authenticated /account/checkin/claim route.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const http = require("node:http");
const crypto = require("node:crypto");
const checkin = require("./checkin-contract.cjs");

const quiet = new Proxy({}, { get: () => () => {} });
const root = process.argv[2];
const password = process.env.CODEBUDDY_GATEWAY_PASSWORD;
const ready = {
  socket: process.env.CODEBUDDY_SIDECAR_READY_SOCKET,
  token: process.env.CODEBUDDY_SIDECAR_READY_TOKEN,
  sessionId: process.env.CODEBUDDY_SIDECAR_READY_SESSION_ID,
  bootstrap: process.env.CODEBUDDY_SIDECAR_CREDENTIAL_BOOTSTRAP_SOCKET,
  policy: process.env.WORKBUDDY_AT_REST_ENCRYPTION,
};
for (const key of Object.keys(process.env))
  if (
    key.startsWith("CODEBUDDY_SIDECAR_") ||
    key === "WORKBUDDY_AT_REST_ENCRYPTION"
  )
    delete process.env[key];

let storage;
let protection;
let bootstrapServer;
function stop() {
  try {
    storage?.dispose();
  } catch {}
  try {
    protection?.bo();
  } catch {}
  try {
    bootstrapServer?.close();
  } catch {}
  process.exit(0);
}

// Same v1 bootstrap handshake as the installed CLI. One bounded payload, bound
// to this PID and the sidecar's fresh per-child session identity. No disk copy.
function initLazyModule(mod) {
  const lazyInits = [];
  for (const k of Object.keys(mod)) {
    let v;
    try { v = mod[k]; } catch { continue; }
    if (typeof v === "function" && !v.name && v.length === 0) lazyInits.push(v);
  }
  for (const fn of lazyInits) {
    try { fn(); } catch {}
  }
}
function resolveAccountMaterial(rootDir) {
  const tryMod = (file) => {
    try {
      const mod = require(path.join(rootDir, file));
      initLazyModule(mod);
      const byName = new Map();
      for (const k of Object.keys(mod)) {
        let v;
        try { v = mod[k]; } catch { continue; }
        if (typeof v === "function" && v.name) byName.set(v.name, v);
      }
      const C = byName.get("decodeAtRestEncryptionBootstrap");
      const w = byName.get("disposeAtRestEncryptionBootstrap");
      if (typeof C === "function" && typeof w === "function") {
        return { C, w, D() {} };
      }
      if (
        file === "app-lifetime-job.js" &&
        typeof mod.D === "function" &&
        typeof mod.C === "function" &&
        typeof mod.w === "function"
      ) {
        return mod;
      }
    } catch {}
    return null;
  };
  for (const f of ["credential-protection.js", "app-lifetime-job.js", "src2.js", "src.js", "src3.js"]) {
    const found = tryMod(f);
    if (found) return found;
  }
  throw Error("bootstrap_interface_unavailable");
}
function resolveAccountProtection(rootDir) {
  const tryMod = (file) => {
    try {
      const mod = require(path.join(rootDir, file));
      if (typeof mod.to === "function" && typeof mod._o === "function" && typeof mod.xo === "function" && typeof mod.bo === "function") {
        return mod;
      }
      initLazyModule(mod);
      const byName = new Map();
      for (const k of Object.keys(mod)) {
        let v;
        try { v = mod[k]; } catch { continue; }
        if (typeof v === "function" && v.name) byName.set(v.name, v);
      }
      const configure = byName.get("configureCredentialProtection");
      const state = byName.get("getCredentialProtectionState");
      const dispose = byName.get("disposeCredentialProtection");
      if (typeof configure === "function" && typeof state === "function" && typeof dispose === "function") {
        return { _o: configure, xo: state, bo: dispose, to() {} };
      }
    } catch {}
    return null;
  };
  for (const f of ["credential-protection.js", "log-acl-guard.js"]) {
    const found = tryMod(f);
    if (found) return found;
  }
  throw Error("protection_interface_unavailable");
}
async function receiveBootstrap() {
  const material = resolveAccountMaterial(root);
  protection = resolveAccountProtection(root);
  material.D();
  protection.to();
  return new Promise((resolve, reject) => {
    let connection,
      settled = false,
      accepted = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection?.destroy();
      bootstrapServer.close();
      try {
        fs.unlinkSync(ready.bootstrap);
      } catch {}
      error ? reject(Error("bootstrap unavailable")) : resolve();
    };
    const timer = setTimeout(() => finish(true), 5000);
    bootstrapServer = net.createServer((socket) => {
      if (accepted) return socket.destroy();
      accepted = true;
      connection = socket;
      let text = "",
        size = 0;
      socket.on("data", (chunk) => {
        size += chunk.length;
        if (size > 65536) return finish(true);
        text += chunk.toString("utf8");
        const end = text.indexOf("\n");
        if (end < 0) return;
        let bootstrap;
        try {
          const value = JSON.parse(text.slice(0, end));
          text = "";
          if (
            Object.keys(value).sort().join(",") !==
              "bootstrap,pid,sessionId,token,version" ||
            value.version !== 1 ||
            value.pid !== process.pid ||
            value.sessionId !== ready.sessionId ||
            value.token !== ready.token
          )
            throw Error();
          bootstrap = material.C(value.bootstrap);
          delete value.bootstrap;
          if (
            bootstrap.policy !== ready.policy ||
            !protection._o(bootstrap) ||
            (ready.policy !== "off" && protection.xo().status !== "ready")
          )
            throw Error();
          socket.end(
            JSON.stringify({ ok: true, policy: ready.policy }) + "\n",
            () => finish(),
          );
        } catch {
          finish(true);
        } finally {
          if (bootstrap) material.w(bootstrap);
        }
      });
      socket.once("error", () => finish(true));
      socket.once("close", () => {
        if (!settled) finish(true);
      });
    });
    bootstrapServer.once("error", () => finish(true));
    bootstrapServer.listen(ready.bootstrap);
  });
}
const number = (value) => {
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value))
    value = Number(value);
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= Number.MAX_SAFE_INTEGER
    ? value
    : null;
};
function resolveAccountAuthClass(rootDir) {
  const tryFile = (file) => {
    try {
      const mod = require(path.join(rootDir, file));
      for (const v of Object.values(mod)) {
        if (
          typeof v === "function" &&
          typeof v.prototype?.getAccountUsage === "function"
        ) {
          return v;
        }
      }
    } catch {}
    return null;
  };
  for (const f of ["tar.js", "connector-harness-marketplace.js"]) {
    const found = tryFile(f);
    if (found) return found;
  }
  try {
    for (const f of fs.readdirSync(rootDir).filter((x) => x.endsWith(".js"))) {
      try {
        const src = fs.readFileSync(path.join(rootDir, f), "utf8");
        if (src.includes("async getAccountUsage(")) {
          const found = tryFile(f);
          if (found) return found;
        }
      } catch {}
    }
  } catch {}
  return null;
}
function resolveAppDataName(rootDir, appDataRoot) {
  try {
    const mod = require(path.join(rootDir, "dev-env-override.js"));
    if (typeof mod?._i === "string" && mod._i.trim()) return mod._i.trim();
  } catch {}
  for (const name of ["CodeBuddyExtension", "WorkBuddy"]) {
    try {
      if (fs.existsSync(path.join(appDataRoot, name, "Data", "Public"))) {
        return name;
      }
    } catch {}
  }
  return "CodeBuddyExtension";
}
async function accountUsage(operation = "credits", input = {}) {
  const config = process.env.WORKBUDDY_CONFIG_DIR;
  const product = JSON.parse(
    fs.readFileSync(process.env.ACC_PRODUCT_CONFIG_PATH, "utf8"),
  );
  if (
    product.productName !== "WorkBuddy" ||
    product.authentication?.id !== "workbuddy-desktop" ||
    product.endpoint !== "https://www.workbuddy.cn" ||
    typeof config !== "string"
  )
    throw Error();
  const storageMod = require(path.join(root, "file-authentication-storage.js"));
  const Storage =
    Object.values(storageMod).find(
      (v) =>
        typeof v === "function" && typeof v.prototype?.restore === "function",
    ) ?? storageMod.t;
  const Auth = resolveAccountAuthClass(root);
  if (
    typeof Storage !== "function" ||
    typeof Storage.prototype.restore !== "function" ||
    typeof Auth !== "function" ||
    typeof Auth.prototype.getAccountUsage !== "function"
  )
    throw Error("account_interface_unavailable");
  const productManager = {
    configuration: { getValue: () => product },
    getEndpoint: () => product.endpoint,
  };
  storage = new Storage();
  storage.logger = quiet;
  storage.productManager = productManager;
  const appDataRoot =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
      : path.join(os.homedir(), "Library/Application Support");
  storage.filePathService = {
    sharedDataPath: path.join(
      appDataRoot,
      resolveAppDataName(root, appDataRoot),
      "Data",
      "Public",
    ),
  };
  // Official restore can otherwise schedule migration; this reader never writes.
  storage.scheduleCredentialMigration = () => {};
  storage.migrateLegacySession = async () => {};
  const login = await storage.restore();
  if (!login?.auth?.accessToken || !login?.account?.uid) throw Error();
  const service = new Auth();
  service.logger = quiet;
  service.productManager = productManager;
  service.authenticationManager = {
    currentSessionSubject: { getValue: () => login },
    refreshSession: async () => {},
  };
  service.http.defaults.maxRedirects = 0;
  service.http.defaults.timeout = 15000;
  if (operation === "status" || operation === "claim") {
    const account = checkin.identity(
      input.salt,
      "workbuddy",
      String(login.account.uid),
    );
    checkin.expected(account, input);
    if (
      typeof service.getCheckinStatus !== "function" ||
      typeof service.claimDailyCheckin !== "function"
    )
      throw Error("checkin_interface_unavailable");
    const before = checkin.workBuddySnapshot(
      await service.getCheckinStatus(),
      account,
    );
    if (operation === "status" || before.status !== "available") return before;
    checkin.expected(account, input);
    const result = await service.claimDailyCheckin();
    if (typeof result?.code === "number" && result.code !== 0)
      throw Error("checkin_claim_unconfirmed");
    const after = checkin.workBuddySnapshot(
      await service.getCheckinStatus(),
      account,
    );
    if (after.status !== "claimed") throw Error("checkin_claim_unconfirmed");
    return {
      ...after,
      earnedPoints: checkin.points(result?.credit ?? result?.credits),
      // The claim response has no verified expiry unit; do not infer one from its field name.
      expiresAt: null,
    };
  }
  const usage = await service.getAccountUsage({ locale: "zh-CN" });
  if (!usage) throw Error();
  // Deliberately discard IDs, names, packages, auth, renewal/payment metadata.
  return {
    usageLeft:
      usage.usageLeft === "unlimited" ? "unlimited" : number(usage.usageLeft),
    usageTotal:
      usage.usageTotal === "unlimited" ? "unlimited" : number(usage.usageTotal),
    usageUsed: number(usage.usageUsed),
    refreshAt: number(usage.refreshAt),
    expireAt: number(usage.expireAt),
    checkedAt: new Date().toISOString(),
  };
}
async function reportReady(port) {
  await new Promise((resolve, reject) => {
    const socket = net.createConnection(ready.socket);
    let text = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Error());
    }, 5000);
    socket.once("connect", () =>
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "session.ready",
          params: {
            protocolVersion: 1,
            sessionId: ready.sessionId,
            token: ready.token,
            pid: process.pid,
            port,
          },
        }) + "\n",
      ),
    );
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      if (text.length > 65536) {
        socket.destroy();
        clearTimeout(timer);
        reject(Error());
        return;
      }
      const end = text.indexOf("\n");
      if (end < 0) return;
      try {
        const value = JSON.parse(text.slice(0, end));
        clearTimeout(timer);
        socket.destroy();
        value.id === 1 && value.result?.ok === true
          ? resolve()
          : reject(Error());
      } catch {
        clearTimeout(timer);
        socket.destroy();
        reject(Error());
      }
    });
    socket.once("error", () => {
      clearTimeout(timer);
      reject(Error());
    });
  });
}
async function main() {
  if (
    !password ||
    password.length < 32 ||
    !ready.socket ||
    !ready.token ||
    !ready.sessionId ||
    !ready.bootstrap ||
    !["off", "fields", "files"].includes(ready.policy)
  )
    throw Error();
  await receiveBootstrap();
  let query;
  const server = http.createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    const supplied = Buffer.from(request.headers.authorization || "");
    const expected = Buffer.from("Bearer " + password);
    if (
      supplied.length !== expected.length ||
      !crypto.timingSafeEqual(supplied, expected)
    ) {
      response.writeHead(401).end("{}");
      return;
    }
    const reward =
      request.method === "POST" &&
      ["/account/checkin/status", "/account/checkin/claim"].includes(
        request.url,
      );
    if (request.method !== "GET" && !reward) {
      response.writeHead(405).end("{}");
      return;
    }
    if (request.url === "/api/v1/health") {
      response.end(
        JSON.stringify({ data: { pid: process.pid, status: "ok" } }),
      );
      return;
    }
    if (reward) {
      try {
        let raw = "";
        for await (const chunk of request) {
          raw += chunk;
          if (raw.length > 8192) throw Error();
        }
        const input = JSON.parse(raw);
        response.end(
          JSON.stringify(
            await accountUsage(
              request.url.endsWith("/claim") ? "claim" : "status",
              input,
            ),
          ),
        );
      } catch {
        response.writeHead(503).end("{}");
      }
      return;
    }
    if (request.url !== "/account/credits") {
      response.writeHead(404).end("{}");
      return;
    }
    try {
      query ??= accountUsage();
      response.end(JSON.stringify(await query));
    } catch {
      response.writeHead(503).end("{}");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  await reportReady(server.address().port);
}
module.exports = { number, accountUsage };
if (require.main === module) {
  for (const method of ["log", "info", "warn", "error", "debug"])
    console[method] = () => {};
  setTimeout(() => process.exit(1), 45000);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  main().catch(() => process.exit(1));
}
