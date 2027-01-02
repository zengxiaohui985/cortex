import { apiGet, downloadApiFile } from "../api.js";
import { escHtml, formatTokenCount } from "../format.js";

let range = "1d";
let group = "channel";

const RANGE_LABELS = { "1d": "今日", "7d": "近 7 天", "30d": "近 30 天" };

function parseDayKey(dayStr) {
  const [y, m, d] = String(dayStr).split("-").map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1));
}

function formatDayKey(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addUtcDays(dt, delta) {
  const copy = new Date(dt.getTime());
  copy.setUTCDate(copy.getUTCDate() + delta);
  return copy;
}

function heatLevel(item, maxDayTokens) {
  if (!item || (item.totalTokens <= 0 && item.requests <= 0)) return 0;
  if (item.totalTokens <= 0 || maxDayTokens <= 0) return 1;
  const ratio = item.totalTokens / maxDayTokens;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.18) return 2;
  return 1;
}

function buildHeatmapHtml(activity) {
  if (!activity || !activity.endDay) {
    return '<div class="muted" style="padding:12px 0;">暂无活动数据</div>';
  }
  const dayMap = new Map((activity.days || []).map((d) => [d.day, d]));
  const endDt = parseDayKey(activity.endDay);
  const startDt = activity.startDay ? parseDayKey(activity.startDay) : addUtcDays(endDt, -364);
  const startDow = (startDt.getUTCDay() + 6) % 7; // Monday = 0 .. Sunday = 6
  const endDow = (endDt.getUTCDay() + 6) % 7;
  const gridStart = addUtcDays(startDt, -startDow);
  const gridEnd = addUtcDays(endDt, 6 - endDow);

  const weeks = [];
  const monthLabels = [];
  let lastMonthKey = "";
  let cursor = gridStart;

  while (cursor <= gridEnd) {
    const cells = [];
    let label = "";
    for (let dow = 0; dow < 7; dow += 1) {
      const dt = addUtcDays(cursor, dow);
      const key = formatDayKey(dt);
      const inRange = dt >= startDt && dt <= endDt;
      if (inRange && dt.getUTCDate() === 1) {
        const mk = `${dt.getUTCFullYear()}-${dt.getUTCMonth()}`;
        if (mk !== lastMonthKey) {
          label = `${dt.getUTCMonth() + 1}月`;
          lastMonthKey = mk;
        }
      } else if (weeks.length === 0 && dow === 0 && !label) {
        const firstInRange = inRange ? dt : startDt;
        const mk = `${firstInRange.getUTCFullYear()}-${firstInRange.getUTCMonth()}`;
        label = `${firstInRange.getUTCMonth() + 1}月`;
        lastMonthKey = mk;
      }
      if (!inRange) {
        cells.push('<span class="heat-cell pad" aria-hidden="true"></span>');
      } else {
        const item = dayMap.get(key);
        const lv = heatLevel(item, activity.maxDayTokens || 0);
        cells.push(
          `<span class="heat-cell${lv > 0 ? ` lv${lv}` : ""}" data-day="${key}"></span>`,
        );
      }
    }
    monthLabels.push(`<span>${escHtml(label)}</span>`);
    weeks.push(`<div class="heat-week">${cells.join("")}</div>`);
    cursor = addUtcDays(cursor, 7);
  }

  return `
    <div class="heat-scroll">
      <div class="heat-grid-wrap">
        <div class="heat-months" style="--weeks:${weeks.length}">${monthLabels.join("")}</div>
        <div class="heat-body">
          <div class="heat-weekdays">
            <span>一</span><span></span><span>三</span><span></span><span>五</span><span></span><span></span>
          </div>
          <div class="heat-weeks" id="heat-weeks" style="--weeks:${weeks.length}">${weeks.join("")}</div>
        </div>
      </div>
    </div>
    <div class="heat-legend">
      <span>少</span>
      <span class="heat-cell"></span>
      <span class="heat-cell lv1"></span>
      <span class="heat-cell lv2"></span>
      <span class="heat-cell lv3"></span>
      <span class="heat-cell lv4"></span>
      <span>多</span>
    </div>`;
}

