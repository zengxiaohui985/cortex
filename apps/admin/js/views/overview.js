import { apiGet } from "../api.js";
import { escHtml, renderQuotaSummaryCell } from "../format.js";
import { brandIcon } from "../icons.js";

export async function mount(root, ctx, refreshTry = 0) {
  const data = await apiGet("/overview");
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const portEl = document.getElementById("brand-port");
  if (portEl) portEl.innerHTML = `<span class="dot green"></span>:${escHtml(data.port)}`;

  const series = data.hourlySeries?.length ? data.hourlySeries : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const max = Math.max(...series, 1);
  const pts = series.map((v, i) => `${(i / Math.max(1, series.length - 1)) * 560},${110 - (v / max) * 92}`).join(" ");
  const area = `0,120 ${pts} 560,120`;

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">概览</h1></div>
    <div class="kpi-grid">
      <div class="card kpi-card"><div class="kpi-label">今日请求</div><div class="kpi-value">${data.todayRequests}</div><div class="kpi-sub">本机实时统计</div></div>
      <div class="card kpi-card"><div class="kpi-label">真实成功率</div><div class="kpi-value">${data.successRate}%</div><div class="kpi-sub">失败 ${data.failedRequests} 次</div></div>
      <div class="card kpi-card"><div class="kpi-label">平均首字延迟</div><div class="kpi-value">${data.avgTtftMs ? data.avgTtftMs + "ms" : "—"}</div><div class="kpi-sub">仅统计成功首包</div></div>
      <div class="card kpi-card"><div class="kpi-label">在线渠道</div><div class="kpi-value">${data.onlineChannels} / ${data.totalEnabledChannels}</div><div class="kpi-sub">${data.cooldownChannels ? `${data.cooldownChannels} 个冷却中` : "全部正常"}</div></div>
    </div>
    <div class="grid-2">
      <div class="card">
        <div class="card-head"><span>近 12 小时请求量</span><span class="mono subtle">峰值 ${Math.max(...series)} req/h</span></div>
        <div class="card-pad">
          <svg viewBox="0 0 560 124" style="width:100%;height:152px;display:block;">
            <defs><linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--accent)" stop-opacity="0.18"/><stop offset="100%" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
            <polygon points="${area}" fill="url(#gArea)"/>
            <polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><span>渠道状态</span><button class="btn btn-ghost btn-sm" id="ov-go-ch">管理</button></div>
        <div class="table-wrap"><table><tbody>
          ${data.channels.length ? data.channels.map((c) => {
            const dotClass = !c.enabled || c.status === "offline" ? "gray" : c.status === "online" ? "green" : "amber";
            return `<tr>
              <td><span style="display:inline-flex;align-items:center;gap:8px;font-weight:500;">${brandIcon(c.catalogId, true)}<span class="dot ${dotClass}"></span>${escHtml(c.name)}</span></td>
              <td style="text-align:right;white-space:nowrap;">${renderQuotaSummaryCell(c.quota)}</td>
              <td class="mono muted" style="text-align:right;">${c.latency != null ? `${c.latency}ms` : "—"}</td>
            </tr>`;
          }).join("") : `<tr><td class="muted" style="text-align:center;padding:24px;">暂未添加渠道，请前往「渠道」页按需添加</td></tr>`}
        </tbody></table></div>
      </div>
    </div>`;

  root.querySelector("#ov-go-ch")?.addEventListener("click", () => ctx.navigate("channels"));
  if (data.pendingRefresh && refreshTry < 3) {
    const t = setTimeout(() => {
      if (ctx.isCurrent && !ctx.isCurrent()) return;
      if (document.querySelector("#modal-backdrop.open,#drawer-backdrop.open,.backdrop.open,.drawer-backdrop.open")) return;
      void mount(root, ctx, refreshTry + 1);
    }, 1800);
    ctx.onUnmount?.(() => clearTimeout(t));
  }
}
