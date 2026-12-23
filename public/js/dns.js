// DNS page: every record of the zone, with add, edit and delete.

import {
  $, CONFIG, SUFFIX, ZONE, api, copyText, downloadCsv, h, highlight, icon, isThisPage, plural, renderEmpty, renderSkeleton,
  setBusy, setupSearch, setupSort, showError, state, store, toast
} from "./core.js";
import { loadHistory } from "./activity.js";
import { onRoutesChange } from "./routes.js";

const PROXYABLE = ["A", "AAAA", "CNAME"];
const TTLS = { 1: "Auto", 60: "1 min", 120: "2 min", 300: "5 min", 600: "10 min", 900: "15 min", 1800: "30 min", 3600: "1 hour", 7200: "2 hours", 18000: "5 hours", 43200: "12 hours", 86400: "1 day" };
const ttlLabel = ttl => TTLS[ttl] || `${ttl} s`;

/** Form fields per type. Fields with `data` go into the record's structured data. */
const FIELDS = {
  A: [{ key: "content", label: "IPv4 address", placeholder: "203.0.113.10" }],
  AAAA: [{ key: "content", label: "IPv6 address", placeholder: "2001:db8::10" }],
  CNAME: [{ key: "content", label: "Target", placeholder: "host.example.com" }],
  TXT: [{ key: "content", label: "Text", placeholder: "v=spf1 include:_spf.example.com ~all" }],
  MX: [{ key: "content", label: "Mail server", placeholder: "mail.example.com" }, { key: "priority", label: "Priority", number: 65535, value: 10 }],
  NS: [{ key: "content", label: "Name server", placeholder: "ns1.example.com" }],
  SRV: [
    { key: "target", label: "Target", placeholder: "sip.example.com", data: true },
    { key: "port", label: "Port", number: 65535, value: "", data: true },
    { key: "priority", label: "Priority", number: 65535, value: 10, data: true },
    { key: "weight", label: "Weight", number: 65535, value: 5, data: true }
  ],
  CAA: [
    { key: "value", label: "Certificate authority", placeholder: "letsencrypt.org", data: true },
    { key: "tag", label: "Allows", options: { issue: "Certificates", issuewild: "Wildcard certificates", iodef: "Violation reports" }, data: true },
    { key: "flags", label: "Flags", number: 255, value: 0, data: true }
  ]
};

const body = $("dnsBody");
const sort = store.get("tm-dns-sort", { key: "name", dir: 1 });
let records = [];
let loaded = false;
let loadError = null;
let query = "";
let filter = "all";

/* ---------- List ---------- */

const contentText = record => record.priority != null ? `${record.priority} ${record.content}` : record.content;

/** The route that answers for a name: an exact one, or a wildcard. */
const routeFor = name => state.routes.find(route => route.hostname === name) ||
  state.routes.find(route => route.hostname.startsWith("*.") && name.endsWith(route.hostname.slice(1)));

/** A record that points at the tunnel although no route uses it: usually left over. */
const isUnused = record => record.tunnel && state.routesLoaded && !record.name.startsWith("*.") && !routeFor(record.name);

const FILTERS = {
  tunnel: { label: "Tunnel", test: record => record.tunnel },
  unused: { label: "No route", test: isUnused }
};
const matchesFilter = record => filter === "all" || (FILTERS[filter] ? FILTERS[filter].test(record) : record.type === filter);

function visibleRecords() {
  return records
    .filter(matchesFilter)
    .filter(record => !query || [record.name, record.content, record.comment, record.type].some(text => text.toLowerCase().includes(query)))
    .sort((a, b) => sort.dir * a[sort.key].localeCompare(b[sort.key], undefined, { numeric: true }) || a.name.localeCompare(b.name));
}

