import { createPhanthyBackend } from "../packages/backend-adapters/phanthy.ts";
import { pclPaths } from "../packages/core/phanthy-codeo.ts";

const { pclPath, openCodePath, codexPath } = pclPaths();
const engine = createPhanthyBackend(
  process.argv.includes("--opencode") ? "opencode" : "codex",
);
const cli = engine.engine === "codex" ? codexPath : openCodePath;
const model = process.argv[2] || "Phai-A1";
const checkOnly = model === "--catalog";
const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
let stage = "discovery";
try {
  console.log(
    JSON.stringify({
      platform: process.platform,
      node: process.version,
      pcl: !!pclPath,
      engine: engine.engine,
      cli: !!cli,
    }),
  );
  if (!pclPath || !cli) throw Error("missing_cli");
  stage = "catalog";
  const models = await engine.client.models(true);
  const ids = models.map((m) => m.id);
  console.log(JSON.stringify({ stage, count: ids.length, models: ids }));
  if (!checkOnly) {
    controller.signal.throwIfAborted();
    stage = "selection";
    const id = "phanthy/" + model;
    if (!ids.includes(id)) throw Error("model_unavailable");
    const started = Date.now();
    let chunks = 0;
    let first = 0;
    const response = await engine.adapter.complete(
      id,
      [{ role: "user", content: "Reply with exactly OK. Do not use tools." }],
      AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]),
      {
        onStage(name) {
          if (name === "model_ready_ms") stage = "prompt";
        },
        onDelta(text) {
          if (text) {
            chunks++;
            first ||= Date.now();
          }
        },
      },
    );
    stage = "reply";
    const ok = response.content.trim() === "OK" && chunks > 0;
    console.log(
      JSON.stringify({
        stage,
        model,
        ok,
        chunks,
        firstMs: first ? first - started : null,
        totalMs: Date.now() - started,
        usage: response.usage,
      }),
    );
    if (!ok) process.exitCode = 1;
  }
} catch (e) {
  const code = ["missing_cli", "model_unavailable"].includes(e.message)
    ? e.message
    : e.code || e.name;
  console.error(JSON.stringify({ stage, code, reason: e.reason }));
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", cancel);
  await engine.adapter.dispose();
}
