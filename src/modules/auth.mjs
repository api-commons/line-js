import crypto from "node:crypto";
import { parse } from "yaml";
import { strict, readSource, duration } from "../modules.mjs";
import { verifySigned } from "../boundary.mjs";
import { problem } from "../proxy.mjs";

const LEEWAY = 60;
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export default async function auth(block, setup) {
  strict(block, ["apiKey", "jwt", "anonymous", "identity"], "modules.auth");
  if (block.apiKey === undefined && block.jwt === undefined && block.anonymous === undefined) {
    throw new Error("modules.auth: at least one of apiKey, jwt or anonymous is required");
  }
  const methods = [];
  let plans = () => undefined;
  let challenge = "";
  if (block.apiKey !== undefined) {
    const k = await apiKey(block.apiKey, setup);
    methods.push(k.method);
    plans = k.plans;
    challenge = `ApiKey in="${block.apiKey.in}", name="${block.apiKey.name}"`;
  }
  if (block.jwt !== undefined) {
    methods.push(jwt(block.jwt, plans));
    challenge = 'Bearer realm="line"';
  }
  if (block.anonymous !== undefined) methods.push(anonymous(block.anonymous, block.apiKey, plans));
  let secret = null;
  if (block.identity !== undefined) {
    strict(block.identity ?? {}, ["secret"], "modules.auth.identity");
    secret = await readSecret(block.identity?.secret);
  }
  return async (req, res, next) => {
    let scopeShort = false;
    for (const m of methods) {
      const v = await m(req);
      if (v.consumer) {
        req.line = { ...req.line, consumer: v.consumer, ...(v.plan ? { plan: v.plan } : {}), ...(v.limits ? { planLimits: v.limits } : {}) };
        if (secret) sign(req, secret, v.consumer, v.plan ?? "");
        return next();
      }
      scopeShort ||= Boolean(v.insufficientScope);
    }
    if (scopeShort) {
      res.setHeader("www-authenticate", `Bearer error="insufficient_scope", scope="${block.jwt.scopes.join(" ")}"`);
      return problem(res, 403, "Forbidden", "the token lacks a required scope");
    }
    if (challenge) res.setHeader("www-authenticate", challenge);
    problem(res, 401, "Unauthorized", "a valid credential is required");
  };
}

/** Tell the upstream who crossed the line (MODULES.md#auth, identity). */
function sign(req, secret, consumer, plan) {
  delete req.headers["line-consumer"];
  delete req.headers["line-plan"];
  const t = String(Math.floor(Date.now() / 1000));
  const mac = crypto.createHmac("sha256", secret).update(`${t}.${consumer}.${plan}`).digest("hex");
  req.headers["line-consumer"] = consumer;
  if (plan) req.headers["line-plan"] = plan;
  req.headers["line-identity"] = `t=${t},v1=${mac}`;
}

async function readSecret(src) {
  const where = "modules.auth.identity.secret";
  let v;
  if (typeof src === "string" && src.startsWith("env:")) v = process.env[src.slice(4)];
  else if (typeof src === "string" && src.startsWith("file:")) {
    try { v = String(await readSource(src)).trim(); } catch (e) { throw new Error(`${where}: ${e.message}`); }
  } else throw new Error(`${where}: env:NAME or a file: URL`);
  if (!v) throw new Error(`${where}: ${src} is missing or empty`);
  return Buffer.from(v);
}

/** A string or a list of strings, as a list. */
function strs(v, where) {
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return [v];
  if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string")) throw new Error(`${where}: a string or a list of strings`);
  return v;
}

