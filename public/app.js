// Tunnel Manager dashboard: routes, origin health, add / edit / delete, activity log.

const $ = id => document.getElementById(id);
// Zone and allowed LAN networks come from the server (.env: ZONE_NAME, LAN_NETWORKS, DEFAULT_SERVICE_HOST).
const CONFIG = await fetch("/config", { credentials: "same-origin" })
  .then(res => res.ok ? res.json() : null)
  .catch(() => null) ?? {};
const ZONE = CONFIG.zoneName || $("zoneName").textContent.trim();
$("zoneName").textContent = ZONE;
const SUFFIX = "." + ZONE;
const LAN_NETWORKS = (CONFIG.lanNetworks?.length ? CONFIG.lanNetworks : [{ cidr: "192.168.50.0/24", first: "192.168.50.1", last: "192.168.50.254" }])
  .map(net => ({ ...net, firstInt: ipToInt(net.first), lastInt: ipToInt(net.last) }));
const DEFAULT_HOST = CONFIG.defaultServiceHost || LAN_NETWORKS[0].first;
/** "192.168.50.1–254, 10.0.0.1–10.0.0.254" for hints and errors. */
const LAN_RANGES = LAN_NETWORKS.map(net => {
  if (net.first === net.last) return net.first;
  const a = net.first.split("."), b = net.last.split(".");
  return a.slice(0, 3).join(".") === b.slice(0, 3).join(".") ? `${net.first}–${b[3]}` : `${net.first}–${net.last}`;
}).join(", ");
/** Common leading part of the first network, used to prefill the custom address, e.g. "192.168.50.". */
const LAN_PREFIX = (() => {
  const a = LAN_NETWORKS[0].first.split("."), b = LAN_NETWORKS[0].last.split(".");
  let i = 0;
  while (i < 3 && a[i] === b[i]) i++;
  return i ? a.slice(0, i).join(".") + "." : "";
})();
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const PORT_PRESETS = [80, 443, 3000, 5000, 8000, 8080, 8443, 9000];
const CHECK_CONCURRENCY = 4;
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ } }
};

const state = {
  routes: [],
  loaded: false,
  loadError: null,
  updatedAt: null,
  health: new Map(),
  query: "",
  hostFilter: new URLSearchParams(location.search).get("host") || "all",
  sort: store.get("tm-sort", { key: "hostname", dir: 1 }),
  history: [],
  historyLoaded: false,
  historyError: null,
  activityFilter: "all"
};

/* ---------- Helpers ---------- */

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "style") el.style.cssText = value; // CSSOM, allowed by the CSP

    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.flat().filter(child => child != null && child !== false));
  return el;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error("Could not reach the manager. Check your connection.");
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401 && data?.auth === "password") {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
    throw new Error("Signing in again…");
  }
  if (!response.ok || !data) {
    const error = new Error(capitalize(data?.error) || `Unexpected response from the manager (HTTP ${response.status}).`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

const capitalize = text => text ? text[0].toUpperCase() + text.slice(1) : text;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const relFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const timeOnly = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });

function timeAgo(date) {
  const seconds = Math.round((date - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return "just now";
  if (abs < 3600) return relFormat.format(Math.round(seconds / 60), "minute");
  if (abs < 86400) return relFormat.format(Math.round(seconds / 3600), "hour");
  if (abs < 86400 * 30) return relFormat.format(Math.round(seconds / 86400), "day");
  return fullDate.format(date);
}

function dayLabel(date) {
  const start = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((start(new Date()) - start(date)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return dayFormat.format(date);
}

function parseService(service) {
  try {
    const url = new URL(service);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return { protocol: url.protocol.replace(":", ""), host: url.hostname, port, path: url.pathname === "/" ? "" : url.pathname };
  } catch {
    return null;
  }
}

function ipToInt(ip) {
  return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function isLanHost(host) {
  if (typeof host !== "string") return false;
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p) && String(Number(p)) === p && Number(p) <= 255)) return false;
  const n = ipToInt(host);
  return LAN_NETWORKS.some(net => n >= net.firstInt && n <= net.lastInt);
}

const allowedHost = host => host === "localhost" || isLanHost(host);

/** Turns "https://App.itxman.us.kg/x" or "app.itxman.us.kg" into "app". */
function normalizePrefix(value) {
  let prefix = value.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  if (prefix === ZONE) return "";
  if (prefix.endsWith(SUFFIX)) prefix = prefix.slice(0, -SUFFIX.length);
  return prefix;
}

const validPrefix = prefix => !!prefix && prefix.split(".").every(label => LABEL.test(label));

/** Text with every match of the query wrapped in <mark>. */
function highlight(text, query) {
  if (!query) return [text];
  const parts = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(query); at !== -1; at = lower.indexOf(query, from)) {
    parts.push(text.slice(from, at), h("mark", {}, text.slice(at, at + query.length)));
    from = at + query.length;
  }
  parts.push(text.slice(from));
  return parts;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API needs a secure context; fall back for plain-http LAN access.
    const area = h("textarea", { style: "position:fixed;opacity:0" });
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) throw new Error("Copy failed");
  }
}

