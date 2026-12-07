// A line's own limit is "default"; boundary limits ("boundary", "boundary-2", ...)
// count alongside it, and any one can refuse.
import { strict, duration, clientIP } from "../modules.mjs";
import { problem } from "../proxy.mjs";
import { windowStart } from "../shared.mjs";

// sweep drops windows that are over, at most once a window, so a line that
// sees many clients or consumers does not keep every one it ever saw.
// It returns how many windows are still open.
export function sweep(c, now) {
  if (now - (c.swept ?? -Infinity) >= c.window) {
    for (const [k, w] of c.windows) if (now - w.start >= c.window) c.windows.delete(k);
    c.swept = now;
  }
  return c.windows.size;
}

export default function rateLimit(block, setup = {}) {
  const clock = setup.now ?? Date.now;
  const counters = [];
  if (block !== undefined) {
    strict(block, ["limit", "window", "key"], "modules.rateLimit");
    if (!Number.isInteger(block.limit) || block.limit < 1) throw new Error("modules.rateLimit.limit: must be at least 1");
    const window = duration(block.window, "modules.rateLimit.window");
    if (!window) throw new Error("modules.rateLimit.window: required");
    counters.push({ name: "default", limit: block.limit, window, key: block.key ?? "ip" });
  }
  counters.push(...(setup.boundary?.limits ?? []).map((l) => ({ ...l })));
  for (const c of counters) {
    if (!["ip", "consumer", "global"].includes(c.key)) throw new Error(`modules.rateLimit.key: ${JSON.stringify(c.key)} must be ip, consumer or global`);
    c.windows = new Map();
  }
  const policy = counters.map((c) => `"${c.name}";q=${c.limit};w=${Math.floor(c.window / 1000)}`).join(", ");
  const plans = new Map(); // plan limits, by plan and settings
  const mw = (req, res, next) => {
    const now = clock();
    let over = null;
    let retry = 0;
    let all = counters;
    let pol = policy;
    const p = req.line?.planLimits;
    if (p?.rates?.length) {
      for (const [id, old] of plans) {
        // settings replaced by a refresh, once their windows are over
        if (id !== p.id && old.reduce((n, c) => n + sweep(c, now), 0) === 0) plans.delete(id);
      }
      let pcs = plans.get(p.id);
      if (!pcs) plans.set(p.id, (pcs = p.rates.map((r) => ({ ...r, windows: new Map() }))));
      all = [...counters, ...pcs];
      pol = [policy, ...pcs.map((pc) => `"${pc.name}";q=${pc.limit};w=${Math.floor(pc.window / 1000)}`)].filter(Boolean).join(", ");
    }
    if (!all.length) return next();
    const states = all.map((c) => {
      let key = "global";
      if (c.key === "ip") key = `ip:${clientIP(req)}`;
      if (c.key === "consumer") key = req.line?.consumer ? `consumer:${req.line.consumer}` : `ip:${clientIP(req)}`;
      let win;
      if (c.shared) {
        // counted across the boundary, in clock-aligned windows
        const start = windowStart(now, c.window);
        win = { start: start * 1000, count: Math.round(c.shared.add(`rateLimit/${c.name}/${key}`, c.window, start, 1)) };
      } else {
        sweep(c, now);
        win = c.windows.get(key);
        if (!win || now - win.start >= c.window) c.windows.set(key, (win = { start: now, count: 0 }));
        win.count++;
      }
      const t = Math.ceil((win.start + c.window - now) / 1000);
      if (win.count > c.limit) { over ??= c; retry = Math.max(retry, t); }
      return `"${c.name}";r=${Math.max(c.limit - win.count, 0)};t=${t}`;
    });
    res.setHeader("ratelimit-policy", pol);
    res.setHeader("ratelimit", states.join(", "));
    if (over) {
      res.setHeader("retry-after", String(retry));
      return problem(res, 429, "Too Many Requests", `${over.name} limit of ${over.limit} per ${over.window / 1000}s reached`);
    }
    next();
  };
  mw.counters = counters;
  return mw;
}
