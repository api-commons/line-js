// Boundaries (BOUNDARIES.md): fetch, verify, federate, combine, refresh.
import { Shared } from "./shared.mjs";
import { createPublicKey, verify as verifySig } from "node:crypto";
import { parse } from "yaml";
import { ORDER, readSource, duration } from "./modules.mjs";
import { build } from "./proxy.mjs";
import { parseBudget } from "./modules/meter.mjs";

const DOC_KEYS = ["boundary", "id", "version", "owner", "refresh", "parents", "state", "floor"];
const FLOOR_KEYS = ["require", "timeouts", "rateLimit", "cors", "telemetry", "budget"];

/** Check a document fetched from url against the detached ES256 signature at <url>.sig, made by the JWK at key. */
export const verifySigned = (url, key, raw) => verify({ url, key }, raw);

async function verify(ref, raw) {
  const jwk = JSON.parse(await readSource(ref.key));
  if (jwk.kty !== "EC" || jwk.crv !== "P-256") throw new Error("key: not an EC P-256 JWK");
  const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, format: "jwk" });
  const sig = Buffer.from((await readSource(`${ref.url}.sig`)).trim().replace(/=+$/, ""), "base64url");
  if (sig.length !== 64) throw new Error("signature: not a 64-byte ES256 signature");
  if (!verifySig("sha256", Buffer.from(raw), { key, dsaEncoding: "ieee-p1363" }, sig)) throw new Error("signature: does not verify with the pinned key");
}

/** The boundary and all its ancestors, depth first, verified; plus their raw bytes joined. */
export async function fetchChain(ref) {
  const out = [];
  let all = "";
  const walk = async (ref, path) => {
    const where = `boundary ${ref.url}`;
    if (path.includes(ref.url)) throw new Error(`${where}: parents loop`);
    if (path.length >= 8) throw new Error(`${where}: chain deeper than 8`);
    try {
      const raw = await readSource(ref.url);
      if (ref.key) await verify(ref, raw);
      const d = parse(raw);
      if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("not a mapping");
      for (const k of Object.keys(d)) if (!DOC_KEYS.includes(k)) throw new Error(`${k}: unknown key`);
      if (d.boundary !== "0.1" || !d.id || !d.version || !d.floor || typeof d.floor !== "object") throw new Error("boundary 0.1, id, version and floor are required");
      if (d.state !== undefined) {
        if (!d.state || typeof d.state !== "object" || Array.isArray(d.state)) throw new Error("state: must be an object");
        for (const k of Object.keys(d.state)) if (k !== "url") throw new Error(`state.${k}: unknown key`);
        if (typeof d.state.url !== "string" || !d.state.url) throw new Error("state.url: required");
      }
      for (const k of Object.keys(d.floor)) if (!FLOOR_KEYS.includes(k)) throw new Error(`floor.${k}: not a floor setting`);
      for (const r of d.floor.require ?? []) if (!ORDER.includes(r)) throw new Error(`require: ${r} is not a module`);
      out.push(d);
      all += raw;
      for (const p of d.parents ?? []) {
        if (!p?.url) throw new Error("parents: url required");
        await walk(p, [...path, ref.url]);
      }
    } catch (e) {
      throw e.message.startsWith("boundary ") ? e : new Error(`${where}: ${e.message}`);
    }
  };
  await walk(ref, []);
  return { chain: out, all };
}

const intersect = (a, b) => (a.includes("*") ? b : b.includes("*") ? a : a.filter((x) => b.includes(x)));