/** Let a request that presents no credential through as one consumer, on the plan its origin picks. */
function anonymous(a, key, plans) {
  const where = "modules.auth.anonymous";
  strict(a ?? {}, ["consumer", "plan", "origins"], where);
  if (!a?.plan) throw new Error(`${where}.plan: required`);
  const consumer = a.consumer || "anonymous";
  const ms = (a.origins ?? []).map((o, i) => {
    let u = null;
    try { u = new URL(o?.origin); } catch {}
    if (!u || !["http:", "https:"].includes(u.protocol) || !u.host || !["", "/"].includes(u.pathname) || u.search || !o.plan) {
      // a wildcard host is not a valid URL host in every parser: try it without the "*."
      const m = /^(https?):\/\/\*\.([^/]+)\/?$/.exec(o?.origin ?? "");
      if (!m || !o.plan) throw new Error(`${where}.origins[${i}]: {origin: an http(s) origin, plan}`);
      return { scheme: m[1] + ":", host: m[2].toLowerCase(), sub: true, plan: o.plan };
    }
    let host = u.host.toLowerCase();
    const sub = host.startsWith("*.");
    if (sub) host = host.slice(2);
    return { scheme: u.protocol, host, sub, plan: o.plan };
  });
  const presented = (req) => {
    if (req.headers.authorization) return true;
    if (key) {
      if (key.in === "query") return Boolean(new URL(req.url, "http://line.invalid").searchParams.get(key.name));
      return Boolean(req.headers[String(key.name).toLowerCase()]);
    }
    return false;
  };
  return (req) => {
    if (presented(req)) return {};
    let plan = a.plan;
    let u = null;
    try { u = new URL(req.headers.origin || req.headers.referer); } catch {}
    if (u?.host) {
      const host = u.host.toLowerCase();
      const m = ms.find((m) => u.protocol === m.scheme && (m.sub ? host.endsWith("." + m.host) : host === m.host));
      if (m) plan = m.plan;
    }
    const limits = plans(plan);
    return { consumer, plan, ...(limits ? { limits } : {}) };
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
    const rates = p?.rateLimit == null ? [] : Array.isArray(p.rateLimit) ? p.rateLimit : [p.rateLimit];
    if (p?.rateLimit != null && !rates.length) throw new Error(`${where}.rateLimit: {limit, window} or a list of them`);
    const seen = new Set();
    pl.rates = rates.map((r) => {
      strict(r ?? {}, ["limit", "window"], `${where}.rateLimit`);
      let w = 0;
      try { w = duration(r.window, `${where}.rateLimit.window`); } catch {}
      if (!w || !Number.isInteger(r.limit) || r.limit < 1) throw new Error(`${where}.rateLimit: a limit of at least 1 and a window like 60s`);
      if (seen.has(w)) throw new Error(`${where}.rateLimit: two limits with the window ${r.window}`);
      seen.add(w);
      return { name: rates.length > 1 ? `plan-${r.window}` : "plan", limit: r.limit, window: w, key: "consumer" };
    });
    if (p?.budget != null) {
      const b = strict(p.budget, ["limit", "window"], `${where}.budget`);
      let w = 0;
      try { w = duration(b.window, `${where}.budget.window`); } catch {}
      if (!w || !(typeof b.limit === "number" && b.limit > 0)) throw new Error(`${where}.budget: a positive limit and a window like 24h`);
      if (!metered) throw new Error(`${where}.budget: a plan budget is spent at the meter's prices, and this line declares no meter`);
      pl.budget = { name: `plan ${pl.id}`, limit: b.limit, window: w, key: "consumer" };
    }
    if (pl.rates.length || pl.budget) plans.set(name, pl);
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
  const method = (req) => {
    const presented = c.in === "header" ? req.headers[name] : new URL(req.url, "http://line.invalid").searchParams.get(c.name);
    if (!presented || typeof presented !== "string") return {};
    const digest = sha256(presented);
    const { keys, plans } = list;
    const hit = keys.find((k) => (k.key ? same(k.key, presented) : same(k.sha256.toLowerCase(), digest)));
    if (!hit) return {};
    const limits = hit.plan !== undefined && hit.plan !== null ? plans.get(String(hit.plan)) : undefined;
    return { consumer: hit.consumer, ...(hit.plan ? { plan: String(hit.plan) } : {}), ...(limits ? { limits } : {}) };
  };
  return { method, plans: (plan) => list.plans.get(plan) };
}

function jwt(c, plans) {
  strict(c, ["issuer", "audience", "audiences", "scopes", "plan"], "modules.auth.jwt");
  if (!c.issuer) throw new Error("modules.auth.jwt.issuer: required");
  const audience = strs(c.audience, "modules.auth.jwt.audience");
  const audiences = (c.audiences ?? []).map((a, i) => {
    const where = `modules.auth.jwt.audiences[${i}]`;
    strict(a ?? {}, ["prefix", "audience"], where);
    if (typeof a.prefix !== "string" || !a.prefix.startsWith("/")) throw new Error(`${where}.prefix: a path starting with /`);
    const list = strs(a.audience, `${where}.audience`);
    if (!list.length) throw new Error(`${where}.audience: a string or a list of strings`);
    return { prefix: a.prefix, audience: list };
  });
  if (c.plan != null) {
    strict(c.plan, ["claim", "scope", "values", "otherwise"], "modules.auth.jwt.plan");
    if (!c.plan.claim) throw new Error("modules.auth.jwt.plan.claim: required");
  }
  const under = (path, prefix) => {
    const p = prefix.replace(/\/$/, "");
    return p === "" || path === p || path.startsWith(p + "/");
  };
  // the audiences a token must carry one of on this path: the longest matching prefix's, else the line-wide ones.
  // null means none are configured (no check); a matching prefix whose audiences all drop out lets no token through.
  const audiencesFor = (path) => {
    let best = null;
    for (const a of audiences) if (under(path, a.prefix) && (!best || a.prefix.length > best.prefix.length)) best = a;
    if (!best) return audience.length ? audience : null;
    const seg = path.slice(best.prefix.replace(/\/$/, "").length).replace(/^\//, "").split("/")[0];
    const out = [];
    for (const x of best.audience) {
      if (x.includes("{segment}")) {
        if (!seg) continue;
        out.push(x.replaceAll("{segment}", seg));
      } else out.push(x);
    }
    return out;
  };
  const planOf = (claims, granted) => {
    const p = c.plan;
    if (!p) return "";
    const v = typeof claims[p.claim] === "string" ? claims[p.claim] : "";
    if (v && (!p.scope || granted.includes(p.scope)) && (!p.values?.length || p.values.includes(v))) return v;
    return p.otherwise ?? "";
  };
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
    const want = audiencesFor(new URL(req.url, "http://line.invalid").pathname);
    const aud = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
    if (want && !aud.some((a) => want.includes(a))) return {};
    const granted = [...(Array.isArray(claims.scp) ? claims.scp : []), ...String(claims.scope ?? "").split(/\s+/).filter(Boolean)];
    if ((c.scopes ?? []).some((s) => !granted.includes(s))) return { insufficientScope: true };
    const plan = planOf(claims, granted);
    const limits = plan ? plans(plan) : undefined;
    return { consumer: claims.sub || "jwt", ...(plan ? { plan } : {}), ...(limits ? { limits } : {}) };
  };
}
