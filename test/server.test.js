import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { TUNNEL, TUNNEL_HOST, sampleData, startMock } from "./mock-cloudflare.js";

let mock, app, base;

const freePort = () => new Promise(resolve => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startApp(env = {}) {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, ["server.js"], {
    env: {
      PATH: process.env.PATH, PORT: port, CF_API_BASE: mock.url, CF_ACCOUNT_ID: "a", CF_ZONE_ID: "z", CF_TUNNEL_ID: TUNNEL,
      CF_API_TOKEN: "t", ZONE_NAME: "example.com",
      REQUEST_LOG_FILE: path.join(mkdtempSync(path.join(os.tmpdir(), "tunnel-manager-")), "activity.log"), ...env
    }
  });
  let output = "";
  for (const stream of [app.stdout, app.stderr]) stream.on("data", chunk => { output += chunk; });
  for (let i = 0; i < 100; i++) {
    if (app.exitCode !== null) break;
    if (await fetch(`${base}/healthz`).then(r => r.ok, () => false)) return output;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(output);
}

async function call(url, body, headers = {}) {
  const response = await fetch(base + url, body === undefined ? { headers } : {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  return { status: response.status, ...(await response.json()) };
}

beforeEach(async () => { mock = await startMock(sampleData()); });
afterEach(async () => {
  if (app && app.exitCode === null) {
    const exited = new Promise(resolve => app.once("exit", resolve));
    app.kill("SIGKILL");
    await exited;
  }
  mock.close();
});

test("adding a route keeps every other rule and goes before the wildcard", async () => {
  await startApp();
  const before = structuredClone(mock.config);
  const result = await call("/add-host", { hostname: "New.example.com", serviceUrl: "http://192.168.50.10:8080" });
  assert.equal(result.status, 200);
  const names = mock.config.ingress.map(rule => rule.hostname);
  assert.equal(names.indexOf("new.example.com"), names.indexOf("*.example.com") - 1);
  assert.deepEqual(mock.config.ingress.filter(rule => rule.hostname !== "new.example.com"), before.ingress);
  assert.deepEqual(mock.config["warp-routing"], { enabled: true });
  const record = mock.records.find(r => r.name === "new.example.com");
  assert.equal(record.content, TUNNEL_HOST);
  assert.equal(record.proxied, true);
});

test("route input is validated", async () => {
  await startApp();
  const add = (hostname, serviceUrl = "http://192.168.50.10") => call("/add-host", { hostname, serviceUrl }).then(r => r.status);
  assert.equal(await add("-x.example.com"), 400);
  assert.equal(await add("x.other.com"), 400);
  assert.equal(await add("home.example.com", "http://192.168.50.255"), 400);
  assert.equal(await add("home.example.com", "http://10.0.0.1"), 400);
  assert.equal(await add("home.example.com", "ftp://192.168.50.10"), 400);
  assert.equal(await add("home.example.com", "http://u:p@192.168.50.10"), 400);
  assert.equal(await add("home.example.com", "http://192.168.50.10/path"), 400);
  assert.equal(await add("multi.example.com"), 400);
  assert.equal(mock.puts.length, 0);
});

test("a DNS failure after adding a route is reported as partial", async () => {
  await startApp();
  mock.failDns = [400, "Some DNS problem."];
  const result = await call("/add-host", { hostname: "new.example.com", serviceUrl: "http://192.168.50.10" });
  assert.equal(result.status, 500);
  assert.equal(result.partial, true);
  assert.match(result.error, /route was created.*Some DNS problem/);
});

test("routes with odd names can be deleted, and only their tunnel record goes", async () => {
  await startApp();
  for (const hostname of ["-bad.example.com", "spaced.example.com"]) {
    const result = await call("/delete-host", { hostname });
    assert.equal(result.status, 200, hostname);
    assert.equal(result.dns.deleted, 1);
  }
  const multi = await call("/delete-host", { hostname: "multi.example.com" });
  assert.equal(multi.dns.deleted, 0);
  assert.ok(mock.records.some(r => r.id === "r3"), "a CNAME to somewhere else is kept");
  assert.deepEqual(mock.config.ingress.map(rule => rule.hostname), ["gone.example.com", "*.example.com", undefined]);
  assert.equal(mock.config.ingress.at(-1).service, "http_status:503");
  assert.equal((await call("/delete-host", { hostname: "nope.example.com" })).status, 404);
});

test("editing changes one path rule only", async () => {
  await startApp();
  const serviceUrl = "http://192.168.50.20:90";
  assert.equal((await call("/update-host", { hostname: "multi.example.com", serviceUrl })).status, 409);
  assert.equal((await call("/update-host", { hostname: "multi.example.com", path: "/api", serviceUrl })).status, 200);
  assert.deepEqual(mock.config.ingress.filter(r => r.hostname === "multi.example.com").map(r => r.service), [serviceUrl, "http://192.168.50.9:83"]);
});

test("simultaneous changes do not overwrite each other", async () => {
  await startApp();
  const names = ["one", "two", "three", "four"].map(name => `${name}.example.com`);
  await Promise.all(names.map(hostname => call("/add-host", { hostname, serviceUrl: "http://192.168.50.10", skipDns: true })));
  assert.ok(names.every(name => mock.config.ingress.some(rule => rule.hostname === name)));
});

test("DNS records are listed across pages", async () => {
  await startApp();
  const { count, entries } = await call("/dns");
  assert.equal(count, 7);
  assert.equal(entries.find(r => r.id === "r1").tunnel, true);
  assert.equal(entries.find(r => r.id === "r3").tunnel, false);
  assert.equal(entries.find(r => r.id === "r7").readOnly, true);
});

test("DNS records of every type can be created", async () => {
  await startApp();
  const cases = [
    { type: "A", name: "@", content: "203.0.113.9", ttl: 300 },
    { type: "AAAA", name: "six", content: "2001:db8::1", proxied: true, ttl: 300 },
    { type: "CNAME", name: "*.apps", content: "Host.example.net." },
    { type: "TXT", name: "_dmarc", content: "v=DMARC1; p=none" },
    { type: "MX", name: "mail", content: "mx.example.net", priority: 0 },
    { type: "NS", name: "sub", content: "ns1.example.net" },
    { type: "SRV", name: "_sip._tcp", data: { priority: 1, weight: 2, port: 5060, target: "sip.example.net" } },
    { type: "CAA", name: "example.com", data: { flags: 0, tag: "issue", value: "letsencrypt.org" } }
  ];
  for (const body of cases) assert.equal((await call("/dns/create", body)).status, 200, body.type);
  const made = mock.records.slice(7);
  assert.deepEqual(made.map(r => r.name), ["example.com", "six.example.com", "*.apps.example.com", "_dmarc.example.com",
    "mail.example.com", "sub.example.com", "_sip._tcp.example.com", "example.com"]);
  assert.equal(made[1].ttl, 1, "proxied records use the automatic TTL");
  assert.equal(made[2].content, "host.example.net");
  assert.ok(!("proxied" in made[3]));
});

test("bad DNS input is refused before it reaches Cloudflare", async () => {
  await startApp();
  const cases = [
    { type: "A", name: "x", content: "300.1.1.1" },
    { type: "A", name: "x", content: "1.1.1.1", ttl: 5 },
    { type: "AAAA", name: "x", content: "1.1.1.1" },
    { type: "CNAME", name: "x", content: "x.example.com" },
    { type: "CNAME", name: "x", content: "https://a.example.net/" },
    { type: "MX", name: "x", content: "mx.example.net" },
    { type: "MX", name: "x", content: "mx.example.net", priority: "" },
    { type: "TXT", name: "x", content: " " },
    { type: "SRV", name: "_a._tcp", data: null },
    { type: "CAA", name: "x", data: { flags: 0, tag: "other", value: "a" } },
    { type: "SOA", name: "x", content: "a" },
    { type: "A", name: "", content: "1.1.1.1" },
    { type: "A", name: "bad name", content: "1.1.1.1" },
    { type: "A", name: "a.*.b", content: "1.1.1.1" }
  ];
  for (const body of cases) assert.equal((await call("/dns/create", body)).status, 400, JSON.stringify(body));
  assert.equal(mock.records.length, 7);
});

test("editing a DNS record checks for changes made elsewhere and keeps other fields", async () => {
  await startApp();
  const edit = { id: "r5", modifiedOn: "a", type: "A", name: "example.com", content: "v=spf1 ~all" };
  assert.equal((await call("/dns/update", edit)).status, 200);
  const record = mock.records.find(r => r.id === "r5");
  assert.equal(record.type, "TXT", "the type cannot be changed");
  assert.equal(record.content, "v=spf1 ~all");
  assert.deepEqual(record.tags, ["keep:me"]);
  assert.equal((await call("/dns/update", edit)).status, 409);
  const odd = await call("/dns/update", { id: "r1", name: "-bad.example.com", content: "other.example.net" });
  assert.equal(odd.status, 200, "an existing odd name may stay");
});

test("deleting DNS records", async () => {
  await startApp();
  assert.equal((await call("/dns/delete", { id: "r6", modifiedOn: "old" })).status, 409);
  assert.equal((await call("/dns/delete", { id: "r6", modifiedOn: "a" })).status, 200);
  assert.ok(!mock.records.some(r => r.id === "r6"));
  assert.equal((await call("/dns/delete", { id: "r7" })).status, 403);
  assert.equal((await call("/dns/delete", { id: "r999" })).status, 404);
  assert.equal((await call("/dns/delete", { id: "../x" })).status, 400);
});

test("Cloudflare's reason is passed on and recorded", async () => {
  await startApp();
  const duplicate = await call("/dns/create", { type: "MX", name: "@", content: "mail.example.net", priority: 10 });
  assert.equal(duplicate.status, 400);
  assert.match(duplicate.error, /identical record already exists/);
  mock.failDns = [403, "Authentication error"];
  const denied = await call("/dns");
  assert.equal(denied.status, 500);
  assert.match(denied.error, /Zone > DNS > Edit/);
  mock.failDns = null;
  await call("/dns/delete", { id: "r6" });
  await new Promise(resolve => setTimeout(resolve, 100));
  const { entries } = await call("/history");
  assert.equal(entries[0].path, "/dns/delete");
  assert.equal(entries[0].before.content, "203.0.113.5");
  assert.match(entries[1].error, /identical record/);
});

test("pages load versioned scripts, and requests from other sites are refused", async () => {
  await startApp();
  const html = await fetch(`${base}/`).then(r => r.text());
  const script = html.match(/src="(\/v\/\w+\/app\.js)"/)[1];
  assert.equal((await fetch(base + script)).status, 200);
  assert.equal((await fetch(base + script.replace("app.js", "js/dns.js"))).status, 200);
  for (const origin of ["https://evil.example", "null"]) {
    assert.equal((await call("/dns/delete", { id: "r6" }, { Origin: origin })).status, 403);
  }
  assert.equal(mock.records.length, 7);
});

test("password mode protects DNS and versioned paths, and limits guesses with faked addresses", async () => {
  await startApp({ AUTH_MODE: "password", ADMIN_PASSWORD: "a-long-password", SESSION_SECRET: "s" });
  assert.equal((await call("/dns")).status, 401);
  assert.equal((await call("/dns/delete", { id: "r6" })).status, 401);
  assert.equal((await call("/v/abc123/dns")).status, 401);
  assert.equal((await fetch(`${base}/v/abc123/login.js`)).status, 200);
  assert.match(await fetch(`${base}/login`).then(r => r.text()), /\/v\/\w+\/login\.js/);
  const guesses = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    call("/login", { password: "x" }, { "CF-Connecting-IP": `198.51.100.${i}` })));
  assert.ok(guesses.every(r => r.status === 401));
  assert.equal((await call("/login", { password: "x" }, { "CF-Connecting-IP": "198.51.100.99" })).status, 429);
});

test("wrong settings stop the server with a clear message", async () => {
  await assert.rejects(startApp({ ZONE_NAME: "" }), /ZONE_NAME is not set/);
  await assert.rejects(startApp({ LAN_NETWORKS: "10.0.0.0/33" }), /not an IPv4 CIDR/);
});
