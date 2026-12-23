import express from "express";
import fetch from "node-fetch";
import { access, appendFile, copyFile, mkdir, open } from "fs/promises";
import path from "path";
import { AUTH_MODE, authRoutes, clientIp, describeAuth, hostGuard, requireAuth, sameOriginGuard, securityHeaders } from "./auth.js";

const app = express();
app.disable("x-powered-by");
// Behind cloudflared the connection comes from the tunnel; trust its X-Forwarded-Proto for Secure cookies.
app.set("trust proxy", "loopback, uniquelocal");
app.use(securityHeaders);
app.use(hostGuard);
app.use(express.json({ limit: "16kb" }));
app.use(sameOriginGuard);
authRoutes(app);
app.get("/healthz", (req, res) => res.json({ ok: true }));
app.use(requireAuth);
// HTML always revalidates so UI changes show up at once; assets are cached briefly and revalidated by ETag.
app.use(express.static("public", {
  maxAge: "1h",
  setHeaders(res, filePath) {
    if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
  }
}));

const ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const TUNNEL_ID = process.env.CF_TUNNEL_ID;
const API_TOKEN = process.env.CF_API_TOKEN;
const ZONE_ID = process.env.CF_ZONE_ID; // your DNS zone
// Only names inside this domain may be created, changed or deleted.
const ZONE_NAME = (process.env.ZONE_NAME || "itxman.us.kg").trim().toLowerCase().replace(/^\.|\.$/g, "");

