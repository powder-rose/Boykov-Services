"""Read only operator-selected EML files, produce compact batches for the local web app."""
from __future__ import annotations

import argparse
import base64
import json
import os
import sqlite3
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

from photos import image_parts, image_batches, sha, MAX_MAIL, MAX_IMAGES, mail_failure
from sample import create_sample

QUEUE_LIMIT = 48 * 1024 * 1024


def packet_id(uid, index, total):
    if total == 1:
        return uid
    return sha(f"photo-part:{uid}:{index + 1}:{total}".encode("ascii"))


def atomic(path, content):
    with NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        tmp = Path(handle.name)
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


class Agent:
    def __init__(self, state, outbox):
        state.mkdir(exist_ok=True, parents=True)
        self.outbox = outbox
        self.scanned = {}
        outbox.mkdir(exist_ok=True, parents=True)
        self.db = sqlite3.connect(state / "processed.sqlite")
        self.db.execute("CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, status TEXT, created INTEGER)")
        self.db.execute("CREATE TABLE IF NOT EXISTS queued_parts (id TEXT PRIMARY KEY, report TEXT NOT NULL)")

    def confirm_history(self, raw):
        uid = sha(raw)
        if not self.db.execute("SELECT 1 FROM reports WHERE id=? AND status='ready'", (uid,)).fetchone():
            return "skipped"
        attachments, _ = image_parts(raw)
        # A match cannot add photos or recreate deleted ones.
        for index, total, _, items in image_batches(attachments):
            key = packet_id(uid, index, total)
            atomic(self.outbox / (key + ".match"), json.dumps(list(items)).encode("ascii"))
        return "known"

    def process(self, raw, labels=None, *, mailbox=False):
        uid = sha(raw)
        old = self.db.execute("SELECT status FROM reports WHERE id=?", (uid,)).fetchone()
        if old and old[0] != "skipped":
            return "known"
        pending = 0
        for f in self.outbox.glob("*.json"):
            try:
                pending += f.stat().st_size
            except FileNotFoundError:
                continue
        if pending >= QUEUE_LIMIT:
            return "waiting"
        malformed = False
        try:
            attachments, _ = image_parts(raw)
        except (ValueError, RecursionError, UnicodeError, IndexError, TypeError) as exc:
            print("Mail skipped", mail_failure(exc), flush=True)
            malformed = True
            attachments = []
        # Only a previously skipped oversized batch can be recovered on replay.
        if old and len(attachments) <= MAX_IMAGES:
            return "known"
        state = "skipped"
        counts = {}
        for index, total, stats, items in image_batches(attachments, labels):
            if malformed:
                stats.update(skipped=1, skip_mime=1)
            if items:
                state = "ready"
            for name, value in stats.items():
                counts[name] = counts.get(name, 0) + value
            key = packet_id(uid, index, total)
            # A full queue or a crash may interrupt a long report. Already handed
            # off packets may have been consumed and removed by the Node worker.
            if self.db.execute("SELECT 1 FROM queued_parts WHERE id=?", (key,)).fetchone():
                continue
            packet = {
                "id": key, "demo": labels is not None, "mailbox": mailbox, "stats": stats,
                "photos": [
                    {"content": base64.b64encode(data).decode("ascii"), "alt": alt}
                    for data, alt in items.values()
                ],
            }
            if total > 1:
                packet["split"] = {"report": uid, "number": index + 1, "total": total}
            payload = json.dumps(packet, separators=(",", ":")).encode("utf-8")
            pending += len(payload)
            if pending > QUEUE_LIMIT:
                return "waiting"
            atomic(self.outbox / (key + ".json"), payload)
            if total > 1:
                with self.db:
                    self.db.execute("INSERT OR IGNORE INTO queued_parts VALUES(?,?)", (key, uid))
            del packet, payload, items
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET "
                            "status=excluded.status, created=excluded.created WHERE reports.status='skipped'",
                            (uid, state, int(time.time())))
            self.db.execute("DELETE FROM queued_parts WHERE report=?", (uid,))
        print("Report", uid[:10], state, "packets", total, counts, flush=True)
        return state

    def scan(self, inbox):
        files = sorted(inbox.glob("*.eml", case_sensitive=False))
        self.scanned = {p: self.scanned[p] for p in files if p in self.scanned}
        for p in files:
            if p.is_symlink() or not p.is_file():
                continue
            try:
                meta = p.stat()
                stamp = (meta.st_size, meta.st_mtime_ns, meta.st_ino)
                if self.scanned.get(p) == stamp or time.time() - meta.st_mtime < 5:
                    continue
                if meta.st_size > MAX_MAIL:
                    print("Mail exceeds the 40 MiB limit. Skipping.", flush=True)
                    self.scanned[p] = stamp
                    continue
                with p.open("rb") as f:
                    raw = f.read(MAX_MAIL + 1)
                if len(raw) != meta.st_size or meta.st_mtime_ns != p.stat().st_mtime_ns:
                    continue
                if self.process(raw) == "waiting":
                    break
                self.scanned[p] = stamp
            except OSError:
                print("Local file unavailable. Retrying next scan.", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--outbox", type=Path, required=True)
    parser.add_argument("--inbox", type=Path)
    parser.add_argument("--sample-images", type=Path)
    parser.add_argument("--watch", action="store_true")
    args = parser.parse_args()
    agent = Agent(args.state, args.outbox)
    if args.sample_images:
        agent.process(*create_sample(args.sample_images))
    while args.inbox:
        agent.scan(args.inbox)
        if not args.watch:
            break
        time.sleep(5)


if __name__ == "__main__":
    main()
