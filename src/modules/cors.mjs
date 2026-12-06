import { strict, duration } from "../modules.mjs";
import { problem } from "../proxy.mjs";

export default function cors(block) {
  strict(block, ["origins", "methods", "headers", "credentials", "maxAge"], "modules.cors");
  if (!Array.isArray(block.origins) || !block.origins.length) throw new Error("modules.cors.origins: at least one is required");
  const maxAge = duration(block.maxAge, "modules.cors.maxAge");
  const methods = block.methods ?? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
  const wildcard = block.origins.includes("*");
  const allowed = (origin) => wildcard || block.origins.includes(origin);
  const allowOrigin = (res, origin) => {
    res.setHeader("access-control-allow-origin", wildcard && !block.credentials ? "*" : origin);
    if (block.credentials) res.setHeader("access-control-allow-credentials", "true");
    res.appendHeader?.("vary", "Origin") ?? res.setHeader("vary", "Origin");
  };
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next();
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
      if (!allowed(origin)) return problem(res, 403, "Forbidden", `origin ${origin} is not allowed`);
      allowOrigin(res, origin);
      res.setHeader("access-control-allow-methods", methods.join(", "));
      const headers = block.headers?.length ? block.headers.join(", ") : req.headers["access-control-request-headers"];
      if (headers) res.setHeader("access-control-allow-headers", headers);
      if (maxAge) res.setHeader("access-control-max-age", String(Math.floor(maxAge / 1000)));
      res.writeHead(204);
      return res.end();
    }
    if (allowed(origin)) allowOrigin(res, origin);
    next();
  };
}
