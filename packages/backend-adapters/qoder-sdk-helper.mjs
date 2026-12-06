import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
process.stderr.write = () => true;
const send = (value) => write(JSON.stringify(value) + "\n");
let starting,
  daemon,
  query,
  closing = false,
  initialized = false,
  wake;
const inputs = [];
const input = async function* () {
  while (!closing) {
    if (!inputs.length)
      await new Promise((resolve) => {
        wake = resolve;
      });
    while (!closing && inputs.length) yield inputs.shift();
  }
};
const safeError = (error) => ({
  code: /auth|login|sign.?in|credential/i.test(
    String(error?.code ?? "") + " " + String(error?.message ?? ""),
  )
    ? "qoder_login_required"
    : "qoder_unavailable",
});
const stop = async () => {
  if (closing) return;
  closing = true;
  wake?.();
  try {
    await query?.close();
  } finally {
    const owned = daemon ?? (await starting?.catch(() => undefined));
    await owned?.stop();
  }
};
const limit = Number(process.env.GATEWAY_UPSTREAM_LIMIT_MIB || 64) * 1048576;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
async function handle(request) {
  const { id, method, params = {} } = request;
  if (!Number.isSafeInteger(id)) throw Error("invalid request");
  if (method === "initialize") {
    if (initialized) throw Error("duplicate initialization");
    initialized = true;
    const sdk = await import(pathToFileURL(process.argv[2]).href);
    starting = sdk.startDaemon({
      auth: sdk.qodercliAuth(),
      launchMode: "worker",
      pathToQoderWorkerRuntime: process.argv[3],
      env: { ...process.env, QODER_EXPOSE_TOKEN_USAGE: "1" },
      initializeTimeoutMs: 15000,
      stderr: () => {},
    });
    daemon = await starting;
    if (closing) {
      await daemon.stop();
      throw Error("stopping");
    }
    query = sdk.query({
      prompt: input(),
      options: {
        daemon,
        cwd: params.cwd,
        ...(params.model ? { model: params.model } : {}),
        sessionId: params.sessionId,
        tools: [],
        disallowedTools: ["*", "mcp_call", "mcp_get", "mcp_list"],
        systemPrompt:
          "Continue the supplied conversation as a model. Local tools are disabled. Never call any native tools (including mcp_call, mcp_get, mcp_list). Functions described in the conversation belong to the external client; output their requested text protocol without executing them.",
        skills: [],
        plugins: [],
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: [],
        includePartialMessages: true,
        permissionMode: "default",
        canUseTool: async () => ({
          behavior: "deny",
          message: "Tools belong to the external Cortex client.",
        }),
        controlRequestTimeoutMs: 10000,
        sessionOpenTimeoutMs: 15000,
        stderr: () => {},
      },
    });
    const result = await query.initializationResult();
    send({ id, result });
    void (async () => {
      try {
        for await (const message of query) send({ event: message });
        if (!closing) send({ failure: { code: "qoder_unavailable" } });
      } catch (e) {
        if (!closing) send({ failure: safeError(e) });
      }
    })();
    return;
  }
  if (method === "shutdown") {
    await stop();
    send({ id, result: true });
    process.exit(0);
    return;
  }
  if (!query || closing) throw Error("not initialized");
  if (method === "prompt") {
    if (!Array.isArray(params.content)) throw Error("invalid content");
    inputs.push({
      type: "user",
      message: { role: "user", content: params.content },
      parent_tool_use_id: null,
    });
    wake?.();
    wake = undefined;
    send({ id, result: true });
    return;
  }
  if (method === "usage") {
    send({ id, result: await query.getUsageInfo() });
    return;
  }
  throw Error("unsupported method");
}
lines.on("line", (line) => {
  if (Buffer.byteLength(line) > limit) {
    void stop().finally(() => process.exit(1));
    return;
  }
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    void stop().finally(() => process.exit(1));
    return;
  }
  void handle(request).catch((e) =>
    send({ id: request.id, error: safeError(e) }),
  );
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    void stop().finally(() => process.exit(0));
  });
lines.on("close", () => {
  void stop().finally(() => process.exit(0));
});
