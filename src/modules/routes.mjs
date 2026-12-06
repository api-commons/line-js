import { parse } from "yaml";
import { strict, readSource } from "../modules.mjs";
import { problem } from "../proxy.mjs";

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace", "query"]);
const split = (p) => p.replace(/^\/+|\/+$/g, "").split("/");

export default async function routes(block, setup) {
  strict(block, ["openapi", "overlay", "rules"], "modules.routes");
  if (block.overlay !== undefined) throw new Error("modules.routes.overlay: not provided by this install");
  const rules = (block.rules ?? []).map((r, i) => {
    strict(r, ["prefix", "upstream", "stripPrefix"], `modules.routes.rules[${i}]`);
    let u = null;
    try { u = new URL(r.upstream); } catch {}
    if (!u || !/^https?:$/.test(u.protocol) || !String(r.prefix).startsWith("/")) throw new Error(`modules.routes.rules[${i}]: needs a /prefix and an http(s) upstream`);
    return { ...r, target: u, base: r.prefix.replace(/\/$/, "") };
  }).sort((a, b) => b.prefix.length - a.prefix.length);
  if (rules.length) {
    setup.options.target = (path) => {
      for (const r of rules) {
        if (path === r.prefix || path.startsWith(`${r.base}/`)) {
          return { base: r.target, path: r.stripPrefix ? `/${path.slice(r.base.length).replace(/^\//, "")}` : path };
        }
      }
      return null;
    };
  }
  if (block.openapi === undefined) return;
  let doc;
  try {
    doc = parse(await readSource(block.openapi));
  } catch (err) {
    throw new Error(`modules.routes.openapi: ${err.message}`);
  }
  const ops = Object.entries(doc?.paths ?? {}).map(([path, item]) => ({
    segments: split(path),
    // lowercase method -> operationId ("" when none)
    methods: new Map(Object.entries(item ?? {}).filter(([m]) => METHODS.has(m.toLowerCase())).map(([m, o]) => [m.toLowerCase(), typeof o?.operationId === "string" ? o.operationId : ""])),
  }));
  if (!ops.length) throw new Error("modules.routes.openapi: no paths");
  const matches = (t, p) => t.length === p.length && t.every((s, i) => (/^\{.+\}$/.test(s) ? p[i] !== "" : s === p[i]));
  return (req, res, next) => {
    const path = new URL(req.url, "http://line.invalid").pathname;
    const segs = split(path);
    const hits = ops.filter((o) => matches(o.segments, segs));
    const hit = hits.find((o) => o.methods.has(req.method.toLowerCase()));
    if (hit) {
      const id = hit.methods.get(req.method.toLowerCase());
      if (id) req.line = { ...req.line, operation: id };
      return next();
    }
    if (hits.length) return problem(res, 405, "Method Not Allowed", `${req.method} is not an operation on ${path}`);
    problem(res, 404, "Not Found", `${path} is not in this API`);
  };
}
