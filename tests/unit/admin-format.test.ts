import assert from "node:assert/strict";
import { describe, it } from "node:test";
// @ts-expect-error -- plain ESM admin helper has no .d.ts declarations
import { formatTokenCount, formatTokens } from "../../apps/admin/js/format.js";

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
});
