import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import {
  mergeAdjacentTextParts,
  restorePrivacyToolArguments,
  setPrivacyEngineForTests,
} from "../packages/core/privacy-pipeline.ts";
import { findSensitive } from "../packages/privacy/detect.ts";

// Exercise the real engine; each test file runs in its own process.
setPrivacyEngineForTests(undefined);

const KEY = "privacy-regression-fixture-key-0123456789";
const SPLIT_BODY = "fixture0123456789abcdef";

type Rule =
  | "api_key"
  | "secret"
  | "email"
  | "phone"
  | "id"
  | "passport"
  | "bank_card"
  | "name"
  | "address"
  | "ip"
  | "domain";

function hits(text: string, rule: Rule): string[] {
  return findSensitive(text, [rule]).map((match) => match.text);
}

function splitKeyParts() {
  return [
    { type: "text", text: "key sk-fixtur" },
    { type: "text", text: "e0123456789abcdef" },
  ];
}

let storeSeq = 0;

function standard(): any {
  return {
    enabled: true,
    preset: "standard",
    keyStoreId: `regression-${++storeSeq}`,
  };
}

async function withGateway(
  privacy: any,
  adapter: any,
  work: (ctx: {
    post: (path: string, body: any) => Promise<Response>;
  }) => Promise<void>,
) {
  const store = new RequestStore(":memory:");
  const server = createGateway(
    {
      port: 18873,
      experimentalToolProtocol: true,
      parameterPolicy: "compatible",
      privacy,
      aliases: {
        demo: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture-model",
          capabilities: { tools: true, reasoning: true },
        },
      },
    },
    KEY,
    { store, adapters: { "codex-client": adapter } },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, body: any) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  try {
    await work({ post });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
}

test("detects segmented phones, unicode email, IPv6, corp domains and rejects versions", () => {
  assert.deepEqual(hits("call 138-0000-1234 now", "phone"), ["138-0000-1234"]);
  assert.deepEqual(hits("call 138 0000 1234 now", "phone"), ["138 0000 1234"]);
  assert.deepEqual(hits("mail 用户@例子.中国 now", "email"), [
    "用户@例子.中国",
  ]);
  assert.deepEqual(hits("addr 2001:db8::1 now", "ip"), ["2001:db8::1"]);
  assert.deepEqual(hits("host api.svc.corp now", "domain"), ["api.svc.corp"]);
  assert.deepEqual(hits("release v1.2.3.4 build", "ip"), []);
});

test("detects env-prefixed and Chinese credential keys with full-width colons", () => {
  for (const text of [
    "DATABASE_PASSWORD=fixturetest",
    "MYSQL_ROOT_PASSWORD=fixturetest",
    "API_KEY：abcdef12",
    "数据库密码：demoFixture",
    "口令: abc12345",
    "私钥：privkey1234",
  ])
    assert.equal(hits(text, "secret").length, 1, text);
});

test("merges adjacent text only when a sensitive value straddles the boundary", () => {
  const merged = mergeAdjacentTextParts(splitKeyParts(), ["api_key"] as const);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].text, `key sk-${SPLIT_BODY}`);

  const untouched = mergeAdjacentTextParts(
    [
      { type: "text", text: "hello" },
      { type: "text", text: "world" },
    ],
    ["api_key"] as const,
  );
  assert.equal(untouched.length, 2);

  const bounded = mergeAdjacentTextParts(
    [
      { type: "text", text: "key sk-fixtur" },
      { type: "tool_use", id: "call_1", name: "lookup", input: {} },
      { type: "text", text: "e0123456789abcdef" },
    ],
    ["api_key"] as const,
  );
  assert.equal(bounded.length, 3);
});

test("rejects a cross-block merge when block metadata differs", () => {
  assert.throws(
    () =>
      mergeAdjacentTextParts(
        [
          {
            type: "text",
            text: "key sk-fixtur",
            cache_control: { type: "ephemeral" },
          },
          { type: "text", text: "e0123456789abcdef" },
        ],
        ["api_key"] as const,
      ),
    (error: any) => error?.reason === "privacy_block_split_conflict",
  );
});

