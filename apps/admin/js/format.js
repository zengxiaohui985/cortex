export const MODE_LABELS = { raw: "纯透传", host: "托管执行", enhanced: "智能兼容" };
export const STRAT_LABELS = { smart: "智能综合", order: "顺序故障转移" };
export const EFFORT_KEYS = ["low", "medium", "high", "max", "off"];
export const EFFORT_LABELS = { low: "低 low", medium: "中 medium", high: "高 high", max: "最高 max", off: "关闭思考" };

export function escHtml(val) {
  return String(val == null ? "" : val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function modeLabel(m) {
  return MODE_LABELS[m] || m;
}

export function formatTokens(n) {
  if (!n || n <= 0) return "未知";
  if (n >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + "M";
  if (n >= 1000) return Math.round(n / 1000) + "K";
  return String(n);
}

export function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num >= 99_950_000) {
    const v = num / 100_000_000;
    const s = v >= 100 ? String(Math.round(v)) : String(Number(v.toFixed(v >= 10 ? 1 : 2)));
    return `${s}亿`;
  }
  if (num >= 10_000) {
    const v = num / 10_000;
    const s = v >= 1000 ? String(Math.round(v)) : String(Number(v.toFixed(v >= 10 ? 1 : 2)));
    return `${s}万`;
  }
  return Math.round(num).toLocaleString();
}

export function formatCheckinWindow(timeStr, windowMinutes) {
  const m = /^(\d{2}):(\d{2})$/.exec(timeStr || "10:00");
  const startTotal = m ? Number(m[1]) * 60 + Number(m[2]) : 600;
  const win = Math.max(0, Math.min(720, Number(windowMinutes) || 0));
  const fmt = (total) => {
    const dayPrefix = total >= 1440 ? "次日 " : "";
    const mod = total % 1440;
    return `${dayPrefix}${String(Math.floor(mod / 60)).padStart(2, "0")}:${String(mod % 60).padStart(2, "0")}`;
  };
  return win === 0 ? `每日 ${fmt(startTotal)} 准点` : `每日 ${fmt(startTotal)} – ${fmt(startTotal + win)}`;
}

export function renderQuotaSummaryCell(q) {
  if (!q) return '<span class="subtle">—</span>';
  if (q.type === "cycle") {
    const short = (q.windows || [])
      .map((w) => {
        const rawLbl = String(w?.label || "");
        const lbl = rawLbl && rawLbl.length <= 16 ? rawLbl : (rawLbl.includes("5") ? "5h" : "周");
        const remPct = Math.max(0, Math.min(100, 100 - (Number(w?.usedPct) || 0)));
        return `${lbl} 剩 ${remPct}%`;
      })
      .join(" · ");
    return `<span class="mono muted" style="font-size:11.5px;">${escHtml(short)}</span>`;
  }
  if (q.type === "points") {
    const rem = Number.isFinite(q.remaining) ? q.remaining : (q.total != null && q.used != null ? Math.max(0, q.total - q.used) : 0);
    if (q.total == null || q.total <= 0) {
      return `<span class="mono muted" style="font-size:11.5px;">剩余 ${rem} ${escHtml(q.unit || "积分")}</span>`;
    }
    const remPct = Math.max(0, Math.min(100, Math.round((rem / Math.max(1, q.total)) * 100)));
    return `<div class="bar-track" style="width:96px;margin-left:auto;"><div class="bar-fill ${remPct < 15 ? "amber" : ""}" style="width:${remPct}%"></div></div>`;
  }
  return `<span class="muted" style="font-size:11.5px;">${escHtml(q.label || "按量计费")}</span>`;
}

export function renderQuotaBlock(q) {
  if (!q) return '<div class="quota-usage-only"><span class="muted">额度</span><span class="subtle">暂无接口</span></div>';
  if (q.type === "cycle") {
    return `<div class="quota-cycles">${(q.windows || []).map((w) => {
      const remPct = Math.max(0, Math.min(100, 100 - (Number(w.usedPct) || 0)));
      const resetPart = w.resetText ? ` · <span class="subtle">${escHtml(w.resetText)}</span>` : "";
      return `
      <div class="quota-cycle-row">
        <div class="quota-cycle-meta">
          <span class="muted">${escHtml(w.label)}</span>
          <span class="mono">剩余 ${remPct}%${resetPart}</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${remPct < 15 ? "amber" : ""}" style="width:${remPct}%"></div></div>
      </div>`;
    }).join("")}</div>`;
  }
  if (q.type === "points") {
    const rem = Number.isFinite(q.remaining) ? q.remaining : (q.total != null && q.used != null ? Math.max(0, q.total - q.used) : 0);
    if (q.total == null || q.total <= 0) {
      return `<div class="quota-usage-only"><span class="muted">剩余 ${rem} ${escHtml(q.unit || "积分")}</span><span class="subtle" style="font-size:11px;">${escHtml(q.resetText || "")}</span></div>`;
    }
    const remPct = Math.max(0, Math.min(100, Math.round((rem / Math.max(1, q.total)) * 100)));
    return `<div>
      <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px;gap:6px;">
        <span class="muted">剩余 ${rem} / ${q.total} ${escHtml(q.unit || "积分")}</span>
        <span class="subtle" style="font-size:11px;">${escHtml(q.resetText || "")}</span>
      </div>
      <div class="bar-track"><div class="bar-fill ${remPct < 15 ? "amber" : ""}" style="width:${remPct}%"></div></div>
    </div>`;
  }
  return `<div class="quota-usage-only"><span class="muted">${escHtml(q.label || "按量计费")}</span><span class="mono">${escHtml(q.detail || "无总额上限")}</span></div>`;
}

export function formatRequestTime(ts, nowMs = Date.now()) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return "—";
  const d = new Date(num);
  const now = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, "0");
  const mmdd = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hhmmss = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return d.getFullYear() !== now.getFullYear() ? `${d.getFullYear()}-${mmdd} ${hhmmss}` : `${mmdd} ${hhmmss}`;
}

