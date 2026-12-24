"""What the document viewer draws: masked text lines with their position, or the scan's image.

The original PDF can carry a full tax ID, so the viewer never gets it. Text pages become
positioned lines that went through the PII mask; a scan becomes its page image.
"""
from __future__ import annotations

import base64
import struct
import zlib
from typing import Any, Dict, List, Optional

from . import pii

MAX_PAGES = 12
MAX_IMAGE_BYTES = 4_000_000


def _png(width: int, height: int, gray: bytes) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))
    rows = b"".join(b"\0" + gray[y * width:(y + 1) * width] for y in range(height))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def _image(page: Any) -> Optional[str]:
    """The first page-sized image as a data URI: 8-bit grey or JPEG, which covers most scanners."""
    resources = page.get("/Resources") or {}
    for ref in (resources.get("/XObject") or {}).values():
        obj = ref.get_object()
        if obj.get("/Subtype") != "/Image":
            continue
        width, height = int(obj["/Width"]), int(obj["/Height"])
        if width * height > 40_000_000:
            return None
        filters = obj.get("/Filter")
        if filters == "/DCTDecode":
            data, mime = obj._data, "image/jpeg"
        elif obj.get("/ColorSpace") == "/DeviceGray" and obj.get("/BitsPerComponent") == 8:
            gray = obj.get_data()
            if len(gray) != width * height:
                return None
            while width > 1000:  # half size is enough to read on screen
                gray = b"".join(gray[y * width:(y + 1) * width][0:width - width % 2:2]
                                for y in range(0, height - height % 2, 2))
                width, height = width // 2, height // 2
            data, mime = _png(width, height, gray), "image/png"
        else:
            return None
        if len(data) > MAX_IMAGE_BYTES:
            return None
        return "data:%s;base64,%s" % (mime, base64.b64encode(data).decode("ascii"))
    return None


def render(path: str) -> List[Dict[str, Any]]:
    """[{"w", "h", "lines": [{"x", "y", "size", "bold", "text"}], "image"}] for each page."""
    from pypdf import PdfReader

    out = []
    for page in PdfReader(path).pages[:MAX_PAGES]:
        lines: List[Dict[str, Any]] = []

        def visit(text: str, _cm: Any, tm: Any, font: Any, size: float) -> None:
            for part in text.split("\n"):
                if part.strip():
                    bold = "bold" in str((font or {}).get("/BaseFont", "")).lower()
                    lines.append({"x": round(float(tm[4]), 1), "y": round(float(tm[5]), 1),
                                  "size": round(float(size), 1), "bold": bold,
                                  "text": pii.mask(part.strip())})
        page.extract_text(visitor_text=visit)
        box = page.mediabox
        out.append({"w": float(box.width), "h": float(box.height), "lines": lines,
                    "image": None if lines else _image(page)})
    return out
