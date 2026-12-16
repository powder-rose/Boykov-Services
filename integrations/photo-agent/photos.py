"""Local-only photo report reader. No mailbox, remote content or URL access."""
from __future__ import annotations

import hashlib
import io
import warnings
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from email import policy
from email.parser import BytesParser

from PIL import Image, ImageOps, UnidentifiedImageError

MAX_MAIL = 40 * 1024 * 1024
MAX_ATTACHMENT = 18 * 1024 * 1024
MAX_BYTES = 320 * 1024
MAX_PARTS = 150
MAX_IMAGES = 35
ALLOWED = {"JPEG", "PNG", "WEBP", "BMP"}
PRESETS = [(1600, 81), (1600, 72), (1440, 68), (1200, 65), (1024, 60), (800, 58)]


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def prepare(data: bytes) -> Image.Image:
    if not 0 < len(data) <= MAX_ATTACHMENT:
        raise ValueError("size")
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(io.BytesIO(data), formats=list(ALLOWED)) as raw:
            if getattr(raw, "is_animated", False):
                raise ValueError("animation")
            if raw.width * raw.height > 32_000_000:
                raise ValueError("resolution")
            if min(raw.size) < 280 or max(raw.size) < 600:
                raise ValueError("small")
            raw.draft("RGB", (1600, 1600))
            raw.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
            with ImageOps.exif_transpose(raw) as image:
                if image.mode in ("RGBA", "LA") or "transparency" in image.info:
                    rgba = image.convert("RGBA")
                    rgb = Image.new("RGB", rgba.size, "white")
                    rgb.paste(rgba, mask=rgba.getchannel("A"))
                else:
                    rgb = image.convert("RGB")
                rgb.info.clear()
                return rgb


def compress(rgb):
    with rgb:
        for side, quality in PRESETS:
            with rgb.copy() as frame:
                frame.thumbnail((side, side), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                frame.save(buf, "WEBP", quality=quality, method=4)
                result = buf.getvalue()
                if len(result) <= MAX_BYTES and result[12:16] == b"VP8 ":
                    return result
    raise ValueError("budget")


def encode(data: bytes) -> bytes:
    return compress(prepare(data))


def parts(message):
    stack = [(message, 0)]
    visited = 0
    while stack:
        item, depth = stack.pop()
        visited += 1
        if visited > MAX_PARTS or depth > 12:
            raise ValueError("mime-depth")
        if item.get_content_maintype() == "message":
            continue
        if item.is_multipart():
            stack.extend((sub, depth + 1) for sub in reversed(list(item.iter_parts())))
        elif item.get_content_maintype() == "image" or (
            item.get_content_type() == "application/octet-stream" and
            item.get_content_disposition() == "attachment"
        ):
            yield item


def extract(raw_mail: bytes, demo_labels: dict[str, str] | None = None):
    if not 0 < len(raw_mail) <= MAX_MAIL:
        raise ValueError("mail-size")
    msg = BytesParser(policy=policy.default).parsebytes(raw_mail)
    if not msg.is_multipart() or msg.defects:
        raise ValueError("invalid-mime")
    seen_input, results = set(), {}
    stats = dict(candidates=0, duplicates=0, skipped=0, before=0, after=0)
    pending = deque()
    errors = (ValueError, SyntaxError, UnidentifiedImageError, OSError,
              Image.DecompressionBombError, Image.DecompressionBombWarning)

    def collect():
        digest, size, future = pending.popleft()
        try:
            image = future.result()
        except errors:
            stats["skipped"] += 1
            return
        final_id = sha(image)
        if final_id in results:
            stats["duplicates"] += 1
            return
        stats["before"] += size
        stats["after"] += len(image)
        results[final_id] = (image, (demo_labels or {}).get(digest, ""))

    # Decode one full-size source at a time. Only bounded thumbnails go to threads.
    attachments = list(parts(msg))
    if len(attachments) > MAX_IMAGES:
        raise ValueError("too-many-images")
    stats["candidates"] = len(attachments)
    with ThreadPoolExecutor(max_workers=3) as pool:
        for attachment in attachments:
            if len(pending) >= 3:
                collect()
            try:
                data = attachment.get_payload(decode=True) or b""
                if attachment.defects:
                    raise ValueError("encoding")
                digest = sha(data)
                if digest in seen_input:
                    stats["duplicates"] += 1
                    continue
                thumbnail = prepare(data)
                seen_input.add(digest)
                pending.append((digest, len(data), pool.submit(compress, thumbnail)))
            except errors:
                stats["skipped"] += 1
        while pending:
            collect()
    return stats, results