export function buildPageItems(page, totalPages) {
  const total = Math.max(1, Math.floor(totalPages) || 1);
  const cur = Math.min(total, Math.max(1, Math.floor(page) || 1));
  if (total <= 7) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  if (cur <= 4) {
    return [1, 2, 3, 4, 5, "...", total];
  }
  if (cur >= total - 3) {
    return [1, "...", total - 4, total - 3, total - 2, total - 1, total];
  }
  return [1, "...", cur - 1, cur, cur + 1, "...", total];
}

export function renderPagerHtml(meta, key) {
  const sizes = [5, 10, 20, 50];
  const pages = buildPageItems(meta.page, meta.totalPages)
    .map((item) =>
      item === "..."
        ? '<span class="pager-ellipsis" aria-hidden="true">…</span>'
        : `<button class="pager-btn ${item === meta.page ? "active" : ""}" data-pg-key="${key}" data-pg-to="${item}">${item}</button>`,
    )
    .join("");
  return `<div class="pager">
    <span>共 ${meta.total} 条 · 显示 ${meta.from}–${meta.to}</span>
    <div class="pager-controls">
      <select class="select pager-size" data-pg-size="${key}">
        ${sizes.map((s) => `<option value="${s}" ${meta.size === s ? "selected" : ""}>${s} 条/页</option>`).join("")}
      </select>
      <button class="pager-btn" data-pg-key="${key}" data-pg-to="${meta.page - 1}" ${meta.page <= 1 ? "disabled" : ""}>上一页</button>
      ${pages}
      <button class="pager-btn" data-pg-key="${key}" data-pg-to="${meta.page + 1}" ${meta.page >= meta.totalPages ? "disabled" : ""}>下一页</button>
    </div>
  </div>`;
}

export function paginate(list, stateObj) {
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / stateObj.size));
  if (stateObj.page > totalPages) stateObj.page = totalPages;
  if (stateObj.page < 1) stateObj.page = 1;
  const start = (stateObj.page - 1) * stateObj.size;
  const items = list.slice(start, start + stateObj.size);
  return { items, total, page: stateObj.page, size: stateObj.size, totalPages, from: total ? start + 1 : 0, to: start + items.length };
}