test("all three protocols mask a split credential before dispatch", async () => {
  const captured: string[] = [];
  const adapter = {
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      captured.push(
        JSON.stringify({ messages, nativeChat: options.nativeChat }),
      );
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const chat = await post("/v1/chat/completions", {
      model: "demo",
      messages: [{ role: "user", content: splitKeyParts() }],
    });
    assert.equal(chat.status, 200);
    await chat.text();

    const anthropic = await post("/v1/messages", {
      model: "demo",
      max_tokens: 64,
      system: splitKeyParts(),
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "mail alice@corp." },
            { type: "text", text: "com" },
          ],
        },
      ],
    });
    assert.equal(anthropic.status, 200);
    await anthropic.text();

    const responses = await post("/v1/responses", {
      model: "demo",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "key sk-fixtur" },
            { type: "input_text", text: "e0123456789abcdef" },
          ],
        },
      ],
    });
    assert.equal(responses.status, 200);
    await responses.text();
  });
  assert.equal(captured.length, 3);
  const wire = captured.join("\n");
  assert.ok(!wire.includes(SPLIT_BODY));
  assert.ok(!wire.includes("alice@corp.com"));
  assert.match(wire, /cx1/);
  assert.match(wire, /cx1-e-/);
});

test("anthropic tool_result split text is merged inside its own content array", async () => {
  let wire = "";
  let calls = 0;
  const adapter = {
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      calls++;
      wire = JSON.stringify({ messages, nativeChat: options.nativeChat });
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const res = await post("/v1/messages", {
      model: "demo",
      max_tokens: 64,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              content: splitKeyParts(),
            },
          ],
        },
      ],
    });
    assert.equal(res.status, 200);
    await res.text();
  });
  assert.equal(calls, 1);
  assert.ok(!wire.includes(SPLIT_BODY));
  assert.match(wire, /cx1/);
});

test("bridge returns 422 when a split credential crosses differing metadata", async () => {
  let calls = 0;
  const adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const res = await post("/v1/messages", {
      model: "demo",
      max_tokens: 64,
      system: [
        {
          type: "text",
          text: "key sk-fixtur",
          cache_control: { type: "ephemeral" },
        },
        { type: "text", text: "e0123456789abcdef" },
      ],
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(res.status, 422);
    assert.match(await res.text(), /privacy_block_split_conflict/);
  });
  assert.equal(calls, 0);
});

test("chat path masks env-prefixed and Chinese credential assignments", async () => {
  let wire = "";
  const adapter = {
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      wire = JSON.stringify({ messages, nativeChat: options.nativeChat });
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const res = await post("/v1/chat/completions", {
      model: "demo",
      messages: [
        {
          role: "user",
          content: "DATABASE_PASSWORD=fixturetest 密码：demoFixture",
        },
      ],
    });
    assert.equal(res.status, 200);
    await res.text();
  });
  assert.ok(!wire.includes("fixturetest"));
  assert.ok(!wire.includes("demoFixture"));
  assert.match(wire, /cx1:secret:/);
});

test("tool argument restore rejects residual domain ciphertext in values and keys", () => {
  const identity = {
    mask: (text: string) => text,
    restore: (text: string) => text,
    delta: (text: string) => text,
    resetStreamState() {},
    counts: {},
  };
  assert.throws(
    () =>
      restorePrivacyToolArguments(
        '{"host":"cx1-d.abc123.example"}',
        identity as any,
      ),
    (error: any) =>
      error?.reason === "privacy_tool_restore_incomplete" ||
      error?.reason === "privacy_tool_residual_ciphertext",
  );
  assert.throws(
    () =>
      restorePrivacyToolArguments(
        '{"cx1-d.abc123.example":"plain"}',
        identity as any,
      ),
    (error: any) => error?.reason === "privacy_tool_residual_ciphertext",
  );
});