function renderFilters() {
  const chip = (value, label, count) => h("button", {
    class: "chip", type: "button", "aria-pressed": String(filter === value), dataset: { filter: value }
  }, label, h("span", { class: "count" }, String(count)));
  const types = [...new Set(records.map(record => record.type))].sort();
  if (filter !== "all" && !records.some(matchesFilter)) filter = "all";
  $("dnsFilters").replaceChildren(
    chip("all", "All", records.length),
    ...types.map(type => chip(type, type, records.filter(record => record.type === type).length)),
    ...Object.entries(FILTERS).map(([key, { label, test }]) => [key, label, records.filter(test).length])
      .filter(([, , count]) => count).map(args => chip(...args))
  );
}

function recordRow(record) {
  const editable = !record.readOnly && CONFIG.dnsTypes.includes(record.type);
  const action = (act, title, iconName, extra = "") => h("button", {
    class: `icon-btn ${extra}`, type: "button", title, "aria-label": `${title}: ${record.type} ${record.name}`, dataset: { act }
  }, icon(iconName));
  return h("tr", { dataset: { id: record.id } },
    h("td", { class: "col-type" }, h("span", { class: "type-tag" }, record.type)),
    h("td", {},
      h("span", { class: "record-name" }, ...highlight(record.name, query)),
      isUnused(record) ? h("span", { class: "path-tag warn", title: "Points at the tunnel, but no route uses this name" }, "no route") : null,
      record.comment ? h("span", { class: "status-note" }, ...highlight(record.comment, query)) : null),
    h("td", {}, h("span", { class: "service" }, record.tunnel && !query ? "This tunnel" : highlight(contentText(record), query))),
    h("td", { class: "col-proxy" },
      record.proxied ? h("span", { class: "pill" }, "Proxied") : h("span", { class: "status-note" }, `DNS only · ${ttlLabel(record.ttl)}`)),
    h("td", { class: "col-actions" }, h("div", { class: "row-actions" },
      action("copy", "Copy content", "copy"),
      editable ? action("edit", "Edit", "edit") : null,
      record.readOnly
        ? h("span", { class: "icon-btn static", title: "Managed by another Cloudflare service", role: "img", "aria-label": "Managed by another Cloudflare service" }, icon("lock"))
        : action("delete", "Delete", "trash", "danger")))
  );
}

function renderDns() {
  const empty = $("dnsEmpty");
  empty.hidden = true;
  $("dnsWrap").hidden = false;
  if (!loaded) {
    if (!loadError) return renderSkeleton(body, [3, 14, 14, 5, 5]);
    $("dnsWrap").hidden = true;
    return renderEmpty(empty, {
      iconName: "alert", title: "Couldn't load DNS records", text: loadError, error: true,
      action: h("button", { class: "btn ghost", type: "button", onclick: () => loadDns() }, icon("refresh"), "Try again")
    });
  }
  renderFilters();
  const rows = visibleRecords();
  body.replaceChildren(...rows.map(recordRow));
  $("dnsMeta").textContent = rows.length === records.length ? plural(records.length, "record") : `Showing ${rows.length} of ${plural(records.length, "record")}`;
  if (rows.length) return;
  $("dnsWrap").hidden = true;
  renderEmpty(empty, records.length
    ? { iconName: "search", title: "No matching records", text: "Try a different search or filter." }
    : { iconName: "globe", title: "No records yet", text: `Add the first DNS record for ${ZONE}.` });
}

let loadToken = 0;
export async function loadDns() {
  const token = ++loadToken;
  setBusy($("dnsRefresh"), true);
  if (!loaded) { loadError = null; renderDns(); }
  try {
    const { entries } = await api("/dns");
    if (token !== loadToken) return;
    records = entries;
    loaded = true;
  } catch (error) {
    if (token !== loadToken) return;
    if (loaded) toast(`Couldn't refresh: ${error.message.replace(/\.$/, "")}. Showing the last loaded records.`, { kind: "error" });
    else loadError = error.message;
  } finally {
    if (token === loadToken) {
      setBusy($("dnsRefresh"), false);
      renderDns();
    }
  }
}

/** Called each time the page is opened. Route changes also change records, so always reload. */
export const showDns = () => loadDns();

