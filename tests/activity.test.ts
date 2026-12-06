import test from "node:test";
import assert from "node:assert/strict";
const { isGatewayWaiting } = await import(
  new URL(
    "../integrations/opencode-v1/local-gateway-activity.mjs",
    import.meta.url,
  ).href
);
test("activity marker only appears while a local gateway request has no displayed output", () => {
  const assistant = {
    id: "a",
    role: "assistant",
    providerID: "local-gateway",
    time: { created: 1 },
  };
  assert.equal(isGatewayWaiting({ type: "busy" }, [assistant], []), true);
  assert.equal(isGatewayWaiting({ type: "retry" }, [assistant], []), true);
  assert.equal(
    isGatewayWaiting(
      { type: "busy" },
      [{ role: "user", model: { providerID: "local-gateway" } }],
      [],
    ),
    true,
  );
  for (const status of [undefined, { type: "idle" }])
    assert.equal(isGatewayWaiting(status, [assistant], []), false);
  for (const a of [
    { ...assistant, providerID: "other" },
    { ...assistant, error: { name: "Aborted" } },
    { ...assistant, time: { created: 1, completed: 2 } },
  ])
    assert.equal(isGatewayWaiting({ type: "busy" }, [a], []), false);
  for (const part of [
    { type: "reasoning", text: "Real summary" },
    { type: "text", text: "Answer" },
    { type: "tool" },
  ])
    assert.equal(
      isGatewayWaiting({ type: "busy" }, [assistant], [part]),
      false,
    );
  assert.equal(
    isGatewayWaiting(
      { type: "busy" },
      [assistant],
      [{ type: "step-start" }, { type: "reasoning", text: "" }],
    ),
    true,
  );
  assert.equal(isGatewayWaiting({ type: "busy" }, [], []), false);
});
