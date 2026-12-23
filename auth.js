// Authentication and request hardening for Tunnel Manager.
//
// AUTH_MODE
//   none               no login (default). Rely on Zero Trust in front and keep port 3333 off untrusted networks.
//   password           built-in login page; set ADMIN_PASSWORD.
//   cloudflare-access  require a valid Cloudflare Access (Zero Trust) token on every request; set
//                      CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD. Direct LAN access, which skips Zero Trust, is refused.

import crypto from "crypto";
import fetch from "node-fetch";

const env = process.env;
export const AUTH_MODE = (env.AUTH_MODE || "none").trim().toLowerCase();
const MODES = ["none", "password", "cloudflare-access"];
if (!MODES.includes(AUTH_MODE)) {
  throw new Error(`AUTH_MODE must be one of ${MODES.join(", ")} (got "${AUTH_MODE}")`);
}

const SESSION_COOKIE = "tm_session";
const SESSION_HOURS = Math.max(Number(env.SESSION_HOURS) || 12, 0.1);
const COOKIE_SECURE = (env.COOKIE_SECURE || "auto").toLowerCase(); // auto | true | false
const SESSION_SECRET = env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const ADMIN_PASSWORD = env.ADMIN_PASSWORD || "";
const ALLOWED_HOSTS = (env.ALLOWED_HOSTS || "").split(",").map(h => h.trim().toLowerCase()).filter(Boolean);

// Paths reachable without signing in (the login page and what it needs).
const PUBLIC_PATHS = new Set(["/login", "/login.html", "/login.js", "/theme.js", "/styles.css", "/icons.svg", "/healthz", "/session"]);

if (AUTH_MODE === "password") {
  if (!ADMIN_PASSWORD) throw new Error("AUTH_MODE=password needs ADMIN_PASSWORD");
  if (ADMIN_PASSWORD.length < 12) console.warn("warning: ADMIN_PASSWORD is shorter than 12 characters");
  if (!env.SESSION_SECRET) console.warn("warning: SESSION_SECRET is not set; everyone is signed out when the server restarts");
}

/* ---------- Security headers, Host allow-list, cross-site request guard ---------- */

export function securityHeaders(req, res, next) {
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  next();
}

const hostOnly = value => (value || "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");

// Blocks DNS-rebinding: only answer for host names you expect (set ALLOWED_HOSTS).
export function hostGuard(req, res, next) {
  if (!ALLOWED_HOSTS.length || req.path === "/healthz") return next();
  const host = hostOnly(req.headers.host);
  if (ALLOWED_HOSTS.includes(host)) return next();
  res.status(421).type("text/plain").send("Unknown host. Add it to ALLOWED_HOSTS.");
}

// Changes must come from this site's own pages: refuse requests a different origin made the browser send.
export function sameOriginGuard(req, res, next) {
  if (req.method === "GET" || req.method === "HEAD") return next();
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") {
    return res.status(403).json({ error: "cross-site request refused" });
  }
  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try { originHost = new URL(origin).host.toLowerCase(); } catch { originHost = ""; }
    if (originHost !== (req.headers.host || "").toLowerCase()) {
      return res.status(403).json({ error: "cross-site request refused" });
    }
  }
  if (!req.is("application/json") && req.headers["content-length"] && req.headers["content-length"] !== "0") {
    return res.status(415).json({ error: "requests must be JSON" });
  }
  next();
}

/** Best guess of the real client address, for logs and rate limits. */
export function clientIp(req) {
  return (req.headers["cf-connecting-ip"] || "").toString().trim() || req.socket.remoteAddress || "";
}

/* ---------- Password sessions (signed, stateless cookie) ---------- */

const sign = data => crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");

function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function issueSession(res, req) {
  const expires = Date.now() + SESSION_HOURS * 3600_000;
  const payload = Buffer.from(JSON.stringify({ u: "admin", exp: expires })).toString("base64url");
  res.setHeader("Set-Cookie", cookie(req, `${payload}.${sign(payload)}`, Math.floor(SESSION_HOURS * 3600)));
}

function cookie(req, value, maxAge) {
  const https = COOKIE_SECURE === "true" || (COOKIE_SECURE === "auto" &&
    (req.secure || req.headers["x-forwarded-proto"] === "https" || !!req.headers["cf-visitor"]?.includes("https")));
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https ? "; Secure" : ""}`;
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

function sessionUser(req) {
  const [payload, signature] = readCookie(req, SESSION_COOKIE).split(".");
  if (!payload || !signature || !safeEqual(sign(payload), signature)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    return data.exp > Date.now() ? { name: data.u, expires: data.exp } : null;
  } catch {
    return null;
  }
}

// Failed logins are limited per client address: 8 tries per 15 minutes. That address comes from a
// header which someone connecting directly can fake, so each connection's real address has a
// limit too. It is higher because everyone behind cloudflared shares it.
const failures = new Map();
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 8;
const MAX_CONNECTION_FAILURES = 50;
const connectionKey = req => `connection ${req.socket.remoteAddress}`;

function tooManyFailures(key, max) {
  const entry = failures.get(key);
  if (!entry || Date.now() - entry.first > WINDOW_MS) return false;
  return entry.count >= max;
}

function recordFailure(ip) {
  const entry = failures.get(ip);
  if (!entry || Date.now() - entry.first > WINDOW_MS) failures.set(ip, { first: Date.now(), count: 1 });
  else entry.count++;
  // Forget the oldest entries, never everything: that would reset the limits.
  if (failures.size > 10_000) {
    for (const key of failures.keys()) {
      if (failures.size <= 9_000) break;
      if (!key.startsWith("connection ")) failures.delete(key);
    }
  }
}

/* ---------- Cloudflare Access tokens (RS256 JWT) ---------- */

const TEAM = (env.CF_ACCESS_TEAM_DOMAIN || "").trim().replace(/\/$/, "");
const TEAM_URL = TEAM && (/^https?:\/\//.test(TEAM) ? TEAM : `https://${TEAM}`);
const AUD = (env.CF_ACCESS_AUD || "").split(",").map(s => s.trim()).filter(Boolean);
if (AUTH_MODE === "cloudflare-access" && (!TEAM_URL || !AUD.length)) {
  throw new Error("AUTH_MODE=cloudflare-access needs CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD");
}

