// Settings read from the environment (.env). Invalid values stop the server with a clear message.

import path from "path";
import { parseNetworks, networkContains, describeNetworks } from "./network.js";

const env = process.env;
const text = name => (env[name] || "").trim();

export const PORT = Number(env.PORT) || 3333;

/* ---------- Cloudflare ---------- */

export const ACCOUNT_ID = text("CF_ACCOUNT_ID");
export const ZONE_ID = text("CF_ZONE_ID");
export const TUNNEL_ID = text("CF_TUNNEL_ID");
export const API_TOKEN = text("CF_API_TOKEN");
export const CF_API_BASE = (text("CF_API_BASE") || "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
/** The host name a DNS record must point at to reach this tunnel. */
export const TUNNEL_HOST = `${TUNNEL_ID}.cfargotunnel.com`.toLowerCase();

for (const name of ["CF_ACCOUNT_ID", "CF_TUNNEL_ID", "CF_API_TOKEN", "CF_ZONE_ID"]) {
  if (!text(name)) console.warn(`warning: ${name} is not set`);
}

/** Only names inside this domain may be created, changed or deleted. */
export const ZONE_NAME = text("ZONE_NAME").toLowerCase().replace(/^\.|\.$/g, "");
if (!ZONE_NAME) throw new Error("ZONE_NAME is not set. Add your domain to .env, for example ZONE_NAME=example.com");

/* ---------- LAN ---------- */

export const LAN_NETWORKS = parseNetworks(text("LAN_NETWORKS") || "192.168.50.0/24");
if (!LAN_NETWORKS.length) throw new Error("LAN_NETWORKS is empty");

export const allowedServiceHost = host => host === "localhost" || networkContains(LAN_NETWORKS, host);
export const LAN_DESCRIPTION = `localhost, ${describeNetworks(LAN_NETWORKS)}`;

const wantedHost = text("DEFAULT_SERVICE_HOST");
if (wantedHost && !allowedServiceHost(wantedHost)) {
  throw new Error(`DEFAULT_SERVICE_HOST ${wantedHost} is not localhost or inside LAN_NETWORKS`);
}
export const DEFAULT_SERVICE_HOST = wantedHost ||
  (allowedServiceHost("192.168.50.205") ? "192.168.50.205" : LAN_NETWORKS[0].first);

/* ---------- Storage ---------- */

// Mount DATA_DIR as a volume (see docker-compose.yml) so history survives updates.
const DATA_DIR = env.DATA_DIR || path.join(process.cwd(), "data");
export const LEGACY_LOG_FILE = env.REQUEST_LOG_FILE ? null : path.join(process.cwd(), "logs", "requests.log");
export const REQUEST_LOG_FILE = env.REQUEST_LOG_FILE || path.join(DATA_DIR, "activity.log");
