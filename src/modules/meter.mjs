import { windowStart } from "../shared.mjs";
import { parse } from "yaml";
import { strict, duration, readSource, clientIP } from "../modules.mjs";
import { problem } from "../proxy.mjs";

const NUMS = ["call", "megabyte", "inputTokens", "outputTokens"];
const MAX_JSON = 4 << 20; // JSON bodies above this are counted, not parsed
const round = (x) => Math.round(x * 1e6) / 1e6;
const MCP_MAX = 1 << 20;
/** "tools/call <name>" for a single JSON-RPC 2.0 tools/call message, else "". */
function mcpTool(raw) {
  try {
    const m = JSON.parse(raw.toString("utf8"));
    if (m && typeof m === "object" && !Array.isArray(m) && m.jsonrpc === "2.0" && m.method === "tools/call" && typeof m.params?.name === "string" && m.params.name) return `tools/call ${m.params.name}`;
  } catch {}
  return "";
}
const blank = () => ({ calls: 0, errors: 0, bytesIn: 0, bytesOut: 0, inputTokens: 0, outputTokens: 0, cost: 0 });
const add = (a, b) => { for (const k of Object.keys(blank())) a[k] += b[k]; };

/** Token usage as OpenAI (prompt/completion) or Anthropic (input/output) reports it, and the model. */
function tokens(text) {
  try {
    const d = JSON.parse(text) ?? {};
    const u = d.usage ?? {};
    const n = (x) => (Number.isFinite(x) ? x : 0);
    return [n(u.prompt_tokens) + n(u.input_tokens), n(u.completion_tokens) + n(u.output_tokens), typeof d.model === "string" ? d.model : ""];
  } catch {
    return [0, 0, ""];
  }
}

const slugOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** A budget block (line.schema.json#/$defs/budget). */
export function parseBudget(name, b, where) {
  strict(b, ["limit", "window", "key"], where);
  const w = duration(b.window, `${where}.window`);
  if (!w || !(typeof b.limit === "number" && b.limit > 0)) throw new Error(`${where}: a positive limit and a window are required`);
  const key = b.key ?? "global";
  if (!["global", "consumer"].includes(key)) throw new Error(`${where}.key: ${JSON.stringify(key)} must be global or consumer`);
  return { name, limit: b.limit, window: w, key };
}

/** Per-unit prices from an API Commons Plans document. */
async function loadPlans(ref) {
  const doc = parse(String(await readSource(ref.url)));
  if (!Array.isArray(doc?.plans) || !doc.plans.length) throw new Error("no plans");
  const num = (v, d) => { const x = Number(v); return v === undefined || v === null || !Number.isFinite(x) ? d : x; };
  const plans = [];
  for (const p of doc.plans) {
    if (ref.plan && p.id !== ref.plan && p.name !== ref.plan) continue;
    const pl = { slug: slugOf(p.name ?? ""), input: 0, output: 0, perCall: 0 };
    for (const e of p.entries ?? []) {
      if (e.type && e.type !== "metered") continue;
      const per = num(e.price, 0) / num(e.unit, 1);
      const m = String(e.metric ?? "").toLowerCase();
      if (m === "tokens" && e.name === "input") pl.input = per;
      else if (m === "tokens" && e.name === "output") pl.output = per;
      else if (m === "requests" || m === "calls") pl.perCall = per;
    }
    plans.push(pl);
  }
  if (!plans.length) throw new Error(`no plan ${JSON.stringify(ref.plan)}`);
  return { plans, modified: doc.modified === undefined || doc.modified === null ? "" : (doc.modified instanceof Date ? doc.modified.toISOString().slice(0, 10) : String(doc.modified)) };
}

function planFor(plans, fixed, model) {
  if (fixed) return plans[0];
  const m = slugOf(model);
  let best = null;
  for (const p of plans) if (p.slug && (m === p.slug || m.startsWith(p.slug + "-")) && (!best || p.slug.length > best.slug.length)) best = p;
  return best;
}

/**
 * The economics of the traffic crossing a line: calls, bytes, AI tokens and
 * cost, by operation and consumer (MODULES.md#meter).
 */
export default async function meter(block, setup) {
  const c = strict(block ?? {}, ["currency", "direction", "expose", "prices", "plans", "budget"], "modules.meter");
  const currency = c.currency ?? "USD";
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`modules.meter.currency: ${JSON.stringify(currency)} is not a three-letter currency code`);
  if (c.expose !== undefined && !String(c.expose).startsWith("/")) throw new Error("modules.meter.expose: must be a path starting with /");
  if (c.prices !== undefined && !Array.isArray(c.prices)) throw new Error("modules.meter.prices: must be a list");
  const prices = (c.prices ?? []).map((p, i) => {
    strict(p, ["operation", "host", "method", "plan", ...NUMS], `modules.meter.prices[${i}]`);
    for (const k of NUMS) if (p[k] !== undefined && !(typeof p[k] === "number" && p[k] >= 0)) throw new Error(`modules.meter.prices[${i}]: prices cannot be negative`);
    return p;
  });
  let plans = null, pricing = null;
  if (c.plans !== undefined) {
    strict(c.plans, ["url", "plan"], "modules.meter.plans");
    try { const p = await loadPlans(c.plans); plans = p.plans; pricing = { source: c.plans.url, modified: p.modified }; }
    catch (e) { throw new Error(`modules.meter.plans: ${c.plans.url}: ${e.message}`); }
  }
  const baseBudgets = [];
  const budgets = baseBudgets;
  if (c.budget !== undefined) budgets.push(parseBudget("default", c.budget, "modules.meter.budget"));
  budgets.push(...(setup.boundary?.budgets ?? []));
  const spent = new Map(); // budget name + key -> {start, window, cost}
  let swept = -Infinity;
  if (c.direction !== undefined && c.direction !== "produced" && c.direction !== "consumed") throw new Error(`modules.meter: direction: ${JSON.stringify(c.direction)} must be produced or consumed`);
  const direction = c.direction ?? (setup.config.mode === "forward" ? "consumed" : "produced");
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
      res.end(JSON.stringify({ line: name, direction, currency, since, totals, operations, ...(pricing ? { pricing } : {}) }));
    });
  }

  const start = Date.now();
  (setup.metrics ??= []).push(() => {
    const str = (key, v) => ({ key, value: { stringValue: v } });
    const ns = (ms) => (BigInt(ms) * 1000000n).toString();
    const now = ns(Date.now()), t0 = ns(start);
    const series = new Map();
    const point = (name, u, extra, v, dbl) => {
      const attributes = [str("line.meter.operation", u.operation), str("line.meter.consumer", u.consumer), str("line.meter.direction", direction), str("line.meter.currency", currency)];
      if (u.model) attributes.push(str("line.meter.model", u.model));
      if (u.plan) attributes.push(str("line.meter.plan", u.plan));
      const p = { attributes: [...attributes, ...extra], startTimeUnixNano: t0, timeUnixNano: now, ...(dbl ? { asDouble: round(v) } : { asInt: String(v) }) };
      if (!series.has(name)) series.set(name, []);
      series.get(name).push(p);
    };
    for (const u of usage.values()) {
      point("line.meter.calls", u, [], u.calls);
      point("line.meter.errors", u, [], u.errors);
      point("line.meter.bytes", u, [str("line.meter.flow", "in")], u.bytesIn);
      point("line.meter.bytes", u, [str("line.meter.flow", "out")], u.bytesOut);
      point("line.meter.tokens", u, [str("line.meter.flow", "input")], u.inputTokens);
      point("line.meter.tokens", u, [str("line.meter.flow", "output")], u.outputTokens);
      point("line.meter.cost", u, [], u.cost, true);
    }
    const units = { "line.meter.calls": "{call}", "line.meter.errors": "{call}", "line.meter.bytes": "By", "line.meter.tokens": "{token}", "line.meter.cost": currency };
    return Object.keys(units).filter((n) => series.has(n)).map((name) => ({ name, unit: units[name], sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: series.get(name) } }));
  });

  return (req, res, next) => {
    const who = req.line?.consumer || "";
    const planBudget = req.line?.planLimits?.budget;
    const budgets = planBudget ? [...baseBudgets, planBudget] : baseBudgets;
    const budgetKey = (b) => (b.key === "consumer" ? `${b.name}|${who || `ip:${clientIP(req)}`}` : b.name);
    const sharedID = (b) => b.key === "consumer" ? (who ? `budget/${b.name}/consumer:${who}` : `budget/${b.name}/ip:${clientIP(req)}`) : `budget/${b.name}/global`;
    if (budgets.length) {
      const now = Date.now();
      let retry = 0;
      for (const b of budgets) {
        if (b.shared) {
          const start = windowStart(now, b.window);
          if (b.shared.known(sharedID(b), b.window, start) >= b.limit - 1e-9) retry = Math.max(retry, Math.ceil((start * 1000 + b.window - now) / 1000));
          continue;
        }
        const sp = spent.get(budgetKey(b));
        if (sp && now - sp.start < b.window && sp.cost >= b.limit - 1e-9) retry = Math.max(retry, Math.ceil((sp.start + b.window - now) / 1000));
      }
      if (retry > 0) {
        res.setHeader("retry-after", String(retry));
        return problem(res, 429, "Budget Exhausted", "the spend budget for this window is used up");
      }
    }
    let bytesIn = 0;
    const pipe = req.pipe.bind(req);
    // An MCP tools/call is metered as "tools/call <name>": the body is observed
    // as it passes (at most 1 MiB kept), never held back or changed.
    const rpc = req.method === "POST" && /^application\/(.+\+)?json\b/i.test(String(req.headers["content-type"] ?? ""));
    let reqBody = rpc ? [] : null, reqLen = 0;
    req.pipe = (dest, o) => {
      req.on("data", (d) => {
        bytesIn += d.length;
        if (reqBody) { if (reqLen + d.length <= MCP_MAX) { reqBody.push(d); reqLen += d.length; } else reqBody = null; }
      });
      return pipe(dest, o);
    };

    // Observe the response as it passes, untouched: count it, keep a JSON
    // body, or the last event-stream line carrying usage.
    let status = 200, kind = "", bytesOut = 0, body = [], bodyLen = 0, pending = "", lastUsage = "", streamModel = "";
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
          if (!streamModel && l.startsWith("data:")) { const mm = /"model"\s*:\s*"([^"]+)"/.exec(l); if (mm) streamModel = mm[1]; }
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
      if (!op && reqBody?.length) op = mcpTool(Buffer.concat(reqBody));
      if (!op) {
        if (direction === "consumed") op = `${req.method} ${host}`;
        else op = `${req.method} /${new URL(req.url, "http://line.invalid").pathname.replace(/^\//, "").split("/")[0]}`;
      }
      const consumer = who || "anonymous";
      const plan = req.line?.plan || "";
      const n = { ...blank(), calls: 1, bytesIn, bytesOut };
      let model;
      [n.inputTokens, n.outputTokens, model] = kind === "json" ? tokens(Buffer.concat(body).toString("utf8")) : kind === "stream" && lastUsage ? tokens(lastUsage) : [0, 0, ""];
      model ||= streamModel;
      if (status >= 400) n.errors = 1;
      else {
        const p = prices.find((p) => (!p.operation || p.operation === op) && (!p.host || p.host.toLowerCase() === host.toLowerCase()) && (!p.method || p.method.toUpperCase() === req.method.toUpperCase()) && (!p.plan || p.plan === plan));
        if (p) n.cost = (p.call ?? 0) + ((p.megabyte ?? 0) * (n.bytesIn + n.bytesOut)) / 1e6 + ((p.inputTokens ?? 0) * n.inputTokens) / 1e6 + ((p.outputTokens ?? 0) * n.outputTokens) / 1e6;
        else if (plans) {
          const pl = planFor(plans, !!c.plans.plan, model);
          if (pl) n.cost = pl.perCall + pl.input * n.inputTokens + pl.output * n.outputTokens;
        }
      }
      const key = `${op}\u0000${consumer}\u0000${model}\u0000${plan}`;
      if (!usage.has(key)) usage.set(key, { operation: op, consumer, ...(model ? { model } : {}), ...(plan ? { plan } : {}), ...blank() });
      add(usage.get(key), n);
      const now = Date.now();
      if (now - swept >= 60_000) {
        // spend in windows that are over
        for (const [k, sp] of spent) if (now - sp.start >= sp.window) spent.delete(k);
        swept = now;
      }
      for (const b of budgets) {
        if (b.shared) {
          if (n.cost > 0) b.shared.add(sharedID(b), b.window, windowStart(now, b.window), n.cost);
          continue;
        }
        const k = budgetKey(b);
        let sp = spent.get(k);
        if (!sp || now - sp.start >= b.window) spent.set(k, (sp = { start: now, window: b.window, cost: 0 }));
        sp.cost += n.cost;
      }
    });
    return next();
  };
}
