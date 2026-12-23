// Tunnel Manager: HTTP API and static dashboard.

import express from "express";
import fetch from "node-fetch";
import { createHash } from "crypto";
import { readFileSync, readdirSync } from "fs";
import https from "https";
import path from "path";
import { AUTH_MODE, authRoutes, describeAuth, hostGuard, requireAuth, sameOriginGuard, securityHeaders } from "./auth.js";
import { initActivityStore, readRequestHistory, recordActivity } from "./lib/activity.js";
import {
  createDnsRecord, deleteDnsRecord, getDnsRecord, getTunnelConfig, listDnsRecords, patchDnsRecord, putTunnelConfig, withWriteLock
} from "./lib/cloudflare.js";
import { DEFAULT_SERVICE_HOST, LAN_DESCRIPTION, LAN_NETWORKS, PORT, REQUEST_LOG_FILE, TUNNEL_HOST, ZONE_NAME } from "./lib/config.js";
import { UserError } from "./lib/errors.js";
import { addRoute, findRoutes, removeRoute, routeName } from "./lib/ingress.js";
import { checkServiceUrl, DNS_TYPES, dnsRecord, existingRouteName, newRouteName, recordId } from "./lib/validate.js";

/* ---------- Build id ---------- */

// A hash of every shipped file. It tells you which code is running, and it is part of all script
// and style addresses, so no cache (browser, Cloudflare edge) can mix files from two versions.
const listFiles = dir => readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? listFiles(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
const BUILD = ["server.js", "auth.js", ...listFiles("lib"), ...listFiles("public")].sort()
  .reduce((hash, file) => hash.update(file).update(readFileSync(file)), createHash("sha256"))
  .digest("hex").slice(0, 12);

const page = name => {
  const html = readFileSync(path.join("public", name), "utf8")
    .replace(/(src|href)="\/([\w/-]+\.(?:js|css))"/g, `$1="/v/${BUILD}/$2"`);
  return (req, res) => res.setHeader("Cache-Control", "no-cache").type("html").send(html);
};

/* ---------- Middleware ---------- */

const app = express();
app.disable("x-powered-by");
// Behind cloudflared the connection comes from the tunnel; trust its X-Forwarded-Proto for Secure cookies.
app.set("trust proxy", "loopback, uniquelocal");
// /v/<build>/js/x.js is /js/x.js. This runs first so the login rules below see the real path.
app.use((req, res, next) => {
  req.url = req.url.replace(/^\/v\/[0-9a-f]+\//, "/");
  next();
});
app.use(securityHeaders);
app.use(hostGuard);
app.use(express.json({ limit: "16kb" }));
app.use(sameOriginGuard);
authRoutes(app, page("login.html"));
app.get("/healthz", (req, res) => res.json({ ok: true }));
app.use(requireAuth);

app.get(["/", "/index.html"], page("index.html"));
// Old bookmark for the list of one host.
app.get("/tunnels-192.html", (req, res) => res.redirect(302, `/?host=${encodeURIComponent(DEFAULT_SERVICE_HOST)}#routes`));
app.use(express.static("public", {
  index: false,
  setHeaders: res => res.setHeader("Cache-Control", "no-cache") // revalidated by ETag
}));

// Runs an async handler and passes its errors to the error handler.
const handle = task => (req, res, next) => Promise.resolve(task(req, res)).catch(next);
// A handler that changes something: recorded in the activity log and run one at a time.
const change = task => [recordActivity, handle((req, res) => withWriteLock(() => task(req, res)))];

/* ---------- Settings ---------- */

// The dashboard reads its rules from here, so the UI always matches the server.
app.get("/config", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    build: BUILD,
    zoneName: ZONE_NAME,
    tunnelHost: TUNNEL_HOST,
    defaultServiceHost: DEFAULT_SERVICE_HOST,
    lanNetworks: LAN_NETWORKS,
    dnsTypes: DNS_TYPES
  });
});

/* ---------- Routes ---------- */

const isTunnelRecord = record => record.type === "CNAME" && record.content?.toLowerCase().replace(/\.$/, "") === TUNNEL_HOST;

const publicRoutes = ingress => ingress
  .filter(entry => routeName(entry) && entry.service)
  .map(entry => ({ hostname: routeName(entry), service: entry.service, ...(entry.path ? { path: entry.path } : {}) }));

