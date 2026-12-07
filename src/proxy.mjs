import http from "node:http";
import https from "node:https";
import net from "node:net";
import { modules, ORDER, clientIP, isLoopback } from "./modules.mjs";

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

class Timeout extends Error {}

function send(req, res, target, options) {
  const headers = endToEnd(req.headers);
  headers.host = target.host;
  headers.forwarded = forwarded(req);
  const client = target.protocol === "https:" ? https : http;
  let timer;
  const out = client.request(target, { method: req.method, headers }, (up) => {
    clearTimeout(timer);
    res.writeHead(up.statusCode, endToEnd(up.headers));
    up.pipe(res);
  });
  if (options.upstreamTimeout) {
    timer = setTimeout(() => out.destroy(new Timeout(`no response within ${options.upstreamTimeout} ms`)), options.upstreamTimeout);
  }
  if (options.connectTimeout) {
    out.on("socket", (socket) => {
      if (!socket.connecting) return;
      const t = setTimeout(() => out.destroy(new Timeout(`no connection within ${options.connectTimeout} ms`)), options.connectTimeout);
      socket.once("connect", () => clearTimeout(t));
      socket.once("close", () => clearTimeout(t));
    });
  }
  out.on("error", (err) => {
    clearTimeout(timer);
    if (err instanceof Timeout) problem(res, 504, "Gateway Timeout", err.message);
    else problem(res, 502, "Bad Gateway", err.message);
  });
  req.pipe(out);
}

/** Load each declared module, in order, and return the middleware chain. */
export async function build(config, mods = config.modules, boundary = null) {
  const chain = [];
  const options = {};
  const stops = [];
  // onStop: a module registers cleanup that runs when a boundary refresh replaces this build.
  // endpoints: paths the line answers itself, for GET from loopback clients only (e.g. meter's usage).
  const endpoints = new Map();
  // inForce: every module this build runs, in order, declared or applied by the boundary.
  // rateLimit also runs when a boundary sets limits, or when API keys may carry plan limits.
  const implied = (n) => n === "rateLimit" && Boolean(boundary?.limits?.length || (mods?.auth && typeof mods.auth === "object" && mods.auth.apiKey != null));
  const inForce = ORDER.filter((n) => mods?.[n] !== undefined || implied(n));
  const setup = { config, options, boundary, endpoints, inForce, onStop: (f) => stops.push(f) };
  for (const sh of boundary?.shared ?? []) { sh.start(); stops.push(() => sh.stop()); }
  for (const name of ORDER) {
    if (mods?.[name] === undefined && !implied(name)) continue;
    const { default: factory } = await import(new URL(modules.get(name), new URL("./modules.mjs", import.meta.url)));
    let mw;
    try { mw = await factory(mods?.[name], setup); } catch (e) { stops.forEach((f) => f()); throw e; }
    if (mw) chain.push(mw);
  }
  return { chain, options, endpoints, stop: () => stops.forEach((f) => f()) };
}

/** The line for a validated configuration: core proxy plus declared modules. */
export async function createLine(config, built) {
  const current = built ?? (await build(config));
  const { options } = current;
  const core = (req, res, options) => {
    if (config.mode === "reverse") {
      const incoming = new URL(req.url, "http://line.invalid");
      const routed = options.target?.(incoming.pathname);
      const base = routed?.base ?? new URL(config.upstream);
      const target = new URL(base);
      target.pathname = base.pathname.replace(/\/$/, "") + (routed?.path ?? incoming.pathname);
      target.search = incoming.search;
      return send(req, res, target, options);
    }
    if (!/^https?:\/\//i.test(req.url)) return problem(res, 400, "Bad Request", "forward mode needs an absolute-form request or CONNECT");
    send(req, res, new URL(req.url), options);
  };
  const handle = (req, res, built = current, i = 0) => {
    const { chain } = built;
    if (i === 0 && built.endpoints?.size && req.method === "GET" && req.url.startsWith("/") && isLoopback(clientIP(req))) {
      const e = built.endpoints.get(new URL(req.url, "http://line.invalid").pathname);
      if (e) return e(req, res);
    }
    if (i === chain.length) return send0(req, res, built);
    Promise.resolve(chain[i](req, res, () => handle(req, res, built, i + 1))).catch((err) => problem(res, 500, "Internal Server Error", err.message));
  };

  const send0 = (req, res, built) => core(req, res, built.options);
  const server = http.createServer((req, res) => {
    if (config.health && (req.method === "GET" || req.method === "HEAD") && req.url.startsWith("/") && new URL(req.url, "http://line.invalid").pathname === config.health) {
      const body = '{"status":"ok"}';
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      return res.end(req.method === "GET" ? body : undefined);
    }
    handle(req, res, server.line ?? current);
  });
  server.swap = (next) => { server.line = next; };
  if (options.idleTimeout) server.keepAliveTimeout = options.idleTimeout;

  server.on("connect", (req, client, head) => {
    if (config.mode !== "forward") {
      client.end("HTTP/1.1 405 Method Not Allowed\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const [host, port] = req.url.split(/:(?=\d+$)/);
    const upstream = net.connect({ port: Number(port), host, timeout: options.connectTimeout || undefined }, () => {
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("timeout", () => upstream.destroy(new Timeout("connect")));
    upstream.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n"));
    client.on("error", () => upstream.destroy());
  });

  return server;
}