const CF_API_BASE = (process.env.CF_API_BASE || "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
const CONFIG_URL = `${CF_API_BASE}/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/configurations`;
const DNS_URL = `${CF_API_BASE}/zones/${ZONE_ID}/dns_records`;
// Activity is an append-only JSON-lines file in DATA_DIR. Mount DATA_DIR as a volume
// (see docker-compose.yml) so the history survives image updates and container rebuilds.
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const LEGACY_LOG_FILE = path.join(process.cwd(), "logs", "requests.log");
const REQUEST_LOG_FILE = process.env.REQUEST_LOG_FILE || path.join(DATA_DIR, "activity.log");
const LOGGED_PATHS = new Set(["/add-host", "/delete-host", "/update-host"]);

// LAN networks whose hosts may be published, as comma-separated IPv4 CIDRs (LAN_NETWORKS).
// localhost is always allowed. Network and broadcast addresses are refused.
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const ipToInt = ip => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const intToIp = n => [24, 16, 8, 0].map(shift => Math.floor(n / 2 ** shift) % 256).join(".");

function parseLanNetworks(value) {
  return value.split(",").map(item => item.trim()).filter(Boolean).map(item => {
    const [ip, bits = "32", extra] = item.split("/");
    const prefix = Number(bits);
    if (extra !== undefined || !IPV4.test(ip) || !/^\d{1,2}$/.test(bits) || prefix < 8 || prefix > 32) {
      throw new Error(`LAN_NETWORKS: "${item}" is not an IPv4 CIDR like 192.168.1.0/24 (prefix /8 to /32)`);
    }
    const size = 2 ** (32 - prefix);
    const base = Math.floor(ipToInt(ip) / size) * size;
    // /31 and /32 have no separate network and broadcast address.
    const first = prefix >= 31 ? base : base + 1;
    const last = prefix >= 31 ? base + size - 1 : base + size - 2;
    return { cidr: `${intToIp(base)}/${prefix}`, first: intToIp(first), last: intToIp(last), firstInt: first, lastInt: last };
  });
}

const LAN_NETWORKS = parseLanNetworks(process.env.LAN_NETWORKS || "192.168.50.0/24");
if (!LAN_NETWORKS.length) throw new Error("LAN_NETWORKS is empty");

function isLanHost(host) {
  if (typeof host !== "string" || !IPV4.test(host)) return false;
  const n = ipToInt(host);
  return LAN_NETWORKS.some(net => n >= net.firstInt && n <= net.lastInt);
}

const allowedServiceHost = host => host === "localhost" || isLanHost(host);
const LAN_DESCRIPTION = ["localhost", ...LAN_NETWORKS.map(net => net.first === net.last ? net.first : `${net.first} - ${net.last}`)].join(", ");

const DEFAULT_SERVICE_HOST = (() => {
  const wanted = (process.env.DEFAULT_SERVICE_HOST || "").trim();
  if (wanted) {
    if (!allowedServiceHost(wanted)) throw new Error(`DEFAULT_SERVICE_HOST ${wanted} is not localhost or inside LAN_NETWORKS`);
    return wanted;
  }
  return isLanHost("192.168.50.205") ? "192.168.50.205" : LAN_NETWORKS[0].first;
})();

console.log(`allowed origins: ${LAN_DESCRIPTION}`);

for (const [name, value] of Object.entries({ CF_ACCOUNT_ID: ACCOUNT_ID, CF_TUNNEL_ID: TUNNEL_ID, CF_API_TOKEN: API_TOKEN, CF_ZONE_ID: ZONE_ID })) {
  if (!value) console.warn(`warning: ${name} is not set`);
}

async function appendRequestLog(entry) {
  await mkdir(path.dirname(REQUEST_LOG_FILE), { recursive: true });
  await appendFile(REQUEST_LOG_FILE, `${JSON.stringify(entry)}\n`, "utf8");
}

const exists = file => access(file).then(() => true, () => false);

// Prepares the activity file: carries over a log from the old location and checks it is writable.
async function initActivityStore() {
  await mkdir(path.dirname(REQUEST_LOG_FILE), { recursive: true });
  if (!process.env.REQUEST_LOG_FILE && !(await exists(REQUEST_LOG_FILE)) && (await exists(LEGACY_LOG_FILE))) {
    await copyFile(LEGACY_LOG_FILE, REQUEST_LOG_FILE);
    console.log(`moved activity history from ${LEGACY_LOG_FILE} to ${REQUEST_LOG_FILE}`);
  }
  await appendFile(REQUEST_LOG_FILE, "");
  console.log(`activity history: ${REQUEST_LOG_FILE}`);
}

async function readRequestHistory(limit = 50) {
  let file;
  try {
    file = await open(REQUEST_LOG_FILE, "r");
    let position = (await file.stat()).size;
    const entries = [];
    let fragments = [];

    // Scan from the newest end. Join split lines before decoding UTF-8.
    function finishLine(first) {
      fragments.push(first);
      const line = Buffer.concat(fragments.reverse()).toString("utf8");
      fragments = [];
      if (!line) return;
      try {
        const entry = JSON.parse(line);
        if (entry) entries.push(entry);
      } catch {
        // Skip incomplete or malformed log lines.
      }
    }

    while (position > 0 && entries.length < limit) {
      const size = Math.min(position, 16 * 1024);
      position -= size;
      const block = Buffer.alloc(size);
      const { bytesRead } = await file.read(block, 0, size, position);
      let end = bytesRead;
      for (let index = end - 1; index >= 0 && entries.length < limit; index--) {
        if (block[index] === 10) {
          finishLine(block.subarray(index + 1, end));
          end = index;
        }
      }
      fragments.push(block.subarray(0, end));
    }
    if (entries.length < limit) finishLine(Buffer.alloc(0));
    return entries;
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  } finally {
    await file?.close();
  }
}

app.use((req, res, next) => {
  const startedAt = Date.now();
  const requestBody = req.body && Object.keys(req.body).length > 0 ? req.body : null;

  res.on("finish", () => {
    if (!LOGGED_PATHS.has(req.path)) {
      return;
    }

    const ip = clientIp(req);

    const entry = {
      timestamp: new Date().toISOString(),
      ip,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
      ...(req.user?.name ? { user: req.user.name } : {}),
      body: requestBody
    };

    appendRequestLog(entry).catch(err => {
      console.error("failed to write request log", err);
    });
  });

  next();
});

function getAuthHeaders() {
  return { "Authorization": `Bearer ${API_TOKEN}` };
}

// Reads are cached briefly so the dashboard (list, health checks) does not hammer the API.
// Every write goes through a single queue so two quick changes cannot overwrite each other.
const INGRESS_TTL_MS = 5000;
let ingressCache = null;
let writeQueue = Promise.resolve();

function withWriteLock(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => {});
  return run;
}