let keyCache = { keys: new Map(), at: 0 };

async function accessKeys(force = false) {
  if (!force && keyCache.keys.size && Date.now() - keyCache.at < 3600_000) return keyCache.keys;
  const response = await fetch(`${TEAM_URL}/cdn-cgi/access/certs`);
  if (!response.ok) throw new Error(`could not load Cloudflare Access keys (HTTP ${response.status})`);
  const { keys = [] } = await response.json();
  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kid && jwk.kty === "RSA") map.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
  }
  keyCache = { keys: map, at: Date.now() };
  return map;
}

async function verifyAccessToken(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || !header.kid) return null;
  let key = (await accessKeys()).get(header.kid);
  if (!key) key = (await accessKeys(true)).get(header.kid); // keys rotate
  if (!key) return null;
  const valid = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
  if (!valid) return null;
  const now = Date.now() / 1000;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== TEAM_URL) return null;
  if (!audiences.some(aud => AUD.includes(aud))) return null;
  if (typeof claims.exp !== "number" || claims.exp < now - 30) return null;
  if (typeof claims.nbf === "number" && claims.nbf > now + 30) return null;
  return { name: claims.email || claims.common_name || "service token", expires: claims.exp * 1000 };
}

/* ---------- Middleware and routes ---------- */

async function currentUser(req) {
  if (AUTH_MODE === "none") return { name: null };
  if (AUTH_MODE === "password") return sessionUser(req);
  const token = (req.headers["cf-access-jwt-assertion"] || "").toString() || readCookie(req, "CF_Authorization");
  if (!token) return null;
  try {
    return await verifyAccessToken(token);
  } catch (err) {
    console.error("cloudflare access check failed:", err.message);
    return null;
  }
}

export async function requireAuth(req, res, next) {
  if (AUTH_MODE === "none" || PUBLIC_PATHS.has(req.path)) return next();
  const user = await currentUser(req);
  if (user) {
    req.user = user;
    return next();
  }
  const wantsPage = req.method === "GET" && (req.path === "/" || req.path.endsWith(".html"));
  if (AUTH_MODE === "password" && wantsPage) {
    return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  const message = AUTH_MODE === "password"
    ? "sign in required"
    : "Cloudflare Access login required. Open this manager through its Zero Trust protected hostname.";
  if (wantsPage) return res.status(401).type("text/plain").send(message);
  res.status(401).json({ error: message, auth: AUTH_MODE });
}

export function authRoutes(app, loginPage) {
  app.get("/session", async (req, res) => {
    const user = await currentUser(req);
    res.setHeader("Cache-Control", "no-store");
    res.json({ mode: AUTH_MODE, signedIn: !!user, user: user?.name || null, expires: user?.expires || null });
  });

  app.get("/login", (req, res) => {
    if (AUTH_MODE !== "password") return res.redirect(302, "/");
    loginPage(req, res);
  });

  app.post("/login", (req, res) => {
    if (AUTH_MODE !== "password") return res.status(404).json({ error: "password login is not enabled" });
    const ip = clientIp(req);
    if (tooManyFailures(ip, MAX_FAILURES) || tooManyFailures(connectionKey(req), MAX_CONNECTION_FAILURES)) {
      return res.status(429).json({ error: "too many failed attempts, try again in 15 minutes" });
    }
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password || !safeEqual(password, ADMIN_PASSWORD)) {
      recordFailure(ip);
      recordFailure(connectionKey(req));
      console.warn(`failed login from ${ip}`);
      return setTimeout(() => res.status(401).json({ error: "wrong password" }), 400);
    }
    failures.delete(ip);
    issueSession(res, req);
    res.json({ ok: true });
  });

  app.post("/logout", (req, res) => {
    res.setHeader("Set-Cookie", cookie(req, "", 0));
    res.json({ ok: true, mode: AUTH_MODE });
  });
}

export function describeAuth() {
  if (AUTH_MODE === "none") return "auth: none (anyone who can reach this port can make changes)";
  if (AUTH_MODE === "password") return `auth: password, sessions last ${SESSION_HOURS} h`;
  return `auth: cloudflare-access (${TEAM_URL})`;
}