function setBusy(button, busy) {
  button.disabled = busy;
  if (busy) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

/* ---------- Toasts ---------- */

function toast(text, { kind = "ok", action, duration = 5000 } = {}) {
  const close = () => {
    el.classList.add("leaving");
    el.addEventListener("animationend", () => el.remove(), { once: true });
  };
  const el = h("div", { class: "toast", dataset: { kind }, role: kind === "error" ? "alert" : "status" },
    icon(kind === "error" ? "alert" : "check"),
    h("div", { class: "toast-body" }, text, action ? [" ", action] : null),
    h("button", { type: "button", "aria-label": "Dismiss", onclick: close }, icon("x"))
  );
  $("toasts").append(el);
  if (duration) setTimeout(close, kind === "error" ? duration * 1.6 : duration);
}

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

function showView(name) {
  if (!["routes", "activity"].includes(name)) name = "routes";
  for (const view of document.querySelectorAll(".view")) view.hidden = view.id !== `view-${name}`;
  for (const link of document.querySelectorAll(".tabs a")) {
    if (link.dataset.view === name) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = `${name === "routes" ? "Routes" : "Activity"} · Tunnel Manager`;
  if (name === "activity" && !state.historyLoaded) loadHistory();
}
window.addEventListener("hashchange", () => showView(location.hash.slice(1)));

/* ---------- Routes ---------- */

const routesBody = $("routesBody");

function hostCounts() {
  const counts = new Map();
  for (const route of state.routes) {
    const host = parseService(route.service)?.host || "other";
    counts.set(host, (counts.get(host) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], undefined, { numeric: true }));
}

function visibleRoutes() {
  const q = state.query;
  const { key, dir } = state.sort;
  return state.routes
    .filter(route => state.hostFilter === "all" || (parseService(route.service)?.host || "other") === state.hostFilter)
    .filter(route => !q || route.hostname.includes(q) || route.service.toLowerCase().includes(q))
    .sort((a, b) => dir * a[key].localeCompare(b[key], undefined, { numeric: true }));
}

function renderChips() {
  const chips = $("hostChips");
  const counts = hostCounts();
  chips.replaceChildren();
  if (counts.length < 2 && state.hostFilter === "all") return;
  const chip = (value, label, count) => h("button", {
    class: "chip", type: "button", "aria-pressed": String(state.hostFilter === value),
    onclick: () => { state.hostFilter = value; syncHostParam(); renderRoutes(); }
  }, label, h("span", { class: "count" }, String(count)));
  chips.append(chip("all", "All hosts", state.routes.length));
  for (const [host, count] of counts) chips.append(chip(host, host, count));
  if (state.hostFilter !== "all" && !counts.some(([host]) => host === state.hostFilter)) {
    chips.append(chip(state.hostFilter, state.hostFilter, 0));
  }
}

function syncHostParam() {
  const url = new URL(location.href);
  if (state.hostFilter === "all") url.searchParams.delete("host");
  else url.searchParams.set("host", state.hostFilter);
  history.replaceState(null, "", url);
}

function serviceCell(service) {
  const parts = parseService(service);
  if (!parts) return h("span", { class: "service" }, ...highlight(service, state.query));
  // Highlight search terms on the full string, but colour the port when there is no search.
  if (state.query) return h("span", { class: "service" }, ...highlight(service, state.query));
  return h("span", { class: "service" },
    h("span", { class: "proto" }, parts.protocol + "://"), parts.host, ":",
    h("span", { class: "port" }, parts.port), parts.path);
}

function statusCell(route) {
  const health = state.health.get(route.hostname);
  const st = health?.state || "unknown";
  const label = {
    up: `Origin answered${health?.status ? ` with HTTP ${health.status}` : ""}${health?.ms != null ? ` in ${health.ms} ms` : ""}`,
    down: `Origin unreachable${health?.reason ? ` (${health.reason})` : ""}`,
    checking: "Checking origin…",
    na: "This service type cannot be checked",
    unknown: "Not checked yet"
  }[st];
  return h("span", { class: "dot", dataset: { state: st }, title: label, role: "img", "aria-label": label });
}

function routeRow(route) {
  const url = `https://${route.hostname}`;
  const health = state.health.get(route.hostname);
  return h("tr", { dataset: { hostname: route.hostname } },
    h("td", { class: "col-status" }, statusCell(route)),
    h("td", {},
      h("div", { class: "host-cell" },
        h("a", { class: "host-link", href: url, target: "_blank", rel: "noopener" }, ...highlight(route.hostname, state.query)),
        route.path ? h("span", { class: "path-tag", title: "Path rule" }, route.path) : null,
        h("button", { class: "icon-btn", type: "button", title: "Copy URL", "aria-label": `Copy ${url}`, dataset: { act: "copy" } }, icon("copy")),
        h("a", { class: "icon-btn", href: url, target: "_blank", rel: "noopener", title: "Open in new tab", "aria-label": `Open ${route.hostname}` }, icon("external"))
      ),
      health?.state === "down" ? h("span", { class: "status-note", dataset: { state: "down" } }, `Origin unreachable · ${health.reason || "no answer"}`) : null
    ),
    h("td", {}, serviceCell(route.service),
      health?.state === "up" ? h("span", { class: "status-note" }, `HTTP ${health.status} · ${health.ms} ms`) : null),
    h("td", { class: "col-actions" },
      h("div", { class: "row-actions" },
        h("button", { class: "icon-btn", type: "button", title: "Check origin", "aria-label": `Check origin of ${route.hostname}`, dataset: { act: "check" } }, icon("pulse")),
        h("button", { class: "icon-btn", type: "button", title: "Edit origin", "aria-label": `Edit ${route.hostname}`, dataset: { act: "edit" } }, icon("edit")),
        h("button", { class: "icon-btn", type: "button", title: "Duplicate with a new name", "aria-label": `Duplicate ${route.hostname}`, dataset: { act: "duplicate" } }, icon("duplicate")),
        h("button", { class: "icon-btn danger", type: "button", title: "Delete", "aria-label": `Delete ${route.hostname}`, dataset: { act: "delete" } }, icon("trash"))
      )
    )
  );
}

function renderSkeleton() {
  routesBody.replaceChildren(...Array.from({ length: 5 }, () =>
    h("tr", { class: "skeleton" }, ...[1.2, 14, 12, 6].map(w => h("td", {}, h("span", { style: `width:${w}rem;max-width:100%` }))))));
}

function renderEmpty(target, { iconName, title, text, action, error = false }) {
  target.dataset.error = String(error);
  target.replaceChildren(icon(iconName), h("strong", {}, title), h("span", {}, text), action || null);
  target.hidden = false;
}

function renderRoutes() {
  renderChips();
  for (const button of document.querySelectorAll(".sort")) {
    button.setAttribute("aria-sort", button.dataset.sort === state.sort.key ? (state.sort.dir > 0 ? "ascending" : "descending") : "none");
  }
  const empty = $("routesEmpty");
  empty.hidden = true;
  $("routesWrap").hidden = false;

  if (!state.loaded) {
    if (state.loadError) {
      $("routesWrap").hidden = true;
      renderEmpty(empty, {
        iconName: "alert", title: "Couldn't load routes", text: state.loadError, error: true,
        action: h("button", { class: "btn ghost", type: "button", onclick: () => loadRoutes({ fresh: true }) }, icon("refresh"), "Try again")
      });
    } else {
      renderSkeleton();
    }
    return;
  }

  const rows = visibleRoutes();
  routesBody.replaceChildren(...rows.map(routeRow));
  if (!rows.length) {
    $("routesWrap").hidden = true;
    if (!state.routes.length) {
      renderEmpty(empty, {
        iconName: "routes", title: "No routes yet", text: "Publish your first local service on a public hostname.",
        action: h("button", { class: "btn primary", type: "button", onclick: () => openDrawer() }, icon("plus"), "New route")
      });
    } else {
      renderEmpty(empty, {
        iconName: "search", title: "No matching routes", text: "Try a different search or host filter.",
        action: h("button", { class: "btn ghost", type: "button", onclick: clearFilters }, "Clear filters")
      });
    }
  }

  const total = state.routes.length;
  $("routesMeta").textContent = rows.length === total ? `${plural(total, "route")}` : `Showing ${rows.length} of ${plural(total, "route")}`;
  renderStats();
}

function clearFilters() {
  state.query = "";
  $("search").value = "";
  state.hostFilter = "all";
  syncHostParam();
  renderRoutes();
}

function renderStats() {
  $("statRoutes").textContent = state.loaded ? state.routes.length : "–";
  $("statHosts").textContent = state.loaded ? hostCounts().length : "–";
  const checked = state.routes.map(route => state.health.get(route.hostname)?.state).filter(st => st === "up" || st === "down");
  const up = checked.filter(st => st === "up").length;
  const online = $("statOnline");
  if (!checked.length) online.textContent = "–";
  else online.replaceChildren(String(up), h("small", {}, `of ${checked.length}`));
  online.style.color = checked.length && up < checked.length ? "var(--off)" : "";
  const last = state.history.find(entry => entry.status < 400);
  const lastEl = $("statLast");
  if (last) {
    const date = new Date(last.timestamp);
    lastEl.textContent = timeAgo(date);
    lastEl.title = `${fullDate.format(date)} · ${last.body?.hostname || ""}`;
  } else {
    lastEl.textContent = state.historyLoaded ? "None" : "–";
  }
}

function renderUpdatedAt() {
  $("updatedAt").textContent = state.updatedAt ? `Updated ${timeAgo(state.updatedAt)}` : "";
}

let loadToken = 0;
async function loadRoutes({ fresh = false, quiet = false } = {}) {
  const token = ++loadToken;
  const button = $("refreshBtn");
  setBusy(button, true);
  if (!state.loaded) renderRoutes();
  try {
    const { entries } = await api(`/routes${fresh ? "?fresh=1" : ""}`);
    if (token !== loadToken) return;
    state.routes = entries.map(entry => ({ ...entry, hostname: entry.hostname.toLowerCase() }));
    state.loaded = true;
    state.loadError = null;
    state.updatedAt = new Date();
    const names = new Set(state.routes.map(route => route.hostname));
    for (const name of state.health.keys()) if (!names.has(name)) state.health.delete(name);
    renderRoutes();
    renderUpdatedAt();
    refreshHostOptions();
  } catch (error) {
    if (token !== loadToken) return;
    if (state.loaded) {
      if (!quiet) toast(`Couldn't refresh: ${error.message} Showing the last loaded routes.`, { kind: "error" });
    } else {
      state.loadError = error.message;
      renderRoutes();
    }
  } finally {
    if (token === loadToken) setBusy(button, false);
  }
}

/* ---------- Origin health ---------- */

const checkQueue = [];
let activeChecks = 0;

function updateRowHealth(hostname) {
  const row = routesBody.querySelector(`tr[data-hostname="${CSS.escape(hostname)}"]`);
  const route = state.routes.find(r => r.hostname === hostname);
  if (row && route) {
    const focused = row.contains(document.activeElement) ? document.activeElement.dataset.act : null;
    const fresh = routeRow(route);
    row.replaceWith(fresh);
    if (focused) fresh.querySelector(`[data-act="${focused}"]`)?.focus();
  }
  renderStats();
}

function checkOrigins(hostnames) {
  for (const name of hostnames) {
    if (state.health.get(name)?.state === "checking") continue;
    state.health.set(name, { state: "checking" });
    updateRowHealth(name);
    checkQueue.push(name);
  }
  pumpChecks();
}

function pumpChecks() {
  while (activeChecks < CHECK_CONCURRENCY && checkQueue.length) {
    const name = checkQueue.shift();
    activeChecks++;
    api(`/check?hostname=${encodeURIComponent(name)}`)
      .then(result => {
        if (result.reachable === null) return { state: "na" };
        return result.reachable ? { state: "up", status: result.status, ms: result.ms } : { state: "down", reason: result.reason, ms: result.ms };
      })
      .catch(error => error.status === 404 ? null : { state: "unknown", reason: error.message })
      .then(health => {
        if (health) state.health.set(name, health); else state.health.delete(name);
        updateRowHealth(name);
      })
      .finally(() => {
        activeChecks--;
        pumpChecks();
        if (!activeChecks && !checkQueue.length) setBusy($("checkAllBtn"), false);
      });
  }
}

$("checkAllBtn").addEventListener("click", event => {
  const names = visibleRoutes().map(route => route.hostname);
  if (!names.length) return;
  setBusy(event.currentTarget, true);
  checkOrigins(names);
});

/* ---------- Route table events ---------- */

routesBody.addEventListener("click", async event => {
  const button = event.target.closest("button[data-act]");
  if (!button) return;
  const hostname = button.closest("tr").dataset.hostname;
  const route = state.routes.find(r => r.hostname === hostname);
  if (!route) return;
  switch (button.dataset.act) {
    case "copy":
      try {
        await copyText(`https://${hostname}`);
        toast(`Copied https://${hostname}`, { duration: 2200 });
      } catch {
        toast("Couldn't copy to the clipboard.", { kind: "error" });
      }
      break;
    case "check": checkOrigins([hostname]); break;
    case "edit": openEdit(route); break;
    case "duplicate": openDrawer({ service: route.service, from: hostname }); break;
    case "delete": openDelete(route); break;
  }
});

for (const button of document.querySelectorAll(".sort")) {
  button.addEventListener("click", () => {
    const key = button.dataset.sort;
    state.sort = { key, dir: state.sort.key === key ? -state.sort.dir : 1 };
    store.set("tm-sort", state.sort);
    renderRoutes();
  });
}

let searchTimer;
$("search").addEventListener("input", event => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = event.target.value.trim().toLowerCase();
    renderRoutes();
  }, 80);
});
$("search").addEventListener("keydown", event => {
  if (event.key === "Escape" && event.target.value) {
    event.stopPropagation();
    event.target.value = "";
    state.query = "";
    renderRoutes();
  } else if (event.key === "Enter") {
    routesBody.querySelector(".host-link")?.focus();
  }
});

