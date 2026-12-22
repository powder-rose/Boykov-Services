"""Local-only photo report reader. No mailbox, remote content or URL access."""
from __future__ import annotations

import base64
import hashlib
import io
import warnings
from collections import deque
from contextlib import nullcontext
from threading import Condition
from concurrent.futures import ThreadPoolExecutor
from email import policy
from email.errors import InvalidBase64PaddingDefect
from email.parser import BytesParser

from PIL import Image, ImageOps, UnidentifiedImageError

MAX_MAIL = 40 * 1024 * 1024
MAX_ATTACHMENT = 18 * 1024 * 1024
MAX_BYTES = 320 * 1024
MAX_PARTS = 150
MAX_IMAGES = 35  # Transport packet, not an entire message. MAX_PARTS bounds the latter.
MAX_PIXELS = 32_000_000
ALLOWED = {"JPEG", "PNG", "WEBP", "BMP"}
MIN_SHORT = 120
MIN_LONG = 160
PRESETS = [(1600, 81), (1600, 72), (1440, 68), (1200, 65), (1024, 60), (800, 58)]


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def increment(counts, key):
    counts[key] = counts.get(key, 0) + 1


def rejection_code(exc):
    if isinstance(exc, (Image.DecompressionBombError, Image.DecompressionBombWarning)):
        return "resolution"
    if isinstance(exc, UnidentifiedImageError):
        return "format"
    if type(exc) is ValueError and exc.args and exc.args[0] in (
            "empty", "size", "animation", "resolution", "small", "banner", "encoding", "budget"):
        return exc.args[0]
    return "decode"


def unknown_format(data):
    """Only log fixed labels, never file names, MIME parameters or byte samples."""
    for magic, label in ((b"\xff\xd8", "JPEG"), (b"\x89PNG", "PNG"), (b"GIF8", "GIF"),
                         (b"BM", "BMP"), (b"II*\x00", "TIFF"), (b"MM\x00*", "TIFF"),
                         (b"%PDF", "PDF"), (b"PK\x03\x04", "ZIP")):
        if data.startswith(magic):
            return label
    if data[8:12] == b"WEBP":
        return "WEBP"
    if data[4:8] == b"ftyp":
        if data[8:12] in (b"avif", b"avis"):
            return "AVIF"
        if data[8:12] in (b"heic", b"heix", b"hevc", b"mif1"):
            return "HEIF"
    return "unknown"


def open_image(data: bytes, diagnostics=None) -> Image.Image:
    if not data:
        raise ValueError("empty")
    if not 0 < len(data) <= MAX_ATTACHMENT:
        raise ValueError("size")
    # Read headers on the caller thread. Warnings filters can be process-wide.
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            raw = Image.open(io.BytesIO(data), formats=list(ALLOWED))
        except UnidentifiedImageError:
            if diagnostics is not None:
                increment(diagnostics.setdefault("unreadable", {}), unknown_format(data))
            raise
    try:
        if diagnostics is not None:
            increment(diagnostics.setdefault("formats", {}), raw.format)
            increment(diagnostics.setdefault("dimensions", {}), f"{raw.width}x{raw.height}")
        if getattr(raw, "is_animated", False):
            raise ValueError("animation")
        if raw.width * raw.height > MAX_PIXELS:
            raise ValueError("resolution")
        # Mail clients can shrink an entire photo report to 320x240 or 512x384.
        # Retain those shots at their native size. Ignore icons and narrow banners.
        short, long = sorted(raw.size)
        if short < MIN_SHORT or long < MIN_LONG:
            raise ValueError("small")
        if short < 280 and long > 3 * short:
            raise ValueError("banner")
        return raw
    except Exception:
        raw.close()
        raise


