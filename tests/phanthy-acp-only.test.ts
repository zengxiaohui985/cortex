import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigStore, isValidAdapter } from "../packages/core/config.ts";

test("Phanthy desktop path remains configurable but HTTP routes cannot use it", async () => {
  const retired = { adapter: "phanthy-client", model: "old" };
  const active = { adapter: "codex-client", model: "current" };
  const clients = {
    "phanthy-client": { path: "/Applications/PhanthyWork.app" },
  };
  const store = new ConfigStore({ port: 18870, clients, aliases: {} });
  assert.deepEqual(store.value.clients, clients);
  assert.equal(isValidAdapter(retired.adapter), false);
  await assert.rejects(
    store.update({ bad: { ...retired, enabled: true } }, store.revision),
  );
  await assert.rejects(
    store.update(
      {
        bad: {
          ...active,
          enabled: true,
          fallbackEnabled: true,
          stages: [active, retired],
        },
      },
      store.revision,
    ),
  );
});
