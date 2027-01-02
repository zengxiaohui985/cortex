import { apiGet, apiPut } from "../api.js";
import { escHtml, formatCheckinWindow } from "../format.js";

export async function mount(root, ctx) {
  const s = await apiGet("/settings");
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const ci = s.checkinSchedule;
  const sb = s.sandbox;

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">设置</h1><div class="actions"><button class="btn" id="s-doc">运行诊断</button></div></div>
    <div class="setting-group"><div class="setting-group-title">网关</div><div class="card">
      <div class="setting-row"><span class="setting-name">本地监听地址</span><input class="input mono" id="s-port" value="${escHtml(s.port)}" style="width:170px;"></div>
    </div></div>
    <div class="setting-group"><div class="setting-group-title">自动签到计划</div><div class="card">
      <div class="setting-row"><div><div class="setting-name">每日基准时间</div><div class="setting-desc" id="s-pv">${escHtml(formatCheckinWindow(ci.time, ci.randomWindowMinutes))}（Asia/Shanghai）</div></div><input class="input mono" type="time" id="s-time" value="${escHtml(ci.time)}" style="width:130px;"></div>
      <div class="setting-row"><div><div class="setting-name">随机滑动窗口（分钟）</div><div class="setting-desc">0 表示准点触发，最高 720 分钟</div></div><input class="input mono" type="number" min="0" max="720" id="s-win" value="${ci.randomWindowMinutes}" style="width:110px;"></div>
      <div class="setting-row"><span class="setting-name">启动时自动补签</span><button class="switch ${ci.autoOnStartup ? "on" : ""}" id="s-up"></button></div>
      <div class="setting-row" style="justify-content:flex-end;"><button class="btn btn-primary btn-sm" id="s-save-ci">保存计划</button></div>
    </div></div>
    <div class="setting-group"><div class="setting-group-title">托管执行沙箱</div><div class="card">
      <div class="setting-row"><span class="setting-name">沙箱模式</span><select class="select" id="s-sb"><option value="workspace-write" ${sb.mode === "workspace-write" ? "selected" : ""}>workspace-write</option><option value="read-only" ${sb.mode === "read-only" ? "selected" : ""}>read-only</option></select></div>
      <div class="setting-row"><span class="setting-name">审批策略</span><span class="tag mono">never</span></div>
      <div class="setting-row"><span class="setting-name">沙箱允许联网</span><button class="switch ${sb.networkAccess ? "on" : ""}" id="s-net"></button></div>
      <div class="setting-row"><span class="setting-name">工作区目录</span><span class="muted" style="font-size:12.5px;">默认跟随客户端当前工程目录，内置系统高危路径保护</span></div>
    </div></div>`;

  const updatePv = () => {
    document.getElementById("s-pv").textContent = `${formatCheckinWindow(document.getElementById("s-time").value, document.getElementById("s-win").value)}（Asia/Shanghai）`;
  };
  root.querySelector("#s-time").addEventListener("input", updatePv);
  root.querySelector("#s-win").addEventListener("input", updatePv);
  root.querySelector("#s-port").onchange = async (e) => {
    try { await apiPut("/settings", { port: e.target.value }); ctx.toast("已保存（重启后生效）"); }
    catch (err) { ctx.toast(err.message); }
  };
  root.querySelector("#s-up").onclick = async () => {
    try { await apiPut("/settings", { checkinSchedule: { ...ci, autoOnStartup: !ci.autoOnStartup } }); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  };
  root.querySelector("#s-save-ci").onclick = async () => {
    try {
      await apiPut("/settings", { checkinSchedule: { time: document.getElementById("s-time").value, randomWindowMinutes: Number(document.getElementById("s-win").value), autoOnStartup: ci.autoOnStartup } });
      ctx.toast("已保存自动签到计划"); mount(root, ctx);
    } catch (err) { ctx.toast(err.message); }
  };
  root.querySelector("#s-sb").onchange = async (e) => {
    const nextMode = e.target.value;
    try {
      await apiPut("/settings", { sandbox: { ...sb, mode: nextMode } });
      sb.mode = nextMode;
      ctx.toast("已更新沙箱模式");
    } catch (err) {
      e.target.value = sb.mode;
      ctx.toast(err.message);
    }
  };
  root.querySelector("#s-net").onclick = async () => {
    try { await apiPut("/settings", { sandbox: { ...sb, networkAccess: !sb.networkAccess } }); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  };
  root.querySelector("#s-doc").onclick = async () => {
    try {
      const d = await apiGet("/doctor");
      ctx.openModal("cortex doctor", `<div class="kv-list">${d.items.map((i) => `<div class="kv-row"><span class="kv-k">${escHtml(i.name)}</span><span class="tag ${i.ok ? "green" : "amber"}">${escHtml(i.detail)}</span></div>`).join("")}</div>`, '<button class="btn btn-primary" id="doc-ok">完成</button>');
      document.getElementById("doc-ok").onclick = ctx.closeModal;
    } catch (err) { ctx.toast(err.message); }
  };
}
