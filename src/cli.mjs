import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { load } from "./config.mjs";
import { build } from "./proxy.mjs";
import { startBoundary } from "./boundary.mjs";
import { startHub } from "./hub.mjs";
import { modules, ORDER, readSource } from "./modules.mjs";

const SETTINGS = "line, name, mode, listen, upstream, health, boundary, hub and modules";

function fixFor(path, msg) {
  if (path === "line") return 'set line: "0.1"';
  if (path === "mode") return "set mode to reverse (the line stands in front of an API) or forward (it carries your application's calls out)";
  if (path === "listen") return 'set listen to host:port, for example ":8080"';
  if (path === "upstream" && msg.includes("forward")) return "remove upstream: a forward line has none, clients name where they are going";
  if (path === "upstream") return "set upstream to the http(s) URL of the API this line stands in front of";
  if (path === "modules") return `remove it, or use a module this build provides: ${[...modules.keys()].sort().join(", ")}`;
  if (path === "modules.routes" && msg.includes("reverse")) return "remove routes, or set mode: reverse";
  if (path.startsWith("modules.")) {
    const m = path.slice(8).split(/[.[]/)[0];
    return `correct modules.${m} as https://github.com/api-commons/line-spec/blob/main/MODULES.md#${m.toLowerCase()} describes it`;
  }
  if (path === "hub.token" && !/env:NAME/.test(msg)) return "set the environment variable or file hub.token names to the line token the hub issued (HUB.md)";
  if (path.startsWith("hub")) return "correct hub as https://github.com/api-commons/line-spec/blob/main/HUB.md describes it";
  if (path.startsWith("boundary")) return "check the boundary URL can be fetched, is signed with the pinned key if one is set, and that this line declares every module the boundary requires (BOUNDARIES.md)";
  if (path) return `remove ${path}: a line accepts ${SETTINGS}`;
  return "fix the YAML or JSON syntax";
}

/** Turn any refusal into located, actionable issues: {path, message, fix}. */
export function issuesOf(err) {
  return String(err.message ?? err).split("; ").map((part) => {
    let path = "", message = part;
    const m = /^([\w.[\]]+): ([\s\S]*)$/.exec(part);
    if (m) {
      [, path, message] = m;
      const k = /^unknown key (.+)$/.exec(message);
      if (k) message = path.startsWith("modules.") ? `${k[1]} is not a ${path.slice(8).split(/[.[]/)[0]} setting` : `${path} is not a Line setting`;
      if (path.startsWith("modules.") && path.split(".").length > 2 && !path.includes("[")) path = path.split(".").slice(0, 2).join(".");
    } else if (part.startsWith("boundary")) path = "boundary";
    return { path, message, fix: fixFor(path, message) };
  });
}

/** Everything a line does before it listens; [] means it would start. */
export async function check(path) {
  try {
    const config = load(path);
    startHub(config.hub);
    const built = config.boundary ? (await startBoundary(config)).built : await build(config);
    built.stop?.();
    return [];
  } catch (err) {
    return issuesOf(err);
  }
}

export const DOES = {
  telemetry: "Sends a trace, a log record and a duration metric for every request to the OpenTelemetry collector, continuing the caller's trace.",
  cors: "Answers browsers' cross-origin preflights and allows only the origins listed.",
  auth: "Lets through only requests with a valid API key or JWT, and records who the consumer is.",
  rateLimit: "Counts requests in fixed windows, tells callers their limit in RateLimit headers, and refuses with 429 once it is reached.",
  routes: "Decides where each request goes: by path prefix, or only to the operations an OpenAPI defines (404 or 405 otherwise).",
  meter: "Records the economics of the traffic: calls, bytes, AI tokens and cost, by operation and consumer.",
  timeouts: "Bounds how long the line waits to connect to the upstream and for its answer (504 when it is too slow).",
};

/** What a line does, module by module, in the order they apply. */
export function explain(config) {
  const e = { mode: config.mode, ...(config.upstream ? { upstream: config.upstream } : {}), boundary: config.boundary?.url ?? null, modules: [] };
  for (const name of ORDER) if (config.modules?.[name] !== undefined) e.modules.push({ module: name, does: DOES[name] });
  return e;
}

export function explainText(e) {
  let s = e.mode === "forward" ? "A forward line: it carries your application's calls out to the APIs it names.\n" : `A reverse line in front of ${e.upstream}.\n`;
  if (e.boundary) s += `It enforces the boundary at ${e.boundary} underneath its own settings.\n`;
  if (!e.modules.length) s += "No modules: it forwards requests as they are and does nothing else.\n";
  e.modules.forEach((m, i) => (s += `${i + 1}. ${m.module}: ${m.does}\n`));
  return s;
}

/* ------------------------------------------------------------------ init */

const q = (s) => (/^[A-Za-z0-9:/._~%?=&+-]+$/.test(s) ? s : JSON.stringify(s));
const slug = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const absHTTP = (s) => { try { const u = new URL(s); return /^https?:$/.test(u.protocol) && !!u.host; } catch { return false; } };

async function source(from) {
  if (/^(https?|file):/i.test(from)) return { raw: await readSource(from), src: from };
  const abs = resolve(from);
  return { raw: readFileSync(abs, "utf8"), src: pathToFileURL(abs).href };
}

function writeMeter(w, forward, direction = "") {
  if (direction === "consumed") {
    w("  # The economics of what your application consumes from this provider: calls, bytes,");
    w("  # AI tokens and cost, by operation and model. Point your SDK's base URL at this line.");
    w("  # Usage is served at /_line/usage, to this machine only.");
    w("  meter:");
    w("    direction: consumed");
    w("    expose: /_line/usage");
  } else if (forward) {
    w("  # The economics of what your application consumes: calls, bytes, AI tokens and cost,");
    w("  # by the provider called. Usage is served at /_line/usage, to this machine only.");
  } else {
    w("  # The economics of this API: calls, bytes, AI tokens and cost, by operation and");
    w("  # consumer. Usage is served at /_line/usage, to this machine only.");
  }
  if (direction !== "consumed") {
    w("  meter:");
    w("    expose: /_line/usage");
  }
  w("    # Add prices to see cost (the first matching rule applies; errors are never priced):");
  w("    # prices:");
  if (forward) {
    w("    #   - host: api.openai.com");
    w("    #     inputTokens: 2.50     # per million");
    w("    #     outputTokens: 10.00   # per million");
  } else {
    w("    #   - operation: createOrder");
    w("    #     call: 0.01");
    w("    #   - call: 0.001");
  }
  w("    # Or price AI calls from the provider's published plans, matched by model (APIs.io");
  w("    # publishes them for each provider, with the page and date every price was read from):");
  w("    # plans:");
  w("    #   url: https://raw.githubusercontent.com/api-evangelist/openai/main/plans/openai-plans-pricing.yml");
  w("    # Cap spend per window; once it is used up, requests get 429 until the window ends:");
  w("    # budget: { limit: 50, window: 24h }");
}

/** Write a commented configuration that starts as it is. */
export async function init({ from = "", out = "line.yaml", mode = "reverse", upstream = "", direction = "", force = false } = {}) {
  if (direction && direction !== "produced" && direction !== "consumed") throw new Error(`--direction: ${JSON.stringify(direction)} must be produced or consumed`);
  if (existsSync(out) && !force) throw new Error(`${out} already exists; pass --force to replace it`);
  const lines = [];
  const w = (s) => lines.push(s);
  const res = { written: "", modules: [], next: [] };
  w("# A line: Line 0.1, a composable edge (https://github.com/api-commons/line-spec).");
  w(`# Written by \`line init\` from ${from || "nothing"}. Every setting says what it does; read it back`);
  w("# with `line explain`, test it with `line check`, and run it with `line <this file>`.");
  w('line: "0.1"');
  const finish = () => { writeFileSync(out, lines.join("\n") + "\n"); res.written = resolve(out); return res; };

  if (mode === "forward") {
    w("# A name for this line, reported in its telemetry and usage.");
    w("name: outbound");
    w("# forward: your application sends its API calls through this line (set it as the HTTP");
    w("# proxy, e.g. HTTPS_PROXY=http://127.0.0.1:3128), and the line carries them out.");
    w("# HTTPS calls pass as tunnels the line cannot read: it counts calls and bytes per host,");
    w("# not tokens. For the full economics of one provider (an AI model API, say), run");
    w("# `line init --from https://api.provider.com` and point your SDK's base URL at that line.");
    w("mode: forward");
    w("# Where the line listens.");
    w('listen: ":3128"');
    w("modules:");
    writeMeter(w, true);
    res.modules = ["meter"];
    res.next = [`line check ${out}`, `line ${out}`, "HTTPS_PROXY=http://127.0.0.1:3128 <your application>", "curl http://127.0.0.1:3128/_line/usage"];
    return finish();
  }

  let doc = {}, src = "";
  if (from) {
    try {
      const s = await source(from);
      src = s.src;
      try { doc = parse(s.raw) ?? {}; } catch { doc = {}; }
      if (typeof doc !== "object") doc = {};
    } catch (err) {
      if (!absHTTP(from)) throw new Error(`--from: ${err.message}`);
    }
  }
  let name = "", spec = "", schemes = doc.components?.securitySchemes ?? {};
  if (doc.openapi) {
    spec = src; name = doc.info?.title ?? "";
    if (!upstream && doc.servers?.[0]?.url) upstream = doc.servers[0].url;
  } else if (Array.isArray(doc.apis) && doc.apis.length) {
    const a = doc.apis[0];
    name = a.name ?? "";
    if (!upstream) upstream = a.baseURL ?? "";
    const p = (a.properties ?? []).find((p) => String(p.type).toLowerCase() === "openapi" && p.url);
    if (p) {
      spec = new URL(p.url, src).href;
      try { schemes = parse(await readSource(spec))?.components?.securitySchemes ?? {}; } catch {}
    }
  } else if (!upstream && absHTTP(from)) upstream = from;
  if (upstream && !absHTTP(upstream) && absHTTP(src)) upstream = new URL(upstream, src).href;
  if (!absHTTP(upstream)) throw new Error("no upstream: --from names no absolute http(s) server; pass --upstream <url>");
  name = slug(name) || "edge";
  w("# A name for this line, reported in its telemetry and usage.");
  w(`name: ${q(name)}`);
  w("# reverse: this line stands in front of an API and forwards requests to it.");
  w("mode: reverse");
  w("# Where the line listens.");
  w('listen: ":8080"');
  w("# The API behind the line.");
  w(`upstream: ${q(upstream)}`);
  w("modules:");
  if (spec) {
    w("  # Only the operations this OpenAPI defines pass; any other path is a 404, any other");
    w("  # method a 405. The meter names each call by its operationId.");
    w("  routes:");
    w(`    openapi: ${q(spec)}`);
    res.modules.push("routes");
  }
  writeMeter(w, false, direction);
  res.modules.push("meter");
  for (const n of Object.keys(schemes).sort()) {
    const s = schemes[n] ?? {};
    if (s.type === "apiKey" && (s.in === "header" || s.in === "query")) {
      w(`  # The API asks for an API key (${s.in} ${s.name}). To require one at the line, uncomment this and`);
      w('  # point keys at a JSON file: {"keys": [{"consumer": "acme", "key": "..."}]}.');
      w("  # auth:");
      w(`  #   apiKey: { in: ${s.in}, name: ${s.name}, keys: file:./keys.json }`);
    } else if (s.type === "oauth2" || s.type === "openIdConnect" || (s.type === "http" && String(s.scheme).toLowerCase() === "bearer")) {
      w("  # The API asks for bearer tokens. To check JWTs at the line, uncomment this and");
      w("  # name your identity provider:");
      w("  # auth:");
      w(`  #   jwt: { issuer: https://id.example.com, audience: ${q(name)} }`);
    }
  }
  res.next = [`line check ${out}`, `line explain ${out}`, `line ${out}`, "curl http://127.0.0.1:8080/_line/usage"];
  return finish();
}
