import type { ProfilePreset } from "@cortex/contracts";

export interface PromptCleanOptions {
  preset: ProfilePreset;
  /** True only for brand-sensitive channels (e.g. PhanthyWork Codeo / Trae Bridge). */
  filterSelfSkills: boolean;
  /** True when the channel rejects host-specific brand identity lines. */
  rewriteBrandLines: boolean;
  /** Optional removal of `# Code Mode` lines mentioning opencode internal namespaces. */
  trimOpencodeCodeMode?: boolean;
}

interface TextSegment {
  isFence: boolean;
  text: string;
}

/**
 * Splits text into alternating non-fence and fenced Markdown code blocks (``` or ~~~)
 * so Steps 1–3 NEVER modify code examples, commands, or literal configs.
 */
function splitByCodeFences(input: string): TextSegment[] {
  const lines = input.split(/(\r?\n)/);
  const segments: TextSegment[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let cur = "";

  const flush = (isFence: boolean) => {
    if (cur) {
      segments.push({ isFence, text: cur });
      cur = "";
    }
  };

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const eol = lines[i + 1] ?? "";
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!inFence && match) {
      flush(false);
      inFence = true;
      fenceChar = match[1][0];
      fenceLen = match[1].length;
      cur += line + eol;
      continue;
    }
    if (inFence && match && match[1][0] === fenceChar && match[1].length >= fenceLen) {
      cur += line + eol;
      flush(true);
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
      continue;
    }
    cur += line + eol;
  }
  flush(inFence);
  return segments;
}

/**
 * Step 1: Remove ONLY `# Your Model` header + immediately following `- Name / Provider ID / Model ID:` lines.
 * Preserves all content before and after regardless of ordering.
 */
function removeYourModelBlock(text: string): string {
  return text.replace(
    /^#[ \t]+Your Model[ \t]*\r?\n(?:[ \t]*-[ \t]*(?:Name|Provider ID|Model ID):[^\r\n]*(?:\r?\n|$))+/gm,
    "",
  );
}

/**
 * Step 2: Filter ONLY self-referential `<skill>` items matching `opencode|cortex` inside `<available_skills>`.
 * All business skills stay 100% intact.
 */
function filterSelfSkillsBlock(text: string): string {
  return text.replace(
    /<available_skills>([\s\S]*?)<\/available_skills>/gi,
    (_full, inner: string) => {
      const filtered = inner.replace(
        /<skill>([\s\S]*?)<\/skill>\s*/gi,
        (skillFull, skillBody: string) => {
          if (/\b(?:opencode|cortex)\b/i.test(skillBody)) {
            return "";
          }
          return skillFull;
        },
      );
      return `<available_skills>${filtered}</available_skills>`;
    },
  );
}

function trimCodeModeLines(text: string): string {
  return text
    .replace(/^[ \t]*.*tools\.opencode\.[^\r\n]*\r?\n?/gm, "")
    .replace(/^[ \t]*-[ \t]*opencode[ \t]*\/\/[^\r\n]*\r?\n?/gim, "");
}

/**
 * Step 3: Minimal brand-line rewrite (outside code fences ONLY).
 */
function rewriteHostBrandLines(text: string): string {
  return text
    .replace(
      /You are an AI agent running in OpenCode[^\r\n.]*\.?/gi,
      "You are an AI coding assistant.",
    )
    .replace(/^[ \t]*(?:-[ \t]*)?Provider ID:\s*cortex[ \t]*\r?\n?/gim, "")
    .replace(/^[ \t]*Prefer[ \t]+[^\r\n]*\/T\/opencode\b[^\r\n]*\r?\n?/gim, "");
}

/**
 * 4-Step Reverse-Subtraction Zero-Drop Prompt Cleaner (TC-42 ~ TC-46).
 * - `raw`: strict byte-for-byte passthrough.
 * - `enhanced` / `host`: surgical noise removal outside code blocks; preserves 100% of everything else.
 */
export function cleanSystemPrompt(systemText: string, opts: PromptCleanOptions): string {
  if (!systemText) return "";
  if (opts.preset === "raw") return systemText;

  const segments = splitByCodeFences(systemText);
  return segments
    .map((seg) => {
      if (seg.isFence) return seg.text; // byte-for-byte untouched!
      let out = removeYourModelBlock(seg.text);
      if (opts.filterSelfSkills) {
        out = filterSelfSkillsBlock(out);
      }
      if (opts.trimOpencodeCodeMode) {
        out = trimCodeModeLines(out);
      }
      if (opts.rewriteBrandLines) {
        out = rewriteHostBrandLines(out);
      }
      return out;
    })
    .join("");
}

export const GENERIC_CONTRACT_INTRO: readonly string[] = [
  "以下为本会话客户端注入的专用 Agent 角色与任务规则，请作为当前任务的具体执行契约严格遵循：",
  "1. 具体业务流程、角色职责、审批与防重复规则、工具调用约束（如 question 使用限制）及输出结构，优先遵循下方 <agent_rules>；上方官方提示词中未与本部分冲突的通用规范继续有效。",
  "2. 上方官方提示词中提及、但未出现在当前请求实际工具列表中的专属工具（例如宿主专属的记忆或预设工具），严禁凭空调用。若所需工具在当前请求中不可用，说明缺失的能力，不得假装已执行。",
  "3. 本地文件路径展示格式以 <agent_rules> 的约定为准；未特别约定时，使用普通路径文本或代码格式展示，不强制使用 file:/// 桌面链接格式。",
];

/**
 * Shared `enhanced` prompt composition wrapper:
 * official base prompt verbatim at the front, cleaned client rules wrapped in
 * `<session-agent-contract><agent_rules>...</agent_rules></session-agent-contract>`.
 */
export function wrapAgentContract(
  officialSystem: string,
  cleanedClientRules: string,
  introLines: readonly string[] = GENERIC_CONTRACT_INTRO,
): string {
  const clean = cleanedClientRules.trim();
  if (!clean) return officialSystem;
  const contract = [
    "<session-agent-contract>",
    ...introLines,
    "",
    "<agent_rules>",
    clean,
    "</agent_rules>",
    "</session-agent-contract>",
  ].join("\n");
  return officialSystem ? `${officialSystem}\n\n${contract}` : contract;
}
