import { apiDelete, apiGet, apiPost, apiPut } from "../api.js";
import { escHtml, formatTokens, modeLabel, paginate, renderPagerHtml, STRAT_LABELS } from "../format.js";

let search = "";
let modeFilter = "all";
const pager = { page: 1, size: 10 };

export async function mount(root, ctx) {
  const [rData, cData, mData] = await Promise.all([apiGet("/routes"), apiGet("/channels?lite=1"), apiGet("/models")]);
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const routes = rData.items || [];
  const channels = cData.items || [];
  const models = mData.items || [];

  const policyColor = { host: "blue", raw: "", enhanced: "green" };

  const openEditor = (existing) => {
    if (!channels.length) { ctx.toast("请先在「渠道」页添加至少一个渠道"); return; }
    const isEdit = Boolean(existing);
    const closeSurface = () => (isEdit ? ctx.closeDrawer() : ctx.closeModal());
    const modelsFor = (chId) => models.filter((m) => m.channelId === chId);
    const draft = isEdit
      ? { name: existing.name, strategy: existing.strategy, toolPolicy: existing.toolPolicy, targets: existing.targets.map((t) => ({ ...t })) }
      : { name: "", strategy: "smart", toolPolicy: "enhanced", targets: [{ channelId: channels[0].id, model: modelsFor(channels[0].id)[0]?.id || "", effort: "high" }] };

    const renderTargets = () => {
      const wrap = document.getElementById("dr-targets");
      if (!wrap) return;
      const modeVal = document.getElementById("dr-mode")?.value || draft.toolPolicy;
      wrap.innerHTML = draft.targets.map((t, idx) => {
        const ch = channels.find((c) => c.id === t.channelId);
        const ms = ch ? modelsFor(t.channelId) : [];
        const modelValid = Boolean(ch && ms.some((x) => x.id === t.model));
        if (ch && ms.length && !t.model) t.model = ms[0].id;
        const mod = ms.find((x) => x.id === t.model);
        const warnParts = [];
        if (!ch) {
          warnParts.push(`渠道「${t.channelId}」已被移除，请重新选择渠道与模型`);
        } else if (!modelValid) {
          warnParts.push(
            t.model
              ? `模型「${t.model}」已从该渠道移除，请重新选择有效模型`
              : `该渠道暂无已添加模型，请先在「模型」页添加`,
          );
        }
        if (modeVal === "host" && ch && !ch.hostExec) {
          warnParts.push(`「${ch.name}」不支持托管执行 (hostExec)`);
        }
        if (modeVal === "raw" && mod) {
          if (mod.effortMode === "fixed") {
            warnParts.push("纯透传拒绝固定思考 (fixed) 模型");
          } else if (mod.effortMode === "mapped" || mod.effortMode === "modelSuffix") {
            const cell = mod.cells?.[t.effort];
            if (!cell || cell.value === null) warnParts.push(`当前思考档位「${t.effort}」未配置映射`);
            else if (!cell.exact) warnParts.push(`纯透传模式下「${t.effort}」为候补映射，请求将被拒绝`);
          } else if (mod.effortMode === "none" && t.effort !== "off") {
            warnParts.push("非思考模型仅支持「关闭思考 (off)」");
          }
        }
        const warnHtml = warnParts.length
          ? `<div style="margin:4px 0 2px 26px;font-size:11px;color:var(--amber);">${escHtml(warnParts.join("；"))}</div>`
          : "";
        const chOpts = `${!ch ? `<option value="${escHtml(t.channelId)}" selected>已移除渠道 (${escHtml(t.channelId)})</option>` : ""}${channels.map((c) => `<option value="${escHtml(c.id)}" ${c.id === t.channelId ? "selected" : ""}>${escHtml(c.name)}</option>`).join("")}`;
        const modelOpts = `${!modelValid && t.model ? `<option value="" selected>已移除模型 (${escHtml(t.model)})</option>` : ""}${ms.length ? ms.map((m) => `<option value="${escHtml(m.id)}" ${m.id === t.model ? "selected" : ""}>${escHtml(m.id)}</option>`).join("") : (!t.model ? '<option value="">（无已添加模型）</option>' : "")}`;
        return `<div class="target-wrap"><div class="target-row">
          <span class="target-idx">${idx + 1}</span>
          <select class="select" data-tc="${idx}">${chOpts}</select>
          <select class="select mono" data-tm="${idx}">${modelOpts}</select>
          <select class="select" data-te="${idx}">
            <option value="low" ${t.effort === "low" ? "selected" : ""}>low</option>
            <option value="medium" ${t.effort === "medium" ? "selected" : ""}>medium</option>
            <option value="high" ${t.effort === "high" ? "selected" : ""}>high</option>
            <option value="max" ${t.effort === "max" ? "selected" : ""}>max</option>
            <option value="off" ${t.effort === "off" ? "selected" : ""}>关闭思考</option>
          </select>
          <div class="target-ops">
            <button class="icon-btn" data-up="${idx}">↑</button>
            <button class="icon-btn" data-dn="${idx}">↓</button>
            <button class="icon-btn" data-rm="${idx}">✕</button>
          </div>
        </div>${warnHtml}</div>`;
      }).join("");
      wrap.querySelectorAll("[data-tc]").forEach((s) => s.addEventListener("change", (e) => {
        const i = Number(s.dataset.tc); draft.targets[i].channelId = e.target.value; draft.targets[i].model = modelsFor(e.target.value)[0]?.id || ""; renderTargets();
      }));
      wrap.querySelectorAll("[data-tm]").forEach((s) => s.addEventListener("change", (e) => { draft.targets[Number(s.dataset.tm)].model = e.target.value; renderTargets(); }));
      wrap.querySelectorAll("[data-te]").forEach((s) => s.addEventListener("change", (e) => { draft.targets[Number(s.dataset.te)].effort = e.target.value; renderTargets(); }));
      wrap.querySelectorAll("[data-up]").forEach((b) => b.addEventListener("click", () => { const i = Number(b.dataset.up); if (i > 0) { [draft.targets[i - 1], draft.targets[i]] = [draft.targets[i], draft.targets[i - 1]]; renderTargets(); } }));
      wrap.querySelectorAll("[data-dn]").forEach((b) => b.addEventListener("click", () => { const i = Number(b.dataset.dn); if (i < draft.targets.length - 1) { [draft.targets[i], draft.targets[i + 1]] = [draft.targets[i + 1], draft.targets[i]]; renderTargets(); } }));
      wrap.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", () => { if (draft.targets.length > 1) { draft.targets.splice(Number(b.dataset.rm), 1); renderTargets(); } }));
    };

    const title = isEdit ? `编辑路由 · ${existing.name}` : "新建路由";
    const bodyHtml = `
      <div class="field"><label class="field-label">路由名称</label><input class="input mono" id="dr-name" value="${escHtml(draft.name)}" placeholder="daily-code"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div class="field"><label class="field-label">调度策略</label>
          <select class="select" id="dr-strat"><option value="smart" ${draft.strategy === "smart" ? "selected" : ""}>智能综合</option><option value="order" ${draft.strategy === "order" ? "selected" : ""}>顺序故障转移</option></select>
        </div>
        <div class="field"><label class="field-label">运行模式</label>
          <select class="select" id="dr-mode"><option value="raw" ${draft.toolPolicy === "raw" ? "selected" : ""}>纯透传</option><option value="host" ${draft.toolPolicy === "host" ? "selected" : ""}>托管执行</option><option value="enhanced" ${draft.toolPolicy === "enhanced" ? "selected" : ""}>智能兼容</option></select>
        </div>
      </div>
      <div class="field" style="margin-bottom:0;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;"><label class="field-label" style="margin:0;">候选渠道与模型（固定思考档位）</label><button class="btn btn-sm" id="dr-add">+ 添加候选</button></div>
        <div class="target-list" id="dr-targets"></div>
      </div>
    `;
    const footHtml = `${isEdit ? '<button class="btn btn-danger" id="dr-del" style="margin-right:auto;">删除</button>' : ""}<button class="btn" id="dr-no">取消</button><button class="btn btn-primary" id="dr-save">${isEdit ? "保存" : "创建"}</button>`;
    if (isEdit) ctx.openDrawer(title, bodyHtml, footHtml);
    else ctx.openModal(title, bodyHtml, footHtml);

    renderTargets();
    document.getElementById("dr-mode")?.addEventListener("change", renderTargets);
    document.getElementById("dr-add").onclick = () => { const c = channels[draft.targets.length % channels.length]; draft.targets.push({ channelId: c.id, model: modelsFor(c.id)[0]?.id || "", effort: "high" }); renderTargets(); };
    document.getElementById("dr-no").onclick = closeSurface;
    const formatSyncToast = (base, sync) => {
      if (!sync) return base;
      const notes = [];
      if (sync.syncedClients?.length) notes.push(`已同步 ${sync.syncedClients.join(", ")}`);
      if (sync.warnings?.length) notes.push(sync.warnings[0]);
      if (sync.errors?.length) notes.push(`同步失败: ${sync.errors[0]}`);
      return notes.length ? `${base}（${notes.join("；")}）` : base;
    };
    document.getElementById("dr-del")?.addEventListener("click", async () => {
      try {
        const r = await apiDelete(`/routes/${encodeURIComponent(existing.name)}`);
        closeSurface(); ctx.toast(formatSyncToast("已删除路由", r?.clientSync)); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    });
    document.getElementById("dr-save").onclick = async () => {
      const name = document.getElementById("dr-name").value.trim();
      if (!name) { ctx.toast("请输入路由名称"); return; }
      for (let i = 0; i < draft.targets.length; i += 1) {
        const t = draft.targets[i];
        const ch = channels.find((c) => c.id === t.channelId);
        if (!ch) { ctx.toast(`候选 #${i + 1} 指向已移除的渠道，请重新选择`); return; }
        const ms = modelsFor(t.channelId);
        if (!t.model || !ms.some((m) => m.id === t.model)) {
          ctx.toast(`候选 #${i + 1} 请选择有效的已添加模型`);
          return;
        }
      }
      const body = { name, strategy: document.getElementById("dr-strat").value, toolPolicy: document.getElementById("dr-mode").value, targets: draft.targets, enabled: isEdit ? Boolean(existing.enabled) : true };
      try {
        const r = isEdit ? await apiPut(`/routes/${encodeURIComponent(existing.name)}`, body) : await apiPost("/routes", body);
        closeSurface(); ctx.toast(formatSyncToast("已保存路由", r?.clientSync)); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    };
  };

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">路由</h1>
      <div class="actions">
        <input class="input" id="r-q" placeholder="搜索路由..." value="${escHtml(search)}" style="width:170px;">
        <select class="select" id="r-m"><option value="all" ${modeFilter === "all" ? "selected" : ""}>全部模式</option><option value="raw" ${modeFilter === "raw" ? "selected" : ""}>纯透传</option><option value="host" ${modeFilter === "host" ? "selected" : ""}>托管执行</option><option value="enhanced" ${modeFilter === "enhanced" ? "selected" : ""}>智能兼容</option></select>
        <button class="btn btn-primary" id="r-add">新建路由</button>
      </div>
    </div>
    <div class="card" id="r-card"></div>`;

  const renderTable = () => {
    const q = search.trim().toLowerCase();
    const filtered = routes.filter((r) => (modeFilter === "all" || r.toolPolicy === modeFilter) && (!q || r.name.toLowerCase().includes(q)));
    const pg = paginate(filtered, pager);
    const card = root.querySelector("#r-card");
    if (!card) return;
    card.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>路由名</th><th>调度策略</th><th>运行模式</th><th>候选渠道 / 模型</th><th>有效上下文</th><th>启用</th><th style="text-align:right;">操作</th></tr></thead>
      <tbody>${pg.items.map((r) => `<tr class="clickable" data-ed="${escHtml(r.name)}">
        <td class="mono" style="font-weight:600;">${escHtml(r.name)}</td>
        <td>${STRAT_LABELS[r.strategy] || r.strategy}</td>
        <td><span class="tag ${policyColor[r.toolPolicy] || ""}">${modeLabel(r.toolPolicy)}</span></td>
        <td class="mono muted" style="font-size:12px;">${escHtml(r.targets.map((t) => `${channels.find((c) => c.id === t.channelId)?.name || t.channelId}/${t.model} (${t.effort === "off" ? "关思考" : t.effort})`).join(" → "))}</td>
        <td class="mono muted">${formatTokens(r.effectiveContext)}</td>
        <td><button class="switch ${r.enabled ? "on" : ""}" data-tg="${escHtml(r.name)}"></button></td>
        <td style="text-align:right;"><button class="btn btn-ghost btn-sm" data-edb="${escHtml(r.name)}">编辑</button></td>
      </tr>`).join("") || '<tr><td colspan="7" class="muted" style="text-align:center;padding:24px;">暂无路由，点击右上角「新建路由」</td></tr>'}</tbody>
    </table></div>${renderPagerHtml(pg, "routes")}`;
    card.querySelectorAll("[data-tg]").forEach((b) => b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const r = routes.find((x) => x.name === b.dataset.tg);
      if (r) {
        try {
          await apiPut(`/routes/${encodeURIComponent(r.name)}`, { enabled: !r.enabled });
          r.enabled = !r.enabled;
          renderTable();
        } catch (err) { ctx.toast(err.message); }
      }
    }));
    card.querySelectorAll("[data-ed],[data-edb]").forEach((el) => el.addEventListener("click", (e) => {
      e.stopPropagation();
      const r = routes.find((x) => x.name === (el.dataset.ed || el.dataset.edb));
      if (r) openEditor(r);
    }));
    ctx.bindPager(card, pager, renderTable);
  };

  renderTable();
  root.querySelector("#r-q").addEventListener("input", (e) => { search = e.target.value; pager.page = 1; renderTable(); });
  root.querySelector("#r-m").addEventListener("change", (e) => { modeFilter = e.target.value; pager.page = 1; renderTable(); });
  root.querySelector("#r-add").addEventListener("click", () => openEditor(null));
}