app.get("/routes", handle(async (req, res) => {
  const { ingress } = await getTunnelConfig({ fresh: req.query.fresh === "1" });
  const entries = publicRoutes(ingress);
  res.json({ count: entries.length, entries });
}));

app.get("/tunnels", handle(async (req, res) => {
  const serviceHost = (req.query.serviceHost || DEFAULT_SERVICE_HOST).toString().trim();
  const { ingress } = await getTunnelConfig();
  const entries = publicRoutes(ingress).filter(entry => URL.canParse(entry.service) && new URL(entry.service).hostname === serviceHost);
  res.json({ serviceHost, count: entries.length, entries });
}));

app.post("/add-host", change(async (req, res) => {
  const hostname = newRouteName(req.body.hostname);
  const service = checkServiceUrl(req.body.serviceUrl);
  const config = await getTunnelConfig({ fresh: true });
  if (findRoutes(config.ingress, hostname).length) throw new UserError(400, "hostname already exists in tunnel");

  const tunnel = await putTunnelConfig({ ...config, ingress: addRoute(config.ingress, { hostname, service, originRequest: {} }) });
  if (req.body.skipDns === true) return res.json({ tunnel, dns: { skipped: true } });

  try {
    const dns = await createDnsRecord({ type: "CNAME", name: hostname, content: TUNNEL_HOST, ttl: 1, proxied: true });
    res.json({ tunnel, dns });
  } catch (err) {
    throw new UserError(500, `the route was created, but its DNS record was not. ${err.message}`, { partial: true });
  }
}));

// Points an existing route at a different origin. DNS is left untouched.
app.post("/update-host", change(async (req, res) => {
  const hostname = existingRouteName(req.body.hostname);
  const service = checkServiceUrl(req.body.serviceUrl);
  const routePath = typeof req.body.path === "string" ? req.body.path : undefined;
  const config = await getTunnelConfig({ fresh: true });
  const targets = findRoutes(config.ingress, hostname, routePath);
  if (!targets.length) throw new UserError(404, "hostname not found in tunnel");
  // Without a path it would be a guess which rule is meant, and all of them would be overwritten.
  if (targets.length > 1) throw new UserError(409, "this hostname has several path rules; send the path of the one to change");

  res.locals.before = { service: targets[0].service };
  const ingress = config.ingress.map(entry => entry === targets[0] ? { ...entry, service } : entry);
  res.json({ tunnel: await putTunnelConfig({ ...config, ingress }) });
}));

app.post("/delete-host", change(async (req, res) => {
  const hostname = existingRouteName(req.body.hostname);
  const config = await getTunnelConfig({ fresh: true });
  const targets = findRoutes(config.ingress, hostname);
  if (!targets.length) throw new UserError(404, "hostname not found in tunnel");

  res.locals.before = { services: targets.map(entry => entry.service) };
  const tunnel = await putTunnelConfig({ ...config, ingress: removeRoute(config.ingress, hostname) });
  let deleted = 0;
  try {
    // Only remove records that point at this tunnel; leave unrelated CNAMEs alone.
    const records = (await listDnsRecords({ type: "CNAME", name: hostname }))
      .filter(record => isTunnelRecord(record) && record.name.toLowerCase() === hostname);
    for (const record of records) {
      await deleteDnsRecord(record.id);
      deleted++;
    }
  } catch (err) {
    throw new UserError(500, `the route was deleted, but its DNS record was not. ${err.message}`, { partial: true });
  }
  res.json({ tunnel, dns: { deleted } });
}));