async function afterChange(id) {
  loadHistory({ quiet: true });
  await loadDns();
  const row = body.querySelector(`tr[data-id="${CSS.escape(id || "")}"]`);
  row?.classList.add("flash");
  row?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

onRoutesChange(() => { if (loaded) renderDns(); });
setupSort($("dnsWrap"), sort, "tm-dns-sort", renderDns);
setupSearch($("dnsSearch"), value => { query = value; renderDns(); });
$("dnsRefresh").addEventListener("click", () => loadDns());
$("dnsNew").addEventListener("click", () => openDnsDrawer());
$("dnsFilters").addEventListener("click", event => {
  const chip = event.target.closest("button[data-filter]");
  if (!chip) return;
  filter = chip.dataset.filter;
  renderDns();
});
$("dnsExport").addEventListener("click", () => {
  const rows = visibleRecords();
  if (!rows.length) return toast("Nothing to export.", { kind: "error" });
  downloadCsv("dns-records", ["type", "name", "content", "priority", "ttl", "proxied", "comment"],
    rows.map(r => [r.type, r.name, r.content, r.priority, r.ttl, r.proxied, r.comment]));
  toast(`Exported ${plural(rows.length, "record")}.`, { duration: 2500 });
});
body.addEventListener("click", async event => {
  const button = event.target.closest("button[data-act]");
  const record = button && records.find(r => r.id === button.closest("tr").dataset.id);
  if (!record) return;
  if (button.dataset.act === "edit") return openDnsDrawer(record);
  if (button.dataset.act === "delete") return openDnsDelete(record);
  try {
    await copyText(record.content);
    toast("Copied the record's content.", { duration: 2200 });
  } catch {
    toast("Couldn't copy to the clipboard.", { kind: "error" });
  }
});

/* ---------- Add and edit ---------- */

const drawer = $("dnsDrawer");
const form = $("dnsForm");
const typeInput = $("dnsType");
const nameInput = $("dnsName");
const ttlInput = $("dnsTtl");
const proxiedInput = $("dnsProxied");
const submit = $("dnsSubmit");
let editing = null;

typeInput.replaceChildren(...CONFIG.dnsTypes.map(type => h("option", { value: type }, type)));

/** Full name for what was typed: "app", "@", or a pasted full name. */
function fullName() {
  const name = nameInput.value.trim().toLowerCase().replace(/\.$/, "");
  if (!name || name === "@" || name === ZONE) return ZONE;
  return name.endsWith(SUFFIX) ? name : name + SUFFIX;
}

function renderFields(record) {
  $("dnsFields").replaceChildren(...FIELDS[typeInput.value].map(field => {
    const value = (field.data ? record?.data?.[field.key] : record?.[field.key]) ?? field.value ?? "";
    const attributes = { id: `dns-${field.key}`, spellcheck: "false", autocapitalize: "none", autocomplete: "off" };
    const input = field.options
      ? h("select", attributes, ...Object.entries(field.options).map(([key, label]) => h("option", { value: key }, `${label} (${key})`)))
      : h("input", { ...attributes, placeholder: field.placeholder, ...(field.number ? { type: "number", min: 0, max: field.number, inputmode: "numeric" } : { type: "text" }) });
    input.value = field.options && !value ? Object.keys(field.options)[0] : value;
    return h("div", { class: field.number || field.options ? "" : "wide" }, h("label", { class: "sub", for: input.id }, field.label), input);
  }));
}

function updateForm() {
  const proxyable = PROXYABLE.includes(typeInput.value);
  $("dnsProxiedField").hidden = !proxyable;
  const proxied = proxyable && proxiedInput.checked;
  ttlInput.disabled = proxied;
  if (proxied) ttlInput.value = "1";
  $("dnsNameHint").textContent = `Full name: ${fullName()}`;
  const route = editing?.tunnel && routeFor(editing.name);
  const changes = editing && (fullName() !== editing.name || ($("dns-content") && $("dns-content").value.trim() !== editing.content));
  const note = !changes ? "" : isThisPage(editing.name)
    ? "You are using this address right now. A wrong value cuts off your access to this page."
    : route ? `The route ${route.hostname} depends on this record and may stop working.` : "";
  $("dnsNote").textContent = note;
  $("dnsNote").hidden = !note;
  showError("dnsError", "");
}

export function openDnsDrawer(record = null) {
  if (drawer.open) return;
  editing = record;
  form.reset();
  $("dnsDrawerTitle").textContent = record ? "Edit DNS record" : "New DNS record";
  $("dnsSubmitLabel").textContent = record ? "Save changes" : "Create record";
  typeInput.disabled = !!record; // Cloudflare treats another type as another record
  const ttl = record?.ttl ?? 1;
  ttlInput.replaceChildren(...Object.keys({ ...TTLS, [ttl]: "" }).map(value => h("option", { value }, ttlLabel(value))));
  ttlInput.value = String(ttl);
  if (record) {
    typeInput.value = record.type;
    nameInput.value = record.name === ZONE ? "@" : record.name.slice(0, -SUFFIX.length);
    proxiedInput.checked = record.proxied;
    $("dnsComment").value = record.comment;
  }
  renderFields(record);
  updateForm();
  drawer.showModal();
  (record ? $("dnsFields").querySelector("input") : nameInput).focus();
}

typeInput.addEventListener("change", () => { renderFields(); updateForm(); });
form.addEventListener("input", updateForm);

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (submit.disabled) return;
  if (!nameInput.value.trim()) return showError("dnsError", `Enter a name, or @ for ${ZONE} itself.`, nameInput);
  const type = typeInput.value;
  const record = { type, name: fullName(), ttl: Number(ttlInput.value), comment: $("dnsComment").value };
  if (PROXYABLE.includes(type)) record.proxied = proxiedInput.checked;
  for (const field of FIELDS[type]) {
    const input = $(`dns-${field.key}`);
    if (!input.value.trim()) return showError("dnsError", `${field.label} is required.`, input);
    const value = field.number ? Number(input.value) : input.value.trim();
    if (field.data) (record.data ??= {})[field.key] = value;
    else record[field.key] = value;
  }
  setBusy(submit, true);
  try {
    const result = editing
      ? await api("/dns/update", { ...record, id: editing.id, modifiedOn: editing.modifiedOn })
      : await api("/dns/create", record);
    drawer.close();
    toast(`${editing ? "Saved" : "Created"} ${type} record ${record.name}.`);
    afterChange(result.record.id);
  } catch (error) {
    showError("dnsError", error.message);
  } finally {
    setBusy(submit, false);
  }
});