$("refreshBtn").addEventListener("click", () => refresh());

function refresh() {
  if (!$("view-activity").hidden) return loadHistory();
  loadRoutes({ fresh: true });
  loadHistory({ quiet: true });
}

$("exportBtn").addEventListener("click", () => {
  const rows = visibleRoutes();
  if (!rows.length) return toast("Nothing to export.", { kind: "error" });
  const cell = raw => {
    const value = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw; // keep spreadsheets from running formulas
    return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  };
  const csv = ["hostname,service,path,origin_status",
    ...rows.map(r => [r.hostname, r.service, r.path || "", state.health.get(r.hostname)?.state || ""].map(cell).join(","))].join("\n");
  const link = h("a", { href: URL.createObjectURL(new Blob([csv + "\n"], { type: "text/csv" })), download: `tunnel-routes-${new Date().toISOString().slice(0, 10)}.csv` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  toast(`Exported ${plural(rows.length, "route")}.`, { duration: 2500 });
});

/* ---------- Dialog plumbing ---------- */

for (const dialog of document.querySelectorAll("dialog")) {
  // Close on backdrop click and on any [data-close] button.
  dialog.addEventListener("click", event => {
    if (event.target === dialog || event.target.closest("[data-close]")) dialog.close();
  });
}

/* ---------- New route drawer ---------- */

const drawer = $("drawer");
const hostForm = $("hostForm");
const hostnameInput = $("hostname");
const protocolInput = $("protocol");
const hostSelect = $("serviceHost");
const lanField = $("lanField");
const lanAddress = $("lanAddress");
const portInput = $("port");
const skipDnsInput = $("skipDns");
const addSubmit = $("addSubmit");
$("hostname-suffix").textContent = SUFFIX;

function savedHosts() {
  const hosts = store.get("tunnel-manager-hosts", []);
  return Array.isArray(hosts) ? hosts.filter(isLanHost) : [];
}

function saveHost(host) {
  if (!isLanHost(host)) return;
  store.set("tunnel-manager-hosts", [host, ...savedHosts().filter(saved => saved !== host)].slice(0, 10));
}

function refreshHostOptions() {
  const current = hostSelect.value;
  const fromRoutes = hostCounts().map(([host]) => host).filter(allowedHost);
  const hosts = [...new Set([...fromRoutes, ...savedHosts(), DEFAULT_HOST, "localhost"])];
  hostSelect.replaceChildren(
    ...hosts.map(host => {
      const count = hostCounts().find(([name]) => name === host)?.[1];
      return h("option", { value: host }, count ? `${host}  (${count})` : host);
    }),
    h("option", { value: "lan" }, `Other ${LAN_PREFIX ? LAN_PREFIX + "x" : "LAN address"}…`)
  );
  hostSelect.value = hosts.includes(current) || current === "lan" ? current : hosts[0];
  updateLanField();
}

function renderPresets() {
  $("portPresets").replaceChildren(...PORT_PRESETS.map(port =>
    h("button", { type: "button", "aria-pressed": String(portInput.value === String(port)), dataset: { port } }, String(port))));
}

$("portPresets").addEventListener("click", event => {
  const button = event.target.closest("button[data-port]");
  if (!button) return;
  portInput.value = button.dataset.port;
  if (button.dataset.port === "443" || button.dataset.port === "8443") protocolInput.value = "https";
  else if (button.dataset.port === "80") protocolInput.value = "http";
  updateDrawer();
});

function updateLanField() {
  const custom = hostSelect.value === "lan";
  lanField.hidden = !custom;
  lanAddress.disabled = !custom;
  if (custom && !lanAddress.value) lanAddress.value = LAN_PREFIX;
}

/** The chosen service host, or "" while a custom LAN address is incomplete. */
function serviceHost() {
  if (hostSelect.value !== "lan") return hostSelect.value;
  const host = lanAddress.value.trim();
  return isLanHost(host) ? host : "";
}

function serviceUrl() {
  return `${protocolInput.value}://${serviceHost() || (LAN_PREFIX || "lan-host.") + "x"}:${portInput.value || "?"}`;
}

/** Validates the hostname as it is typed. Returns the prefix when it can be created. */
function checkHostname() {
  const hint = $("hostname-hint");
  const raw = hostnameInput.value;
  const prefix = normalizePrefix(raw);
  let message = "Letters, numbers and hyphens. You can paste a full URL.";
  let st = "";
  if (raw.trim() && !validPrefix(prefix)) {
    message = "Use only letters, numbers and hyphens, not at the start or end of a label.";
    st = "error";
  } else if (prefix && state.routes.some(route => route.hostname === prefix + SUFFIX)) {
    message = `${prefix + SUFFIX} is already routed. Edit it from the list instead.`;
    st = "error";
  } else if (prefix && state.loaded) {
    message = `${prefix + SUFFIX} is available.`;
    st = "ok";
  }
  hint.textContent = message;
  hint.dataset.state = st;
  hostnameInput.setAttribute("aria-invalid", String(st === "error"));
  return st === "error" ? null : prefix;
}

function updateDrawer() {
  const prefix = checkHostname();
  $("preview-host").textContent = `https://${(prefix || normalizePrefix(hostnameInput.value) || "app") + SUFFIX}`;
  $("preview-service").textContent = serviceUrl();
  const dns = $("preview-dns");
  dns.textContent = skipDnsInput.checked ? "Skipped" : "Create proxied CNAME";
  dns.dataset.state = skipDnsInput.checked ? "skip" : "";
  for (const button of $("portPresets").children) button.setAttribute("aria-pressed", String(portInput.value === button.dataset.port));
  $("formError").hidden = true;
}

function openDrawer(prefill = {}) {
  if (drawer.open) return;
  document.querySelector("dialog[open]")?.close();
  hostForm.reset();
  refreshHostOptions();
  renderPresets();
  if (prefill.service) {
    const parts = parseService(prefill.service);
    if (parts && allowedHost(parts.host)) {
      protocolInput.value = parts.protocol;
      portInput.value = parts.port;
      if ([...hostSelect.options].some(option => option.value === parts.host)) {
        hostSelect.value = parts.host;
      } else {
        hostSelect.value = "lan";
        lanAddress.value = parts.host;
      }
      updateLanField();
    }
    $("drawer-title").textContent = "Duplicate route";
    hostnameInput.value = prefill.from ? normalizePrefix(prefill.from) + "-2" : "";
  } else {
    $("drawer-title").textContent = "New route";
    if (state.hostFilter !== "all" && allowedHost(state.hostFilter)) hostSelect.value = state.hostFilter;
  }
  updateDrawer();
  drawer.showModal();
  hostnameInput.focus();
  if (prefill.from) hostnameInput.select();
}

$("newBtn").addEventListener("click", () => openDrawer());
hostSelect.addEventListener("change", () => {
  updateLanField();
  if (!lanField.hidden) lanAddress.focus();
  updateDrawer();
});
hostForm.addEventListener("input", updateDrawer);

hostForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (addSubmit.disabled) return;
  const prefix = checkHostname();
  if (!prefix) {
    hostnameInput.setAttribute("aria-invalid", "true");
    if (!hostnameInput.value.trim()) {
      $("hostname-hint").textContent = "Enter a hostname.";
      $("hostname-hint").dataset.state = "error";
    }
    hostnameInput.focus();
    return;
  }
  const host = serviceHost();
  if (!host) {
    lanAddress.setAttribute("aria-invalid", "true");
    return showFormError(`Enter a LAN address in ${LAN_RANGES}.`, lanAddress);
  }
  const port = Number(portInput.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    portInput.setAttribute("aria-invalid", "true");
    return showFormError("Port must be a number from 1 to 65535.", portInput);
  }
  lanAddress.removeAttribute("aria-invalid");
  portInput.removeAttribute("aria-invalid");

  const hostname = prefix + SUFFIX;
  const url = serviceUrl();
  const skipDns = skipDnsInput.checked;
  setBusy(addSubmit, true);
  try {
    await api("/add-host", { hostname, serviceUrl: url, skipDns });
    saveHost(host);
    drawer.close();
    toast(`Created ${hostname} → ${url}.${skipDns ? " DNS skipped." : ""}`, {
      action: h("a", { href: `https://${hostname}`, target: "_blank", rel: "noopener" }, "Open ↗")
    });
    afterChange(hostname, { check: true });
  } catch (error) {
    if (error.data?.error === "tunnel updated but DNS creation failed") {
      drawer.close();
      const detail = error.data.details?.errors?.[0]?.message;
      toast(`${hostname} was added to the tunnel, but the DNS record could not be created${detail ? `: ${detail}` : ""}. If a record already exists, nothing else is needed.`, { kind: "error", duration: 9000 });
      afterChange(hostname, { check: true });
    } else {
      showFormError(error.message);
    }
  } finally {
    setBusy(addSubmit, false);
  }
});

