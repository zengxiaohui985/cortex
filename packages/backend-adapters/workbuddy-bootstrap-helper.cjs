/* Official WorkBuddy initialization. Requires explicit local consent.
 * The official native module provides bootstrap only inside this official Electron
 * helper; the bootstrap goes directly to its owned official CLI over a private
 * Unix socket. stdout exposes only the owned PID and loopback port.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const timers = require("node:timers/promises");
function resolveBootstrapMaterial(mod) {
  if (!mod || typeof mod !== "object") return null;
  const collectNamed = () => {
    const byName = new Map();
    for (const k of Object.keys(mod)) {
      let v;
      try { v = mod[k]; } catch { continue; }
      if (typeof v === "function" && v.name) byName.set(v.name, v);
    }
    return {
      G: byName.get("normalizeAtRestBuildKeyCapabilities"),
      k: byName.get("keyblobPathFor"),
      A: byName.get("loadOrCreateKeyblobMasterKey"),
      w: byName.get("disposeAtRestEncryptionBootstrap"),
      T: byName.get("encodeAtRestEncryptionBootstrap"),
    };
  };
  const lazyInits = [];
  for (const k of Object.keys(mod)) {
    let v;
    try { v = mod[k]; } catch { continue; }
    if (typeof v === "function" && !v.name && v.length === 0) lazyInits.push(v);
  }
  let named = collectNamed();
  if (["G", "k", "A", "w", "T"].every((n) => typeof named[n] === "function")) {
    return {
      ...named,
      D() {
        for (const fn of lazyInits) {
          try {
            fn();
          } catch {}
        }
      },
    };
  }
  if (
    ["D", "G", "k", "A", "w", "T"].every((n) => typeof mod[n] === "function")
  ) {
    return mod;
  }
  if (lazyInits.length) {
    for (const fn of lazyInits) {
      try {
        fn();
      } catch {}
    }
    named = collectNamed();
    if (["G", "k", "A", "w", "T"].every((n) => typeof named[n] === "function")) {
      return { ...named, D() {} };
    }
  }
  return null;
}
function loadBootstrapMaterial(asar) {
  const mainDir = path.join(asar, "main");
  const tried = new Set();
  const tryFile = (file) => {
    if (tried.has(file)) return null;
    tried.add(file);
    try {
      return resolveBootstrapMaterial(require(path.join(mainDir, file)));
    } catch {
      return null;
    }
  };
  for (const candidate of ["credential-protection.js", "app-lifetime-job.js", "src2.js", "src.js", "src3.js"]) {
    const found = tryFile(candidate);
    if (found) return found;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(mainDir).filter((f) => f.endsWith(".js"));
  } catch {
    return null;
  }
  for (const file of entries) {
    if (tried.has(file)) continue;
    try {
      const src = fs.readFileSync(path.join(mainDir, file), "utf8");
      if (
        src.includes("normalizeAtRestBuildKeyCapabilities") &&
        src.includes("loadOrCreateKeyblobMasterKey")
      ) {
        const found = tryFile(file);
        if (found) return found;
      }
    } catch {}
  }
  return null;
}
// Verify Tencent's installed application signature, without release-specific hashes.
function verifyWorkBuddyApplication(contents, run = cp.execFileSync) {
  if (process.platform === "win32") {
    const exe = path.join(contents, "WorkBuddy-app.exe");
    const out = run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$s = Get-AuthenticodeSignature -LiteralPath $env:CORTEX_WB_VERIFY_EXE; if ($s.Status -ne 'Valid') { exit 2 }; $s.SignerCertificate.Subject",
      ],
      {
        timeout: 10000,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, CORTEX_WB_VERIFY_EXE: exe },
      },
    );
    if (
      !String(out).includes("Tencent Technology (Shenzhen) Company Limited") ||
      !String(out).includes("9144030071526726XG")
    )
      throw Error("invalid_signature");
    return;
  }
  run(
    "/usr/bin/codesign",
    [
      "--verify",
      "--deep",
      "--strict",
      "-R",
      '=anchor apple generic and identifier "com.tencent.workbuddy.mac" and certificate leaf[subject.OU] = "FN2V63AD2J"',
      path.dirname(contents),
    ],
    { timeout: 10000, stdio: "ignore" },
  );
}
function prepareBootstrap({ authorized, native, material, config, owner }) {
  if (authorized !== true) throw Error("consent_required");
  let payload, capabilities, bootstrap;
  try {
    payload = native.loggerGet();
    capabilities = material.G(payload);
    payload = undefined;
    if (capabilities?.symmetric?.status !== "available")
      throw Error("bootstrap_unavailable");
    bootstrap = {
      policy: "fields",
      symmetricKey: capabilities.symmetric.value,
      asymmetricUnavailable: "missing-key",
    };
    const keyblob = material.k(config);
    try {
      const info = fs.lstatSync(keyblob);
      if (
        !info.isFile() ||
        (process.platform !== "win32" &&
          (info.uid !== owner || (info.mode & 0o077) !== 0)) ||
        info.size > 65536
      )
        throw Error("unsafe_keyblob");
      if (capabilities.developerPublicKey?.status === "available") {
        const key = material.A({
          keyblobPath: keyblob,
          protectorKey: bootstrap.symmetricKey,
          createIfMissing: false,
        });
        if (key.status === "available") {
          bootstrap.userKey = key.value;
          bootstrap.developerPublicKey = capabilities.developerPublicKey.value;
          delete bootstrap.asymmetricUnavailable;
        } else throw Error("bootstrap_unavailable");
      }
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    return bootstrap;
  } catch {
    if (bootstrap) material.w(bootstrap);
    else capabilities?.symmetric?.value?.key?.fill(0);
    throw Error("bootstrap_unavailable");
  } finally {
    if (Buffer.isBuffer(payload)) payload.fill(0);
    payload = undefined;
  }
}
function validReady(value, { pid, token, sessionId }) {
  return (
    value?.protocolVersion === 1 &&
    value.pid === pid &&
    value.token === token &&
    value.sessionId === sessionId &&
    Number.isSafeInteger(value.port) &&
    value.port > 0 &&
    value.port <= 65535
  );
}
async function deliverBootstrap({
  socketPath,
  pid,
  sessionId,
  token,
  bootstrap,
  owner,
  isAlive,
}) {
  const until = Date.now() + 7000;
  while (Date.now() < until) {
    if (!isAlive()) throw Error("child_exited");
    try {
      if (process.platform !== "win32") {
        const info = fs.lstatSync(socketPath);
        if (!info.isSocket() || info.uid !== owner || (info.mode & 0o077) !== 0)
          throw Error("unsafe_bootstrap_receiver");
        const owned = cp.execFileSync(
          "/usr/sbin/lsof",
          ["-nP", "-a", "-p", String(pid), "-U", "-Fn"],
          { timeout: 2000, maxBuffer: 65536, encoding: "utf8" },
        );
        if (!owned.split("\n").includes("n" + socketPath))
          throw Error("unverified_bootstrap_receiver");
      }
      return await new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let buffer = "";
        const timer = setTimeout(
          () => finish(Error("bootstrap_timeout")),
          4000,
        );
        let settled = false;
        function finish(error) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          error ? reject(error) : resolve();
        }
        let connected = false;
        socket.once("connect", () => {
          connected = true;
          socket.write(
            JSON.stringify({ version: 1, pid, sessionId, token, bootstrap }) +
              "\n",
          );
        });
        socket.on("data", (c) => {
          buffer += c.toString();
          if (Buffer.byteLength(buffer) > 65536)
            return finish(Error("invalid_bootstrap_ack"));
          const end = buffer.indexOf("\n");
          if (end < 0) return;
          try {
            const ack = JSON.parse(buffer.slice(0, end));
            finish(
              ack.ok === true && ack.policy === "fields"
                ? undefined
                : Error("bootstrap_rejected"),
            );
          } catch {
            finish(Error("invalid_bootstrap_ack"));
          }
        });
        socket.once("error", (error) => {
          // Windows named pipes can appear after spawn. Only retry before
          // connect. After any possible write we must never send again.
          const failure = Error("bootstrap_transport_failed");
          if (
            !connected &&
            ["ENOENT", "ECONNREFUSED", "EBUSY"].includes(error.code)
          )
            failure.code = error.code;
          finish(failure);
        });
        socket.once("close", () => {
          if (!settled) finish(Error("bootstrap_transport_closed"));
        });
      });
    } catch (e) {
      if (!["ENOENT", "ECONNREFUSED", "EBUSY"].includes(e.code)) throw e;
    }
    await timers.setTimeout(20);
  }
  throw Error("bootstrap_receiver_missing");
}
function readOnlyLoginProfile(home, config) {
  const protectedPaths = [
    path.join(config, "keyblob"),
    path.join(config, "auth"),
    path.join(config, "auth.json"),
    path.join(config, ".credentials.json"),
    ...["WorkBuddy", "CodeBuddyExtension"].map((name) =>
      path.join(home, "Library/Application Support", name, "Data/Public/auth"),
    ),
  ];
  function canonical(p) {
    let root = p;
    const suffix = [];
    while (!fs.existsSync(root)) {
      suffix.unshift(path.basename(root));
      const parent = path.dirname(root);
      if (parent === root) break;
      root = parent;
    }
    return path.join(fs.realpathSync(root), ...suffix);
  }
  const filters = [...new Set(protectedPaths.flatMap((p) => [p, canonical(p)]))]
    .map((p) => `(subpath ${JSON.stringify(p)})`)
    .join(" ");
  return `(version 1) (allow default) (deny file-write* ${filters})`;
}
// Keep the error channel usable after suppressing third-party stdout.
const report = process.stdout.write.bind(process.stdout);
let phase = "startup";
async function main() {
  if (process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT !== "1")
    throw Error("consent_required");
  const isWin = process.platform === "win32";
  if (!isWin) process.umask(0o077);
  const output = report;
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  const send = (value) => output(JSON.stringify(value) + "\n");
  const contents = isWin
    ? path.dirname(process.execPath)
    : path.dirname(path.dirname(process.execPath));
  if (!isWin) {
    if (
      !/^\/Applications\/(?:WorkBuddy\.app|\.WorkBuddy\.app\.installing\.[A-Za-z0-9.]+)\/Contents$/.test(
        contents,
      )
    )
      throw Error("unverified_official_runtime");
    const plist = path.join(contents, "Info.plist");
    const field = (name) =>
      cp
        .execFileSync(
          "/usr/bin/plutil",
          ["-extract", name, "raw", "-o", "-", plist],
          { timeout: 3000, encoding: "utf8" },
        )
        .trim();
    if (field("CFBundleIdentifier") !== "com.tencent.workbuddy.mac")
      throw Error("unsupported_runtime");
  }
  const asar = path.join(
    contents,
    isWin ? "resources/app.asar" : "Resources/app.asar",
  );
  phase = "signature";
  verifyWorkBuddyApplication(contents);
  phase = "workspace";
  const config = path.join(os.homedir(), ".workbuddy");
  if (
    process.env.WORKBUDDY_CONFIG_DIR !== config ||
    process.env.CODEBUDDY_CONFIG_DIR !== config
  )
    throw Error("invalid_config");
  const cwd = fs.realpathSync(process.cwd()),
    cwdStat = fs.lstatSync(cwd);
  const tmpPrefix = fs.realpathSync(os.tmpdir()) + path.sep;
  if (
    !path.basename(cwd).startsWith("cortex-wb-init-") ||
    (isWin
      ? !cwd.toLowerCase().startsWith(tmpPrefix.toLowerCase())
      : !cwd.startsWith(tmpPrefix) ||
        cwdStat.uid !== process.getuid() ||
        (cwdStat.mode & 0o077) !== 0)
  )
    throw Error("invalid_workspace");
  const cli = path.join(
    contents,
    isWin
      ? "resources/app.asar.unpacked/cli/bin/codebuddy"
      : "Resources/app.asar.unpacked/cli/bin/codebuddy",
  );
  phase = "client_module";
  const material = loadBootstrapMaterial(asar);
  if (!material) throw Error("bootstrap_interface_unavailable");
  phase = "native_init";
  material.D();
  const native = process._linkedBinding("electron_browser_workbuddy_storage");
  if (typeof native?.loggerGet !== "function")
    throw Error("bootstrap_interface_unavailable");
  const sessionId = "cortex-" + crypto.randomUUID(),
    token = crypto.randomBytes(32).toString("base64url");
  const readySocket = isWin
      ? "\\\\.\\pipe\\cortex-wb-ready-" + crypto.randomUUID()
      : path.join(cwd, "ready.sock"),
    bootstrapSocket = isWin
      ? "\\\\.\\pipe\\cortex-wb-boot-" + crypto.randomUUID()
      : path.join(cwd, "bootstrap.sock");
  let child,
    bootstrap,
    server,
    stopping = false,
    announced = false;
  phase = "load_bootstrap";
  async function stop() {
    if (stopping) return;
    stopping = true;
    if (bootstrap) {
      material.w(bootstrap);
      bootstrap = undefined;
    }
    server?.close();
    if (child?.pid && child.exitCode === null && child.signalCode == null) {
      child.kill("SIGTERM");
      const deadline = Date.now() + 3000;
      while (
        child.exitCode === null &&
        child.signalCode == null &&
        Date.now() < deadline
      )
        await timers.setTimeout(25);
      if (child.exitCode === null && child.signalCode == null)
        child.kill("SIGKILL");
      while (child.exitCode === null && child.signalCode == null)
        await timers.setTimeout(25);
    }
  }
  process.stdin.resume();
  process.stdin.once("end", () => void stop().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void stop().finally(() => process.exit(0)));
  process.once("SIGINT", () => void stop().finally(() => process.exit(0)));
  try {
    const owner = isWin ? 0 : process.getuid();
    bootstrap = prepareBootstrap({
      authorized: true,
      native,
      material,
      config,
      owner,
    });
    phase = "ready_pipe";
    let resolveReady, rejectReady;
    const ready = new Promise((r, j) => {
      resolveReady = r;
      rejectReady = j;
    });
    ready.catch(() => {});
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (c) => {
        buffer += c.toString();
        if (Buffer.byteLength(buffer) > 65536) return socket.destroy();
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        try {
          const message = JSON.parse(buffer.slice(0, end));
          if (
            message.method !== "session.ready" ||
            !validReady(message.params, { pid: child?.pid, token, sessionId })
          )
            return socket.destroy();
          socket.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { ok: true },
            }) + "\n",
          );
          resolveReady(message.params.port);
        } catch {
          socket.destroy();
        }
      });
    });
    await new Promise((r, j) => {
      server.once("error", j);
      server.listen(readySocket, r);
    });
    phase = "startup";
    let args = [
      cli,
      "--serve",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--setting-sources",
      "",
      "--settings",
      '{"disableAllHooks":true}',
      "--system-prompt",
      "Continue the supplied conversation as a model. Local tools are disabled. Functions described in the conversation belong to the external client; output their requested text protocol without executing them.",
    ];
    const mode = process.env.CORTEX_WORKBUDDY_RUNTIME_MODE;
    if (mode !== "model" && mode !== "account")
      throw Error("invalid_runtime_mode");
    if (mode === "account")
      args = [
        path.join(__dirname, "workbuddy-account-helper.cjs"),
        path.join(asar, "main"),
      ];
    const env = {
      ...process.env,
      WORKBUDDY_AT_REST_ENCRYPTION: "fields",
      CODEBUDDY_SIDECAR_READY_SOCKET: readySocket,
      CODEBUDDY_SIDECAR_READY_TOKEN: token,
      CODEBUDDY_SIDECAR_READY_SESSION_ID: sessionId,
      CODEBUDDY_SIDECAR_CREDENTIAL_BOOTSTRAP_SOCKET: bootstrapSocket,
      CODEBUDDY_RUNTIME_INSTANCE_ID: crypto.randomUUID(),
    };
    delete env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT;
    delete env.CORTEX_WORKBUDDY_RUNTIME_MODE;
    phase = "launch_cli";
    child = isWin
      ? cp.spawn(process.execPath, args, {
          cwd,
          env,
          stdio: "ignore",
          windowsHide: true,
        })
      : cp.spawn(
          "/usr/bin/sandbox-exec",
          [
            "-p",
            readOnlyLoginProfile(os.homedir(), config),
            process.execPath,
            ...args,
          ],
          { cwd, env, stdio: "ignore" },
        );
    child.once("error", () => rejectReady(Error("child_spawn_failed")));
    child.once("exit", () => {
      rejectReady(Error("child_exited"));
      if (announced && !stopping) void stop().finally(() => process.exit(1));
    });
    phase = "deliver_bootstrap";
    await deliverBootstrap({
      socketPath: bootstrapSocket,
      pid: child.pid,
      sessionId,
      token,
      bootstrap: material.T(bootstrap),
      owner,
      isAlive: () =>
        !!child.pid && child.exitCode === null && child.signalCode == null,
    });
    material.w(bootstrap);
    bootstrap = undefined;
    phase = "wait_ready";
    let readyTimer;
    let port;
    try {
      port = await Promise.race([
        ready,
        new Promise((_, reject) => {
          readyTimer = setTimeout(() => reject(Error("ready_timeout")), 20000);
        }),
      ]);
    } finally {
      clearTimeout(readyTimer);
    }
    server.close();
    if (child.exitCode !== null || child.signalCode != null)
      throw Error("child_exited");
    announced = true;
    send({ ready: true, pid: child.pid, port, policy: "fields" });
  } catch (err) {
    const allowedDetails = new Set([
      "consent_required",
      "unverified_official_runtime",
      "unsupported_runtime",
      "invalid_signature",
      "invalid_config",
      "invalid_workspace",
      "bootstrap_interface_unavailable",
      "bootstrap_unavailable",
      "unsafe_keyblob",
      "invalid_runtime_mode",
      "child_spawn_failed",
      "child_exited",
      "unsafe_bootstrap_receiver",
      "unverified_bootstrap_receiver",
      "bootstrap_timeout",
      "invalid_bootstrap_ack",
      "bootstrap_rejected",
      "bootstrap_transport_failed",
      "bootstrap_transport_closed",
      "bootstrap_receiver_missing",
      "ready_timeout",
    ]);
    const detail =
      typeof err?.message === "string" && allowedDetails.has(err.message)
        ? err.message
        : "unknown";
    const exitCode = Number.isInteger(child?.exitCode)
      ? child.exitCode
      : undefined;
    await stop();
    send({
      error: "official_initialization_failed",
      stage: phase,
      detail,
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
    process.exitCode = 1;
    process.stdin.destroy();
  }
}
module.exports = {
  verifyWorkBuddyApplication,
  resolveBootstrapMaterial,
  loadBootstrapMaterial,
  prepareBootstrap,
  validReady,
  deliverBootstrap,
  readOnlyLoginProfile,
};
if (require.main === module)
  main().catch(() => {
    report(
      JSON.stringify({ error: "initialization_refused", stage: phase }) + "\n",
    );
    process.exitCode = 1;
  });