test("every three-part split of a sensitive field merges across the full run", () => {
  for (const [text, rule] of [
    ["sk-fixture0123456789abcdef", "api_key"],
    ["13800001234", "phone"],
    ["probe@unit.test", "email"],
    ["DATABASE_PASSWORD=demopass", "secret"],
    ["密码：abc", "secret"],
  ] as const) {
    for (let i = 1; i < text.length; i++)
      for (let j = i + 1; j < text.length; j++) {
        const parts = [text.slice(0, i), text.slice(i, j), text.slice(j)].map(
          (text) => ({ type: "text", text }),
        );
        assert.deepEqual(mergeAdjacentTextParts(parts, [rule]), [
          { type: "text", text },
        ]);
      }
  }
  assert.deepEqual(
    mergeAdjacentTextParts(["138", "", "0000", "1234"], ["phone"]),
    ["13800001234"],
  );
});
test("IP boundaries include mapped IPv6 but exclude version and namespace syntax", () => {
  assert.deepEqual(hits("a::b :: 1.2.3.4.5 v1.2.3.4 12:34:56", "ip"), []);
  assert.deepEqual(hits("::ffff:192.168.0.1 and 10.0.0.1.", "ip"), [
    "::ffff:192.168.0.1",
    "10.0.0.1",
  ]);
});

test("detects passports by context or unambiguous format and rejects plain codes", () => {
  assert.deepEqual(hits("护照号：E12345678", "passport"), ["E12345678"]);
  assert.deepEqual(hits("my passport: G12345678", "passport"), ["G12345678"]);
  assert.deepEqual(hits("证件号 H1234567890", "passport"), ["H1234567890"]);
  assert.deepEqual(hits("id card E12345678 issued", "passport"), [
    "E12345678",
  ]);
  assert.deepEqual(hits("版本号 12345678 与订单 A1234567890", "passport"), []);
  assert.deepEqual(hits("变量 E1234567890abc 不可识别", "passport"), []);
});

test("detects Luhn-valid bank cards, including spaced groups, and rejects others", () => {
  assert.deepEqual(hits("card 4111111111111111 ok", "bank_card"), [
    "4111111111111111",
  ]);
  assert.deepEqual(hits("card 6222 0210 0112 3456 789 ok", "bank_card"), [
    "6222 0210 0112 3456 789",
  ]);
  assert.deepEqual(hits("card 6222021001123456789 ok", "bank_card"), [
    "6222021001123456789",
  ]);
  assert.deepEqual(hits("order 6222021001123456 failed", "bank_card"), []);
  assert.deepEqual(hits("serial 1234567890123456", "bank_card"), []);
  assert.deepEqual(hits("编号 110105194912310021", "bank_card"), []);
});

test("detects contextual, oral and English names without swallowing ordinary words", () => {
  assert.deepEqual(hits("姓名：张三", "name"), ["张三"]);
  assert.deepEqual(hits("收件人：欧阳娜娜 电话 13800001234", "name"), [
    "欧阳娜娜",
  ]);
  assert.deepEqual(hits("我叫王小明，请多关照", "name"), ["王小明"]);
  assert.deepEqual(hits("联系人：电话 13800001234", "name"), []);
  assert.deepEqual(hits("姓名：待定", "name"), []);
  assert.deepEqual(hits("表单提交成功，身份已验证", "name"), []);
  assert.deepEqual(hits('full_name: "John Smith"', "name"), ["John Smith"]);
  assert.deepEqual(hits('name = "Hello World"', "name"), []);
  assert.deepEqual(hits('name = "Test User"', "name"), []);
});