function showFormError(text, focus) {
  const el = $("formError");
  el.textContent = text;
  el.hidden = false;
  focus?.focus();
}

async function afterChange(hostname, { check = false } = {}) {
  await loadRoutes({ fresh: true, quiet: true });
  const row = hostname && routesBody.querySelector(`tr[data-hostname="${CSS.escape(hostname)}"]`);
  if (row) {
    row.classList.add("flash");
    row.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  if (check && hostname) checkOrigins([hostname]);
  loadHistory({ quiet: true });
}

/* ---------- Edit dialog ---------- */

const editDialog = $("editDialog");
const editForm = $("editForm");
const editService = $("editService");
let editing = null;

function openEdit(route) {
  editing = route;
  $("editHostname").textContent = route.hostname;
  editService.value = route.service;
  editService.removeAttribute("aria-invalid");
  $("editError").hidden = true;
  editDialog.showModal();
  editService.focus();
  editService.select();
}

editForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = editForm.querySelector("[type=submit]");
  if (button.disabled || !editing) return;
  const value = editService.value.trim();
  const parts = parseService(value);
  const error = $("editError");
  if (!parts || !["http", "https"].includes(parts.protocol) || !allowedHost(parts.host)) {
    editService.setAttribute("aria-invalid", "true");
    error.textContent = `Use an http(s) URL on localhost or ${LAN_RANGES}, for example http://${DEFAULT_HOST}:8080.`;
    error.hidden = false;
    return;
  }
  if (value === editing.service) return editDialog.close();
  setBusy(button, true);
  try {
    await api("/update-host", { hostname: editing.hostname, serviceUrl: value });
    saveHost(parts.host);
    editDialog.close();
    toast(`${editing.hostname} now points to ${value}.`);
    state.health.delete(editing.hostname);
    afterChange(editing.hostname, { check: true });
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    setBusy(button, false);
  }
});
editService.addEventListener("input", () => {
  editService.removeAttribute("aria-invalid");
  $("editError").hidden = true;
});

