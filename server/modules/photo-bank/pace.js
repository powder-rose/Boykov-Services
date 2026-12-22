// Sample only completed background gateway calls, never local prechecks or
// editor requests. Ignore late replies from a previous concurrency setting.
export const mailConcurrency = 4;
export const initialConcurrency = 3;
const slowCallMs = 6000;

// Use actual queue throughput. Avoid multiplying single-request latency
// by a nominal concurrency that changes during the run.
export function createEstimate() {
  const marks = [];
  return {
    start(now) {
      if (!marks.length) marks.push(now);
    },
    complete(now) {
      marks.push(now);
      if (marks.length > 21) marks.shift();
    },
    reset() {
      marks.length = 0;
    },
    remaining(pending, now, waitUntil) {
      if (!pending) return undefined;
      if (waitUntil > now) return { waitMs: waitUntil - now };
      if (marks.length < 5) return {};
      const interval = (now - marks[0]) / (marks.length - 1);
      return { remainingMs: Math.max(1000, Math.round(interval * pending)) };
    },
  };
}

export function createPace(ceiling = mailConcurrency) {
  let limit = Math.min(initialConcurrency, ceiling);
  let generation = 0,
    cooldown = 0,
    holdUntil = 0,
    errors = 0,
    baseline = 0;
  let reason = "initial";
  const recent = [];

  function change(target, why, until = 0) {
    limit = Math.max(1, Math.min(ceiling, target));
    reason = why;
    generation++;
    errors = 0;
    recent.length = 0;
    cooldown = until;
  }
  return {
    snapshot: () => ({ limit, reason }),
    begin: () => generation,
    // Let long-running requests finish. Lend their slots to different
    // photos only within the configured maximum and outside error backoff.
    capacity(now, starts) {
      if (limit >= ceiling) return { limit, wakeAt: Infinity };
      if (now < holdUntil) return { limit, wakeAt: holdUntil };
      let available = limit;
      let wakeAt = Infinity;
      for (const start of starts) {
        const due = start + slowCallMs;
        if (due <= now) available++;
        else wakeAt = Math.min(wakeAt, due);
        if (available >= ceiling) return { limit: ceiling, wakeAt: Infinity };
      }
      return { limit: available, wakeAt };
    },
    throttle(now) {
      holdUntil = Math.max(holdUntil, now + 600000);
      change(limit - 1, "throttle", now + 600000);
    },
    observe(batch, ms, code = "", now = Date.now()) {
      const transient = /^(TIMEOUT|NETWORK|HTTP_5\d\d)$/.test(code);
      if (transient) holdUntil = Math.max(holdUntil, now + 60000);
      if (batch !== generation || ceiling === 1) return;
      if (code) {
        recent.length = 0;
        if (transient && ++errors >= 2)
          change(limit - 1, "errors", Math.max(cooldown, now + 60000));
        return;
      }
      errors = 0;
      recent.push(ms);
      if (recent.length < 6) return;
      // Keep the five newest samples. A slow start should not force the next
      // five fast replies to wait for another whole block before a trial.
      const sorted = [...recent].sort((a, b) => a - b);
      recent.shift();
      const median = (sorted[2] + sorted[3]) / 2;
      if (
        limit === 4 &&
        (median >= 3300 || (baseline && median > baseline * 1.3))
      ) {
        change(3, "slower", now + 60000);
      } else if (limit === 3 && median >= 4500) {
        change(2, "slower", Math.max(cooldown, now + 30000));
      } else if (
        now >= cooldown &&
        limit < initialConcurrency &&
        median <= 3500
      ) {
        change(limit + 1, "recovery", now + 15000);
      } else if (
        now >= cooldown &&
        limit === 3 &&
        ceiling > 3 &&
        median <= 2600 &&
        sorted[4] <= 3500
      ) {
        baseline = median;
        change(4, "fast");
      }
    },
    // Recover from a backoff even if there were no requests during the pause.
    resume(now) {
      if (
        cooldown &&
        now >= cooldown &&
        (reason === "throttle" || reason === "errors")
      ) {
        // Keep the first recovery window at the reduced load.
        holdUntil = Math.max(holdUntil, now + 15000);
        change(
          Math.min(initialConcurrency, limit + 1),
          "recovery",
          now + 15000,
        );
      }
      return limit;
    },
  };
}
