// Shared by every page: settings, state, DOM helpers, API calls, toasts and dialogs.

export const $ = id => document.getElementById(id);
export const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ } }
};

/** Loaded data that more than one page uses. */
export const state = {
  routes: [],
  routesLoaded: false,
  history: [],
  historyLoaded: false
};

/* ---------- Helpers ---------- */

export function h(tag, props = {}, ...children) {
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

export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

export async function api(path, body) {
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

export const capitalize = text => text ? text[0].toUpperCase() + text.slice(1) : text;
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const relFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
export const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
export const timeOnly = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });

export function timeAgo(date) {
  const seconds = Math.round((date - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return "just now";
  if (abs < 3600) return relFormat.format(Math.round(seconds / 60), "minute");
  if (abs < 86400) return relFormat.format(Math.round(seconds / 3600), "hour");
  if (abs < 86400 * 30) return relFormat.format(Math.round(seconds / 86400), "day");
  return fullDate.format(date);
}

export function dayLabel(date) {
  const start = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((start(new Date()) - start(date)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return dayFormat.format(date);
}

export function parseService(service) {
  try {
    const url = new URL(service);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return { protocol: url.protocol.replace(":", ""), host: url.hostname, port, path: url.pathname === "/" ? "" : url.pathname };
  } catch {
    return null;
  }
}

/** Text with every match of the query wrapped in <mark>. */
export function highlight(text, query) {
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

export async function copyText(text) {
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

export function setBusy(button, busy) {
  button.disabled = busy;
  if (busy) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

/* ---------- Toasts ---------- */

export function toast(text, { kind = "ok", action, duration = 5000 } = {}) {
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

/* ---------- Settings from the server ---------- */

// The rules live in .env. Without them the page could show or accept the wrong things, so stop here.
export const CONFIG = await api("/config").catch(error => {
  $("main").replaceChildren(h("div", { class: "card" }, h("div", { class: "empty", dataset: { error: "true" } },
    icon("alert"), h("strong", {}, "Couldn't load the settings"), h("span", {}, error.message), h("br"),
    h("button", { class: "btn ghost", type: "button", onclick: () => location.reload() }, icon("refresh"), "Try again"))));
  throw error;
});
export const ZONE = CONFIG.zoneName;
export const SUFFIX = "." + ZONE;
const LAN_NETWORKS = CONFIG.lanNetworks
  .map(net => ({ ...net, firstInt: ipToInt(net.first), lastInt: ipToInt(net.last) }));
export const DEFAULT_HOST = CONFIG.defaultServiceHost;
/** "192.168.50.1–254, 10.0.0.1–10.0.0.254" for hints and errors. */
export const LAN_RANGES = LAN_NETWORKS.map(net => {
  if (net.first === net.last) return net.first;
  const a = net.first.split("."), b = net.last.split(".");
  return a.slice(0, 3).join(".") === b.slice(0, 3).join(".") ? `${net.first}–${b[3]}` : `${net.first}–${net.last}`;
}).join(", ");
/** Common leading part of the first network, used to prefill the custom address, e.g. "192.168.50.". */
export const LAN_PREFIX = (() => {
  const a = LAN_NETWORKS[0].first.split("."), b = LAN_NETWORKS[0].last.split(".");
  let i = 0;
  while (i < 3 && a[i] === b[i]) i++;
  return i ? a.slice(0, i).join(".") + "." : "";
})();

function ipToInt(ip) {
  return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

export function isLanHost(host) {
  if (typeof host !== "string") return false;
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p) && String(Number(p)) === p && Number(p) <= 255)) return false;
  const n = ipToInt(host);
  return LAN_NETWORKS.some(net => n >= net.firstInt && n <= net.lastInt);
}

export const allowedHost = host => host === "localhost" || isLanHost(host);

/** Turns "https://App.example.com/x" or "app.example.com" into "app". */
export function normalizePrefix(value) {
  let prefix = value.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  if (prefix === ZONE) return "";
  if (prefix.endsWith(SUFFIX)) prefix = prefix.slice(0, -SUFFIX.length);
  return prefix;
}

/* ---------- Tables and dialogs ---------- */

export function renderSkeleton(body, widths) {
  body.replaceChildren(...Array.from({ length: 5 }, () =>
    h("tr", { class: "skeleton" }, ...widths.map(w => h("td", {}, h("span", { style: `width:${w}rem;max-width:100%` }))))));
}

export function renderEmpty(target, { iconName, title, text, action, error = false }) {
  target.dataset.error = String(error);
  target.replaceChildren(icon(iconName), h("strong", {}, title), h("span", {}, text), action || null);
  target.hidden = false;
}

/** Makes the column headers of a table sort it. `sort` is { key, dir } and is changed in place. */
export function setupSort(table, sort, storeKey, render) {
  const buttons = table.querySelectorAll(".sort");
  const mark = () => {
    for (const button of buttons) {
      const active = button.dataset.sort === sort.key;
      button.closest("th").setAttribute("aria-sort", !active ? "none" : sort.dir > 0 ? "ascending" : "descending");
    }
  };
  for (const button of buttons) {
    button.addEventListener("click", () => {
      sort.dir = sort.key === button.dataset.sort ? -sort.dir : 1;
      sort.key = button.dataset.sort;
      store.set(storeKey, sort);
      mark();
      render();
    });
  }
  mark();
}

/** Search box: calls onChange with the lower-cased query; Escape clears it. */
export function setupSearch(input, onChange, onEnter) {
  let timer;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => onChange(input.value.trim().toLowerCase()), 80);
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Escape" && input.value) {
      event.stopPropagation();
      clearTimeout(timer);
      input.value = "";
      onChange("");
    } else if (event.key === "Enter") {
      onEnter?.();
    }
  });
}

export function downloadCsv(name, header, rows) {
  const cell = raw => {
    const text = String(raw ?? "");
    const value = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text; // keep spreadsheets from running formulas
    return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  };
  const csv = [header, ...rows].map(row => row.map(cell).join(",")).join("\n") + "\n";
  const link = h("a", { href: URL.createObjectURL(new Blob([csv], { type: "text/csv" })), download: `${name}-${new Date().toISOString().slice(0, 10)}.csv` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function showError(id, text, focus) {
  $(id).textContent = text;
  $(id).hidden = !text;
  focus?.focus();
}

/** True when a public name is the address this page is open on. */
export const isThisPage = hostname => hostname === location.hostname;

for (const dialog of document.querySelectorAll("dialog")) {
  // Close on backdrop click and on any [data-close] button.
  dialog.addEventListener("click", event => {
    if (event.target === dialog || event.target.closest("[data-close]")) dialog.close();
  });
}
