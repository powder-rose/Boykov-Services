"""Optional Compose worker. The mailbox password stays in this process."""
import hashlib
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

from agent import Agent
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "photo-mail"))
import reader


def main():
    password = os.environ.get("PHOTO_MAIL_PASSWORD")
    if not reader.ACCOUNT or not password:
        raise SystemExit("Set PHOTO_MAIL_ACCOUNT and PHOTO_MAIL_PASSWORD")
    worker = Agent(Path("/state"), Path("/queue"))

    def submit(raw):
        result = worker.process(raw, mailbox=True)
        if result == "known":
            row = worker.db.execute("SELECT status FROM reports WHERE id=?",
                                    (hashlib.sha256(raw).hexdigest(),)).fetchone()
            if not row or row[0] != "ready":
                return "skipped"
        return result

    args = SimpleNamespace(watch=True, inbox_photos=True, diagnose=False, inbox_poll_seconds=5,
                           copy_to_ai_photo=os.environ.get("PHOTO_MAIL_COPY") == "1",
                           cursor=Path("/state/mail.json"), submit=submit)
    while True:
        try:
            reader.check(password, args)
        except reader.Stop:
            print("MAIL_STOPPED: check credentials and folder. Retry in 5 minutes.")
            time.sleep(300)
        except Exception:
            print("MAIL_RETRY: retry in one minute.")
            time.sleep(60)


if __name__ == "__main__":
    main()
