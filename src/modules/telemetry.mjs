import crypto from "node:crypto";
import { strict } from "../modules.mjs";
import { SPEC_VERSION } from "../config.mjs";

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];
const hex = (n) => crypto.randomBytes(n).toString("hex");
const nanos = (ms) => (BigInt(Math.round(ms * 1000)) * 1000n).toString();
const str = (key, v) => ({ key, value: { stringValue: v } });
const int = (key, v) => ({ key, value: { intValue: String(v) } });
const scope = { name: "line-js", version: SPEC_VERSION };

// Names this process for as long as it runs (service.instance.id).
const INSTANCE_ID = crypto.randomBytes(16).toString("hex");

export default function telemetry(block, setup) {
  strict(block, ["otlp", "signals", "sampleRate"], "modules.telemetry");
  if (!/^https?:\/\//.test(block.otlp ?? "")) throw new Error("modules.telemetry.otlp: an http(s) URL is required");
  const signals = block.signals ?? ["logs", "metrics", "traces"];
  for (const s of signals) if (!["logs", "metrics", "traces"].includes(s)) throw new Error(`modules.telemetry.signals: ${JSON.stringify(s)} is not logs, metrics or traces`);
  const rate = block.sampleRate ?? 1;
  if (typeof rate !== "number" || rate < 0 || rate > 1) throw new Error("modules.telemetry.sampleRate: must be between 0 and 1");
  const base = block.otlp.replace(/\/$/, "");
  const resource = { attributes: [str("service.name", setup.config.name ?? "line"), str("service.instance.id", INSTANCE_ID), str("line.mode", setup.config.mode)] };
  if (setup.config.upstream) resource.attributes.push(str("line.upstream", setup.config.upstream));
  resource.attributes.push(str("line.modules", (setup.inForce ?? []).join(",")));
  const bases = [base, ...(setup.boundary?.extraOTLP ?? []).map((u) => u.replace(/\/$/, ""))];
  if (setup.boundary) resource.attributes.push(str("line.boundary.id", setup.boundary.id), str("line.boundary.version", setup.boundary.version));
  setup.metrics ??= []; // other modules (meter) add metric objects here
  let pending = [];

  // Dropped on failure: telemetry never holds up the line.
  const post = (path, body) => bases.forEach((b) => fetch(b + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) }).catch(() => {}));
  const flush = () => {
    const batch = pending;
    pending = [];
    if (!batch.length) return;
    if (signals.includes("traces")) post("/v1/traces", traces(batch));
    if (signals.includes("logs")) post("/v1/logs", logs(batch));
    if (signals.includes("metrics")) post("/v1/metrics", metrics(batch));
  };
  const timer = setInterval(flush, 1000).unref();
  // Replaced by a refresh: let in-flight requests finish, flush, stop.
  setup.onStop?.(() => setTimeout(() => { clearInterval(timer); flush(); }, 2000).unref());

  const attributes = (r) => [str("http.request.method", r.method), str("url.path", r.path), int("http.response.status_code", r.status), str("server.address", r.host)];
  const traces = (batch) => ({ resourceSpans: [{ resource, scopeSpans: [{ scope, spans: batch.filter((r) => r.sampled).map((r) => ({
    traceId: r.traceId, spanId: r.spanId, ...(r.parentId ? { parentSpanId: r.parentId } : {}), name: r.method, kind: 2,
    startTimeUnixNano: nanos(r.start), endTimeUnixNano: nanos(r.end), attributes: attributes(r), ...(r.status >= 500 ? { status: { code: 2 } } : {}),
  })) }] }] });
  const logs = (batch) => ({ resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: batch.map((r) => ({
    timeUnixNano: nanos(r.end), severityNumber: 9, severityText: "INFO", body: { stringValue: `${r.method} ${r.path} ${r.status}` },
    attributes: attributes(r), traceId: r.traceId, spanId: r.spanId,
  })) }] }] });
  const metrics = (batch) => {
    const groups = new Map();
    for (const r of batch) {
      const k = `${r.method} ${r.status}`;
      if (!groups.has(k)) groups.set(k, { method: r.method, status: r.status, count: 0, sum: 0, buckets: new Array(BOUNDS.length + 1).fill(0) });
      const g = groups.get(k);
      const d = (r.end - r.start) / 1000;
      g.count++; g.sum += d;
      const i = BOUNDS.findIndex((b) => d <= b);
      g.buckets[i < 0 ? BOUNDS.length : i]++;
    }
    const start = Math.min(...batch.map((r) => r.start)), end = Math.max(...batch.map((r) => r.end));
    const dataPoints = [...groups.values()].map((g) => ({
      startTimeUnixNano: nanos(start), timeUnixNano: nanos(end), count: String(g.count), sum: Math.round(g.sum * 1e6) / 1e6,
      bucketCounts: g.buckets.map(String), explicitBounds: BOUNDS, attributes: [str("http.request.method", g.method), int("http.response.status_code", g.status)],
    }));
    return { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: [{ name: "http.server.request.duration", unit: "s", histogram: { aggregationTemporality: 1, dataPoints } }, ...(setup.metrics ?? []).flatMap((f) => f())] }] }] };
  };

  return (req, res, next) => {
    const r = { spanId: hex(8), method: req.method, path: new URL(req.url, "http://line.invalid").pathname, host: req.headers.host ?? "", start: performance.timeOrigin + performance.now() };
    const m = TRACEPARENT.exec(req.headers.traceparent ?? "");
    if (m && m[1] !== "0".repeat(32)) Object.assign(r, { traceId: m[1], parentId: m[2], sampled: m[3] === "01" });
    else Object.assign(r, { traceId: hex(16), sampled: Math.random() < rate });
    req.headers.traceparent = `00-${r.traceId}-${r.spanId}-${r.sampled ? "01" : "00"}`;
    res.on("finish", () => { r.status = res.statusCode; r.end = performance.timeOrigin + performance.now(); pending.push(r); });
    next();
  };
}
