// Cloudflare API client: tunnel configuration and DNS records.

import fetch from "node-fetch";
import { ACCOUNT_ID, API_TOKEN, CF_API_BASE, TUNNEL_ID, ZONE_ID } from "./config.js";
import { UserError } from "./errors.js";

const TIMEOUT_MS = 15_000;
const CONFIG_PATH = `/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/configurations`;
const DNS_PATH = `/zones/${ZONE_ID}/dns_records`;

function errorText(data) {
  const messages = (data?.errors || []).flatMap(error =>
    [error.message, ...(error.error_chain || []).map(cause => cause.message)]).filter(Boolean);
  return [...new Set(messages)].join("; ").replace(/\.$/, "");
}

async function call(path, { method = "GET", body, permission }) {
  let response, data;
  try {
    response = await fetch(CF_API_BASE + path, {
      method,
      headers: { Authorization: `Bearer ${API_TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // Without a limit one stuck call would block every later change in the write queue.
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    data = await response.json();
  } catch (err) {
    console.error(`cloudflare ${method} ${path.replace(/\?.*/, "")}: ${err.message}`);
    // A write may have been applied even though its answer never arrived.
    const hint = method === "GET" ? "Try again" : "The change may still have been applied, so refresh before retrying";
    throw new UserError(500, `no usable answer from Cloudflare. ${hint}`);
  }
  if (response.ok && data?.success !== false) return data;

  const detail = errorText(data);
  console.error(`cloudflare ${method} ${path.replace(/\?.*/, "")}: HTTP ${response.status} ${detail}`);
  if (response.status === 401 || response.status === 403) {
    throw new UserError(500, `Cloudflare refused the API token${detail ? ` (${detail})` : ""}. It needs the "${permission} Edit" permission`);
  }
  const status = [400, 404, 409, 429].includes(response.status) ? response.status : 500;
  throw new UserError(status, `Cloudflare: ${detail || `HTTP ${response.status}`}`);
}

/* ---------- Write queue ---------- */

// Every change goes through a single queue so two quick changes cannot overwrite each other.
let writeQueue = Promise.resolve();

export function withWriteLock(task) {
  const run = writeQueue.then(task);
  writeQueue = run.catch(() => {});
  return run;
}

/* ---------- Tunnel configuration ---------- */

const tunnelCall = options => call(CONFIG_PATH, { ...options, permission: "Account > Cloudflare Tunnel >" });

// Reads are cached briefly so the dashboard (list, health checks) does not hammer the API.
const CONFIG_TTL_MS = 5000;
let cache = null;
let generation = 0;

/** The whole tunnel config; `ingress` is always an array. */
export async function getTunnelConfig({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CONFIG_TTL_MS) return cache.config;
  const startedAt = generation;
  const data = await tunnelCall({});
  const config = { ...data.result?.config, ingress: data.result?.config?.ingress || [] };
  // A read that began before a change finished must not put the old state back in the cache.
  if (startedAt === generation) cache = { config, at: Date.now() };
  return config;
}

/** Saves the whole config, so settings other than ingress (warp-routing, originRequest) are kept. */
export async function putTunnelConfig(config) {
  generation++;
  cache = null;
  try {
    return await tunnelCall({ method: "PUT", body: { config } });
  } finally {
    generation++;
  }
}

/* ---------- DNS records ---------- */

const dnsCall = (path, options = {}) => call(DNS_PATH + path, { ...options, permission: "Zone > DNS >" });

export async function listDnsRecords(filter = {}) {
  const records = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ ...filter, page, per_page: 100 });
    const data = await dnsCall(`?${query}`);
    records.push(...(data.result || []));
    if (page >= (data.result_info?.total_pages || 1)) return records;
  }
}

export const getDnsRecord = async id => (await dnsCall(`/${id}`)).result;
export const createDnsRecord = async record => (await dnsCall("", { method: "POST", body: record })).result;
// PATCH keeps everything that is not sent, such as tags and record settings.
export const patchDnsRecord = async (id, changes) => (await dnsCall(`/${id}`, { method: "PATCH", body: changes })).result;
export const deleteDnsRecord = id => dnsCall(`/${id}`, { method: "DELETE" });
