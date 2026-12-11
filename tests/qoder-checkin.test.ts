import test from "node:test";
import assert from "node:assert/strict";
import {
  selectQoderDailyCampaign,
  queryQoderCheckin,
} from "../packages/backend-adapters/qoder-checkin.mjs";
import { CheckinService } from "../packages/core/checkin.ts";
import { DatabaseSync } from "node:sqlite";
const now = Date.parse("2026-12-11T10:30:00+08:00");
const campaign = (extra: any = {}) => ({
  campaignId: "daily-id",
  campaignKey: "server-selected",
  actionType: "CLAIM_BENEFIT",
  claimStatus: "CLAIMABLE",
  startAt: Date.parse("2026-12-11T10:00:00+08:00") / 1000,
  endAt: Date.parse("2026-12-12T09:59:00+08:00") / 1000,
  benefit: { kind: "CREDITS", amount: 100 },
  placements: [
    {
      type: "POPUP",
      content: {
        en: {
          title: "Claim 100 Credits Daily",
          detailUrl: "https://docs.qoder.com/events/100credits",
        },
      },
    },
  ],
  ...extra,
});
const input = { action: "status", salt: "a".repeat(64) };
test("only exact official daily credit campaign is selected; other rewards, duplicates and expired windows fail closed", () => {
  const c = campaign();
  assert.equal(
    selectQoderDailyCampaign(
      {
        campaigns: [
          campaign({ benefit: { kind: "CREDITS", amount: 1000 } }),
          c,
        ],
      },
      now,
    ),
    c,
  );
  assert.equal(
    selectQoderDailyCampaign(
      { campaigns: [campaign({ actionType: "VIEW_DETAILS" })] },
      now,
    ),
    null,
  );
  assert.equal(
    selectQoderDailyCampaign({ campaigns: [c] }, now + 86400000),
    null,
  );
  assert.throws(() => selectQoderDailyCampaign({ campaigns: [c, c] }, now));
  assert.throws(() =>
    selectQoderDailyCampaign(
      {
        campaigns: [
          campaign({
            placements: [
              {
                content: {
                  en: {
                    title: "Daily lottery",
                    detailUrl: "https://example.invalid",
                  },
                },
              },
            ],
          }),
        ],
      },
      now,
    ),
  );
});
function fixture() {
  let claimed = false,
    posts = 0,
    reads = 0;
  const requests: any[] = [];
  let authReads = 0;
  return {
    get posts() {
      return posts;
    },
    get reads() {
      return reads;
    },
    requests,
    io: {
      now: () => now,
      auth: async () => ({
        userId: ++authReads < 10 ? "PRIVATE_USER" : "other",
        token: "PRIVATE_TOKEN",
      }),
      request: async (path: string, method: string): Promise<any> => {
        requests.push({ path, method });
        if (method === "POST") {
          posts++;
          claimed = true;
          return { benefit: { kind: "CREDITS", amount: 100 } };
        }
        reads++;
        return {
          campaigns: [
            campaign({ claimStatus: claimed ? "CLAIMED" : "CLAIMABLE" }),
          ],
        };
      },
    },
  };
}
test("query never claims; verified daily claim checks official post-state and repeated calls do not post again", async () => {
  const f = fixture();
  const before = await queryQoderCheckin(input, f.io);
  assert.equal(before.status, "available");
  assert.equal(f.posts, 0);
  const result = await queryQoderCheckin(
    { ...input, action: "claim", expectedAccount: before.account },
    f.io,
  );
  assert.equal(result.earnedPoints, 100);
  assert.equal(result.status, "claimed");
  await queryQoderCheckin({ ...input, action: "claim" }, f.io);
  assert.equal(f.posts, 1);
  assert.deepEqual(
    f.requests.filter((r) => r.method === "POST"),
    [{ path: "/sash/api/v1/me/campaigns/daily-id/claim", method: "POST" }],
  );
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});
test("account change, expired window and unknown amount never produce fabricated points", async () => {
  const f = fixture();
  let n = 0;
  f.io.auth = async () => ({
    userId: ++n === 1 ? "first" : "second",
    token: "x",
  });
  await assert.rejects(
    queryQoderCheckin({ ...input, action: "claim" }, f.io),
    /account_changed/,
  );
  assert.equal(f.posts, 0);
  const g = fixture(),
    original = g.io.request;
  g.io.request = async (p, m) => {
    const r = await original(p, m);
    return m === "POST" ? { success: true } : r;
  };
  const result = await queryQoderCheckin({ ...input, action: "claim" }, g.io);
  assert.equal(result.status, "claimed");
  assert.equal(result.earnedPoints, null);
});
test("existing schedule and salt survive Qoder platform migration; absent daily campaign is unavailable, never zero credits", async () => {
  const db = new DatabaseSync(":memory:");
  const service = new CheckinService(db, {}, () => now);
  try {
    const row = JSON.parse(
      (db.prepare("SELECT value FROM checkin_settings WHERE id=1").get() as any)
        .value,
    );
    delete row.enabled["qoder-client"];
    row.enabled["trae-client"] = true;
    row.time = "10:00";
    db.prepare("UPDATE checkin_settings SET value=? WHERE id=1").run(
      JSON.stringify(row),
    );
    const migrated = service.settings();
    assert.equal(migrated.enabled["trae-client"], true);
    assert.equal(migrated.enabled["qoder-client"], false);
    assert.equal(migrated.time, "10:00");
    assert.equal(
      JSON.parse(
        (
          db
            .prepare("SELECT value FROM checkin_settings WHERE id=1")
            .get() as any
        ).value,
      ).salt,
      row.salt,
    );
    const f = fixture();
    f.io.request = async () => ({ campaigns: [] }) as any;
    const result = await queryQoderCheckin(input, f.io);
    assert.equal(result.status, "unavailable");
    assert.equal(result.expectedPoints, null);
  } finally {
    service.stop();
    db.close();
  }
});
