import { apiGet } from "../api.js";
import { escHtml, formatRequestTime, formatTokens, modeLabel, renderPagerHtml } from "../format.js";

let search = "";
let modeFilter = "all";
const pager = { page: 1, size: 10 };

export async function mount(root, ctx) {
  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">请求日志</h1>
      <div class="actions">
        <input class="input" id="rq-q" placeholder="搜索客户端、路由或模型..." value="${escHtml(search)}" style="width:195px;">
        <div class="segmented">
          <button class="seg-btn ${modeFilter === "all" ? "active" : ""}" data-rm="all">全部</button>
          <button class="seg-btn ${modeFilter === "raw" ? "active" : ""}" data-rm="raw">纯透传</button>
          <button class="seg-btn ${modeFilter === "host" ? "active" : ""}" data-rm="host">托管执行</button>
          <button class="seg-btn ${modeFilter === "enhanced" ? "active" : ""}" data-rm="enhanced">智能兼容</button>
        </div>
      </div>
    </div>
    <div class="card" id="rq-card"><div class="muted" style="padding:24px;text-align:center;">加载中...</div></div>`;

  let loadSeq = 0;
  let searchTimer = null;
  ctx.onUnmount?.(() => { if (searchTimer) clearTimeout(searchTimer); });

  const openDetail = (r) => {
    const d = r.decision || {};
    const priv = (r.privacyHits || []).length ? r.privacyHits.map((h) => `${h.label} ×${h.count}`).join(" · ") : "未命中";
    ctx.openDrawer(`请求详情 · ${r.id}`, `<div class="kv-list">
      <div class="kv-row"><span class="kv-k">请求时间</span><span class="kv-v mono">${escHtml(new Date(r.ts).toLocaleString())}</span></div>
      <div class="kv-row"><span class="kv-k">客户端</span><span class="kv-v">${escHtml(r.client)}</span></div>
      <div class="kv-row"><span class="kv-k">路由 / 命中</span><span class="kv-v">${escHtml(r.route)} → ${escHtml(r.channel || "—")} / ${escHtml(r.model || "—")}</span></div>
      <div class="kv-row"><span class="kv-k">运行模式</span><span class="kv-v">${modeLabel(r.mode)}</span></div>
      <div class="kv-row"><span class="kv-k">思考映射</span><span class="kv-v">${escHtml(d.effortReq || "—")} → ${escHtml(d.effortResolved || "—")} (${escHtml(d.tier || "—")})</span></div>
      <div class="kv-row"><span class="kv-k">上下文 / 窗口</span><span class="kv-v">${formatTokens(d.estTokens)} / ${formatTokens(d.windowTokens)}</span></div>
      <div class="kv-row"><span class="kv-k">Token</span><span class="kv-v">${r.usage ? `${r.usage.promptTokens} / ${r.usage.completionTokens} / 缓存 ${r.usage.cachedTokens || 0}` : "—"}</span></div>
      <div class="kv-row"><span class="kv-k">隐私保护</span><span class="kv-v">${escHtml(priv)}</span></div>
      ${r.errorCode ? `<div class="kv-row"><span class="kv-k">错误码</span><span class="kv-v" style="color:var(--red);">${escHtml(r.errorCode)}</span></div>` : ""}
      ${d.errorMessage ? `<div class="kv-row" style="align-items:flex-start;"><span class="kv-k">错误信息</span><span class="kv-v mono" style="color:var(--red);font-size:11.5px;word-break:break-word;white-space:pre-wrap;text-align:left;">${escHtml(d.errorMessage)}</span></div>` : ""}
      ${Array.isArray(d.attempts) && d.attempts.length ? `<div class="kv-row" style="align-items:flex-start;"><span class="kv-k">尝试链路</span><div class="kv-v" style="display:flex;flex-direction:column;gap:6px;text-align:left;">${d.attempts.map((a) => `<div class="mono" style="font-size:11px;line-height:1.45;word-break:break-word;padding:6px 8px;border-radius:6px;background:var(--red-soft);color:var(--red);">${escHtml(a.channelName || a.channelId || "—")} / ${escHtml(a.model || "—")} · ${escHtml(a.statusCode)} ${escHtml(a.errorCode)} · ${escHtml(a.durationMs)}ms<br>${escHtml(a.errorMessage || "")}</div>`).join("")}</div></div>` : ""}
      ${r.status === "error" && Array.isArray(d.rejections) && d.rejections.length ? `<div class="kv-row" style="align-items:flex-start;"><span class="kv-k">路由拒绝</span><div class="kv-v" style="display:flex;flex-direction:column;gap:4px;text-align:left;">${d.rejections.map((x) => `<div class="mono muted" style="font-size:11px;line-height:1.4;word-break:break-word;">${escHtml(x.channelName || x.channelId || "—")} / ${escHtml(x.model || "—")}：${escHtml(x.reason || x.code || "")}</div>`).join("")}</div></div>` : ""}
      ${r.toolSummary?.cwd ? `<div class="kv-row"><span class="kv-k">托管执行目录</span><span class="kv-v">${escHtml(r.toolSummary.cwd)}</span></div>` : ""}
    </div>`, '<button class="btn btn-primary" id="rq-close">关闭</button>');
    document.getElementById("rq-close").onclick = ctx.closeDrawer;
  };

  const loadPage = async () => {
    const seq = ++loadSeq;
    const query = `/requests?limit=${pager.size}&page=${pager.page}&mode=${encodeURIComponent(modeFilter)}&search=${encodeURIComponent(search)}`;
    let data;
    try {
      data = await apiGet(query);
      if (!ctx.isCurrent() || seq !== loadSeq) return;

      const total = Math.max(0, Number(data.total ?? (data.items || []).length));
      const totalPages = Math.max(1, Math.ceil(total / pager.size));
      if (pager.page > totalPages) {
        pager.page = totalPages;
        data = await apiGet(`/requests?limit=${pager.size}&page=${pager.page}&mode=${encodeURIComponent(modeFilter)}&search=${encodeURIComponent(search)}`);
        if (!ctx.isCurrent() || seq !== loadSeq) return;
      }
    } catch (err) {
      if (!ctx.isCurrent() || seq !== loadSeq) return;
      const card = root.querySelector("#rq-card");
      if (card) {
        card.innerHTML = `<div class="muted" style="padding:24px;text-align:center;">加载请求日志失败：${escHtml(err?.message || String(err))}</div>`;
      }
      ctx.toast(err?.message || "加载请求日志失败");
      return;
    }

    const total = Math.max(0, Number(data.total ?? (data.items || []).length));
    const totalPages = Math.max(1, Math.ceil(total / pager.size));

    const items = data.items || [];
    const from = total > 0 && items.length > 0 ? (pager.page - 1) * pager.size + 1 : 0;
    const to = items.length > 0 ? from + items.length - 1 : 0;
    const pg = { items, total, page: pager.page, size: pager.size, totalPages, from, to };

    const card = root.querySelector("#rq-card");
    if (!card) return;
    card.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>时间</th><th>客户端</th><th>路由 / 模型</th><th>渠道</th><th>运行模式</th><th>思考档位</th><th>耗时</th><th>状态</th><th style="text-align:right;">操作</th></tr></thead>
      <tbody>${items.map((r) => {
        const d = r.decision || {};
        return `<tr class="clickable" data-rd="${escHtml(r.id)}">
          <td class="mono subtle" title="${escHtml(new Date(r.ts).toLocaleString())}">${escHtml(formatRequestTime(r.ts))}</td>
          <td>${escHtml(r.client)}</td>
          <td class="mono">${escHtml(r.route)} / ${escHtml(r.model || "—")}</td>
          <td>${escHtml(r.channel || "—")}</td>
          <td><span class="tag ${r.mode === "host" ? "blue" : r.mode === "enhanced" ? "green" : ""}">${modeLabel(r.mode)}</span></td>
          <td class="mono muted">${escHtml(d.effortReq || "—")} → ${escHtml(d.effortResolved || "—")}</td>
          <td class="mono muted">${(r.durationMs / 1000).toFixed(2)}s</td>
          <td>${r.status === "ok" ? '<span class="tag green">完成</span>' : '<span class="tag red">失败</span>'}</td>
          <td style="text-align:right;"><button class="btn btn-ghost btn-sm" data-rdb="${escHtml(r.id)}">详情</button></td>
        </tr>`;
      }).join("") || '<tr><td colspan="9" class="muted" style="text-align:center;padding:24px;">暂无请求记录</td></tr>'}</tbody>
    </table></div>${renderPagerHtml(pg, "requests")}`;

    card.querySelectorAll("[data-rd],[data-rdb]").forEach((el) => el.onclick = (e) => {
      e.stopPropagation();
      const r = items.find((x) => x.id === (el.dataset.rd || el.dataset.rdb));
      if (r) openDetail(r);
    });
    ctx.bindPager(card, pager, loadPage);
  };

  root.querySelector("#rq-q").addEventListener("input", (e) => {
    search = e.target.value;
    pager.page = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadPage, 220);
  });
  root.querySelectorAll("[data-rm]").forEach((b) => b.onclick = () => {
    modeFilter = b.dataset.rm;
    pager.page = 1;
    root.querySelectorAll("[data-rm]").forEach((btn) => btn.classList.toggle("active", btn === b));
    loadPage();
  });

  await loadPage();
}