/* ---------- Delete ---------- */

const deleteDialog = $("dnsDeleteDialog");
const deleteForm = $("dnsDeleteForm");
let deleting = null;

function openDnsDelete(record) {
  deleting = record;
  $("dnsDeleteName").textContent = `${record.type} ${record.name}`;
  $("dnsDeleteContent").textContent = contentText(record);
  const route = record.tunnel && routeFor(record.name);
  const note = isThisPage(record.name)
    ? "You are using this address right now. You will lose access to this page through it."
    : route ? `The route ${route.hostname} stays in the tunnel, but visitors will no longer reach it.` : "";
  $("dnsDeleteNote").textContent = note;
  $("dnsDeleteNote").hidden = !note;
  showError("dnsDeleteError", "");
  deleteDialog.showModal();
  deleteForm.querySelector("[data-close]").focus();
}

deleteForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = deleteForm.querySelector("[type=submit]");
  if (button.disabled || !deleting) return;
  setBusy(button, true);
  try {
    await api("/dns/delete", { id: deleting.id, modifiedOn: deleting.modifiedOn });
    deleteDialog.close();
    toast(`Deleted ${deleting.type} record ${deleting.name}.`);
    afterChange();
  } catch (error) {
    showError("dnsDeleteError", error.message);
  } finally {
    setBusy(button, false);
  }
});
