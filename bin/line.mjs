#!/usr/bin/env node
// line <config>                 run a line (also: line run <config>)
// line init --from <source>     write a commented configuration
// line check <config> [--json]  would it start? if not, why, and how to fix it
// line explain <config> [--json]
// line mcp                      the same, as an MCP server over stdio
import { load, createLine, SPEC_VERSION } from "../src/index.mjs";
import { startBoundary } from "../src/boundary.mjs";
import { init, check, explain, explainText } from "../src/cli.mjs";
import { startHub } from "../src/hub.mjs";
import { serveMCP } from "../src/mcp.mjs";

let args = process.argv.slice(2);
if (args.includes("--version")) { console.log(`line-js, Line specification ${SPEC_VERSION}`); process.exit(0); }
if (args[0] === "mcp") { await serveMCP(); process.exit(0); }
let cmd = "run";
if (["run", "init", "check", "explain"].includes(args[0])) [cmd, ...args] = args;
const flags = {}, pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (["--json", "--force"].includes(a)) flags[a.slice(2)] = true;
  else if (a.startsWith("--")) flags[a.slice(2)] = args[++i];
  else pos.push(a);
}
const path = flags.config ?? pos[0];
const asJSON = !!flags.json;
const say = (v, text) => process.stdout.write(asJSON ? JSON.stringify(v) + "\n" : text);
const usage = () => { console.error("usage: line [run|check|explain] <config> | line init --from <source>"); process.exit(2); };

if (cmd === "init") {
  try {
    const res = await init({ from: flags.from, out: flags.out, mode: flags.mode, upstream: flags.upstream, direction: flags.direction, force: flags.force });
    say(res, `wrote ${res.written}\nnext:\n  ${res.next.join("\n  ")}\n`);
    process.exit(0);
  } catch (err) {
    say({ error: err.message }, `line init: ${err.message}\n`);
    process.exit(1);
  }
} else if (cmd === "check") {
  if (!path) usage();
  const issues = await check(path);
  if (!issues.length) { say({ valid: true, errors: [] }, `${path}: this line would start\n`); process.exit(0); }
  say({ valid: false, errors: issues }, `${path}: this line would refuse to start\n` + issues.map((i) => `  ${i.path}: ${i.message}\n    fix: ${i.fix}\n`).join(""));
  process.exit(1);
} else if (cmd === "explain") {
  if (!path) usage();
  try {
    const e = explain(load(path));
    say(e, explainText(e));
    process.exit(0);
  } catch (err) {
    console.error(`line explain: ${err.message} (run line check for how to fix it)`);
    process.exit(1);
  }
} else {
  if (!path) usage();
  let config, server;
  try {
    config = load(path);
    startHub(config.hub);
    if (config.boundary) {
      const { built, watch } = await startBoundary(config);
      server = await createLine(config, built);
      watch(server);
    } else server = await createLine(config);
  } catch (err) {
    console.error(`line: refusing to start: ${err.message}`);
    process.exit(1);
  }
  const [host, port] = config.listen.split(/:(?=\d+$)/);
  server.listen(Number(port), host || undefined, () => console.error(`line: ${config.mode} mode on ${config.listen}`));
}