/** A line's modules combined with every floor in the chain. */
export function effective(config, chain) {
  const mods = { ...(config.modules ?? {}) };
  const floor = { id: chain[0].id, version: chain[0].version, limits: [], extraOTLP: [], budgets: [], shared: [] };
  chain.forEach((d, i) => {
    const f = d.floor;
    let shared = null;
    if (d.state) floor.shared.push((shared = new Shared(d.state.url, d.id)));
    for (const r of f.require ?? []) if (config.modules?.[r] === undefined) throw new Error(`boundary ${d.id} requires modules.${r}, which this line does not declare`);
    if (f.timeouts) {
      const cur = { ...(mods.timeouts ?? {}) };
      for (const [k, v] of Object.entries(f.timeouts)) {
        const fd = duration(v, `boundary ${d.id}: timeouts.${k}`);
        if (cur[k] !== undefined && duration(cur[k], k) <= fd) continue;
        cur[k] = v;
      }
      mods.timeouts = cur;
    }
    if (f.rateLimit) {
      const l = f.rateLimit;
      for (const k of Object.keys(l)) if (!["limit", "window", "key"].includes(k)) throw new Error(`boundary ${d.id}: rateLimit.${k}: unknown key`);
      const w = duration(l.window, `boundary ${d.id}: rateLimit.window`);
      if (!w || !Number.isInteger(l.limit) || l.limit < 1) throw new Error(`boundary ${d.id}: rateLimit: limit and window are required`);
      floor.limits.push({ name: i ? `boundary-${i + 1}` : "boundary", limit: l.limit, window: w, key: l.key ?? "ip", shared });
    }
    if (f.budget) {
      const b = parseBudget(i ? `boundary-${i + 1}` : "boundary", f.budget, `boundary ${d.id}: budget`);
      if (config.modules?.meter === undefined) throw new Error(`boundary ${d.id} sets a budget, which needs modules.meter to count spend; declare meter`);
      b.shared = shared;
      floor.budgets.push(b);
    }
    if (f.cors) {
      if (mods.cors) {
        const cur = { ...mods.cors, origins: intersect(mods.cors.origins ?? [], f.cors.origins ?? []) };
        for (const k of ["methods", "headers"]) {
          if (cur[k] && f.cors[k]) cur[k] = intersect(cur[k], f.cors[k]);
          else if (f.cors[k]) cur[k] = f.cors[k];
        }
        cur.credentials = cur.credentials === true && f.cors.credentials === true;
        if (f.cors.maxAge !== undefined && (cur.maxAge === undefined || duration(f.cors.maxAge, "maxAge") < duration(cur.maxAge, "maxAge"))) cur.maxAge = f.cors.maxAge;
        mods.cors = cur;
      } else mods.cors = f.cors;
    }
    if (f.telemetry) {
      if (mods.telemetry) {
        const cur = { ...mods.telemetry };
        if (f.telemetry.otlp && f.telemetry.otlp !== cur.otlp) floor.extraOTLP.push(f.telemetry.otlp);
        if (cur.signals) cur.signals = [...new Set([...cur.signals, ...(f.telemetry.signals ?? ["logs", "metrics", "traces"])])];
        if (cur.sampleRate !== undefined) cur.sampleRate = Math.max(cur.sampleRate, f.telemetry.sampleRate ?? 1);
        mods.telemetry = cur;
      } else mods.telemetry = f.telemetry;
    }
  });
  return { mods, floor };
}

async function buildChain(config, chain) {
  const { mods, floor } = effective(config, chain);
  return build(config, mods, floor);
}

/** Build the first module set for a line with a boundary, and a function that keeps it fresh. */
export async function startBoundary(config) {
  let { chain, all } = await fetchChain(config.boundary);
  let built = await buildChain(config, chain);
  const first = built;
  const every = () => duration(chain[0].refresh, "refresh") || 60000;
  const watch = (server) => {
    const tick = async () => {
      try {
        const next = await fetchChain(config.boundary);
        if (next.all !== all) {
          const nb = await buildChain(config, next.chain);
          server.swap(nb);
          built.stop();
          built = nb;
          ({ chain, all } = next);
          console.error(`line: boundary now at version ${chain[0].version}`);
        }
      } catch (e) {
        console.error(`line: boundary refresh failed, keeping version ${chain[0].version}: ${e.message}`);
      }
      setTimeout(tick, every()).unref?.();
    };
    setTimeout(tick, every());
  };
  return { built: first, watch };
}