test("detects labeled and structured Chinese addresses", () => {
  assert.deepEqual(hits("地址：北京市朝阳区建国路88号", "address"), [
    "北京市朝阳区建国路88号",
  ]);
  assert.deepEqual(
    hits("收货地址：广东省深圳市南山区科技园南区高新南一道9号", "address"),
    ["广东省深圳市南山区科技园南区高新南一道9号"],
  );
  assert.deepEqual(hits("北京市海淀区中关村大街1号", "address"), [
    "北京市海淀区中关村大街1号",
  ]);
  assert.deepEqual(
    hits("江苏省无锡市新吴区国家软件园天鹅座D-2002", "address"),
    ["江苏省无锡市新吴区国家软件园天鹅座D-2002"],
  );
  assert.deepEqual(hits("江苏省无锡市新吴区", "address"), []);
  assert.deepEqual(hits("IP地址：192.168.0.1", "address"), []);
  assert.deepEqual(hits("版本 v1.2.3 与 3 个文件", "address"), []);
});

test("personal privacy rules mask the wire, restore reply text and keep tool arguments blocked", async () => {
  const captured: string[] = [];
  const adapter = {
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      captured.push(
        JSON.stringify({ messages, nativeChat: options.nativeChat }),
      );
      const user = [...messages]
        .reverse()
        .find((item: any) => item?.role === "user");
      return {
        content: typeof user?.content === "string" ? user.content : "ok",
        usage: null,
      };
    },
  };
  await withGateway(
    {
      enabled: true,
      preset: "custom",
      rules: ["passport", "bank_card", "name", "address"],
      keyStoreId: `regression-${++storeSeq}`,
    },
    adapter,
    async ({ post }) => {
      const res = await post("/v1/chat/completions", {
        model: "demo",
        messages: [
          {
            role: "user",
            content:
              "护照号：E12345678 姓名：张三 地址：北京市朝阳区建国路88号 卡号 4111111111111111",
          },
        ],
      });
      assert.equal(res.status, 200);
      const body: any = await res.json();
      const reply = body?.choices?.[0]?.message?.content ?? "";
      assert.match(reply, /E12345678/);
      assert.match(reply, /张三/);
      assert.match(reply, /建国路88号/);
      assert.match(reply, /4111111111111111/);
    },
  );
  const wire = captured.join("\n");
  for (const value of ["E12345678", "张三", "建国路88号", "4111111111111111"])
    assert.ok(!wire.includes(value), value);
  for (const rule of ["passport", "name", "address", "bank_card"])
    assert.match(wire, new RegExp(`cx1:${rule}:`));
});

test("tool argument restore never decrypts personal privacy ciphertext", () => {
  const identity = {
    mask: (text: string) => text,
    restore: (text: string) => text,
    delta: (text: string) => text,
    resetStreamState() {},
    counts: {},
  };
  for (const rule of ["passport", "bank_card", "name", "address"])
    assert.throws(
      () =>
        restorePrivacyToolArguments(
          JSON.stringify({ note: `cx1:${rule}:abc123:` }),
          identity as any,
        ),
      (error: any) => error?.reason === "privacy_tool_restore_incomplete",
    );
});

