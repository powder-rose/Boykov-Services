import { setImmediate as yieldTurn } from "node:timers/promises";
import { measure, profile, similar } from "./similarity.js";

// Only approved photos participate. Never copy a caption, revoke approval,
// change a manual decision or charge the vision gateway for a comparison.
export function createSeries(db, store) {
  const cached = db.prepare(
    "SELECT visual FROM lab_photos WHERE id=? AND approved=1",
  );
  const save = db.prepare(
    "UPDATE lab_photos SET visual=? WHERE id=? AND approved=1",
  );
  const approved = db.prepare(
    "SELECT id,width,height FROM lab_photos WHERE approved=1 ORDER BY rowid DESC",
  );
  const known = new Map(),
    queue = new Map();
  let stopped = false,
    running,
    current,
    notify = () => {},
    last = 0;
  let error = false,
    retryAfter = 0;

  function forget(id) {
    for (const peer of known.get(id)?.near || [])
      known.get(peer)?.near.delete(id);
    known.delete(id);
  }

  function index(id, descriptor) {
    const near = new Set();
    if (descriptor) {
      // Only a new or re-approved shot needs pair comparisons.
      for (const [other, entry] of known) {
        if (similar(descriptor, entry.descriptor)) {
          near.add(other);
          entry.near.add(id);
        }
      }
    }
    known.set(id, { descriptor, near });
  }

  async function drain() {
    await yieldTurn();
    while (!stopped && db.isOpen && queue.size) {
      const [id, { width, height }] = queue.entries().next().value;
      const row = cached.get(id);
      if (!row) {
        queue.delete(id);
        continue;
      }
      let data = row.visual;
      current = { photo: id, started: Date.now(), stage: "compare" };
      if (data === null) {
        const bytes = store.get(id, true);
        try {
          data = await measure(bytes, width, height);
        } catch {
          // A malformed WebP must not permanently block later photos.
          data = Buffer.alloc(0);
        }
        if (stopped || !db.isOpen) return;
        if (!save.run(data, id).changes) {
          queue.delete(id);
          continue;
        }
      }
      queue.delete(id);
      index(id, profile(data, width, height));
      if (Date.now() - last >= 700 && queue.size) {
        last = Date.now();
        notify();
      }
      await yieldTurn();
    }
  }

  function sync(items = approved.all()) {
    if (stopped) return;
    const ids = new Set();
    for (const p of items) {
      if (p.approved === 0) continue;
      ids.add(p.id);
      if (!known.has(p.id))
        queue.set(p.id, { width: p.width, height: p.height });
    }
    for (const id of known.keys()) if (!ids.has(id)) forget(id);
    for (const id of queue.keys()) if (!ids.has(id)) queue.delete(id);
    if (!running && queue.size && Date.now() >= retryAfter) {
      error = false;
      last = Date.now();
      running = drain()
        .catch(() => {
          error = true;
          retryAfter = Date.now() + 30000;
        })
        .finally(() => {
          running = undefined;
          current = undefined;
          if (!stopped && db.isOpen) notify();
        });
    }
    return running;
  }

  // A lower-ranked shot must match its leader directly. In particular,
  // A~B and B~C do not imply that A and C can be interchanged.
  function annotate(items) {
    const stats = { groups: 0, alternatives: 0, pending: 0, unavailable: 0 };
    const byId = new Map();
    for (const p of items) {
      if (!p.approved) continue;
      const entry = known.get(p.id);
      if (!entry && !error) {
        p.visualPending = true;
        stats.pending++;
      } else if (!entry?.descriptor) {
        p.visualUnavailable = true;
        stats.unavailable++;
      } else if (entry.near.size) byId.set(p.id, p);
    }
    const quality = (p) => known.get(p.id).descriptor.quality;
    const sorted = [...byId.values()].sort(
      (a, b) => quality(b) - quality(a) || a.id.localeCompare(b.id),
    );
    const neighbors = (p) => known.get(p.id).near;
    const peers = (p) =>
      [...neighbors(p)].map((id) => byId.get(id)).filter((q) => q && !q.series);
    for (const top of sorted) {
      if (top.series) continue;
      let leader = top;
      let group = [top, ...peers(top)];
      // For close quality scores prefer the shot that also covers extra
      // variations. Never join clusters through a chain of weak matches.
      for (const p of group
        .slice(1)
        .sort((a, b) => quality(b) - quality(a) || a.id.localeCompare(b.id))) {
        if (quality(top) - quality(p) > 4) break;
        if (
          neighbors(p).size < group.length ||
          !group.every((q) => q === p || neighbors(p).has(q.id))
        )
          continue;
        const extended = [p, ...peers(p)];
        if (extended.length > group.length) {
          leader = p;
          group = extended;
        }
      }
      if (group.length < 2) continue;
      // Preserve more of the frame when a slight crop only changes
      // the sharpness estimate by a couple of points.
      for (const p of group) {
        if (
          p.width * p.height > leader.width * leader.height &&
          quality(top) - quality(p) <= 2 &&
          group.every((q) => q === p || neighbors(p).has(q.id))
        )
          leader = p;
      }
      for (const p of group) {
        p.series = leader.id;
        p.seriesSize = group.length;
      }
      stats.groups++;
      stats.alternatives += group.length - 1;
    }
    return stats;
  }

  return {
    sync,
    annotate,
    listen(fn) {
      notify = fn;
    },
    current: () => current,
    issue: () => (error ? "Сравнение фотографий временно недоступно." : ""),
    stop() {
      stopped = true;
      queue.clear();
      known.clear();
    },
  };
}
