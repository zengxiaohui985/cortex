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
  "privacyCategoryOrder",
  "privacyCategoryLabel",
  "privacyCategoryRules",
  "privacyExpandUiRules",
  "privacyCleanTermList",
  "privacyRuleDetail",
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
    "password",
    "access_token",
    "cookie",
    "private_key",
    "certificate",
    "db_connection",
    "phone",
    "email",
    "id",
    "passport",
    "bank_card",
    "name",
    "address",
    "ip",
    "domain",
    "mac_address",
  ])
    assert.match(html, new RegExp(`data-rule="${rule}"`));
  for (const category of ["credentials", "personal", "network", "custom"]) {
    assert.match(html, new RegExp(`data-tab="${category}"`));
    assert.match(html, new RegExp(`data-category="${category}"`));
  }
  assert.match(html, /id="privacyKeywordInput"/);
  assert.match(html, /id="privacyWhitelistInput"/);
  assert.doesNotMatch(html, /id="privacyPresets"/);
  assert.doesNotMatch(html, /id="privacyRuleDetail"/);
  assert.match(html, /class="privacy-tooltip"/);
  assert.match(html, /id="privacyPreviewClose"/);
  const customSection = html.match(
    /<section[^>]*data-category="custom"[\s\S]*?<\/section>/,
  );
  assert.ok(customSection, "custom category section exists");
  assert.doesNotMatch(customSection[0], /type="checkbox"/);
  assert.match(html, /居民身份证号/);
  assert.match(script, /api\("privacy"\)/);
  assert.match(script, /api\("privacy\/preview"/);
  assert.doesNotMatch(script, /api\("privacy-masking"/);
});

test("privacy copy states attachment blocking, unsaved state and runtime support", () => {
  assert.match(html, /附件、图片和不透明载荷/);
  assert.match(html, /发出去加密，收回来自动还原/);
  assert.match(html, /保存/);
  assert.match(script, /旧版 privacyMasking/);
  assert.match(html, /还原结果/);
  assert.match(script, /规则有未保存的修改，点击「保存规则」后生效/);
  assert.match(script, /function togglePrivacyEnabled/);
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
    plain(
      callArgs(
        "privacyStatusBadge",
        { enabled: true, preset: "standard", rules: [] },
        false,
      ),
    ),
    { text: "已开启 · 已选 5 项规则", kind: "good" },
  );
  assert.deepEqual(
    plain(
      callArgs(
        "privacyStatusBadge",
        { enabled: true, preset: "custom", rules: ["api_key", "phone", "name"] },
        true,
      ),
    ),
    { text: "已开启 · 已选 3 项规则 · 有未保存修改", kind: "good" },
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
  assert.equal(call("privacyRuleLabel", "api_key"), "API 密钥");
  assert.equal(call("privacyRuleLabel", "password"), "登录密码");
  assert.equal(call("privacyRuleLabel", "access_token"), "访问令牌");
  assert.equal(call("privacyRuleLabel", "cookie"), "Cookie 与会话凭据");
  assert.equal(call("privacyRuleLabel", "private_key"), "PEM 私钥");
  assert.equal(call("privacyRuleLabel", "certificate"), "证书");
  assert.equal(call("privacyRuleLabel", "db_connection"), "完整数据库连接信息");
  assert.equal(call("privacyRuleLabel", "mac_address"), "MAC 地址");
  assert.equal(call("privacyRuleLabel", "custom_keyword"), "敏感关键词");
  assert.equal(call("privacyRuleLabel", "id"), "居民身份证号");
  assert.equal(call("privacyRuleLabel", "passport"), "护照及其他证件");
  assert.equal(call("privacyRuleLabel", "bank_card"), "银行卡号");
  assert.equal(call("privacyRuleLabel", "name"), "姓名");
  assert.equal(call("privacyRuleLabel", "address"), "地址");
  assert.deepEqual(plain(call("privacyExpandUiRules", ["api_key", "secret"])), [
    "api_key",
    "password",
    "access_token",
    "cookie",
    "private_key",
  ]);
  assert.deepEqual(plain(call("privacyCategoryRules", "credentials")), [
    "api_key",
    "password",
    "access_token",
    "cookie",
    "private_key",
    "certificate",
    "db_connection",
  ]);
  assert.deepEqual(plain(call("privacyCategoryRules", "personal")), [
    "phone",
    "email",
    "id",
    "passport",
    "bank_card",
    "name",
    "address",
  ]);
  assert.deepEqual(plain(call("privacyCategoryRules", "network")), [
    "ip",
    "domain",
    "mac_address",
  ]);
  assert.match(call("privacyRuleDetail", "id").scope, /中国大陆 18 位/);
});

test("privacy stats and preview counts render rule labels in fixed order", () => {
  assert.equal(
    call("privacyStatsRuleText", { email: 3, api_key: 2, unknown: 9 }),
    "API 密钥 2 · 电子邮箱 3",
  );
  assert.equal(call("privacyStatsRuleText", {}), "暂无命中");
  assert.equal(call("privacyPreviewCountText", null), "未命中敏感信息");
  assert.equal(
    call("privacyPreviewCountText", { domain: 1, phone: 4, name: 2 }),
    "手机号码 4 · 姓名 2 · 域名 1",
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
  assert.match(maskedText, /电子邮箱：2 次/);
  assert.match(maskedText, /API 密钥：1 次/);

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
    customKeywords: [],
    whitelist: [],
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
    customKeywords: [],
    whitelist: [],
  });
  context.snapshot = { config: {} };
  assert.deepEqual(plain(call("privacyPolicyFromSnapshot")), {
    enabled: false,
    preset: "basic",
    rules: ["api_key", "secret"],
    customKeywords: [],
    whitelist: [],
  });
});