function attachHeatmapTooltip(root, activity, ctx) {
  document.getElementById("heat-tooltip")?.remove();
  const weeksEl = root.querySelector("#heat-weeks");
  if (!weeksEl || !activity) return;

  const dayMap = new Map((activity.days || []).map((d) => [d.day, d]));
  const tip = document.createElement("div");
  tip.id = "heat-tooltip";
  tip.className = "heat-tooltip";
  document.body.appendChild(tip);

  const cardEl = weeksEl.closest(".card");
  const hide = () => tip.classList.remove("show");
  const place = (clientX, clientY) => {
    const pad = 12;
    const rect = tip.getBoundingClientRect();
    const cardRight = cardEl ? cardEl.getBoundingClientRect().right : window.innerWidth;
    const maxRight = Math.min(window.innerWidth - 8, cardRight - 8);
    let x = clientX + pad;
    let y = clientY - rect.height - pad;
    if (x + rect.width > maxRight) x = clientX - rect.width - pad;
    if (x < 8) x = 8;
    if (y < 8) y = clientY + pad;
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
  };

  weeksEl.addEventListener("mouseover", (e) => {
    const cell = e.target.closest?.(".heat-cell[data-day]");
    if (!cell) return;
    const day = cell.dataset.day;
    const item = dayMap.get(day);
    if (!item || (item.requests <= 0 && item.totalTokens <= 0)) {
      tip.innerHTML = `<div class="heat-tooltip-day">${escHtml(day)}</div><div class="muted">无使用记录</div>`;
    } else {
      tip.innerHTML = `
        <div class="heat-tooltip-day">${escHtml(day)}</div>
        <div class="heat-tooltip-row"><span>总 Token</span><strong>${formatTokenCount(item.totalTokens)}</strong></div>
        <div class="heat-tooltip-row"><span>输入 / 输出</span><strong>${formatTokenCount(item.inputTokens)} / ${formatTokenCount(item.outputTokens)}</strong></div>
        <div class="heat-tooltip-row"><span>缓存命中</span><strong>${formatTokenCount(item.cachedTokens)}</strong></div>
        <div class="heat-tooltip-row"><span>请求次数</span><strong>${item.requests}</strong></div>
        <div class="heat-tooltip-row"><span>预估费用</span><strong>¥${item.costCny.toFixed(4)}</strong></div>`;
    }
    tip.classList.add("show");
    place(e.clientX, e.clientY);
  });

  weeksEl.addEventListener("mousemove", (e) => {
    if (!tip.classList.contains("show")) return;
    place(e.clientX, e.clientY);
  });

  weeksEl.addEventListener("mouseleave", hide);
  const onScroll = () => {
    if (!weeksEl.isConnected) {
      tip.remove();
      window.removeEventListener("scroll", onScroll, true);
      return;
    }
    hide();
  };
  window.addEventListener("scroll", onScroll, true);
  ctx?.onUnmount?.(() => {
    tip.remove();
    window.removeEventListener("scroll", onScroll, true);
  });
}

