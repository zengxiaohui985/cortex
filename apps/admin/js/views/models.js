import { apiDelete, apiGet, apiPost, apiPut } from "../api.js";
import { EFFORT_KEYS, EFFORT_LABELS, escHtml, formatTokens, paginate, renderPagerHtml } from "../format.js";

let search = "";
let chFilter = "all";
const pager = { page: 1, size: 10 };

function renderCell(cell, mode) {
  if (mode === "fixed") return '<span class="tag">fixed</span>';
  if (mode === "none") return '<span class="subtle">—</span>';
  if (!cell || !cell.value) return '<span class="subtle">—</span>';
  return `<span class="tag ${cell.exact ? "green" : "amber"} mono">${escHtml(cell.value)}</span>`;
}

function renderEffortRows(prefix, cells, words, readOnly) {
  return EFFORT_KEYS.map((k) => {
    const c = cells?.[k] || { value: null, exact: false };
    const input = words.length
      ? `<select class="select mono" data-${prefix}-v="${k}" ${readOnly ? "disabled" : ""}><option value="" ${!c.value ? "selected" : ""}>不使用（留空）</option>${words.map((w) => `<option value="${escHtml(w)}" ${c.value === w ? "selected" : ""}>${escHtml(w)}</option>`).join("")}</select>`
      : `<input class="input mono" data-${prefix}-v="${k}" placeholder="留空表示不使用" value="${escHtml(c.value || "")}" ${readOnly ? "disabled" : ""}>`;
    return `<div class="effort-grid"><span style="font-size:12px;font-weight:500;">${EFFORT_LABELS[k]}</span>${input}<select class="select" data-${prefix}-e="${k}" ${readOnly ? "disabled" : ""}><option value="exact" ${c.exact ? "selected" : ""}>原生（绿）</option><option value="fallback" ${!c.exact ? "selected" : ""}>候补（黄）</option></select></div>`;
  }).join("");
}

function autoMap(words, mode) {
  if (mode === "fixed") return { low: { value: null, exact: false }, medium: { value: null, exact: false }, high: { value: "fixed", exact: false }, max: { value: null, exact: false }, off: { value: null, exact: false } };
  if (mode === "none" || !words.length) return { low: { value: null, exact: false }, medium: { value: null, exact: false }, high: { value: null, exact: false }, max: { value: null, exact: false }, off: { value: null, exact: true } };
  const has = (w) => words.includes(w);
  const pick = (...cs) => { for (const c of cs) if (has(c)) return { value: c, exact: true }; return null; };
  const nonOff = words.filter((w) => w !== "none" && w !== "off");
  const lo = nonOff[0] || null; const hi = nonOff[nonOff.length - 1] || null;
  return {
    low: pick("low", "light", "minimal") || (lo ? { value: lo, exact: false } : { value: null, exact: false }),
    medium: pick("medium") || (has("high") ? { value: "high", exact: false } : (lo ? { value: lo, exact: false } : { value: null, exact: false })),
    high: pick("high") || (hi ? { value: hi, exact: false } : { value: null, exact: false }),
    max: pick("max", "xhigh", "extra_high") || (hi ? { value: hi, exact: false } : { value: null, exact: false }),
    off: pick("none", "off") || { value: null, exact: false },
  };
}

function renderModelBadges(m) {
  let html = "";
  if (m?.paidOnly) {
    html += `<span class="tag amber" style="margin-left:6px;font-family:inherit;font-weight:500;">${escHtml(m.paidLabel || "付费")}</span>`;
  }
  if (m?.creditBadge) {
    const cls = m.creditBadge === "免费" ? "green" : "";
    html += `<span class="tag ${cls} mono" style="margin-left:6px;font-weight:500;">${escHtml(m.creditBadge)}</span>`;
  }
  return html;
}

