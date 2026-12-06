#!/usr/bin/env node
// Run one line from a configuration file:  line <config.yaml>
import { load, createLine, SPEC_VERSION } from "../src/index.mjs";
import { startBoundary } from "../src/boundary.mjs";

const args = process.argv.slice(2);
if (args.includes("--version")) { console.log(`line-js, Line specification ${SPEC_VERSION}`); process.exit(0); }
const path = args.includes("--config") ? args[args.indexOf("--config") + 1] : args[0];
if (!path) { console.error("usage: line <config.yaml>"); process.exit(2); }

let config, server;
try {
  config = load(path);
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