test("code literals and source files do not trigger privacy_secret_unscannable while real secrets stay masked", async () => {
  const { readFileSync } = await import("node:fs");
  const { PrivacyKeyring } = await import("../packages/privacy/keyring.ts");
  const { createPrivacySession } = await import("../packages/privacy/index.ts");
  const { maskRequestPayload } = await import(
    "../packages/core/privacy-pipeline.ts"
  );
  const keyring = PrivacyKeyring.generate();
  const session = await createPrivacySession(
    {
      enabled: true,
      preset: "custom",
      rules: ["api_key", "secret", "email", "phone"],
      keyring,
    },
    "source-regression",
  );

  // 1. Reading real privacy module source files should never fail with privacy_secret_unscannable
  const detectSrc = readFileSync(
    new URL("../packages/privacy/detect.ts", import.meta.url),
    "utf8",
  );
  const pipelineSrc = readFileSync(
    new URL("../packages/core/privacy-pipeline.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotThrow(() =>
    maskRequestPayload(
      {
        model: "test",
        messages: [
          { role: "user", content: detectSrc },
          { role: "user", content: pipelineSrc },
        ],
      },
      session,
    ),
  );

  // 2. Non-secret code literals pass through; real secrets (including short / backslash / nested) are encrypted
  const codeSample = [
    'const password = "";',
    "const token = null;",
    "const secret = process.env.DB_PASS;",
    'const tpl = `password="${value}"`;',
    'const shortPwd = "ab"; // pwd="ab"',
    'const escaped = { "password": "My\\\\Real\\"Pass" };',
    "DB_PASSWORD=MyRealPass99",
  ].join("\n");
  const maskedReq = maskRequestPayload(
    {
      model: "test",
      messages: [
        { role: "user", content: codeSample },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "run",
                arguments: JSON.stringify({
                  credentials: true,
                  session: { token: "RealTok123", active: true },
                }),
              },
            },
          ],
        },
      ],
    },
    session,
  );
  const maskedText = maskedReq.messages[0].content;
  assert.match(maskedText, /const password = "";/);
  assert.match(maskedText, /const token = null;/);
  assert.match(maskedText, /const secret = process\.env\.DB_PASS;/);
  assert.match(maskedText, /password="\$\{value\}"/);
  assert.ok(!maskedText.includes("MyRealPass99"), "env password must be masked");
  assert.ok(!maskedText.includes('pwd="ab"'), "short quoted password must be masked");
  assert.ok(!maskedText.includes("My\\\\Real"), "escaped password must be masked");

  const maskedArgs = JSON.parse(
    maskedReq.messages[1].tool_calls[0].function.arguments,
  );
  assert.equal(maskedArgs.credentials, true);
  assert.equal(maskedArgs.session.active, true);
  assert.notEqual(maskedArgs.session.token, "RealTok123");
  assert.match(maskedArgs.session.token, /^cx\d+:secret:/);
});

test("split credential rules, db_connection, certificate, mac_address, customKeywords and whitelist work accurately", async () => {
  const { PrivacyKeyring } = await import("../packages/privacy/keyring.ts");
  const { createPrivacySession } = await import("../packages/privacy/index.ts");
  const keyring = PrivacyKeyring.generate();

  // 1. Split credential switches are independent
  const onlyCookie = await createPrivacySession(
    { enabled: true, preset: "custom", rules: ["cookie"], keyring },
    "split-cookie",
  );
  const sample = "DB_PASSWORD=MyPass123\nCookie: sid=xyz987654\nBearer tok_abc123456";
  const cookieMasked = onlyCookie.mask(sample);
  assert.ok(cookieMasked.includes("MyPass123"), "password should not be masked when only cookie is enabled");
  assert.ok(cookieMasked.includes("tok_abc123456"), "bearer token should not be masked when only cookie is enabled");
  assert.ok(!cookieMasked.includes("xyz987654"), "cookie must be masked");
  assert.equal(onlyCookie.restore(cookieMasked), sample);

  // 2. DB connection, PEM certificate, MAC address (without touching IPv6)
  const infraSession = await createPrivacySession(
    {
      enabled: true,
      preset: "custom",
      rules: ["db_connection", "certificate", "mac_address", "ip"],
      keyring,
    },
    "infra-test",
  );
  const infraText = [
    "pg: postgres://admin:Secret99@10.0.0.5:5432/prod",
    "jdbc: jdbc:mysql://10.0.0.6:3306/orders?useSSL=true",
    "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----",
    "mac: AA:BB:CC:DD:EE:FF and ipv6: 2001:db8:85a3::8a2e:370:7334",
  ].join("\n");
  const infraMasked = infraSession.mask(infraText);
  assert.ok(!infraMasked.includes("postgres://admin:Secret99"));
  assert.ok(!infraMasked.includes("jdbc:mysql://10.0.0.6"));
  assert.ok(!infraMasked.includes("MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"));
  assert.ok(!infraMasked.includes("AA:BB:CC:DD:EE:FF"));
  assert.equal(infraSession.counts.db_connection, 2);
  assert.equal(infraSession.counts.certificate, 1);
  assert.equal(infraSession.counts.mac_address, 1);
  assert.equal(infraSession.counts.ip, 1);
  assert.equal(infraSession.restore(infraMasked), infraText);

  // 3. Custom keywords + whitelist
  const customSession = await createPrivacySession(
    {
      enabled: true,
      preset: "custom",
      rules: ["email", "phone"],
      customKeywords: ["星辰科技", "ProjectAlpha"],
      whitelist: ["test@example.com", "13800138000"],
      keyring,
    },
    "custom-test",
  );
  const customText =
    "客户星辰科技（ProjectAlpha）联系 test@example.com 或 real@corp.cn，电话 13800138000 / 13912345678。";
  const customMasked = customSession.mask(customText);
  assert.ok(!customMasked.includes("星辰科技"));
  assert.ok(!customMasked.includes("ProjectAlpha"));
  assert.ok(customMasked.includes("test@example.com"), "whitelisted email must pass through");
  assert.ok(customMasked.includes("13800138000"), "whitelisted phone must pass through");
  assert.ok(!customMasked.includes("real@corp.cn"));
  assert.ok(!customMasked.includes("13912345678"));
  assert.equal(customSession.counts.custom_keyword, 2);
  assert.equal(customSession.counts.email, 1);
  assert.equal(customSession.counts.phone, 1);
  assert.equal(customSession.restore(customMasked), customText);
});

