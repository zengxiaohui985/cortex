import { apiDelete, apiGet, apiPost, apiPut } from "../api.js";
import { escHtml, renderQuotaBlock } from "../format.js";
import { brandIcon } from "../icons.js";

function safeAuthUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch {
    return "";
  }
}

function formatNextCheckin(ms) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value || "00";
  return `${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

export async function mount(root, ctx, refreshTry = 0) {
  const data = await apiGet("/channels");
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const channels = data.items || [];
  const catalog = data.catalog || [];

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">渠道</h1>
      <div class="actions"><button class="btn" id="ch-probe-all">全部探测</button><button class="btn btn-primary" id="ch-add">添加渠道</button></div>
    </div>
    <div class="grid-3">
      ${channels.length ? channels.map((c) => {
        const dot = !c.enabled || c.status === "offline" ? "gray" : c.status === "online" ? "green" : "amber";
        let ci = "";
        if (c.checkinMode === "auto") {
          const tag = c.checkinStatus === "done"
            ? `<span class="tag green">已签到 ${escHtml(c.checkinReward)}</span>`
            : c.checkinStatus === "failed"
              ? `<span class="tag red">签到失败</span>`
              : `<span class="tag amber">待签到</span>`;
          const nextLine = c.enabled && c.autoCheckin && c.nextCheckinAt && c.quota?.label !== "待接入"
            ? `<div class="ch-checkin-next">下次自动签到 · ${escHtml(formatNextCheckin(c.nextCheckinAt))}</div>`
            : "";
          ci = `<div class="ch-checkin"><div class="ch-checkin-row">${tag}<div class="ch-checkin-right"><label class="check-inline" style="font-size:11.5px;gap:5px;"><button class="switch sm ${c.autoCheckin ? "on" : ""}" data-aci="${escHtml(c.id)}"></button>自动</label><button class="btn btn-sm" data-ci="${escHtml(c.id)}">${c.checkinStatus === "done" ? "复查" : "立即签到"}</button></div></div>${nextLine}</div>`;
        } else if (c.checkinMode === "desktop_launch_only") {
          const tag = c.checkinStatus === "launched"
            ? `<span class="tag blue">${escHtml(c.checkinReward || "已唤起桌面端")}</span>`
            : c.checkinStatus === "failed"
              ? `<span class="tag amber">唤起失败</span>`
              : `<span class="tag">桌面端签到</span>`;
          const nextLine = c.enabled && c.autoCheckin && c.nextCheckinAt
            ? `<div class="ch-checkin-next">下次自动唤起 · ${escHtml(formatNextCheckin(c.nextCheckinAt))}</div>`
            : "";
          ci = `<div class="ch-checkin"><div class="ch-checkin-row">${tag}<div class="ch-checkin-right"><label class="check-inline" style="font-size:11.5px;gap:5px;"><button class="switch sm ${c.autoCheckin ? "on" : ""}" data-aci="${escHtml(c.id)}"></button>自动</label><button class="btn btn-sm" data-launch="${escHtml(c.id)}">唤起桌面端</button></div></div>${nextLine}</div>`;
        }
        return `<div class="card ch-card">
          <div><div class="ch-top"><div class="ch-title-wrap">${brandIcon(c.catalogId, true)}<span class="ch-title">${escHtml(c.name)}</span><span class="dot ${dot}"></span></div><button class="switch ${c.enabled ? "on" : ""}" data-tg="${escHtml(c.id)}"></button></div><div class="ch-account" style="margin-top:4px;padding-left:28px;">${escHtml(c.account)}</div></div>
          ${c.status === "cooldown" ? `<div class="ch-cooldown"><span>冷却中 · ${escHtml(c.cooldownReason)}（余 ${c.cooldownLeftSec}s）</span><button class="btn btn-sm" data-cd="${escHtml(c.id)}" style="height:22px;padding:0 7px;font-size:11px;">解除冷却</button></div>` : ""}
          ${renderQuotaBlock(c.quota)}
          <div class="ch-metrics"><div><div class="ch-m-label">延迟</div><div class="ch-m-val">${c.latency != null ? `${c.latency}ms` : "—"}</div></div><div><div class="ch-m-label">成功率</div><div class="ch-m-val">${c.successRate != null ? `${c.successRate}%` : "—"}</div></div><div><div class="ch-m-label">模型数</div><div class="ch-m-val">${c.modelCount}</div></div></div>
          ${ci}
          <div class="ch-foot"><button class="btn btn-sm" data-probe="${escHtml(c.id)}">探测</button><button class="btn btn-ghost btn-sm" data-cfg="${escHtml(c.id)}">配置</button></div>
        </div>`;
      }).join("") : `<div class="card card-pad muted" style="grid-column:1/-1;text-align:center;">暂未添加渠道，点击右上角「添加渠道」</div>`}
    </div>`;

  root.querySelector("#ch-probe-all").onclick = async () => {
    try { await apiPost("/channels/probe"); ctx.toast("全部渠道探测完成"); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  };
  root.querySelector("#ch-add").onclick = () => {
    ctx.openModal("添加渠道", `<div class="provider-grid">${catalog.map((p) => {
      const added = p.singleton && channels.some((c) => c.catalogId === p.id);
      return `<button class="provider-tile" data-pick="${escHtml(p.id)}" ${added ? "disabled" : ""}><div class="provider-tile-left">${brandIcon(p.id, true)}<div><div class="provider-tile-name">${escHtml(p.name)}</div><div class="provider-tile-type">${escHtml(p.family)}</div></div></div>${added ? '<span class="tag">已添加</span>' : ""}</button>`;
    }).join("")}</div>`, `<button class="btn" id="ca-no">关闭</button>`);
    document.getElementById("ca-no").onclick = ctx.closeModal;
    document.querySelectorAll("[data-pick]").forEach((btn) => btn.addEventListener("click", async () => {
      const id = btn.dataset.pick;
      if (id === "openai-custom") {
        ctx.openModal("添加自定义 OpenAI 渠道", `
          <div class="field"><label class="field-label">实例名称（例如: deepseek）</label><input class="input mono" id="oa-n" placeholder="deepseek"></div>
          <div class="field"><label class="field-label">Base URL（禁止指向本机网关端口）</label><input class="input mono" id="oa-u" placeholder="https://api.deepseek.com/v1"></div>
          <div class="field"><label class="field-label">API Key（存入 SecretStore）</label><input class="input mono" type="password" id="oa-k" placeholder="sk-..."></div>
          <div class="field" style="margin:0;"><label class="field-label">思考参数字段路径</label><input class="input mono" id="oa-e" value="reasoning_effort"></div>
        `, `<button class="btn" id="oa-no">取消</button><button class="btn btn-primary" id="oa-ok">添加</button>`);
        document.getElementById("oa-no").onclick = ctx.closeModal;
        document.getElementById("oa-ok").onclick = async () => {
          try {
            await apiPost("/channels", { catalogId: "openai-custom", name: document.getElementById("oa-n").value, baseUrl: document.getElementById("oa-u").value, apiKey: document.getElementById("oa-k").value, effortFieldPath: document.getElementById("oa-e").value });
            ctx.closeModal(); ctx.toast("已添加自定义 OpenAI 渠道"); mount(root, ctx);
          } catch (err) { ctx.toast(err.message); }
        };
        return;
      }
      try {
        await apiPost("/channels", { catalogId: id });
        ctx.closeModal(); ctx.toast("已添加渠道"); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    }));
  };

  root.querySelectorAll("[data-tg]").forEach((b) => b.onclick = async () => {
    const c = channels.find((x) => x.id === b.dataset.tg);
    try { await apiPut(`/channels/${encodeURIComponent(c.id)}/settings`, { enabled: !c.enabled }); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-aci]").forEach((b) => b.onclick = async () => {
    const c = channels.find((x) => x.id === b.dataset.aci);
    try { await apiPut(`/channels/${encodeURIComponent(c.id)}/settings`, { autoCheckin: !c.autoCheckin }); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-ci]").forEach((b) => b.onclick = async () => {
    try {
      const r = await apiPost(`/channels/${encodeURIComponent(b.dataset.ci)}/checkin`, { action: "claim" });
      const oc = r?.outcome;
      if (oc?.status === "failed") {
        const reason = oc.detail?.error || oc.detail?.message || oc.detail?.reason || "请检查登录状态";
        ctx.toast(`签到失败：${reason}`);
      } else if (oc?.status === "claimed") {
        ctx.toast(oc.earnedPoints ? `签到成功 +${oc.earnedPoints}` : "签到已完成");
      } else {
        ctx.toast("已更新签到状态");
      }
      mount(root, ctx);
    } catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-launch]").forEach((b) => b.onclick = () => {
    const id = b.dataset.launch;
    ctx.openModal("唤起 PhanthyWork 桌面端", `<div class="notice-strip amber"><span>手动唤起仅打开 PhanthyWork 桌面端，不会自动关闭；若开启卡片上的「自动」开关，则每天定时在未运行时后台静默拉起 60 秒后自动关闭（已在运行时自动跳过，不影响正在使用的窗口）。</span></div>`, `<button class="btn" id="ph-no">取消</button><button class="btn btn-primary" id="ph-ok">确认唤起</button>`);
    document.getElementById("ph-no").onclick = ctx.closeModal;
    document.getElementById("ph-ok").onclick = async () => {
      try {
        const r = await apiPost(`/channels/${encodeURIComponent(id)}/checkin`, { action: "claim", confirmDesktopLaunch: true });
        ctx.closeModal();
        const oc = r?.outcome;
        if (oc?.status === "failed") {
          ctx.toast(`唤起失败：${oc.detail?.detail || oc.detail?.error || "未找到桌面端"}`);
        } else if (oc?.status === "already_running_desktop") {
          ctx.toast("桌面端已在运行");
        } else {
          ctx.toast("已唤起桌面端");
        }
        mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    };
  });
  root.querySelectorAll("[data-cd]").forEach((b) => b.onclick = async () => {
    try { await apiDelete(`/cooldowns/${encodeURIComponent(b.dataset.cd)}`); ctx.toast("已解除冷却"); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-probe]").forEach((b) => b.onclick = async () => {
    try {
      const r = await apiPost("/channels/probe", { channelId: b.dataset.probe });
      const item = r.results?.[0];
      ctx.toast(item?.ok ? `探测正常 · ${item.latencyMs}ms` : `探测失败: ${item?.message || ""}`);
    } catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-cfg]").forEach((b) => b.onclick = () => {
    const c = channels.find((x) => x.id === b.dataset.cfg);
    let pollTimer = null;
    const stopPoll = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
    ctx.onUnmount?.(stopPoll);
    const EXTRA_SECTION_HANDLERS = {
      trae_bridge: {
        render: (ch) => {
          const ex = ch.extra || {};
          const runText = ex.bridgeRunning
            ? ex.windowMode === "visible"
              ? "窗口显示中"
              : "后台运行中"
            : "未启动（推理时自动后台启动）";
          const authText = ex.bridgeLoggedIn
            ? ex.accountMismatch
              ? "已登录（与桌面当前账号不一致）"
              : "已登录（独立隔离副本）"
            : ex.desktopLoggedIn
              ? "桌面已登录（启动自动复用，免扫码）"
              : "未登录（需扫码一次）";
          const btns = [];
          if (!ex.bridgeRunning && ex.desktopLoggedIn) {
            btns.push(`<button class="btn btn-primary" id="cd-trae-bg" style="flex:1;">后台启动（免扫码）</button>`);
            btns.push(`<button class="btn" id="cd-trae-show">打开窗口</button>`);
          } else if (!ex.bridgeRunning) {
            btns.push(`<button class="btn btn-primary" id="cd-trae-show" style="flex:1;">打开窗口扫码登录</button>`);
          } else if (ex.windowMode === "visible") {
            btns.push(`<button class="btn btn-primary" id="cd-trae-hide" style="flex:1;">隐藏到后台</button>`);
          } else {
            btns.push(`<button class="btn" id="cd-trae-show" style="flex:1;">打开窗口（扫码/排障）</button>`);
          }
          if (ex.desktopLoggedIn && (ex.bridgeLoggedIn || ex.accountMismatch)) {
            btns.push(`<button class="btn" id="cd-trae-sync">同步桌面账号</button>`);
          }
          return `<div class="kv-row"><span class="kv-k">后台 Bridge</span><span class="kv-v">${escHtml(runText)}</span></div>
            <div class="kv-row"><span class="kv-k">登录状态</span><span class="kv-v"${ex.accountMismatch ? ' style="color:var(--amber);"' : ""}>${escHtml(authText)}</span></div>
            <div class="kv-row"><span class="kv-k">Bridge 目录</span><span class="kv-v mono" style="font-size:11px;">${escHtml(ex.bridgeRoot || "")}</span></div>
            <div class="notice-strip" style="margin-top:10px;"><span>日常在后台静默运行，不会弹窗打扰；请勿手动关闭隔离窗口（若关闭，下次请求会自动在后台重拉）。</span></div>
            <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;">${btns.join("")}</div>`;
        },
        bind: (ch) => {
          const ex = ch.extra || {};
          const startLoginHidePoll = () => {
            stopPoll();
            pollTimer = setInterval(async () => {
              if (!document.getElementById("cd-trae-show") && !document.getElementById("cd-trae-hide")) {
                stopPoll();
                return;
              }
              try {
                const fresh = await apiGet("/channels");
                const latest = (fresh.items || []).find((x) => x.id === ch.id);
                if (latest?.extra?.bridgeLoggedIn && latest?.extra?.bridgeRunning) {
                  stopPoll();
                  await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "hide_bridge_window" }).catch(() => {});
                  ctx.toast("Trae 登录成功，已自动隐藏到后台运行");
                  ctx.closeDrawer();
                  mount(root, ctx);
                }
              } catch {
                stopPoll();
              }
            }, 2500);
          };
          document.getElementById("cd-trae-bg")?.addEventListener("click", async () => {
            try {
              const r = await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "start_bridge_background" });
              ctx.toast(r.message || "已在后台启动 Bridge");
              ctx.closeDrawer();
              mount(root, ctx);
            } catch (err) { ctx.toast(err.message); }
          });
          document.getElementById("cd-trae-show")?.addEventListener("click", async () => {
            try {
              const r = await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "show_bridge_window" });
              ctx.toast(r.message || "已打开 Bridge 窗口");
              if (!ex.bridgeLoggedIn) startLoginHidePoll();
            } catch (err) { ctx.toast(err.message); }
          });
          document.getElementById("cd-trae-hide")?.addEventListener("click", async () => {
            try {
              const r = await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "hide_bridge_window" });
              ctx.toast(r.message || "已隐藏到后台");
              ctx.closeDrawer();
              mount(root, ctx);
            } catch (err) { ctx.toast(err.message); }
          });
          document.getElementById("cd-trae-sync")?.addEventListener("click", async () => {
            try {
              const r = await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "sync_desktop_account" });
              ctx.toast(r.message || "已同步桌面账号并在后台重启 Bridge");
              ctx.closeDrawer();
              mount(root, ctx);
            } catch (err) { ctx.toast(err.message); }
          });
        },
      },
      workbuddy_oauth: {
        render: (ch) => {
          const authHref = safeAuthUrl(ch.extra.cloudAuthUrl);
          return `<div class="kv-row"><span class="kv-k">CodeBuddy CLI</span><span class="kv-v">${ch.extra.cliInstalled ? escHtml(`${ch.extra.cliPath || ""} (${ch.extra.cliVersion || "cli"})`) : "未检测到 codebuddy CLI"}</span></div>
          <div class="kv-row"><span class="kv-k">云端授权（额度/签到）</span><span class="kv-v" id="cd-wb-status">${ch.extra.cloudAuthorized ? `已授权 · ${escHtml(ch.extra.cloudNickname || "已连接")}` : ch.extra.cloudPending ? "等待浏览器完成授权…" : ch.extra.cloudExpired ? "已过期，请重新授权" : "未授权"}</span></div>
          <div id="cd-wb-url" style="margin-top:8px;font-size:11.5px;word-break:break-all;">${authHref ? `<a href="${escHtml(authHref)}" target="_blank" rel="noopener">点击打开官方授权页面</a>` : ""}</div>
          <div style="margin-top:10px;display:flex;gap:8px;">
            <button class="btn" id="cd-wb-oauth" style="flex:1;">${ch.extra.cloudAuthorized ? "重新授权登录" : "云端 OAuth 授权登录"}</button>
            ${ch.extra.cloudAuthorized ? `<button class="btn btn-danger" id="cd-wb-revoke">撤销云端授权</button>` : ""}
          </div>`;
        },
        bind: (ch) => {
          const startPolling = () => {
            stopPoll();
            pollTimer = setInterval(async () => {
              if (!document.getElementById("cd-wb-status")) { stopPoll(); return; }
              try {
                const st = await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "oauth_status" });
                const el = document.getElementById("cd-wb-status");
                if (st.authorized) {
                  stopPoll();
                  ctx.toast("WorkBuddy 云端授权成功");
                  ctx.closeDrawer();
                  mount(root, ctx);
                } else if (st.error) {
                  stopPoll();
                  if (el) el.textContent = `授权失败: ${st.error}`;
                }
              } catch {
                stopPoll();
              }
            }, 2000);
          };
          if (ch.extra?.cloudPending) startPolling();
          document.getElementById("cd-wb-oauth")?.addEventListener("click", async () => {
            try {
              const r = await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "start_oauth" });
              const safeUrl = safeAuthUrl(r.authUrl);
              const urlBox = document.getElementById("cd-wb-url");
              if (safeUrl && urlBox) {
                urlBox.innerHTML = `<a href="${escHtml(safeUrl)}" target="_blank" rel="noopener">点击打开官方授权页面</a>`;
                window.open(safeUrl, "_blank", "noopener");
              } else if (r.authUrl) {
                ctx.toast("授权链接协议不受支持");
              }
              const el = document.getElementById("cd-wb-status");
              if (el) el.textContent = "等待浏览器完成授权…";
              ctx.toast(r.message || "请在浏览器完成授权");
              startPolling();
            } catch (err) { ctx.toast(err.message); }
          });
          document.getElementById("cd-wb-revoke")?.addEventListener("click", async () => {
            try {
              stopPoll();
              await apiPost(`/channels/${encodeURIComponent(ch.id)}/action`, { action: "revoke_oauth" });
              ctx.toast("已撤销云端授权");
              ctx.closeDrawer();
              mount(root, ctx);
            } catch (err) { ctx.toast(err.message); }
          });
        },
      },
      antigravity_cli: {
        render: (ch) => `<div class="kv-row"><span class="kv-k">Antigravity CLI</span><span class="kv-v mono" style="font-size:11px;">${ch.extra.cliInstalled ? escHtml(`${ch.extra.cliPath || "agy"} (v${ch.extra.cliVersion || "unknown"})`) : "未检测到 agy CLI"}</span></div>
          <div class="kv-row"><span class="kv-k">登录态</span><span class="kv-v">${ch.extra.authenticated ? `已登录 · ${escHtml(ch.extra.accountLabel || "")}` : "未登录（请在终端运行 agy login）"}</span></div>
          <div class="notice-strip" style="margin-top:10px;"><span>复用本机 agy login 登录态与配额，无需在 Cortex 维护凭证。</span></div>`,
        bind: () => {},
      },
    };
    const extraHandler = c.extra?.kind ? EXTRA_SECTION_HANDLERS[c.extra.kind] : null;
    ctx.openDrawer(`渠道配置 · ${c.name}`, `<div class="kv-list">
      <div class="kv-row"><span class="kv-k">接入类型</span><span class="kv-v">${escHtml(c.family)}</span></div>
      <div class="kv-row"><span class="kv-k">账号信息</span><span class="kv-v">${escHtml(c.account)}</span></div>
      <div class="kv-row"><span class="kv-k">支持托管执行</span><span class="kv-v">${c.hostExec ? "是" : "否"}</span></div>
      <div class="kv-row"><span class="kv-k">支持原生 HTTP 工具</span><span class="kv-v">${c.nativeHttp ? "是" : "否"}</span></div>
      ${c.baseUrl ? `<div class="kv-row"><span class="kv-k">Base URL</span><span class="kv-v">${escHtml(c.baseUrl)}</span></div>` : ""}
      ${extraHandler ? extraHandler.render(c) : ""}
    </div>`, `<button class="btn btn-danger" id="cd-rm" style="margin-right:auto;">移除渠道</button><button class="btn btn-primary" id="cd-ok">完成</button>`, stopPoll);
    document.getElementById("cd-ok").onclick = () => { ctx.closeDrawer(); };
    extraHandler?.bind(c);
    document.getElementById("cd-rm").onclick = async () => {
      try {
        await apiDelete(`/channels/${encodeURIComponent(c.id)}`);
        ctx.closeDrawer(); ctx.toast("已移除渠道"); mount(root, ctx);
      } catch (err) { ctx.toast(err.message); }
    };
  });

  if (data.pendingRefresh && refreshTry < 3) {
    const t = setTimeout(() => {
      if (ctx.isCurrent && !ctx.isCurrent()) return;
      if (document.querySelector("#modal-backdrop.open,#drawer-backdrop.open,.backdrop.open,.drawer-backdrop.open")) return;
      void mount(root, ctx, refreshTry + 1);
    }, 1800);
    ctx.onUnmount?.(() => clearTimeout(t));
  }
}
