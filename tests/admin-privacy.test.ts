import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(
  new URL("../apps/admin/index.html", import.meta.url),
  "utf8",
);
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];

function functionSource(name: string) {
  const start = script.indexOf(`      function ${name}(`);
  assert.ok(start >= 0, name);
  const rest = script.slice(start);
  const end = rest.slice(1).search(/\n      (?:async )?function /);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

class Element {
  tag: string;
  textContent: any = "";
  className = "";
  children: Element[] = [];
  constructor(tag: string) {
    this.tag = tag;
  }
  append(...children: Element[]) {
    this.children.push(...children);
  }
}

const context = vm.createContext({
  document: { createElement: (tag: string) => new Element(tag) },
  snapshot: null,
});

const functions = [
  "text",
  "badge",
  "privacyRuleOrder",
  "privacyRuleLabel",
  "privacyPresetLabel",
  "privacyPresetRules",
  "privacyEffectiveRules",
  "privacyNumber",
  "privacyShape",
  "privacyStatsRuleText",
  "privacyPreviewCountText",
  "privacyRequestCell",
  "privacyPolicyFromSnapshot",
  "privacyStatusBadge",
  "privacyRuntimeText",
];
for (const name of functions) vm.runInContext(functionSource(name), context);

function call(name: string, value?: any) {
  return context[name](value);
}
function callArgs(name: string, ...args: any[]) {
  return context[name](...args);
}
function plain(value: any) {
  return JSON.parse(JSON.stringify(value));
}
function content(node: Element): string {
  return String(node.textContent) + node.children.map(content).join(" ");
}

test("privacy menu, rules and local preview are wired to the new admin contract", () => {
  assert.match(html, /data-view="privacy"/);
  assert.match(html, /data-panel="privacy"/);
  assert.match(html, /id="privacyPreviewRun"/);
  assert.match(html, /id="privacySave"/);
  assert.match(html, /id="privacyEnabled"/);
  assert.match(html, /<th>隐私保护<\/th>/);
  for (const rule of [
    "api_key",
    "secret",
    "email",
    "phone",
    "id",
    "ip",
    "domain",
  ])
    assert.match(html, new RegExp(`data-rule="${rule}"`));
  assert.match(script, /api\("privacy"\)/);
  assert.match(script, /api\("privacy\/preview"/);
  assert.doesNotMatch(script, /api\("privacy-masking"/);
});

test("privacy copy states attachment blocking, unsaved state and runtime support", () => {
  assert.match(html, /附件、图片和不透明载荷/);
  assert.match(html, /会被直接阻断/);
  assert.match(html, /高危凭据在正文与工具参数中默认不会自动还原/);
  assert.match(html, /保存策略/);
  assert.match(script, /旧版 privacyMasking/);
  assert.match(html, /还原结果（高危凭据不还原）/);
  assert.match(script, /未保存的修改，点击「保存策略」后才会生效/);
  assert.match(script, /privacy\/preview/);
  assert.match(script, /method: "PUT"/);
  assert.match(script, /privacy: policy, revision/);
  assert.match(script, /config_conflict/);
});

test("privacy status badge reflects saved state while a draft is dirty", () => {
  assert.deepEqual(
    plain(callArgs("privacyStatusBadge", { enabled: false, preset: "basic" }, true)),
    { text: "未开启 · 有未保存修改", kind: "" },
  );
  assert.deepEqual(
    plain(callArgs("privacyStatusBadge", { enabled: true, preset: "standard" }, false)),
    { text: "已开启 · 标准", kind: "good" },
  );
  assert.deepEqual(
    plain(callArgs("privacyStatusBadge", { enabled: true, preset: "custom" }, true)),
    { text: "已开启 · 自定义 · 有未保存修改", kind: "good" },
  );
});

test("privacy runtime hint explains unsupported engines, legacy config and attachments", () => {
  assert.match(
    call("privacyRuntimeText", {
      engine: { supported: false, message: "缺少 AES-256-SIV" },
    }),
    /不支持 AES-256-SIV.*缺少 AES-256-SIV/,
  );
  assert.match(
    call("privacyRuntimeText", { engine: { supported: true } }),
    /已支持 AES-256-SIV/,
  );
  assert.match(
    call("privacyRuntimeText", { legacy: true, privacy: { enabled: true } }),
    /旧版 privacyMasking.*附件、图片与不透明载荷会被阻断/,
  );
});

test("privacy request shape reads numeric metrics without exposing text", () => {
  const info = call(
    "privacyShape",
    JSON.stringify({
      privacy_enabled: 1,
      privacy_blocked: 0,
      privacy_ms: 12,
      privacy_hits: 5,
      privacy_api_key: 2,
      privacy_email: 3,
      irrelevant: "secret-value",
    }),
  );
  assert.equal(info.present, true);
  assert.equal(info.enabled, true);
  assert.equal(info.blocked, false);
  assert.equal(info.hits, 5);
  assert.equal(info.ms, 12);
  assert.deepEqual(plain(info.ruleCounts), { api_key: 2, email: 3 });
  assert.doesNotMatch(JSON.stringify(info), /secret-value/);

  const disabled = call(
    "privacyShape",
    JSON.stringify({ privacy_enabled: 0, privacy_hits: 0 }),
  );
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.present, true);

  const invalid = call("privacyShape", "not-json");
  assert.equal(invalid.present, false);
  assert.equal(invalid.hits, 0);
  assert.deepEqual(plain(invalid.ruleCounts), {});
});

test("privacy presets and effective rules match the documented policy", () => {
  assert.deepEqual(plain(call("privacyPresetRules", "basic")), [
    "api_key",
    "secret",
  ]);
  assert.deepEqual(plain(call("privacyPresetRules", "standard")), [
    "api_key",
    "secret",
    "email",
    "phone",
    "id",
  ]);
  assert.deepEqual(plain(call("privacyPresetRules", "custom")), []);
  assert.deepEqual(
    plain(callArgs("privacyEffectiveRules", "standard", ["ip"])),
    ["api_key", "secret", "email", "phone", "id"],
  );
  assert.deepEqual(
    plain(
      callArgs("privacyEffectiveRules", "custom", ["domain", "bad", "email"]),
    ),
    ["email", "domain"],
  );
  assert.equal(call("privacyPresetLabel", "standard"), "标准");
  assert.equal(call("privacyRuleLabel", "api_key"), "API Key");
  assert.equal(call("privacyRuleLabel", "secret"), "私钥 / 密码");
});

test("privacy stats and preview counts render rule labels in fixed order", () => {
  assert.equal(
    call("privacyStatsRuleText", { email: 3, api_key: 2, unknown: 9 }),
    "API Key 2 · 邮箱 3",
  );
  assert.equal(call("privacyStatsRuleText", {}), "暂无命中");
  assert.equal(call("privacyPreviewCountText", null), "未命中敏感信息");
  assert.equal(
    call("privacyPreviewCountText", { domain: 1, phone: 4 }),
    "手机号 4 · 域名 1",
  );
  assert.equal(call("privacyNumber", 1200), "1,200");
  assert.equal(call("privacyNumber", "bad"), "0");
});

test("privacy request cell summarizes masking, blocking and per-rule hits", () => {
  const masked = call("privacyRequestCell", {
    request_shape: JSON.stringify({
      privacy_enabled: 1,
      privacy_blocked: 0,
      privacy_hits: 3,
      privacy_ms: 12,
      privacy_email: 2,
      privacy_api_key: 1,
    }),
  });
  const maskedText = content(masked);
  assert.match(maskedText, /已脱敏/);
  assert.match(maskedText, /3 次命中/);
  assert.match(maskedText, /12 ms/);
  assert.match(maskedText, /邮箱：2 次/);
  assert.match(maskedText, /API Key：1 次/);

  const blocked = call("privacyRequestCell", {
    request_shape: JSON.stringify({
      privacy_enabled: 1,
      privacy_blocked: 1,
      privacy_hits: 1,
    }),
  });
  assert.match(content(blocked), /已阻断/);

  const disabled = call("privacyRequestCell", {
    request_shape: JSON.stringify({ privacy_enabled: 0 }),
  });
  assert.match(content(disabled), /未启用/);

  const missing = call("privacyRequestCell", {});
  assert.equal(content(missing), "—");
});

test("legacy privacyMasking migrates to the custom policy view", () => {
  context.snapshot = { config: { privacyMasking: true } };
  assert.deepEqual(plain(call("privacyPolicyFromSnapshot")), {
    enabled: true,
    preset: "custom",
    rules: ["api_key", "secret", "email", "phone"],
  });
  context.snapshot = {
    config: {
      privacy: { enabled: true, preset: "standard", rules: [] },
    },
  };
  assert.deepEqual(plain(call("privacyPolicyFromSnapshot")), {
    enabled: true,
    preset: "standard",
    rules: ["api_key", "secret", "email", "phone", "id"],
  });
  context.snapshot = { config: {} };
  assert.deepEqual(plain(call("privacyPolicyFromSnapshot")), {
    enabled: false,
    preset: "basic",
    rules: ["api_key", "secret"],
  });
});