async function getTunnelIngress({ fresh = false } = {}) {
  if (!fresh && ingressCache && Date.now() - ingressCache.at < INGRESS_TTL_MS) {
    return ingressCache.ingress;
  }
  const ingress = await fetchTunnelIngress();
  ingressCache = { ingress, at: Date.now() };
  return ingress;
}

async function fetchTunnelIngress() {
  const currentRes = await fetch(CONFIG_URL, {
    headers: getAuthHeaders()
  });
  const currentData = await currentRes.json();

  if (!currentRes.ok) {
    throw new Error(`failed to fetch tunnel config: ${JSON.stringify(currentData)}`);
  }

  tunnelConfig = currentData.result?.config || {};
  return tunnelConfig.ingress || [];
}

// The whole config is sent back on every change so settings other than ingress
// (warp-routing, global originRequest) are never dropped.
let tunnelConfig = {};

async function updateTunnelIngress(ingress) {
  ingressCache = null;
  const putTunnelRes = await fetch(CONFIG_URL, {
    method: "PUT",
    headers: {
      ...getAuthHeaders(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ config: { ...tunnelConfig, ingress } })
  });
  const tunnelData = await putTunnelRes.json();

  if (!putTunnelRes.ok) {
    throw new Error(`failed to update tunnel config: ${JSON.stringify(tunnelData)}`);
  }
  tunnelConfig = { ...tunnelConfig, ingress };
  ingressCache = { ingress, at: Date.now() };

  return tunnelData;
}

async function deleteDnsRecordsByHostname(hostname) {
  const listRes = await fetch(
    `${DNS_URL}?type=CNAME&name=${encodeURIComponent(hostname)}`,
    { headers: getAuthHeaders() }
  );
  const listData = await listRes.json();

  if (!listRes.ok) {
    throw new Error(`failed to query DNS records: ${JSON.stringify(listData)}`);
  }

  // Only remove records that point at this tunnel; leave unrelated CNAMEs alone.
  const tunnelHost = `${TUNNEL_ID}.cfargotunnel.com`.toLowerCase();
  const records = (listData.result || []).filter(record =>
    record.name?.toLowerCase() === hostname && record.content?.toLowerCase().replace(/\.$/, "") === tunnelHost);
  let deleted = 0;

  for (const record of records) {
    const delRes = await fetch(`${DNS_URL}/${record.id}`, {
      method: "DELETE",
      headers: getAuthHeaders()
    });
    const delData = await delRes.json();

    if (!delRes.ok) {
      throw new Error(`failed to delete DNS record ${record.id}: ${JSON.stringify(delData)}`);
    }

    deleted += 1;
  }

  return {
    found: records.length,
    deleted
  };
}

