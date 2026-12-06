import http from "node:http";
import https from "node:https";
import net from "node:net";

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

/** Drop hop-by-hop headers, including any the Connection header names (RFC 9110 7.6.1). */
function endToEnd(headers) {
  const named = String(headers.connection ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k) && !named.includes(k)));
}

/** Write an RFC 9457 Problem Details response. */
export function problem(res, status, title, detail) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "application/problem+json" });
  res.end(JSON.stringify({ type: "about:blank", title, status, detail }));
}

/** Append an RFC 7239 Forwarded element: the only header the baseline adds. */
function forwarded(req) {
  let ip = req.socket.remoteAddress ?? "unknown";
  if (ip.includes(":")) ip = `[${ip}]`;
  const proto = req.socket.encrypted ? "https" : "http";
  const el = `for="${ip}";proto=${proto};host="${req.headers.host ?? ""}"`;
  return req.headers.forwarded ? `${req.headers.forwarded}, ${el}` : el;
}

function send(req, res, target) {
  const headers = endToEnd(req.headers);
  headers.host = target.host;
  headers.forwarded = forwarded(req);
  const client = target.protocol === "https:" ? https : http;
  const out = client.request(target, { method: req.method, headers }, (up) => {
    res.writeHead(up.statusCode, endToEnd(up.headers));
    up.pipe(res);
  });
  out.on("error", (err) => problem(res, 502, "Bad Gateway", err.message));
  req.pipe(out);
}

/** The core proxy for a validated configuration. */
export function createLine(config) {
  const server = http.createServer((req, res) => {
    if (config.mode === "reverse") {
      const base = new URL(config.upstream);
      const incoming = new URL(req.url, "http://line.invalid");
      const target = new URL(base);
      target.pathname = base.pathname.replace(/\/$/, "") + incoming.pathname;
      target.search = incoming.search;
      return send(req, res, target);
    }
    if (!/^https?:\/\//i.test(req.url)) return problem(res, 400, "Bad Request", "forward mode needs an absolute-form request or CONNECT");
    send(req, res, new URL(req.url));
  });

  server.on("connect", (req, client, head) => {
    if (config.mode !== "forward") {
      client.end("HTTP/1.1 405 Method Not Allowed\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const [host, port] = req.url.split(/:(?=\d+$)/);
    const upstream = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n"));
    client.on("error", () => upstream.destroy());
  });

  return server;
}