test("YAML multiline keys, Spring env default passwords, and pure-template JDBC URLs are handled accurately", async () => {
  const { PrivacyKeyring } = await import("../packages/privacy/keyring.ts");
  const { createPrivacySession } = await import("../packages/privacy/index.ts");
  const keyring = PrivacyKeyring.generate();
  const session = await createPrivacySession(
    {
      enabled: true,
      preset: "custom",
      rules: [
        "password",
        "access_token",
        "cookie",
        "db_connection",
        "name",
        "id",
      ],
      keyring,
    },
    "yaml-test",
  );
  const yaml = [
    "spring:",
    "  datasource:",
    "    url: jdbc:mysql://${ENV_MYSQL_IP}:${ENV_MYSQL_PORT}/app_dev",
    "    password: ${ENV_MYSQL_PSWD}",
    "  redis:",
    "    password: ${ENV_REDIS_PSWD:Asdf3.14}",
    "  session:",
    "    store-type: redis",
    "  token:",
    "    username: demo",
    "    pwd: demo1234",
    "  get-token: ${host.url}/uc/oauth2.0/authorize.do",
    "  yutian_appkey: ce41c4ff93cc41bda507250db7d38300",
    "  appPwd: '12345678'",
    "  mother-name: 朱敏",
  ].join("\n");
  const masked = session.mask(yaml);
  assert.ok(masked.includes("jdbc:mysql://${ENV_MYSQL_IP}:${ENV_MYSQL_PORT}/app_dev"), "pure-env JDBC URL should stay readable");
  assert.ok(masked.includes("password: ${ENV_MYSQL_PSWD}"), "pure env password should stay readable");
  assert.ok(masked.includes("password: ${ENV_REDIS_PSWD:cx1:password:"), "Spring env default password must be masked");
  assert.ok(!masked.includes("Asdf3.14"), "default password value must not leak");
  assert.ok(masked.includes("    store-type: redis"), "YAML child key under session must not be masked");
  assert.ok(masked.includes("    username: demo"), "YAML child key under token must not be masked");
  assert.ok(masked.includes("get-token: ${host.url}/uc/oauth2.0/authorize.do"), "template URL path should not be masked");
  assert.ok(!masked.includes("demo1234"));
  assert.ok(!masked.includes("ce41c4ff93cc41bda507250db7d38300"));
  assert.ok(!masked.includes("12345678"));
  assert.ok(!masked.includes("朱敏"));
  assert.equal(session.restore(masked), yaml);
});