/* ---------- Delete dialog ---------- */

const deleteDialog = $("deleteDialog");
const deleteForm = $("deleteForm");
let deleting = null;

function openDelete(route) {
  deleting = route;
  $("deleteHostname").textContent = route.hostname;
  $("deleteError").hidden = true;
  deleteDialog.showModal();
  deleteForm.querySelector("[data-close]").focus();
}

deleteForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = deleteForm.querySelector("[type=submit]");
  if (button.disabled || !deleting) return;
  const { hostname } = deleting;
  setBusy(button, true);
  try {
    const data = await api("/delete-host", { hostname });
    deleteDialog.close();
    const count = data.dns?.deleted || 0;
    toast(`Deleted ${hostname}. Removed ${plural(count, "DNS record")}.`);
    // The API removes every route for this hostname, including path-specific rows.
    state.routes = state.routes.filter(route => route.hostname !== hostname);
    state.health.delete(hostname);
    renderRoutes();
    refreshHostOptions();
    afterChange(null);
  } catch (err) {
    $("deleteError").textContent = err.message;
    $("deleteError").hidden = false;
  } finally {
    setBusy(button, false);
  }
});

/* ---------- Activity ---------- */

const KINDS = {
  "/add-host": { kind: "add", verb: "Added", base: "add", icon: "plus" },
  "/delete-host": { kind: "delete", verb: "Deleted", base: "delete", icon: "trash" },
  "/update-host": { kind: "update", verb: "Edited", base: "edit", icon: "edit" }
};

