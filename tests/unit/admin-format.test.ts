import assert from "node:assert/strict";
import { describe, it } from "node:test";
// @ts-expect-error -- plain ESM admin helper has no .d.ts declarations
import { buildPageItems, formatRequestTime, formatTokenCount, formatTokens, renderPagerHtml } from "../../apps/admin/js/format.js";

describe("admin token formatters", () => {
  it("formats token usage counts with Chinese 万 and 亿 units", () => {
    assert.equal(formatTokenCount(0), "0");
    assert.equal(formatTokenCount(-10), "0");
    assert.equal(formatTokenCount(Number.NaN), "0");
    assert.equal(formatTokenCount(null), "0");
    assert.equal(formatTokenCount(undefined), "0");

    assert.equal(formatTokenCount(999), "999");
    assert.equal(formatTokenCount(3125), "3,125");
    assert.equal(formatTokenCount(9999), "9,999");

    assert.equal(formatTokenCount(10_000), "1万");
    assert.equal(formatTokenCount(12_345), "1.23万");
    assert.equal(formatTokenCount(398_100), "39.8万");
    assert.equal(formatTokenCount(400_000), "40万");
    assert.equal(formatTokenCount(12_340_000), "1234万");

    assert.equal(formatTokenCount(99_960_000), "1亿");
    assert.equal(formatTokenCount(125_000_000), "1.25亿");
    assert.equal(formatTokenCount(1_560_000_000), "15.6亿");
    assert.equal(formatTokenCount(12_340_000_000), "123亿");
  });

  it("keeps formatTokens using K/M for context window specs", () => {
    assert.equal(formatTokens(0), "未知");
    assert.equal(formatTokens(128_000), "128K");
    assert.equal(formatTokens(256_000), "256K");
    assert.equal(formatTokens(1_000_000), "1M");
  });

  it("folds page buttons with ellipsis when totalPages exceeds 7", () => {
    assert.deepEqual(buildPageItems(1, 1), [1]);
    assert.deepEqual(buildPageItems(3, 7), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(buildPageItems(1, 20), [1, 2, 3, 4, 5, "...", 20]);
    assert.deepEqual(buildPageItems(4, 20), [1, 2, 3, 4, 5, "...", 20]);
    assert.deepEqual(buildPageItems(5, 20), [1, "...", 4, 5, 6, "...", 20]);
    assert.deepEqual(buildPageItems(17, 20), [1, "...", 16, 17, 18, 19, 20]);
    assert.deepEqual(buildPageItems(20, 20), [1, "...", 16, 17, 18, 19, 20]);

    const html = renderPagerHtml(
      { items: [], total: 200, page: 10, size: 10, totalPages: 20, from: 91, to: 100 },
      "requests",
    );
    assert.ok(html.includes("共 200 条 · 显示 91–100"));
    assert.ok(html.includes('class="pager-ellipsis"'));
    assert.equal((html.match(/data-pg-key="requests"/g) ?? []).length, 7); // prev + 5 page buttons + next
  });

  it("formats request timestamps with MM-DD and includes YYYY when crossing years", () => {
    const now = new Date(2027, 0, 2, 10, 0, 0).getTime();
    const sameYear = new Date(2027, 0, 1, 18, 13, 29).getTime();
    const prevYear = new Date(2026, 11, 31, 23, 5, 9).getTime();
    assert.equal(formatRequestTime(sameYear, now), "01-01 18:13:29");
    assert.equal(formatRequestTime(prevYear, now), "2026-12-31 23:05:09");
    assert.equal(formatRequestTime(null, now), "—");
  });
});