const HOSTNAME = /^(?=.{1,253}$)((?!-)[a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/i;

/** Lower-cased hostname if it is a valid name inside ZONE_NAME, else null. */
function zoneHostname(value) {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  if (!HOSTNAME.test(name) || !name.endsWith(`.${ZONE_NAME}`)) return null;
  return name;
}

// Only local services may be published: localhost or a host inside LAN_NETWORKS.
function validateServiceUrl(serviceUrl) {
  let url;
  try {
    url = new URL(serviceUrl);
  } catch {
    return "serviceUrl must be a valid URL";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "serviceUrl must use http or https";
  }
  if (!allowedServiceHost(url.hostname)) {
    return `service host must be one of: ${LAN_DESCRIPTION}`;
  }
  if (url.username || url.password) {
    return "serviceUrl must not contain a user name or password";
  }
  return null;
}

function extractServiceHost(service) {
  if (!service || service === "http_status:404") {
    return null;
  }

  try {
    const url = new URL(service);
    return url.hostname;
  } catch {
    return null;
  }
}

app.post("/add-host", (req, res) => withWriteLock(async () => {
  const { serviceUrl } = req.body;
  const skipDns = req.body.skipDns === true;

  if (!req.body.hostname || !serviceUrl) {
    return res.status(400).json({ error: "hostname and serviceUrl required" });
  }

  const hostname = zoneHostname(req.body.hostname);
  if (!hostname) {
    return res.status(400).json({ error: `hostname must be a valid name under ${ZONE_NAME}` });
  }

  const serviceError = typeof serviceUrl === "string" ? validateServiceUrl(serviceUrl) : "serviceUrl must be a string";
  if (serviceError) {
    return res.status(400).json({ error: serviceError });
  }

  try {
    const ingress = await getTunnelIngress({ fresh: true });

    if (ingress.some(entry => entry.hostname?.toLowerCase() === hostname)) {
      return res.status(400).json({ error: "hostname already exists in tunnel" });
    }

    // 2️⃣ Append new hostname to ingress
    const updatedIngress = [
      ...ingress.filter(entry => entry.service !== "http_status:404"),
      { hostname, service: serviceUrl, originRequest: {} },
      { service: "http_status:404" }
    ];

    const tunnelData = await updateTunnelIngress(updatedIngress);

    let dnsData = null;

    // 4️⃣ Create DNS record (only if not skipped)
    if (!skipDns) {
      // Assume tunnel hostname is <TUNNEL_ID>.cfargotunnel.com
      const tunnelHost = `${TUNNEL_ID}.cfargotunnel.com`;
      const dnsRes = await fetch(DNS_URL, {
        method: "POST",
        headers: {
          ...getAuthHeaders(),
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          type: "CNAME",
          name: hostname,
          content: tunnelHost,
          ttl: 120,
          proxied: true
        })
      });

      dnsData = await dnsRes.json();

      if (!dnsRes.ok) {
        return res.status(500).json({ error: "tunnel updated but DNS creation failed", details: dnsData });
      }
    }

    res.json({
      tunnel: tunnelData,
      dns: skipDns ? { skipped: true } : dnsData
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "failed to update tunnel or DNS" });
  }
}));

app.post("/delete-host", (req, res) => withWriteLock(async () => {
  const hostname = zoneHostname(req.body.hostname);

  if (!hostname) {
    return res.status(400).json({ error: `hostname must be a valid name under ${ZONE_NAME}` });
  }

  try {
    const ingress = await getTunnelIngress({ fresh: true });
    const routes = ingress.filter(entry => entry.service !== "http_status:404");
    const hostnameExists = routes.some(entry => entry.hostname?.toLowerCase() === hostname);

    if (!hostnameExists) {
      return res.status(404).json({ error: "hostname not found in tunnel" });
    }

    const updatedIngress = [
      ...routes.filter(entry => entry.hostname?.toLowerCase() !== hostname),
      { service: "http_status:404" }
    ];

    const tunnelData = await updateTunnelIngress(updatedIngress);
    const dnsResult = await deleteDnsRecordsByHostname(hostname);

    res.json({
      tunnel: tunnelData,
      dns: dnsResult.found > 0
        ? { deleted: dnsResult.deleted }
        : { skipped: true, message: "no matching DNS records found" }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "failed to delete hostname from tunnel or DNS" });
  }
}));

// Points an existing hostname at a different origin service. DNS is left untouched.
app.post("/update-host", (req, res) => withWriteLock(async () => {
  const { serviceUrl } = req.body;
  const hostname = zoneHostname(req.body.hostname);

  if (!hostname || !serviceUrl) {
    return res.status(400).json({ error: `hostname (under ${ZONE_NAME}) and serviceUrl required` });
  }

  const serviceError = typeof serviceUrl === "string" ? validateServiceUrl(serviceUrl) : "serviceUrl must be a string";
  if (serviceError) {
    return res.status(400).json({ error: serviceError });
  }

  try {
    const ingress = await getTunnelIngress({ fresh: true });
    if (!ingress.some(entry => entry.hostname?.toLowerCase() === hostname)) {
      return res.status(404).json({ error: "hostname not found in tunnel" });
    }

    const updatedIngress = ingress.map(entry =>
      entry.hostname?.toLowerCase() === hostname ? { ...entry, service: serviceUrl } : entry
    );
    const tunnelData = await updateTunnelIngress(updatedIngress);
    res.json({ tunnel: tunnelData });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "failed to update hostname" });
  }
}));