let historyToken = 0;
async function loadHistory({ quiet = false } = {}) {
  const token = ++historyToken;
  const button = $("historyRefresh");
  setBusy(button, true);
  if (!state.historyLoaded && !quiet) $("activityMeta").textContent = "Loading activity…";
  try {
    const { entries } = await api(`/history?limit=${encodeURIComponent($("historyLimit").value)}`);
    if (token !== historyToken) return;
    state.history = entries;
    state.historyLoaded = true;
    state.historyError = null;
  } catch (error) {
    if (token !== historyToken) return;
    state.historyError = error.message;
    if (state.historyLoaded && !quiet) toast(`Couldn't refresh activity: ${error.message}`, { kind: "error" });
  } finally {
    if (token === historyToken) {
      setBusy(button, false);
      renderHistory();
      renderStats();
    }
  }
}

function renderHistory() {
  const list = $("timeline");
  const empty = $("activityEmpty");
  empty.hidden = true;
  if (!state.historyLoaded) {
    list.replaceChildren();
    if (state.historyError) {
      renderEmpty(empty, {
        iconName: "alert", title: "Couldn't load activity", text: state.historyError, error: true,
        action: h("button", { class: "btn ghost", type: "button", onclick: () => loadHistory() }, icon("refresh"), "Try again")
      });
    }
    return;
  }

  const filter = state.activityFilter;
  const entries = state.history.filter(entry => {
    if (filter === "all") return true;
    if (filter === "error") return entry.status >= 400;
    return KINDS[entry.path]?.kind === filter;
  });

  const items = [];
  let lastDay = "";
  for (const entry of entries) {
    const meta = KINDS[entry.path] || { kind: "other", verb: `${entry.method} ${entry.path}`, icon: "activity" };
    const date = new Date(entry.timestamp);
    const valid = !Number.isNaN(date.getTime());
    const day = valid ? dayLabel(date) : "Unknown date";
    if (day !== lastDay) {
      items.push(h("li", { class: "day-sep" }, day));
      lastDay = day;
    }
    const failed = entry.status >= 400;
    const host = entry.body?.hostname;
    items.push(h("li", { class: "event", dataset: { kind: meta.kind, failed: String(failed) } },
      h("span", { class: "event-icon", "aria-hidden": "true" }, icon(failed ? "alert" : meta.icon)),
      h("div", { class: "event-main" },
        h("div", { class: "event-title" }, failed ? `Failed to ${meta.base || "change"} ` : `${meta.verb} `, host ? h("code", {}, host) : "a hostname"),
        h("div", { class: "event-meta" },
          entry.body?.serviceUrl ? h("span", {}, "→ ", h("code", {}, entry.body.serviceUrl)) : null,
          entry.body?.skipDns ? h("span", {}, "DNS skipped") : null,
          entry.ip ? h("span", { title: "Client IP" }, entry.ip) : null,
          entry.durationMs != null ? h("span", {}, `${entry.durationMs} ms`) : null
        )
      ),
      h("div", { class: "event-side" },
        h("span", { class: `pill${failed ? " bad" : ""}`, title: `HTTP ${entry.status}` }, String(entry.status)),
        h("div", { title: valid ? fullDate.format(date) : entry.timestamp }, valid ? timeOnly.format(date) : "—")
      )
    ));
  }
  list.replaceChildren(...items);

  if (!entries.length) {
    renderEmpty(empty, state.history.length
      ? { iconName: "search", title: "Nothing here", text: "No activity matches this filter." }
      : { iconName: "clock", title: "No activity yet", text: "Changes made through this manager will appear here." });
  }
  $("activityMeta").textContent = state.historyError
    ? `${state.historyError} Showing the last loaded activity.`
    : `${plural(entries.length, "event")}${entries.length !== state.history.length ? ` of ${state.history.length}` : ""}`;
}

