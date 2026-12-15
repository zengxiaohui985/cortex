import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCodeBuddyHeaders,
  clearCodeBuddyCloudAuth,
  fetchCodeBuddyCloudCredits,
  getCodeBuddyOAuthStatus,
  loadCodeBuddyCloudAuth,
  mapCodeBuddyCheckinStatus,
  parseCodeBuddyUserResource,
  runCodeBuddyCloudCheckin,
  saveCodeBuddyCloudAuth,
  startCodeBuddyOAuth,
} from "../packages/backend-adapters/codebuddy-cloud.ts";
import {
  isStandaloneCodeBuddyCliPath,
  workBuddyCatalog,
} from "../packages/backend-adapters/workbuddy-client.ts";

describe("codebuddy-cloud", () => {
  it("encrypts auth at rest with AES-256-GCM without plaintext leakage", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cortex-cb-auth-test-"));
    try {
      const secretToken = "eyJhbGciOiJSUzI1NiJ9.super-secret-access-token";
      const refresh = "eyJhbGciOiJSUzI1NiJ9.super-secret-refresh-token";
      await saveCodeBuddyCloudAuth(
        {
          version: 1,
          accessToken: secretToken,
          refreshToken: refresh,
          expiresAt: Date.now() + 86400_000,
          userId: "user-123",
          nickname: "测试同学",
          updatedAt: new Date().toISOString(),
        },
        dir,
      );
      const rawDisk = await readFile(join(dir, "codebuddy-cloud-auth.enc"), "utf8");
      assert.ok(!rawDisk.includes(secretToken));
      assert.ok(!rawDisk.includes(refresh));
      assert.ok(!rawDisk.includes("user-123"));

      const loaded = await loadCodeBuddyCloudAuth(dir);
      assert.equal(loaded?.accessToken, secretToken);
      assert.equal(loaded?.refreshToken, refresh);
      assert.equal(loaded?.userId, "user-123");
      assert.equal(loaded?.nickname, "测试同学");

      const status = await getCodeBuddyOAuthStatus(dir);
      assert.equal(status.authorized, true);
      assert.equal(status.expired, false);
      assert.equal(status.nickname, "测试同学");

      await clearCodeBuddyCloudAuth(dir);
      assert.equal(await loadCodeBuddyCloudAuth(dir), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses get-user-resource accounts with exact decimal precision", () => {
    const now = 1797300000000;
    const sample = {
      code: 0,
      msg: "OK",
      data: {
        Response: {
          Data: {
            Accounts: [
              {
                Status: 3,
                CycleCapacitySizePrecise: "100",
                CycleCapacityRemainPrecise: "0",
                CycleCapacityUsedPrecise: "100",
                DeductionEndTime: 1798168599000,
              },
              {
                Status: 0,
                CycleCapacitySizePrecise: "100",
                CycleCapacityRemainPrecise: "40.86000009",
                CycleCapacityUsedPrecise: "59.13999991",
                DeductionEndTime: 1798939320000,
              },
              {
                Status: 0,
                CycleCapacitySizePrecise: "500",
                CycleCapacityRemainPrecise: "0",
                CycleCapacityUsedPrecise: "500",
                DeductionEndTime: 2046994529000,
              },
            ],
          },
        },
      },
    };
    const parsed = parseCodeBuddyUserResource(sample, now);
    assert.equal(parsed.usageLeft, 40.86);
    assert.equal(parsed.usageTotal, 700);
    assert.equal(parsed.usageUsed, 659.14);
    assert.equal(parsed.refreshAt, 1798939320000);
    assert.equal(parsed.expireAt, 2046994529000);
  });

  it("builds required Tencent copilot headers", () => {
    const h = buildCodeBuddyHeaders({
      accessToken: "tok",
      userId: "u1",
      enterpriseId: "e1",
      tenantId: "t1",
    });
    assert.equal(h.Authorization, "Bearer tok");
    assert.equal(h["X-Domain"], "copilot.tencent.com");
    assert.equal(h["X-Product"], "SaaS");
    assert.equal(h["X-Product-Code"], "codebuddy");
    assert.equal(h["X-User-Id"], "u1");
    assert.equal(h["X-Enterprise-Id"], "e1");
    assert.equal(h["X-Tenant-Id"], "t1");
    assert.match(h["User-Agent"], /^CodeBuddyIDE\//);
  });

  it("maps checkin business codes accurately (10001/1001 claimed, 1002/1003 unavailable)", () => {
    const acc = "a".repeat(64);
    const day = "2026-12-15";
    assert.equal(
      mapCodeBuddyCheckinStatus({ code: 10001, data: {} }, acc, day).status,
      "claimed",
    );
    assert.equal(
      mapCodeBuddyCheckinStatus({ code: 1001, data: {} }, acc, day).status,
      "claimed",
    );
    const noTask = mapCodeBuddyCheckinStatus({ code: 1002, data: {} }, acc, day);
    assert.equal(noTask.status, "unavailable");
    assert.equal(noTask.failureCode, "daily_not_offered");
    const ended = mapCodeBuddyCheckinStatus({ code: 1003, data: {} }, acc, day);
    assert.equal(ended.status, "unavailable");
    assert.equal(ended.failureCode, "daily_not_offered");

    const avail = mapCodeBuddyCheckinStatus(
      { code: 0, data: { active: true, today_checked_in: false, daily_credit: 100 } },
      acc,
      day,
    );
    assert.equal(avail.status, "available");
    assert.equal(avail.expectedPoints, 100);
  });

  it("handles cloud checkin claim and HTML 401 login_required", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cortex-cb-ci-test-"));
    try {
      await saveCodeBuddyCloudAuth(
        {
          version: 1,
          accessToken: "valid-token",
          expiresAt: Date.now() + 86400_000,
          userId: "u-999",
          updatedAt: new Date().toISOString(),
        },
        dir,
      );
      const mockFetch = (async (url: string) => {
        if (url.includes("checkin-activity-status")) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { active: true, today_checked_in: false, daily_credit: 100 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("daily-checkin")) {
          return new Response(
            JSON.stringify({ code: 0, data: { credit: 100 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("<html>401</html>", {
          status: 401,
          headers: { "content-type": "text/html" },
        });
      }) as typeof fetch;

      const claimed = await runCodeBuddyCloudCheckin(
        "claim",
        { salt: "s1", signal: new AbortController().signal },
        { dataDir: dir, fetchImpl: mockFetch },
      );
      assert.equal(claimed.status, "claimed");
      assert.equal(claimed.earnedPoints, 100);

      await assert.rejects(
        () =>
          fetchCodeBuddyCloudCredits({
            dataDir: dir,
            fetchImpl: mockFetch,
          }),
        /login_required/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("completes browser OAuth polling flow and stores encrypted credentials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cortex-cb-oauth-test-"));
    try {
      let polls = 0;
      const mockFetch = (async (url: string) => {
        if (url.includes("/v2/plugin/auth/state")) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                state: "st-1",
                authUrl: "https://copilot.tencent.com/login?platform=ide&state=st-1",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v2/plugin/auth/token")) {
          polls++;
          if (polls === 1) {
            return new Response(
              JSON.stringify({ code: 11217, msg: "login ing..." }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                accessToken: "tok-new",
                refreshToken: "ref-new",
                expiresIn: 2419200,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v2/plugin/login/account")) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { uid: "uid-42", nickname: "曾同学", uin: "12345" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      let notified = false;
      const started = await startCodeBuddyOAuth({
        dataDir: dir,
        fetchImpl: mockFetch,
        onAuthorized: () => {
          notified = true;
        },
      });
      assert.equal(started.state, "st-1");
      assert.match(started.authUrl, /loginSessionId=/);

      const deadline = Date.now() + 6000;
      while (!notified && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(notified, true);
      const st = await getCodeBuddyOAuthStatus(dir);
      assert.equal(st.authorized, true);
      assert.equal(st.nickname, "曾同学");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("recognizes standalone CodeBuddy CLI paths and builds catalog without desktop product.json", () => {
    assert.equal(isStandaloneCodeBuddyCliPath("/opt/homebrew/bin/codebuddy"), true);
    assert.equal(isStandaloneCodeBuddyCliPath("C:\\Users\\a\\AppData\\Roaming\\npm\\codebuddy.cmd"), true);
    assert.equal(isStandaloneCodeBuddyCliPath("/Applications/WorkBuddy.app"), false);
    assert.equal(isStandaloneCodeBuddyCliPath("C:\\Program Files\\WorkBuddy\\versions\\5.12.3\\WorkBuddy-app.exe"), false);

    const models = workBuddyCatalog(
      {
        models: {
          availableModels: [
            { modelId: "auto", name: "Auto", _meta: {} },
            {
              modelId: "glm-5.4",
              name: "GLM-5.4",
              _meta: {
                maxInputTokens: 1000000,
                supportsImages: true,
                supportsReasoning: true,
              },
            },
          ],
        },
      },
      null,
      "2.191.1",
      "acp",
    );
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "glm-5.4");
    assert.equal(models[0].limits?.limit?.context, 1000000);
    assert.equal(models[0].limits?.limit?.output, 65536);
  });

  it("isolates cn and intl cloud auth files and filters intl auto presets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cortex-cb-region-test-"));
    try {
      await saveCodeBuddyCloudAuth(
        {
          version: 1,
          accessToken: "cn-token",
          expiresAt: Date.now() + 86400_000,
          userId: "cn-u1",
          nickname: "国内账号",
          updatedAt: new Date().toISOString(),
        },
        dir,
        "cn",
      );
      await saveCodeBuddyCloudAuth(
        {
          version: 1,
          accessToken: "intl-token",
          expiresAt: Date.now() + 86400_000,
          userId: "intl-u2",
          nickname: "IntlUser",
          updatedAt: new Date().toISOString(),
        },
        dir,
        "intl",
      );
      assert.equal((await loadCodeBuddyCloudAuth(dir, "cn"))?.accessToken, "cn-token");
      assert.equal((await loadCodeBuddyCloudAuth(dir, "intl"))?.accessToken, "intl-token");
      assert.equal(buildCodeBuddyHeaders(undefined, "intl")["X-Domain"], "www.workbuddy.ai");

      const intlModels = workBuddyCatalog(
        {
          models: {
            availableModels: [
              { modelId: "default-model", name: "Auto", _meta: {} },
              { modelId: "primary-model", name: "Primary", _meta: {} },
              {
                modelId: "deepseek-v4.1-flash",
                name: "Deepseek-V4.1-Flash",
                _meta: { maxInputTokens: 1000000, supportsImages: true, supportsReasoning: true },
              },
            ],
          },
        },
        null,
        "2.191.1",
        "acp",
      );
      assert.deepEqual(
        intlModels.map((m: any) => m.id),
        ["deepseek-v4.1-flash"],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
