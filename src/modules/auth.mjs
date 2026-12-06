import crypto from "node:crypto";
import { parse } from "yaml";
import { strict, readSource, duration } from "../modules.mjs";
import { verifySigned } from "../boundary.mjs";
import { problem } from "../proxy.mjs";

const LEEWAY = 60;
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export default async function auth(block, setup) {
  strict(block, ["apiKey", "jwt"], "modules.auth");
  const methods = [];
  let challenge = "";
  if (block.apiKey !== undefined) {
    methods.push(await apiKey(block.apiKey, setup));
    challenge = `ApiKey in="${block.apiKey.in}", name="${block.apiKey.name}"`;
  }
  if (block.jwt !== undefined) {
    methods.push(jwt(block.jwt));
    challenge = 'Bearer realm="line"';
  }
  if (!methods.length) throw new Error("modules.auth: at least one of apiKey or jwt is required");
  return async (req, res, next) => {
    let scopeShort = false;
    for (const m of methods) {
      const v = await m(req);
      if (v.consumer) {
        req.line = { ...req.line, consumer: v.consumer, ...(v.plan ? { plan: v.plan } : {}), ...(v.limits ? { planLimits: v.limits } : {}) };
        return next();
      }
      scopeShort ||= Boolean(v.insufficientScope);
    }
    if (scopeShort) {
      res.setHeader("www-authenticate", `Bearer error="insufficient_scope", scope="${block.jwt.scopes.join(" ")}"`);
      return problem(res, 403, "Forbidden", "the token lacks a required scope");
    }
    res.setHeader("www-authenticate", challenge);
    problem(res, 401, "Unauthorized", "a valid credential is required");
  };
}

async function loadKeys(c, metered) {
  let doc;
  try {
    const raw = await readSource(c.keys);
    if (c.key) await verifySigned(c.keys, c.key, raw);
    doc = parse(raw);
  } catch (err) {
    throw new Error(`modules.auth.apiKey.keys: ${err.message}`);
  }
  const keys = doc?.keys ?? [];
  const plans = new Map();
  const docPlans = doc?.plans ?? {};
  if (typeof docPlans !== "object" || Array.isArray(docPlans)) throw new Error("modules.auth.apiKey.keys: plans must be a mapping");
  for (const [name, p] of Object.entries(docPlans)) {
    const where = `modules.auth.apiKey.keys: plans.${name}`;
    strict(p ?? {}, ["rateLimit", "budget"], where);
    // the plan and its settings: changed settings count afresh
    const pl = { plan: name, id: `${name}|${JSON.stringify(p?.rateLimit ?? null)}|${JSON.stringify(p?.budget ?? null)}` };
    if (p?.rateLimit != null) {
      const r = strict(p.rateLimit, ["limit", "window"], `${where}.rateLimit`);
      let w = 0;
      try { w = duration(r.window, `${where}.rateLimit.window`); } catch {}
      if (!w || !Number.isInteger(r.limit) || r.limit < 1) throw new Error(`${where}.rateLimit: a limit of at least 1 and a window like 60s`);
      pl.rate = { name: "plan", limit: r.limit, window: w, key: "consumer" };
    }
    if (p?.budget != null) {
      const b = strict(p.budget, ["limit", "window"], `${where}.budget`);
      let w = 0;
      try { w = duration(b.window, `${where}.budget.window`); } catch {}
      if (!w || !(typeof b.limit === "number" && b.limit > 0)) throw new Error(`${where}.budget: a positive limit and a window like 24h`);
      if (!metered) throw new Error(`${where}.budget: a plan budget is spent at the meter's prices, and this line declares no meter`);
      pl.budget = { name: `plan ${pl.id}`, limit: b.limit, window: w, key: "consumer" };
    }
    if (pl.rate || pl.budget) plans.set(name, pl);
  }
  keys.forEach((k, i) => {
    if (!k?.consumer || Boolean(k.key) === Boolean(k.sha256)) throw new Error(`modules.auth.apiKey.keys[${i}]: needs a consumer and exactly one of key or sha256`);
  });
  return { keys, plans };
}

