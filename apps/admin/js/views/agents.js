import { apiGet, apiPost } from "../api.js";
import { escHtml, formatTokens, modeLabel } from "../format.js";
import { brandIcon } from "../icons.js";

let selectedId = "opencode";

export async function mount(root, ctx) {
  const [cData, rData] = await Promise.all([apiGet("/clients"), apiGet("/routes")]);
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const clients = cData.items || [];
  const routes = (rData.items || []).filter((r) => r.enabled !== false);
  const port = cData.port || 3425;
  const agent = clients.find((a) => a.id === selectedId) || clients[0];
  if (!agent) {
    root.innerHTML = '<div class="page-header"><h1 class="page-title">客户端</h1></div><div class="card card-pad muted">暂无客户端配置</div>';
    return;
  }

  const renderRight = () => {
    if (!agent) return "";
    if (agent.mode === "gui") {
      const renderGuiRouteCard = (r) => {
        const ctxChip = r.effectiveContext
          ? `<button class="gui-meta-pill" data-copy="${escHtml(String(r.effectiveContext))}" title="点击复制精确值 ${escHtml(String(r.effectiveContext))}">${escHtml(formatTokens(r.effectiveContext))}</button>`
          : `<span class="subtle">—</span>`;
        const outChip = r.maxOutputTokens
          ? `<button class="gui-meta-pill" data-copy="${escHtml(String(r.maxOutputTokens))}" title="点击复制精确值 ${escHtml(String(r.maxOutputTokens))}">${escHtml(formatTokens(r.maxOutputTokens))}</button>`
          : `<span class="subtle">—</span>`;
        let effortHtml = `<span class="subtle">不支持思考</span>`;
        if (r.reasoning && Array.isArray(r.reasoningEfforts) && r.reasoningEfforts.length > 0) {
          const gears = r.supportsThinkingOff ? [...r.reasoningEfforts, "off"] : [...r.reasoningEfforts];
          effortHtml = gears
            .map(
              (g) =>
                `<button class="gui-meta-pill" data-copy="${escHtml(g)}" title="点击复制思考档位 ${escHtml(g)}">${escHtml(g)}</button>`,
            )
            .join("");
        } else if (r.reasoning) {
          effortHtml = `<span class="subtle">固定思考</span>`;
        }
        return `
          <div class="gui-route-card">
            <div class="gui-route-head">
              <button class="route-chip" data-copy="${escHtml(r.name)}" title="点击复制模型 ID"><span class="mono" style="color:var(--text);font-weight:500;">${escHtml(r.name)}</span></button>
              <span class="subtle" style="font-size:11px;">${modeLabel(r.toolPolicy)}</span>
            </div>
            <div class="gui-route-meta">
              <span class="gui-meta-item"><span class="subtle">输入上下文</span>${ctxChip}</span>
              <span class="gui-meta-item"><span class="subtle">最大输出</span>${outChip}</span>
              <span class="gui-meta-item"><span class="subtle">思考强度</span>${effortHtml}</span>
            </div>
          </div>`;
      };

      return `
        <div style="display:flex;align-items:center;gap:10px;">
          ${brandIcon(agent.id)}
          <div><div style="font-size:15px;font-weight:600;">${escHtml(agent.name)}</div><div class="subtle" style="font-size:12px;">${escHtml(agent.configPath)}</div></div>
        </div>
        <div class="field" style="margin:0;"><label class="field-label">接口地址 (Base URL)</label>
          <div class="copy-field-row"><span class="copy-field-val">http://127.0.0.1:${port}/v1</span><button class="btn btn-sm" data-copy="http://127.0.0.1:${port}/v1">复制</button></div>
        </div>
        <div class="field" style="margin:0;"><label class="field-label">API Key</label>
          <div class="copy-field-row"><span class="copy-field-val">${escHtml(agent.keyPrefix)}</span><button class="btn btn-sm" id="btn-copy-real">复制真实密钥</button></div>
        </div>
        <div class="field" style="margin:0;"><label class="field-label">思考参数名</label>
          <div class="copy-field-row"><span class="copy-field-val">reasoning_effort</span><button class="btn btn-sm" data-copy="reasoning_effort">复制</button></div>
          <div class="subtle" style="font-size:11.5px;margin-top:4px;">同时兼容 reasoning.effort 与 output_config.effort</div>
        </div>
        <div class="field" style="margin:0;"><label class="field-label">可用模型 ID 与自定义模型参数（点击任意值复制）</label>
          <div class="gui-route-list">${routes.map(renderGuiRouteCard).join("") || '<span class="subtle">请先在「路由」页新建路由</span>'}</div>
        </div>`;
    }

    const synced = agent.syncedRoutes || [];
    let controls = "";
    if (agent.mode === "multi") {
      controls = `
        <div class="field" style="margin:0;"><label class="field-label">同步到 ${escHtml(agent.name)} 的路由（可多选）</label>
          <div class="route-chips">${routes.map((r) => {
            const on = synced.includes(r.name);
            return `<button class="route-chip ${on ? "checked" : ""}" data-sync="${escHtml(r.name)}"><span class="route-chip-check">${on ? "✓" : ""}</span><span class="mono">${escHtml(r.name)}</span><span class="subtle" style="font-size:11px;">${modeLabel(r.toolPolicy)}</span></button>`;
          }).join("")}</div>
        </div>
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
          <label class="check-inline"><input type="checkbox" id="ag-def" ${agent.setAsDefault ? "checked" : ""}>同时设为默认模型</label>
          <select class="select" id="ag-pri" ${agent.setAsDefault ? "" : "disabled"}>${routes.map((r) => `<option value="${escHtml(r.name)}" ${agent.primaryRoute === r.name ? "selected" : ""}>${escHtml(r.name)}</option>`).join("")}</select>
        </div>`;
    } else if (agent.mode === "dual") {
      controls = `<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
        <div class="field" style="margin:0;"><label class="field-label">主力路由 (ANTHROPIC_MODEL)</label><select class="select" id="ag-pri" style="width:100%;">${routes.map((r) => `<option value="${escHtml(r.name)}" ${agent.primaryRoute === r.name ? "selected" : ""}>${escHtml(r.name)}</option>`).join("")}</select></div>
        <div class="field" style="margin:0;"><label class="field-label">快速路由 (SMALL_FAST)</label><select class="select" id="ag-fast" style="width:100%;">${routes.map((r) => `<option value="${escHtml(r.name)}" ${agent.fastRoute === r.name ? "selected" : ""}>${escHtml(r.name)}</option>`).join("")}</select></div>
      </div>`;
    } else {
      controls = `<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
        <label class="check-inline"><input type="checkbox" id="ag-def" ${agent.setAsDefault ? "checked" : ""}>同时切换默认 provider</label>
        <select class="select" id="ag-pri" ${agent.setAsDefault ? "" : "disabled"}>${routes.map((r) => `<option value="${escHtml(r.name)}" ${agent.primaryRoute === r.name ? "selected" : ""}>${escHtml(r.name)}</option>`).join("")}</select>
      </div>`;
    }

    return `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:10px;">
          ${brandIcon(agent.id)}
          <div><div style="font-size:15px;font-weight:600;">${escHtml(agent.name)}</div><div class="mono subtle">${escHtml(agent.configPath)}</div></div>
        </div>
        <div class="actions">
          ${agent.lastBackupPath ? `<button class="btn" id="btn-restore">恢复上次备份</button>` : ""}
          <button class="btn btn-primary" id="btn-write">写入本机</button>
        </div>
      </div>
      <div class="notice-strip"><span>增量合并写入 · 仅更新 cortex 节点，自动备份并保留已有其他 Provider / MCP / 插件配置；写入时注入真实密钥。</span></div>
      ${controls}
      <div id="ag-preview-box"></div>`;
  };

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">客户端</h1></div>
    <div class="agents-layout">
      <div class="card agent-list">
        ${clients.map((a) => `<button class="agent-item ${a.id === agent.id ? "active" : ""}" data-ag="${escHtml(a.id)}">
          <div class="agent-left">${brandIcon(a.id)}<div><div class="agent-name">${escHtml(a.name)}</div><div class="agent-proto">${escHtml(a.proto)}</div></div></div>
          <span class="dot ${a.connected ? "green" : "gray"}"></span>
        </button>`).join("")}
      </div>
      <div class="card card-pad" style="display:flex;flex-direction:column;gap:16px;">${renderRight()}</div>
    </div>`;

  root.querySelectorAll("[data-ag]").forEach((el) => el.addEventListener("click", () => { selectedId = el.dataset.ag; mount(root, ctx); }));
  root.querySelectorAll("[data-copy]").forEach((el) => el.addEventListener("click", () => ctx.copy(el.dataset.copy)));
  root.querySelector("#btn-copy-real")?.addEventListener("click", async () => {
    try {
      const r = agent.keyId
        ? await apiPost(`/keys/${agent.keyId}/reveal`)
        : await apiPost(`/clients/${agent.id}/ensure-key`);
      if (r.keyId) agent.keyId = r.keyId;
      ctx.copy(r.key);
    } catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-sync]").forEach((el) => el.addEventListener("click", () => {
    const name = el.dataset.sync;
    const set = new Set(agent.syncedRoutes || []);
    if (set.has(name)) { if (set.size > 1) set.delete(name); } else set.add(name);
    agent.syncedRoutes = [...set];
    el.classList.toggle("checked", set.has(name));
    el.querySelector(".route-chip-check").textContent = set.has(name) ? "✓" : "";
  }));
  root.querySelector("#ag-def")?.addEventListener("change", (e) => {
    agent.setAsDefault = e.target.checked;
    const pri = root.querySelector("#ag-pri");
    if (pri) pri.disabled = !agent.setAsDefault;
  });
  root.querySelector("#ag-pri")?.addEventListener("change", (e) => { agent.primaryRoute = e.target.value; });
  root.querySelector("#ag-fast")?.addEventListener("change", (e) => { agent.fastRoute = e.target.value; });

  root.querySelector("#btn-restore")?.addEventListener("click", async () => {
    try {
      const r = await apiPost(`/clients/${agent.id}/restore-backup`);
      ctx.toast(`已从备份恢复 ${r.targetPath}`);
    } catch (err) { ctx.toast(err.message); }
  });

  root.querySelector("#btn-write")?.addEventListener("click", async () => {
    const payload = {
      syncedRoutes: agent.syncedRoutes || routes.map((r) => r.name),
      primaryRoute: root.querySelector("#ag-pri")?.value || agent.primaryRoute,
      fastRoute: root.querySelector("#ag-fast")?.value || agent.fastRoute,
      setAsDefault: Boolean(root.querySelector("#ag-def")?.checked),
    };
    try {
      const pv = await apiPost(`/clients/${agent.id}/preview-write`, payload);
      ctx.openModal(`增量合并写入预览 · ${agent.name}`, `
        <div class="kv-list" style="margin-bottom:12px;">
          <div class="kv-row"><span class="kv-k">目标配置文件</span><span class="kv-v">${escHtml(pv.targetPath)}</span></div>
          <div class="kv-row"><span class="kv-k">自动备份路径</span><span class="kv-v">${escHtml(pv.backupPath)}</span></div>
        </div>
        ${pv.warnings?.length ? `<div class="notice-strip amber" style="margin-bottom:12px;"><div style="display:flex;flex-direction:column;gap:4px;">${pv.warnings.map((w) => `<span>${escHtml(w)}</span>`).join("")}</div></div>` : ""}
        <div class="diff-box"><div class="diff-title" style="color:var(--accent);">仅更新字段（写入时后端自动注入真实密钥）</div>
          ${pv.changedKeys.map((k) => `<div class="diff-item"><span class="tag blue">~</span>${escHtml(k)}</div>`).join("")}
        </div>
        <div class="diff-box" style="margin-bottom:12px;"><div class="diff-title" style="color:var(--green);">原样保留（绝不覆盖）</div>
          ${pv.preservedItems.map((k) => `<div class="diff-item"><span class="tag green">=</span>${escHtml(k)}</div>`).join("")}
        </div>
        <pre class="code-block" style="max-height:180px;">${escHtml(pv.previewText)}</pre>
      `, `<button class="btn" id="cw-no">取消</button><button class="btn btn-primary" id="cw-yes">确认合并写入</button>`);
      document.getElementById("cw-no").onclick = ctx.closeModal;
      document.getElementById("cw-yes").onclick = async () => {
        try {
          const wr = await apiPost(`/clients/${agent.id}/write-config`, payload);
          ctx.closeModal();
          ctx.toast(wr.warnings?.length ? `已增量合并写入 ${agent.name}（${wr.warnings[0]}）` : `已增量合并写入 ${agent.name}`);
          mount(root, ctx);
        } catch (err) { ctx.toast(err.message); }
      };
    } catch (err) { ctx.toast(err.message); }
  });
}
