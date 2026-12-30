import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultPrivacySettings } from "@cortex/contracts";
import { PrivacySession } from "@cortex/privacy";

describe("reversible 6-rule privacy engine", () => {
  it("encrypts all 6 categories outbound and restores seamlessly including tool args", () => {
    const ps = new PrivacySession(defaultPrivacySettings());
    const sample = [
      "apiKey: sk-proj-1234567890abcdef12345",
      "password: ${ENV_REDIS_PSWD_LY:Asdf3.14}",
      "mysql_user_pwd: ${ENV_MYSQL_LY_PSWD}",
      "url: jdbc:mysql://192.168.1.10:3306/prod?user=root&password=SuperSecret99",
      "phone: 13812345678",
      "email: alice@example.com",
      "id: 110101199003072359",
      "card: 6222021234567890128",
    ].join("\n");

    const enc = ps.encryptText(sample);
    assert.ok(!enc.includes("sk-proj-1234567890abcdef12345"));
    assert.ok(!enc.includes("Asdf3.14"), "default password inside ${VAR:default} must be encrypted");
    assert.ok(enc.includes("${ENV_MYSQL_LY_PSWD}"), "pure ${VAR} placeholder must NOT be encrypted");
    assert.ok(!enc.includes("13812345678"));
    assert.ok(!enc.includes("alice@example.com"));
    assert.ok(!enc.includes("110101199003072359"));
    assert.ok(!enc.includes("6222021234567890128"));

    // Restore full text
    assert.equal(ps.restoreText(enc), sample);

    // Restore split SSE chunks
    const restorer = ps.createStreamRestorer();
    let streamed = "";
    for (let i = 0; i < enc.length; i += 5) {
      streamed += restorer.push(enc.slice(i, i + 5));
    }
    streamed += restorer.flush();
    assert.equal(streamed, sample);

    // Restore tool call arguments
    const restoredCall = ps.restoreToolCall({
      id: "c1",
      name: "write_file",
      arguments: JSON.stringify({ content: enc }),
    });
    assert.equal(JSON.parse(restoredCall.arguments).content, sample);

    // Hit summary must contain zero plaintext
    const hits = ps.getHitSummary();
    assert.ok(hits.length >= 4);
    const hitsJson = JSON.stringify(hits);
    assert.ok(!hitsJson.includes("Asdf3.14") && !hitsJson.includes("13812345678") && !hitsJson.includes("alice@example.com"));
  });
});