function publicRoute(entry) {
  return { hostname: entry.hostname, service: entry.service, ...(entry.path ? { path: entry.path } : {}) };
}

// Every published hostname in the tunnel.
// Settings the dashboard needs, so the UI always matches the server's rules.
app.get("/config", (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.json({
    zoneName: ZONE_NAME,
    defaultServiceHost: DEFAULT_SERVICE_HOST,
    lanNetworks: LAN_NETWORKS.map(({ cidr, first, last }) => ({ cidr, first, last }))
  });
});

app.get("/routes", async (req, res) => {
  try {
    const ingress = await getTunnelIngress({ fresh: req.query.fresh === "1" });
    const entries = ingress.filter(entry => entry.hostname && entry.service).map(publicRoute);
    res.json({ count: entries.length, entries });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "failed to list routes" });
  }
});

// Tells whether the origin behind a configured hostname answers. Only services that are
// already routed by the tunnel can be checked, so this cannot be used to probe arbitrary hosts.
app.get("/check", async (req, res) => {
  const hostname = (req.query.hostname || "").toString().trim().toLowerCase();
  if (!hostname) {
    return res.status(400).json({ error: "hostname required" });
  }

  let route;
  try {
    route = (await getTunnelIngress()).find(entry => entry.hostname?.toLowerCase() === hostname);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "failed to read tunnel config" });
  }
  if (!route) {
    return res.status(404).json({ error: "hostname not found in tunnel" });
  }
  if (validateServiceUrl(route.service)) {
    return res.json({ reachable: null, reason: "service type cannot be checked" });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  const startedAt = Date.now();
  try {
    const response = await fetch(route.service, { method: "GET", redirect: "manual", signal: controller.signal });
    response.body?.resume?.();
    res.json({ reachable: true, status: response.status, ms: Date.now() - startedAt });
  } catch (err) {
    const reason = err.name === "AbortError" ? "timed out" : (err.code || "connection failed");
    res.json({ reachable: false, reason, ms: Date.now() - startedAt });
  } finally {
    clearTimeout(timer);
  }
});

app.get("/history", async (req, res) => {
  const limitParam = Number.parseInt(req.query.limit, 10);
  const limit = Number.isFinite(limitParam)
    ? Math.min(Math.max(limitParam, 1), 200)
    : 50;

  try {
    const entries = await readRequestHistory(limit);
    res.json({ count: entries.length, entries });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "failed to read request history" });
  }
});

app.get("/tunnels", async (req, res) => {
  const serviceHost = (req.query.serviceHost || DEFAULT_SERVICE_HOST).toString().trim();

  if (!serviceHost) {
    return res.status(400).json({ error: "serviceHost required" });
  }

  try {
    const ingress = await getTunnelIngress();
    const entries = ingress
      .filter(entry => entry.hostname && entry.service)
      .filter(entry => extractServiceHost(entry.service) === serviceHost)
      .map(entry => ({
        hostname: entry.hostname,
        service: entry.service
      }));

    res.json({
      serviceHost,
      count: entries.length,
      entries
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "failed to list tunnels" });
  }
});

// Malformed JSON and other errors answer in JSON, which the UI can show.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({ error: status === 400 ? "request body is not valid JSON" : "unexpected server error" });
});

const PORT = Number(process.env.PORT) || 3333;

initActivityStore().catch(err => {
  console.error(`warning: activity history is not writable (${REQUEST_LOG_FILE}): ${err.message}`);
});

console.log(describeAuth());
if (AUTH_MODE === "none") console.log("tip: set AUTH_MODE=cloudflare-access or password to protect direct access to this port");

app.listen(PORT, () => {
  console.log(`Tunnel + DNS Manager running on http://localhost:${PORT}`);
});
