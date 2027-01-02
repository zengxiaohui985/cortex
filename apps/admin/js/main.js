import { escHtml } from "./format.js";
import { preloadIcons } from "./icons.js";

const VIEWS = {
  overview: () => import("./views/overview.js"),
  agents: () => import("./views/agents.js"),
  routes: () => import("./views/routes.js"),
  usage: () => import("./views/usage.js"),
  channels: () => import("./views/channels.js"),
  models: () => import("./views/models.js"),
  requests: () => import("./views/requests.js"),
  security: () => import("./views/security.js"),
  settings: () => import("./views/settings.js"),
};

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(window.__cxToast);
  window.__cxToast = setTimeout(() => el.classList.remove("show"), 2300);
}

function copy(text) {
  navigator.clipboard?.writeText(text).catch(() => {});
  toast("已复制到剪贴板");
}

let modalOnClose = null;
let drawerOnClose = null;

function openModal(title, bodyHtml, footHtml, onClose) {
  if (typeof modalOnClose === "function") { try { modalOnClose(); } catch {} }
  modalOnClose = typeof onClose === "function" ? onClose : null;
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-body").innerHTML = bodyHtml;
  document.getElementById("modal-foot").innerHTML = footHtml || "";
  document.getElementById("modal-backdrop").classList.add("open");
}
function closeModal() {
  document.getElementById("modal-backdrop").classList.remove("open");
  const cb = modalOnClose;
  modalOnClose = null;
  if (typeof cb === "function") { try { cb(); } catch {} }
}

function openDrawer(title, bodyHtml, footHtml, onClose) {
  if (typeof drawerOnClose === "function") { try { drawerOnClose(); } catch {} }
  drawerOnClose = typeof onClose === "function" ? onClose : null;
  document.getElementById("drawer-title").textContent = title;
  document.getElementById("drawer-body").innerHTML = bodyHtml;
  document.getElementById("drawer-foot").innerHTML = footHtml || "";
  document.getElementById("drawer-backdrop").classList.add("open");
}
function closeDrawer() {
  document.getElementById("drawer-backdrop").classList.remove("open");
  const cb = drawerOnClose;
  drawerOnClose = null;
  if (typeof cb === "function") { try { cb(); } catch {} }
}

function bindPager(root, stateObj, rerender) {
  root.querySelectorAll("[data-pg-key]").forEach((btn) =>
    btn.addEventListener("click", () => { stateObj.page = Number(btn.dataset.pgTo); rerender(); }),
  );
  root.querySelectorAll("[data-pg-size]").forEach((sel) =>
    sel.addEventListener("change", (e) => { stateObj.size = Number(e.target.value); stateObj.page = 1; rerender(); }),
  );
}

const ctx = {
  toast,
  copy,
  openModal,
  closeModal,
  openDrawer,
  closeDrawer,
  bindPager,
  navigate(page) { location.hash = `#/${page}`; },
};

let navSeq = 0;
let activeCleanups = [];

function runViewCleanups() {
  const fns = activeCleanups;
  activeCleanups = [];
  for (const fn of fns) {
    try { fn(); } catch {}
  }
}

async function renderCurrent() {
  const seq = ++navSeq;
  runViewCleanups();
  closeModal();
  closeDrawer();
  const hash = location.hash.replace(/^#\/?/, "") || "overview";
  const page = Object.hasOwn(VIEWS, hash) ? hash : "overview";
  document.querySelectorAll(".nav-item").forEach((el) => el.classList.toggle("active", el.dataset.page === page));
  const root = document.getElementById("page-root");
  const viewCtx = {
    ...ctx,
    isCurrent: () => seq === navSeq,
    onUnmount: (fn) => {
      if (typeof fn === "function") {
        if (seq === navSeq) activeCleanups.push(fn);
        else try { fn(); } catch {}
      }
    },
  };
  try {
    const mod = await VIEWS[page]();
    if (!viewCtx.isCurrent()) return;
    const maybeCleanup = await mod.mount(root, viewCtx);
    if (typeof maybeCleanup === "function") viewCtx.onUnmount(maybeCleanup);
  } catch (err) {
    if (!viewCtx.isCurrent()) return;
    root.innerHTML = `<div class="card card-pad" style="color:var(--red);">加载失败：${escHtml(err?.message || err)}</div>`;
  }
}

document.querySelectorAll(".nav-item").forEach((el) => {
  el.addEventListener("click", () => {
    document.getElementById("sidebar").classList.remove("mobile-open");
    ctx.navigate(el.dataset.page);
  });
});
document.getElementById("theme-toggle").addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", cur);
  localStorage.setItem("cortex-theme", cur);
});
document.getElementById("menu-toggle").addEventListener("click", () => document.getElementById("sidebar").classList.toggle("mobile-open"));
document.getElementById("modal-close").onclick = closeModal;
document.getElementById("modal-backdrop").onclick = (e) => { if (e.target.id === "modal-backdrop") closeModal(); };
document.getElementById("drawer-close").onclick = closeDrawer;
document.getElementById("drawer-backdrop").onclick = (e) => { if (e.target.id === "drawer-backdrop") closeDrawer(); };
window.addEventListener("hashchange", renderCurrent);

const savedTheme = localStorage.getItem("cortex-theme");
if (savedTheme) document.documentElement.setAttribute("data-theme", savedTheme);

preloadIcons().finally(renderCurrent);
