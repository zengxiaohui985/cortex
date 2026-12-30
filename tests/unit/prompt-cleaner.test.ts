import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanSystemPrompt } from "@cortex/protocol";

const ROLES = [
  "总指挥",
  "需求提取",
  "方案设计",
  "代码开发",
  "代码评审",
  "测试分析",
  "交付准备",
];

describe("reverse-subtraction prompt cleaner (TC-42 ~ TC-46)", () => {
  it("TC-42: preserves all 7 custom OpenCode role prompts and business skills", () => {
    for (const role of ROLES) {
      const sys = [
        `你是【${role}】专家，必须严格遵循团队研发规范。`,
        `# Your Model`,
        `- Name: DeepSeek`,
        `- Provider ID: cortex`,
        `- Model ID: daily-code`,
        `<available_skills>`,
        `<skill><id>java-code-review</id><desc>Java 评审</desc></skill>`,
        `<skill><id>opencode-self</id><desc>OpenCode 内部</desc></skill>`,
        `</available_skills>`,
      ].join("\n");

      const lbs = cleanSystemPrompt(sys, {
        preset: "enhanced",
        filterSelfSkills: false,
        rewriteBrandLines: false,
      });
      assert.ok(lbs.includes(`你是【${role}】专家`), `${role} body missing on LobsterAI`);
      assert.ok(lbs.includes("java-code-review") && lbs.includes("opencode-self"));
      assert.ok(!lbs.includes("# Your Model"));

      const codeo = cleanSystemPrompt(sys, {
        preset: "enhanced",
        filterSelfSkills: true,
        rewriteBrandLines: true,
      });
      assert.ok(codeo.includes(`你是【${role}】专家`), `${role} body missing on Codeo`);
      assert.ok(codeo.includes("java-code-review"));
      assert.ok(!codeo.includes("opencode-self"));
    }
  });

  it("TC-43: handles out-of-order sections without truncating role body", () => {
    const sys = [
      `<env>macOS</env>`,
      `# Your Model`,
      `- Provider ID: cortex`,
      `真正的核心角色指令在最末尾，绝对不能被截断。`,
    ].join("\n");
    const out = cleanSystemPrompt(sys, {
      preset: "enhanced",
      filterSelfSkills: true,
      rewriteBrandLines: true,
    });
    assert.ok(!out.includes("# Your Model"));
    assert.ok(out.includes("<env>macOS</env>"));
    assert.ok(out.includes("真正的核心角色指令在最末尾"));
  });

  it("TC-45: never mutates Markdown fenced code blocks", () => {
    const fenced = "```bash\nopencode run\ncortex status\nProvider ID: cortex\n```";
    const sys = `You are an AI agent running in OpenCode.\n${fenced}\n结束。`;
    const out = cleanSystemPrompt(sys, {
      preset: "enhanced",
      filterSelfSkills: true,
      rewriteBrandLines: true,
    });
    assert.ok(out.includes(fenced), "Fenced code block must stay byte-for-byte identical");
    assert.ok(!out.startsWith("You are an AI agent running in OpenCode"));
  });

  it("TC-46: unknown client passes through 100% intact in enhanced and raw", () => {
    const unknown = "MyCustomAgent v1.0: always respond in JSON.";
    assert.equal(
      cleanSystemPrompt(unknown, { preset: "enhanced", filterSelfSkills: false, rewriteBrandLines: false }),
      unknown,
    );
    assert.equal(
      cleanSystemPrompt(unknown, { preset: "raw", filterSelfSkills: true, rewriteBrandLines: true }),
      unknown,
    );
  });

  it("strips opencode Code Mode catalog line and /T/opencode temp dir hint outside code fences only", () => {
    const sys = [
      "- opencode // Tools for managing OpenCode itself, such as working with sessions.",
      "Prefer /private/var/folders/s1/abc/T/opencode over generic system temporary directories such as /tmp;",
      "```md",
      "- opencode // keep inside fence",
      "Prefer /private/var/folders/s1/abc/T/opencode inside fence",
      "```",
    ].join("\n");
    const out = cleanSystemPrompt(sys, {
      preset: "enhanced",
      filterSelfSkills: true,
      rewriteBrandLines: true,
      trimOpencodeCodeMode: true,
    });
    assert.ok(!out.includes("Tools for managing OpenCode itself"));
    assert.ok(!out.includes("over generic system temporary directories"));
    assert.ok(out.includes("- opencode // keep inside fence"));
    assert.ok(out.includes("Prefer /private/var/folders/s1/abc/T/opencode inside fence"));
  });
});