export async function mount(root, ctx) {
  const [mData, cData] = await Promise.all([apiGet("/models"), apiGet("/channels?lite=1")]);
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const models = mData.items || [];
  const channels = cData.items || [];
  const chName = (id) => channels.find((c) => c.id === id)?.name || id;

  const openAdd = async () => {
    if (!channels.length) { ctx.toast("请先在「渠道」页添加至少一个渠道"); return; }
    let selCh = channels[0].id;
    let catItems = [];
    let selModel = "";
    let draftCtx = ""; let draftOut = ""; let customId = ""; let customWords = "";
    let draftCells = {};
    let loading = true;
    let loadErr = "";
    let loadSeq = 0;

    const getSpec = () => {
      if (selModel === "__custom__") {
        const ws = customWords.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
        return { isManual: true, id: customId.trim(), contextTokens: draftCtx ? Number(draftCtx) : null, maxOutputTokens: draftOut ? Number(draftOut) : null, effortMode: ws.length ? "mapped" : "none", nativeWords: ws };
      }
      const f = catItems.find((x) => x.id === selModel);
      return f ? { isManual: false, ...f } : null;
    };

    const renderBody = () => {
      const bodyEl = document.getElementById("modal-body");
      if (!bodyEl) return;
      const isCustomCh = selCh.startsWith("openai:");
      const spec = loading ? null : getSpec();
      const exists = spec && !spec.isManual && models.some((m) => m.channelId === selCh && m.id === spec.id);
      const ro = spec && (spec.effortMode === "fixed" || spec.effortMode === "none") && !isCustomCh;
      const opts = loading
        ? '<option value="">正在拉取上游模型列表…</option>'
        : catItems.map((it) => {
            const ex = models.some((m) => m.channelId === selCh && m.id === it.id);
            const paidLabel = it.paidOnly ? ` [${it.paidLabel || "付费"}]` : "";
            const creditLabel = it.creditBadge ? ` (${it.creditBadge})` : "";
            return `<option value="${escHtml(it.id)}" ${selModel === it.id ? "selected" : ""} ${ex ? "disabled" : ""}>${escHtml(it.id)}${paidLabel}${creditLabel}${ex ? "（已添加）" : ""}</option>`;
          }).join("") + (isCustomCh ? `<option value="__custom__" ${selModel === "__custom__" ? "selected" : ""}>手动输入其他模型 ID...</option>` : "");

      bodyEl.innerHTML = `
        <div class="field">
          <label class="field-label">所属渠道（仅已添加渠道）</label>
          <select class="select" id="am-ch">${channels.map((c) => `<option value="${escHtml(c.id)}" ${c.id === selCh ? "selected" : ""}>${escHtml(c.name)}</option>`).join("")}</select>
        </div>
        <div class="field">
          <label class="field-label" style="display:flex;justify-content:space-between;align-items:center;"><span>模型 ID（自动拉取渠道列表）</span><button type="button" class="btn btn-ghost btn-sm" id="am-refresh" style="height:20px;padding:0 6px;font-size:11px;" ${loading ? "disabled" : ""}>${loading ? "拉取中…" : "刷新上游列表"}</button></label>
          <select class="select mono" id="am-ms" ${loading ? "disabled" : ""}>${opts || '<option value="">暂无可选模型</option>'}</select>
        </div>
        ${loadErr ? `<div class="notice-strip amber" style="margin-bottom:12px;"><span>拉取上游模型列表失败：${escHtml(loadErr)}</span></div>` : ""}
        ${loading ? '<div class="muted" style="font-size:12.5px;padding:10px 0;">正在拉取上游模型列表，请稍候…</div>' : ""}
        ${!loading && spec?.paidOnly ? `<div class="notice-strip amber" style="margin-bottom:12px;"><span>${escHtml(spec.paidHint || "该模型需要上游渠道付费/会员权限，免费账号调用可能失败。")}</span></div>` : ""}
        ${!loading && spec?.isManual ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
          <div class="field" style="margin:0;"><label class="field-label">自定义模型 ID</label><input class="input mono" id="am-cid" value="${escHtml(customId)}" placeholder="model-id"></div>
          <div class="field" style="margin:0;"><label class="field-label">上游思考词（逗号分隔）</label><input class="input mono" id="am-cw" value="${escHtml(customWords)}" placeholder="low, medium, high"></div>
        </div>` : ""}
        ${!loading && spec ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
          <div class="field" style="margin:0;"><label class="field-label">上下文窗口 (tokens)</label><input class="input mono" type="number" id="am-ctx" placeholder="留空表示未知" value="${escHtml(draftCtx)}"></div>
          <div class="field" style="margin:0;"><label class="field-label">最大输出 (tokens)</label><input class="input mono" type="number" id="am-out" placeholder="留空表示未知" value="${escHtml(draftOut)}"></div>
        </div>
        <div class="field" style="margin:0;"><label class="field-label">思考档位对应关系（已自动预填，可手动调整）</label>
          ${ro ? `<div class="notice-strip amber" style="margin-bottom:8px;"><span>${spec.effortMode === "fixed" ? "上游固定思考，出站不写参数。" : "非思考模型，无需映射。"}</span></div>` : ""}
          ${renderEffortRows("am", draftCells, spec.nativeWords || [], ro || exists)}
        </div>` : (!loading && !loadErr ? '<div class="muted" style="font-size:12.5px;">该渠道暂无可选模型</div>' : "")}`;

      const okBtn = document.getElementById("am-ok");
      if (okBtn) okBtn.disabled = loading || !spec || Boolean(exists);
      document.getElementById("am-ch").onchange = async (e) => { selCh = e.target.value; customId = ""; customWords = ""; await loadCat(selCh); };
      document.getElementById("am-refresh").onclick = async () => {
        const ok = await loadCat(selCh, true);
        if (ok) ctx.toast("已刷新上游模型列表");
      };
      document.getElementById("am-ms").onchange = (e) => {
        selModel = e.target.value;
        const sp = getSpec();
        draftCtx = sp?.contextTokens != null ? String(sp.contextTokens) : "";
        draftOut = sp?.maxOutputTokens != null ? String(sp.maxOutputTokens) : "";
        draftCells = sp ? autoMap(sp.nativeWords, sp.effortMode) : {};
        renderBody();
      };
      document.getElementById("am-cid")?.addEventListener("input", (e) => { customId = e.target.value; });
      document.getElementById("am-ctx")?.addEventListener("input", (e) => { draftCtx = e.target.value; });
      document.getElementById("am-out")?.addEventListener("input", (e) => { draftOut = e.target.value; });
      document.getElementById("am-cw")?.addEventListener("change", (e) => { customWords = e.target.value; const sp = getSpec(); draftCells = sp ? autoMap(sp.nativeWords, sp.effortMode) : {}; renderBody(); });
    };

    const loadCat = async (chId, refresh = false) => {
      const seq = ++loadSeq;
      catItems = [];
      selModel = "";
      draftCtx = "";
      draftOut = "";
      draftCells = {};
      loading = true;
      loadErr = "";
      renderBody();
      try {
        const r = await apiGet(`/channels/${encodeURIComponent(chId)}/catalog${refresh ? "?refresh=1" : ""}`);
        if (seq !== loadSeq) return false;
        catItems = r.items || [];
        const firstAvail = catItems.find((x) => !models.some((m) => m.channelId === chId && m.id === x.id));
        selModel = firstAvail ? firstAvail.id : (chId.startsWith("openai:") ? "__custom__" : (catItems[0]?.id || ""));
        const spec = getSpec();
        draftCtx = spec?.contextTokens != null ? String(spec.contextTokens) : "";
        draftOut = spec?.maxOutputTokens != null ? String(spec.maxOutputTokens) : "";
        draftCells = spec ? autoMap(spec.nativeWords, spec.effortMode) : {};
        loading = false;
        renderBody();
        return true;
      } catch (err) {
        if (seq !== loadSeq) return false;
        loading = false;
        loadErr = err?.message || String(err);
        renderBody();
        return false;
      }
    };

    ctx.openModal("添加模型", "", '<button class="btn" id="am-no">取消</button><button class="btn btn-primary" id="am-ok" disabled>添加模型</button>');
    document.getElementById("am-no").onclick = ctx.closeModal;
    document.getElementById("am-ok").onclick = async () => {
      const spec = getSpec();
      if (!spec || !spec.id) { ctx.toast("请选择或输入模型 ID"); return; }
      const cells = {};
      EFFORT_KEYS.forEach((k) => {
        const v = document.querySelector(`[data-am-v="${k}"]`)?.value.trim() || null;
        const ex = document.querySelector(`[data-am-e="${k}"]`)?.value === "exact";
        cells[k] = { value: v, exact: Boolean(v && ex) };
      });
      const cellWords = [...new Set(Object.values(cells).map((c) => c.value).filter(Boolean))];
      const nextMode =
        selCh.startsWith("openai:")
          ? (cellWords.length > 0 ? "mapped" : (spec.effortMode === "fixed" ? "fixed" : "none"))
          : spec.effortMode;
      const nextWords = (spec.nativeWords && spec.nativeWords.length) ? spec.nativeWords : cellWords;
      try {
        const r = await apiPost("/models", {
          channelId: selCh, id: spec.id,
          contextTokens: draftCtx ? Number(draftCtx) : null,
          maxOutputTokens: draftOut ? Number(draftOut) : null,
          effortMode: nextMode, nativeWords: nextWords, cells,
        });
        const notes = r?.clientSync?.syncedClients?.length ? `（已同步 ${r.clientSync.syncedClients.join(", ")}）` : "";
        ctx.closeModal(); ctx.toast(`已添加模型 ${spec.id}${notes}`); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    };
    await loadCat(selCh);
  };

  const openEdit = (m) => {
    const words = m.nativeWords || [];
    const ro = (m.effortMode === "fixed" || m.effortMode === "none") && !m.channelId.startsWith("openai:");
    ctx.openDrawer(`编辑模型映射 · ${m.id}`, `
      <div class="kv-list" style="margin-bottom:14px;"><div class="kv-row"><span class="kv-k">所属渠道</span><span class="kv-v">${escHtml(chName(m.channelId))}${renderModelBadges(m)}</span></div></div>
      ${m.paidOnly ? `<div class="notice-strip amber" style="margin-bottom:12px;"><span>${escHtml(m.paidHint || "该模型需要上游渠道付费/会员权限，免费账号调用可能失败。")}</span></div>` : ""}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
        <div class="field" style="margin:0;"><label class="field-label">上下文窗口 (tokens)</label><input class="input mono" type="number" id="me-ctx" placeholder="留空表示未知" value="${m.contextTokens || ""}"></div>
        <div class="field" style="margin:0;"><label class="field-label">最大输出 (tokens)</label><input class="input mono" type="number" id="me-out" placeholder="留空表示未知" value="${m.maxOutputTokens || ""}"></div>
      </div>
      <div class="field" style="margin:0;"><label class="field-label">思考档位对应关系（映射到上游真实词）</label>
        ${ro ? `<div class="notice-strip amber" style="margin-bottom:8px;"><span>${m.effortMode === "fixed" ? "上游固定思考，出站不写参数。" : "非思考模型，无需映射。"}</span></div>` : ""}
        ${renderEffortRows("me", m.cells, words, ro)}
      </div>
    `, '<button class="btn btn-danger" id="me-del" style="margin-right:auto;">删除</button><button class="btn" id="me-reset">恢复自动映射</button><button class="btn btn-primary" id="me-save">保存</button>');
    const syncSuffix = (r) => r?.clientSync?.syncedClients?.length ? `（已同步 ${r.clientSync.syncedClients.join(", ")}）` : "";
    document.getElementById("me-del").onclick = async () => {
      try {
        const r = await apiDelete(`/models/${encodeURIComponent(m.channelId)}/${encodeURIComponent(m.id)}`);
        ctx.closeDrawer(); ctx.toast(`已删除模型${syncSuffix(r)}`); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    };
    document.getElementById("me-reset").onclick = async () => {
      try {
        const r = await apiPost(`/models/${encodeURIComponent(m.channelId)}/${encodeURIComponent(m.id)}/autofill`);
        ctx.closeDrawer(); ctx.toast(`已恢复自动映射${syncSuffix(r)}`); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    };
    document.getElementById("me-save").onclick = async () => {
      const cells = {};
      EFFORT_KEYS.forEach((k) => {
        const v = document.querySelector(`[data-me-v="${k}"]`)?.value.trim() || null;
        const ex = document.querySelector(`[data-me-e="${k}"]`)?.value === "exact";
        cells[k] = { value: v, exact: Boolean(v && ex) };
      });
      const cv = document.getElementById("me-ctx").value.trim();
      const ov = document.getElementById("me-out").value.trim();
      const hasAnyEffort = Object.values(cells).some((c) => Boolean(c.value));
      const nextEffortMode = m.channelId.startsWith("openai:")
        ? (hasAnyEffort ? "mapped" : "none")
        : undefined;
      try {
        const r = await apiPut(`/models/${encodeURIComponent(m.channelId)}/${encodeURIComponent(m.id)}`, {
          contextTokens: cv ? Number(cv) : null,
          maxOutputTokens: ov ? Number(ov) : null,
          ...(ro ? {} : { cells, ...(nextEffortMode ? { effortMode: nextEffortMode } : {}) }),
        });
        ctx.closeDrawer(); ctx.toast(`已保存模型映射${syncSuffix(r)}`); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    };
  };

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">模型</h1>
      <div class="actions">
        <input class="input" id="m-q" placeholder="搜索模型..." value="${escHtml(search)}" style="width:180px;">
        <select class="select" id="m-cf"><option value="all" ${chFilter === "all" ? "selected" : ""}>全部渠道</option>${channels.map((c) => `<option value="${escHtml(c.id)}" ${chFilter === c.id ? "selected" : ""}>${escHtml(c.name)}</option>`).join("")}</select>
        <button class="btn btn-primary" id="m-add">添加模型</button>
      </div>
    </div>
    <div class="card" id="m-card"></div>`;

  const renderTable = () => {
    const q = search.trim().toLowerCase();
    const filtered = models.filter((m) => (chFilter === "all" || m.channelId === chFilter) && (!q || m.id.toLowerCase().includes(q)));
    const pg = paginate(filtered, pager);
    const card = root.querySelector("#m-card");
    if (!card) return;
    card.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>模型 ID</th><th>渠道</th><th>上下文</th><th>low</th><th>medium</th><th>high</th><th>max</th><th>关闭思考</th><th style="text-align:right;">操作</th></tr></thead>
      <tbody>${pg.items.map((m, i) => `<tr class="clickable" data-me="${i}">
        <td class="mono" style="font-weight:600;">${escHtml(m.id)}${renderModelBadges(m)}</td><td>${escHtml(chName(m.channelId))}</td><td class="mono muted">${formatTokens(m.contextTokens)}</td>
        <td>${renderCell(m.cells?.low, m.effortMode)}</td><td>${renderCell(m.cells?.medium, m.effortMode)}</td><td>${renderCell(m.cells?.high, m.effortMode)}</td><td>${renderCell(m.cells?.max, m.effortMode)}</td><td>${renderCell(m.cells?.off, m.effortMode === "fixed" ? "fixed" : "mapped")}</td>
        <td style="text-align:right;"><button class="btn btn-ghost btn-sm" data-meb="${i}">编辑</button></td>
      </tr>`).join("") || '<tr><td colspan="9" class="muted" style="text-align:center;padding:24px;">暂未添加模型，点击右上角「添加模型」</td></tr>'}</tbody>
    </table></div>${renderPagerHtml(pg, "models")}`;
    card.querySelectorAll("[data-me],[data-meb]").forEach((el) => el.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = Number(el.dataset.me ?? el.dataset.meb);
      const m = pg.items[idx];
      if (m) openEdit(m);
    }));
    ctx.bindPager(card, pager, renderTable);
  };

  renderTable();
  root.querySelector("#m-q").addEventListener("input", (e) => { search = e.target.value; pager.page = 1; renderTable(); });
  root.querySelector("#m-cf").addEventListener("change", (e) => { chFilter = e.target.value; pager.page = 1; renderTable(); });
  root.querySelector("#m-add").onclick = openAdd;
}
