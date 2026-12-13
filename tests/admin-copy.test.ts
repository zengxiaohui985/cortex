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
});
for (const name of [
  "text",
  "badge",
  "duration",
  "tokens",
  "cacheRatio",
  "concurrencyHint",
  "tokenCell",
  "requestIssue",
  "statusCell",
]) {
  vm.runInContext(functionSource(name), context);
}
function call(name: string, value: any) {
  return context[name](value);
}
function content(node: Element): string {
  return String(node.textContent) + node.children.map(content).join(" ");
}
test("cache percentage uses only matched input and distinguishes unavailable from zero", () => {
  assert.equal(
    call("cacheRatio", {
      cached_input_tokens: 35456,
      cache_observed_input_tokens: 755228,
    }),
    "4.69%",
  );
  assert.equal(
    call("cacheRatio", {
      cached_input_tokens: 200,
      cache_observed_input_tokens: 400,
      input_tokens: 1400,
    }),
    "50.00%",
  );
  assert.equal(
    call("cacheRatio", {
      cached_input_tokens: 0,
      cache_observed_input_tokens: 100,
    }),
    "0.00%",
  );
  for (const value of [
    {},
    { cached_input_tokens: null, cache_observed_input_tokens: 100 },
    { cached_input_tokens: 0, cache_observed_input_tokens: 0 },
    { cached_input_tokens: 10, cache_observed_input_tokens: null },
    { cached_input_tokens: 200, cache_observed_input_tokens: 100 },
  ])
    assert.equal(call("cacheRatio", value), "—");
});
test("request tokens distinguish unknown usage from measured zero", () => {
  assert.match(content(call("tokenCell", {})), /未获取到用量/);
  assert.match(
    content(
      call("tokenCell", { input_tokens: 0, output_tokens: 0, total_tokens: 0 }),
    ),
    /输入 0 · 输出 0/,
  );
});
test("concurrency description reflects actual scheduling policy", () => {
  assert.equal(
    call("concurrencyHint", {
      scheduling: { concurrency_mode: "unlimited", total_limit: null },
    }),
    "未设置并发数量上限",
  );
  assert.equal(
    call("concurrencyHint", { scheduling: { totalLimit: 8 }, queued: 3 }),
    "最多同时处理 8 个请求 · 3 个请求正在排队",
  );
  assert.equal(call("concurrencyHint", {}), "并发设置暂不可用");
});
test("timeout details use recorded budgets, not one hardcoded backend timeout", () => {
  for (const [reason, field, budget] of [
    ["model_first_progress_timeout", "timeout_first_progress_ms", 300000],
    ["model_idle_timeout", "timeout_idle_ms", 120000],
    ["model_total_timeout", "timeout_total_ms", 600000],
  ] as const) {
    const node = call("statusCell", {
      status: "failed",
      error_reason: reason,
      error_code: "backend_timeout",
      request_shape: JSON.stringify({ [field]: budget }),
    });
    const details = node.children.find((c: Element) => c.tag === "details");
    assert.ok(details);
    assert.match(
      content(details),
      new RegExp(String(budget / 1000) + "\\.0 秒"),
    );
    assert.ok(
      !node.children
        .filter((c: Element) => c.tag !== "details")
        .some((c: Element) => content(c).includes("backend_timeout")),
    );
  }
  const legacy = call("statusCell", {
    status: "failed",
    error_reason: "model_idle_timeout",
    request_shape: "bad",
  });
  assert.ok(!content(legacy).includes("本次等待上限"));
  const unsafe = call("statusCell", {
    status: "failed",
    error_code: "<script>unsafe</script>",
  });
  assert.equal(
    unsafe.children.at(-1).children.at(-1).textContent,
    "错误码：<script>unsafe</script>",
  );
});

test("tool JSON details explain numeric diagnostics without requiring reply content", () => {
  const row = call("statusCell", {
    status: "failed",
    error_code: "invalid_tool_response",
    error_reason: "invalid_json",
    request_shape: JSON.stringify({
      tool_json_error_category: 1,
      tool_json_error_line: 2,
      tool_json_error_column: 8,
      tool_json_chars: 50020,
    }),
  });
  const details = row.children.find((c: Element) => c.tag === "details");
  assert.match(content(details), /未转义的换行/);
  assert.match(content(details), /第 2 行，第 8 列/);
  assert.match(content(details), /50,020 字符/);
});

test("manual model refresh bypasses cached catalog, shows failures and permits another refresh", async () => {
  new vm.Script(script);
  const paths: string[] = [];
  const elements: Record<string, any> = {
    catalogState: {},
    catalogRefresh: {},
    routeEditorDialog: {},
  };
  const ctx = vm.createContext({
    catalogPromise: null,
    catalog: {},
    $: (id: string) => elements[id],
    api: async (path: string) => {
      paths.push(path);
      if (paths.length === 2) throw Error("PRIVATE");
      return {};
    },
    fillModels() {},
    renderRoutes() {},
    renderGuide() {},
  });
  vm.runInContext(
    script.slice(
      script.indexOf("let catalogLoaded = false"),
      script.indexOf("function editMapping("),
    ),
    ctx,
  );
  await ctx.loadCatalog();
  await ctx.loadCatalog();
  await assert.rejects(ctx.loadCatalog(true));
  assert.match(elements.catalogState.textContent, /刷新失败/);
  assert.equal(elements.catalogRefresh.disabled, false);
  await ctx.loadCatalog(true);
  assert.deepEqual(paths, [
    "catalog",
    "catalog?refresh=1",
    "catalog?refresh=1",
  ]);
  assert.doesNotMatch(
    html.match(/<span[^>]+id="catalogState"[^>]*>/)![0],
    /hidden/,
  );
});