export async function mount(root, ctx) {
  const data = await apiGet(`/usage?range=${range}&group=${group}`);
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const act = data.activity || null;
  const actMeta = act
    ? `近 ${act.spanDays || 365} 天 · 活跃 ${act.activeDays || 0} 天 · 累计 ${formatTokenCount(act.totalTokens)} Token · 预估 ¥${(act.totalCostCny || 0).toFixed(2)}`
    : "近 365 天";

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">用量</h1>
      <div class="actions">
        <div class="segmented">
          <button class="seg-btn ${range === "1d" ? "active" : ""}" data-ur="1d">今日</button>
          <button class="seg-btn ${range === "7d" ? "active" : ""}" data-ur="7d">近 7 天</button>
          <button class="seg-btn ${range === "30d" ? "active" : ""}" data-ur="30d">近 30 天</button>
        </div>
        <button class="btn" id="u-exp">导出 CSV</button>
      </div>
    </div>
    <div class="kpi-grid">
      <div class="card kpi-card"><div class="kpi-label">总 Token</div><div class="kpi-value">${formatTokenCount(data.totalTokens)}</div><div class="kpi-sub">输入 ${formatTokenCount(data.inputTokens)} · 输出 ${formatTokenCount(data.outputTokens)}</div></div>
      <div class="card kpi-card"><div class="kpi-label">缓存命中率</div><div class="kpi-value">${data.cacheHitPct}%</div><div class="kpi-sub">命中 ${formatTokenCount(data.cachedTokens)} Token</div></div>
      <div class="card kpi-card"><div class="kpi-label">预估费用</div><div class="kpi-value">¥${data.estimatedCostCny.toFixed(2)}</div><div class="kpi-sub">按公开 API 牌价预估 · USD/CNY ${data.fxRateUsdCny}</div></div>
      <div class="card kpi-card"><div class="kpi-label">请求次数</div><div class="kpi-value">${data.totalRequests}</div><div class="kpi-sub">统计范围 ${RANGE_LABELS[range] || range}${data.unroutedFailedRequests ? ` · 含 ${data.unroutedFailedRequests} 次未路由失败` : ""}</div></div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-head"><span>Token 活动</span><span class="heat-meta">${escHtml(actMeta)}</span></div>
      <div class="card-pad">${buildHeatmapHtml(act)}</div>
    </div>
    <div class="card" style="margin-bottom:16px;"><div class="card-head"><span>客户端占比</span></div>
      <div class="card-pad" style="display:flex;flex-direction:column;gap:10px;">
        ${data.clients.length ? data.clients.map((c) => `<div><div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px;"><span>${escHtml(c.name)}</span><span class="mono muted">${formatTokenCount(c.tokens)} · ${c.pct}%</span></div><div class="bar-track"><div class="bar-fill" style="width:${c.pct}%"></div></div></div>`).join("") : '<span class="muted">暂无用量数据</span>'}
      </div>
    </div>
    <div class="card"><div class="card-head"><span>消耗明细</span>
      <div class="segmented"><button class="seg-btn ${group === "channel" ? "active" : ""}" data-ug="channel">按渠道</button><button class="seg-btn ${group === "model" ? "active" : ""}" data-ug="model">按模型</button></div>
    </div><div class="table-wrap"><table>
      <thead><tr><th>${group === "channel" ? "渠道" : "模型"}</th><th>请求数</th><th>输入 Token</th><th>输出 Token</th><th>缓存 Token</th><th>缓存命中</th><th style="text-align:right;">预估费用</th></tr></thead>
      <tbody>${data.items.map((r) => `<tr><td class="mono" style="font-weight:600;">${escHtml(r.name)}</td><td class="mono muted">${r.reqs}</td><td class="mono muted">${r.inp.toLocaleString()}</td><td class="mono muted">${r.out.toLocaleString()}</td><td class="mono muted">${(r.cached || 0).toLocaleString()}</td><td class="mono muted">${r.cachePct}%</td><td class="mono" style="text-align:right;">${r.costCny === null ? "—" : "¥" + r.costCny.toFixed(4)}</td></tr>`).join("") || '<tr><td colspan="7" class="muted" style="text-align:center;padding:24px;">暂无记录</td></tr>'}</tbody>
    </table></div></div>`;

  attachHeatmapTooltip(root, act, ctx);
  root.querySelectorAll("[data-ur]").forEach((b) => b.addEventListener("click", () => { range = b.dataset.ur; mount(root, ctx); }));
  root.querySelectorAll("[data-ug]").forEach((b) => b.addEventListener("click", () => { group = b.dataset.ug; mount(root, ctx); }));
  root.querySelector("#u-exp").addEventListener("click", async () => {
    try {
      await downloadApiFile(`/usage/export?range=${range}`, `cortex-usage-${range}.csv`);
      ctx.toast("已开始导出 CSV");
    } catch (err) {
      ctx.toast(err?.message || "导出失败");
    }
  });
}
