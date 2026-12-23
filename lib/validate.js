// Validation of user input. Functions throw UserError(400) with a message the UI can show.

import { isIPv4, isIPv6 } from "net";
import { LAN_DESCRIPTION, ZONE_NAME, allowedServiceHost } from "./config.js";
import { UserError } from "./errors.js";

const bad = message => { throw new UserError(400, message); };

/* ---------- Routes ---------- */

const HOSTNAME = /^(?=.{1,253}$)((?!-)[a-z0-9-]{1,63}(?<!-)\.)+[a-z0-9-]{2,63}$/;
const clean = value => typeof value === "string" ? value.trim().toLowerCase() : "";

/** Name for a new route: a strict hostname inside the zone. */
export function newRouteName(value) {
  const name = clean(value);
  if (!HOSTNAME.test(name) || !name.endsWith(`.${ZONE_NAME}`)) bad(`hostname must be a valid name under ${ZONE_NAME}`);
  return name;
}

/**
 * Name of a route that may already exist. Looser, so routes made elsewhere ("-bad.example.com",
 * "*.example.com") can still be managed; callers must check that the route exists.
 */
export function existingRouteName(value) {
  const name = clean(value);
  if (name.length > 253 || !(name === ZONE_NAME || name.endsWith(`.${ZONE_NAME}`))) bad(`hostname must be under ${ZONE_NAME}`);
  return name;
}

/** Only local services may be published: localhost or a host inside LAN_NETWORKS. */
export function checkServiceUrl(value) {
  let url;
  try {
    url = new URL(typeof value === "string" ? value : "");
  } catch {
    bad("serviceUrl must be a valid URL");
  }
  if (!["http:", "https:"].includes(url.protocol)) bad("serviceUrl must use http or https");
  if (!allowedServiceHost(url.hostname)) bad(`service host must be one of: ${LAN_DESCRIPTION}`);
  if (url.username || url.password) bad("serviceUrl must not contain a user name or password");
  if (url.pathname !== "/" || url.search || url.hash) bad("serviceUrl must not contain a path; tunnels only accept host and port");
  return value.trim();
}

/* ---------- DNS records ---------- */

export const DNS_TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA"];
export const PROXYABLE = ["A", "AAAA", "CNAME"];
const DNS_LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

const validName = name => name.length <= 253 && name.split(".").every(label => DNS_LABEL.test(label));

/** Full record name from "@", "app" or "app.example.com". */
export function dnsName(value) {
  let name = clean(value).replace(/\.$/, "");
  if (!name) bad("name is required. Use @ for the domain itself");
  if (name === "@") name = ZONE_NAME;
  else if (name !== ZONE_NAME && !name.endsWith(`.${ZONE_NAME}`)) name += `.${ZONE_NAME}`;
  if (!validName(name.replace(/^\*\./, ""))) bad(`"${name}" is not a valid DNS name`);
  return name;
}

function target(value, label) {
  const name = clean(value).replace(/\.$/, "");
  if (!name.includes(".") || !validName(name) || isIPv4(name)) bad(`${label} must be a full host name, such as host.example.com`);
  return name;
}

function integer(value, label, min, max) {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(n) || n < min || n > max) bad(`${label} must be a whole number from ${min} to ${max}`);
  return n;
}

function required(value, label, max) {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) bad(`${label} is required`);
  if (result.length > max) bad(`${label} can be at most ${max} characters`);
  return result;
}

const PORT_MAX = 65535;
const VALUES = {
  A: ({ content }) => isIPv4(clean(content)) ? { content: clean(content) } : bad("content must be an IPv4 address"),
  AAAA: ({ content }) => isIPv6(clean(content)) && !clean(content).includes("%")
    ? { content: clean(content) } : bad("content must be an IPv6 address"),
  CNAME: ({ content }) => ({ content: target(content, "target") }),
  NS: ({ content }) => ({ content: target(content, "name server") }),
  TXT: ({ content }) => ({ content: required(content, "text", 4096) }),
  MX: ({ content, priority }) => ({
    content: clean(content) === "." ? "." : target(content, "mail server"),
    priority: integer(priority, "priority", 0, PORT_MAX)
  }),
  SRV: ({ data = {} }) => ({
    data: {
      priority: integer(data.priority, "priority", 0, PORT_MAX),
      weight: integer(data.weight, "weight", 0, PORT_MAX),
      port: integer(data.port, "port", 0, PORT_MAX),
      target: clean(data.target) === "." ? "." : target(data.target, "target")
    }
  }),
  CAA: ({ data = {} }) => ({
    data: {
      flags: integer(data.flags, "flags", 0, 255),
      tag: ["issue", "issuewild", "iodef"].includes(data.tag) ? data.tag : bad("tag must be issue, issuewild or iodef"),
      value: required(data.value, "value", 255)
    }
  })
};

/**
 * The fields Cloudflare needs for a record. When editing, `current` fixes the type, and its name
 * may stay as it is even if it would not be accepted for a new record.
 */
export function dnsRecord(input, current) {
  const type = current?.type || input.type;
  if (!DNS_TYPES.includes(type)) bad(`type must be one of ${DNS_TYPES.join(", ")}`);
  const name = current && clean(input.name) === current.name.toLowerCase() ? current.name : dnsName(input.name);
  const record = { type, name, ...VALUES[type]({ ...input, data: input.data || {} }) };
  if (record.type === "CNAME" && record.content === record.name) bad("a CNAME cannot point at itself");
  if (PROXYABLE.includes(type)) record.proxied = input.proxied === true;
  // Proxied records always use the automatic TTL (1).
  record.ttl = record.proxied || Number(input.ttl ?? 1) === 1 ? 1 : integer(input.ttl, "TTL", 60, 86400);
  const comment = typeof input.comment === "string" ? input.comment.trim() : "";
  if (comment.length > 100) bad("comment can be at most 100 characters");
  record.comment = comment;
  return record;
}

export function recordId(value) {
  if (typeof value !== "string" || !/^[a-z0-9]{1,64}$/i.test(value)) bad("record id is not valid");
  return value;
}
