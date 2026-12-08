import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hubHeaders } from "./hub.mjs";

/** The order modules apply in, outermost first (MODULES.md). */
export const ORDER = ["telemetry", "cors", "auth", "rateLimit", "routes", "meter", "timeouts"];

/**
 * Modules this install provides, by their name in line.schema.json, mapped to
 * the file that implements them. A module's code is imported only when a
 * configuration declares it.
 */
export const modules = new Map([
  ["timeouts", "./modules/timeouts.mjs"],
  ["cors", "./modules/cors.mjs"],
  ["auth", "./modules/auth.mjs"],
  ["rateLimit", "./modules/ratelimit.mjs"],
  ["routes", "./modules/routes.mjs"],
  ["telemetry", "./modules/telemetry.mjs"],
  ["meter", "./modules/meter.mjs"],
]);

/** Add a module from another package: register("cache", "file:///…/cache.mjs"). */
export function register(name, specifier) {
  modules.set(name, specifier);
}

/** Refuse keys a module does not define. A line never ignores a setting. */
export function strict(block, allowed, where) {
  if (!block || typeof block !== "object" || Array.isArray(block)) throw new Error(`${where}: must be a mapping`);
  const extra = Object.keys(block).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${where}: unknown key ${extra.join(", ")}`);
  return block;
}

/** Parse a Line duration (250ms, 30s, 5m, 1h) to milliseconds. */
export function duration(s, where) {
  if (s === undefined) return 0;
  const m = /^(\d+)(ms|s|m|h)$/.exec(String(s));
  if (!m) throw new Error(`${where}: ${JSON.stringify(s)} is not a duration`);
  return Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2]];
}

/** Read a file: or http(s): URL named in a configuration. */
export async function readSource(uri) {
  const u = new URL(uri);
  if (u.protocol === "file:") return readFileSync(fileURLToPath(u), "utf8");
  if (u.protocol === "http:" || u.protocol === "https:") {
    const res = await fetch(uri, { headers: hubHeaders(uri), signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`${uri}: HTTP ${res.status}`);
    return res.text();
  }
  throw new Error(`${uri}: unsupported scheme`);
}

/** The address a request came from. */
export function clientIP(req) {
  return (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}

/** Loopback clients only: where a line answers its own endpoints. */
export function isLoopback(ip) {
  return ip === "::1" || ip.startsWith("127.");
}
