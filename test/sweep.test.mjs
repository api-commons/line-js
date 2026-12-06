import { test } from "node:test";
import assert from "node:assert/strict";
import rateLimit from "../src/modules/ratelimit.mjs";

// A line that sees many clients keeps only the windows still open.
test("sweep drops windows that are over", () => {
  let now = 1_700_000_000_000;
  const mw = rateLimit({ limit: 10, window: "1m", key: "ip" }, { now: () => now });
  const c = mw.counters[0];
  const res = { setHeader() {} };
  const hit = (ip) => mw({ socket: { remoteAddress: ip } }, res, () => {});
  const t0 = now;
  for (let i = 0; i < 1000; i++) hit(`10.0.${Math.floor(i / 250)}.${i % 250}`);
  assert.equal(c.windows.size, 1000);
  now = t0 + 30_000;
  hit("192.0.2.1");
  assert.equal(c.windows.size, 1001);
  assert.equal(c.windows.get("ip:192.0.2.1").count, 1);
  now = t0 + 61_000;
  hit("192.0.2.1");
  assert.equal(c.windows.size, 1);
});
