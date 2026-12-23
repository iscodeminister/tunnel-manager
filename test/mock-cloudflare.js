// A small in-memory stand-in for the two Cloudflare APIs the manager uses. Tests never reach the real one.

import http from "http";

export const TUNNEL = "11111111-2222-3333-4444-555555555555";
export const TUNNEL_HOST = `${TUNNEL}.cfargotunnel.com`;

export async function startMock({ config, records }) {
  const mock = { config, records, puts: [], failDns: null, nextId: 100 };
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    const url = new URL(req.url, "http://mock");
    const send = (status, result, extra = {}) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: status < 400, result, errors: [], ...extra }));
    };
    const fail = (status, message) => send(status, null, { errors: [{ code: 1, message }] });

    if (url.pathname.endsWith("/configurations")) {
      if (req.method === "PUT") {
        mock.config = body.config;
        mock.puts.push(body.config);
      }
      return send(200, { config: mock.config });
    }
    if (mock.failDns) return fail(...mock.failDns);
    const id = url.pathname.match(/dns_records\/(\w+)$/)?.[1];
    if (id) {
      const record = mock.records.find(r => r.id === id);
      if (!record) return fail(404, "Record does not exist.");
      if (req.method === "DELETE") {
        mock.records = mock.records.filter(r => r !== record);
        return send(200, { id });
      }
      if (req.method === "PATCH") {
        Object.assign(record, body, { modified_on: `edit-${mock.nextId++}` });
        if (body.data?.port) record.content = `${body.data.weight} ${body.data.port} ${body.data.target}`;
      }
      return send(200, record);
    }
    if (req.method === "POST") {
      if (mock.records.some(r => r.name === body.name && r.type === body.type && r.content === body.content)) {
        return fail(400, "An identical record already exists.");
      }
      const record = { id: `r${mock.nextId++}`, modified_on: "new", ...body };
      mock.records.push(record);
      return send(200, record);
    }
    const query = url.searchParams;
    const matching = mock.records.filter(r =>
      (!query.get("type") || r.type === query.get("type")) && (!query.get("name") || r.name === query.get("name")));
    const size = 3; // small pages, so paging is always exercised
    const page = Number(query.get("page") || 1);
    send(200, matching.slice((page - 1) * size, page * size), { result_info: { page, total_pages: Math.ceil(matching.length / size) } });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  mock.url = `http://127.0.0.1:${server.address().port}`;
  mock.close = () => { server.closeAllConnections(); server.close(); };
  return mock;
}

export const sampleData = () => ({
  config: {
    "warp-routing": { enabled: true },
    ingress: [
      { hostname: "-bad.example.com", service: "http://192.168.50.9:80" },
      { hostname: " spaced.example.com", service: "http://192.168.50.9:81" },
      { hostname: "gone.example.com", service: "http_status:404" },
      { hostname: "multi.example.com", path: "/api", service: "http://192.168.50.9:82" },
      { hostname: "multi.example.com", service: "http://192.168.50.9:83" },
      { hostname: "*.example.com", service: "http://192.168.50.9:84" },
      { service: "http_status:503" }
    ]
  },
  records: [
    { id: "r1", type: "CNAME", name: "-bad.example.com", content: TUNNEL_HOST, proxied: true, ttl: 1, modified_on: "a" },
    { id: "r2", type: "CNAME", name: "spaced.example.com", content: TUNNEL_HOST, proxied: true, ttl: 1, modified_on: "a" },
    { id: "r3", type: "CNAME", name: "multi.example.com", content: "elsewhere.example.net", proxied: false, ttl: 300, modified_on: "a" },
    { id: "r4", type: "MX", name: "example.com", content: "mail.example.net", priority: 10, ttl: 1, modified_on: "a" },
    { id: "r5", type: "TXT", name: "example.com", content: "\"v=spf1 -all\"", ttl: 1, modified_on: "a", tags: ["keep:me"] },
    { id: "r6", type: "A", name: "home.example.com", content: "203.0.113.5", proxied: true, ttl: 1, comment: "Router", modified_on: "a" },
    { id: "r7", type: "MX", name: "locked.example.com", content: "route1.mx.cloudflare.net", priority: 5, ttl: 1, modified_on: "a", meta: { read_only: true } }
  ]
});
