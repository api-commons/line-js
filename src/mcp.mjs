// line mcp: init, check, explain, module and usage as MCP tools over stdio
// (newline-delimited JSON-RPC 2.0). See CLI.md.
import { createInterface } from "node:readline";
import { load, SPEC_VERSION } from "./index.mjs";
import { ORDER, modules } from "./modules.mjs";
import { init, check, explain, DOES } from "./cli.mjs";

const EXAMPLES = {
  timeouts: "timeouts:\n  connect: 2s     # to reach the upstream\n  upstream: 30s   # for its answer (504 after)\n",
  cors: "cors:\n  origins: [https://app.example.com]\n  credentials: false\n",
  auth: "auth:\n  apiKey:\n    in: header\n    name: x-api-key\n    keys: file:./keys.json   # {\"keys\": [{\"consumer\": \"acme\", \"key\": \"...\"}]}\n",
  rateLimit: "rateLimit:\n  limit: 100\n  window: 60s\n  key: consumer   # ip, consumer or global\n",
  routes: "routes:\n  openapi: file:./openapi.yaml   # only its operations pass\n",
  meter: "meter:\n  expose: /_line/usage\n  prices:                # first match wins; errors are never priced\n    - operation: createOrder\n      call: 0.01\n  plans:                 # or price AI calls from published plans, by model\n    url: https://raw.githubusercontent.com/api-evangelist/openai/main/plans/openai-plans-pricing.yml\n  budget: { limit: 50, window: 24h }   # 429 once spent\n",
  telemetry: "telemetry:\n  otlp: http://127.0.0.1:4318   # an OpenTelemetry collector\n",
};

const str = { type: "string" };
const props = (required, properties) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const TOOLS = [
  { name: "line_init", description: "Write a commented Line configuration that starts as it is, from an OpenAPI, an APIs.json or the URL of an API (or for outbound calls, mode forward). Never overwrites without force.",
    inputSchema: props(["out"], { from: str, out: str, mode: { enum: ["reverse", "forward"] }, upstream: str, direction: { enum: ["produced", "consumed"], description: "consumed: a reverse line in front of a provider your application calls" }, force: { type: "boolean" } }) },
  { name: "line_check", description: "Would this line start? If not, every reason, with the setting it concerns and a fix to apply.", inputSchema: props(["config"], { config: str }) },
  { name: "line_explain", description: "What this line does, module by module, in plain language.", inputSchema: props(["config"], { config: str }) },
  { name: "line_module", description: "What a module does, a YAML block that turns it on, and where it is specified. Omit module for all of them.", inputSchema: props([], { module: str }) },
  { name: "line_usage", description: "The economics a running line's meter reports: calls, errors, bytes, AI tokens and cost, by operation and consumer.", inputSchema: props([], { url: str }) },
];

async function callTool(name, a = {}) {
  switch (name) {
    case "line_init":
      return init({ from: a.from ?? "", out: a.out ?? "line.yaml", mode: a.mode || "reverse", upstream: a.upstream ?? "", direction: a.direction ?? "", force: !!a.force });
    case "line_check": {
      if (!a.config) throw new Error("config is required: the path of a line configuration");
      const issues = await check(a.config);
      return issues.length ? { valid: false, errors: issues } : { valid: true, errors: [] };
    }
    case "line_explain":
      try { return explain(load(a.config)); } catch (err) { throw new Error(`${err.message} (line_check says how to fix it)`); }
    case "line_module": {
      const want = (a.module ?? "").toLowerCase();
      const list = ORDER.filter((n) => modules.has(n) && (!want || want === n.toLowerCase()))
        .map((n) => ({ module: n, does: DOES[n], example: EXAMPLES[n], docs: `https://github.com/api-commons/line-spec/blob/main/MODULES.md#${n.toLowerCase()}` }));
      if (!list.length) throw new Error(`${JSON.stringify(a.module)} is not a module this build provides: ${ORDER.join(", ")}`);
      return { modules: list };
    }
    case "line_usage": {
      const u = a.url || "http://127.0.0.1:8080/_line/usage";
      let res;
      try { res = await fetch(u, { signal: AbortSignal.timeout(5000) }); }
      catch (err) { throw new Error(`no line answered at ${u}: start it with \`line <config>\`, and give its meter an expose path (${err.cause?.code ?? err.message})`); }
      let v = null;
      try { v = await res.json(); } catch {}
      if (res.status !== 200 || v === null) throw new Error(`${u} did not answer with usage (HTTP ${res.status}): is meter.expose set to this path?`);
      return v;
    }
  }
  throw new Error(`unknown tool ${JSON.stringify(name)}`);
}

/** Answer MCP requests on stdin until it closes. */
export async function serveMCP(input = process.stdin, output = process.stdout) {
  const send = (m) => output.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  for await (const lineText of createInterface({ input, crlfDelay: Infinity })) {
    if (!lineText.trim()) continue;
    let m;
    try { m = JSON.parse(lineText); } catch { send({ id: null, error: { code: -32700, message: "parse error" } }); continue; }
    if (m.id === undefined || m.id === null) continue; // a notification
    const id = m.id;
    if (m.method === "initialize") send({ id, result: {
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "line", version: SPEC_VERSION },
      instructions: "Line is a gateway made of only the modules you declare. Start with line_init, make line_check pass (line_module explains each module), run `line <config>`, then read the economics with line_usage.",
    } });
    else if (m.method === "ping") send({ id, result: {} });
    else if (m.method === "tools/list") send({ id, result: { tools: TOOLS } });
    else if (m.method === "tools/call") {
      // In order: one call finishes before the next begins, so a result an agent depends on is there.
      try {
        const result = await callTool(m.params?.name, m.params?.arguments);
        send({ id, result: { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] } });
      } catch (err) {
        send({ id, result: { isError: true, content: [{ type: "text", text: err.message }] } });
      }
    } else send({ id, error: { code: -32601, message: `method not found: ${m.method}` } });
  }
}
