import { strict, duration, clientIP } from "../modules.mjs";
import { problem } from "../proxy.mjs";

export default function rateLimit(block) {
  strict(block, ["limit", "window", "key"], "modules.rateLimit");
  const limit = block.limit;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("modules.rateLimit.limit: must be at least 1");
  const length = duration(block.window, "modules.rateLimit.window");
  if (!length) throw new Error("modules.rateLimit.window: required");
  const keyBy = block.key ?? "ip";
  if (!["ip", "consumer", "global"].includes(keyBy)) throw new Error(`modules.rateLimit.key: ${JSON.stringify(keyBy)} must be ip, consumer or global`);
  const windows = new Map();
  const policy = `"default";q=${limit};w=${Math.floor(length / 1000)}`;
  return (req, res, next) => {
    let key = "global";
    if (keyBy === "ip") key = `ip:${clientIP(req)}`;
    if (keyBy === "consumer") key = req.line?.consumer ? `consumer:${req.line.consumer}` : `ip:${clientIP(req)}`;
    const now = Date.now();
    let win = windows.get(key);
    if (!win || now - win.start >= length) windows.set(key, (win = { start: now, count: 0 }));
    win.count++;
    const t = Math.ceil((win.start + length - now) / 1000);
    res.setHeader("ratelimit-policy", policy);
    res.setHeader("ratelimit", `"default";r=${Math.max(limit - win.count, 0)};t=${t}`);
    if (win.count > limit) {
      res.setHeader("retry-after", String(t));
      return problem(res, 429, "Too Many Requests", `limit of ${limit} per ${block.window} reached`);
    }
    next();
  };
}