async function apiKey(c, setup) {
  strict(c, ["in", "name", "keys", "key", "refresh"], "modules.auth.apiKey");
  if (!["header", "query"].includes(c.in) || !c.name || !c.keys) throw new Error("modules.auth.apiKey: needs in (header or query), name and keys");
  let every = 60000;
  if (c.refresh !== undefined) {
    every = duration(c.refresh, "modules.auth.apiKey.refresh");
    if (!(every > 0)) throw new Error("modules.auth.apiKey.refresh: a duration like 60s");
  }
  const metered = setup?.config?.modules?.meter !== undefined;
  let list = await loadKeys(c, metered);
  if (/^https?:\/\//.test(c.keys)) {
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { list = await loadKeys(c, metered); }
      catch (e) { console.error(`line: auth: keeping the last good consumer list: ${e.message}`); }
      finally { busy = false; }
    }, every).unref();
    setup?.onStop?.(() => clearInterval(timer));
  }
  const name = c.name.toLowerCase();
  return (req) => {
    const presented = c.in === "header" ? req.headers[name] : new URL(req.url, "http://line.invalid").searchParams.get(c.name);
    if (!presented || typeof presented !== "string") return {};
    const digest = sha256(presented);
    const { keys, plans } = list;
    const hit = keys.find((k) => (k.key ? same(k.key, presented) : same(k.sha256.toLowerCase(), digest)));
    if (!hit) return {};
    const limits = hit.plan !== undefined && hit.plan !== null ? plans.get(String(hit.plan)) : undefined;
    return { consumer: hit.consumer, ...(hit.plan ? { plan: String(hit.plan) } : {}), ...(limits ? { limits } : {}) };
  };
}

function jwt(c) {
  strict(c, ["issuer", "audience", "scopes"], "modules.auth.jwt");
  if (!c.issuer) throw new Error("modules.auth.jwt.issuer: required");
  const issuer = c.issuer.replace(/\/$/, "");
  let keys = new Map();
  let fetched = 0;
  async function key(kid) {
    if (keys.has(kid) || Date.now() - fetched < 60000) return keys.get(kid);
    fetched = Date.now();
    try {
      let meta = null;
      for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"]) {
        try { meta = JSON.parse(await readSource(issuer + path)); } catch {}
        if (meta?.jwks_uri) break;
      }
      const set = JSON.parse(await readSource(meta.jwks_uri));
      keys = new Map();
      for (const k of set.keys ?? []) {
        if ((k.kty === "EC" && k.crv === "P-256") || k.kty === "RSA") {
          try { keys.set(k.kid, crypto.createPublicKey({ key: k, format: "jwk" })); } catch {}
        }
      }
    } catch {}
    return keys.get(kid);
  }
  return async (req) => {
    const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? "");
    if (!m) return {};
    const parts = m[1].split(".");
    if (parts.length !== 3) return {};
    let header, claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], "base64url"));
      claims = JSON.parse(Buffer.from(parts[1], "base64url"));
    } catch { return {}; }
    const k = await key(header.kid);
    if (!k) return {};
    const input = Buffer.from(`${parts[0]}.${parts[1]}`);
    const sig = Buffer.from(parts[2], "base64url");
    let ok = false;
    if (header.alg === "ES256" && k.asymmetricKeyType === "ec") ok = crypto.verify("sha256", input, { key: k, dsaEncoding: "ieee-p1363" }, sig);
    if (header.alg === "RS256" && k.asymmetricKeyType === "rsa") ok = crypto.verify("sha256", input, k, sig);
    if (!ok || claims.iss !== c.issuer || typeof claims.exp !== "number") return {};
    const now = Date.now() / 1000;
    if (now > claims.exp + LEEWAY) return {};
    if (typeof claims.nbf === "number" && now + LEEWAY < claims.nbf) return {};
    if (c.audience && !(claims.aud === c.audience || (Array.isArray(claims.aud) && claims.aud.includes(c.audience)))) return {};
    const granted = [...(Array.isArray(claims.scp) ? claims.scp : []), ...String(claims.scope ?? "").split(/\s+/).filter(Boolean)];
    if ((c.scopes ?? []).some((s) => !granted.includes(s))) return { insufficientScope: true };
    return { consumer: claims.sub || "jwt" };
  };
}
