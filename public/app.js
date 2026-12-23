// Tunnel Manager dashboard: page switching, theme, shortcuts and start-up.

import { $, CONFIG, ZONE, api, state, store } from "./js/core.js";
import { loadHistory, renderHistory } from "./js/activity.js";
import { loadDns, openDnsDrawer, showDns } from "./js/dns.js";
import { checkOrigins, loadRoutes, openDrawer, refreshRoutes, renderStats, renderUpdatedAt, routesUpdatedAt } from "./js/routes.js";

$("zoneName").textContent = ZONE;
$("buildId").textContent = CONFIG.build;

/* ---------- Theme ---------- */

const darkQuery = matchMedia("(prefers-color-scheme: dark)");
const isDark = () => (document.documentElement.dataset.theme || (darkQuery.matches ? "dark" : "light")) === "dark";

function syncThemeIcon() {
  $("themeIcon").setAttribute("href", `/icons.svg#${isDark() ? "sun" : "moon"}`);
  $("themeBtn").setAttribute("aria-label", isDark() ? "Switch to light theme" : "Switch to dark theme");
}

function toggleTheme() {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  store.set("tm-theme", next);
  syncThemeIcon();
}
$("themeBtn").addEventListener("click", toggleTheme);
darkQuery.addEventListener("change", syncThemeIcon);
syncThemeIcon();

/* ---------- Views ---------- */

const VIEWS = {
  routes: { title: "Routes", refresh: refreshRoutes },
  dns: { title: "DNS", refresh: loadDns, show: showDns },
  activity: { title: "Activity", refresh: loadHistory, show: () => { if (!state.historyLoaded) loadHistory(); } }
};
let currentView = "";

function showView(name) {
  if (!Object.hasOwn(VIEWS, name)) name = "routes";
  if (name === currentView) return;
  currentView = name;
  for (const view of document.querySelectorAll(".view")) view.hidden = view.id !== `view-${name}`;
  for (const link of document.querySelectorAll(".tabs a")) {
    if (link.dataset.view === name) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = `${VIEWS[name].title} · Tunnel Manager`;
  VIEWS[name].show?.();
}
window.addEventListener("hashchange", () => showView(location.hash.slice(1)));

/* ---------- Keyboard shortcuts ---------- */

$("shortcutsBtn").addEventListener("click", () => $("shortcutsDialog").showModal());

let pendingG = 0;
document.addEventListener("keydown", event => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  if (document.querySelector("dialog[open]")) return;
  if (event.target.closest("input, textarea, select, [contenteditable]")) return;
  const key = event.key.toLowerCase();
  if (pendingG && Date.now() - pendingG < 1200) {
    pendingG = 0;
    const view = { r: "routes", d: "dns", a: "activity" }[key];
    if (view) {
      event.preventDefault();
      location.hash = view;
      return;
    }
  }
  pendingG = 0;
  switch (key) {
    case "/":
      event.preventDefault();
      if (currentView === "activity") location.hash = "routes";
      showView(location.hash.slice(1));
      $(currentView === "dns" ? "dnsSearch" : "search").focus();
      break;
    case "n":
      event.preventDefault();
      if (currentView === "dns") { openDnsDrawer(); break; }
      location.hash = "routes";
      openDrawer();
      break;
    case "r": event.preventDefault(); VIEWS[currentView].refresh(); break;
    case "t": toggleTheme(); break;
    case "g": pendingG = Date.now(); break;
    case "?": $("shortcutsDialog").showModal(); break;
  }
});

/* ---------- Session ---------- */

async function loadSession() {
  try {
    const session = await api("/session");
    if (session.mode === "none" || !session.signedIn) return;
    $("userName").textContent = session.user || "Signed in";
    $("userBadge").hidden = false;
    $("userBadge").title = session.mode === "cloudflare-access" ? "Signed in with Cloudflare Access" : "Signed in";
    $("logoutBtn").hidden = false;
    $("logoutBtn").addEventListener("click", async () => {
      await api("/logout", {}).catch(() => {});
      location.href = session.mode === "cloudflare-access" ? "/cdn-cgi/access/logout" : "/login";
    });
  } catch { /* the badge is optional */ }
}

/* ---------- Start ---------- */

loadSession();
showView(location.hash.slice(1));
loadRoutes().then(() => checkOrigins(state.routes));
loadHistory({ quiet: true });

setInterval(() => {
  renderUpdatedAt();
  renderStats();
  if (currentView === "activity") renderHistory();
}, 30000);

// Pick up changes made elsewhere when the tab regains focus.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && routesUpdatedAt() && Date.now() - routesUpdatedAt() > 60000) {
    loadRoutes({ quiet: true });
    loadHistory({ quiet: true });
  }
});
