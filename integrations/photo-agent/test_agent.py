import io
import json
import os
import threading
import time
import unittest
import photos
from email.message import EmailMessage
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from PIL import Image
from agent import Agent, packet_id
from photos import MAX_BYTES, encode, extract


def jpeg(size=(1200, 800)):
    output = io.BytesIO()
    exif = Image.Exif()
    exif[274] = 6
    exif[315] = "private-author"
    Image.new("RGB", size, "#ccaabb").save(output, "JPEG", exif=exif)
    return output.getvalue()


def email_bytes():
    msg = EmailMessage()
    msg["Subject"] = "private-subject"
    msg["From"] = "private-sender@example.invalid"
    msg.set_content('<img src="https://example.invalid/ignore">', subtype="html")
    picture = jpeg()
    msg.add_related(picture, maintype="image", subtype="jpeg", cid="<picture>")
    for index,data in enumerate((picture, jpeg((50, 50)), b"invalid")):
        msg.add_attachment(data, maintype="image", subtype="jpeg", filename=f"private-file{index}.jpg")
    return msg.as_bytes()


class PhotoTests(unittest.TestCase):
    def test_exif_orientation_size_and_privacy(self):
        image = encode(jpeg((2400, 1200)))
        self.assertLessEqual(len(image), MAX_BYTES)
        self.assertEqual(image[12:16], b"VP8 ")
        self.assertNotIn(b"private-author", image)
        with Image.open(io.BytesIO(image)) as result:
            self.assertEqual(result.size, (800, 1600))
            self.assertFalse(result.getexif())
            result.load()

    def test_inline_repeat_broken_and_signature(self):
        stats, images = extract(email_bytes())
        self.assertEqual(len(images), 1)
        self.assertEqual(stats["candidates"], 4)
        self.assertEqual(stats["duplicates"], 1)
        self.assertEqual(stats["skipped"], 2)
        self.assertEqual(next(iter(images.values()))[1], "")

    def test_single_image_body_follows_attachment_checks(self):
        message = EmailMessage()
        message.set_content(jpeg(), maintype="image", subtype="jpeg")
        self.assertTrue(photos.image_parts(message.as_bytes())[1])
        stats, images = extract(message.as_bytes())
        self.assertEqual((stats["candidates"], len(images)), (1, 1))
        message.set_content(jpeg((70, 56)), maintype="image", subtype="jpeg")
        stats, images = extract(message.as_bytes())
        self.assertEqual((stats["skipped"], len(images)), (1, 0))
        message.set_content("Ordinary text")
        with self.assertRaisesRegex(ValueError, "invalid-mime"):
            extract(message.as_bytes())
        with self.assertRaisesRegex(ValueError, "invalid-mime"):
            extract(b'Content-Type: multipart/mixed; boundary=nope\r\n\r\ninvalid')

    def test_errors_are_safe_codes_only(self):
        self.assertEqual(photos.mail_failure(ValueError("too-many-images")), "too-many-images")
        self.assertEqual(photos.mail_failure(ValueError("private-file.jpg")), "mail-parse")
        self.assertEqual(photos.mail_failure(TypeError("private-subject")), "mail-parse")

    def test_limits_and_malformed_message(self):
        with patch("photos.MAX_PARTS", 2), self.assertRaisesRegex(ValueError, "mime-depth"):
            extract(email_bytes())
        with patch("photos.MAX_MAIL", 10), self.assertRaises(ValueError):
            extract(email_bytes())
        with self.assertRaises(ValueError):
            extract(b"unstructured")

    def test_compact_photos_are_not_lost_with_signature_and_broken_files(self):
        msg = EmailMessage()
        msg.set_content("Test")
        for data in (jpeg((320,240)), jpeg((384,512)), jpeg((120,160)),
                     jpeg((72,72)), jpeg((550,120)), b"GIF89aNOT_AN_IMAGE", b""):
            msg.add_attachment(data, maintype="image", subtype="jpeg", filename="private.jpg")
        diagnostics = {}
        parts, _ = photos.image_parts(msg.as_bytes())
        _, _, stats, images = next(photos.image_batches(parts,diagnostics=diagnostics))
        self.assertEqual(len(images),3)
        self.assertEqual(stats["compact"],3)
        for key in ("small", "banner", "format", "empty"):
            self.assertEqual(stats["skip_"+key],1)
        self.assertEqual(stats["skipped"],4)
        self.assertEqual(diagnostics["unreadable"],{"GIF":1})
        self.assertNotIn("private",str(diagnostics))
        self.assertEqual(diagnostics["dimensions"]["320x240"],1)
        for (data,_),size in zip(images.values(), [(240,320),(512,384),(160,120)]):
            with Image.open(io.BytesIO(data)) as result:
                self.assertEqual(result.size,size)

    def test_base64_padding_only_recovery(self):
        import base64
        data=next(jpeg((width,300)) for width in range(400,430) if len(jpeg((width,300)))%3)
        encoded=base64.b64encode(data).rstrip(b"=")
        head=b"Content-Type: image/jpeg\r\nContent-Transfer-Encoding: base64\r\n\r\n"
        stats,items=extract(head+encoded+b"\r\n")
        self.assertEqual(stats["padding_fixed"],1)
        self.assertEqual(list(items),[photos.sha(encode(data))])
        broken, items=extract(head+encoded[:12]+b"<?"+encoded[12:])
        self.assertEqual(broken["skip_encoding"],1)
        self.assertEqual(items,{})

    def test_100_compact_attachments_are_processed_in_three_packets(self):
        msg=EmailMessage()
        msg.set_content("Test")
        for n in range(100):
            msg.add_attachment(jpeg((320+n,240)),maintype="image",subtype="jpeg")
        parts,_=photos.image_parts(msg.as_bytes())
        batches=list(photos.image_batches(parts))
        self.assertEqual([len(items) for _,_,_,items in batches],[35,35,30])
        self.assertEqual(sum(stats["compact"] for _,_,stats,_ in batches),100)
        self.assertEqual(sum(stats["skipped"] for _,_,stats,_ in batches),0)

    def test_large_mail_preserves_order_and_deduplication_across_batches(self):
        msg = EmailMessage()
        msg.set_content("Test")
        pictures = [jpeg((640 + n, 360)) for n in range(36)]
        for data in pictures + [pictures[0], b"bad"]:
            msg.add_attachment(data, maintype="image", subtype="jpeg")
        raw = msg.as_bytes()
        attachments, _ = photos.image_parts(raw)
        batches = list(photos.image_batches(attachments))
        self.assertEqual([(i, n, len(items)) for i,n,_,items in batches], [(0,2,35),(1,2,1)])
        self.assertEqual(batches[1][2]["duplicates"], 1)
        self.assertEqual(batches[1][2]["skipped"], 1)
        self.assertEqual(list(batches[0][3])[0], photos.sha(encode(pictures[0])))
        self.assertEqual(list(batches[1][3])[0], photos.sha(encode(pictures[-1])))

    def test_queue_backpressure_replay_history_and_old_skips(self):
        msg = EmailMessage()
        msg.set_content("Test")
        for n in [0,1] + [0]*33 + [2,3]:
            msg.add_attachment(jpeg((640 + n,360)), maintype="image", subtype="jpeg")
        raw = msg.as_bytes()
        uid = photos.sha(raw)
        first, second = [packet_id(uid, i, 2) for i in range(2)]
        with TemporaryDirectory() as folder:
            root = Path(folder)
            queue = root / "queue"
            agent = Agent(root, queue)
            try:
                agent.db.execute("INSERT INTO reports VALUES(?, 'skipped', 1)",(uid,))
                agent.db.commit()
                with patch("agent.QUEUE_LIMIT", 2400):
                    self.assertEqual(agent.process(raw,mailbox=True),"waiting")
                packet, = queue.glob("*.json")
                self.assertEqual(packet.stem,first)
                self.assertEqual(json.loads(packet.read_bytes())["split"],dict(report=uid,number=1,total=2))
                packet.unlink()
            finally:
                agent.db.close()
            agent = Agent(root,queue)
            try:
                self.assertEqual(agent.process(raw,mailbox=True),"ready")
                packet, = queue.glob("*.json")
                self.assertEqual(packet.stem,second)
                self.assertEqual(len(json.loads(packet.read_bytes())["photos"]),2)
                self.assertEqual(agent.process(raw,mailbox=True),"known")
                self.assertEqual(agent.confirm_history(raw),"known")
                self.assertEqual({f.stem for f in queue.glob("*.match")},{first,second})
                self.assertEqual(agent.db.execute("SELECT COUNT(*) FROM queued_parts").fetchone()[0],0)
            finally:
                agent.db.close()

    def test_parallel_output_matches_sequential_webp_and_preserves_input_order(self):
        data = [jpeg((width, 800)) for width in (960, 1180, 1300, 1450, 1680)]
        expected = [encode(raw) for raw in data]
        msg = EmailMessage()
        msg.set_content("Test")
        for raw in data + [data[0]]:
            msg.add_attachment(raw, maintype="image", subtype="jpeg")
        stats, images = extract(msg.as_bytes())
        self.assertEqual([item[0] for item in images.values()], expected)
        self.assertEqual(stats["duplicates"], 1)
        self.assertEqual(stats["skipped"], 0)

    def test_parallel_decode_budget_and_failure_release(self):
        data = [jpeg((width, 800)) for width in (960, 980, 1000, 1020)]
        msg = EmailMessage()
        msg.set_content("Test")
        for raw in data:
            msg.add_attachment(raw, maintype="image", subtype="jpeg")
        prepare = photos.prepare
        lock = threading.Lock()
        pixels = peak = 0

        def observe(raw):
            nonlocal pixels, peak
            size = raw.width * raw.height
            with lock:
                pixels += size
                peak = max(peak, pixels)
            try:
                time.sleep(0.01)
                if raw.width == 980:
                    raise OSError("invalid JPEG")
                return prepare(raw)
            finally:
                with lock:
                    pixels -= size

        with patch("photos.MAX_PIXELS", 1_620_000), patch("photos.prepare", observe):
            stats, items = extract(msg.as_bytes())
        self.assertLessEqual(peak, 1_620_000)
        self.assertEqual(stats["skipped"], 1)
        self.assertEqual([item[0] for item in items.values()],
                         [encode(data[n]) for n in (0, 2, 3)])

    def test_inbox_is_read_only_safe_on_restart_and_ignores_partial_mail(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            out = root / "queue"
            inbox = root / "incoming"
            inbox.mkdir()
            path = inbox / "report.EML"
            data = email_bytes()
            path.write_bytes(data)
            agent = Agent(root, out)
            try:
                agent.scan(inbox)
                self.assertEqual(list(out.iterdir()), [])
                os.utime(path, (1234567890, 1234567890))
                agent.scan(inbox)
                packet, = list(out.iterdir())
                raw = packet.read_text(encoding="utf-8")
                self.assertNotIn("private-", raw)
                self.assertFalse(json.loads(raw)["demo"])
                self.assertEqual(len(json.loads(raw)["photos"]), 1)
                with patch.object(agent, "process", side_effect=AssertionError):
                    agent.scan(inbox)
                packet.unlink()
            finally:
                agent.db.close()
            restarted = Agent(root, out)
            try:
                restarted.scan(inbox)
                self.assertEqual(list(out.iterdir()), [])
                self.assertEqual(path.read_bytes(), data)
            finally:
                restarted.db.close()
