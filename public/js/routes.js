// Routes page: list, origin health, add, edit and delete.

import {
  $, DEFAULT_HOST, LAN_PREFIX, LAN_RANGES, SUFFIX, allowedHost, api, copyText, downloadCsv, fullDate, h, highlight, icon,
  isLanHost, isThisPage, normalizePrefix, parseService, plural, renderEmpty, renderSkeleton, setBusy, setupSearch, setupSort,
  showError, state, store, timeAgo, toast
} from "./core.js";
import { loadHistory } from "./activity.js";

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const PORT_PRESETS = [80, 443, 3000, 5000, 8000, 8080, 8443, 9000];
const CHECK_CONCURRENCY = 4;
const validPrefix = prefix => !!prefix && prefix.split(".").every(label => LABEL.test(label));
/** One hostname can have several rules, one per path. */
const routeKey = route => `${route.hostname} ${route.path || ""}`;

const health = new Map();
const sort = store.get("tm-sort", { key: "hostname", dir: 1 });
let query = "";
let hostFilter = new URLSearchParams(location.search).get("host") || "all";
let loadError = null;
let updatedAt = null;
/** When the list was last loaded, or null. */
export const routesUpdatedAt = () => updatedAt;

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
  const q = query;
  const { key, dir } = sort;
  return state.routes
    .filter(route => hostFilter === "all" || (parseService(route.service)?.host || "other") === hostFilter)
    .filter(route => !q || route.hostname.includes(q) || route.service.toLowerCase().includes(q))
    .sort((a, b) => dir * a[key].localeCompare(b[key], undefined, { numeric: true }));
}

function renderChips() {
  const chips = $("hostChips");
  const counts = hostCounts();
  chips.replaceChildren();
  if (counts.length < 2 && hostFilter === "all") return;
  const chip = (value, label, count) => h("button", {
    class: "chip", type: "button", "aria-pressed": String(hostFilter === value),
    onclick: () => { hostFilter = value; syncHostParam(); renderRoutes(); }
  }, label, h("span", { class: "count" }, String(count)));
  chips.append(chip("all", "All hosts", state.routes.length));
  for (const [host, count] of counts) chips.append(chip(host, host, count));
  if (hostFilter !== "all" && !counts.some(([host]) => host === hostFilter)) {
    chips.append(chip(hostFilter, hostFilter, 0));
  }
}

function syncHostParam() {
  const url = new URL(location.href);
  if (hostFilter === "all") url.searchParams.delete("host");
  else url.searchParams.set("host", hostFilter);
  history.replaceState(null, "", url);
}

function serviceCell(service) {
  const parts = parseService(service);
  if (!parts) return h("span", { class: "service" }, ...highlight(service, query));
  // Highlight search terms on the full string, but colour the port when there is no search.
  if (query) return h("span", { class: "service" }, ...highlight(service, query));
  return h("span", { class: "service" },
    h("span", { class: "proto" }, parts.protocol + "://"), parts.host, ":",
    h("span", { class: "port" }, parts.port), parts.path);
}

function statusCell(route) {
  const result = health.get(routeKey(route));
  const st = result?.state || "unknown";
  const label = {
    up: `Origin answered with HTTP ${result?.status} in ${result?.ms} ms`,
    down: `Origin unreachable (${result?.reason || "no answer"})`,
    checking: "Checking origin…",
    na: `Not checked: ${result?.reason}`,
    unknown: "Not checked yet"
  }[st];
  return h("span", { class: "dot", dataset: { state: st }, title: label, role: "img", "aria-label": label });
}

