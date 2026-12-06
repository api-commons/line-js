import { strict } from "../modules.mjs";

const NUMS = ["call", "megabyte", "inputTokens", "outputTokens"];
const MAX_JSON = 4 << 20; // JSON bodies above this are counted, not parsed
const round = (x) => Math.round(x * 1e6) / 1e6;
const blank = () => ({ calls: 0, errors: 0, bytesIn: 0, bytesOut: 0, inputTokens: 0, outputTokens: 0, cost: 0 });
const add = (a, b) => { for (const k of Object.keys(blank())) a[k] += b[k]; };

/** Token usage as OpenAI (prompt/completion) or Anthropic (input/output) reports it. */
function tokens(text) {
  try {
    const u = JSON.parse(text)?.usage ?? {};
    const n = (x) => (Number.isFinite(x) ? x : 0);
    return [n(u.prompt_tokens) + n(u.input_tokens), n(u.completion_tokens) + n(u.output_tokens)];
  } catch {
    return [0, 0];
  }
}

/**
 * The economics of the traffic crossing a line: calls, bytes, AI tokens and
 * cost, by operation and consumer (MODULES.md#meter).
 */
export default function meter(block, setup) {
  const c = strict(block ?? {}, ["currency", "expose", "prices"], "modules.meter");
  const currency = c.currency ?? "USD";
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`modules.meter.currency: ${JSON.stringify(currency)} is not a three-letter currency code`);
  if (c.expose !== undefined && !String(c.expose).startsWith("/")) throw new Error("modules.meter.expose: must be a path starting with /");
  if (c.prices !== undefined && !Array.isArray(c.prices)) throw new Error("modules.meter.prices: must be a list");
  const prices = (c.prices ?? []).map((p, i) => {
    strict(p, ["operation", "host", "method", ...NUMS], `modules.meter.prices[${i}]`);
    for (const k of NUMS) if (p[k] !== undefined && !(typeof p[k] === "number" && p[k] >= 0)) throw new Error(`modules.meter.prices[${i}]: prices cannot be negative`);
    return p;
  });
  const direction = setup.config.mode === "forward" ? "consumed" : "produced";
  const name = setup.config.name || "line";
  const since = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const usage = new Map();

  if (c.expose) {
    setup.endpoints.set(c.expose, (req, res) => {
      const totals = blank();
      const operations = [...usage.values()].map((u) => { add(totals, u); return { ...u, cost: round(u.cost) }; });
      totals.cost = round(totals.cost);
      operations.sort((a, b) => b.cost - a.cost || b.calls - a.calls || (a.operation + a.consumer).localeCompare(b.operation + b.consumer));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ line: name, direction, currency, since, totals, operations }));
    });
  }

  return (req, res, next) => {
    let bytesIn = 0;
    const pipe = req.pipe.bind(req);
    req.pipe = (dest, o) => { req.on("data", (d) => (bytesIn += d.length)); return pipe(dest, o); };

    // Observe the response as it passes, untouched: count it, keep a JSON
    // body, or the last event-stream line carrying usage.
    let status = 200, kind = "", bytesOut = 0, body = [], bodyLen = 0, pending = "", lastUsage = "";
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (code, ...rest) => {
      status = code;
      const h = rest.find((x) => x && typeof x === "object") ?? {};
      const ct = String(Object.entries(h).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? res.getHeader("content-type") ?? "");
      kind = ct.startsWith("application/json") ? "json" : ct.startsWith("text/event-stream") ? "stream" : "";
      return writeHead(code, ...rest);
    };
    const see = (chunk, enc) => {
      if (chunk === undefined || chunk === null || typeof chunk === "function") return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? enc : "utf8");
      bytesOut += b.length;
      if (kind === "json") {
        if (bodyLen + b.length <= MAX_JSON) { body.push(b); bodyLen += b.length; } else { kind = ""; body = []; }
      } else if (kind === "stream") {
        pending += b.toString("utf8");
        let i;
        while ((i = pending.indexOf("\n")) >= 0) {
          const l = pending.slice(0, i).trim();
          pending = pending.slice(i + 1);
          if (l.startsWith("data:") && l.includes('"usage"')) lastUsage = l.slice(5).trim();
        }
      }
    };
    const write = res.write.bind(res), end = res.end.bind(res);
    res.write = (chunk, ...rest) => { see(chunk, rest[0]); return write(chunk, ...rest); };
    res.end = (chunk, ...rest) => { see(chunk, rest[0]); return end(chunk, ...rest); };

    res.once("finish", () => {
      let host;
      try { host = /^https?:\/\//i.test(req.url) ? new URL(req.url).hostname : new URL(`http://${req.headers.host}`).hostname; } catch { host = req.headers.host ?? ""; }
      let op = req.line?.operation;
      if (!op) {
        if (direction === "consumed") op = `${req.method} ${host}`;
        else op = `${req.method} /${new URL(req.url, "http://line.invalid").pathname.replace(/^\//, "").split("/")[0]}`;
      }
      const consumer = req.line?.consumer || "anonymous";
      const n = { ...blank(), calls: 1, bytesIn, bytesOut };
      [n.inputTokens, n.outputTokens] = kind === "json" ? tokens(Buffer.concat(body).toString("utf8")) : kind === "stream" && lastUsage ? tokens(lastUsage) : [0, 0];
      if (status >= 400) n.errors = 1;
      else {
        const p = prices.find((p) => (!p.operation || p.operation === op) && (!p.host || p.host.toLowerCase() === host.toLowerCase()) && (!p.method || p.method.toUpperCase() === req.method.toUpperCase()));
        if (p) n.cost = (p.call ?? 0) + ((p.megabyte ?? 0) * (n.bytesIn + n.bytesOut)) / 1e6 + ((p.inputTokens ?? 0) * n.inputTokens) / 1e6 + ((p.outputTokens ?? 0) * n.outputTokens) / 1e6;
      }
      const key = `${op}\u0000${consumer}`;
      if (!usage.has(key)) usage.set(key, { operation: op, consumer, ...blank() });
      add(usage.get(key), n);
    });
    return next();
  };
}