def prepare(raw: Image.Image) -> Image.Image:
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
            resize = max(rgb.size) > side
            with (rgb.copy() if resize else nullcontext(rgb)) as frame:
                if resize:
                    frame.thumbnail((side, side), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                frame.save(buf, "WEBP", quality=quality, method=4)
                result = buf.getvalue()
                if len(result) <= MAX_BYTES and result[12:16] == b"VP8 ":
                    return result
    raise ValueError("budget")


def encode(data: bytes) -> bytes:
    with open_image(data) as raw:
        return compress(prepare(raw))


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


def image_parts(raw_mail: bytes):
    """Validate a message before starting any image decodes."""
    if not 0 < len(raw_mail) <= MAX_MAIL:
        raise ValueError("mail-size")
    msg = BytesParser(policy=policy.default).parsebytes(raw_mail)
    # IMAP BODYSTRUCTURE also reports a single image sent as the entire body.
    # Keep defective multipart messages and encapsulated mail out of extraction.
    single = not msg.is_multipart()
    if msg.defects or (single and msg.get_content_maintype() != "image"):
        raise ValueError("invalid-mime")
    return list(parts(msg)), single


def mail_failure(exc):
    # Do not log exception text from MIME headers or third-party decoders.
    code = exc.args[0] if type(exc) is ValueError and exc.args else None
    if isinstance(code, str) and code in ("mail-size", "invalid-mime", "mime-depth", "too-many-images"):
        return code
    return "mail-parse"


def image_batches(attachments, demo_labels=None, *, diagnostics=None):
    """Keep decode work bounded, with one pair of deduplication sets per message."""
    seen_input, seen_output = set(), set()
    total = max(1, (len(attachments) + MAX_IMAGES - 1) // MAX_IMAGES)
    for index in range(total):
        start = index * MAX_IMAGES
        stats, images = _convert_batch(attachments[start:start + MAX_IMAGES],
                                       seen_input, seen_output, demo_labels, diagnostics)
        yield index, total, stats, images
        del images


def extract(raw_mail: bytes, demo_labels: dict[str, str] | None = None):
    """Combined view for local tools. The mail agent streams image_batches directly."""
    attachments, _ = image_parts(raw_mail)
    results, stats = {}, {}
    for _, _, counts, items in image_batches(attachments, demo_labels):
        for key, value in counts.items():
            stats[key] = stats.get(key, 0) + value
        results.update(items)
    return stats, results


def attachment_data(attachment, stats):
    data = attachment.get_payload(decode=True) or b""
    if not attachment.defects:
        return data
    # Accept only missing terminal '=' characters and verify the exact bytes
    # against strict Base64. Never silently remove stray bytes or damaged lines.
    if (str(attachment.get("Content-Transfer-Encoding", "")).lower().strip() == "base64"
            and all(isinstance(d, InvalidBase64PaddingDefect) for d in attachment.defects)):
        encoded = "".join(attachment.get_payload().split())
        if (len(encoded) % 4 in (2, 3) and
                base64.b64encode(data).decode("ascii").rstrip("=") == encoded.rstrip("=")):
            increment(stats, "padding_fixed")
            return data
    raise ValueError("encoding")


def _convert_batch(attachments, seen_input, seen_output, demo_labels, diagnostics):
    results = {}
    stats = dict(candidates=0, duplicates=0, skipped=0, before=0, after=0)
    pending = deque()
    errors = (ValueError, SyntaxError, UnidentifiedImageError, OSError,
              Image.DecompressionBombError, Image.DecompressionBombWarning)

    def reject(exc):
        stats["skipped"] += 1
        increment(stats, "skip_" + rejection_code(exc))

    def collect():
        digest, size, future = pending.popleft()
        try:
            image = future.result()
        except errors as exc:
            reject(exc)
            return
        final_id = sha(image)
        if final_id in seen_output:
            stats["duplicates"] += 1
            return
        seen_output.add(final_id)
        stats["before"] += size
        stats["after"] += len(image)
        results[final_id] = (image, (demo_labels or {}).get(digest, ""))

    # Pipeline decoding and WebP encoding. Concurrent full-resolution decodes
    # share the old single-image pixel budget. Keep output in MIME order.
    budget = Condition()
    available = MAX_PIXELS

    def convert(raw):
        nonlocal available
        pixels = raw.width * raw.height
        with budget:
            budget.wait_for(lambda: pixels <= available)
            available -= pixels
        try:
            with raw:
                thumb = prepare(raw)
        finally:
            raw.close()
            with budget:
                available += pixels
                budget.notify_all()
        return compress(thumb)

    stats["candidates"] = len(attachments)
    with ThreadPoolExecutor(max_workers=3) as pool:
        for attachment in attachments:
            if len(pending) >= 3:
                collect()
            try:
                data = attachment_data(attachment, stats)
                digest = sha(data)
                if digest in seen_input:
                    stats["duplicates"] += 1
                    continue
                raw = open_image(data, diagnostics)
                if min(raw.size) < 280 or max(raw.size) < 600:
                    increment(stats, "compact")
                seen_input.add(digest)
                pending.append((digest, len(data), pool.submit(convert, raw)))
            except errors as exc:
                reject(exc)
        while pending:
            collect()
    return stats, results
