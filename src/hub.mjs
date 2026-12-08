// The hub declaration (HUB.md): where many lines are seen together. It expands
// into ordinary module settings, filling in only what is absent, and its token
// is sent on every request the line makes to the hub, and on no other.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const base = (h) => String(h.url).replace(/\/$/, "");

/** Problems with a hub block, as "path: message" strings. */
export function validateHub(h) {
  const errs = [];
  if (!h || typeof h !== "object" || Array.isArray(h)) return ["hub: must be a mapping"];
  for (const k of Object.keys(h)) if (!["url", "token", "key"].includes(k)) errs.push(`hub.${k}: unknown key`);
  let u = null;
  try { u = new URL(h.url); } catch {}
  if (typeof h.url !== "string" || !u || !["http:", "https:"].includes(u.protocol) || !u.host) errs.push(`hub.url: ${JSON.stringify(h.url)} is not an http(s) URL`);
  if (typeof h.token !== "string" || !/^(env|file):.+/.test(h.token)) errs.push("hub.token: env:NAME or file:PATH; a hub token is never written into a configuration");
  if (h.key !== undefined && (typeof h.key !== "string" || !h.key.startsWith("file:"))) errs.push("hub.key: a file: URL");
  return errs;
}

/** Fill in what the hub turns on, only where the configuration left it absent. Never declares auth. */
export function expandHub(c) {
  const h = c.hub, b = base(h);
  const mods = (c.modules ??= {});
  if (mods.telemetry === undefined || mods.telemetry === null) mods.telemetry = { otlp: b };
  else if (typeof mods.telemetry === "object" && !Array.isArray(mods.telemetry) && mods.telemetry.otlp === undefined) mods.telemetry = { ...mods.telemetry, otlp: b };
  if (mods.meter === undefined) mods.meter = {};
  const ak = mods.auth?.apiKey;
  if (ak && typeof ak === "object" && !Array.isArray(ak) && ak.keys === undefined) {
    ak.keys = b + "/line/v1/consumers";
    if (ak.key === undefined) ak.key = h.key ?? b + "/line/v1/key.jwk";
  }
}

let hubAuth = { base: "", token: "" };

/** Read the hub token at start (not at load). Empty or unreadable is a refusal to start. */
export function startHub(h) {
  if (!h) return;
  let tok;
  if (h.token.startsWith("env:")) tok = process.env[h.token.slice(4)] ?? "";
  else {
    let p = h.token.slice(5);
    try { if (h.token.startsWith("file://")) p = fileURLToPath(h.token); } catch {}
    try { tok = readFileSync(p, "utf8"); } catch (e) { throw new Error(`hub.token: ${e.message}`); }
  }
  tok = tok.trim();
  if (!tok) throw new Error(`hub.token: ${h.token} is empty`);
  hubAuth = { base: base(h), token: tok };
}

/** Headers for a request to url: the hub token if, and only if, it is bound for the hub. */
export function hubHeaders(url, headers = {}) {
  const { base: b, token } = hubAuth;
  if (token && (url === b || url.startsWith(b + "/"))) return { ...headers, authorization: `Bearer ${token}` };
  return headers;
}
