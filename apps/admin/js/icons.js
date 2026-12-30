import { escHtml } from "./format.js";

const ICON_MAP = {
  codex: { file: "openai.svg", box: true },
  trae: { file: "trae-color.svg", box: true },
  "trae-bridge": { file: "trae-color.svg", box: true },
  "claude-code": { file: "claude-color.svg", box: true },
  opencode: { file: "opencode.svg", box: false },
  dsh: { file: "dsh.svg", box: false },
  phanthy: { file: "phanthy.svg", box: false },
  "workbuddy-cn": { file: "workbuddy-cn.svg", box: false },
  "workbuddy-intl": { file: "workbuddy-intl.svg", box: false },
  lobsterai: { file: "lobsterai.svg", box: false },
  qoder: { file: "qwen-color.svg", box: true },
  antigravity: { file: "gemini-color.svg", box: true },
  "openai-custom": { file: "openai-custom.svg", box: false },
};

const svgCache = new Map();

export async function preloadIcons() {
  const files = [...new Set(Object.values(ICON_MAP).map((x) => x.file))];
  await Promise.all(
    files.map(async (f) => {
      if (svgCache.has(f)) return;
      try {
        const res = await fetch(`/admin/assets/icons/${f}`);
        if (res.ok) svgCache.set(f, await res.text());
      } catch {
        // ignore
      }
    }),
  );
}

export function brandIcon(key, sm = false) {
  const k = String(key || "").toLowerCase();
  const meta = ICON_MAP[k] || ICON_MAP["openai-custom"];
  const svg = svgCache.get(meta.file) || "";
  const cls = `brand-ico ${meta.box ? "img-box" : "badge-svg"} ${sm ? "sm" : ""}`;
  return `<span class="${cls}" aria-label="${escHtml(key || "icon")}">${svg || `<img src="/admin/assets/icons/${escHtml(meta.file)}" alt="">`}</span>`;
}
