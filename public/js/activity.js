// Activity page: every change made through this manager.

import { $, api, capitalize, dayLabel, fullDate, h, icon, plural, renderEmpty, setBusy, state, timeOnly, toast } from "./core.js";
import { renderStats } from "./routes.js";

const ADD = { kind: "add", verb: "Added", base: "add", icon: "plus" };
const EDIT = { kind: "update", verb: "Edited", base: "edit", icon: "edit" };
const DELETE = { kind: "delete", verb: "Deleted", base: "delete", icon: "trash" };
const KINDS = {
  "/add-host": ADD, "/update-host": EDIT, "/delete-host": DELETE,
  "/dns/create": ADD, "/dns/update": EDIT, "/dns/delete": DELETE
};
let activityFilter = "all";
let historyError = null;

let historyToken = 0;
export async function loadHistory({ quiet = false } = {}) {
  const token = ++historyToken;
  const button = $("historyRefresh");
  setBusy(button, true);
  if (!state.historyLoaded && !quiet) $("activityMeta").textContent = "Loading activity…";
  try {
    const { entries } = await api(`/history?limit=${encodeURIComponent($("historyLimit").value)}`);
    if (token !== historyToken) return;
    state.history = entries;
    state.historyLoaded = true;
    historyError = null;
  } catch (error) {
    if (token !== historyToken) return;
    historyError = error.message;
    if (state.historyLoaded && !quiet) toast(`Couldn't refresh activity: ${error.message}`, { kind: "error" });
  } finally {
    if (token === historyToken) {
      setBusy(button, false);
      renderHistory();
      renderStats();
    }
  }
}

/** What an edited entry pointed at before, when that changed. */
function previous(entry) {
  const [before, now] = entry.path === "/update-host"
    ? [entry.before?.service, entry.body?.serviceUrl]
    : [entry.before?.content, entry.saved];
  return before && before !== now ? before : "";
}

export function renderHistory() {
  const list = $("timeline");
  const empty = $("activityEmpty");
  empty.hidden = true;
  if (!state.historyLoaded) {
    list.replaceChildren();
    if (historyError) {
      renderEmpty(empty, {
        iconName: "alert", title: "Couldn't load activity", text: historyError, error: true,
        action: h("button", { class: "btn ghost", type: "button", onclick: () => loadHistory() }, icon("refresh"), "Try again")
      });
    }
    return;
  }

  const filter = activityFilter;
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
    const isDns = entry.path.startsWith("/dns/");
    const record = isDns ? { ...entry.before, ...entry.body, ...(entry.saved ? { content: entry.saved } : {}) } : null;
    const host = isDns ? record.name : entry.body?.hostname;
    const type = isDns && record.type ? `${record.type} record ` : isDns ? "DNS record " : "";
    items.push(h("li", { class: "event", dataset: { kind: meta.kind, failed: String(failed) } },
      h("span", { class: "event-icon", "aria-hidden": "true" }, icon(failed ? "alert" : meta.icon)),
      h("div", { class: "event-main" },
        h("div", { class: "event-title" }, failed ? `Failed to ${meta.base || "change"} ` : `${meta.verb} `, type, host ? h("code", {}, host) : null),
        failed && entry.error ? h("div", { class: "event-error" }, capitalize(entry.error)) : null,
        h("div", { class: "event-meta" },
          entry.body?.serviceUrl ? h("span", {}, "→ ", h("code", {}, entry.body.serviceUrl)) : null,
          record?.content ? h("span", {}, "→ ", h("code", {}, record.content)) : null,
          meta.kind === "update" && !failed && previous(entry) ? h("span", {}, "was ", h("code", {}, previous(entry))) : null,
          entry.user ? h("span", { title: "Signed-in user" }, entry.user) : null,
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
  $("activityMeta").textContent = historyError
    ? `${historyError} Showing the last loaded activity.`
    : `${plural(entries.length, "event")}${entries.length !== state.history.length ? ` of ${state.history.length}` : ""}`;
}

$("activityFilter").addEventListener("click", event => {
  const button = event.target.closest("button[data-filter]");
  if (!button) return;
  activityFilter = button.dataset.filter;
  for (const b of event.currentTarget.children) b.setAttribute("aria-pressed", String(b === button));
  renderHistory();
});
$("historyLimit").addEventListener("change", () => loadHistory());
$("historyRefresh").addEventListener("click", () => loadHistory());
