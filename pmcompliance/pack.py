"""Audit pack: one ZIP per property with the decisions, the evidence and the files behind them.

Tax forms, agreements and bank forms are listed with their hash but never included. Every file is
hashed in manifest.json, next to the head of the audit log chain.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import zipfile
from typing import Dict, Optional

from . import desk, pii
from .pipeline import Paths
from .store import Store


def _source(paths: Paths, doc: dict) -> str:
    """Where the original of a document lives. Uploads are stored under their hash."""
    if doc["path"].startswith("uploads/"):
        return os.path.join(paths.uploads, doc["sha256"] + ".pdf")
    root = os.path.realpath(paths.data)
    path = os.path.realpath(os.path.join(root, doc["path"]))
    if not path.startswith(root + os.sep):
        raise ValueError("document path leaves the data folder")
    if not os.path.exists(path) and "*" in doc["file"]:
        # The name held a tax or account number and is stored masked: find the file by its content.
        folder = os.path.dirname(path)
        for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
            found = os.path.realpath(os.path.join(folder, name))
            if pii.mask(name) == doc["file"] and found.startswith(root + os.sep) and _hash(found) == doc["sha256"]:
                return found
    return path


def _hash(path: str) -> str:
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def read_original(paths: Paths, doc: dict) -> bytes:
    """The original bytes, only if they are still the ones that were read."""
    try:
        with open(_source(paths, doc), "rb") as fh:
            data = fh.read()
    except FileNotFoundError:
        raise desk.Refused("conflict", "%s is no longer there. Read the documents again" % doc["file"])
    if hashlib.sha256(data).hexdigest() != doc["sha256"]:
        raise desk.Refused("conflict", "%s changed since it was read. Read the documents again" % doc["file"])
    return data


def build(store: Store, paths: Paths, property_id: str, actor: Optional[str] = None) -> bytes:
    saved = store.desk(with_log=100000)
    if saved is None:
        raise desk.Refused("invalid", "Run the audit first")
    base, state = saved["base"], saved["state"]
    model = desk.pack_model(base, state, store.context(state), property_id)
    files: Dict[str, bytes] = {k: v.encode("utf-8") for k, v in desk.pack_files(base, model).items()}
    for d in model["documents"]:
        if d["included"]:
            src = desk.by_id(base["docs"], d["id"])
            files["documents/%s_%s_%s.pdf" % (d["entity_id"], d["doc_type"], d["sha256"][:8])] = \
                read_original(paths, src)
    head = store.audit(1)
    manifest = {"property": property_id, "as_of": model["as_of"],
                "log_head": head[0]["hash"] if head else None,
                "files": {k: hashlib.sha256(files[k]).hexdigest() for k in sorted(files)}}
    files["manifest.json"] = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name in sorted(files):
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))  # same content, same bytes
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, files[name])
    if actor:
        store.log(actor, "pack_exported", property_id, model["property"]["address"])
    return out.getvalue()
