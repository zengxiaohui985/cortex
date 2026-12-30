import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CortexError,
  type Backend,
  type ChannelDescriptor,
  type ModelCatalogReader,
  type ModelDescriptor,
} from "@cortex/contracts";
import { RoutingPipeline } from "@cortex/orchestrator";
import {
  ConfigStore,
  ErrorLogger,
  RequestStore,
  openCortexDatabase,
  scrubSensitiveText,
  type ErrorLogRecord,
} from "@cortex/storage";
import { appendDebugTrace } from "../../packages/backends/src/shared/debug-trace.ts";

describe("structured error logging & failure trace retention", () => {
  it("scrubSensitiveText redacts Bearer, sk-, JWT, api_key=, and cookie=", () => {
    const raw =
      "Authorization: Bearer abc.def_123 key=sk-1234567890abcdef jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig api_key=secret123 cookie=sid=xyz";
    const scrubbed = scrubSensitiveText(raw);
    assert.ok(!scrubbed.includes("abc.def_123"));
    assert.ok(!scrubbed.includes("sk-1234567890abcdef"));
    assert.ok(!scrubbed.includes("eyJhbGciOiJIUzI1NiJ9"));
    assert.ok(!scrubbed.includes("secret123"));
    assert.ok(!scrubbed.includes("sid=xyz"));
    assert.match(scrubbed, /Bearer \[REDACTED\]/);
    assert.match(scrubbed, /sk-\[REDACTED\]/);
    assert.match(scrubbed, /\[REDACTED_JWT\]/);
    assert.match(scrubbed, /api_key=\[REDACTED\]/);
    assert.match(scrubbed, /cookie=\[REDACTED\]/);
  });

  it("ErrorLogger writes sanitized JSONL lines and rotates files at maxBytes", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cortex-errlog-"));
    try {
      const file = path.join(dir, "logs", "errors.jsonl");
      const logger = new ErrorLogger(file, {
        maxBytes: 1024,
        maxBackups: 2,
        echoStderr: false,
      });

      logger.log({
        source: "gateway",
        requestId: "req_1",
        method: "POST",
        path: "/v1/chat/completions",
        statusCode: 502,
        errorCode: "upstream_error",
        message: "Failed with Bearer tok_supersecret_value and " + "x".repeat(400),
      });
      logger.log({
        source: "pipeline",
        requestId: "req_2",
        statusCode: 502,
        errorCode: "upstream_error",
        message: "Second error " + "y".repeat(650),
      });

      assert.ok(existsSync(file), "current errors.jsonl should exist");
      assert.ok(existsSync(`${file}.1`), "rotated errors.jsonl.1 should exist");

      const rotatedLines = readFileSync(`${file}.1`, "utf8").trim().split("\n");
      const rec1 = JSON.parse(rotatedLines[0]);
      assert.equal(rec1.requestId, "req_1");
      assert.ok(!rec1.message.includes("tok_supersecret_value"));
      assert.match(rec1.message, /Bearer \[REDACTED\]/);

      const curLines = readFileSync(file, "utf8").trim().split("\n");
      const rec2 = JSON.parse(curLines[0]);
      assert.equal(rec2.requestId, "req_2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appendDebugTrace preserves failed traces in sibling errors.jsonl past latest.jsonl rollover", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cortex-trace-"));
    try {
      const latest = path.join(dir, "latest.jsonl");
      const errors = path.join(dir, "errors.jsonl");

      appendDebugTrace(latest, {
        channel: "workbuddy-intl",
        preset: "enhanced",
        wireProtocol: "acp",
        model: "deepseek-v4.1-flash",
        endpoint: "codebuddy-cli://acp",
        error: "WorkBuddy ACP 错误: Authentication required",
      });

      for (let i = 0; i < 25; i += 1) {
        appendDebugTrace(latest, {
          channel: "phanthy",
          preset: "enhanced",
          wireProtocol: "http",
          model: "glm-5.3-flash",
          endpoint: "http://127.0.0.1/chat",
          rawResponseFrames: [`ok-${i}`],
        });
      }

      const latestLines = readFileSync(latest, "utf8").trim().split("\n");
      assert.equal(latestLines.length, 20);
      assert.ok(!latestLines.some((l) => l.includes("Authentication required")));

      const errLines = readFileSync(errors, "utf8").trim().split("\n");
      assert.equal(errLines.length, 1);
      const errRec = JSON.parse(errLines[0]);
      assert.equal(errRec.channel, "workbuddy-intl");
      assert.match(errRec.error, /Authentication required/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("RoutingPipeline records backendId, modelActual, errorMessage, and attempts on pre-token failure", async () => {
    const db = openCortexDatabase(":memory:");
    const config = new ConfigStore(db);
    const requests = new RequestStore(db);
    const logged: ErrorLogRecord[] = [];

    config.upsertChannelSetting("mock-ch", {
      enabled: true,
      autoCheckin: false,
    });
    config.saveRoute({
      name: "test-route",
      strategy: "order",
      toolPolicy: "enhanced",
      enabled: true,
      targets: [{ channelId: "mock-ch", model: "mock-model", effort: "high" }],
    });

    const desc: ChannelDescriptor = {
      id: "mock-ch",
      catalogId: "mock-ch",
      name: "Mock",
      family: "ACP",
      singleton: true,
      supportedPresets: ["enhanced"],
      toolPolicies: ["envelope"],
      hostExec: false,
      nativeHttp: false,
      checkinMode: "none",
      filterSelfSkills: false,
      icon: "openai.svg",
    };

    const failingBackend: Backend = {
      descriptor: desc,
      async *execute() {
        throw new CortexError("upstream_error", "Upstream exploded with Bearer secret_abc_123", {
          httpStatus: 502,
          retryable: false,
        });
      },
    };

    const modelDesc: ModelDescriptor = {
      id: "mock-model",
      backendId: "mock-ch",
      context: { contextTokens: 128000, maxOutputTokens: 4096, source: "catalog" },
      toolsHttp: false,
      effort: {
        mode: "mapped",
        nativeWords: ["high"],
        cells: {
          low: { value: null, exact: false },
          medium: { value: null, exact: false },
          high: { value: "high", exact: true },
          max: { value: null, exact: false },
          off: { value: null, exact: false },
        },
      },
      source: "catalog",
    };

    const catalog: ModelCatalogReader = {
      async getModel() {
        return modelDesc;
      },
      async listModels() {
        return [modelDesc];
      },
    };

    const pipeline = new RoutingPipeline({
      registry: {
        list: () => [failingBackend],
        get: (id) => (id === "mock-ch" ? failingBackend : undefined),
        getAdmin: () => undefined,
      },
      catalog,
      config,
      requests,
      onError: (rec) => logged.push(rec),
    });

    await assert.rejects(
      pipeline.run(
        {
          protocol: "openai_chat",
          model: "test-route",
          messages: [{ role: "user", content: "hello" }],
          stream: true,
          thinkingDisabled: false,
        },
        new AbortController().signal,
      ),
      (err: unknown) => err instanceof CortexError && err.code === "upstream_error",
    );

    const rows = requests.list({ limit: 5 }).items;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].channel, "mock-ch");
    assert.equal(rows[0].model, "mock-model");
    assert.equal(rows[0].errorCode, "upstream_error");
    const dec = rows[0].decision as {
      errorMessage?: string;
      attempts?: Array<{ channelId: string; model: string; errorMessage: string }>;
    };
    assert.ok(dec.errorMessage);
    assert.ok(!dec.errorMessage.includes("secret_abc_123"));
    assert.match(dec.errorMessage, /Bearer \[REDACTED\]/);
    assert.equal(dec.attempts?.length, 1);
    assert.equal(dec.attempts?.[0].channelId, "mock-ch");
    assert.equal(dec.attempts?.[0].model, "mock-model");

    assert.equal(logged.length, 1);
    assert.equal(logged[0].source, "pipeline");
    assert.equal(logged[0].channelId, "mock-ch");
    db.close();
  });
});
