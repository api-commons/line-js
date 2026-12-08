import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { modules } from "./modules.mjs";
import { validateHub, expandHub } from "./hub.mjs";

export const SPEC_VERSION = "0.1";
const KEYS = new Set(["line", "name", "mode", "listen", "upstream", "health", "boundary", "hub", "modules"]);

/**
 * Read a YAML (or JSON) configuration and refuse anything this line cannot
 * honor exactly: unknown keys, invalid values, and modules this install does
 * not provide. A line never ignores a setting.
 */
export function load(path) {
  const config = parse(readFileSync(path, "utf8"));
  validate(config);
  return config;
}

export function validate(c) {
  const errs = [];
  if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error("config: must be a mapping");
  for (const k of Object.keys(c)) if (!KEYS.has(k)) errs.push(`${k}: unknown key`);
  if (c.line !== SPEC_VERSION) errs.push(`line: ${JSON.stringify(c.line)} is not a supported version (this install speaks ${SPEC_VERSION})`);
  if (c.health !== undefined && (typeof c.health !== "string" || !c.health.startsWith("/"))) errs.push(`health: ${JSON.stringify(c.health)} must be a path starting with /`);
  if (c.mode === "reverse") {
    let u = null;
    try { u = new URL(c.upstream); } catch {}
    if (!c.upstream) errs.push("upstream: required in reverse mode");
    else if (!u || !["http:", "https:"].includes(u.protocol)) errs.push(`upstream: ${JSON.stringify(c.upstream)} is not an http(s) URL`);
  } else if (c.mode === "forward") {
    if (c.upstream !== undefined) errs.push("upstream: not allowed in forward mode");
  } else {
    errs.push(`mode: ${JSON.stringify(c.mode)} must be reverse or forward`);
  }
  if (typeof c.listen !== "string" || !/^([^:]*):([0-9]{1,5})$/.test(c.listen)) errs.push(`listen: ${JSON.stringify(c.listen)} must be host:port`);
  if (c.mode === "forward" && c.modules?.routes !== undefined) errs.push("modules.routes: reverse mode only");
  if (c.modules !== undefined && (typeof c.modules !== "object" || Array.isArray(c.modules) || c.modules === null)) errs.push("modules: must be a mapping");
  if (c.boundary !== undefined) {
    const b = c.boundary;
    if (!b || typeof b !== "object" || Array.isArray(b)) errs.push("boundary: must be a mapping");
    else {
      for (const k of Object.keys(b)) if (!["url", "key"].includes(k)) errs.push(`boundary.${k}: unknown key`);
      if (typeof b.url !== "string" || !b.url) errs.push("boundary.url: required");
    }
  }
  if (c.hub !== undefined) {
    const h = validateHub(c.hub);
    if (h.length) errs.push(...h);
    else if (c.modules === undefined || (typeof c.modules === "object" && c.modules && !Array.isArray(c.modules))) expandHub(c);
  }
  const missing = Object.keys(c.modules ?? {}).filter((m) => !modules.has(m)).sort();
  if (missing.length) errs.push(`modules: not provided by this install: ${missing.join(", ")}`);
  if (errs.length) throw new Error(errs.join("; "));
}