function routeRow(route) {
  const url = `https://${route.hostname}`;
  const result = health.get(routeKey(route));
  return h("tr", { dataset: { key: routeKey(route), hostname: route.hostname } },
    h("td", { class: "col-status" }, statusCell(route)),
    h("td", {},
      h("div", { class: "host-cell" },
        h("a", { class: "host-link", href: url, target: "_blank", rel: "noopener" }, ...highlight(route.hostname, query)),
        route.path ? h("span", { class: "path-tag", title: "Path rule" }, route.path) : null,
        h("button", { class: "icon-btn", type: "button", title: "Copy URL", "aria-label": `Copy ${url}`, dataset: { act: "copy" } }, icon("copy")),
        h("a", { class: "icon-btn", href: url, target: "_blank", rel: "noopener", title: "Open in new tab", "aria-label": `Open ${route.hostname}` }, icon("external"))
      ),
      result?.state === "down" ? h("span", { class: "status-note", dataset: { state: "down" } }, `Origin unreachable · ${result.reason || "no answer"}`) : null
    ),
    h("td", {}, serviceCell(route.service),
      result?.state === "up" ? h("span", { class: "status-note" }, `HTTP ${result.status} · ${result.ms} ms`) : null),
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

function renderRoutes() {
  renderChips();
  const empty = $("routesEmpty");
  empty.hidden = true;
  $("routesWrap").hidden = false;

  if (!state.routesLoaded) {
    if (loadError) {
      $("routesWrap").hidden = true;
      renderEmpty(empty, {
        iconName: "alert", title: "Couldn't load routes", text: loadError, error: true,
        action: h("button", { class: "btn ghost", type: "button", onclick: () => loadRoutes({ fresh: true }) }, icon("refresh"), "Try again")
      });
    } else {
      renderSkeleton(routesBody, [1.2, 14, 12, 6]);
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
  query = "";
  $("search").value = "";
  hostFilter = "all";
  syncHostParam();
  renderRoutes();
}

export function renderStats() {
  $("statRoutes").textContent = state.routesLoaded ? state.routes.length : "–";
  $("statHosts").textContent = state.routesLoaded ? hostCounts().length : "–";
  const checked = state.routes.map(route => health.get(routeKey(route))?.state).filter(st => st === "up" || st === "down");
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
    lastEl.title = `${fullDate.format(date)} · ${last.body?.hostname || last.body?.name || last.before?.name || ""}`;
  } else {
    lastEl.textContent = state.historyLoaded ? "None" : "–";
  }
}

export function renderUpdatedAt() {
  $("updatedAt").textContent = updatedAt ? `Updated ${timeAgo(updatedAt)}` : "";
}

/** Pages that show something about routes re-render when the list changes. */
const listeners = [];
export const onRoutesChange = listener => listeners.push(listener);

let loadToken = 0;
export async function loadRoutes({ fresh = false, quiet = false } = {}) {
  const token = ++loadToken;
  const button = $("refreshBtn");
  setBusy(button, true);
  if (!state.routesLoaded) renderRoutes();
  try {
    const { entries } = await api(`/routes${fresh ? "?fresh=1" : ""}`);
    if (token !== loadToken) return;
    state.routes = entries;
    state.routesLoaded = true;
    loadError = null;
    updatedAt = new Date();
    const names = new Set(state.routes.map(routeKey));
    for (const name of health.keys()) if (!names.has(name)) health.delete(name);
    renderRoutes();
    renderUpdatedAt();
    refreshHostOptions();
    for (const listener of listeners) listener();
  } catch (error) {
    if (token !== loadToken) return;
    if (state.routesLoaded) {
      if (!quiet) toast(`Couldn't refresh: ${error.message.replace(/\.$/, "")}. Showing the last loaded routes.`, { kind: "error" });
    } else {
      loadError = error.message;
      renderRoutes();
    }
  } finally {
    if (token === loadToken) setBusy(button, false);
  }
}

/* ---------- Origin health ---------- */

const checkQueue = [];
let activeChecks = 0;

const findRow = key => routesBody.querySelector(`tr[data-key="${CSS.escape(key)}"]`);
const findRoute = key => state.routes.find(route => routeKey(route) === key);

function updateRowHealth(key) {
  const row = findRow(key);
  const route = findRoute(key);
  if (row && route) {
    const focused = row.contains(document.activeElement) ? document.activeElement.dataset.act : null;
    const fresh = routeRow(route);
    row.replaceWith(fresh);
    if (focused) fresh.querySelector(`[data-act="${focused}"]`)?.focus();
  }
  renderStats();
}

export function checkOrigins(routes) {
  for (const route of routes) {
    const key = routeKey(route);
    if (health.get(key)?.state === "checking") continue;
    health.set(key, { state: "checking" });
    updateRowHealth(key);
    checkQueue.push(route);
  }
  pumpChecks();
}

function pumpChecks() {
  while (activeChecks < CHECK_CONCURRENCY && checkQueue.length) {
    const route = checkQueue.shift();
    const key = routeKey(route);
    activeChecks++;
    api(`/check?${new URLSearchParams({ hostname: route.hostname, path: route.path || "" })}`)
      .then(({ reachable, ...result }) => ({ ...result, state: reachable === null ? "na" : reachable ? "up" : "down" }))
      .catch(error => ({ state: "unknown", reason: error.message }))
      .then(result => {
        if (findRoute(key)) health.set(key, result); else health.delete(key);
        updateRowHealth(key);
      })
      .finally(() => {
        activeChecks--;
        pumpChecks();
        if (!activeChecks && !checkQueue.length) setBusy($("checkAllBtn"), false);
      });
  }
}

$("checkAllBtn").addEventListener("click", event => {
  const routes = visibleRoutes();
  if (!routes.length) return;
  setBusy(event.currentTarget, true);
  checkOrigins(routes);
});

/* ---------- Route table events ---------- */

routesBody.addEventListener("click", async event => {
  const button = event.target.closest("button[data-act]");
  if (!button) return;
  const route = findRoute(button.closest("tr").dataset.key);
  if (!route) return;
  const { hostname } = route;
  switch (button.dataset.act) {
    case "copy":
      try {
        await copyText(`https://${hostname}`);
        toast(`Copied https://${hostname}`, { duration: 2200 });
      } catch {
        toast("Couldn't copy to the clipboard.", { kind: "error" });
      }
      break;
    case "check": checkOrigins([route]); break;
    case "edit": openEdit(route); break;
    case "duplicate": openDrawer({ service: route.service, from: hostname }); break;
    case "delete": openDelete(route); break;
  }
});

setupSort($("routesWrap"), sort, "tm-sort", () => renderRoutes());
setupSearch($("search"), value => { query = value; renderRoutes(); }, () => routesBody.querySelector(".host-link")?.focus());

$("refreshBtn").addEventListener("click", () => refreshRoutes());

export function refreshRoutes() {
  loadRoutes({ fresh: true });
  loadHistory({ quiet: true });
}

$("exportBtn").addEventListener("click", () => {
  const rows = visibleRoutes();
  if (!rows.length) return toast("Nothing to export.", { kind: "error" });
  downloadCsv("tunnel-routes", ["hostname", "service", "path", "origin_status"],
    rows.map(r => [r.hostname, r.service, r.path, health.get(routeKey(r))?.state]));
  toast(`Exported ${plural(rows.length, "route")}.`, { duration: 2500 });
});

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
  } else if (prefix && state.routesLoaded) {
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

export function openDrawer(prefill = {}) {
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
    if (hostFilter !== "all" && allowedHost(hostFilter)) hostSelect.value = hostFilter;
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
    return showError("formError", `Enter a LAN address in ${LAN_RANGES}.`, lanAddress);
  }
  const port = Number(portInput.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    portInput.setAttribute("aria-invalid", "true");
    return showError("formError", "Port must be a number from 1 to 65535.", portInput);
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
    afterChange({ hostname });
  } catch (error) {
    if (error.data?.partial) {
      drawer.close();
      toast(`${error.message}. If a record for ${hostname} already exists, check it on the DNS page.`, { kind: "error", duration: 9000 });
      afterChange({ hostname });
    } else {
      showError("formError", error.message);
    }
  } finally {
    setBusy(addSubmit, false);
  }
});

/** Reloads the list after a change, then shows and checks the changed route. */
async function afterChange(changed) {
  await loadRoutes({ fresh: true, quiet: true });
  const route = changed && findRoute(routeKey(changed));
  const row = route && findRow(routeKey(route));
  if (row) {
    row.classList.add("flash");
    row.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  if (route) checkOrigins([route]);
  loadHistory({ quiet: true });
}

/* ---------- Edit dialog ---------- */

const editDialog = $("editDialog");
const editForm = $("editForm");
const editService = $("editService");
let editing = null;

function openEdit(route) {
  editing = route;
  $("editHostname").textContent = route.hostname + (route.path ? ` (path ${route.path})` : "");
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
  if (!parts || !["http", "https"].includes(parts.protocol) || !allowedHost(parts.host) || parts.path) {
    editService.setAttribute("aria-invalid", "true");
    error.textContent = `Use an http(s) address on localhost or ${LAN_RANGES} without a path, for example http://${DEFAULT_HOST}:8080.`;
    error.hidden = false;
    return;
  }
  if (value === editing.service) return editDialog.close();
  setBusy(button, true);
  try {
    await api("/update-host", { hostname: editing.hostname, path: editing.path || "", serviceUrl: value });
    saveHost(parts.host);
    editDialog.close();
    toast(`${editing.hostname} now points to ${value}.`);
    health.delete(routeKey(editing));
    afterChange(editing);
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
  const rules = state.routes.filter(other => other.hostname === route.hostname).length;
  $("deleteNote").textContent = [
    rules > 1 ? `All ${rules} path rules of this hostname are deleted.` : "",
    isThisPage(route.hostname) ? "You are using this address right now. You will lose access to this page through it." : ""
  ].join(" ").trim();
  $("deleteNote").hidden = !$("deleteNote").textContent;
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
    renderRoutes();
    refreshHostOptions();
    afterChange(null);
  } catch (err) {
    showError("deleteError", err.message);
    if (err.data?.partial) afterChange(null);
  } finally {
    setBusy(button, false);
  }
});

$("lanAddress").placeholder = DEFAULT_HOST;
$("lanHint").textContent = `Allowed: ${LAN_RANGES}.`;
$("editService").placeholder = `http://${DEFAULT_HOST}:8080`;
$("editHint").textContent = `Must be http(s) on localhost or ${LAN_RANGES}.`;
