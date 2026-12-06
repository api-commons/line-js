import { strict, duration } from "../modules.mjs";

export default function timeouts(block, setup) {
  strict(block, ["connect", "upstream", "idle"], "modules.timeouts");
  setup.options.connectTimeout = duration(block.connect, "modules.timeouts.connect");
  setup.options.upstreamTimeout = duration(block.upstream, "modules.timeouts.upstream");
  setup.options.idleTimeout = duration(block.idle, "modules.timeouts.idle");
}