// Tells whether the origin behind a route answers. Only services that are already routed
// can be checked, so this cannot be used to probe arbitrary hosts.
const insecureAgent = new https.Agent({ rejectUnauthorized: false });
app.get("/check", handle(async (req, res) => {
  const hostname = existingRouteName(req.query.hostname);
  const config = await getTunnelConfig();
  const [route] = findRoutes(config.ingress, hostname, typeof req.query.path === "string" ? req.query.path : undefined);
  if (!route) throw new UserError(404, "hostname not found in tunnel");
  try {
    checkServiceUrl(route.service);
  } catch {
    return res.json({ reachable: null, reason: "this service type cannot be checked" });
  }

  const url = new URL(route.service);
  // Judge certificates the way cloudflared does for this route.
  const noTLSVerify = route.originRequest?.noTLSVerify ?? config.originRequest?.noTLSVerify ?? false;
  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
      ...(url.protocol === "https:" && noTLSVerify ? { agent: insecureAgent } : {})
    });
    response.body?.destroy();
    res.json({ reachable: true, status: response.status, ms: Date.now() - startedAt });
  } catch (err) {
    if (url.hostname === "localhost") {
      // In Docker, localhost is this container, not the machine cloudflared runs on.
      return res.json({ reachable: null, reason: "localhost can only be checked from the machine running cloudflared" });
    }
    const reason = ["AbortError", "TimeoutError"].includes(err.name) ? "timed out" : (err.code || "connection failed");
    res.json({ reachable: false, reason, ms: Date.now() - startedAt });
  }
}));

/* ---------- DNS ---------- */

const publicRecord = record => ({
  id: record.id,
  type: record.type,
  name: record.name.toLowerCase(),
  content: record.content ?? "",
  ttl: record.ttl,
  proxied: record.proxied === true,
  proxiable: record.proxiable === true,
  priority: record.priority,
  data: record.data,
  comment: record.comment || "",
  modifiedOn: record.modified_on || null,
  tunnel: isTunnelRecord(record),
  // Records managed by another Cloudflare product, such as Email Routing, cannot be changed here.
  readOnly: record.meta?.read_only === true
});

app.get("/dns", handle(async (req, res) => {
  const entries = (await listDnsRecords()).map(publicRecord);
  res.json({ count: entries.length, entries });
}));

app.post("/dns/create", change(async (req, res) => {
  const record = await createDnsRecord(dnsRecord(req.body));
  res.locals.saved = record.content;
  res.json({ record: publicRecord(record) });
}));

// Loads the record a change is about, and refuses if it is not what the user was looking at.
async function currentRecord(req, res) {
  const record = await getDnsRecord(recordId(req.body.id));
  const current = publicRecord(record);
  res.locals.before = Object.fromEntries(["type", "name", "content", "ttl", "proxied", "priority", "comment"].map(key => [key, current[key]]));
  if (current.readOnly) throw new UserError(403, "this record is managed by another Cloudflare service and cannot be changed here");
  if (req.body.modifiedOn && current.modifiedOn && req.body.modifiedOn !== current.modifiedOn) {
    throw new UserError(409, "this record was changed somewhere else. Refresh the list and try again");
  }
  return record;
}

app.post("/dns/update", change(async (req, res) => {
  const record = await currentRecord(req, res);
  const saved = await patchDnsRecord(record.id, dnsRecord(req.body, record));
  res.locals.saved = saved.content;
  res.json({ record: publicRecord(saved) });
}));

app.post("/dns/delete", change(async (req, res) => {
  const record = await currentRecord(req, res);
  await deleteDnsRecord(record.id);
  res.json({ deleted: publicRecord(record) });
}));

/* ---------- Activity ---------- */

app.get("/history", handle(async (req, res) => {
  const limit = Number.parseInt(req.query.limit, 10) || 50;
  const entries = await readRequestHistory(Math.min(Math.max(limit, 1), 200));
  res.json({ count: entries.length, entries });
}));

/* ---------- Errors ---------- */

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  let status = 500;
  let message = "unexpected server error";
  if (err instanceof UserError) ({ status, message } = err);
  else if (err.type === "entity.parse.failed") [status, message] = [400, "request body is not valid JSON"];
  else if (err.type === "entity.too.large") [status, message] = [413, "request is too large"];
  else console.error(err);
  res.locals.error = message;
  res.status(status).json({ error: message, ...err.extra });
});

/* ---------- Start ---------- */

console.log(`build: ${BUILD}`);
console.log(`allowed origins: ${LAN_DESCRIPTION}`);
console.log(describeAuth());
if (AUTH_MODE === "none") console.log("tip: set AUTH_MODE=cloudflare-access or password to protect direct access to this port");

initActivityStore().catch(err => {
  console.error(`warning: activity history is not writable (${REQUEST_LOG_FILE}): ${err.message}`);
});

const server = app.listen(PORT, () => console.log(`Tunnel Manager running on http://localhost:${PORT}`));

// Let running changes finish when the container stops.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
}
