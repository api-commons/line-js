// Shared state (BOUNDARIES.md#shared-state): a boundary's limits counted across
// every line in it. Lines count locally and sync deltas for totals every 500 ms;
// if the service is down they keep enforcing what they know.
import crypto from "node:crypto";

/** Names this process for as long as it runs (service.instance.id). */
export const INSTANCE_ID = crypto.randomBytes(16).toString("hex");

/** The clock-aligned window a moment (ms) falls in: its start, in unix seconds. */
export const windowStart = (nowMs, windowMs) => {
  const w = Math.max(1, Math.floor(windowMs / 1000));
  return Math.floor(nowMs / 1000 / w) * w;
};

export class Shared {
  constructor(url, boundary) {
    this.url = url;
    this.boundary = boundary;
    this.counters = new Map();
    this.failing = false;
    this.timer = null;
  }

  /** Count amount against a counter; returns the boundary's count in this window, as far as this line knows. */
  add(id, windowMs, start, amount) {
    const k = `${id}@${start}`;
    let c = this.counters.get(k);
    if (!c) this.counters.set(k, (c = { id, window: Math.max(1, Math.floor(windowMs / 1000)), start, total: 0, pending: 0 }));
    c.pending += amount;
    return c.total + c.pending;
  }

  known(id, windowMs, start) { return this.add(id, windowMs, start, 0); }

  async sync() {
    const now = Math.floor(Date.now() / 1000);
    const out = [];
    for (const [k, c] of this.counters) {
      if (c.start + 2 * c.window < now && c.pending === 0) { this.counters.delete(k); continue; }
      if (c.pending !== 0) out.push({ id: c.id, window: c.window, start: c.start, delta: c.pending });
    }
    if (!out.length) return;
    let reply;
    try {
      const r = await fetch(this.url + "/sync", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ boundary: this.boundary, instance: INSTANCE_ID, counters: out }),
        signal: AbortSignal.timeout(2000),
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      reply = await r.json();
    } catch (e) {
      if (!this.failing) console.error(`line: shared state ${this.url} unreachable, enforcing locally: ${e.message}`);
      this.failing = true;
      return;
    }
    if (this.failing) console.error(`line: shared state ${this.url} reachable again`);
    this.failing = false;
    const sent = new Map(out.map((c) => [`${c.id}@${c.start}`, c.delta]));
    for (const r of reply?.counters ?? []) {
      const k = `${r.id}@${r.start}`;
      const c = this.counters.get(k);
      if (c && Number.isFinite(Number(r.total))) {
        c.pending -= sent.get(k) ?? 0; // what arrived since the sync was sent stays pending
        c.total = Number(r.total);
      }
    }
  }

  start() {
    let busy = false;
    this.timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await this.sync(); } finally { busy = false; }
    }, 500);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.sync().catch(() => {});
  }
}
