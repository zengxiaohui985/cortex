import { apiDelete, apiGet, apiPost, apiPut } from "../api.js";
import { escHtml } from "../format.js";

const RULES = [
  { id: "api_key_token", name: "API Key / Token / Secret", desc: "sk-*、Bearer 令牌、AccessKey 及常见密钥赋值" },
  { id: "account_password", name: "账号密码", desc: "数据库连接串与环境变量默认密码（跳过纯 ${VAR} 占位符）" },
  { id: "phone", name: "手机号", desc: "中国大陆及常见国际手机号格式" },
  { id: "id_card", name: "身份证号", desc: "18 位居民身份证号码（含校验位识别）" },
  { id: "email", name: "邮箱", desc: "电子邮箱地址" },
  { id: "bank_card", name: "银行卡号", desc: "常见银行卡号段与 Luhn 校验" },
];

let tab = "keys";

export async function mount(root, ctx) {
  const [kData, priv] = await Promise.all([apiGet("/keys"), apiGet("/privacy")]);
  if (ctx.isCurrent && !ctx.isCurrent()) return;
  const keys = kData.items || [];

  root.innerHTML = `
    <div class="page-header"><h1 class="page-title">密钥与隐私</h1>
      <div class="actions">
        <div class="segmented"><button class="seg-btn ${tab === "keys" ? "active" : ""}" data-st="keys">访问密钥</button><button class="seg-btn ${tab === "privacy" ? "active" : ""}" data-st="privacy">隐私保护</button></div>
        ${tab === "keys" ? '<button class="btn btn-primary" id="nk-btn">新建密钥</button>' : ""}
      </div>
    </div>
    ${tab === "keys" ? `<div class="card"><div class="table-wrap"><table>
      <thead><tr><th>名称</th><th>密钥</th><th>最近使用</th><th>启用</th><th style="text-align:right;">操作</th></tr></thead>
      <tbody>${keys.map((k) => `<tr>
        <td style="font-weight:500;">${escHtml(k.name)}</td>
        <td class="mono muted">${escHtml(k.prefix)} <button class="btn btn-ghost btn-sm" data-cpk="${escHtml(k.id)}">复制</button></td>
        <td class="muted">${k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "未使用"}</td>
        <td><button class="switch ${k.enabled ? "on" : ""}" data-tk="${escHtml(k.id)}"></button></td>
        <td style="text-align:right;"><button class="btn btn-ghost btn-sm" data-dk="${escHtml(k.id)}">删除</button></td>
      </tr>`).join("")}</tbody>
    </table></div></div>` : `<div class="card">
      <div class="setting-row" style="background:var(--surface-subtle);"><div><div class="setting-name">出站自动加密，回包与工具参数自动还原</div><div class="setting-desc">本地可逆替换，发给大模型的是占位密文，返回正文与工具参数自动还原为原文</div></div><button class="switch ${priv.enabled ? "on" : ""}" id="pm-tg"></button></div>
      ${RULES.map((r) => `<div class="setting-row"><div><div class="setting-name">${escHtml(r.name)}</div><div class="setting-desc">${escHtml(r.desc)}</div></div><button class="switch ${priv.rules?.[r.id] ? "on" : ""}" data-pr="${r.id}" ${priv.enabled ? "" : "disabled"}></button></div>`).join("")}
    </div>`}`;

  root.querySelectorAll("[data-st]").forEach((b) => b.onclick = () => { tab = b.dataset.st; mount(root, ctx); });
  root.querySelector("#nk-btn")?.addEventListener("click", () => {
    ctx.openModal("新建访问密钥", '<div class="field" style="margin:0;"><label class="field-label">名称</label><input class="input" id="nk-name" placeholder="本地脚本"></div>', '<button class="btn" id="nk-no">取消</button><button class="btn btn-primary" id="nk-ok">创建</button>');
    document.getElementById("nk-no").onclick = ctx.closeModal;
    document.getElementById("nk-ok").onclick = async () => {
      const name = document.getElementById("nk-name").value.trim();
      if (!name) return;
      try {
        const created = await apiPost("/keys", { name });
        ctx.openModal("密钥已创建（仅显示一次）", `<div class="copy-field-row"><span class="copy-field-val">${escHtml(created.fullKey)}</span><button class="btn btn-sm" id="nk-cp">复制</button></div>`, '<button class="btn btn-primary" id="nk-done">完成</button>');
        document.getElementById("nk-cp").onclick = () => ctx.copy(created.fullKey);
        document.getElementById("nk-done").onclick = () => { ctx.closeModal(); mount(root, ctx); };
      } catch (err) { ctx.toast(err.message); }
    };
  });
  root.querySelectorAll("[data-cpk]").forEach((b) => b.onclick = async () => {
    try { const r = await apiPost(`/keys/${encodeURIComponent(b.dataset.cpk)}/reveal`); ctx.copy(r.key); }
    catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-tk]").forEach((b) => b.onclick = async () => {
    const k = keys.find((x) => x.id === b.dataset.tk);
    try { await apiPut(`/keys/${encodeURIComponent(k.id)}`, { enabled: !k.enabled }); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-dk]").forEach((b) => b.onclick = async () => {
    try { await apiDelete(`/keys/${encodeURIComponent(b.dataset.dk)}`); ctx.toast("已删除密钥"); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  });
  root.querySelector("#pm-tg")?.addEventListener("click", async () => {
    try { await apiPut("/privacy", { enabled: !priv.enabled, rules: priv.rules }); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  });
  root.querySelectorAll("[data-pr]").forEach((b) => b.onclick = async () => {
    const rules = { ...priv.rules, [b.dataset.pr]: !priv.rules[b.dataset.pr] };
    try { await apiPut("/privacy", { enabled: priv.enabled, rules }); mount(root, ctx); }
    catch (err) { ctx.toast(err.message); }
  });
}
