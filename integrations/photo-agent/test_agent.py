import io
import json
import os
import unittest
from email.message import EmailMessage
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from PIL import Image
from agent import Agent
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

    def test_limits_and_malformed_message(self):
        with patch("photos.MAX_IMAGES", 2), self.assertRaises(ValueError):
            extract(email_bytes())
        with patch("photos.MAX_MAIL", 10), self.assertRaises(ValueError):
            extract(email_bytes())
        with self.assertRaises(ValueError):
            extract(b"unstructured")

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