$("activityFilter").addEventListener("click", event => {
  const button = event.target.closest("button[data-filter]");
  if (!button) return;
  state.activityFilter = button.dataset.filter;
  for (const b of event.currentTarget.children) b.setAttribute("aria-pressed", String(b === button));
  renderHistory();
});
$("historyLimit").addEventListener("change", () => loadHistory());
$("historyRefresh").addEventListener("click", () => loadHistory());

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
    if (key === "r" || key === "a") {
      event.preventDefault();
      location.hash = key === "r" ? "routes" : "activity";
      return;
    }
  }
  pendingG = 0;
  switch (key) {
    case "/":
      event.preventDefault();
      location.hash = "routes";
      $("search").focus();
      break;
    case "n": event.preventDefault(); location.hash = "routes"; openDrawer(); break;
    case "r": event.preventDefault(); refresh(); break;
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
refreshHostOptions();
renderRoutes();
loadRoutes().then(() => {
  if (state.loaded && state.routes.length) checkOrigins(state.routes.map(route => route.hostname));
});
loadHistory({ quiet: true });
setInterval(() => {
  renderUpdatedAt();
  renderStats();
  if (!$("view-activity").hidden) renderHistory();
}, 30000);
// Pick up changes made elsewhere when the tab regains focus.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.updatedAt && Date.now() - state.updatedAt > 60000) {
    loadRoutes({ quiet: true });
    loadHistory({ quiet: true });
  }
});

/* ---------- Network hints ---------- */

$("lanAddress").placeholder = DEFAULT_HOST;
$("lanHint").textContent = `Allowed: ${LAN_RANGES}.`;
$("editService").placeholder = `http://${DEFAULT_HOST}:8080`;
$("editHint").textContent = `Must be http(s) on localhost or ${LAN_RANGES}.`;
